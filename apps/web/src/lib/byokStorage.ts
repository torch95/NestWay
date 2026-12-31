export type ByokProvider = 'gemini' | 'openai' | 'anthropic';

export interface ByokConfig {
  provider: ByokProvider;
  model: string;
  apiKey: string;
}

export const BYOK_STORAGE_KEY = 'nestway_byok_config_v1';

export const DEFAULT_BYOK_MODELS: Record<ByokProvider, string> = {
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
};

export const BYOK_PROVIDER_LABELS: Record<ByokProvider, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
};

export const VALID_BYOK_PROVIDERS: readonly ByokProvider[] = [
  'gemini',
  'openai',
  'anthropic',
] as const;

export const MODEL_NAME_MAX_LENGTH = 100;
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis) {
      return (globalThis as { sessionStorage?: Storage }).sessionStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

export function isByokProvider(value: unknown): value is ByokProvider {
  return typeof value === 'string' && (VALID_BYOK_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Checks whether a model identifier is strictly safe for URL path interpolation.
 * Allows 1..100 chars matching [A-Za-z0-9][A-Za-z0-9._-]*, rejecting '.', '..',
 * leading/trailing dots, consecutive '..', and whitespace/query/path chars.
 */
export function isValidModelName(model: unknown): model is string {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > MODEL_NAME_MAX_LENGTH) return false;
  if (trimmed.includes('..') || trimmed.endsWith('.')) return false;
  return MODEL_NAME_PATTERN.test(trimmed);
}

/**
 * Validates that a user-entered model identifier contains only safe URL path characters.
 */
export function validateModelName(model: unknown): string {
  if (typeof model !== 'string') {
    throw new Error('유효하지 않은 모델 이름입니다. 영문, 숫자, 점(.), 하이픈(-), 밑줄(_)만 입력해 주세요.');
  }
  const trimmed = model.trim();
  if (!isValidModelName(trimmed)) {
    throw new Error(
      `유효하지 않은 모델 이름입니다. 영문/숫자로 시작하는 1~${MODEL_NAME_MAX_LENGTH}자(영문, 숫자, ., -, _, 연속 점(..) 및 끝 점 불가)만 입력해 주세요.`
    );
  }
  return trimmed;
}

/**
 * Validates that an API key is a non-empty string without CR/LF or control characters.
 */
export function validateApiKey(apiKey: unknown): string {
  if (typeof apiKey !== 'string') {
    throw new Error('유효한 API 키 문자열을 입력해 주세요.');
  }
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error('API 키를 입력하거나 "키 삭제" 버튼으로 비워 주세요.');
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error('API 키에 줄바꿈 또는 제어문자를 포함할 수 없습니다.');
  }
  return trimmed;
}

/**
 * Validates a full BYOK configuration object, normalizing blank model strings to provider default.
 */
export function validateByokConfig(
  input: unknown
): { ok: true; config: ByokConfig } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'BYOK 설정 형식이 올바르지 않습니다.' };
  }
  const rec = input as Record<string, unknown>;
  if (!isByokProvider(rec.provider)) {
    return { ok: false, error: '지원하지 않는 AI 제공사입니다. (gemini, openai, anthropic 중 선택)' };
  }
  let apiKey: string;
  try {
    apiKey = validateApiKey(rec.apiKey);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '유효하지 않은 API 키입니다.' };
  }
  if (rec.model !== undefined && typeof rec.model !== 'string') {
    return { ok: false, error: '유효하지 않은 모델 이름입니다.' };
  }
  const modelRaw = typeof rec.model === 'string' ? rec.model.trim() : '';
  let model = modelRaw || DEFAULT_BYOK_MODELS[rec.provider];
  try {
    model = validateModelName(model);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '유효하지 않은 모델 이름입니다.' };
  }
  return {
    ok: true,
    config: {
      provider: rec.provider,
      model,
      apiKey,
    },
  };
}

/**
 * Loads BYOK settings from sessionStorage (tab-scoped only; never persisted across tabs/server).
 */
export function loadByokConfig(storageOverride?: Storage | null): ByokConfig | null {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const validated = validateByokConfig(parsed);
    return validated.ok ? validated.config : null;
  } catch {
    return null;
  }
}

/**
 * Saves BYOK settings into sessionStorage only. Returns false without writing when invalid.
 */
export function saveByokConfig(config: ByokConfig, storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  const validated = validateByokConfig(config);
  if (!validated.ok) return false;
  try {
    storage.setItem(BYOK_STORAGE_KEY, JSON.stringify(validated.config));
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears BYOK settings from sessionStorage.
 */
export function clearByokConfig(storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  try {
    storage.removeItem(BYOK_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function isByokConfigured(config: ByokConfig | null | undefined): config is ByokConfig {
  if (!config || typeof config !== 'object') return false;
  return (
    isByokProvider(config.provider) &&
    typeof config.apiKey === 'string' &&
    config.apiKey.trim().length > 0 &&
    !CONTROL_CHAR_PATTERN.test(config.apiKey.trim()) &&
    isValidModelName(config.model)
  );
}
