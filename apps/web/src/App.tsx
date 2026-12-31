import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createInterviewState, type InterviewState } from '@nestway/agent';
import { ActionGuideView, type AnalysisTileKey } from './components/ActionGuideView';
import { AiOnboardingChat } from './components/AiOnboardingChat';
import { ByokSettingsModal } from './components/ByokSettingsModal';
import { CopilotDrawer } from './components/CopilotDrawer';
import { InputWizard } from './components/InputWizard';
import {
  defineInputs,
  solveNestWaySlider,
  type OptimizationMasterPlan,
  type SimulationInputs,
} from '@nestway/engine';
import { buildScenarioFilename, parseScenarioJson, serializeScenario } from '@nestway/engine';
import {
  type ChatMessageItem,
  type ProxyHealth,
  type ProxyTurnInfo,
  fetchProxyHealth,
} from './lib/aiClient';
import { type ByokConfig, loadByokConfig } from './lib/byokStorage';
import {
  clearProToken,
  clearProxySessionToken,
  loadProToken,
  loadProxySessionToken,
  saveProToken,
  saveProxySessionToken,
} from './lib/proxyStorage';

const THEME_KEY = 'retire_opt_theme_v1';
const LOCAL_INPUTS_KEY = 'retire_opt_inputs_v1';

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    return (localStorage.getItem(THEME_KEY) as 'light' | 'dark') || 'light';
  });

  const [inputs, setInputs] = useState<SimulationInputs>(() => {
    try {
      const saved = localStorage.getItem(LOCAL_INPUTS_KEY);
      if (saved) return defineInputs(JSON.parse(saved));
    } catch {
      // ignore local parse error
    }
    return defineInputs();
  });

  const [appMode, setAppMode] = useState<'wizard' | 'briefing' | 'guide'>('wizard');
  const [wizardSubMode, setWizardSubMode] = useState<'chat' | 'manual'>('chat');
  const [wizardStep, setWizardStep] = useState<number>(1);
  const [briefingStep, setBriefingStep] = useState<number>(1);
  const [selectedTile, setSelectedTile] = useState<AnalysisTileKey | null>('tile1');
  const [isPrintMode, setIsPrintMode] = useState(false);
  const prevModeBeforePrintRef = useRef<'wizard' | 'briefing' | 'guide' | null>(null);
  const [snapshotA, setSnapshotA] = useState<OptimizationMasterPlan | null>(null);
  const [syncNotice, setSyncNotice] = useState<string>('');
  const [externalSyncVersion, setExternalSyncVersion] = useState<number>(0);
  const [copilotOpen, setCopilotOpen] = useState<boolean>(false);
  const [byokModalOpen, setByokModalOpen] = useState<boolean>(false);
  const [byokConfig, setByokConfig] = useState<ByokConfig | null>(() => loadByokConfig());
  const [proxyHealth, setProxyHealth] = useState<ProxyHealth | null>(null);
  const [proxySessionToken, setProxySessionToken] = useState<string | null>(() =>
    loadProxySessionToken()
  );
  const [proxyTurnInfo, setProxyTurnInfo] = useState<ProxyTurnInfo | null>(null);
  const [proToken, setProToken] = useState<string | null>(() => loadProToken());
  const [interviewState, setInterviewState] = useState<InterviewState>(() => createInterviewState());
  const [chatMessages, setChatMessages] = useState<ChatMessageItem[]>([]);
  const noticeTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatTabRef = useRef<HTMLButtonElement | null>(null);
  const manualTabRef = useRef<HTMLButtonElement | null>(null);

  const plan = useMemo(() => solveNestWaySlider(inputs), [inputs]);

  useEffect(() => {
    const handleBeforePrint = () => {
      setCopilotOpen(false);
      setIsPrintMode(true);
    };
    const handleAfterPrint = () => {
      setIsPrintMode(false);
      if (prevModeBeforePrintRef.current) {
        setAppMode(prevModeBeforePrintRef.current);
        prevModeBeforePrintRef.current = null;
      }
    };
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, []);

  const handlePrintReport = () => {
    setCopilotOpen(false);
    if (appMode !== 'guide') {
      prevModeBeforePrintRef.current = appMode;
      setAppMode('guide');
    }
    setIsPrintMode(true);
    window.setTimeout(() => window.print(), 80);
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem(LOCAL_INPUTS_KEY, JSON.stringify(inputs));
    } catch {
      // ignore storage quota errors
    }
  }, [inputs]);

  const notify = useCallback((msg: string, ms = 2500) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    setSyncNotice(msg);
    noticeTimerRef.current = window.setTimeout(() => {
      setSyncNotice('');
      noticeTimerRef.current = null;
    }, ms);
  }, []);

  const handleExportScenario = () => {
    const blob = new Blob([serializeScenario(inputs)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildScenarioFilename(inputs);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    notify('✓ 시나리오 저장됨');
  };

  const applyExternalInputs = useCallback((next: SimulationInputs, notice?: string) => {
    setInputs(next);
    setExternalSyncVersion((v) => v + 1);
    if (notice) notify(notice);
  }, [notify]);

  const handleAppendMessage = useCallback((msg: ChatMessageItem) => {
    setChatMessages((prev) => [...prev, msg]);
  }, []);

  const handleUpdateProxySession = useCallback((info: ProxyTurnInfo) => {
    setProxySessionToken(info.token);
    setProxyTurnInfo(info);
    saveProxySessionToken(info.token);
  }, []);

  const handleClearProxySession = useCallback(() => {
    setProxySessionToken(null);
    setProxyTurnInfo(null);
    clearProxySessionToken();
  }, []);

  const handleChangeProToken = useCallback((next: string | null) => {
    const trimmed = typeof next === 'string' ? next.trim() : '';
    if (trimmed) {
      saveProToken(trimmed);
      setProToken(trimmed);
    } else {
      clearProToken();
      setProToken(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchProxyHealth(controller.signal).then((health) => {
      if (!controller.signal.aborted) setProxyHealth(health);
    });
    return () => controller.abort();
  }, []);

  const closeCopilot = useCallback(() => setCopilotOpen(false), []);
  const closeByokModal = useCallback(() => setByokModalOpen(false), []);
  const openByokModal = useCallback(() => setByokModalOpen(true), []);

  const handleSubModeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = wizardSubMode === 'chat' ? 'manual' : 'chat';
      setWizardSubMode(next);
      (next === 'chat' ? chatTabRef : manualTabRef).current?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      setWizardSubMode('chat');
      chatTabRef.current?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      setWizardSubMode('manual');
      manualTabRef.current?.focus();
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 1_048_576) {
      notify('불러오기 실패: 파일 크기가 1MB를 초과합니다.', 4000);
      return;
    }
    try {
      const next = parseScenarioJson(await file.text());
      applyExternalInputs(next, '✓ 시나리오 불러옴');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '유효하지 않은 파일입니다.';
      notify(`불러오기 실패: ${msg}`, 4000);
    }
  };

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand-group">
          <span className="brand-emblem" aria-hidden="true">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
              <path d="M9 7h6M9 11h6" />
            </svg>
          </span>
          <strong className="brand-title">NestWay</strong>
          <span className="brand-badge">Slider</span>
          <span className="brand-sub">은퇴 금융자산 최적화 워크벤치 · 1-Won Exact</span>
        </div>

        <div className="top-actions">
          {syncNotice && (
            <span className="sync-notice-pill" role="status" aria-live="polite">
              {syncNotice}
            </span>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />

          <button
            type="button"
            className="btn"
            onClick={handleExportScenario}
            title="현재 입력한 조건을 로컬 JSON 파일로 저장합니다"
            aria-label="시나리오 내보내기"
          >
            📥<span className="btn-label"> 내보내기</span>
          </button>

          <button
            type="button"
            className="btn"
            onClick={() => fileInputRef.current?.click()}
            title="저장해 둔 시나리오 JSON 파일(또는 기존 user_state.json)을 불러옵니다"
            aria-label="시나리오 불러오기"
          >
            📤<span className="btn-label"> 불러오기</span>
          </button>

          <button
            type="button"
            className="btn print-report-btn"
            onClick={handlePrintReport}
            title="자산 컨설팅 마스터플랜 PDF 리포트 출력 (핵심 결과 브리핑 6단계 + 상세 분석 차트 + 51개년 원장 전체 수록)"
            aria-label="PDF 마스터플랜 리포트"
          >
            🖨️<span className="btn-label"> PDF 마스터플랜 리포트</span>
          </button>

          <button
            type="button"
            className={`btn copilot-toggle-btn ${copilotOpen ? 'is-open' : ''}`}
            onClick={() => setCopilotOpen((prev) => !prev)}
            aria-expanded={copilotOpen}
            aria-label="AI 코파일럿"
            title="AI 코파일럿 사이드 드로어 열기/닫기"
          >
            ✨<span className="btn-label"> AI 코파일럿</span>
          </button>

          <button
            type="button"
            className="btn"
            onClick={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
            aria-label={theme === 'light' ? '다크 테마' : '라이트 테마'}
          >
            {theme === 'light' ? '🌙' : '☀️'}
            <span className="btn-label">{theme === 'light' ? ' 다크' : ' 라이트'}</span>
          </button>
        </div>
      </header>

      <div className="binder-shell-wrap">
        <nav className="app-mode-switcher binder-tabs-bar" aria-label="화면 모드 전환">
          <button
            type="button"
            className={`app-mode-btn ${appMode === 'wizard' ? 'active' : ''}`}
            aria-current={appMode === 'wizard' ? 'page' : undefined}
            onClick={() => setAppMode('wizard')}
          >
            <span className="binder-tab-idx">STEP 01</span>
            <span className="label-full">① 조건 입력 (단계별 위저드)</span>
            <span className="label-short">① 입력</span>
          </button>
          <button
            type="button"
            className={`app-mode-btn ${appMode === 'briefing' ? 'active' : ''}`}
            aria-current={appMode === 'briefing' ? 'page' : undefined}
            onClick={() => setAppMode('briefing')}
          >
            <span className="binder-tab-idx">STEP 02</span>
            <span className="label-full">② 핵심 결과 브리핑 (단계별 슬라이드)</span>
            <span className="label-short">② 결과 브리핑</span>
          </button>
          <button
            type="button"
            className={`app-mode-btn ${appMode === 'guide' ? 'active' : ''}`}
            aria-current={appMode === 'guide' ? 'page' : undefined}
            onClick={() => setAppMode('guide')}
          >
            <span className="binder-tab-idx">STEP 03</span>
            <span className="label-full">③ 상세 분석 & 원장</span>
            <span className="label-short">③ 상세 분석</span>
          </button>
        </nav>

        <div className="binder-sheet">
          <div className="binder-arch-inner">
            {appMode === 'wizard' && (
              <main className="wizard-main-stage">
                <div
                  className="wizard-entry-subtoggle"
                  role="tablist"
                  aria-label="설계 입력 방식 선택"
                  onKeyDown={handleSubModeKeyDown}
                >
                  <button
                    ref={chatTabRef}
                    id="wizard-tab-chat"
                    type="button"
                    role="tab"
                    className="wizard-subtoggle-tab"
                    aria-selected={wizardSubMode === 'chat'}
                    aria-controls="wizard-panel-chat"
                    tabIndex={wizardSubMode === 'chat' ? 0 : -1}
                    onClick={() => setWizardSubMode('chat')}
                  >
                    💬 AI 대화로 설계하기
                  </button>
                  <button
                    ref={manualTabRef}
                    id="wizard-tab-manual"
                    type="button"
                    role="tab"
                    className="wizard-subtoggle-tab"
                    aria-selected={wizardSubMode === 'manual'}
                    aria-controls="wizard-panel-manual"
                    tabIndex={wizardSubMode === 'manual' ? 0 : -1}
                    onClick={() => setWizardSubMode('manual')}
                  >
                    📝 직접 입력
                  </button>
                </div>

                <div
                  role="tabpanel"
                  id="wizard-panel-chat"
                  aria-labelledby="wizard-tab-chat"
                  hidden={wizardSubMode !== 'chat'}
                >
                  <AiOnboardingChat
                    inputs={inputs}
                    plan={plan}
                    interviewState={interviewState}
                    messages={chatMessages}
                    byokConfig={byokConfig}
                    proxyHealth={proxyHealth}
                    proxySessionToken={proxySessionToken}
                    proxyTurnInfo={proxyTurnInfo}
                    proToken={proToken}
                    onUpdateProxySession={handleUpdateProxySession}
                    onClearProxySession={handleClearProxySession}
                    onUpdateInterviewState={setInterviewState}
                    onAppendMessage={handleAppendMessage}
                    onApplyExternalInputs={applyExternalInputs}
                    onOpenByokSettings={openByokModal}
                    onSwitchToManual={(targetStep) => {
                      if (targetStep !== undefined) setWizardStep(targetStep);
                      setWizardSubMode('manual');
                    }}
                    onSwitchToBriefing={() => {
                      setBriefingStep(1);
                      setAppMode('briefing');
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  />
                </div>

                <div
                  role="tabpanel"
                  id="wizard-panel-manual"
                  aria-labelledby="wizard-tab-manual"
                  hidden={wizardSubMode !== 'manual'}
                >
                  <InputWizard
                    inputs={inputs}
                    plan={plan}
                    step={wizardStep}
                    onStepChange={setWizardStep}
                    onChange={setInputs}
                    externalSyncVersion={externalSyncVersion}
                    onCompleteToGuide={() => {
                      setBriefingStep(1);
                      setAppMode('briefing');
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  />
                </div>
              </main>
            )}

            {(appMode === 'briefing' || appMode === 'guide') && (
              <main className="guide-main-stage">
                <ActionGuideView
                  inputs={inputs}
                  plan={plan}
                  snapshotA={snapshotA}
                  guideSection={appMode === 'briefing' ? 'briefing' : 'analytics'}
                  briefingStep={briefingStep}
                  onBriefingStepChange={setBriefingStep}
                  selectedTile={selectedTile}
                  isPrintMode={isPrintMode}
                  onPrintReport={handlePrintReport}
                  onSelectTile={setSelectedTile}
                  onSwitchToBriefing={() => {
                    setAppMode('briefing');
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  onSwitchToAnalytics={() => {
                    setAppMode('guide');
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  onJumpToAnalyticsTile={(tile) => {
                    setSelectedTile(tile);
                    setAppMode('guide');
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  onPinSnapshotA={() => setSnapshotA(plan)}
                  onClearSnapshotA={() => setSnapshotA(null)}
                  onChangeInputs={setInputs}
                  onBackToWizard={() => setAppMode('wizard')}
                  onJumpToWizardStep={(step) => {
                    setWizardSubMode('manual');
                    setWizardStep(step);
                    setAppMode('wizard');
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                />
              </main>
            )}
          </div>
        </div>
      </div>

      <CopilotDrawer
        open={copilotOpen}
        inputs={inputs}
        interviewState={interviewState}
        messages={chatMessages}
        byokConfig={byokConfig}
        proxyHealth={proxyHealth}
        proToken={proToken}
        byokModalOpen={byokModalOpen}
        onClose={closeCopilot}
        onApplyExternalInputs={applyExternalInputs}
        onAppendMessage={handleAppendMessage}
        onUpdateInterviewState={setInterviewState}
        onOpenByokSettings={openByokModal}
        onSwitchToBriefing={() => {
          setBriefingStep(1);
          setAppMode('briefing');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
      />

      <ByokSettingsModal
        open={byokModalOpen}
        config={byokConfig}
        proToken={proToken}
        onChangeProToken={handleChangeProToken}
        onClose={closeByokModal}
        onChangeConfig={setByokConfig}
      />
    </div>
  );
};
