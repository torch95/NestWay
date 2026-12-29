import React, { useEffect, useRef, useState } from 'react';
import {
  LEGAL_DISCLAIMER_KR,
  PII_MINIMIZATION_WARNING_KR,
  type AgentToolName,
  type InterviewState,
  type ToolResult,
  getInterviewStatus,
} from '@nestway/agent';
import type { SimulationInputs } from '@nestway/engine';
import {
  type ChatMessageItem,
  type ProxyHealth,
  type QuickActionId,
  advanceInterviewFromToolCall,
  checkUserInputPii,
  isProxyProviderAvailable,
  runByokChatTurn,
  runDeterministicQuickAction,
  runProxyChatTurn,
} from '../lib/aiClient';
import {
  BYOK_PROVIDER_LABELS,
  type ByokConfig,
  isByokConfigured,
} from '../lib/byokStorage';

export interface CopilotDrawerProps {
  open: boolean;
  inputs: SimulationInputs;
  interviewState: InterviewState;
  messages: ChatMessageItem[];
  byokConfig: ByokConfig | null;
  proxyHealth?: ProxyHealth | null;
  proToken?: string | null;
  byokModalOpen?: boolean;
  onClose: () => void;
  onApplyExternalInputs: (next: SimulationInputs, notice?: string) => void;
  onAppendMessage: (msg: ChatMessageItem) => void;
  onUpdateInterviewState?: (next: InterviewState) => void;
  onOpenByokSettings: () => void;
  onSwitchToBriefing?: () => void;
}

const QUICK_ACTIONS: Array<{ id: QuickActionId; label: string }> = [
  { id: 'diagnosis', label: '핵심 진단' },
  { id: 'retire_plus_2y', label: '은퇴 +2년 비교' },
  { id: 'plan_b', label: 'Plan B 레버' },
  { id: 'hi_dependent_cliff', label: '건보·피부양자 절벽' },
  { id: 'corporate_tax_cliff', label: '법인·성실신고 점검' },
];

const PII_TYPE_LABELS: Record<string, string> = {
  rrn: '주민등록번호 형식',
  mobile_phone: '휴대전화번호 형식',
  card_number: '카드번호 형식',
  bank_account: '계좌번호 형식',
};

function makeMsgId(): string {
  return `cp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const CopilotDrawer: React.FC<CopilotDrawerProps> = ({
  open,
  inputs,
  interviewState,
  messages,
  byokConfig,
  proxyHealth = null,
  proToken = null,
  byokModalOpen = false,
  onClose,
  onApplyExternalInputs,
  onAppendMessage,
  onUpdateInterviewState,
  onOpenByokSettings,
  onSwitchToBriefing,
}) => {
  const [draft, setDraft] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [pendingPiiTypes, setPendingPiiTypes] = useState<string[] | null>(null);

  const drawerRef = useRef<HTMLElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const byokModalOpenRef = useRef(byokModalOpen);

  onCloseRef.current = onClose;
  byokModalOpenRef.current = byokModalOpen;

  const byokReady = isByokConfigured(byokConfig);
  const proProxyReady = Boolean(proToken && isProxyProviderAvailable(proxyHealth));
  const chatReady = byokReady || proProxyReady;

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (byokModalOpenRef.current || document.querySelector('.byok-modal-backdrop')) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && drawerRef.current) {
        const focusable = drawerRef.current.querySelectorAll<HTMLElement>(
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
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', handleKeyDown);
      abortRef.current?.abort();
      prevFocusRef.current?.focus();
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [open, messages.length]);

  const handleQuickAction = (actionId: QuickActionId, label: string) => {
    if (isSending) return;
    setErrorMsg('');
    onAppendMessage({
      id: makeMsgId(),
      role: 'user',
      content: `빠른 점검: ${label}`,
      createdAt: Date.now(),
    });
    const res = runDeterministicQuickAction(actionId, inputs);
    onAppendMessage({
      id: makeMsgId(),
      role: 'assistant',
      content: `[${res.title}]\n${res.summary}`,
      toolNames: [res.toolName],
      requiredDisclaimer: LEGAL_DISCLAIMER_KR,
      isDeterministic: true,
      quickActionId: actionId,
      toolPayload: res.result.ok ? res.result.data : undefined,
      createdAt: Date.now(),
    });
  };

  const sendChatMessage = async (text: string) => {
    if (isSending) return;
    if (!byokReady && !proProxyReady) {
      onOpenByokSettings();
      return;
    }
    setPendingPiiTypes(null);
    setErrorMsg('');
    setDraft('');
    setIsSending(true);

    onAppendMessage({
      id: makeMsgId(),
      role: 'user',
      content: text,
      createdAt: Date.now(),
    });

    const controller = new AbortController();
    abortRef.current = controller;
    let runningState = interviewState;
    const history = messages
      .filter((m) => !m.error)
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      if (byokReady && byokConfig) {
        const turn = await runByokChatTurn({
          config: byokConfig,
          history,
          userMessage: text,
          currentInputs: inputs,
          interviewStatus: getInterviewStatus(runningState),
          signal: controller.signal,
          onPatchApplied: (nextInputs) => {
            onApplyExternalInputs(nextInputs, '✓ 코파일럿이 입력값을 업데이트했습니다');
          },
          onToolExecuted: (toolName, result, toolArgs) => {
            const updated = advanceInterviewFromToolCall(runningState, toolName, result, toolArgs);
            if (updated !== runningState) {
              runningState = updated;
              onUpdateInterviewState?.(updated);
            }
          },
        });
        onAppendMessage({
          id: makeMsgId(),
          role: 'assistant',
          content: turn.replyText,
          toolNames: turn.toolCalls.map((c) => c.name),
          guardrailWarnings: turn.guardrail.warnings,
          requiredDisclaimer: turn.guardrail.requiredDisclaimer,
          createdAt: Date.now(),
        });
      } else {
        const turn = await runProxyChatTurn({
          endpoint: 'copilot',
          history,
          userMessage: text,
          currentInputs: inputs,
          interviewStatus: getInterviewStatus(runningState),
          proToken,
          signal: controller.signal,
          onPatchApplied: (nextInputs) => {
            onApplyExternalInputs(nextInputs, '✓ Pro 코파일럿이 입력값을 업데이트했습니다');
          },
          onTool: (toolName, ok, meta) => {
            if (!ok) return;
            const toolResult: ToolResult = {
              ok: true,
              data: {
                ...(meta?.result?.appliedPresetId
                  ? { appliedPresetId: meta.result.appliedPresetId }
                  : {}),
                ...(meta?.result?.triggeredTier2Branches
                  ? { triggeredTier2Branches: meta.result.triggeredTier2Branches }
                  : {}),
              },
            };
            const updated = advanceInterviewFromToolCall(
              runningState,
              toolName as AgentToolName,
              toolResult,
              meta?.args
            );
            if (updated !== runningState) {
              runningState = updated;
              onUpdateInterviewState?.(updated);
            }
          },
        });
        onAppendMessage({
          id: makeMsgId(),
          role: 'assistant',
          content: turn.replyText,
          toolNames: turn.toolCalls.map((c) => c.name),
          guardrailWarnings: turn.guardrailWarnings,
          requiredDisclaimer: turn.requiredDisclaimer,
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '요청에 실패했습니다.';
      setErrorMsg(msg);
      onAppendMessage({
        id: makeMsgId(),
        role: 'assistant',
        content: `오류: ${msg}`,
        error: msg,
        createdAt: Date.now(),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setIsSending(false);
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || isSending) return;
    if (!chatReady) {
      onOpenByokSettings();
      return;
    }
    const pii = checkUserInputPii(text);
    if (pii.hasPii) {
      setPendingPiiTypes(pii.detectedTypes.map((t) => PII_TYPE_LABELS[t] ?? t));
      return;
    }
    void sendChatMessage(text);
  };

  return (
    <>
      {open && (
        <div
          className="copilot-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <aside
        ref={drawerRef}
        className={`copilot-drawer ${open ? 'is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="AI 코파일럿"
        hidden={!open}
      >
        <div className="copilot-header">
          <div>
            <p className="copilot-eyebrow">1-Won Exact Copilot</p>
            <h2 className="copilot-title">AI 코파일럿</h2>
          </div>
          <div className="copilot-header-actions">
            <button
              type="button"
              className="btn copilot-key-btn"
              onClick={onOpenByokSettings}
              aria-label="BYOK API 키 설정 열기"
            >
              {byokReady ? '🔑 BYOK 연결' : proProxyReady ? '✨ Pro 프록시' : '🔑 키 설정'}
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="btn copilot-close-btn"
              onClick={onClose}
              aria-label="AI 코파일럿 닫기"
            >
              ✕
            </button>
          </div>
        </div>

        <div className="copilot-body">
          <div className="copilot-quick-section">
            <span className="copilot-section-label">
              즉시 실행 점검 (키 없이 0원)
            </span>
            <div className="copilot-chip-row">
              {QUICK_ACTIONS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="btn copilot-chip"
                  disabled={isSending}
                  onClick={() => handleQuickAction(a.id, a.label)}
                >
                  {a.label}
                </button>
              ))}
              {onSwitchToBriefing && (
                <button
                  type="button"
                  className="btn copilot-chip"
                  disabled={isSending}
                  onClick={() => {
                    onSwitchToBriefing();
                    onCloseRef.current();
                  }}
                >
                  브리핑 보기 →
                </button>
              )}
            </div>
          </div>

          <div className="copilot-notice">
            {PII_MINIMIZATION_WARNING_KR}
          </div>

          <div className="copilot-messages" role="log" aria-live="polite">
            {messages.length === 0 ? (
              <p className="copilot-empty">
                위 빠른 점검 칩으로 현재 조건을 즉시 진단하거나,{' '}
                {byokReady
                  ? `${BYOK_PROVIDER_LABELS[byokConfig!.provider]}로 자유 질문을 입력하세요.`
                  : proProxyReady
                    ? 'Pro 무제한 프록시 코파일럿이 활성화되었습니다.'
                    : 'BYOK 키 또는 Pro 토큰을 연결해 자연어 상담을 시작하세요.'}
              </p>
            ) : (
              messages.map((msg) => (
                <article
                  key={msg.id}
                  className={`ai-message ai-message--${msg.role} ${msg.error ? 'is-error' : ''}`}
                >
                  <div className="ai-message-meta">
                    <span>
                      {msg.role === 'user' ? '나' : msg.isDeterministic ? '엔진 점검' : '코파일럿'}
                    </span>
                    {msg.toolNames && msg.toolNames.length > 0 && (
                      <span className="ai-tool-tag">{msg.toolNames.join(', ')}</span>
                    )}
                  </div>
                  <p className="ai-message-body">{msg.content}</p>
                  {msg.guardrailWarnings && msg.guardrailWarnings.length > 0 && (
                    <div className="ai-guardrail-warning" role="alert">
                      <ul>
                        {msg.guardrailWarnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </article>
              ))
            )}
            <div ref={logEndRef} />
          </div>

          {pendingPiiTypes && (
            <div className="ai-pii-confirm" role="alertdialog" aria-label="민감정보 감지 경고">
              <p>
                민감정보 패턴(<strong>{pendingPiiTypes.join(', ')}</strong>)이 감지되었습니다. 전송할까요?
              </p>
              <div className="ai-pii-confirm-actions">
                <button type="button" className="btn" onClick={() => setPendingPiiTypes(null)}>
                  취소
                </button>
                <button
                  type="button"
                  className="btn ai-danger-btn"
                  onClick={() => void sendChatMessage(draft.trim())}
                >
                  전송
                </button>
              </div>
            </div>
          )}

          {errorMsg && (
            <p className="ai-error-banner" role="alert">
              {errorMsg}
            </p>
          )}
        </div>

        <form onSubmit={handleSubmit} className="copilot-composer">
          <textarea
            rows={2}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (pendingPiiTypes) setPendingPiiTypes(null);
            }}
            placeholder={
              chatReady
                ? '현재 입력값 기준으로 질문하거나 수정을 요청하세요...'
                : 'BYOK 키 설정 또는 Pro 토큰 연결 후 자유 질문이 활성화됩니다'
            }
            disabled={!chatReady || isSending}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
          />
          <div className="copilot-composer-row">
            <span className="copilot-disclaimer-short">참고 시뮬레이션 · 비자문</span>
            {!chatReady ? (
              <button type="button" className="btn ai-primary-btn" onClick={onOpenByokSettings}>
                키 연결
              </button>
            ) : isSending ? (
              <button
                type="button"
                className="btn ai-danger-btn"
                onClick={() => abortRef.current?.abort()}
              >
                중단
              </button>
            ) : (
              <button type="submit" className="btn ai-primary-btn" disabled={!draft.trim()}>
                전송
              </button>
            )}
          </div>
          <p className="copilot-disclaimer-full">{LEGAL_DISCLAIMER_KR}</p>
        </form>
      </aside>
    </>
  );
};
