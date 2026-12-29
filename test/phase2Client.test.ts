import {
  listToolDefinitions,
  type JsonSchema,
} from '@nestway/agent';
import { defineInputs, PRESET_SCENARIOS } from '@nestway/engine';

declare function require(id: string): {
  readFileSync(p: string, enc: string): string;
  readdirSync(p: string, opts: { withFileTypes: true }): Array<{ name: string; isDirectory(): boolean }>;
  resolve(...paths: string[]): string;
  join(...paths: string[]): string;
};
declare const process: { exit(code: number): never };

const fs = require('fs');
const path = require('path');
import {
  BYOK_STORAGE_KEY,
  clearByokConfig,
  isByokConfigured,
  loadByokConfig,
  saveByokConfig,
} from '../apps/web/src/lib/byokStorage';
import {
  MAX_TOOL_ROUNDS,
  buildAnthropicRequest,
  buildGeminiRequest,
  buildOpenAiRequest,
  checkUserInputPii,
  injectLiveInputs,
  runByokChatTurn,
  runDeterministicQuickAction,
  scrubApiKey,
  toGeminiSchema,
  validateModelName,
} from '../apps/web/src/lib/aiClient';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function hasForbiddenSchemaKeys(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = hasForbiddenSchemaKeys(item);
      if (hit) return hit;
    }
    return null;
  }
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'additionalProperties' || k === 'default') return k;
    const nested = hasForbiddenSchemaKeys(v);
    if (nested) return nested;
  }
  return null;
}

async function run() {
  // 1. toGeminiSchema strips additionalProperties/default & upper-cases types
  const sampleSchema: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['variants'],
    properties: {
      count: { type: 'integer', default: 10, minimum: 1, maximum: 20 },
      variants: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
          },
        },
      },
    },
  };
  const gemSchema = toGeminiSchema(sampleSchema);
  assert(gemSchema.type === 'OBJECT', 'Root type must be OBJECT');
  assert(hasForbiddenSchemaKeys(gemSchema) === null, 'toGeminiSchema must strip additionalProperties and default recursively');
  const props = gemSchema.properties as Record<string, any>;
  assert(props.count.type === 'INTEGER' && props.count.minimum === 1 && props.count.maximum === 20, 'Numeric bounds preserved');
  assert(props.variants.minItems === 1 && props.variants.maxItems === 4, 'Array bounds preserved');
  assert(props.variants.items.properties.mode.enum.join(',') === 'a,b', 'Nested enum preserved');

  for (const tool of listToolDefinitions()) {
    const converted = toGeminiSchema(tool.inputSchema);
    assert(hasForbiddenSchemaKeys(converted) === null, `Tool ${tool.name} Gemini schema has forbidden key`);
  }

  // 2. byokStorage (sessionStorage only, corrupt JSON recovery, clear)
  const mem = createMemoryStorage();
  assert(loadByokConfig(mem) === null, 'Empty storage returns null');
  mem.setItem(BYOK_STORAGE_KEY, '{corrupt json');
  assert(loadByokConfig(mem) === null, 'Corrupt JSON recovers to null');
  mem.setItem(BYOK_STORAGE_KEY, JSON.stringify({ provider: 'unknown', apiKey: 'abc' }));
  assert(loadByokConfig(mem) === null, 'Unknown provider returns null');

  const saved = saveByokConfig({ provider: 'openai', model: '  ', apiKey: ' sk-test-mock-key ' }, mem);
  assert(saved, 'saveByokConfig should return true');
  const loaded = loadByokConfig(mem);
  assert(loaded !== null && loaded.provider === 'openai', 'Loaded provider mismatch');
  assert(loaded.model === 'gpt-4.1-mini', 'Blank model falls back to default');
  assert(loaded.apiKey === 'sk-test-mock-key', 'Key should be trimmed');
  assert(isByokConfigured(loaded), 'isByokConfigured should be true');
  clearByokConfig(mem);
  assert(loadByokConfig(mem) === null, 'Cleared storage returns null');

  // 3. Request builders, invalid model name rejection, key scrubbing
  const fakeKey = 'mock-secret-api-key-999';
  const gReq = buildGeminiRequest({
    model: 'gemini-2.5-flash',
    apiKey: fakeKey,
    systemPrompt: 'sys',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  });
  assert(gReq.headers['x-goog-api-key'] === fakeKey, 'Gemini must use x-goog-api-key header');
  assert(!gReq.url.includes('?key=') && !gReq.url.includes(fakeKey), 'Gemini URL must never contain API key');

  const oReq = buildOpenAiRequest({
    model: 'gpt-4.1-mini',
    apiKey: fakeKey,
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert(oReq.headers.Authorization === `Bearer ${fakeKey}`, 'OpenAI Bearer header mismatch');
  assert(!JSON.stringify(oReq.body.tools).includes('"strict":true'), 'OpenAI tools must NOT set strict: true');

  const aReq = buildAnthropicRequest({
    model: 'claude-sonnet-4-5',
    apiKey: fakeKey,
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert(aReq.headers['anthropic-dangerous-direct-browser-access'] === 'true', 'Anthropic direct browser header required');
  assert(aReq.headers['x-api-key'] === fakeKey && aReq.headers['anthropic-version'] === '2023-06-01', 'Anthropic auth headers mismatch');

  let badModelRejected = false;
  try {
    validateModelName('gemini-2.5-flash/../admin?foo=1');
  } catch {
    badModelRejected = true;
  }
  assert(badModelRejected, 'Invalid model name must be rejected');

  const scrubbed = scrubApiKey(`Upstream failed for key ${fakeKey}`, fakeKey);
  assert(!scrubbed.includes(fakeKey) && scrubbed.includes('[REDACTED_KEY]'), 'scrubApiKey must redact raw key');

  // 4. Live currentInputs injection
  const customInputs = defineInputs({
    ...PRESET_SCENARIOS[0].inputs,
    cashflow: { ...PRESET_SCENARIOS[0].inputs.cashflow, targetNetMonthlyLivingExpense: 7_770_000 },
  });
  const injectedPatch = injectLiveInputs('patch_profile', {}, customInputs);
  assert(injectedPatch.currentInputs === customInputs, 'patch_profile must inject live currentInputs');
  const injectedDiag = injectLiveInputs('run_retirement_diagnosis', {}, customInputs);
  assert(injectedDiag.inputs === customInputs, 'run_retirement_diagnosis must inject live inputs');
  const injectedCmp = injectLiveInputs('compare_what_if', { variants: [] }, customInputs);
  assert(injectedCmp.baselineInputs === customInputs, 'compare_what_if must inject live baselineInputs');

  // 5. Mocked fetch multi-round tool loops for all 3 providers
  // 5a. Gemini (verifies thoughtSignature preserved verbatim)
  {
    const bodies: Array<Record<string, unknown>> = [];
    let step = 0;
    const mockFetch: typeof fetch = (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'patch_profile',
                        args: { patch: { transition: { targetRetirementAgeSelf: 63 } } },
                      },
                      thoughtSignature: 'sig-opaque-123',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: '은퇴 나이를 63세로 반영했습니다.' }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    let patchedAge = 0;
    const res = await runByokChatTurn({
      config: { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: fakeKey },
      history: [],
      userMessage: '은퇴 나이를 63세로 바꿔줘',
      currentInputs: customInputs,
      fetchImpl: mockFetch,
      onPatchApplied: (next) => {
        patchedAge = next.transition.targetRetirementAgeSelf;
      },
    });
    assert(res.roundsUsed === 2 && patchedAge === 63, 'Gemini loop must execute tool & update live inputs');
    assert(JSON.stringify(bodies[1].contents).includes('sig-opaque-123'), 'Gemini turn must preserve thoughtSignature');
    assert(res.guardrail.requiredDisclaimer.includes('자본시장법 제6조'), 'Guardrail disclaimer required');
  }

  // 5b. OpenAI
  {
    let step = 0;
    const mockFetch: typeof fetch = (async () => {
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'patch_profile',
                        arguments: JSON.stringify({ patch: { transition: { targetRetirementAgeSelf: 64 } } }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: '64세로 수정했습니다.' } }] }),
        { status: 200 }
      );
    }) as typeof fetch;

    let patchedAge = 0;
    const res = await runByokChatTurn({
      config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: fakeKey },
      history: [],
      userMessage: '은퇴 64세로',
      currentInputs: customInputs,
      fetchImpl: mockFetch,
      onPatchApplied: (next) => {
        patchedAge = next.transition.targetRetirementAgeSelf;
      },
    });
    assert(res.roundsUsed === 2 && patchedAge === 64, 'OpenAI loop must execute tool & update live inputs');
  }

  // 5c. Anthropic
  {
    let step = 0;
    const mockFetch: typeof fetch = (async () => {
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'patch_profile',
                input: { patch: { transition: { targetRetirementAgeSelf: 65 } } },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '65세로 반영했습니다.' }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    let patchedAge = 0;
    const res = await runByokChatTurn({
      config: { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: fakeKey },
      history: [],
      userMessage: '은퇴 65세로',
      currentInputs: customInputs,
      fetchImpl: mockFetch,
      onPatchApplied: (next) => {
        patchedAge = next.transition.targetRetirementAgeSelf;
      },
    });
    assert(res.roundsUsed === 2 && patchedAge === 65, 'Anthropic loop must execute tool & update live inputs');
  }

  // 5d. MAX_TOOL_ROUNDS enforcement
  {
    let calls = 0;
    const loopFetch: typeof fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: `t_${calls}`, name: 'run_retirement_diagnosis', input: {} }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    let hitLimit = false;
    try {
      await runByokChatTurn({
        config: { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: fakeKey },
        history: [],
        userMessage: '무한 루프 테스트',
        currentInputs: customInputs,
        fetchImpl: loopFetch,
      });
    } catch (err) {
      hitLimit = err instanceof Error && err.message.includes(String(MAX_TOOL_ROUNDS));
    }
    assert(hitLimit && calls === MAX_TOOL_ROUNDS, `Expected MAX_TOOL_ROUNDS (${MAX_TOOL_ROUNDS}) cutoff, got calls=${calls}`);
  }

  // 5e. Error scrubbing when upstream echoes API key
  {
    const errFetch: typeof fetch = (async () => {
      return new Response(
        JSON.stringify({ error: { message: `Invalid key: ${fakeKey}` } }),
        { status: 401 }
      );
    }) as typeof fetch;
    let errMsg = '';
    try {
      await runByokChatTurn({
        config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: fakeKey },
        history: [],
        userMessage: 'hi',
        currentInputs: customInputs,
        fetchImpl: errFetch,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : '';
    }
    assert(errMsg.includes('401') && !errMsg.includes(fakeKey), `Upstream error must scrub API key: ${errMsg}`);
  }

  // 6. PII pre-check & deterministic quick actions (0 KRW)
  const fakePhone = ['010', '1234', '5678'].join('-');
  const piiRes = checkUserInputPii(`연락처 ${fakePhone}`);
  assert(piiRes.hasPii && piiRes.detectedTypes.includes('mobile_phone'), 'PII pre-check must detect mobile_phone');

  const diag = runDeterministicQuickAction('diagnosis', customInputs);
  assert(diag.result.ok && diag.summary.includes('잔차: 0원'), `Deterministic diagnosis failed: ${diag.summary}`);

  const cmp = runDeterministicQuickAction('retire_plus_2y', customInputs);
  assert(cmp.result.ok && cmp.summary.includes('+2년'), 'Deterministic retire_plus_2y failed');

  const pb = runDeterministicQuickAction('plan_b', customInputs);
  assert(pb.result.ok && pb.summary.includes('생활비 조정안'), 'Deterministic plan_b failed');

  const hi = runDeterministicQuickAction('hi_dependent_cliff', customInputs);
  assert(hi.result.ok && !hi.summary.includes('[object Object]'), `HI cliff summary broken: ${hi.summary}`);

  const corp = runDeterministicQuickAction('corporate_tax_cliff', customInputs);
  assert(corp.result.ok && !corp.summary.includes('[object Object]'), `Corp cliff summary broken: ${corp.summary}`);

  const exp = runDeterministicQuickAction('export_json', customInputs);
  assert(exp.result.ok && exp.summary.includes('PASS'), 'Deterministic export_json failed');

  // 7. Static Phase 2 invariants
  const webRoot = path.resolve('apps/web/src');
  const byokSrc = fs.readFileSync(path.join(webRoot, 'lib/byokStorage.ts'), 'utf8');
  assert(!byokSrc.includes('localStorage'), 'byokStorage.ts must NEVER reference localStorage');
  assert(byokSrc.includes('sessionStorage'), 'byokStorage.ts must use sessionStorage');

  const appSrc = fs.readFileSync(path.join(webRoot, 'App.tsx'), 'utf8');
  const binderCloseIdx = appSrc.indexOf('</div>\n      </div>');
  const copilotMountIdx = appSrc.indexOf('<CopilotDrawer');
  assert(binderCloseIdx > 0 && copilotMountIdx > binderCloseIdx, 'CopilotDrawer must be mounted outside .binder-sheet/.binder-shell-wrap');

  const etfSrc = fs.readFileSync(path.join(webRoot, 'components/EtfPortfolioBuilder.tsx'), 'utf8');
  const tunersSrc = fs.readFileSync(path.join(webRoot, 'components/PrecisionTuners.tsx'), 'utf8');
  assert(!etfSrc.includes('fetch(') && !tunersSrc.includes('fetch('), 'No raw fetch( in EtfPortfolioBuilder/PrecisionTuners');

  const stylesSrc = fs.readFileSync(path.join(webRoot, 'styles.css'), 'utf8');
  const tailCss = stylesSrc.slice(stylesSrc.indexOf('Phase 2: Hybrid Conversational Onboarding'));
  assert(tailCss.includes('@media print') && tailCss.includes('.copilot-drawer') && tailCss.includes('.ai-chat-panel'), 'Trailing @media print must hide Phase 2 chat/drawer');

  // Scan apps/web/src for forbidden headers, VITE LLM keys, and banned copy
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx|css)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  for (const file of walk(webRoot)) {
    const text = fs.readFileSync(file, 'utf8');
    assert(!text.includes('X-Fincorp-'), `Forbidden X-Fincorp- header in ${file}`);
    assert(!/VITE_(?:GEMINI|OPENAI|ANTHROPIC|LLM).*KEY/.test(text), `Forbidden VITE_* LLM key reference in ${file}`);
    if (file.includes('AiOnboardingChat') || file.includes('CopilotDrawer') || file.includes('ByokSettingsModal') || file.includes('aiClient') || file.includes('byokStorage')) {
      assert(!text.includes('주식회사') && !text.includes('(주)') && !text.includes('마찰'), `Forbidden copy term in ${file}`);
    }
  }

  console.log('ALL Phase 2 BYOK/client & static invariant checks passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
