// Tab-scoped sessionStorage-only persistence for Phase 3 proxy session & optional Pro token.
// NEVER uses localStorage and NEVER stores LLM API keys here.

export const PROXY_SESSION_STORAGE_KEY = 'nestway_proxy_session_v1';
export const PROXY_PRO_TOKEN_STORAGE_KEY = 'nestway_pro_token_v1';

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

export function loadProxySessionToken(storageOverride?: Storage | null): string | null {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return null;
  try {
    const val = storage.getItem(PROXY_SESSION_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function saveProxySessionToken(token: string, storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage || !token.trim()) return false;
  try {
    storage.setItem(PROXY_SESSION_STORAGE_KEY, token.trim());
    return true;
  } catch {
    return false;
  }
}

export function clearProxySessionToken(storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  try {
    storage.removeItem(PROXY_SESSION_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function loadProToken(storageOverride?: Storage | null): string | null {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return null;
  try {
    const val = storage.getItem(PROXY_PRO_TOKEN_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function saveProToken(token: string, storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  const trimmed = token.trim();
  try {
    if (!trimmed) {
      storage.removeItem(PROXY_PRO_TOKEN_STORAGE_KEY);
      return true;
    }
    storage.setItem(PROXY_PRO_TOKEN_STORAGE_KEY, trimmed);
    return true;
  } catch {
    return false;
  }
}

export function clearProToken(storageOverride?: Storage | null): boolean {
  const storage = storageOverride !== undefined ? storageOverride : getSessionStorage();
  if (!storage) return false;
  try {
    storage.removeItem(PROXY_PRO_TOKEN_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
