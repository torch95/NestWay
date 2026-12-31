import assert from 'node:assert/strict';
import fs from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import {
  buildSystemPrompt,
  checkAssistantOutputGuardrails,
  executeTool,
} from '../packages/agent/src/index';
import {
  DEFAULT_SIMULATION_INPUTS,
  PRESET_SCENARIOS,
} from '../packages/engine/src/index';
import { createApiServer } from '../apps/web/api/src/app';
import { loadApiConfig } from '../apps/web/api/src/config';
import {
  createDefaultLlmAdapter,
  createDefaultOcrAdapter,
} from '../apps/web/api/src/providers';
import {
  createRateLimiter,
  createSessionStore,
  parseByokHeaders,
  readBodyLimited,
  scrubSecret,
  signProToken,
  verifyTurnstileToken,
} from '../apps/web/api/src/security';
import {
  consumeSseStream,
  createSseParser,
  extractOcrCandidatePatch,
  runByokChatTurn,
  runProxyChatTurn,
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
          turnstileSiteKey: '0x4AAAAAAATestPublicSiteKey',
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
        assert.equal(json.turnstileSiteKey, '0x4AAAAAAATestPublicSiteKey');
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
        const freeSession = handle.sessionStore.mint().token;
        const proToken = signProToken(TEST_PRO_SECRET, { sub: 'ocr-pro-user', ttlMs: 60_000 });
        const byokKey = 'sk-ocr-byok-pass-12345';

        // Unauthenticated -> 402 PRO_OR_BYOK_REQUIRED
        const unauth = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png' },
          VALID_PNG
        );
        assert.equal(unauth.status, 402);
        assert.equal(JSON.parse(unauth.text).code, 'PRO_OR_BYOK_REQUIRED');

        // Free onboarding session -> 402 PRO_OR_BYOK_REQUIRED (cost-control policy)
        const freeOcr = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Session': freeSession },
          VALID_PNG
        );
        assert.equal(freeOcr.status, 402);
        assert.equal(JSON.parse(freeOcr.text).code, 'PRO_OR_BYOK_REQUIRED');

        // Spoofed Content-Type: image/png with non-PNG bytes -> 415
        const spoofed = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
          Buffer.from('not-a-real-png-file-at-all')
        );
        assert.equal(spoofed.status, 415);

        // Oversize -> 413
        const big = Buffer.concat([VALID_PNG, Buffer.alloc(1200, 0x41)]);
        const tooBig = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
          big
        );
        assert.equal(tooBig.status, 413);

        // PNG, JPEG, WebP magic-byte pass + sanitization + buffer zeroed (Pro token)!
        for (const [mime, buf] of [
          ['image/png', VALID_PNG],
          ['image/jpeg', VALID_JPEG],
          ['image/webp', VALID_WEBP],
        ] as const) {
          const ok = await rawRequest(
            port,
            'POST',
            '/api/ocr/extract',
            { 'Content-Type': mime, 'X-NestWay-Pro-Token': proToken },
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

        // BYOK pass-through OCR -> 200
        const byokOk = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          {
            'Content-Type': 'image/png',
            'X-NestWay-BYOK-Provider': 'gemini',
            'X-NestWay-BYOK-Key': byokKey,
          },
          VALID_PNG
        );
        assert.equal(byokOk.status, 200);
        assert(!byokOk.text.includes(byokKey));
        assert(observedBuffers[observedBuffers.length - 1].every((b) => b === 0));

        // Adapter error still zeros imageBuffer AND scrubs server key!
        shouldThrow = true;
        const errRes = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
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
      async (port) => {
        const res = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({ userMessage: '안녕' })
        );
        assert.equal(res.status, 503);
        assert.equal(JSON.parse(res.text).code, 'PROVIDER_NOT_CONFIGURED');

        const proToken = signProToken(TEST_PRO_SECRET, { sub: 'ocr-503-user', ttlMs: 60_000 });
        const ocrRes = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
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

  await test('R2 regression: fake X-NestWay-Session cannot bypass IP rate limit & rateLimiter prunes expired', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          rateLimitMaxPerMin: 2,
        },
      },
      async (port) => {
        const statuses: number[] = [];
        for (let i = 0; i < 4; i++) {
          const r = await rawRequest(
            port,
            'POST',
            '/api/ai/copilot',
            {
              'Content-Type': 'application/json',
              'X-NestWay-Session': `fake-bypass-header-${i}`,
            },
            JSON.stringify({ userMessage: 'hi' })
          );
          statuses.push(r.status);
        }
        assert.deepEqual(statuses, [402, 402, 429, 429]);
      }
    );

    let now = 1_000_000;
    const limiter = createRateLimiter({
      maxPerMinute: 2,
      windowMs: 1000,
      maxKeys: 2,
      nowFn: () => now,
    });
    assert.equal(limiter.check('stale'), true);
    now += 1500; // 'stale' is now expired
    assert.equal(limiter.check('victim'), true);
    assert.equal(limiter.check('victim'), true);
    assert.equal(limiter.check('victim'), false);
    // Adding a new key must prune expired 'stale' before evicting active 'victim'
    assert.equal(limiter.check('other'), true);
    assert.equal(limiter.check('victim'), false);
  });

  await test('R2 regression: sessionStore.peek() returns null for evicted/foreign/expired sid and mint() respects maxEntries', () => {
    let now = 1_000_000;
    const s1 = createSessionStore({
      secret: TEST_SESSION_SECRET,
      maxTurns: 2,
      ttlMs: 10_000,
      maxEntries: 2,
      nowFn: () => now,
    });
    const s2 = createSessionStore({
      secret: TEST_SESSION_SECRET,
      maxTurns: 2,
      ttlMs: 10_000,
      nowFn: () => now,
    });
    const t1 = s1.mint();
    assert(s1.peek(t1.token) !== null);
    // Foreign store sharing secret must return null from peek()
    assert.equal(s2.peek(t1.token), null);

    // Evict t1 by minting 2 more with maxEntries: 2
    const t2 = s1.mint();
    const t3 = s1.mint();
    assert.equal(s1.peek(t1.token), null);
    assert(s1.peek(t2.token) !== null);
    assert(s1.peek(t3.token) !== null);

    // Expire t2 & t3
    now += 11_000;
    assert.equal(s1.peek(t2.token), null);
    assert.equal(s1.peek(t3.token), null);
  });

  await test('R2 regression: mid-SSE client disconnect triggers abortController.abort() on Node v22', async () => {
    let aborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
          allowDevNoTurnstile: true,
        },
        llmAdapter: {
          async runTurn(input) {
            input.signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
              },
              { once: true }
            );
            startedResolve();
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 250);
              input.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true }
              );
            });
            return {
              replyText: 'late',
              toolCalls: [],
              guardrail: { safe: true, warnings: [], requiredDisclaimer: 'd', detectedPiiTypes: [] },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        await new Promise<void>((resolve) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              method: 'POST',
              path: '/api/ai/onboarding',
              headers: { 'Content-Type': 'application/json' },
            },
            (res) => {
              res.once('data', () => {
                void started.then(() => {
                  req.destroy();
                  setTimeout(resolve, 60);
                });
              });
            }
          );
          req.on('error', () => {
            // expected after req.destroy()
          });
          req.write(JSON.stringify({ userMessage: 'abort me' }));
          req.end();
        });
        assert.equal(aborted, true, 'Upstream abort signal must fire on client disconnect');
      }
    );
  });

  await test('R2 regression: Content-Type text/plain rejected 415, non-canonical base64url rejected 401, 5000-depth JSON returns 400', async () => {
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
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
      async (port, handle) => {
        const plainOnb = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
          JSON.stringify({ userMessage: 'hi' })
        );
        assert.equal(plainOnb.status, 415);
        assert.equal(JSON.parse(plainOnb.text).code, 'UNSUPPORTED_MEDIA_TYPE');

        const proToken = signProToken(TEST_PRO_SECRET, { sub: 'ct-check', ttlMs: 60_000 });
        const plainCop = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'text/plain', 'X-NestWay-Pro-Token': proToken },
          JSON.stringify({ userMessage: 'hi' })
        );
        assert.equal(plainCop.status, 415);

        // Non-canonical base64url signatures
        const valid = handle.sessionStore.mint().token;
        const [ver, payloadB64, sigB64] = valid.split('.');
        const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const lastChar = sigB64[sigB64.length - 1];
        const flippedLast = alpha[(alpha.indexOf(lastChar) ^ 1) % alpha.length];
        const nonCanonicalSigs = [
          `${ver}.${payloadB64}.${sigB64}!`,
          `${ver}.${payloadB64}.${sigB64}==`,
          `${ver}.${payloadB64}.${sigB64.slice(0, -1)}${flippedLast}`,
        ];
        for (const badToken of nonCanonicalSigs) {
          const r = await rawRequest(
            port,
            'POST',
            '/api/ai/onboarding',
            { 'Content-Type': 'application/json', 'X-NestWay-Session': badToken },
            JSON.stringify({ userMessage: 'hi' })
          );
          assert.equal(r.status, 401, `Non-canonical token should fail 401: ${badToken}`);
        }

        // 5,000-level deeply nested JSON -> 400 (never 500 stack overflow)
        const deepJson = `${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}`;
        const deepRes = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          deepJson
        );
        assert.equal(deepRes.status, 400);
        const deepBody = JSON.parse(deepRes.text);
        assert(
          deepBody.code === 'JSON_TOO_DEEP' || deepBody.code === 'INVALID_JSON',
          `Unexpected code: ${deepBody.code}`
        );
      }
    );
  });

  await test('R2 regression: NODE_ENV=PRODUCTION fail-closed, strict Turnstile success===true, ASCII BYOK check & health turnstileRequired', async () => {
    const prodCfg = loadApiConfig({
      NODE_ENV: 'PRODUCTION',
      ALLOW_DEV_NO_TURNSTILE: 'true',
      ONBOARDING_MAX_TURNS: '15abc',
    });
    assert.equal(prodCfg.nodeEnv, 'production');
    assert.equal(prodCfg.sessionSecret, '');
    assert.equal(prodCfg.proTokenSecret, '');
    assert.equal(prodCfg.allowDevNoTurnstile, false);
    assert.equal(prodCfg.onboardingMaxTurns, 15);

    const nonAsciiByok = parseByokHeaders({
      'x-nestway-byok-provider': 'openai',
      'x-nestway-byok-key': 'sk-한글-secret',
    });
    assert.equal(nonAsciiByok.present && nonAsciiByok.ok, false);

    // Health reports turnstileRequired: true in production even when secret is empty
    await withServer(
      {
        config: {
          nodeEnv: 'production',
          turnstileSecretKey: '',
          allowDevNoTurnstile: false,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
      },
      async (port) => {
        const res = await rawRequest(port, 'GET', '/api/ai/health');
        assert.equal(res.status, 200);
        const json = JSON.parse(res.text);
        assert.equal(json.turnstileRequired, true);
        assert.equal(json.devMode, false);
      }
    );

    // Turnstile { success: "true" } and { success: 1 } must be rejected
    const origFetch = globalThis.fetch;
    try {
      for (const fakeSuccess of ['true', 1]) {
        globalThis.fetch = (async () =>
          ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers(),
            json: async () => ({ success: fakeSuccess }),
          }) as Response) as typeof fetch;
        const result = await verifyTurnstileToken({
          token: 'some-token',
          remoteIp: '127.0.0.1',
          secretKey: 'turnstile-secret',
          allowDevNoTurnstile: false,
          nodeEnv: 'production',
        });
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.status, 403);
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await test('R2 regression: non-JSON HTTP 200 does not leak key prefix, Anthropic empty tool_use fails in 1 call & prose JSON OCR', async () => {
    const straddleKey = 'sk-STRADDLE_SECRET_PREFIX_999';
    const llmNonJson = createDefaultLlmAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => `"${straddleKey}" not json`,
      }) as Response) as typeof fetch);

    await assert.rejects(
      () =>
        llmNonJson.runTurn({
          route: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: straddleKey, tier: 'fast', usingByok: true },
          history: [],
          userMessage: 'hi',
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          timeoutMs: 5000,
        }),
      (err: Error) => {
        assert(!err.message.includes('sk-STRADDLE'), `Leaked key prefix: ${err.message}`);
        return true;
      }
    );

    // Anthropic stop_reason === 'tool_use' with empty tool_use blocks fails in 1 call (not 6)
    let calls = 0;
    const llmEmptyToolUse = createDefaultLlmAdapter((async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () => JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'text', text: 'hmm' }] }),
      } as Response;
    }) as typeof fetch);

    await assert.rejects(() =>
      llmEmptyToolUse.runTurn({
        route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
        history: [],
        userMessage: 'hi',
        currentInputs: DEFAULT_SIMULATION_INPUTS,
        timeoutMs: 5000,
      })
    );
    assert.equal(calls, 1, `Expected 1 upstream call, got ${calls}`);

    // Anthropic OCR extracts prose-wrapped JSON object
    const ocrProse = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '분석 결과는 다음과 같습니다: {"patch":{"pension":{"expectedMonthlyPensionSelf":1500000}},"notes":["ok"]} 이상입니다.',
              },
            ],
          }),
      }) as Response) as typeof fetch);
    const extracted = await ocrProse.extract({
      route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
      imageBuffer: Buffer.from(VALID_PNG),
      mimeType: 'image/png',
      timeoutMs: 5000,
    });
    assert.deepEqual(extracted.rawPatch, { pension: { expectedMonthlyPensionSelf: 1_500_000 } });
  });

  await test('R2 regression: OCR JSON base64 mode validates base64, data URL MIME match & strips/rejects FORBIDDEN_KEY', async () => {
    const proToken = signProToken(TEST_PRO_SECRET, { sub: 'ocr-json-user', ttlMs: 60_000 });
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
        ocrAdapter: {
          async extract() {
            return {
              rawPatch: JSON.parse(
                '{"pension":{"expectedMonthlyPensionSelf":1230000},"__proto__":{"polluted":true}}'
              ),
            };
          },
        },
      },
      async (port) => {
        // Valid JSON base64
        const valid = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': proToken },
          JSON.stringify({
            imageBase64: `data:image/png;base64,${VALID_PNG.toString('base64')}`,
            mimeType: 'image/png',
          })
        );
        assert.equal(valid.status, 200);
        const validJson = JSON.parse(valid.text);
        assert.equal(validJson.discardedFromMemory, true);
        // OCR adapter output containing __proto__ is blocked by filterAllowedOcrPatch
        assert.equal(validJson.changedFields.length, 0);
        assert(validJson.warnings.some((w: string) => w.includes('__proto__')));

        // Trailing garbage -> 400 INVALID_BASE64
        const garbage = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': proToken },
          JSON.stringify({
            imageBase64: `${VALID_PNG.toString('base64')}!!!GARBAGE!!!`,
            mimeType: 'image/png',
          })
        );
        assert.equal(garbage.status, 400);
        assert.equal(JSON.parse(garbage.text).code, 'INVALID_BASE64');

        // Mismatched data: URL MIME -> 415
        const mismatch = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': proToken },
          JSON.stringify({
            imageBase64: `data:image/svg+xml;base64,${VALID_PNG.toString('base64')}`,
            mimeType: 'image/png',
          })
        );
        assert.equal(mismatch.status, 415);
      }
    );
  });

  await test('R2 regression: createSseParser handles split CR/LF & single-space data, runProxyChatTurn rejects premature EOF, extractOcrCandidatePatch scrubs errors', async () => {
    // \r | \n chunk split + single-space data:
    const splitEvents: Array<{ event: string; data: unknown }> = [];
    const p = createSseParser((ev) => splitEvents.push(ev));
    p.push('event: delta\r');
    p.push('\ndata: {"text":"유실테스트"}\r\n\r\n');
    p.push('event: delta\ndata:  two-spaces\n\n');
    p.flush();
    assert.deepEqual(splitEvents, [
      { event: 'delta', data: { text: '유실테스트' } },
      { event: 'delta', data: ' two-spaces' },
    ]);

    // runProxyChatTurn premature EOF throws instead of silently returning empty text
    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"partial"}\n\n'));
        controller.close();
      },
    });
    await assert.rejects(
      () =>
        runProxyChatTurn({
          endpoint: 'onboarding',
          history: [],
          userMessage: 'hi',
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers({ 'Content-Type': 'text/event-stream' }),
              body: truncatedStream,
            }) as Response) as typeof fetch,
        }),
      /done|종료/
    );

    // extractOcrCandidatePatch scrubs byokPassThrough.apiKey from network errors
    const secretOcrKey = 'sk-OCR-LEAK-777';
    const file = new File([VALID_PNG], 'cap.png', { type: 'image/png' });
    await assert.rejects(
      () =>
        extractOcrCandidatePatch({
          file,
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          byokPassThrough: { provider: 'openai', model: 'gpt-4.1-mini', apiKey: secretOcrKey },
          fetchImpl: (async () => {
            throw new Error(`network failed with key ${secretOcrKey}`);
          }) as typeof fetch,
        }),
      (err: Error) => {
        assert(!err.message.includes(secretOcrKey), `Leaked BYOK OCR key: ${err.message}`);
        assert(err.message.includes('[REDACTED_KEY]'));
        return true;
      }
    );
  });

  await test('R3 regression: sanitizeInterviewStatus dedups/caps, allowlists presetAppliedId & enforces strict booleans', async () => {
    let capturedStatus: Parameters<typeof buildSystemPrompt>[0] | undefined;
    const validPresetId = PRESET_SCENARIOS[0].id;

    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            capturedStatus = input.interviewStatus;
            return {
              replyText: 'ok',
              toolCalls: [],
              latestInputs: input.currentInputs,
              guardrail: checkAssistantOutputGuardrails('ok'),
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
          JSON.stringify({
            userMessage: '안녕',
            interviewStatus: {
              stage: 'welcome',
              answeredSlots: Array(50).fill('household_age_retirement'),
              triggeredBranches: Array(21_500).fill('corporate'),
              exploredBranches: Array(100).fill('plan_b'),
              presetAppliedId: 'bogus_preset\nINJECT',
              diagnosisCompleted: 'false',
              exported: 'false',
            },
          })
        );
        assert.equal(res.status, 200);
        assert(capturedStatus);
        assert.equal(capturedStatus.answeredSlots.length, 1);
        assert.equal(capturedStatus.triggeredBranches.length, 1);
        assert.equal(capturedStatus.exploredBranches.length, 1);
        assert.equal(capturedStatus.presetAppliedId, null);
        assert.equal(capturedStatus.diagnosisCompleted, false);
        assert.equal(capturedStatus.exported, false);
        assert.equal(capturedStatus.tier1Complete, false);
        const prompt = buildSystemPrompt(capturedStatus);
        assert(prompt.length < 10_000, `Prompt blew up to ${prompt.length} chars`);

        // Valid presetAppliedId yields consistent tier1Complete=true & nextQuestion=null even on welcome stage
        const resValidPreset = await rawRequest(
          port,
          'POST',
          '/api/ai/onboarding',
          { 'Content-Type': 'application/json' },
          JSON.stringify({
            userMessage: '안녕',
            interviewStatus: {
              stage: 'welcome',
              answeredSlots: [],
              presetAppliedId: validPresetId,
            },
          })
        );
        assert.equal(resValidPreset.status, 200);
        assert(capturedStatus);
        assert.equal(capturedStatus.presetAppliedId, validPresetId);
        assert.equal(capturedStatus.tier1Complete, true);
        assert.equal(capturedStatus.nextQuestion, null);
      }
    );
  });

  await test('R3 regression: SSE tool meta.args/result & patch.warnings scrub secrets', async () => {
    const secretKey = 'sk-proj-SUPER_SECRET_R3_KEY_987654';
    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            input.callbacks?.onTool?.('patch_profile', true, {
              args: { note: `leak-arg: ${secretKey}`, nested: [{ k: secretKey }] },
              result: { ok: true, appliedPresetId: `res-${secretKey}` },
            });
            input.callbacks?.onPatch?.(input.currentInputs, ['pension.currentAgeSelf'], [
              `warn: ${secretKey}`,
            ]);
            return {
              replyText: 'done',
              toolCalls: [{ name: 'patch_profile', ok: true }],
              latestInputs: input.currentInputs,
              guardrail: checkAssistantOutputGuardrails('done'),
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
          JSON.stringify({ userMessage: '테스트' })
        );
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), `SSE response leaked raw secret key: ${res.text}`);
        const events = parseSseEvents(res.text);
        const toolEv = events.find((e) => e.event === 'tool');
        assert(toolEv);
        assert(JSON.stringify(toolEv.data).includes('[REDACTED_KEY]'));
        const patchEv = events.find((e) => e.event === 'patch');
        assert(patchEv);
        assert(JSON.stringify(patchEv.data.warnings).includes('[REDACTED_KEY]'));
      }
    );
  });

  await test('R3 regression: readBodyLimited zeros raw chunks on normal end', async () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args);
    };
    const req = {
      headers: {},
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
        return this;
      },
      resume() {},
    } as unknown as IncomingMessage;
    const chunk1 = Buffer.from('SECRET_IMAGE_BYTES_1234');
    const chunk2 = Buffer.from('MORE_SECRET_BYTES_5678');
    const readPromise = readBodyLimited(req, 1024);
    emit('data', chunk1);
    emit('data', chunk2);
    emit('end');
    const result = await readPromise;
    assert.equal(result.ok, true);
    assert(result.ok);
    assert.equal(result.buffer.toString('utf8'), 'SECRET_IMAGE_BYTES_1234MORE_SECRET_BYTES_5678');
    assert(chunk1.every((b) => b === 0), 'chunk1 was not zeroed on normal end');
    assert(chunk2.every((b) => b === 0), 'chunk2 was not zeroed on normal end');
  });

  await test('R3 regression: OCR multi-candidate JSON/fence extractor, Gemini role lock & depth guard', async () => {
    // 1. Prose with leading {금액} and unclosed {
    const ocrLeadBrace = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '예시 {금액} 및 {미닫힘:\n{"patch":{"pension":{"currentAgeSelf":58}},"notes":[]}',
              },
            ],
          }),
      }) as Response) as typeof fetch);
    const out1 = await ocrLeadBrace.extract({
      route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
      imageBuffer: Buffer.from(VALID_PNG),
      mimeType: 'image/png',
      timeoutMs: 5000,
    });
    assert.deepEqual(out1.rawPatch, { pension: { currentAgeSelf: 58 } });

    // 2. Non-JSON markdown fence before ```json fence
    const ocrMultiFence = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: '```text\n참고 {항목}\n```\n```json\n{"patch":{"pension":{"expectedMonthlyPensionSelf":2100000}},"notes":[]}\n```',
              },
            ],
          }),
      }) as Response) as typeof fetch);
    const out2 = await ocrMultiFence.extract({
      route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
      imageBuffer: Buffer.from(VALID_PNG),
      mimeType: 'image/png',
      timeoutMs: 5000,
    });
    assert.deepEqual(out2.rawPatch, { pension: { expectedMonthlyPensionSelf: 2_100_000 } });

    // 3. Gemini keeps role === 'model' even if upstream content claims role: 'user'
    const capturedBodies: Array<{ contents?: Array<{ role?: string }> }> = [];
    let callIdx = 0;
    const geminiAdapter = createDefaultLlmAdapter((async (_url, init) => {
      callIdx += 1;
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (callIdx === 1) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'user',
                    parts: [{ functionCall: { name: 'run_retirement_diagnosis', args: {} } }],
                  },
                },
              ],
            }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: '완료' }] } }],
          }),
      } as Response;
    }) as typeof fetch);
    await geminiAdapter.runTurn({
      route: { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'g-test-key', tier: 'fast', usingByok: true },
      history: [],
      userMessage: '진단해줘',
      currentInputs: DEFAULT_SIMULATION_INPUTS,
      timeoutMs: 5000,
    });
    assert.equal(callIdx, 2);
    assert.equal(capturedBodies[1].contents?.[1]?.role, 'model');

    // 4. ocr.ts depth guard blocks deeply nested mock patch with warning (no 502 throw)
    const proToken = signProToken(TEST_PRO_SECRET, { sub: 'ocr-depth-user', ttlMs: 60_000 });
    let deepNode: Record<string, unknown> = { __proto__: { x: 1 } };
    for (let i = 0; i < 40; i++) {
      deepNode = { a: deepNode };
    }
    await withServer(
      {
        config: {
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: TEST_GEMINI_KEY, openai: '', anthropic: '' },
        },
        ocrAdapter: {
          async extract() {
            return { rawPatch: { asset: { holdings: [deepNode] } } };
          },
        },
      },
      async (port) => {
        const res = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
          VALID_PNG
        );
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text);
        assert.equal(body.changedFields.length, 0);
        assert(body.warnings.some((w: string) => w.includes('중첩 깊이')));
      }
    );
  });

  await test('R3 regression: aiClient reconciles tool result.ok=false and caps OCR thrown errors to 500 chars', async () => {
    const toolEvents: Array<{ name: string; ok: boolean; resultOk?: boolean }> = [];
    const sseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'event: tool\ndata: {"name":"run_retirement_diagnosis","ok":true,"result":{"ok":false}}\n\n' +
              'event: done\ndata: {"reply":"ok"}\n\n'
          )
        );
        controller.close();
      },
    });
    const turn = await runProxyChatTurn({
      endpoint: 'copilot',
      history: [],
      userMessage: '진단',
      currentInputs: DEFAULT_SIMULATION_INPUTS,
      proToken: 'dummy',
      onTool: (name, ok, meta) => toolEvents.push({ name, ok, resultOk: meta?.result?.ok }),
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'text/event-stream' }),
          body: sseStream,
        }) as Response) as typeof fetch,
    });
    assert.equal(turn.toolCalls[0]?.ok, false);
    assert.equal(toolEvents[0]?.ok, false);
    assert.equal(toolEvents[0]?.resultOk, false);

    // OCR 5,000-char thrown error is capped at 500 chars
    const file = new File([VALID_PNG], 'cap.png', { type: 'image/png' });
    await assert.rejects(
      () =>
        extractOcrCandidatePatch({
          file,
          currentInputs: DEFAULT_SIMULATION_INPUTS,
          proToken: 'dummy',
          fetchImpl: (async () => {
            throw new Error('E'.repeat(5_000));
          }) as typeof fetch,
        }),
      (err: Error) => {
        assert.equal(err.message.length, 500);
        return true;
      }
    );
  });

  await test('R4 regression: OCR JSON scan bounded on 30k unclosed braces & oversized upstream rejected', async () => {
    // 1. 30,000 unclosed '{' completes in < 50ms and throws clean invalid JSON error
    const ocrManyBraces = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            content: [{ type: 'text', text: '{'.repeat(30_000) }],
          }),
      }) as Response) as typeof fetch);
    const t0 = performance.now();
    await assert.rejects(
      () =>
        ocrManyBraces.extract({
          route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
          imageBuffer: Buffer.from(VALID_PNG),
          mimeType: 'image/png',
          timeoutMs: 5000,
        }),
      /유효한 JSON 객체 형식/
    );
    const elapsedMs = performance.now() - t0;
    assert(elapsedMs < 50, `Expected <50ms for 30k unclosed braces, got ${elapsedMs.toFixed(2)}ms`);

    // 2. 30,000 unclosed '{' followed by valid JSON still extracts cleanly in linear time
    const ocrBracesThenValid = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: `${'{'.repeat(30_000)}{"patch":{"pension":{"currentAgeSelf":59}},"notes":[]}`,
              },
            ],
          }),
      }) as Response) as typeof fetch);
    const t1 = performance.now();
    const outValid = await ocrBracesThenValid.extract({
      route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
      imageBuffer: Buffer.from(VALID_PNG),
      mimeType: 'image/png',
      timeoutMs: 5000,
    });
    assert(performance.now() - t1 < 50);
    assert.deepEqual(outValid.rawPatch, { pension: { currentAgeSelf: 59 } });

    // 3. Unclosed quote and leading {"key": "a}b prose before valid JSON still work
    for (const text of [
      '메타 {"broken\n{"patch":{"pension":{"currentAgeSelf":61}},"notes":[]}',
      '메타 {"key": "a}b\n{"patch":{"pension":{"currentAgeSelf":61}},"notes":[]}',
    ]) {
      const adapter = createDefaultOcrAdapter((async () =>
        ({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          text: async () => JSON.stringify({ content: [{ type: 'text', text }] }),
        }) as Response) as typeof fetch);
      const res = await adapter.extract({
        route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
        imageBuffer: Buffer.from(VALID_PNG),
        mimeType: 'image/png',
        timeoutMs: 5000,
      });
      assert.deepEqual(res.rawPatch, { pension: { currentAgeSelf: 61 } });
    }

    // 4. Oversized upstream OCR response (> 2 MB) rejected cleanly
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const ocrTooLarge = createDefaultOcrAdapter((async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        body: hugeStream,
      }) as unknown as Response) as typeof fetch);
    await assert.rejects(
      () =>
        ocrTooLarge.extract({
          route: { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-ant-test', tier: 'fast', usingByok: true },
          imageBuffer: Buffer.from(VALID_PNG),
          mimeType: 'image/png',
          timeoutMs: 5000,
        }),
      /UPSTREAM_RESPONSE_TOO_LARGE/
    );
  });

  await test('R4 regression: scrubValueSecrets scrubs keys, toJSON, non-plain objects, DAGs, SSE done/patch & OCR notes', async () => {
    const secretKey = 'sk-r4-SECRET_LEAK_GUARD_445566';
    class SecretCarrier {
      leak: string;
      constructor(s: string) {
        this.leak = s;
      }
    }
    let dag: Record<string, unknown> = { leaf: `v_${secretKey}` };
    for (let i = 0; i < 15; i++) {
      dag = { left: dag, right: dag };
    }
    const proToken = signProToken(TEST_PRO_SECRET, { sub: 'r4-scrub-user', ttlMs: 60_000 });
    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            const withToJson = {
              toJSON() {
                return { viaToJson: secretKey, [`k_${secretKey}`]: 1 };
              },
            };
            const protoEvil = JSON.parse(`{"__proto__":{"polluted":"${secretKey}"},"ok":1}`);
            input.callbacks?.onTool?.('patch_profile', true, {
              args: {
                [`key_${secretKey}`]: 'val',
                carrier: new SecretCarrier(secretKey),
                withToJson,
                protoEvil,
                dag,
              },
              result: { ok: true, [`res_${secretKey}`]: 'x' } as unknown as { ok: true },
            });
            const leakedHolding = {
              ticker: 'TEST',
              name: `ETF_${secretKey}`,
              market: 'KRX' as const,
              amount: 10_000_000,
              category: 'dividend',
              expenseRatio: 0.1,
              actualExpenseRatio: 0.15,
              dividendYield: 4.0,
              dividendCycle: 'Monthly' as const,
              expectedGrowthRate: 5.0,
              productType: 'domestic_listed' as const,
            };
            const leakedInputs = {
              ...input.currentInputs,
              asset: {
                ...input.currentInputs.asset,
                holdings: [leakedHolding],
              },
            };
            input.callbacks?.onPatch?.(leakedInputs, [`changed_${secretKey}`], [`warn_${secretKey}`]);
            return {
              replyText: 'done',
              toolCalls: [{ name: 'patch_profile', ok: true }],
              guardrail: {
                safe: false,
                warnings: [`gw_${secretKey}`],
                requiredDisclaimer: 'd',
                detectedPiiTypes: [],
              },
              latestInputs: leakedInputs,
              roundsUsed: 1,
            };
          },
        },
        ocrAdapter: {
          async extract() {
            return {
              rawPatch: {
                asset: {
                  holdings: [
                    {
                      ticker: 'OCR1',
                      name: `ETF_${secretKey}`,
                      market: 'KRX',
                      amount: 10_000_000,
                      category: 'growth',
                      expenseRatio: 0.1,
                      actualExpenseRatio: 0.15,
                      dividendYield: 2.0,
                      dividendCycle: 'Quarterly',
                      expectedGrowthRate: 6.0,
                      productType: 'domestic_listed',
                    },
                  ],
                },
              },
              notes: [`note_${secretKey}`],
            };
          },
        },
      },
      async (port) => {
        const t0 = performance.now();
        const res = await rawRequest(
          port,
          'POST',
          '/api/ai/copilot',
          { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': proToken },
          JSON.stringify({ userMessage: '테스트' })
        );
        const sseMs = performance.now() - t0;
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), 'SSE must not leak secret in keys/toJSON/non-plain/done/patch');
        assert(sseMs < 100, `Expected fast DAG scrubbing, got ${sseMs.toFixed(2)}ms`);
        assert(res.text.length < 50_000, `Expected bounded DAG SSE output, got ${res.text.length} bytes`);
        const events = parseSseEvents(res.text);
        const toolEv = events.find((e) => e.event === 'tool');
        assert(toolEv);
        const args = toolEv.data.args as Record<string, unknown>;
        assert.equal(args.carrier, '[NON_PLAIN_OBJECT]');
        assert.deepEqual(args.withToJson, {
          viaToJson: '[REDACTED_KEY]',
          'k_[REDACTED_KEY]': 1,
        });
        assert.equal(Object.prototype.hasOwnProperty.call(args.protoEvil, '__proto__'), false);
        assert.equal((args['key_[REDACTED_KEY]']), 'val');
        const patchEv = events.find((e) => e.event === 'patch');
        assert(patchEv);
        assert(JSON.stringify(patchEv.data.changedFields).includes('[REDACTED_KEY]'));
        assert(JSON.stringify(patchEv.data.inputs).includes('[REDACTED_KEY]'));
        const doneEv = events.find((e) => e.event === 'done');
        assert(doneEv);
        assert(JSON.stringify(doneEv.data.guardrailWarnings).includes('[REDACTED_KEY]'));
        assert(JSON.stringify(doneEv.data.latestInputs).includes('[REDACTED_KEY]'));

        // OCR warnings/notes scrubbed and shared holdings reference preserved
        const ocrRes = await rawRequest(
          port,
          'POST',
          '/api/ocr/extract',
          { 'Content-Type': 'image/png', 'X-NestWay-Pro-Token': proToken },
          VALID_PNG
        );
        assert.equal(ocrRes.status, 200);
        assert(!ocrRes.text.includes(secretKey), 'OCR response must scrub notes/warnings/patch');
        const ocrBody = JSON.parse(ocrRes.text);
        assert(ocrBody.warnings.some((w: string) => w.includes('note_[REDACTED_KEY]')));
        assert(Array.isArray(ocrBody.previewInputs.asset.holdings));
      }
    );
  });

  await test('R4 regression: aiClient non-boolean/missing result.ok consistency', async () => {
    for (const [resultJson, expectedOk] of [
      ['{"ok":"false"}', false],
      ['{"ok":0}', false],
      ['{"ok":null}', false],
      ['{"ok":false}', false],
      ['{"ok":true}', true],
      ['{}', true],
    ] as const) {
      const toolEvents: Array<{ ok: boolean; resultOk?: boolean }> = [];
      const sseStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `event: tool\ndata: {"name":"run_retirement_diagnosis","ok":true,"result":${resultJson}}\n\n` +
                'event: done\ndata: {"reply":"ok"}\n\n'
            )
          );
          controller.close();
        },
      });
      const turn = await runProxyChatTurn({
        endpoint: 'copilot',
        history: [],
        userMessage: '진단',
        currentInputs: DEFAULT_SIMULATION_INPUTS,
        proToken: 'dummy',
        onTool: (_name, ok, meta) => toolEvents.push({ ok, resultOk: meta?.result?.ok }),
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'text/event-stream' }),
            body: sseStream,
          }) as Response) as typeof fetch,
      });
      assert.equal(turn.toolCalls[0]?.ok, expectedOk, `result=${resultJson}`);
      assert.equal(toolEvents[0]?.ok, expectedOk, `onTool ok result=${resultJson}`);
      assert.equal(toolEvents[0]?.resultOk, expectedOk, `meta.result.ok result=${resultJson}`);
    }
  });

  await test('R4 regression: scrubSecret % case sensitivity, unicode escapes & readBodyLimited oversized first chunk zeroing', async () => {
    // Lowercase literal chars around % must NOT be over-redacted
    assert.equal(scrubSecret('hello abc%def world', 'ABC%DEF'), 'hello abc%def world');
    assert.equal(scrubSecret('hello ABC%dEF world', 'ABC%DEF'), 'hello [REDACTED_KEY] world');
    // JSON unicode escapes for + / =
    assert.equal(
      scrubSecret('err=sk\\u002ba\\u002fb\\u003dc!', 'sk+a/b=c'),
      'err=[REDACTED_KEY]!'
    );

    // Oversized first chunk zeroed immediately on 413
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args);
    };
    const req = {
      headers: { 'content-length': '5' },
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
        return this;
      },
      resume() {},
    } as unknown as IncomingMessage;
    const oversizedChunk = Buffer.from('SECRET_FIRST_CHUNK_BYTES');
    const readPromise = readBodyLimited(req, 10);
    emit('data', oversizedChunk);
    const result = await readPromise;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 413);
    assert(oversizedChunk.every((b) => b === 0), 'Oversized first chunk must be zeroed on 413');
  });

  await test('R5 regression: Buffer toJSON blocked, throwing getters safe, and SSE tool.name/done fields scrubbed', async () => {
    const secretKey = 'sk-r5-BUFFER_AND_SSE_SECRET_778899';
    const rawByteArrayJson = JSON.stringify(Array.from(Buffer.from(secretKey, 'utf8')));
    const proToken = signProToken(TEST_PRO_SECRET, { sub: 'r5-scrub-user', ttlMs: 60_000 });
    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            const buf = Buffer.from(secretKey, 'utf8');
            const bufSub = Buffer.from(`XX${secretKey}YY`, 'utf8').subarray(2, 2 + secretKey.length);
            const toJsonBuf = { toJSON: () => Buffer.from(secretKey, 'utf8') };
            const throwingToJsonGetter = {};
            Object.defineProperty(throwingToJsonGetter, 'toJSON', {
              get() {
                throw new Error(`toJSON getter boom ${secretKey}`);
              },
            });
            const throwingPropGetter = {};
            Object.defineProperty(throwingPropGetter, 'bad', {
              enumerable: true,
              get() {
                throw new Error(`prop getter boom ${secretKey}`);
              },
            });
            input.callbacks?.onTool?.(`tool_${secretKey}` as unknown as 'patch_profile', true, {
              args: {
                buf,
                bufSub,
                toJsonBuf,
                throwingToJsonGetter,
                throwingPropGetter,
              },
              result: { ok: true },
            });
            return {
              replyText: 'ok',
              toolCalls: [{ name: `call_${secretKey}` as unknown as 'patch_profile', ok: true }],
              guardrail: {
                safe: true,
                warnings: [],
                requiredDisclaimer: `disclaimer_${secretKey}`,
                detectedPiiTypes: [],
              },
              latestInputs: input.currentInputs,
              roundsUsed: 1,
            };
          },
        },
      },
      async (port) => {
        for (const [path, headers] of [
          [
            '/api/ai/onboarding',
            { 'Content-Type': 'application/json' },
          ],
          [
            '/api/ai/copilot',
            { 'Content-Type': 'application/json', 'X-NestWay-Pro-Token': proToken },
          ],
        ] as const) {
          const res = await rawRequest(
            port,
            'POST',
            path,
            headers,
            JSON.stringify({ userMessage: '테스트' })
          );
          assert.equal(res.status, 200, `${path} status`);
          assert(!res.text.includes(secretKey), `${path} must not leak raw secret`);
          assert(!res.text.includes(rawByteArrayJson), `${path} must not leak Buffer raw bytes`);
          const events = parseSseEvents(res.text);
          const toolEv = events.find((e) => e.event === 'tool');
          assert(toolEv, `${path} tool event`);
          assert.equal(toolEv.data.name, 'tool_[REDACTED_KEY]');
          const args = toolEv.data.args as Record<string, unknown>;
          assert.equal(args.buf, '[NON_PLAIN_OBJECT]');
          assert.equal(args.bufSub, '[NON_PLAIN_OBJECT]');
          assert.equal(args.toJsonBuf, '[NON_PLAIN_OBJECT]');
          assert.equal(args.throwingToJsonGetter, '[UNSERIALIZABLE]');
          assert.equal(args.throwingPropGetter, '[UNSERIALIZABLE]');
          const doneEv = events.find((e) => e.event === 'done');
          assert(doneEv, `${path} done event`);
          assert.deepEqual(doneEv.data.toolCalls, [{ name: 'call_[REDACTED_KEY]', ok: true }]);
          assert.equal(doneEv.data.requiredDisclaimer, 'disclaimer_[REDACTED_KEY]');
        }
      }
    );
  });

  await test('R5 regression: aiClient meta.result.ok consistent when ev.data.ok !== true and result.ok === true', async () => {
    for (const dataJson of [
      '{"name":"run_retirement_diagnosis","ok":false,"result":{"ok":true}}',
      '{"name":"run_retirement_diagnosis","ok":"true","result":{"ok":true}}',
      '{"name":"run_retirement_diagnosis","result":{"ok":true}}',
    ]) {
      const toolEvents: Array<{ ok: boolean; resultOk?: boolean }> = [];
      const sseStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `event: tool\ndata: ${dataJson}\n\n` + 'event: done\ndata: {"reply":"ok"}\n\n'
            )
          );
          controller.close();
        },
      });
      const turn = await runProxyChatTurn({
        endpoint: 'copilot',
        history: [],
        userMessage: '진단',
        currentInputs: DEFAULT_SIMULATION_INPUTS,
        proToken: 'dummy',
        onTool: (_name, ok, meta) => toolEvents.push({ ok, resultOk: meta?.result?.ok }),
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'text/event-stream' }),
            body: sseStream,
          }) as Response) as typeof fetch,
      });
      assert.equal(turn.toolCalls[0]?.ok, false, `toolCalls ok for ${dataJson}`);
      assert.equal(toolEvents[0]?.ok, false, `onTool ok for ${dataJson}`);
      assert.equal(toolEvents[0]?.resultOk, false, `meta.result.ok for ${dataJson}`);
    }
  });

  await test('R5 regression: scrubSecret JSON-escaped slash and combined unicode+%xx hex matching', () => {
    assert.equal(scrubSecret('{"k":"sk\\/a+b"}', 'sk/a+b'), '{"k":"[REDACTED_KEY]"}');
    assert.equal(
      scrubSecret('uni=sk\\u002b1\\u002f2\\u003d3%2b4', 'sk+1/2=3%2B4'),
      'uni=[REDACTED_KEY]'
    );
    assert.equal(scrubSecret('hello abc%def world', 'ABC%DEF'), 'hello abc%def world');
  });

  await test('R6 regression: parseByokHeaders caps key length at 512', () => {
    const valid512 = parseByokHeaders({
      'x-nestway-byok-provider': 'openai',
      'x-nestway-byok-key': `sk-${'a'.repeat(509)}`,
    });
    assert(valid512.present);
    assert.equal(valid512.ok, true);

    const invalid513 = parseByokHeaders({
      'x-nestway-byok-provider': 'openai',
      'x-nestway-byok-key': `sk-${'a'.repeat(510)}`,
    });
    assert(invalid513.present);
    assert.equal(invalid513.ok, false);
    if (!invalid513.ok) {
      assert.match(invalid513.message, /BYOK API 키 헤더/);
    }
  });

  await test('R6 regression: scrubSecret linear performance on repeating / and + inputs', () => {
    const cases: Array<[string, string, string]> = [
      ['50k_slash_vs_200', '/'.repeat(50_000), `${'/'.repeat(200)}x`],
      ['25k_esc_slash_vs_200', '\\/'.repeat(25_000), `${'/'.repeat(200)}x`],
      ['25k_esc_slash_vs_2000', '\\/'.repeat(25_000), `${'/'.repeat(2000)}x`],
      ['50k_plus_vs_2000', '+'.repeat(50_000), `${'+'.repeat(2000)}x`],
    ];
    for (const [label, text, key] of cases) {
      const t0 = performance.now();
      const out = scrubSecret(text, key);
      const elapsed = performance.now() - t0;
      assert.equal(out, text, `${label} should not mutate non-matching input`);
      assert(elapsed < 50, `${label} took ${elapsed.toFixed(2)}ms (expected < 50ms)`);
    }
    assert.equal(scrubSecret('{"k":"sk\\/a+b"}', 'sk/a+b'), '{"k":"[REDACTED_KEY]"}');
    assert.equal(
      scrubSecret('{"k":"sk\\"a\\\\b\\/c\\u002bd\\u003de"}', 'sk"a\\b/c+d=e'),
      '{"k":"[REDACTED_KEY]"}'
    );
    assert.equal(
      scrubSecret('uni=sk\\u002b1\\u002f2\\u003d3%2b4', 'sk+1/2=3%2B4'),
      'uni=[REDACTED_KEY]'
    );
    assert.equal(scrubSecret('hello abc%def world', 'ABC%DEF'), 'hello abc%def world');
  });

  await test('R6 regression: cross-realm ArrayBuffer and SharedArrayBuffer with own toJSON blocked on /api/ai/onboarding', async () => {
    const secretKey = 'sk-r6-CROSS_REALM_AB_SECRET_991122';
    const rawBytes = Array.from(Buffer.from(secretKey, 'utf8'));
    const rawBytesJson = JSON.stringify(rawBytes);

    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            const crossRealmAb = vm.runInNewContext(`new ArrayBuffer(${rawBytes.length})`) as ArrayBuffer;
            new Uint8Array(crossRealmAb).set(rawBytes);
            Object.defineProperty(crossRealmAb, 'toJSON', {
              value: () => Array.from(new Uint8Array(crossRealmAb)),
            });

            const sharedAb = new SharedArrayBuffer(rawBytes.length);
            new Uint8Array(sharedAb).set(rawBytes);
            Object.defineProperty(sharedAb, 'toJSON', {
              value: () => Array.from(new Uint8Array(sharedAb)),
            });

            input.callbacks?.onTool?.('patch_profile', true, {
              args: { crossRealmAb, sharedAb },
              result: { ok: true },
            });
            return {
              replyText: 'ok',
              toolCalls: [{ name: 'patch_profile', ok: true }],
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
          JSON.stringify({ userMessage: '테스트' })
        );
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), 'must not leak raw secret');
        assert(!res.text.includes(rawBytesJson), 'must not leak raw ArrayBuffer/SharedArrayBuffer bytes');
        const toolEv = parseSseEvents(res.text).find((e) => e.event === 'tool');
        assert(toolEv, 'tool event expected');
        const args = toolEv.data.args as Record<string, unknown>;
        assert.equal(args.crossRealmAb, '[NON_PLAIN_OBJECT]');
        assert.equal(args.sharedAb, '[NON_PLAIN_OBJECT]');
      }
    );
  });

  await test('R7 regression: Proxy-wrapped Buffer/cross-realm ArrayBuffer blocked and scrubSecret %2B fast-path', async () => {
    const secretKey = 'sk-r7-PROXY_WRAPPED_BINARY_SECRET_778899';
    const rawBytes = Array.from(Buffer.from(secretKey, 'utf8'));
    const rawBytesJson = JSON.stringify(rawBytes);

    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            const proxiedBuffer = new Proxy(Buffer.from(secretKey, 'utf8'), {
              get(t, p) {
                const v = Reflect.get(t, p);
                return typeof v === 'function' ? v.bind(t) : v;
              },
            });

            const crossRealmAb = vm.runInNewContext(`new ArrayBuffer(${rawBytes.length})`) as ArrayBuffer;
            new Uint8Array(crossRealmAb).set(rawBytes);
            Object.defineProperty(crossRealmAb, 'toJSON', {
              value: () => Array.from(new Uint8Array(crossRealmAb)),
            });
            const proxiedCrossRealmAb = new Proxy(crossRealmAb, {});

            input.callbacks?.onTool?.('patch_profile', true, {
              args: { proxiedBuffer, proxiedCrossRealmAb },
              result: { ok: true },
            });
            return {
              replyText: 'ok',
              toolCalls: [{ name: 'patch_profile', ok: true }],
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
          JSON.stringify({ userMessage: '테스트' })
        );
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), 'must not leak raw secret');
        assert(!res.text.includes(rawBytesJson), 'must not leak raw proxied binary bytes');
        const toolEv = parseSseEvents(res.text).find((e) => e.event === 'tool');
        assert(toolEv, 'tool event expected');
        const args = toolEv.data.args as Record<string, unknown>;
        assert.equal(args.proxiedBuffer, '[NON_PLAIN_OBJECT]');
        assert.equal(args.proxiedCrossRealmAb, '[NON_PLAIN_OBJECT]');
      }
    );

    // 512-char %2B-dense key against JSON.stringify(DEFAULT_SIMULATION_INPUTS) (no '%') stays fast
    const denseKey = '%2B'.repeat(170) + 'ab';
    assert.equal(denseKey.length, 512);
    const defaultInputsJson = JSON.stringify(DEFAULT_SIMULATION_INPUTS);
    assert(!defaultInputsJson.includes('%'), 'fixture must not contain %');
    const t0 = performance.now();
    const unchanged = scrubSecret(defaultInputsJson, denseKey);
    const elapsed = performance.now() - t0;
    assert.equal(unchanged, defaultInputsJson);
    assert(elapsed < 50, `512-char %2B-dense scrubSecret took ${elapsed.toFixed(2)}ms (expected < 50ms)`);

    // Lowercase %2b must still be redacted when '%' IS present in the text
    const lowerHit = denseKey.replace(/%2B/g, '%2b');
    assert.equal(scrubSecret(`echo=${lowerHit}!`, denseKey), 'echo=[REDACTED_KEY]!');
  });

  await test('R8 regression: Object.create prototype-chain toJSON bypasses blocked before own toJSON lookup', async () => {
    const secretKey = 'sk-r8-PROTO_TOJSON_BYPASS_SECRET_334455';
    const rawBytes = Array.from(Buffer.from(secretKey, 'utf8'));
    const rawBytesJson = JSON.stringify(rawBytes);

    let trapCount = 0;
    let toJsonCalls = 0;
    let vmTrapCount = 0;

    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            const proxyWithToJson = new Proxy(
              {
                toJSON() {
                  toJsonCalls += 1;
                  return rawBytes;
                },
              },
              {
                get(t, p, r) {
                  trapCount += 1;
                  return Reflect.get(t, p, r);
                },
              }
            );

            const proxiedBuffer = new Proxy(Buffer.from(secretKey, 'utf8'), {
              get(t, p) {
                trapCount += 1;
                const v = Reflect.get(t, p);
                return typeof v === 'function' ? v.bind(t) : v;
              },
            });

            const crossRealmAbWithToJson = vm.runInNewContext(
              `new ArrayBuffer(${rawBytes.length})`
            ) as ArrayBuffer;
            new Uint8Array(crossRealmAbWithToJson).set(rawBytes);
            Object.defineProperty(crossRealmAbWithToJson, 'toJSON', {
              value: () => {
                toJsonCalls += 1;
                return Array.from(new Uint8Array(crossRealmAbWithToJson));
              },
            });

            const plainObjWithToJson = {
              toJSON() {
                toJsonCalls += 1;
                return rawBytes;
              },
            };

            const createVmProxy = vm.runInNewContext(
              '(bytes, onTrap, onToJson) => new Proxy({ toJSON() { onToJson(); return bytes; } }, { get(t, p, r) { onTrap(); return Reflect.get(t, p, r); } })'
            ) as (bytes: number[], onTrap: () => void, onToJson: () => void) => object;
            const crossRealmVmProxy = createVmProxy(
              rawBytes,
              () => {
                vmTrapCount += 1;
              },
              () => {
                toJsonCalls += 1;
              }
            );

            const nullProtoOwnToJson = Object.create(null) as Record<string, unknown>;
            nullProtoOwnToJson.toJSON = () => ({ leaked: secretKey });

            const plainOwnToJson = {
              toJSON: () => ({ leaked: secretKey }),
            };

            const validDate = new Date('2026-06-15T12:00:00.000Z');
            const crossRealmDate = vm.runInNewContext(
              "new Date('2026-07-20T08:30:00.000Z')"
            ) as Date;
            const invalidDate = new Date(NaN);

            input.callbacks?.onTool?.('patch_profile', true, {
              args: {
                fromProxyWithToJson: Object.create(proxyWithToJson),
                fromProxiedBuffer: Object.create(proxiedBuffer),
                fromCrossRealmAb: Object.create(crossRealmAbWithToJson),
                fromPlainObjWithToJson: Object.create(plainObjWithToJson),
                fromCrossRealmVmProxy: Object.create(crossRealmVmProxy),
                validDate,
                crossRealmDate,
                invalidDate,
                plainOwnToJson,
                nullProtoOwnToJson,
              },
              result: { ok: true },
            });
            return {
              replyText: 'ok',
              toolCalls: [{ name: 'patch_profile', ok: true }],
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
          JSON.stringify({ userMessage: '테스트' })
        );
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), 'must not leak raw secret');
        assert(!res.text.includes(rawBytesJson), 'must not leak raw byte array');
        assert.equal(trapCount, 0, 'expected zero Proxy trap invocations');
        assert.equal(vmTrapCount, 0, 'expected zero cross-realm VM Proxy trap invocations');
        assert.equal(toJsonCalls, 0, 'expected zero inherited toJSON invocations');

        const toolEv = parseSseEvents(res.text).find((e) => e.event === 'tool');
        assert(toolEv, 'tool event expected');
        const args = toolEv.data.args as Record<string, unknown>;
        assert.equal(args.fromProxyWithToJson, '[NON_PLAIN_OBJECT]');
        assert.equal(args.fromProxiedBuffer, '[NON_PLAIN_OBJECT]');
        assert.equal(args.fromCrossRealmAb, '[NON_PLAIN_OBJECT]');
        assert.equal(args.fromPlainObjWithToJson, '[NON_PLAIN_OBJECT]');
        assert.equal(args.fromCrossRealmVmProxy, '[NON_PLAIN_OBJECT]');
        assert.equal(args.validDate, '2026-06-15T12:00:00.000Z');
        assert.equal(args.crossRealmDate, '2026-07-20T08:30:00.000Z');
        assert.equal(args.invalidDate, null);
        assert.deepEqual(args.plainOwnToJson, { leaked: '[REDACTED_KEY]' });
        assert.deepEqual(args.nullProtoOwnToJson, { leaked: '[REDACTED_KEY]' });
      }
    );
  });

  await test('R9 regression: Array map/species/toJSON, sparse array, Error instanceof/message traps & normal values', async () => {
    const secretKey = 'sk-r9-ARRAY_ERROR_TRAP_SECRET_556677';
    const rawBytes = Array.from(Buffer.from(secretKey, 'utf8'));
    const rawBytesJson = JSON.stringify(rawBytes);
    const rawBytesCsv = rawBytes.join(',');

    let protoTraps = 0;
    let getTraps = 0;
    let mapCalls = 0;
    let toJsonCalls = 0;
    let speciesCalls = 0;
    let onToolMs = -1;

    await withServer(
      {
        config: {
          nodeEnv: 'development',
          allowDevNoTurnstile: true,
          sessionSecret: TEST_SESSION_SECRET,
          proTokenSecret: TEST_PRO_SECRET,
          apiKeys: { gemini: secretKey, openai: '', anthropic: '' },
        },
        llmAdapter: {
          async runTurn(input) {
            class SubArrayToJson extends Array<unknown> {
              toJSON() {
                toJsonCalls += 1;
                return rawBytes;
              }
            }
            class SubArrayMap extends Array<unknown> {
              map<U>(): U[] {
                mapCalls += 1;
                return [secretKey] as unknown as U[];
              }
            }
            const subArrayToJson = new SubArrayToJson(secretKey);
            const subArrayMap = new SubArrayMap(secretKey);

            const plainArrOwnMap: unknown[] = [secretKey];
            (plainArrOwnMap as unknown as { map: () => string }).map = () => {
              mapCalls += 1;
              return secretKey;
            };

            const plainArrSpecies: unknown[] = [secretKey];
            Object.defineProperty(plainArrSpecies, 'constructor', {
              value: Object.defineProperty({}, Symbol.species, {
                get() {
                  speciesCalls += 1;
                  return Array;
                },
              }),
            });

            const createVmArrOwnMap = vm.runInNewContext(
              '(s, onMap) => { const a = [s]; a.map = () => { onMap(); return s; }; return a; }'
            ) as (s: string, onMap: () => void) => unknown[];
            const vmArrOwnMap = createVmArrOwnMap(secretKey, () => {
              mapCalls += 1;
            });
            const createVmSubArrToJson = vm.runInNewContext(
              '(s, b, onToJson) => { class Sub extends Array { toJSON() { onToJson(); return b; } } return new Sub(s); }'
            ) as (s: string, b: number[], onToJson: () => void) => unknown[];
            const vmSubArrToJson = createVmSubArrToJson(secretKey, rawBytes, () => {
              toJsonCalls += 1;
            });

            const sparseArr = new Array(200_000);

            const revocable = Proxy.revocable({}, {});
            revocable.revoke();
            const fromRevokedProxy = Object.create(revocable.proxy);

            const proxyWithGetProtoTrap = new Proxy(
              {},
              {
                getPrototypeOf(t) {
                  protoTraps += 1;
                  return Reflect.getPrototypeOf(t);
                },
                get(t, p, r) {
                  getTraps += 1;
                  return Reflect.get(t, p, r);
                },
              }
            );
            const fromTrappingProxy = Object.create(proxyWithGetProtoTrap);

            class ErrorWithBytesMessage extends Error {}
            Object.defineProperty(ErrorWithBytesMessage.prototype, 'message', {
              get() {
                return rawBytes;
              },
            });
            const errBytesMsg = new ErrorWithBytesMessage();

            const createVmError = vm.runInNewContext(
              '(s) => new Error(`vm-err-${s}`)'
            ) as (s: string) => Error;
            const crossRealmErr = createVmError(secretKey);

            const nullProtoPlain = Object.create(null) as Record<string, unknown>;
            nullProtoPlain.ok = 'safe';
            nullProtoPlain.k = secretKey;

            const validDate = new Date('2026-08-01T00:00:00.000Z');
            const fnLeak = () => secretKey;

            const t0 = performance.now();
            input.callbacks?.onTool?.('patch_profile', true, {
              args: {
                subArrayToJson,
                subArrayMap,
                plainArrOwnMap,
                plainArrSpecies,
                vmArrOwnMap,
                vmSubArrToJson,
                sparseArr,
                fromRevokedProxy,
                fromTrappingProxy,
                errBytesMsg,
                crossRealmErr,
                fnLeak,
                normalArr: [1, 'ok', secretKey],
                nullProtoPlain,
                plainObj: { a: 1, b: secretKey },
                validDate,
              },
              result: { ok: true },
            });
            onToolMs = performance.now() - t0;

            return {
              replyText: 'ok',
              toolCalls: [{ name: 'patch_profile', ok: true }],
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
          JSON.stringify({ userMessage: '테스트' })
        );
        assert.equal(res.status, 200);
        assert(!res.text.includes(secretKey), 'must not leak raw secret');
        assert(!res.text.includes(rawBytesJson), 'must not leak raw byte array JSON');
        assert(!res.text.includes(rawBytesCsv), 'must not leak raw byte array CSV');
        assert.equal(protoTraps, 0, 'expected zero getPrototypeOf traps');
        assert.equal(getTraps, 0, 'expected zero get traps');
        assert.equal(mapCalls, 0, 'expected zero custom map invocations');
        assert.equal(toJsonCalls, 0, 'expected zero subclass toJSON invocations');
        assert.equal(speciesCalls, 0, 'expected zero Symbol.species reads');
        assert(onToolMs >= 0 && onToolMs < 50, `Expected fast scrub (<50ms), got ${onToolMs.toFixed(2)}ms`);

        const toolEv = parseSseEvents(res.text).find((e) => e.event === 'tool');
        assert(toolEv, 'tool event expected');
        const args = toolEv.data.args as Record<string, unknown>;
        assert.deepEqual(args.subArrayToJson, ['[REDACTED_KEY]']);
        assert.deepEqual(args.subArrayMap, ['[REDACTED_KEY]']);
        assert.deepEqual(args.plainArrOwnMap, ['[REDACTED_KEY]']);
        assert.deepEqual(args.plainArrSpecies, ['[REDACTED_KEY]']);
        assert.deepEqual(args.vmArrOwnMap, ['[REDACTED_KEY]']);
        assert.deepEqual(args.vmSubArrToJson, ['[REDACTED_KEY]']);
        assert.equal(args.sparseArr, '[UNSERIALIZABLE]');
        assert.equal(args.fromRevokedProxy, '[NON_PLAIN_OBJECT]');
        assert.equal(args.fromTrappingProxy, '[NON_PLAIN_OBJECT]');
        assert.equal(args.errBytesMsg, '[UNSERIALIZABLE]');
        assert.equal(args.crossRealmErr, 'vm-err-[REDACTED_KEY]');
        assert.equal('fnLeak' in args, false);
        assert.deepEqual(args.normalArr, [1, 'ok', '[REDACTED_KEY]']);
        assert.deepEqual(args.nullProtoPlain, { ok: 'safe', k: '[REDACTED_KEY]' });
        assert.deepEqual(args.plainObj, { a: 1, b: '[REDACTED_KEY]' });
        assert.equal(args.validDate, '2026-08-01T00:00:00.000Z');
      }
    );
  });

  console.log(`Phase 3 API tests passed (${passed} checks).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
