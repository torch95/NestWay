import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { MAX_JSON_DEPTH, exceedsJsonDepth, findForbiddenKey } from '@nestway/agent';
import type { LlmProvider } from './config';

export const SESSION_HEADER = 'x-nestway-session';
export const PRO_TOKEN_HEADER = 'x-nestway-pro-token';
export const TURNSTILE_HEADER = 'x-nestway-turnstile-token';
export const BYOK_PROVIDER_HEADER = 'x-nestway-byok-provider';
export const BYOK_KEY_HEADER = 'x-nestway-byok-key';
export const BYOK_MODEL_HEADER = 'x-nestway-byok-model';

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export const MODEL_NAME_MAX_LENGTH = 100;
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const NON_PRINTABLE_ASCII_PATTERN = /[^\x21-\x7e]/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const SIG_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const MAX_BYOK_KEY_LENGTH = 512;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_MAX_ENTRIES = 10_000;
const RATE_LIMIT_MAX_KEYS = 20_000;
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 8_000;
const HAS_UNICODE_ESCAPE_PATTERN = /\\u00(?:2[bBfF]|3[dD])/;

export interface ByokPassThrough {
  provider: LlmProvider;
  apiKey: string;
  model?: string;
}

export interface SessionPayload {
  sid: string;
  iat: number;
  exp: number;
  scope: 'onboarding';
}

export interface ProTokenPayload {
  sub: string;
  tier: 'pro';
  iat: number;
  exp: number;
}

export type TurnstileVerifyResult =
  | { ok: true }
  | { ok: false; status: 403 | 503; code: string; message: string };

export type TurnstileVerifierFn = (
  token: string,
  remoteIp: string
) => Promise<TurnstileVerifyResult>;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function percentEncodedHexPattern(part: string): string {
  const h1 = part[1];
  const h2 = part[2];
  const c1 = /[a-fA-F]/.test(h1) ? `[${h1.toLowerCase()}${h1.toUpperCase()}]` : h1;
  const c2 = /[a-fA-F]/.test(h2) ? `[${h2.toLowerCase()}${h2.toUpperCase()}]` : h2;
  return `%${c1}${c2}`;
}

function buildPercentEncodedRegex(variant: string): RegExp {
  const pattern = variant
    .split(/(%[0-9a-fA-F]{2})/g)
    .map((part) => {
      if (/^%[0-9a-fA-F]{2}$/.test(part)) {
        return percentEncodedHexPattern(part);
      }
      return escapeRegex(part);
    })
    .join('');
  return new RegExp(pattern, 'g');
}

/**
 * Linear O(N) offset-mapped normalizer that decodes JSON `\/` and `\u002b`/`\u002f`/`\u003d`
 * escapes into `+`/`/`/`=`, matches `needle` without multi-branch regex alternations,
 * and replaces the exact original source spans with `[REDACTED_KEY]`.
 */
function scrubUnicodeAndSlashEscapedSecret(text: string, needle: string): string {
  if (!needle) return text;
  if (!text.includes('\\/') && !HAS_UNICODE_ESCAPE_PATTERN.test(text)) {
    return text;
  }

  const len = text.length;
  const origStarts = new Int32Array(len + 1);
  const normParts: string[] = [];
  let normLen = 0;
  let chunkStart = 0;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* '\\' */ && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 92 /* '\\' */) {
        // Preserve escaped backslash pairs verbatim so `\\u002b` / `\\/` aren't misread.
        origStarts[normLen++] = i;
        origStarts[normLen++] = i + 1;
        i += 2;
        continue;
      }
      if (next === 47 /* '/' */) {
        if (i > chunkStart) normParts.push(text.slice(chunkStart, i));
        normParts.push('/');
        origStarts[normLen++] = i;
        i += 2;
        chunkStart = i;
        continue;
      }
      if (
        next === 117 /* 'u' */ &&
        i + 5 < len &&
        text.charCodeAt(i + 2) === 48 /* '0' */ &&
        text.charCodeAt(i + 3) === 48 /* '0' */
      ) {
        const c4 = text.charCodeAt(i + 4);
        const c5 = text.charCodeAt(i + 5);
        let mapped = '';
        if (c4 === 50 /* '2' */ && (c5 === 98 /* 'b' */ || c5 === 66 /* 'B' */)) {
          mapped = '+';
        } else if (c4 === 50 /* '2' */ && (c5 === 102 /* 'f' */ || c5 === 70 /* 'F' */)) {
          mapped = '/';
        } else if (c4 === 51 /* '3' */ && (c5 === 100 /* 'd' */ || c5 === 68 /* 'D' */)) {
          mapped = '=';
        }
        if (mapped) {
          if (i > chunkStart) normParts.push(text.slice(chunkStart, i));
          normParts.push(mapped);
          origStarts[normLen++] = i;
          i += 6;
          chunkStart = i;
          continue;
        }
      }
    }
    origStarts[normLen++] = i;
    i += 1;
  }
  if (len > chunkStart) normParts.push(text.slice(chunkStart, len));
  origStarts[normLen] = len;

  const norm = normParts.length === 1 ? normParts[0] : normParts.join('');
  const ranges: Array<[number, number]> = [];

  if (!needle.includes('%')) {
    let searchFrom = 0;
    const maxStart = norm.length - needle.length;
    while (searchFrom <= maxStart) {
      const idx = norm.indexOf(needle, searchFrom);
      if (idx === -1) break;
      const endIdx = idx + needle.length;
      ranges.push([origStarts[idx], origStarts[endIdx]]);
      searchFrom = endIdx;
    }
  } else {
    const re = buildPercentEncodedRegex(needle);
    let match: RegExpExecArray | null;
    while ((match = re.exec(norm)) !== null) {
      const matchLen = match[0].length;
      if (matchLen === 0) {
        re.lastIndex += 1;
        continue;
      }
      const idx = match.index;
      ranges.push([origStarts[idx], origStarts[idx + matchLen]]);
    }
  }

  if (ranges.length === 0) return text;

  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) out.push(text.slice(cursor, start));
    out.push('[REDACTED_KEY]');
    cursor = end;
  }
  if (cursor < len) out.push(text.slice(cursor));
  return out.join('');
}

/**
 * Scrubs any accidental secret echo (raw, '+'-space, encodeURI, encodeURIComponent,
 * double-encoded, and JSON.stringify-escaped variants) BEFORE slicing/truncation.
 */
export function scrubSecret(text: string, secret: string): string {
  const safeText = typeof text === 'string' ? text : String(text ?? '');
  const key = typeof secret === 'string' ? secret.trim() : '';
  if (!key) return safeText;
  const variants = new Set<string>();
  variants.add(key);
  variants.add(key.replace(/ /g, '+'));
  const jsonEscaped = JSON.stringify(key).slice(1, -1);
  if (jsonEscaped) {
    variants.add(jsonEscaped);
    if (jsonEscaped.includes('/')) {
      variants.add(jsonEscaped.replace(/\//g, '\\/'));
    }
  }
  const uriEncoded = encodeURI(key);
  if (uriEncoded) {
    variants.add(uriEncoded);
    variants.add(uriEncoded.replace(/%20/gi, '+'));
  }
  const encoded = encodeURIComponent(key);
  if (encoded) {
    variants.add(encoded);
    variants.add(encoded.replace(/%20/gi, '+'));
    const doubleEncoded = encodeURIComponent(encoded);
    if (doubleEncoded) variants.add(doubleEncoded);
  }
  const ordered = Array.from(variants)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  let scrubbed = safeText;
  for (const variant of ordered) {
    if (variant.includes('%')) {
      if (scrubbed.length >= variant.length && scrubbed.includes('%')) {
        scrubbed = scrubbed.replace(buildPercentEncodedRegex(variant), '[REDACTED_KEY]');
      }
    } else {
      scrubbed = scrubbed.split(variant).join('[REDACTED_KEY]');
    }
  }
  if (jsonEscaped && /[+/=]/.test(jsonEscaped)) {
    scrubbed = scrubUnicodeAndSlashEscapedSecret(scrubbed, jsonEscaped);
  }
  return scrubbed;
}

export function getSingleHeader(headers: IncomingHttpHeaders, name: string): string {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string') {
    return raw[0].trim();
  }
  return '';
}

export function isValidProvider(value: string): value is LlmProvider {
  return value === 'gemini' || value === 'openai' || value === 'anthropic';
}

export function isValidModelName(model: string): boolean {
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > MODEL_NAME_MAX_LENGTH) return false;
  if (trimmed.includes('..') || trimmed.endsWith('.')) return false;
  return MODEL_NAME_PATTERN.test(trimmed);
}

/**
 * Parses optional BYOK pass-through headers strictly without storing or logging the key.
 */
export function parseByokHeaders(
  headers: IncomingHttpHeaders
):
  | { present: false }
  | { present: true; ok: true; byok: ByokPassThrough }
  | { present: true; ok: false; message: string } {
  const rawKey = getSingleHeader(headers, BYOK_KEY_HEADER);
  const rawProvider = getSingleHeader(headers, BYOK_PROVIDER_HEADER).toLowerCase();
  const rawModel = getSingleHeader(headers, BYOK_MODEL_HEADER);

  if (!rawKey && !rawProvider && !rawModel) {
    return { present: false };
  }
  if (
    !rawKey ||
    rawKey.length > MAX_BYOK_KEY_LENGTH ||
    CONTROL_CHAR_PATTERN.test(rawKey) ||
    NON_PRINTABLE_ASCII_PATTERN.test(rawKey)
  ) {
    return {
      present: true,
      ok: false,
      message: '유효하지 않은 BYOK API 키 헤더입니다. (빈 값, 공백, 제어문자, 비ASCII 불가)',
    };
  }
  if (!isValidProvider(rawProvider)) {
    return {
      present: true,
      ok: false,
      message: '지원하지 않는 BYOK 제공사입니다. (gemini, openai, anthropic)',
    };
  }
  if (rawModel && !isValidModelName(rawModel)) {
    return {
      present: true,
      ok: false,
      message: '유효하지 않은 BYOK 모델 이름입니다.',
    };
  }
  return {
    present: true,
    ok: true,
    byok: {
      provider: rawProvider,
      apiKey: rawKey,
      ...(rawModel ? { model: rawModel } : {}),
    },
  };
}

function signPayload(secret: string, payloadObj: unknown): string {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`v1.${payloadB64}`).digest('base64url');
  return `v1.${payloadB64}.${sig}`;
}

function verifySignedToken(secret: string, token: string): unknown | null {
  if (!secret || !token || CONTROL_CHAR_PATTERN.test(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payloadB64, sigB64] = parts;
  if (
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_PATTERN.test(payloadB64) ||
    !SIG_BASE64URL_PATTERN.test(sigB64)
  ) {
    return null;
  }

  const expectedSig = createHmac('sha256', secret).update(`v1.${payloadB64}`).digest();
  let actualSig: ReturnType<typeof Buffer.from>;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length) return null;
  if (actualSig.toString('base64url') !== sigB64) return null;
  if (!timingSafeEqual(actualSig, expectedSig)) return null;

  try {
    const raw = Buffer.from(payloadB64, 'base64url').toString('utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function signProToken(
  secret: string,
  payload: { sub: string; ttlMs?: number; nowMs?: number }
): string {
  const iat = Math.floor((payload.nowMs ?? Date.now()) / 1000);
  const exp = iat + Math.floor((payload.ttlMs ?? 24 * 60 * 60 * 1000) / 1000);
  const tokenPayload: ProTokenPayload = {
    sub: payload.sub,
    tier: 'pro',
    iat,
    exp,
  };
  return signPayload(secret, tokenPayload);
}

export function createProTokenVerifier(options: {
  secret: string;
  nowFn?: () => number;
}) {
  const nowFn = options.nowFn ?? (() => Date.now());
  return {
    verify(token: string): ProTokenPayload | null {
      if (!options.secret || !token) return null;
      const decoded = verifySignedToken(options.secret, token);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
      const rec = decoded as Record<string, unknown>;
      if (rec.tier !== 'pro') return null;
      if (typeof rec.sub !== 'string' || !rec.sub) return null;
      if (typeof rec.exp !== 'number' || !Number.isFinite(rec.exp)) return null;
      if (typeof rec.iat !== 'number' || !Number.isFinite(rec.iat)) return null;
      const nowSec = Math.floor(nowFn() / 1000);
      if (rec.exp <= nowSec) return null;
      return {
        sub: rec.sub,
        tier: 'pro',
        iat: rec.iat,
        exp: rec.exp,
      };
    },
  };
}

interface SessionRecord {
  turnsUsed: number;
  expiresAtMs: number;
}

export interface SessionStore {
  isConfigured(): boolean;
  mint(): { token: string; sid: string; maxTurns: number };
  verify(token: string): SessionPayload | null;
  peek(token: string): { valid: boolean; turnsUsed: number; remainingTurns: number; maxTurns: number } | null;
  consumeTurn(
    token: string
  ):
    | { ok: true; sid: string; turn: number; remainingTurns: number; maxTurns: number }
    | { ok: false; reason: 'invalid_token' | 'cap_reached' | 'missing_secret'; maxTurns: number };
}

export function createSessionStore(options: {
  secret: string;
  maxTurns: number;
  ttlMs?: number;
  maxEntries?: number;
  nowFn?: () => number;
}): SessionStore {
  const nowFn = options.nowFn ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  const maxEntries = options.maxEntries ?? SESSION_MAX_ENTRIES;
  const store = new Map<string, SessionRecord>();

  const prune = (nowMs: number, reserve = 0) => {
    for (const [sid, rec] of store.entries()) {
      if (rec.expiresAtMs <= nowMs) {
        store.delete(sid);
      }
    }
    const targetSize = Math.max(0, maxEntries - reserve);
    while (store.size > targetSize) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  };

  return {
    isConfigured() {
      return options.secret.length > 0;
    },
    mint() {
      if (!options.secret) {
        throw new Error('AI_SESSION_SECRET is not configured');
      }
      const nowMs = nowFn();
      prune(nowMs, 1);
      const sid = randomUUID();
      const iat = Math.floor(nowMs / 1000);
      const exp = Math.floor((nowMs + ttlMs) / 1000);
      const payload: SessionPayload = { sid, iat, exp, scope: 'onboarding' };
      const token = signPayload(options.secret, payload);
      store.set(sid, { turnsUsed: 0, expiresAtMs: nowMs + ttlMs });
      return { token, sid, maxTurns: options.maxTurns };
    },
    verify(token: string): SessionPayload | null {
      if (!options.secret || !token) return null;
      const decoded = verifySignedToken(options.secret, token);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
      const rec = decoded as Record<string, unknown>;
      if (rec.scope !== 'onboarding') return null;
      if (typeof rec.sid !== 'string' || !rec.sid) return null;
      if (typeof rec.exp !== 'number' || !Number.isFinite(rec.exp)) return null;
      if (typeof rec.iat !== 'number' || !Number.isFinite(rec.iat)) return null;
      const nowSec = Math.floor(nowFn() / 1000);
      if (rec.exp <= nowSec) return null;
      return {
        sid: rec.sid,
        iat: rec.iat,
        exp: rec.exp,
        scope: 'onboarding',
      };
    },
    peek(token: string) {
      const payload = this.verify(token);
      if (!payload) return null;
      const nowMs = nowFn();
      const entry = store.get(payload.sid);
      if (!entry || entry.expiresAtMs <= nowMs) {
        if (entry) store.delete(payload.sid);
        return null;
      }
      const remainingTurns = Math.max(0, options.maxTurns - entry.turnsUsed);
      return {
        valid: true,
        turnsUsed: entry.turnsUsed,
        remainingTurns,
        maxTurns: options.maxTurns,
      };
    },
    consumeTurn(token: string) {
      if (!options.secret) {
        return { ok: false, reason: 'missing_secret', maxTurns: options.maxTurns };
      }
      const payload = this.verify(token);
      if (!payload) {
        return { ok: false, reason: 'invalid_token', maxTurns: options.maxTurns };
      }
      const nowMs = nowFn();
      prune(nowMs);
      let entry = store.get(payload.sid);
      if (!entry) {
        // Re-create tracking entry bounded to token exp so a valid unexpired token
        // cannot exceed maxTurns after eviction? For maximum safety, reject unknown sid
        // if token wasn't minted by this store instance.
        return { ok: false, reason: 'invalid_token', maxTurns: options.maxTurns };
      }
      if (entry.turnsUsed >= options.maxTurns) {
        return { ok: false, reason: 'cap_reached', maxTurns: options.maxTurns };
      }
      entry.turnsUsed += 1;
      const remainingTurns = Math.max(0, options.maxTurns - entry.turnsUsed);
      return {
        ok: true,
        sid: payload.sid,
        turn: entry.turnsUsed,
        remainingTurns,
        maxTurns: options.maxTurns,
      };
    },
  };
}

export async function verifyTurnstileToken(params: {
  token: string;
  remoteIp: string;
  secretKey: string;
  allowDevNoTurnstile: boolean;
  nodeEnv: string;
  verifierImpl?: TurnstileVerifierFn;
}): Promise<TurnstileVerifyResult> {
  if (params.verifierImpl) {
    return params.verifierImpl(params.token, params.remoteIp);
  }
  if (params.secretKey) {
    if (!params.token) {
      return {
        ok: false,
        status: 403,
        code: 'TURNSTILE_REQUIRED',
        message: '봇 방지 인증(Turnstile) 토큰이 필요합니다.',
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), TURNSTILE_TIMEOUT_MS);
    try {
      const form = new URLSearchParams({
        secret: params.secretKey,
        response: params.token,
        ...(params.remoteIp ? { remoteip: params.remoteIp } : {}),
      });
      const res = await fetch(TURNSTILE_VERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          status: 503,
          code: 'TURNSTILE_UPSTREAM_ERROR',
          message: 'Turnstile 인증 서버 응답 오류가 발생했습니다.',
        };
      }
      const data = (await res.json()) as { success?: unknown };
      if (data?.success !== true) {
        return {
          ok: false,
          status: 403,
          code: 'TURNSTILE_INVALID',
          message: '봇 방지 인증(Turnstile)에 실패했습니다. 다시 시도해 주세요.',
        };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'TURNSTILE_UNREACHABLE',
        message: 'Turnstile 인증 서버에 연결할 수 없습니다.',
      };
    } finally {
      clearTimeout(timer);
    }
  }
  const normalizedEnv = params.nodeEnv.trim().toLowerCase();
  if (normalizedEnv !== 'production' && params.allowDevNoTurnstile) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 503,
    code: 'TURNSTILE_NOT_CONFIGURED',
    message: '서버에 Turnstile 인증 키가 설정되지 않아 새 세션을 시작할 수 없습니다.',
  };
}

export function applySecurityHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
}

export function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: readonly string[]
): { isPreflight: boolean; originAllowed: boolean } {
  const origin = getSingleHeader(req.headers, 'origin');
  const originAllowed = Boolean(origin && allowedOrigins.includes(origin));
  res.setHeader('Vary', 'Origin');
  if (originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      [
        'Content-Type',
        'X-NestWay-Session',
        'X-NestWay-Pro-Token',
        'X-NestWay-Turnstile-Token',
        'X-NestWay-BYOK-Provider',
        'X-NestWay-BYOK-Key',
        'X-NestWay-BYOK-Model',
      ].join(', ')
    );
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if ((req.method ?? '').toUpperCase() === 'OPTIONS') {
    res.writeHead(originAllowed || !origin ? 204 : 403, SECURITY_HEADERS);
    res.end();
    return { isPreflight: true, originAllowed };
  }
  return { isPreflight: false, originAllowed };
}

export interface RateLimiter {
  check(key: string): boolean;
}

export function createRateLimiter(options: {
  maxPerMinute: number;
  windowMs?: number;
  maxKeys?: number;
  nowFn?: () => number;
}): RateLimiter {
  const nowFn = options.nowFn ?? (() => Date.now());
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? RATE_LIMIT_MAX_KEYS;
  const hits = new Map<string, number[]>();
  const pruneThrottleMs = Math.max(1_000, Math.floor(windowMs / 4));
  let lastPruneMs = 0;

  const pruneExpired = (cutoff: number, now: number) => {
    lastPruneMs = now;
    for (const [k, timestamps] of hits.entries()) {
      const recent = timestamps.filter((t) => t > cutoff);
      if (recent.length === 0) {
        hits.delete(k);
      } else if (recent.length !== timestamps.length) {
        hits.set(k, recent);
      }
    }
  };

  const setRefreshed = (key: string, value: number[]) => {
    if (hits.has(key)) hits.delete(key);
    hits.set(key, value);
  };

  return {
    check(key: string): boolean {
      const now = nowFn();
      const cutoff = now - windowMs;
      const existing = hits.get(key);
      const recent = existing ? existing.filter((t) => t > cutoff) : [];
      if (recent.length >= options.maxPerMinute) {
        setRefreshed(key, recent);
        return false;
      }
      recent.push(now);
      setRefreshed(key, recent);
      if (hits.size > maxKeys) {
        const oldestEntry = hits.entries().next().value;
        const oldestTimestamps = oldestEntry ? oldestEntry[1] : undefined;
        const oldestExpired =
          oldestTimestamps !== undefined &&
          (oldestTimestamps.length === 0 || oldestTimestamps[oldestTimestamps.length - 1] <= cutoff);
        if (oldestExpired || now - lastPruneMs >= pruneThrottleMs) {
          pruneExpired(cutoff, now);
        }
        while (hits.size > maxKeys) {
          const oldest = hits.keys().next().value;
          if (oldest === undefined) break;
          hits.delete(oldest);
        }
      }
      return true;
    },
  };
}

export function getClientIp(req: IncomingMessage): string {
  return req.socket?.remoteAddress || 'unknown';
}

export type BodyReadResult =
  | { ok: true; buffer: BufferInstance }
  | { ok: false; status: 400 | 413; code: string; message: string };

export async function readBodyLimited(
  req: IncomingMessage,
  maxBytes: number
): Promise<BodyReadResult> {
  const contentLengthRaw = getSingleHeader(req.headers, 'content-length');
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return {
        ok: false,
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: `요청 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다.`,
      };
    }
  }

  return new Promise<BodyReadResult>((resolve) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    let ended = false;

    const clearChunks = () => {
      for (const c of chunks) {
        if (typeof c.fill === 'function') c.fill(0);
      }
      chunks.length = 0;
    };

    const finish = (result: BodyReadResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        // Zero both the incoming oversized chunk and any buffered chunks immediately.
        if (typeof chunk.fill === 'function') chunk.fill(0);
        clearChunks();
        req.resume();
        finish({
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: `요청 크기가 허용 한도(${maxBytes} bytes)를 초과했습니다.`,
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      ended = true;
      const buffer = Buffer.concat(chunks, total);
      clearChunks();
      finish({ ok: true, buffer });
    });

    req.on('aborted', () => {
      clearChunks();
      finish({
        ok: false,
        status: 400,
        code: 'BODY_ABORTED',
        message: '요청 본문 전송이 중단되었습니다.',
      });
    });

    req.on('close', () => {
      if (ended || settled) return;
      clearChunks();
      finish({
        ok: false,
        status: 400,
        code: 'BODY_ABORTED',
        message: '요청 본문 전송이 완료되기 전에 연결이 종료되었습니다.',
      });
    });

    req.on('error', () => {
      clearChunks();
      finish({
        ok: false,
        status: 400,
        code: 'BODY_READ_ERROR',
        message: '요청 본문을 읽는 중 오류가 발생했습니다.',
      });
    });
  });
}

export type JsonParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 400; code: string; message: string };

export function parseJsonSafe(buf: BufferInstance): JsonParseResult {
  if (buf.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_BODY',
      message: '요청 본문이 비어 있습니다.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON',
      message: '유효한 JSON 형식이 아닙니다.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_JSON_OBJECT',
      message: 'JSON 객체 형식이 필요합니다.',
    };
  }
  if (exceedsJsonDepth(parsed, MAX_JSON_DEPTH)) {
    return {
      ok: false,
      status: 400,
      code: 'JSON_TOO_DEEP',
      message: `JSON 중첩 깊이가 허용 한도(${MAX_JSON_DEPTH}단계)를 초과했습니다.`,
    };
  }
  const forbidden = findForbiddenKey(parsed);
  if (forbidden) {
    return {
      ok: false,
      status: 400,
      code: 'FORBIDDEN_KEY',
      message: `허용되지 않는 키가 포함되어 있습니다: ${forbidden}`,
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}
