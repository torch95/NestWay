import { randomBytes } from 'node:crypto';

export type LlmProvider = 'gemini' | 'openai' | 'anthropic';

export interface ProviderModels {
  fast: string;
  strong: string;
}

export interface ApiConfig {
  nodeEnv: string;
  host: string;
  port: number;
  sessionSecret: string;
  sessionSecretConfigured: boolean;
  proTokenSecret: string;
  proTokenSecretConfigured: boolean;
  turnstileSecretKey: string;
  turnstileSiteKey: string;
  allowDevNoTurnstile: boolean;
  onboardingMaxTurns: number;
  corsAllowedOrigins: string[];
  apiKeys: Record<LlmProvider, string>;
  models: Record<LlmProvider, ProviderModels>;
  ocrProvider: LlmProvider | null;
  ocrMaxBytes: number;
  rateLimitMaxPerMin: number;
  requestTimeoutMs: number;
}

export const DEFAULT_ONBOARDING_MAX_TURNS = 15;
export const DEFAULT_OCR_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_RATE_LIMIT_MAX_PER_MIN = 60;
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;

const DEFAULT_DEV_ORIGINS: readonly string[] = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:8089',
  'http://127.0.0.1:8089',
];

const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function parseProvider(raw: string | undefined): LlmProvider | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'gemini' || v === 'openai' || v === 'anthropic') return v;
  return null;
}

function parseBool(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

const STRICT_INT_PATTERN = /^\d+$/;

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_INT_PATTERN.test(trimmed)) return fallback;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseModel(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  if (trimmed.includes('..') || trimmed.endsWith('.') || !MODEL_NAME_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function parseOrigins(raw: string | undefined, nodeEnv: string): string[] {
  if (raw !== undefined && raw.trim() !== '') {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '*' && /^https?:\/\/[^/\s]+$/i.test(s));
  }
  return nodeEnv === 'production' ? [] : [...DEFAULT_DEV_ORIGINS];
}

export function loadApiConfig(
  env: Record<string, string | undefined> = process.env
): ApiConfig {
  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase() || 'development';
  const isProd = nodeEnv === 'production';

  const rawSessionSecret = (env.AI_SESSION_SECRET ?? '').trim();
  const rawProSecret = (env.PRO_TOKEN_SECRET ?? '').trim();

  // In non-production dev mode, generate ephemeral process-local random secrets when unset.
  // In production, missing secrets stay empty so endpoints fail closed (503 / 402).
  const sessionSecretConfigured = rawSessionSecret.length >= 16;
  const sessionSecret = sessionSecretConfigured
    ? rawSessionSecret
    : isProd
      ? ''
      : randomBytes(32).toString('hex');

  const proTokenSecretConfigured = rawProSecret.length >= 16;
  const proTokenSecret = proTokenSecretConfigured
    ? rawProSecret
    : isProd
      ? ''
      : randomBytes(32).toString('hex');

  const host = (env.AI_API_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const port = parseBoundedInt(env.AI_API_PORT, 8090, 1, 65535);
  const onboardingMaxTurns = parseBoundedInt(
    env.ONBOARDING_MAX_TURNS,
    DEFAULT_ONBOARDING_MAX_TURNS,
    1,
    15
  );
  const ocrMaxBytes = parseBoundedInt(
    env.OCR_MAX_BYTES,
    DEFAULT_OCR_MAX_BYTES,
    1024,
    20 * 1024 * 1024
  );
  const rateLimitMaxPerMin = parseBoundedInt(
    env.RATE_LIMIT_MAX_PER_MIN,
    DEFAULT_RATE_LIMIT_MAX_PER_MIN,
    1,
    600
  );
  const requestTimeoutMs = parseBoundedInt(
    env.AI_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1000,
    120_000
  );

  return {
    nodeEnv,
    host,
    port,
    sessionSecret,
    sessionSecretConfigured,
    proTokenSecret,
    proTokenSecretConfigured,
    turnstileSecretKey: (env.TURNSTILE_SECRET_KEY ?? '').trim(),
    turnstileSiteKey: (env.TURNSTILE_SITE_KEY ?? '').trim(),
    allowDevNoTurnstile: !isProd && parseBool(env.ALLOW_DEV_NO_TURNSTILE),
    onboardingMaxTurns,
    corsAllowedOrigins: parseOrigins(env.CORS_ALLOWED_ORIGINS, nodeEnv),
    apiKeys: {
      gemini: (env.GEMINI_API_KEY ?? '').trim(),
      openai: (env.OPENAI_API_KEY ?? '').trim(),
      anthropic: (env.ANTHROPIC_API_KEY ?? '').trim(),
    },
    models: {
      gemini: {
        fast: parseModel(env.AI_FAST_MODEL_GEMINI, 'gemini-3.5-flash-lite'),
        strong: parseModel(env.AI_STRONG_MODEL_GEMINI, 'gemini-4-hydrogen'),
      },
      openai: {
        fast: parseModel(env.AI_FAST_MODEL_OPENAI, 'gpt-6-luna'),
        strong: parseModel(env.AI_STRONG_MODEL_OPENAI, 'gpt-6.2-sol'),
      },
      anthropic: {
        fast: parseModel(env.AI_FAST_MODEL_ANTHROPIC, 'claude-haiku-5-5'),
        strong: parseModel(env.AI_STRONG_MODEL_ANTHROPIC, 'claude-sonnet-5-6'),
      },
    },
    ocrProvider: parseProvider(env.OCR_PROVIDER),
    ocrMaxBytes,
    rateLimitMaxPerMin,
    requestTimeoutMs,
  };
}
