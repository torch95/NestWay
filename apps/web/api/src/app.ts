import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from 'node:http';
import { validateSimulationInputs } from '@nestway/agent';
import { DEFAULT_SIMULATION_INPUTS, type SimulationInputs } from '@nestway/engine';
import { type ApiConfig, loadApiConfig } from './config';
import { normalizeClaimedMime, runInMemoryOcrExtraction, type OcrHttpError } from './ocr';
import {
  type LlmProviderAdapter,
  type OcrProviderAdapter,
  type SimpleChatTurn,
  createDefaultLlmAdapter,
  createDefaultOcrAdapter,
} from './providers';
import {
  getProvidersConfigured,
  selectModelRoute,
  selectOcrRoute,
} from './router';
import {
  PRO_TOKEN_HEADER,
  SECURITY_HEADERS,
  SESSION_HEADER,
  TURNSTILE_HEADER,
  type SessionStore,
  type TurnstileVerifierFn,
  applyCors,
  applySecurityHeaders,
  createProTokenVerifier,
  createRateLimiter,
  createSessionStore,
  getClientIp,
  getSingleHeader,
  parseByokHeaders,
  parseJsonSafe,
  readBodyLimited,
  scrubSecret,
  verifyTurnstileToken,
} from './security';

const CHAT_BODY_MAX_BYTES = 256 * 1024;
const MAX_HISTORY_TURNS = 12;
const MAX_MESSAGE_CHARS = 4_000;

const ONBOARDING_CAP_MESSAGE_KR =
  '무료 AI 온보딩 체험 횟수를 모두 사용하셨습니다. 기존 슬라이더·차트 화면(비용 0원)에서 자유롭게 미세조정하시거나, Pro 플랜 또는 BYOK 키를 연결해 무제한 코파일럿을 이용해 주세요.';

export interface ApiServerOptions {
  config?: Partial<ApiConfig>;
  llmAdapter?: LlmProviderAdapter;
  ocrAdapter?: OcrProviderAdapter;
  turnstileVerifier?: TurnstileVerifierFn;
  nowFn?: () => number;
}

export interface ApiServerHandle {
  server: Server;
  config: ApiConfig;
  sessionStore: SessionStore;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
  });
  res.end(body);
}

function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sanitizeHistory(raw: unknown): SimpleChatTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: SimpleChatTurn[] = [];
  for (const item of raw.slice(-MAX_HISTORY_TURNS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.role !== 'user' && rec.role !== 'assistant') continue;
    if (typeof rec.content !== 'string') continue;
    const content = rec.content.slice(0, MAX_MESSAGE_CHARS).trim();
    if (!content) continue;
    out.push({ role: rec.role, content });
  }
  return out;
}

function resolveCurrentInputs(raw: unknown):
  | { ok: true; inputs: SimulationInputs }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, inputs: DEFAULT_SIMULATION_INPUTS };
  }
  try {
    return { ok: true, inputs: validateSimulationInputs(raw) };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '유효하지 않은 currentInputs 형식입니다.',
    };
  }
}

export function createApiServer(options: ApiServerOptions = {}): ApiServerHandle {
  const baseConfig = loadApiConfig();
  const config: ApiConfig = {
    ...baseConfig,
    ...(options.config ?? {}),
    apiKeys: {
      ...baseConfig.apiKeys,
      ...(options.config?.apiKeys ?? {}),
    },
    models: {
      gemini: {
        ...baseConfig.models.gemini,
        ...(options.config?.models?.gemini ?? {}),
      },
      openai: {
        ...baseConfig.models.openai,
        ...(options.config?.models?.openai ?? {}),
      },
      anthropic: {
        ...baseConfig.models.anthropic,
        ...(options.config?.models?.anthropic ?? {}),
      },
    },
  };

  const nowFn = options.nowFn ?? (() => Date.now());
  const sessionStore = createSessionStore({
    secret: config.sessionSecret,
    maxTurns: config.onboardingMaxTurns,
    nowFn,
  });
  const proVerifier = createProTokenVerifier({
    secret: config.proTokenSecret,
    nowFn,
  });
  const rateLimiter = createRateLimiter({
    maxPerMinute: config.rateLimitMaxPerMin,
    nowFn,
  });

  const hasCustomLlmAdapter = Boolean(options.llmAdapter);
  const hasCustomOcrAdapter = Boolean(options.ocrAdapter);
  const llmAdapter = options.llmAdapter ?? createDefaultLlmAdapter();
  const ocrAdapter = options.ocrAdapter ?? createDefaultOcrAdapter();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeaders(res);
    const cors = applyCors(req, res, config.corsAllowedOrigins);
    if (cors.isPreflight) return;

    const method = (req.method ?? 'GET').toUpperCase();
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      sendJson(res, 400, { code: 'INVALID_URL', message: '유효하지 않은 요청 URL입니다.' });
      return;
    }

    // 1. Health endpoint
    if (pathname === '/api/ai/health') {
      if (method !== 'GET') {
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'GET 메서드만 지원합니다.' });
        return;
      }
      const providersConfigured = getProvidersConfigured(config);
      const anyProvider =
        providersConfigured.gemini || providersConfigured.openai || providersConfigured.anthropic;
      sendJson(res, 200, {
        status: 'ok',
        onboardingMaxTurns: config.onboardingMaxTurns,
        providersConfigured,
        ocrAvailable: anyProvider || hasCustomOcrAdapter,
        turnstileRequired: Boolean(config.turnstileSecretKey) || (!config.allowDevNoTurnstile && !options.turnstileVerifier),
        devMode: config.nodeEnv !== 'production',
      });
      return;
    }

    // Rate limit mutating API endpoints
    const clientIp = getClientIp(req);
    const sessionHeader = getSingleHeader(req.headers, SESSION_HEADER);
    const rateKey = sessionHeader ? `sess:${sessionHeader.slice(0, 32)}` : `ip:${clientIp}`;
    if (!rateLimiter.check(rateKey)) {
      sendJson(res, 429, {
        code: 'RATE_LIMITED',
        message: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.',
      });
      return;
    }

    // 2. Free onboarding SSE endpoint
    if (pathname === '/api/ai/onboarding') {
      if (method !== 'POST') {
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'POST 메서드만 지원합니다.' });
        return;
      }
      const bodyRes = await readBodyLimited(req, CHAT_BODY_MAX_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { code: bodyRes.code, message: bodyRes.message });
        return;
      }
      const parsed = parseJsonSafe(bodyRes.buffer);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { code: parsed.code, message: parsed.message });
        return;
      }
      const userMessage =
        typeof parsed.value.userMessage === 'string' ? parsed.value.userMessage.trim() : '';
      if (!userMessage || userMessage.length > MAX_MESSAGE_CHARS) {
        sendJson(res, 400, {
          code: 'INVALID_MESSAGE',
          message: `userMessage는 1~${MAX_MESSAGE_CHARS}자 문자열이어야 합니다.`,
        });
        return;
      }
      const inputsRes = resolveCurrentInputs(parsed.value.currentInputs);
      if (!inputsRes.ok) {
        sendJson(res, 400, { code: 'INVALID_INPUTS', message: inputsRes.message });
        return;
      }
      const history = sanitizeHistory(parsed.value.history);

      // Select route BEFORE consuming turn/minting session so 503 doesn't waste quota.
      const route = selectModelRoute({
        endpoint: 'onboarding',
        userMessage,
        config,
        allowMockWithoutKey: hasCustomLlmAdapter,
      });
      if (!route) {
        sendJson(res, 503, {
          code: 'PROVIDER_NOT_CONFIGURED',
          message: '서버에 설정된 AI API 키가 없습니다. 직접 입력·프리셋 또는 BYOK 모드를 이용해 주세요.',
        });
        return;
      }

      if (!sessionStore.isConfigured()) {
        sendJson(res, 503, {
          code: 'SESSION_SECRET_MISSING',
          message: '서버 세션 서명 키가 설정되지 않아 온보딩을 시작할 수 없습니다.',
        });
        return;
      }

      let sessionToken = sessionHeader;
      if (sessionToken) {
        const peek = sessionStore.peek(sessionToken);
        if (!peek) {
          sendJson(res, 401, {
            code: 'INVALID_SESSION',
            message: '유효하지 않거나 만료된 온보딩 세션 토큰입니다.',
          });
          return;
        }
        if (peek.remainingTurns <= 0) {
          sendJson(res, 429, {
            code: 'ONBOARDING_TURN_CAP_REACHED',
            message: ONBOARDING_CAP_MESSAGE_KR,
            maxTurns: peek.maxTurns,
            remainingTurns: 0,
          });
          return;
        }
      } else {
        const turnstileToken = getSingleHeader(req.headers, TURNSTILE_HEADER);
        const turnstile = await verifyTurnstileToken({
          token: turnstileToken,
          remoteIp: clientIp,
          secretKey: config.turnstileSecretKey,
          allowDevNoTurnstile: config.allowDevNoTurnstile,
          nodeEnv: config.nodeEnv,
          verifierImpl: options.turnstileVerifier,
        });
        if (!turnstile.ok) {
          sendJson(res, turnstile.status, { code: turnstile.code, message: turnstile.message });
          return;
        }
        sessionToken = sessionStore.mint().token;
      }

      const consumed = sessionStore.consumeTurn(sessionToken);
      if (!consumed.ok) {
        if (consumed.reason === 'cap_reached') {
          sendJson(res, 429, {
            code: 'ONBOARDING_TURN_CAP_REACHED',
            message: ONBOARDING_CAP_MESSAGE_KR,
            maxTurns: consumed.maxTurns,
            remainingTurns: 0,
          });
          return;
        }
        sendJson(res, 401, {
          code: 'INVALID_SESSION',
          message: '온보딩 세션을 확인할 수 없습니다.',
        });
        return;
      }

      startSse(res);
      const abortController = new AbortController();
      req.on('close', () => abortController.abort());

      writeSseEvent(res, 'session', {
        token: sessionToken,
        turn: consumed.turn,
        remainingTurns: consumed.remainingTurns,
        maxTurns: consumed.maxTurns,
      });
      writeSseEvent(res, 'meta', {
        modelTier: route.tier,
        provider: route.provider,
        model: route.model,
        endpoint: 'onboarding',
      });

      try {
        const output = await llmAdapter.runTurn({
          route,
          history,
          userMessage,
          currentInputs: inputsRes.inputs,
          timeoutMs: config.requestTimeoutMs,
          signal: abortController.signal,
          callbacks: {
            onTool: (name, ok) => writeSseEvent(res, 'tool', { name, ok }),
            onPatch: (inputs, changedFields, warnings) =>
              writeSseEvent(res, 'patch', { inputs, changedFields, warnings }),
            onDelta: (text) => writeSseEvent(res, 'delta', { text }),
          },
        });
        writeSseEvent(res, 'done', {
          reply: scrubSecret(output.replyText, route.apiKey),
          toolCalls: output.toolCalls,
          guardrailWarnings: output.guardrail.warnings,
          requiredDisclaimer: output.guardrail.requiredDisclaimer,
          latestInputs: output.latestInputs,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : 'AI 응답 생성 중 오류가 발생했습니다.';
        writeSseEvent(res, 'error', {
          code: 'UPSTREAM_ERROR',
          message: scrubSecret(rawMsg, route.apiKey).slice(0, 500),
        });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    // 3. Unlimited Pro / BYOK pass-through copilot SSE endpoint
    if (pathname === '/api/ai/copilot') {
      if (method !== 'POST') {
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'POST 메서드만 지원합니다.' });
        return;
      }

      const byokParsed = parseByokHeaders(req.headers);
      if (byokParsed.present && !byokParsed.ok) {
        sendJson(res, 400, { code: 'INVALID_BYOK_HEADERS', message: byokParsed.message });
        return;
      }

      const proHeader = getSingleHeader(req.headers, PRO_TOKEN_HEADER);
      const proPayload = proHeader ? proVerifier.verify(proHeader) : null;
      const byok = byokParsed.present && byokParsed.ok ? byokParsed.byok : undefined;

      if (!proPayload && !byok) {
        sendJson(res, 402, {
          code: 'PRO_OR_BYOK_REQUIRED',
          message: 'AI 코파일럿 무제한 상담은 Pro 토큰 또는 BYOK API 키 설정이 필요합니다.',
        });
        return;
      }

      const bodyRes = await readBodyLimited(req, CHAT_BODY_MAX_BYTES);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { code: bodyRes.code, message: bodyRes.message });
        return;
      }
      const parsed = parseJsonSafe(bodyRes.buffer);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { code: parsed.code, message: parsed.message });
        return;
      }
      const userMessage =
        typeof parsed.value.userMessage === 'string' ? parsed.value.userMessage.trim() : '';
      if (!userMessage || userMessage.length > MAX_MESSAGE_CHARS) {
        sendJson(res, 400, {
          code: 'INVALID_MESSAGE',
          message: `userMessage는 1~${MAX_MESSAGE_CHARS}자 문자열이어야 합니다.`,
        });
        return;
      }
      const inputsRes = resolveCurrentInputs(parsed.value.currentInputs);
      if (!inputsRes.ok) {
        sendJson(res, 400, { code: 'INVALID_INPUTS', message: inputsRes.message });
        return;
      }
      const history = sanitizeHistory(parsed.value.history);

      const route = selectModelRoute({
        endpoint: 'copilot',
        userMessage,
        config,
        byok,
        allowMockWithoutKey: hasCustomLlmAdapter,
      });
      if (!route) {
        sendJson(res, 503, {
          code: 'PROVIDER_NOT_CONFIGURED',
          message: '서버에 설정된 AI API 키가 없습니다. BYOK 키를 연결해 이용해 주세요.',
        });
        return;
      }

      startSse(res);
      const abortController = new AbortController();
      req.on('close', () => abortController.abort());

      writeSseEvent(res, 'meta', {
        modelTier: route.tier,
        provider: route.provider,
        model: route.model,
        endpoint: 'copilot',
        authMode: byok ? 'byok_passthrough' : 'pro',
      });

      try {
        const output = await llmAdapter.runTurn({
          route,
          history,
          userMessage,
          currentInputs: inputsRes.inputs,
          timeoutMs: config.requestTimeoutMs,
          signal: abortController.signal,
          callbacks: {
            onTool: (name, ok) => writeSseEvent(res, 'tool', { name, ok }),
            onPatch: (inputs, changedFields, warnings) =>
              writeSseEvent(res, 'patch', { inputs, changedFields, warnings }),
            onDelta: (text) => writeSseEvent(res, 'delta', { text }),
          },
        });
        writeSseEvent(res, 'done', {
          reply: scrubSecret(output.replyText, route.apiKey),
          toolCalls: output.toolCalls,
          guardrailWarnings: output.guardrail.warnings,
          requiredDisclaimer: output.guardrail.requiredDisclaimer,
          latestInputs: output.latestInputs,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : '코파일럿 응답 생성 중 오류가 발생했습니다.';
        writeSseEvent(res, 'error', {
          code: 'UPSTREAM_ERROR',
          message: scrubSecret(rawMsg, route.apiKey).slice(0, 500),
        });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    // 4. In-memory multimodal OCR extraction endpoint
    if (pathname === '/api/ocr/extract') {
      if (method !== 'POST') {
        sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'POST 메서드만 지원합니다.' });
        return;
      }

      const byokParsed = parseByokHeaders(req.headers);
      if (byokParsed.present && !byokParsed.ok) {
        sendJson(res, 400, { code: 'INVALID_BYOK_HEADERS', message: byokParsed.message });
        return;
      }
      const byok = byokParsed.present && byokParsed.ok ? byokParsed.byok : undefined;
      const proHeader = getSingleHeader(req.headers, PRO_TOKEN_HEADER);
      const proPayload = proHeader ? proVerifier.verify(proHeader) : null;

      let authorized = Boolean(byok || proPayload);
      if (!authorized) {
        if (sessionHeader) {
          const peek = sessionStore.peek(sessionHeader);
          if (!peek) {
            sendJson(res, 401, {
              code: 'INVALID_SESSION',
              message: '유효하지 않거나 만료된 온보딩 세션 토큰입니다.',
            });
            return;
          }
          if (peek.remainingTurns <= 0) {
            sendJson(res, 429, {
              code: 'ONBOARDING_TURN_CAP_REACHED',
              message: ONBOARDING_CAP_MESSAGE_KR,
            });
            return;
          }
          authorized = true;
        }
      }
      if (!authorized) {
        sendJson(res, 402, {
          code: 'AUTH_REQUIRED',
          message: 'OCR 자동입력은 유효한 온보딩 세션, Pro 토큰 또는 BYOK 키가 필요합니다.',
        });
        return;
      }

      const route = selectOcrRoute({
        config,
        byok,
        allowMockWithoutKey: hasCustomOcrAdapter,
      });
      if (!route) {
        sendJson(res, 503, {
          code: 'OCR_NOT_CONFIGURED',
          message: '서버에 OCR용 AI API 키가 설정되어 있지 않습니다.',
        });
        return;
      }

      const contentType = normalizeClaimedMime(getSingleHeader(req.headers, 'content-type'));
      let imageBuffer: BufferInstance;
      let claimedMimeType = contentType;
      let currentInputs: SimulationInputs = DEFAULT_SIMULATION_INPUTS;

      if (contentType === 'application/json') {
        const maxJsonBytes = Math.ceil(config.ocrMaxBytes * 1.45) + 65_536;
        const bodyRes = await readBodyLimited(req, maxJsonBytes);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { code: bodyRes.code, message: bodyRes.message });
          return;
        }
        const parsed = parseJsonSafe(bodyRes.buffer);
        // Zero raw JSON body buffer quickly once parsed.
        bodyRes.buffer.fill(0);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { code: parsed.code, message: parsed.message });
          return;
        }
        if (typeof parsed.value.imageBase64 !== 'string' || !parsed.value.imageBase64.trim()) {
          sendJson(res, 400, {
            code: 'INVALID_IMAGE_BASE64',
            message: 'imageBase64 문자열이 필요합니다.',
          });
          return;
        }
        if (typeof parsed.value.mimeType !== 'string' || !parsed.value.mimeType.trim()) {
          sendJson(res, 400, {
            code: 'MISSING_MIME_TYPE',
            message: 'mimeType 문자열이 필요합니다.',
          });
          return;
        }
        const inputsRes = resolveCurrentInputs(parsed.value.currentInputs);
        if (!inputsRes.ok) {
          sendJson(res, 400, { code: 'INVALID_INPUTS', message: inputsRes.message });
          return;
        }
        currentInputs = inputsRes.inputs;
        claimedMimeType = normalizeClaimedMime(parsed.value.mimeType);
        const cleanB64 = parsed.value.imageBase64.replace(/^data:[^;]+;base64,/i, '').trim();
        imageBuffer = Buffer.from(cleanB64, 'base64');
      } else {
        const bodyRes = await readBodyLimited(req, config.ocrMaxBytes);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { code: bodyRes.code, message: bodyRes.message });
          return;
        }
        imageBuffer = bodyRes.buffer;
      }

      try {
        const result = await runInMemoryOcrExtraction({
          imageBuffer,
          claimedMimeType,
          currentInputs,
          ocrAdapter,
          route,
          maxBytes: config.ocrMaxBytes,
          timeoutMs: config.requestTimeoutMs,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const ocrErr = err as Partial<OcrHttpError>;
        const status =
          ocrErr.status === 400 || ocrErr.status === 413 || ocrErr.status === 415
            ? ocrErr.status
            : 502;
        const code = typeof ocrErr.code === 'string' ? ocrErr.code : 'OCR_FAILED';
        const rawMsg = err instanceof Error ? err.message : '이미지 OCR 처리 중 오류가 발생했습니다.';
        sendJson(res, status, {
          code,
          message: scrubSecret(rawMsg, route.apiKey).slice(0, 500),
          discardedFromMemory: true,
        });
      }
      return;
    }

    // Unknown API path
    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: '지원하지 않는 API 경로입니다.' });
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { code: 'INTERNAL_ERROR', message: '서버 내부 오류가 발생했습니다.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return { server, config, sessionStore };
}
