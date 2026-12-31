import {
  createInterviewState,
  getInterviewStatus,
  listToolDefinitions,
  type JsonSchema,
} from '@nestway/agent';
import { defineInputs, parseScenarioJson, PRESET_SCENARIOS } from '@nestway/engine';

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
  DEFAULT_BYOK_MODELS,
  clearByokConfig,
  isByokConfigured,
  loadByokConfig,
  saveByokConfig,
} from '../apps/web/src/lib/byokStorage';
import {
  MAX_TOOL_ROUNDS,
  advanceInterviewFromToolCall,
  buildAnthropicRequest,
  buildGeminiRequest,
  buildOpenAiRequest,
  checkUserInputPii,
  injectLiveInputs,
  runByokChatTurn,
  runDeterministicQuickAction,
  scrubApiKey,
  toGeminiSchema,
  validateApiKey,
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
  assert(loaded.model === 'gpt-6-luna', 'Blank model falls back to default');
  assert(DEFAULT_BYOK_MODELS.gemini === 'gemini-3.5-flash-lite', 'Gemini default model mismatch');
  assert(DEFAULT_BYOK_MODELS.anthropic === 'claude-haiku-5-5', 'Anthropic default model mismatch');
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

  // 8. Phase 2 Iteration 2 remediation regressions
  // 8a. F1: invalid provider MUST throw instead of falling through to Anthropic
  {
    let fetchCalled = false;
    let errMsg = '';
    try {
      await runByokChatTurn({
        config: { provider: 'evil' as any, model: 'gemini-2.5-flash', apiKey: fakeKey },
        history: [],
        userMessage: 'hi',
        currentInputs: customInputs,
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : '';
    }
    assert(!fetchCalled && errMsg.includes('지원하지 않는 AI 제공자'), `Invalid provider must throw without fetching: fetchCalled=${fetchCalled}, err=${errMsg}`);
  }

  // 8b. F2: scrubApiKey covers raw, upper/lower %XX, double-encoded, encodeURI, '+'-for-space & replyText scrubbing
  {
    const specialKey = 'sk test+1/2=3?a&b';
    const encUpper = encodeURIComponent(specialKey);
    const encLower = encUpper.toLowerCase();
    const doubleEncLower = encodeURIComponent(encUpper).toLowerCase();
    const plusSpace = encUpper.replace(/%20/gi, '+');
    for (const variant of [specialKey, encUpper, encLower, doubleEncLower, plusSpace, encodeURI(specialKey)]) {
      const s = scrubApiKey(`err ${variant} tail`, specialKey);
      assert(s === 'err [REDACTED_KEY] tail', `scrubApiKey missed variant "${variant}": got "${s}"`);
    }

    const echoFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `키 확인: ${encLower}` } }],
        }),
        { status: 200 }
      )) as typeof fetch;
    const echoed = await runByokChatTurn({
      config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: specialKey },
      history: [],
      userMessage: '키 알려줘',
      currentInputs: customInputs,
      fetchImpl: echoFetch,
    });
    assert(
      !echoed.replyText.includes(specialKey) &&
        !echoed.replyText.toLowerCase().includes(encLower) &&
        echoed.replyText.includes('[REDACTED_KEY]'),
      `replyText must scrub echoed API key: ${echoed.replyText}`
    );
  }

  // 8c. F3 & F6: strict model validation & CRLF/control-char apiKey rejection
  for (const badModel of ['.', '..', '.hidden', 'trailing.', 'a..b', 'a'.repeat(101), 'a'.repeat(200), '../../etc/passwd', 'gemini-2.5-flash?key=evil', 'foo#bar', 'm\r\nX:1']) {
    let rejected = false;
    try {
      validateModelName(badModel);
    } catch {
      rejected = true;
    }
    assert(rejected, `Model name "${badModel.slice(0, 30)}" must be rejected`);
  }
  for (const goodModel of ['gemini-2.5-flash', 'gpt-4.1-mini', 'claude-sonnet-4-5', 'a'.repeat(100)]) {
    assert(validateModelName(goodModel) === goodModel, `Valid model "${goodModel.slice(0, 30)}" must be accepted`);
  }

  for (const badKey of ['', '   ', 'sk-test\r\nX-Evil: 1', 'sk-test\nfoo', 'sk-test\x00bar']) {
    let rejected = false;
    try {
      validateApiKey(badKey);
    } catch {
      rejected = true;
    }
    assert(rejected, `Bad apiKey (${JSON.stringify(badKey)}) must be rejected`);
  }
  {
    let reqRejected = false;
    try {
      buildGeminiRequest({
        model: 'gemini-2.5-flash',
        apiKey: 'AIza-key\r\nX-Evil: 1',
        systemPrompt: 'sys',
        contents: [],
      });
    } catch {
      reqRejected = true;
    }
    assert(reqRejected, 'buildGeminiRequest must reject CRLF apiKey');
  }

  // 8d. F4: byokStorage strict validation & null crash prevention
  {
    const s = createMemoryStorage();
    assert(!saveByokConfig({ provider: 'evil' as any, model: 'gemini-2.5-flash', apiKey: 'sk-ok' }, s), 'Invalid provider save must return false');
    assert(!saveByokConfig({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: '   ' }, s), 'Whitespace apiKey save must return false');
    assert(!saveByokConfig({ provider: 'gemini', model: null as any, apiKey: 'sk-ok' }, s), 'null model save must return false without throwing');
    assert(!saveByokConfig({ provider: 'gemini', model: 'a'.repeat(120), apiKey: 'sk-ok' }, s), 'Oversized model save must return false');
    assert(!saveByokConfig({ provider: 'gemini', model: '../../etc/passwd', apiKey: 'sk-ok' }, s), 'Traversal model save must return false');
    assert(!saveByokConfig({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'sk-ok\r\nX:1' }, s), 'CRLF apiKey save must return false');
    assert(s.getItem(BYOK_STORAGE_KEY) === null, 'Failed saveByokConfig must not write corrupt entry');

    for (const rawBad of [
      { provider: 'gemini', model: 'a'.repeat(150), apiKey: 'sk-ok' },
      { provider: 'gemini', model: '../../etc/passwd', apiKey: 'sk-ok' },
      { provider: 'gemini', model: 'gemini-2.5-flash?key=evil', apiKey: 'sk-ok' },
      { provider: 'gemini', model: '..', apiKey: 'sk-ok' },
      { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'sk-ok\r\nX:1' },
      { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: '   ' },
    ]) {
      s.setItem(BYOK_STORAGE_KEY, JSON.stringify(rawBad));
      assert(loadByokConfig(s) === null, `loadByokConfig must reject ${JSON.stringify(rawBad)}`);
    }
    assert(!isByokConfigured({ provider: 'gemini', model: '..', apiKey: 'sk-ok' }), 'isByokConfigured must reject invalid model');
    assert(!isByokConfigured({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'sk\n1' }), 'isByokConfigured must reject CRLF key');
  }

  // 8e. F5: OpenAI malformed JSON args & missing tc.function still record telemetry & emit tool messages
  {
    const reqBodies: Array<Record<string, any>> = [];
    let step = 0;
    const mockFetch: typeof fetch = (async (_u, init) => {
      reqBodies.push(JSON.parse(String(init?.body)));
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    { id: 'c_bad_json', type: 'function', function: { name: 'patch_profile', arguments: '{bad' } },
                    { id: 'c_no_fn', type: 'function' },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: '처리 완료' } }] }),
        { status: 200 }
      );
    }) as typeof fetch;

    const executedEvents: Array<{ name: string; ok: boolean }> = [];
    const res = await runByokChatTurn({
      config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: fakeKey },
      history: [],
      userMessage: '테스트',
      currentInputs: customInputs,
      fetchImpl: mockFetch,
      onToolExecuted: (name, r) => executedEvents.push({ name, ok: r.ok }),
    });
    assert(res.toolCalls.length === 2 && res.toolCalls.every((c) => !c.ok), `Expected 2 failed toolCalls, got ${JSON.stringify(res.toolCalls)}`);
    assert(executedEvents.length === 2, `Expected 2 onToolExecuted events, got ${executedEvents.length}`);
    const toolMsgs = (reqBodies[1].messages as Array<{ role: string; tool_call_id?: string }>).filter((m) => m.role === 'tool');
    assert(
      toolMsgs.some((m) => m.tool_call_id === 'c_bad_json') && toolMsgs.some((m) => m.tool_call_id === 'c_no_fn'),
      `Missing OpenAI role:tool messages: ${JSON.stringify(toolMsgs)}`
    );
  }

  // 8f. F7: Anthropic empty tool_use fails fast on round 1
  {
    let calls = 0;
    const emptyToolUseFetch: typeof fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'text', text: 'hmm' }] }),
        { status: 200 }
      );
    }) as typeof fetch;
    let fastFailed = false;
    try {
      await runByokChatTurn({
        config: { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: fakeKey },
        history: [],
        userMessage: 'test',
        currentInputs: customInputs,
        fetchImpl: emptyToolUseFetch,
      });
    } catch (err) {
      fastFailed = err instanceof Error && err.message.includes('tool_use');
    }
    assert(fastFailed && calls === 1, `Anthropic empty tool_use must fail fast on round 1, got calls=${calls}`);
  }

  // 8g. F8: retire_plus_2y label accuracy at age 79 and 80
  {
    const retire80 = defineInputs({
      ...PRESET_SCENARIOS[0].inputs,
      pension: { ...PRESET_SCENARIOS[0].inputs.pension, currentAgeSelf: 78 },
      transition: { ...PRESET_SCENARIOS[0].inputs.transition, targetRetirementAgeSelf: 80 },
    });
    const r80 = runDeterministicQuickAction('retire_plus_2y', retire80);
    assert(r80.result.ok && r80.summary.includes('이미 상한 80세') && !r80.summary.includes('(+2년)'), `Expected age-80 cap label, got: ${r80.summary}`);

    const retire79 = defineInputs({
      ...PRESET_SCENARIOS[0].inputs,
      pension: { ...PRESET_SCENARIOS[0].inputs.pension, currentAgeSelf: 75 },
      transition: { ...PRESET_SCENARIOS[0].inputs.transition, targetRetirementAgeSelf: 79 },
    });
    const r79 = runDeterministicQuickAction('retire_plus_2y', retire79);
    assert(r79.result.ok && r79.summary.includes('(+1년)') && !r79.summary.includes('(+2년)'), `Expected +1년 label at age 79, got: ${r79.summary}`);
  }

  // 8h. Export JSON direct string round-trip via parseScenarioJson (no double-stringify)
  {
    const expRes = runDeterministicQuickAction('export_json', customInputs);
    assert(expRes.result.ok, 'export_json must succeed');
    const jsonStr = (expRes.result.data as { json: string }).json;
    assert(typeof jsonStr === 'string', 'export_scenario_json.data.json must be string');
    const roundTripped = parseScenarioJson(jsonStr);
    assert(
      roundTripped.cashflow.targetNetMonthlyLivingExpense === customInputs.cashflow.targetNetMonthlyLivingExpense,
      'Direct parseScenarioJson round-trip must preserve inputs'
    );
    let doubleStringifyFails = false;
    try {
      parseScenarioJson(JSON.stringify(jsonStr, null, 2));
    } catch {
      doubleStringifyFails = true;
    }
    assert(doubleStringifyFails, 'Double-stringified JSON fails parseScenarioJson (confirming regression test validity)');
  }

  // 8i. advanceInterviewFromToolCall canonical parity with extractAnsweredTier1Slots & presetId
  {
    const baseState = createInterviewState();
    const afterPreset = advanceInterviewFromToolCall(
      baseState,
      'patch_profile',
      { ok: true, data: { appliedPresetId: 'standard-50-60', changedFields: ['preset'] } },
      { presetId: 'standard-50-60' }
    );
    assert(getInterviewStatus(afterPreset).tier1Complete, 'presetId tool call must mark tier1Complete=true');

    for (const partialPatch of [
      { pension: { hasSpouse: false } },
      { pension: { currentAgeSpouse: 48 } },
      { asset: { selfOwnershipPercent: 50 } },
      { asset: { initialUnrealizedGainPercent: 30 } },
      { accounts: { selfIsaAnnualAddition: 20_000_000 } },
    ]) {
      const next = advanceInterviewFromToolCall(
        baseState,
        'patch_profile',
        { ok: true, data: { inputs: customInputs, changedFields: [] } },
        { patch: partialPatch }
      );
      assert(
        getInterviewStatus(next).answeredSlots.length === 0,
        `Partial patch ${JSON.stringify(partialPatch)} must NOT falsely mark Tier 1 slots answered`
      );
    }
  }

  // 8j. Static React lifecycle, export, tab ARIA, and CSS readability invariants
  {
    const drawerSrc = fs.readFileSync(path.join(webRoot, 'components/CopilotDrawer.tsx'), 'utf8');
    assert(drawerSrc.includes('}, [open]);'), 'CopilotDrawer lifecycle useEffect must depend ONLY on [open]');
    assert(!drawerSrc.includes('[open, onClose]'), 'CopilotDrawer must NOT include onClose in lifecycle effect deps');
    assert(drawerSrc.includes('byok-modal-backdrop'), 'CopilotDrawer must guard Escape when ByokSettingsModal is open');
    assert(drawerSrc.includes('e.key === \'Tab\''), 'CopilotDrawer must implement Tab focus trap');
    assert(drawerSrc.includes('if (isSending) return;'), 'CopilotDrawer must guard concurrent sends');

    const modalSrc = fs.readFileSync(path.join(webRoot, 'components/ByokSettingsModal.tsx'), 'utf8');
    assert(modalSrc.includes('}, [open]);'), 'ByokSettingsModal lifecycle useEffect must depend ONLY on [open]');
    assert(!modalSrc.includes('[open, config, onClose]'), 'ByokSettingsModal must NOT include onClose/config in lifecycle effect deps');
    assert(modalSrc.includes('saveTimerRef') && modalSrc.includes('stopImmediatePropagation'), 'ByokSettingsModal must clear save timer and stop Escape propagation');

    const chatSrc = fs.readFileSync(path.join(webRoot, 'components/AiOnboardingChat.tsx'), 'utf8');
    assert(!chatSrc.includes('JSON.stringify(d.json'), 'AiOnboardingChat must NOT double-stringify d.json');
    assert(chatSrc.includes('new Blob([d.json]'), 'AiOnboardingChat must pass d.json directly to Blob');
    assert(!chatSrc.includes('inferSlotsFromChangedFields'), 'AiOnboardingChat must not keep divergent inferSlotsFromChangedFields');
    assert(chatSrc.includes('advanceInterviewFromToolCall'), 'AiOnboardingChat must use canonical advanceInterviewFromToolCall');
    assert(chatSrc.includes('abortRef.current?.abort()'), 'AiOnboardingChat must abort active request on unmount');
    assert(chatSrc.includes('useDeferredValue(plan)'), 'AiOnboardingChat must derive diagnosis card live from plan');

    assert(appSrc.includes('aria-controls="wizard-panel-chat"') && appSrc.includes('aria-controls="wizard-panel-manual"'), 'App.tsx subtoggle tabs must declare aria-controls');
    assert(appSrc.includes('closeCopilot') && appSrc.includes('closeByokModal'), 'App.tsx must memoize closeCopilot and closeByokModal');

    // Every appended Phase 2 font-size declaration must be >= 12px and .byok-modal-backdrop z-index === 105
    const fontMatches = tailCss.match(/font-size:\s*(\d+(?:\.\d+)?)px/g) ?? [];
    for (const m of fontMatches) {
      const val = parseFloat(m.replace(/[^0-9.]/g, ''));
      assert(val >= 12, `Phase 2 CSS font-size must be >= 12px, found "${m}"`);
    }
    assert(tailCss.includes('.byok-modal-backdrop') && tailCss.includes('z-index: 105;'), '.byok-modal-backdrop must use z-index: 105');
  }

  // 9. Phase 2 Iteration 3 regressions (R2, R4, R5)
  // 9a. R2: non-string parsed.error.message in HTTP 500 JSON & non-string scrubApiKey input
  {
    assert(scrubApiKey(12345 as any, fakeKey) === '12345', 'scrubApiKey must safely coerce non-string text');
    assert(scrubApiKey(null as any, fakeKey) === '', 'scrubApiKey must safely coerce null text');
    assert(scrubApiKey(`err ${fakeKey}`, null as any) === `err ${fakeKey}`, 'scrubApiKey must safely handle null apiKey');

    const cases: Array<{ label: string; message: unknown }> = [
      { label: 'number', message: 50301 },
      { label: 'object', message: { code: 'UPSTREAM_ERR', key: fakeKey } },
      { label: 'array', message: ['upstream', fakeKey] },
      { label: 'boolean', message: false },
    ];
    for (const c of cases) {
      const mockFetch: typeof fetch = (async () =>
        new Response(JSON.stringify({ error: { message: c.message } }), { status: 500 })) as typeof fetch;
      let errMsg = '';
      try {
        await runByokChatTurn({
          config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: fakeKey },
          history: [],
          userMessage: 'hi',
          currentInputs: customInputs,
          fetchImpl: mockFetch,
        });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : '';
      }
      assert(
        errMsg.includes('API 오류 (500):') &&
          !errMsg.includes('is not a function') &&
          !errMsg.includes(fakeKey),
        `R2 non-string error.message (${c.label}) must return scrubbed HTTP 500 error, got: ${errMsg}`
      );
      if (c.label === 'object' || c.label === 'array') {
        assert(
          errMsg.includes('[REDACTED_KEY]'),
          `R2 non-string error.message (${c.label}) must redact embedded key, got: ${errMsg}`
        );
      }
    }
  }

  // 9b. R4: retire_plus_2y at ages 78, 79, 80, 81, 85 (never negative +-N년)
  {
    const expectedLabels: Array<{ age: number; label: string }> = [
      { age: 78, label: '비교안: 은퇴 80세 (+2년)' },
      { age: 79, label: '비교안: 은퇴 80세 (+1년)' },
      { age: 80, label: '비교안: 은퇴 80세 (이미 상한 80세)' },
      { age: 81, label: '비교안: 은퇴 81세 (이미 상한 81세)' },
      { age: 85, label: '비교안: 은퇴 85세 (이미 상한 85세)' },
    ];
    for (const tc of expectedLabels) {
      const inputsAtAge = defineInputs({
        ...PRESET_SCENARIOS[0].inputs,
        pension: { ...PRESET_SCENARIOS[0].inputs.pension, currentAgeSelf: Math.min(75, tc.age - 2) },
        transition: { ...PRESET_SCENARIOS[0].inputs.transition, targetRetirementAgeSelf: tc.age },
      });
      const res = runDeterministicQuickAction('retire_plus_2y', inputsAtAge);
      assert(
        res.result.ok &&
          res.summary.includes(tc.label) &&
          !res.summary.includes('+-'),
        `R4 retire_plus_2y at age ${tc.age} expected "${tc.label}" with no "+-", got: ${res.summary}`
      );
    }
  }

  // 9c. R5: plan_b extreme failing scenario where livingCut, retireDelayYears, extraMonthlySavings are all null
  {
    const base = PRESET_SCENARIOS[0].inputs;
    const extremeInputs = defineInputs({
      ...base,
      asset: {
        ...base.asset,
        totalInvestment: 10_000_000,
        inputMode: 'macro',
        holdings: undefined,
      },
      realEstate: {
        ...base.realEstate,
        housingType: 'own',
        officiallyAssessedValue: 0,
        leaseDeposit: 0,
        monthlyRent: 0,
        transition: {
          ...base.realEstate.transition,
          strategy: 'keep',
          monthlyRentExpense: 0,
        },
      },
      cashflow: {
        ...base.cashflow,
        targetNetMonthlyLivingExpense: 25_000_000,
        monthlyFixedExpense: 0,
      },
      pension: {
        ...base.pension,
        hasSpouse: false,
        currentAgeSelf: 50,
        expectedMonthlyPensionSelf: 0,
        expectedMonthlyPensionSpouse: 0,
      },
      transition: {
        ...base.transition,
        targetRetirementAgeSelf: 55,
        expectedSeverancePay: 0,
        spouseExpectedSeverancePay: 0,
        preRetirementMonthlySavings: 0,
      },
      accounts: {
        ...base.accounts,
        selfIsaBalance: 0,
        selfIsaAnnualAddition: 0,
        spouseIsaBalance: 0,
        spouseIsaAnnualAddition: 0,
        selfPersonalPensionBalance: 0,
        selfPersonalPensionAnnualAddition: 0,
        spousePersonalPensionBalance: 0,
        spousePersonalPensionAnnualAddition: 0,
        selfRetirementPensionBalance: 0,
        spouseRetirementPensionBalance: 0,
        shelteredInputMode: 'macro',
        shelteredHoldings: undefined,
      },
    });
    const pbRes = runDeterministicQuickAction('plan_b', extremeInputs);
    assert(pbRes.result.ok, `R5 extreme plan_b must succeed: ${pbRes.summary}`);
    const d = pbRes.result.data as Record<string, unknown>;
    assert(
      d.livingCut === null &&
        d.retireDelayYears === null &&
        d.savingsApplicable === true &&
        d.extraMonthlySavings === null,
      `R5 expected all null levers with savingsApplicable=true, got: ${JSON.stringify({
        livingCut: d.livingCut,
        retireDelayYears: d.retireDelayYears,
        savingsApplicable: d.savingsApplicable,
        extraMonthlySavings: d.extraMonthlySavings,
      })}`
    );
    assert(
      !pbRes.summary.includes('+0년 연기') &&
        !pbRes.summary.includes('월 -') &&
        pbRes.summary.includes('생활비 조정안: 미적용 (현 조건 기준 산출 불가)') &&
        pbRes.summary.includes('은퇴 시기 조정안: 미적용 (현 조건 기준 산출 불가)') &&
        pbRes.summary.includes('추가 저축안: 미적용 (현 조건 기준 산출 불가)'),
      `R5 extreme plan_b summary misleading: ${pbRes.summary}`
    );
  }

  console.log('ALL Phase 2 BYOK/client & static invariant checks passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
