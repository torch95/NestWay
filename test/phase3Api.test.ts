import assert from 'node:assert/strict';
import fs from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import path from 'node:path';
import {
  checkAssistantOutputGuardrails,
  executeTool,
} from '../packages/agent/src/index';
import { DEFAULT_SIMULATION_INPUTS } from '../packages/engine/src/index';
import { createApiServer } from '../apps/web/api/src/app';
import {
  createSessionStore,
  scrubSecret,
  signProToken,
} from '../apps/web/api/src/security';
import {
  consumeSseStream,
  createSseParser,
  runByokChatTurn,
  scrubApiKey,
} from '../apps/web/src/lib/aiClient';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

interface RawHttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

function rawRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string | BufferInstance
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res: IncomingMessage) => {
        const chunks: BufferInstance[] = [];
        res.on('data', (c: BufferInstance) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function parseSseEvents(text: string): Array<{ event: string; data: Record<string, unknown> }> {
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  const parser = createSseParser((ev) => {
    out.push({
      event: ev.event,
      data: (ev.data && typeof ev.data === 'object' ? ev.data : { raw: ev.data }) as Record<
        string,
        unknown
      >,
    });
  });
  parser.push(text);
  parser.flush();
  return out;
}

async function withServer(
  opts: Parameters<typeof createApiServer>[0],
  fn: (port: number, handle: ReturnType<typeof createApiServer>) => Promise<void>
) {
  const handle = createApiServer(opts);
  await new Promise<void>((resolve) => handle.server.listen(0, '127.0.0.1', () => resolve()));
  const addr = handle.server.address();
  assert(addr && typeof addr === 'object');
  try {
    await fn(addr.port, handle);
  } finally {
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  }
}

async function main() {
  console.log('Running Phase 3 API proxy, cost control, OCR & SSE tests...');

  const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  const TEST_PRO_SECRET = 'test-pro-secret-0123456789abcdef';
  const TEST_GEMINI_KEY = 'AIzaSyFakeServerKeyForUnitTestsOnly_999';

  await test('GET /api/ai/health returns safe metadata without leaking secrets', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          turnstileSecretKey: 'turnstile-secret-never-leak',
          onboardingMaxTurns: 12,
        },
      },
      async (port) => {
        const res = await rawRequest(port, 'GET', '/api/ai/health');
        assert.equal(res.status, 200);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['referrer-policy'], 'no-referrer');
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
        assert(!res.text.includes(TEST_GEMINI_KEY));
        assert(!res.text.includes('turnstile-secret-never-leak'));
        assert(!res.text.includes(TEST_SESSION_SECRET));
        const json = JSON.parse(res.text);
        assert.equal(json.status, 'ok');
        assert.equal(json.onboardingMaxTurns, 12);
        assert.deepEqual(json.providersConfigured, { gemini: true, openai: false, anthropic: false });
        assert.equal(json.ocrAvailable, true);
        assert.equal(json.turnstileRequired, true);
      }
    );
  });

  await test('POST /api/ai/onboarding SSE headers, event sequence, tool patching & guardrail disclaimer', async () => {
    const capturedRoutes: Array<{ tier: string; model: string }> = [];
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          onboardingMaxTurns: 3,
        },
        turnstileVerifier: async (token) =>
          token === 'good-token'
            ? { ok: true }
            : { ok: false, status: 403, code: 'TURNSTILE_INVALID', message: 'invalid turnstile' },
        llmAdapter: {
          async runTurn(input) {
            capturedRoutes.push({ tier: input.route.tier, model: input.route.model });
            const patchRes = executeTool('patch_profile', {
              currentInputs: input.currentInputs,
              patch: { transition: { targetRetirementAgeSelf: 63 } },
            });
            if (!patchRes.ok) throw new Error(patchRes.error.message);
            const data = patchRes.data as {
              inputs: typeof DEFAULT_SIMULATION_INPUTS;
              changedFields: string[];
              warnings: string[];
            };
            input.callbacks?.onTool?.('patch_profile', true);
            input.callbacks?.onPatch?.(data.inputs, data.changedFields, data.warnings);
            const reply = '무조건 성실신고 회피 보장됩니다. 은퇴 63세로 반영했습니다.';
            input.callbacks?.onDelta?.(reply.slice(0, 12));
            input.callbacks?.onDelta?.(reply.slice(12));
            const guardrail = checkAssistantOutputGuardrails(reply, {
              includesCorporateGuidance: true,
              includesSincereFiling: true,
            });
            return {
              replyText: reply,
              toolCalls: [{ name: 'patch_profile', ok: true }],
              guardrail,
              latestInputs: data.inputs,
              roundsUsed: 2,
            };
          },
        },
      },
      async (port) => {
        const res = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          {
            'Content-Type': 'application/json',
            'X-NestWay-Turnstile-Token': 'good-token',
          },
          JSON.stringify({
            userMessage: '은퇴 나이를 63세로 바꿔줘',
            currentInputs: {
              ...DEFAULT_SIMULATION_INPUTS,
              transition: { ...DEFAULT_SIMULATION_INPUTS.transition, targetRetirementAgeSelf: 58 },
            },
          })
        );
        assert.equal(res.status, 200);
        assert.match(String(res.headers['content-type']), /^text\/event-stream/i);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.headers['x-accel-buffering'], 'no');
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['referrer-policy'], 'no-referrer');
        assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);

        assert.equal(capturedRoutes[0].tier, 'fast');

        const events = parseSseEvents(res.text);
        const names = events.map((e) => e.event);
        assert.deepEqual(names, ['session', 'meta', 'tool', 'patch', 'delta', 'delta', 'done']);
        assert.equal(events[0].data.turn, 1);
        assert.equal(events[0].data.remainingTurns, 2);
        assert.equal(events[0].data.maxTurns, 3);
        const patchedInputs = events[3].data.inputs as typeof DEFAULT_SIMULATION_INPUTS;
        assert.equal(patchedInputs.transition.targetRetirementAgeSelf, 63);
        const warnings = events[6].data.guardrailWarnings as string[];
        assert(warnings.length > 0, 'Guardrail must warn on evasion claim');
        assert(String(events[6].data.requiredDisclaimer).includes('세무사법'));
      }
    );
  });

  await test('Turnstile enforcement: missing/invalid -> 403, missing secret in production -> fail-closed 503', async () => {
    await withServer(
      {
        config: {
          nodeEnv: 'production',
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          turnstileSecretKey: '',
          allowDevNoTurnstile: false,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            return {
              replyText: 'ok',
              toolCalls: [],
              guardrail: { safe: true, warnings: [], requiredDisclaimer: 'd', detectedPiiTypes: [] },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        const res = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(res.status, 503);
        assert.equal(JSON.parse(res.text).code, 'TURNSTILE_NOT_CONFIGURED');
      }
    );

    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
        turnstileVerifier: async (token) =>
          token === 'ok'
            ? { ok: true }
            : { ok: false, status: 403, code: 'TURNSTILE_INVALID', message: 'nope' },
        llmAdapter: {
          async runTurn(input) {
            return {
              replyText: 'ok',
              toolCalls: [],
              guardrail: { safe: true, warnings: [], requiredDisclaimer: 'd', detectedPiiTypes: [] },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        const miss = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(miss.status, 403);
        const bad = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json', 'X-NestWay-Turnstile-Token': 'bad' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(bad.status, 403);
      }
    );
  });

  await test('Free onboarding turn cap, tampered token 401, and replay protection', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          onboardingMaxTurns: 2,
          allowDevNoTurnstile: true,
        },
        llmAdapter: {
          async runTurn(input) {
            return {
              replyText: 'ok',
              toolCalls: [],
              guardrail: { safe: true, warnings: [], requiredDisclaimer: 'd', detectedPiiTypes: [] },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        const r1 = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '1턴' })
        );
        assert.equal(r1.status, 200);
        const token = String(parseSseEvents(r1.text)[0].data.token);

        const r2 = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json', 'X-NestWay-Session': token },
          JSON.stringify({ userMessage: '2턴' })
        );
        assert.equal(r2.status, 200);
        assert.equal(parseSseEvents(r2.text)[0].data.remainingTurns, 0);

        // Replay exact same token — must hit 429 cap with Korean guidance.
        const r3 = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json', 'X-NestWay-Session': token },
          JSON.stringify({ userMessage: '3턴' })
        );
        assert.equal(r3.status, 429);
        assert.match(JSON.parse(r3.text).message, /슬라이더|Pro|BYOK/);

        // Tampered token rejected with 401.
        const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
        const r4 = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json', 'X-NestWay-Session': tampered },
          JSON.stringify({ userMessage: '위조' })
        );
        assert.equal(r4.status, 401);
      }
    );

    // Unknown sid signed with valid secret must also be rejected (prevents replay/forged counter reset).
    const s1 = createSessionStore({ secret: TEST_SESSION_SECRET, maxTurns: 2 });
    const s2 = createSessionStore({ secret: TEST_SESSION_SECRET, maxTurns: 2 });
    const minted = s1.mint();
    assert.equal(s2.consumeTurn(minted.token).ok, false);
  });

  await test('POST /api/ai/copilot auth (402), Pro token unlimited, BYOK pass-through & intent routing', async () => {
    const routes: Array<{ tier: string; model: string; authKey: string }> = [];
    const byokKey = 'sk-byok-secret-never-store-12345';
    const validPro = signProToken(TEST_PRO_SECRET, { sub: 'user-pro', ttlMs: 60_000 });
    const expiredPro = signProToken(TEST_PRO_SECRET, {
      sub: 'user-exp',
      nowMs: Date.now() - 120_000,
      ttlMs: 60_000,
    });

    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          onboardingMaxTurns: 1,
        },
        llmAdapter: {
          async runTurn(input) {
            routes.push({
              tier: input.route.tier,
              model: input.route.model,
              authKey: input.route.apiKey,
            });
            if (input.userMessage === 'TRIGGER_LEAK') {
              throw new Error(`Upstream rejected key=${input.route.apiKey}`);
            }
            return {
              replyText: `done:${input.route.tier}`,
              toolCalls: [],
              guardrail: { safe: true, warnings: [], requiredDisclaimer: 'd', detectedPiiTypes: [] },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        // Unauthenticated -> 402
        const noAuth = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(noAuth.status, 402);

        // Expired Pro token -> 402
        const exp = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': expiredPro },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(exp.status, 402);

        // Pro token simple prompt -> fast tier
        const proFast = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': validPro },
          JSON.stringify({ userMessage: '안녕하세요 요약해줘' })
        );
        assert.equal(proFast.status, 200);
        assert.equal(parseSseEvents(proFast.text)[0].data.modelTier, 'fast');

        // Pro token complex tax/corp prompt -> strong tier
        const proStrong = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': validPro },
          JSON.stringify({ userMessage: '가족법인 성실신고 22%와 Plan B 시나리오 비교해줘' })
        );
        assert.equal(proStrong.status, 200);
        assert.equal(parseSseEvents(proStrong.text)[0].data.modelTier, 'strong');

        // BYOK pass-through -> works, scrubs key on error, never leaked in response
        const byokOk = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          {
            'Content-Type': 'application/json',
            'X-NestWay-BYOK-Provider': 'openai',
            'X-NestWay-BYOK-Key': byokKey,
            'X-NestWay-BYOK-Model': 'gpt-4.1-mini',
          },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(byokOk.status, 200);
        assert(!byokOk.text.includes(byokKey));
        assert.equal(routes[routes.length - 1].authKey, byokKey);

        const byokErr = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          {
            'Content-Type': 'application/json',
            'X-NestWay-BYOK-Provider': 'openai',
            'X-NestWay-BYOK-Key': byokKey,
          },
          JSON.stringify({ userMessage: 'TRIGGER_LEAK' })
        );
        assert.equal(byokErr.status, 200);
        assert(!byokErr.text.includes(byokKey), 'BYOK key must be scrubbed from SSE errors');
        assert(byokErr.text.includes('[REDACTED_KEY]'));
      }
    );
  });

  await test('POST /api/ocr/extract magic bytes, oversize 413, buffer zero-fill (ok+error), allowlist & zero fs imports', async () => {
    const ocrSource = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/web/api/src/ocr.ts'),
      'utf8'
    );
    assert(!/\bnode:fs\b|\bfrom\s+['"]fs['"]/.test(ocrSource), 'ocr.ts must have ZERO fs imports');

    const observedBuffers: Uint8Array[] = [];
    let shouldThrow = false;

    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          ocrMaxBytes: 1024,
          allowDevNoTurnstile: true,
        },
        ocrAdapter: {
          async extract(input) {
            observedBuffers.push(input.imageBuffer);
            if (shouldThrow) throw new Error(`ocr boom ${input.route.apiKey}`);
            return {
              rawPatch: {
                pension: {
                  expectedMonthlyPensionSelf: 1_850_000,
                  secretRrnField: '900101-1234567',
                },
                evilSection: { foo: 'bar' },
              },
            };
          },
        },
      },
      async (port, handle) => {
        const session = handle.sessionStore.mint().token;

        // Unauthenticated -> 402
        const unauth = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png' },
          VALID_PNG
        );
        assert.equal(unauth.status, 402);

        // Spoofed Content-Type: image/png with non-PNG bytes -> 415
        const spoofed = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Session': session },
          Buffer.from('not-a-real-png-file-at-all')
        );
        assert.equal(spoofed.status, 415);

        // Oversize -> 413
        const big = Buffer.concat([VALID_PNG, Buffer.alloc(1200, 0x41)]);
        const tooBig = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Session': session },
          big
        );
        assert.equal(tooBig.status, 413);

        // PNG, JPEG, WebP magic-byte pass + sanitization + buffer zeroed!
        for (const [mime, buf] of [
          ['image/png', VALID_PNG],
          ['image/jpeg', VALID_JPEG],
          ['image/webp', VALID_WEBP],
        ] as const) {
          const ok = await rawRequest(
            port,
            'POST',
            '/api/ocr/extract',
            { 'Content-Type': mime, 'X-NestWay-Session': session },
            buf
          );
          assert.equal(ok.status, 200);
          const json = JSON.parse(ok.text);
          assert.equal(json.requiresUserConfirmation, true);
          assert.equal(json.discardedFromMemory, true);
          assert.equal(json.candidatePatch.pension.expectedMonthlyPensionSelf, 1_850_000);
          assert.equal(json.candidatePatch.pension.secretRrnField, undefined);
          assert.equal(json.candidatePatch.evilSection, undefined);
          assert(json.warnings.length >= 2);
          const lastBuf = observedBuffers[observedBuffers.length - 1];
          assert(lastBuf.every((b) => b === 0), 'imageBuffer must be zero-filled in finally');
        }

        // Adapter error still zeros imageBuffer AND scrubs server key!
        shouldThrow = true;
        const errRes = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Session': session },
          VALID_PNG
        );
        assert.equal(errRes.status, 502);
        assert(!errRes.text.includes(TEST_GEMINI_KEY));
        assert(errRes.text.includes('[REDACTED_KEY]'));
        const errBuf = observedBuffers[observedBuffers.length - 1];
        assert(errBuf.every((b) => b === 0), 'imageBuffer must be zero-filled even on error');
      }
    );
  });

  await test('Honest 503 when no LLM or OCR key/adapter is configured', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: '', openai: '', anthropic: '' },
          allowDevNoTurnstile: true,
        },
      },
      async (port, handle) => {
        const res = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(res.status, 503);
        assert.equal(JSON.parse(res.text).code, 'PROVIDER_NOT_CONFIGURED');

        const sess = handle.sessionStore.mint().token;
        const ocrRes = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Session': sess },
          VALID_PNG
        );
        assert.equal(ocrRes.status, 503);
        assert.equal(JSON.parse(ocrRes.text).code, 'OCR_NOT_CONFIGURED');
      }
    );
  });

  await test('CORS allowlist & prototype pollution rejection (400)', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          corsAllowedOrigins: ['http://localhost:5173'],
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
      },
      async (port) => {
        const allowed = await rawRequest(port, 'OPTIONS', '/api/ai/health', {
          Origin: 'http://localhost:5173',
        });
        assert.equal(allowed.status, 204);
        assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173');
        assert.notEqual(allowed.headers['access-control-allow-origin'], '*');

        const denied = await rawRequest(port, 'OPTIONS', '/api/ai/health', {
          Origin: 'https://evil.example',
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers['access-control-allow-origin'], undefined);

        const proto = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          '{"userMessage":"hi","currentInputs":{"__proto__":{"polluted":true}}}'
        );
        assert.equal(proto.status, 400);
        assert.equal(JSON.parse(proto.text).code, 'FORBIDDEN_KEY');

        const ctor = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          '{"userMessage":"hi","constructor":{}}'
        );
        assert.equal(ctor.status, 400);
        assert.equal(JSON.parse(ctor.text).code, 'FORBIDDEN_KEY');
      }
    );
  });

  await test('No forbidden X-Fincorp-* headers anywhere in apps/web/api/ or apps/web/src/', () => {
    const forbidden = ['X-Fincorp-Session', 'X-Fincorp-Owner-Token'];
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'dist' || entry.name === 'node_modules') continue;
          files.push(...walk(full));
        } else if (/\.(ts|tsx|js|mjs|css|json)$/.test(entry.name)) {
          files.push(full);
        }
      }
      return files;
    };
    for (const root of ['apps/web/api', 'apps/web/src']) {
      for (const file of walk(path.resolve(process.cwd(), root))) {
        const content = fs.readFileSync(file, 'utf8');
        for (const hdr of forbidden) {
          assert(!content.includes(hdr), `Forbidden header ${hdr} found in ${file}`);
        }
      }
    }
  });

  await test('Backlog #1: scrubApiKey/scrubSecret handles JSON-escaped, offset-240 straddle, and >500 cap', async () => {
    const keyWithQuotes = 'sk-test-"quoted"\\key_123456';
    const jsonEscaped = JSON.stringify(keyWithQuotes).slice(1, -1);
    assert(scrubApiKey(`err: ${jsonEscaped}`, keyWithQuotes).includes('[REDACTED_KEY]'));
    assert(!scrubApiKey(`err: ${jsonEscaped}`, keyWithQuotes).includes('quoted'));
    assert(!scrubSecret(`err: ${jsonEscaped}`, keyWithQuotes).includes('quoted'));

    const straddleKey = 'SECRET_STRADDLE_0123456789_XYZ';
    const prefix = 'x'.repeat(232); // key starts at 232, straddles 240!
    const mockFetch = (async () =>
      ({
        ok: false,
        status: 500,
        statusText: 'ERR',
        headers: new Headers(),
        text: async () => `${prefix}${straddleKey} trailing`,
      }) as Response) as typeof fetch;

    await assert.rejects(
      () =>
        runByokChatTurn({
          config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: straddleKey },
          history: [],
          userMessage: 'hi',
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          fetchImpl: mockFetch,
        }),
      (err: Error) => {
        assert(!err.message.includes('SECRET_STRADDLE'), `Leaked key prefix: ${err.message}`);
        return true;
      }
    );

    const longErrMsg = 'A'.repeat(900);
    const mockLongFetch = (async () =>
      ({
        ok: false,
        status: 400,
        statusText: 'BAD',
        headers: new Headers(),
        text: async () => JSON.stringify({ error: { message: longErrMsg } }),
      }) as Response) as typeof fetch;

    await assert.rejects(
      () =>
        runByokChatTurn({
          config: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-clean-key' },
          history: [],
          userMessage: 'hi',
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          fetchImpl: mockLongFetch,
        }),
      (err: Error) => {
        assert(err.message.length <= 530, `Expected capped message, got length ${err.message.length}`);
        return true;
      }
    );
  });

  await test('Frontend SSE parser handles chunk splits, CRLF, patch, delta, and error events', async () => {
    const raw = [
      'event: patch\r\ndata: {"changedFields":["asset.totalInvestment"]}\r\n\r\n',
      'event: delta\r\ndata: {"text":"안녕"}\r\n\r\n',
      'event: error\r\ndata: {"message":"boom"}\r\n\r\n',
    ].join('');
    const bytes = new TextEncoder().encode(raw);
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= bytes.length) {
          controller.close();
          return;
        }
        // Split aggressively every 7 bytes to test cross-chunk framing.
        controller.enqueue(bytes.slice(idx, idx + 7));
        idx += 7;
      },
    });
    const events: Array<{ event: string; data: unknown }> = [];
    await consumeSseStream(stream, (ev) => events.push(ev));
    assert.deepEqual(
      events.map((e) => e.event),
      ['patch', 'delta', 'error']
    );
    assert.deepEqual(events[0].data, { changedFields: ['asset.totalInvestment'] });
    assert.deepEqual(events[1].data, { text: '안녕' });
    assert.deepEqual(events[2].data, { message: 'boom' });
  });

  console.log(`Phase 3 API tests passed (${passed} checks).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
