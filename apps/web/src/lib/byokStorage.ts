export type ByokProvider = 'gemini' | 'openai' | 'anthropic';

export interface ByokConfig {
  provider: ByokProvider;
  model: string;
  apiKey: string;
}

export const BYOK_STORAGE_KEY = 'nestway_byok_config_v1';

export const DEFAULT_BYOK_MODELS: Record<ByokProvider, string> = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-5',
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

function isByokProvider(value: unknown): value is ByokProvider {
  return typeof value === 'string' && (VALID_BYOK_PROVIDERS as readonly string[]).includes(value);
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
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (!isByokProvider(rec.provider)) return null;
    const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
    const modelRaw = typeof rec.model === 'string' ? rec.model.trim() : '';
    const model = modelRaw || DEFAULT_BYOK_MODELS[rec.provider];
    return {
      provider: rec.provider,
      model,
      apiKey,
    };
  } catch {
    return null;
  }
}

/**
 * Saves BYOK settings into sessionStorage only.
 */
export function saveByokConfig(config: ByokConfig, storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  const normalized: ByokConfig = {
    provider: config.provider,
    model: config.model.trim() || DEFAULT_BYOK_MODELS[config.provider],
    apiKey: config.apiKey.trim(),
  };
  try {
    storage.setItem(BYOK_STORAGE_KEY, JSON.stringify(normalized));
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
  return Boolean(config && isByokProvider(config.provider) && config.apiKey.trim().length > 0);
}
