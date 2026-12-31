import React, { useEffect, useRef, useState } from 'react';
import {
  BYOK_PROVIDER_LABELS,
  DEFAULT_BYOK_MODELS,
  VALID_BYOK_PROVIDERS,
  type ByokConfig,
  type ByokProvider,
  clearByokConfig,
  isByokConfigured,
  saveByokConfig,
  validateByokConfig,
} from '../lib/byokStorage';

export interface ByokSettingsModalProps {
  open: boolean;
  config: ByokConfig | null;
  proToken?: string | null;
  onChangeProToken?: (next: string | null) => void;
  onClose: () => void;
  onChangeConfig: (next: ByokConfig | null) => void;
}

export const ByokSettingsModal: React.FC<ByokSettingsModalProps> = ({
  open,
  config,
  proToken = null,
  onChangeProToken,
  onClose,
  onChangeConfig,
}) => {
  const [provider, setProvider] = useState<ByokProvider>(config?.provider ?? 'gemini');
  const [model, setModel] = useState<string>(config?.model ?? DEFAULT_BYOK_MODELS.gemini);
  const [apiKey, setApiKey] = useState<string>(config?.apiKey ?? '');
  const [proTokenInput, setProTokenInput] = useState<string>(proToken ?? '');
  const [proTokenStatus, setProTokenStatus] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [statusMsg, setStatusMsg] = useState<string>('');

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstInputRef = useRef<HTMLSelectElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  const configRef = useRef(config);
  const proTokenRef = useRef(proToken);

  onCloseRef.current = onClose;
  configRef.current = config;
  proTokenRef.current = proToken;

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const currentConfig = configRef.current;
    const nextProvider = currentConfig?.provider ?? 'gemini';
    setProvider(nextProvider);
    setModel(currentConfig?.model ?? DEFAULT_BYOK_MODELS[nextProvider]);
    setApiKey(currentConfig?.apiKey ?? '');
    setProTokenInput(proTokenRef.current ?? '');
    setProTokenStatus('');
    setError('');
    setStatusMsg('');

    const focusTimer = window.setTimeout(() => {
      firstInputRef.current?.focus();
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      document.removeEventListener('keydown', handleKeyDown, true);
      prevFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  const handleProviderChange = (next: ByokProvider) => {
    setProvider(next);
    setModel(DEFAULT_BYOK_MODELS[next]);
    setError('');
    setStatusMsg('');
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setStatusMsg('');
    const validated = validateByokConfig({ provider, model, apiKey });
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const saved = saveByokConfig(validated.config);
    onChangeConfig(validated.config);
    setStatusMsg(
      saved
        ? '현재 브라우저 탭(sessionStorage)에 저장되었습니다.'
        : '메모리에 적용되었습니다 (sessionStorage 사용 불가).'
    );
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      onCloseRef.current();
    }, 250);
  };

  const handleClear = () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    clearByokConfig();
    setApiKey('');
    setError('');
    setStatusMsg('저장된 API 키를 삭제했습니다.');
    onChangeConfig(null);
  };

  return (
    <div
      className="byok-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="byok-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="byok-modal-title"
      >
        <div className="byok-modal-header">
          <div>
            <p className="byok-modal-eyebrow">BYOK 실험실 설정</p>
            <h2 id="byok-modal-title">개인 LLM API 키 연결</h2>
          </div>
          <button
            type="button"
            className="btn byok-close-btn"
            onClick={onClose}
            aria-label="BYOK 설정 닫기"
          >
            ✕
          </button>
        </div>

        <div className="byok-privacy-note">
          <strong>보안 및 개인정보 안내</strong>
          <ul>
            <li>입력한 API 키는 브라우저에서 각 제공사 API로 직접 호출됩니다.</li>
            <li>
              키는 <code>sessionStorage</code>(현재 탭 전용)에만 보관되며, <code>localStorage</code>나
              NestWay 서버로 전송·저장되지 않습니다.
            </li>
            <li>탭을 닫으면 저장된 키는 자동으로 사라집니다.</li>
            <li>키가 없어도 추천 프리셋·7문항 빠른 입력·빠른 진단 버튼은 0원으로 동작합니다.</li>
          </ul>
        </div>

        <form onSubmit={handleSave} className="byok-form">
          <label className="byok-field">
            <span>AI 제공사</span>
            <select
              ref={firstInputRef}
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value as ByokProvider)}
            >
              {VALID_BYOK_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {BYOK_PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
          </label>

          <label className="byok-field">
            <span>
              모델 이름{' '}
              <button
                type="button"
                className="byok-inline-reset"
                onClick={() => setModel(DEFAULT_BYOK_MODELS[provider])}
              >
                기본값 복원
              </button>
            </span>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={DEFAULT_BYOK_MODELS[provider]}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="byok-field">
            <span>API 키</span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="브라우저 탭에만 임시 저장됩니다"
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          {provider === 'anthropic' && (
            <p className="byok-hint">
              Anthropic 브라우저 직접 호출 시 CORS 허용 헤더(<code>anthropic-dangerous-direct-browser-access</code>)가 자동 포함됩니다.
            </p>
          )}

          {error && (
            <p className="byok-feedback is-error" role="alert">
              {error}
            </p>
          )}
          {statusMsg && (
            <p className="byok-feedback is-ok" role="status">
              {statusMsg}
            </p>
          )}

          <div className="byok-actions">
            <button
              type="button"
              className="btn"
              onClick={handleClear}
              disabled={!isByokConfigured(config) && !apiKey}
            >
              키 삭제
            </button>
            <div className="byok-actions-right">
              <button type="button" className="btn" onClick={onClose}>
                취소
              </button>
              <button type="submit" className="btn byok-save-btn">
                저장 및 연결
              </button>
            </div>
          </div>
        </form>

        {onChangeProToken && (
          <section className="pro-token-section" aria-label="서버 Pro 토큰 설정">
            <h3 className="pro-token-title">서버 Pro 토큰 연결 (선택)</h3>
            <p className="pro-token-desc">
              BYOK 키 없이 서버에 연결된 프로젝트 API 키로 무제한 AI 코파일럿 및 캡처 OCR을 사용할 때
              발급받은 서명 토큰을 입력하세요. (현재 탭 <code>sessionStorage</code>에만 임시 저장)
            </p>
            <label className="byok-field">
              <span>Pro 토큰</span>
              <input
                type="password"
                value={proTokenInput}
                onChange={(e) => {
                  setProTokenInput(e.target.value);
                  setProTokenStatus('');
                }}
                placeholder="서명된 Pro 토큰 붙여넣기"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            {proTokenStatus && (
              <p className="byok-feedback is-ok" role="status">
                {proTokenStatus}
              </p>
            )}
            <div className="pro-token-actions">
              <button
                type="button"
                className="btn"
                disabled={!proToken && !proTokenInput}
                onClick={() => {
                  onChangeProToken(null);
                  setProTokenInput('');
                  setProTokenStatus('Pro 토큰을 삭제했습니다.');
                }}
              >
                토큰 삭제
              </button>
              <button
                type="button"
                className="btn byok-save-btn"
                disabled={!proTokenInput.trim()}
                onClick={() => {
                  const trimmed = proTokenInput.trim();
                  if (!trimmed) return;
                  onChangeProToken(trimmed);
                  setProTokenStatus('Pro 토큰이 현재 탭에 적용되었습니다.');
                }}
              >
                토큰 저장
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
