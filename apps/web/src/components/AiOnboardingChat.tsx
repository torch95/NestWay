import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  LEGAL_DISCLAIMER_KR,
  PII_MINIMIZATION_WARNING_KR,
  TIER1_QUESTIONS,
  TIER2_BRANCH_LABELS,
  type AgentToolName,
  type InterviewEvent,
  type InterviewState,
  type Tier1Slot,
  type Tier2Branch,
  type ToolResult,
  advanceInterviewState,
  detectTier2Branches,
  executeTool,
  getInterviewStatus,
} from '@nestway/agent';
import {
  PRESET_SCENARIOS,
  classifyPlanVerdict,
  evaluateSensitivityBand,
  formatKRW,
  pickActiveCard,
  type OptimizationMasterPlan,
  type SimulationInputs,
} from '@nestway/engine';
import {
  type ChatMessageItem,
  type OcrExtractResponse,
  type ProxyHealth,
  type ProxyTurnInfo,
  type QuickActionId,
  advanceInterviewFromToolCall,
  checkUserInputPii,
  extractOcrCandidatePatch,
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
import { WizardLiveChip } from './WizardLiveChip';

export interface AiOnboardingChatProps {
  inputs: SimulationInputs;
  plan: OptimizationMasterPlan;
  interviewState: InterviewState;
  messages: ChatMessageItem[];
  byokConfig: ByokConfig | null;
  proxyHealth?: ProxyHealth | null;
  proxySessionToken?: string | null;
  proxyTurnInfo?: ProxyTurnInfo | null;
  proToken?: string | null;
  onUpdateProxySession?: (info: ProxyTurnInfo) => void;
  onClearProxySession?: () => void;
  onUpdateInterviewState: (next: InterviewState) => void;
  onAppendMessage: (msg: ChatMessageItem) => void;
  onApplyExternalInputs: (next: SimulationInputs, notice?: string) => void;
  onOpenByokSettings: () => void;
  onSwitchToManual: (step?: number) => void;
  onSwitchToBriefing: () => void;
}

interface DiagnosisSnapshot {
  verdictBadge: string;
  verdictSummary: string;
  survivalProbabilityPercent: number;
  winnerTitle: string;
  finalNetFormatted: string;
  sustainableMonthlyFormatted: string;
  triggeredBranches: Tier2Branch[];
  maxResidual: number;
}

const PII_TYPE_LABELS: Record<string, string> = {
  rrn: '주민등록번호 형식',
  mobile_phone: '휴대전화번호 형식',
  card_number: '카드번호 형식',
  bank_account: '계좌번호 형식',
};

const BRANCH_TO_ACTION: Partial<Record<Tier2Branch, QuickActionId>> = {
  plan_b: 'plan_b',
  corporate: 'corporate_tax_cliff',
  hi_dependent: 'hi_dependent_cliff',
};

function makeMsgId(): string {
  return `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function extractDiagnosisSnapshot(data: unknown): DiagnosisSnapshot | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, any>;
  if (!d.verdict || typeof d.survivalProbabilityPercent !== 'number') return null;
  return {
    verdictBadge: String(d.verdict.badge ?? ''),
    verdictSummary: String(d.verdict.summary ?? ''),
    survivalProbabilityPercent: d.survivalProbabilityPercent,
    winnerTitle: String(d.winnerTitle ?? ''),
    finalNetFormatted: String(d.activeCard?.finalDisposableNetWorthFormatted ?? '-'),
    sustainableMonthlyFormatted: String(d.activeCard?.sustainableMonthlyLivingExpenseFormatted ?? '-'),
    triggeredBranches: Array.isArray(d.triggeredTier2Branches)
      ? (d.triggeredTier2Branches as Tier2Branch[])
      : [],
    maxResidual: typeof d.maxAccountingResidualAbs === 'number' ? d.maxAccountingResidualAbs : 0,
  };
}

export const AiOnboardingChat: React.FC<AiOnboardingChatProps> = ({
  inputs,
  plan,
  interviewState,
  messages,
  byokConfig,
  proxyHealth = null,
  proxySessionToken = null,
  proxyTurnInfo = null,
  proToken = null,
  onUpdateProxySession,
  onClearProxySession,
  onUpdateInterviewState,
  onAppendMessage,
  onApplyExternalInputs,
  onOpenByokSettings,
  onSwitchToManual,
  onSwitchToBriefing,
}) => {
  const [draft, setDraft] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isOcrLoading, setIsOcrLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [pendingPiiTypes, setPendingPiiTypes] = useState<string[] | null>(null);
  const [turnstileTokenInput, setTurnstileTokenInput] = useState('');
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const [ocrPreview, setOcrPreview] = useState<OcrExtractResponse | null>(null);
  const ocrFileInputRef = useRef<HTMLInputElement | null>(null);
  const [hasDiagnosis, setHasDiagnosis] = useState<boolean>(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (extractDiagnosisSnapshot(messages[i].toolPayload)) return true;
    }
    return false;
  });

  // Guided Tier 1 quick-entry form values synced cleanly per current question
  const [hasSpouseInput, setHasSpouseInput] = useState<boolean>(inputs.pension.hasSpouse ?? true);
  const [ageSelfInput, setAgeSelfInput] = useState<number>(inputs.pension.currentAgeSelf);
  const [ageSpouseInput, setAgeSpouseInput] = useState<number>(inputs.pension.currentAgeSpouse);
  const [retireAgeInput, setRetireAgeInput] = useState<number>(
    inputs.transition.targetRetirementAgeSelf
  );
  const [livingManInput, setLivingManInput] = useState<number>(
    Math.round(inputs.cashflow.targetNetMonthlyLivingExpense / 10_000)
  );
  const [generalAssetEokInput, setGeneralAssetEokInput] = useState<number>(
    Number((inputs.asset.totalInvestment / 100_000_000).toFixed(2))
  );
  const [selfIsaManInput, setSelfIsaManInput] = useState<number>(
    Math.round((inputs.accounts.selfIsaBalance ?? 0) / 10_000)
  );
  const [selfPensionManInput, setSelfPensionManInput] = useState<number>(
    Math.round((inputs.accounts.selfPersonalPensionBalance ?? 0) / 10_000)
  );
  const [selfIrpManInput, setSelfIrpManInput] = useState<number>(
    Math.round((inputs.accounts.selfRetirementPensionBalance ?? 0) / 10_000)
  );
  const [severanceManInput, setSeveranceManInput] = useState<number>(
    Math.round((inputs.transition.expectedSeverancePay ?? 0) / 10_000)
  );
  const [monthlySaveManInput, setMonthlySaveManInput] = useState<number>(
    Math.round((inputs.transition.preRetirementMonthlySavings ?? 0) / 10_000)
  );
  const [housingTypeInput, setHousingTypeInput] = useState<'own' | 'rent'>(
    inputs.realEstate.housingType === 'rent' ? 'rent' : 'own'
  );
  const [houseValueEokInput, setHouseValueEokInput] = useState<number>(
    Number(((inputs.realEstate.officiallyAssessedValue ?? 0) / 100_000_000).toFixed(2))
  );
  const [leaseDepositEokInput, setLeaseDepositEokInput] = useState<number>(
    Number(((inputs.realEstate.leaseDeposit ?? 0) / 100_000_000).toFixed(2))
  );
  const [monthlyRentManInput, setMonthlyRentManInput] = useState<number>(
    Math.round((inputs.realEstate.monthlyRent ?? 0) / 10_000)
  );
  const [npsSelfManInput, setNpsSelfManInput] = useState<number>(
    Math.round((inputs.pension.expectedMonthlyPensionSelf ?? 0) / 10_000)
  );
  const [npsSpouseManInput, setNpsSpouseManInput] = useState<number>(
    Math.round((inputs.pension.expectedMonthlyPensionSpouse ?? 0) / 10_000)
  );

  const abortRef = useRef<AbortController | null>(null);
  const ocrAbortRef = useRef<AbortController | null>(null);
  const status = useMemo(() => getInterviewStatus(interviewState), [interviewState]);
  const byokReady = isByokConfigured(byokConfig);
  const proxyAvailable = isProxyProviderAvailable(proxyHealth);
  const onboardingExhausted =
    !byokReady && proxyTurnInfo !== null && proxyTurnInfo.remainingTurns <= 0;
  const chatEnabled = byokReady || (proxyAvailable && !onboardingExhausted);
  const ocrCanRun = Boolean(
    (byokReady && proxyHealth?.status === 'ok') || (proToken && proxyHealth?.ocrAvailable)
  );
  const deferredPlan = useDeferredValue(plan);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      ocrAbortRef.current?.abort();
    };
  }, []);

  const turnstileSiteKey = proxyHealth?.turnstileSiteKey?.trim() || '';
  const shouldRenderTurnstileWidget = Boolean(
    proxyHealth?.turnstileRequired && !proxySessionToken && !byokReady && turnstileSiteKey
  );

  useEffect(() => {
    if (!shouldRenderTurnstileWidget) return;
    const win = window as unknown as {
      turnstile?: {
        render: (
          el: HTMLElement,
          opts: {
            sitekey: string;
            callback: (token: string) => void;
            'expired-callback'?: () => void;
            'error-callback'?: () => void;
          }
        ) => string;
        remove?: (widgetId: string) => void;
      };
    };
    let cancelled = false;
    let widgetId: string | null = null;

    const mountWidget = () => {
      if (cancelled || !turnstileContainerRef.current || !win.turnstile?.render) return;
      turnstileContainerRef.current.innerHTML = '';
      widgetId = win.turnstile.render(turnstileContainerRef.current, {
        sitekey: turnstileSiteKey,
        callback: (token) => {
          if (!cancelled) setTurnstileTokenInput(token);
        },
        'expired-callback': () => {
          if (!cancelled) setTurnstileTokenInput('');
        },
        'error-callback': () => {
          if (!cancelled) setTurnstileTokenInput('');
        },
      });
    };

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[data-nestway-turnstile="true"]'
    );
    if (win.turnstile?.render) {
      mountWidget();
    } else if (existingScript) {
      existingScript.addEventListener('load', mountWidget);
    } else {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.setAttribute('data-nestway-turnstile', 'true');
      script.addEventListener('load', mountWidget);
      document.head.appendChild(script);
    }

    return () => {
      cancelled = true;
      existingScript?.removeEventListener('load', mountWidget);
      if (widgetId && win.turnstile?.remove) {
        try {
          win.turnstile.remove(widgetId);
        } catch {
          // ignore teardown errors
        }
      }
    };
  }, [shouldRenderTurnstileWidget, turnstileSiteKey]);

  useEffect(() => {
    setHasSpouseInput(inputs.pension.hasSpouse ?? true);
    setAgeSelfInput(inputs.pension.currentAgeSelf);
    setAgeSpouseInput(inputs.pension.currentAgeSpouse);
    setRetireAgeInput(inputs.transition.targetRetirementAgeSelf);
    setLivingManInput(Math.round(inputs.cashflow.targetNetMonthlyLivingExpense / 10_000));
    setGeneralAssetEokInput(Number((inputs.asset.totalInvestment / 100_000_000).toFixed(2)));
    setSelfIsaManInput(Math.round((inputs.accounts.selfIsaBalance ?? 0) / 10_000));
    setSelfPensionManInput(Math.round((inputs.accounts.selfPersonalPensionBalance ?? 0) / 10_000));
    setSelfIrpManInput(Math.round((inputs.accounts.selfRetirementPensionBalance ?? 0) / 10_000));
    setSeveranceManInput(Math.round((inputs.transition.expectedSeverancePay ?? 0) / 10_000));
    setMonthlySaveManInput(Math.round((inputs.transition.preRetirementMonthlySavings ?? 0) / 10_000));
    setHousingTypeInput(inputs.realEstate.housingType === 'rent' ? 'rent' : 'own');
    setHouseValueEokInput(Number(((inputs.realEstate.officiallyAssessedValue ?? 0) / 100_000_000).toFixed(2)));
    setLeaseDepositEokInput(Number(((inputs.realEstate.leaseDeposit ?? 0) / 100_000_000).toFixed(2)));
    setMonthlyRentManInput(Math.round((inputs.realEstate.monthlyRent ?? 0) / 10_000));
    setNpsSelfManInput(Math.round((inputs.pension.expectedMonthlyPensionSelf ?? 0) / 10_000));
    setNpsSpouseManInput(Math.round((inputs.pension.expectedMonthlyPensionSpouse ?? 0) / 10_000));
  }, [inputs]);

  // Derive diagnosis summary card live from deferredPlan so it never goes stale vs WizardLiveChip.
  const latestDiagnosis = useMemo<DiagnosisSnapshot | null>(() => {
    if (!hasDiagnosis) return null;
    const activeCard = pickActiveCard(deferredPlan);
    const band = evaluateSensitivityBand(deferredPlan.inputs, deferredPlan.activeLedger.personalRatio);
    const verdict = classifyPlanVerdict({
      allocationStatus: deferredPlan.allocationStatus,
      depletionAgeSelf: activeCard.depletionAgeSelf,
      totalUnmetSpendingNeed: deferredPlan.activeLedger.totalUnmetSpendingNeed,
      survivalProbabilityPercent: band.survivalProbabilityPercent,
      monthlyBuffer: activeCard.monthlyBuffer,
    });
    const triggeredBranches = detectTier2Branches(
      deferredPlan.inputs,
      deferredPlan,
      verdict,
      band.survivalProbabilityPercent
    );
    return {
      verdictBadge: verdict.badge,
      verdictSummary: verdict.headline,
      survivalProbabilityPercent: band.survivalProbabilityPercent,
      winnerTitle: deferredPlan.winnerTitle,
      finalNetFormatted: formatKRW(activeCard.finalDisposableNetWorth),
      sustainableMonthlyFormatted: formatKRW(activeCard.sustainableMonthlyLivingExpense),
      triggeredBranches,
      maxResidual: deferredPlan.activeLedger.maxAccountingResidualAbs,
    };
  }, [hasDiagnosis, deferredPlan]);

  const advanceMultiple = (base: InterviewState, events: InterviewEvent[]): InterviewState => {
    let cur = base;
    for (const ev of events) {
      cur = advanceInterviewState(cur, ev);
    }
    return cur;
  };

  const runDiagnosisAndRecord = (targetInputs: SimulationInputs, baseState: InterviewState, label?: string) => {
    const diag = runDeterministicQuickAction('diagnosis', targetInputs);
    if (diag.result.ok) {
      const snap = extractDiagnosisSnapshot(diag.result.data);
      if (snap) {
        setHasDiagnosis(true);
        const nextState = advanceInterviewState(baseState, {
          type: 'complete_diagnosis',
          triggeredBranches: snap.triggeredBranches,
        });
        onUpdateInterviewState(nextState);
      } else {
        onUpdateInterviewState(baseState);
      }
    } else {
      onUpdateInterviewState(baseState);
    }
    onAppendMessage({
      id: makeMsgId(),
      role: 'assistant',
      content: label ? `[${label}]\n${diag.summary}` : diag.summary,
      toolNames: ['run_retirement_diagnosis'],
      requiredDisclaimer: LEGAL_DISCLAIMER_KR,
      isDeterministic: true,
      quickActionId: 'diagnosis',
      toolPayload: diag.result.ok ? diag.result.data : undefined,
      createdAt: Date.now(),
    });
  };

  const handleApplyPreset = (presetId: string, label: string) => {
    if (isSending) return;
    setErrorMsg('');
    const patched = executeTool('patch_profile', {
      currentInputs: inputs,
      presetId,
    });
    if (!patched.ok) {
      setErrorMsg(patched.error.message);
      return;
    }
    const nextInputs = (patched.data as { inputs: SimulationInputs }).inputs;
    onApplyExternalInputs(nextInputs, `✓ ${label} 프리셋 적용`);
    onAppendMessage({
      id: makeMsgId(),
      role: 'user',
      content: `프리셋 적용: ${label}`,
      createdAt: Date.now(),
    });
    const nextState = advanceInterviewState(interviewState, { type: 'apply_preset', presetId });
    runDiagnosisAndRecord(nextInputs, nextState, `${label} 1차 진단`);
  };

  const handleSubmitGuidedSlot = (slot: Tier1Slot) => {
    if (isSending) return;
    setErrorMsg('');
    let patch: Record<string, unknown> = {};
    let label = '';
    if (slot === 'household_age_retirement') {
      patch = {
        pension: {
          hasSpouse: hasSpouseInput,
          currentAgeSelf: Math.round(ageSelfInput),
          currentAgeSpouse: Math.round(ageSpouseInput),
        },
        transition: {
          targetRetirementAgeSelf: Math.round(retireAgeInput),
        },
      };
      label = `${hasSpouseInput ? '부부' : '1인'} · 본인 ${Math.round(ageSelfInput)}세 · 은퇴 ${Math.round(retireAgeInput)}세`;
    } else if (slot === 'monthly_living_expense') {
      patch = {
        cashflow: {
          targetNetMonthlyLivingExpense: Math.max(0, Math.round(livingManInput * 10_000)),
        },
      };
      label = `은퇴 후 순수 월 생활비 ${Math.round(livingManInput).toLocaleString('ko-KR')}만 원`;
    } else if (slot === 'general_financial_assets') {
      patch = {
        asset: {
          totalInvestment: Math.max(0, Math.round(generalAssetEokInput * 100_000_000)),
        },
      };
      label = `일반 금융자산 ${generalAssetEokInput}억 원`;
    } else if (slot === 'sheltered_and_severance') {
      patch = {
        accounts: {
          selfIsaBalance: Math.max(0, Math.round(selfIsaManInput * 10_000)),
          selfPersonalPensionBalance: Math.max(0, Math.round(selfPensionManInput * 10_000)),
          selfRetirementPensionBalance: Math.max(0, Math.round(selfIrpManInput * 10_000)),
        },
        transition: {
          expectedSeverancePay: Math.max(0, Math.round(severanceManInput * 10_000)),
        },
      };
      label = `절세계좌(ISA ${selfIsaManInput}만 · 연금 ${selfPensionManInput}만 · IRP ${selfIrpManInput}만) · 예상 퇴직금 ${severanceManInput}만 원`;
    } else if (slot === 'pre_retirement_savings') {
      patch = {
        transition: {
          preRetirementMonthlySavings: Math.max(0, Math.round(monthlySaveManInput * 10_000)),
        },
      };
      label = `은퇴 전 월 저축 ${Math.round(monthlySaveManInput).toLocaleString('ko-KR')}만 원`;
    } else if (slot === 'housing_profile') {
      patch = {
        realEstate: {
          housingType: housingTypeInput,
          officiallyAssessedValue:
            housingTypeInput === 'own' ? Math.max(0, Math.round(houseValueEokInput * 100_000_000)) : 0,
          leaseDeposit:
            housingTypeInput === 'rent' ? Math.max(0, Math.round(leaseDepositEokInput * 100_000_000)) : 0,
          monthlyRent:
            housingTypeInput === 'rent' ? Math.max(0, Math.round(monthlyRentManInput * 10_000)) : 0,
        },
      };
      label =
        housingTypeInput === 'own'
          ? `자가 · 공시가격 ${houseValueEokInput}억 원`
          : `전월세 · 보증금 ${leaseDepositEokInput}억 / 월세 ${monthlyRentManInput}만 원`;
    } else if (slot === 'public_pension') {
      patch = {
        pension: {
          expectedMonthlyPensionSelf: Math.max(0, Math.round(npsSelfManInput * 10_000)),
          expectedMonthlyPensionSpouse: Math.max(0, Math.round(npsSpouseManInput * 10_000)),
        },
      };
      label = `국민연금 예상 월 본인 ${npsSelfManInput}만 원 / 배우자 ${npsSpouseManInput}만 원`;
    }

    const patched = executeTool('patch_profile', { currentInputs: inputs, patch });
    if (!patched.ok) {
      setErrorMsg(patched.error.message);
      return;
    }
    const nextInputs = (patched.data as { inputs: SimulationInputs }).inputs;
    onApplyExternalInputs(nextInputs, '✓ 입력값 반영됨');
    onAppendMessage({
      id: makeMsgId(),
      role: 'user',
      content: label,
      createdAt: Date.now(),
    });

    const events: InterviewEvent[] = [];
    if (interviewState.stage === 'welcome') {
      events.push({ type: 'start_tier1' });
    }
    events.push({ type: 'answer_slots', slots: [slot] });
    const nextState = advanceMultiple(interviewState, events);
    const nextStatus = getInterviewStatus(nextState);

    if (nextStatus.tier1Complete) {
      runDiagnosisAndRecord(nextInputs, nextState, '필수 7문항 완료 · 1차 진단');
    } else {
      onUpdateInterviewState(nextState);
      const q = nextStatus.nextQuestion;
      onAppendMessage({
        id: makeMsgId(),
        role: 'assistant',
        content: q
          ? `반영되었습니다. 다음 질문 (${q.step}/7): ${q.prompt}${q.caution ? `\n※ ${q.caution}` : ''}`
          : '반영되었습니다. 이제 "핵심 은퇴 진단"을 실행할 수 있습니다.',
        toolNames: ['patch_profile'],
        isDeterministic: true,
        createdAt: Date.now(),
      });
    }
  };

  const handleRunBranchAction = (branch: Tier2Branch) => {
    if (isSending) return;
    setErrorMsg('');
    const actionId = BRANCH_TO_ACTION[branch];
    const entered = advanceInterviewState(interviewState, { type: 'enter_branch', branch });
    if (!actionId) {
      const done = advanceInterviewState(entered, { type: 'complete_branch', branch });
      onUpdateInterviewState(done);
      if (branch === 'portfolio_stress') {
        onSwitchToManual(4);
      } else if (branch === 'estate') {
        onSwitchToBriefing();
      }
      return;
    }
    const res = runDeterministicQuickAction(actionId, inputs);
    const done = advanceInterviewState(entered, { type: 'complete_branch', branch });
    onUpdateInterviewState(done);
    onAppendMessage({
      id: makeMsgId(),
      role: 'assistant',
      content: `[${TIER2_BRANCH_LABELS[branch]}]\n${res.summary}`,
      toolNames: [res.toolName],
      requiredDisclaimer: LEGAL_DISCLAIMER_KR,
      isDeterministic: true,
      quickActionId: actionId,
      toolPayload: res.result.ok ? res.result.data : undefined,
      createdAt: Date.now(),
    });
  };

  const handleExportScenarioJson = () => {
    setErrorMsg('');
    const res = executeTool('export_scenario_json', { inputs });
    if (!res.ok) {
      setErrorMsg(res.error.message);
      return;
    }
    const d = res.data as { filename: string; byteLength: number; json: string; roundTripVerified: boolean };
    const blob = new Blob([d.json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = d.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    let nextState = interviewState;
    if (status.tier1Complete || interviewState.presetAppliedId) {
      nextState = advanceInterviewState(nextState, { type: 'mark_exported' });
    }
    onUpdateInterviewState(nextState);
    onAppendMessage({
      id: makeMsgId(),
      role: 'assistant',
      content: `시나리오 JSON 검증 및 다운로드 완료: ${d.filename} (${d.byteLength} bytes, 왕복 오차 0원).`,
      toolNames: ['export_scenario_json'],
      isDeterministic: true,
      quickActionId: 'export_json',
      createdAt: Date.now(),
    });
  };

  const readNestedValue = (obj: unknown, dotPath: string): unknown => {
    let cur: unknown = obj;
    for (const part of dotPath.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
  };

  const formatPreviewVal = (val: unknown): string => {
    if (val === undefined || val === null) return '-';
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) return '-';
      if (Math.abs(val) >= 10_000) return formatKRW(val);
      return val.toLocaleString('ko-KR');
    }
    if (typeof val === 'boolean') return val ? '예' : '아니오';
    if (Array.isArray(val)) return `${val.length}건`;
    return String(val);
  };

  const handleOcrFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    ocrAbortRef.current?.abort();
    const controller = new AbortController();
    ocrAbortRef.current = controller;
    setErrorMsg('');
    setOcrPreview(null);
    setIsOcrLoading(true);
    try {
      const result = await extractOcrCandidatePatch({
        file,
        currentInputs: inputs,
        sessionToken: proxySessionToken,
        proToken,
        byokPassThrough: byokReady && byokConfig ? byokConfig : null,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setOcrPreview(result);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setErrorMsg(err instanceof Error ? err.message : '이미지 OCR 추출에 실패했습니다.');
      }
    } finally {
      if (ocrAbortRef.current === controller) {
        ocrAbortRef.current = null;
        setIsOcrLoading(false);
      }
    }
  };

  const handleConfirmOcrApply = () => {
    if (!ocrPreview) return;
    onApplyExternalInputs(
      ocrPreview.previewInputs,
      `✓ OCR 후보값 ${ocrPreview.changedFields.length}개 항목 반영됨`
    );
    onAppendMessage({
      id: makeMsgId(),
      role: 'assistant',
      content: `이미지 캡처에서 확인한 ${ocrPreview.changedFields.length}개 항목을 사용자 확인 후 반영했습니다. (원본 이미지는 메모리에서 즉시 폐기됨)`,
      isDeterministic: true,
      createdAt: Date.now(),
    });
    setOcrPreview(null);
  };

  const sendChatMessage = async (text: string) => {
    if (isSending) return;
    if (!byokReady && (!proxyAvailable || onboardingExhausted)) {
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
      .slice(-12)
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
            onApplyExternalInputs(nextInputs, '✓ AI 대화로 입력 반영됨');
          },
          onToolExecuted: (toolName, result, toolArgs) => {
            const updated = advanceInterviewFromToolCall(runningState, toolName, result, toolArgs);
            if (updated !== runningState) {
              runningState = updated;
              onUpdateInterviewState(runningState);
            }
            if (toolName === 'run_retirement_diagnosis' && result.ok && extractDiagnosisSnapshot(result.data)) {
              setHasDiagnosis(true);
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
          endpoint: 'onboarding',
          history,
          userMessage: text,
          currentInputs: inputs,
          interviewStatus: getInterviewStatus(runningState),
          sessionToken: proxySessionToken,
          turnstileToken: turnstileTokenInput.trim() || null,
          signal: controller.signal,
          onSession: (info) => {
            setTurnstileTokenInput('');
            onUpdateProxySession?.(info);
          },
          onPatchApplied: (nextInputs) => {
            onApplyExternalInputs(nextInputs, '✓ AI 온보딩 대화로 입력 반영됨');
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
              onUpdateInterviewState(runningState);
            }
            if (toolName === 'run_retirement_diagnosis') {
              setHasDiagnosis(true);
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
      const msg = err instanceof Error ? err.message : '대화 요청에 실패했습니다.';
      const errCode = (err as { code?: unknown } | null)?.code;
      if (errCode === 'INVALID_SESSION') {
        setTurnstileTokenInput('');
        onClearProxySession?.();
      }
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

  const handleChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || isSending) return;
    if (!chatEnabled) {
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

  const activeQuestion = status.nextQuestion ?? TIER1_QUESTIONS[TIER1_QUESTIONS.length - 1];
  const proxyBadgeText = byokReady
    ? 'BYOK 직접'
    : onboardingExhausted
      ? '무료 온보딩 종료(슬라이더·BYOK 무료)'
      : proxyAvailable
        ? `무료 온보딩 ${proxyTurnInfo ? proxyTurnInfo.remainingTurns : (proxyHealth?.onboardingMaxTurns ?? 15)}/${proxyTurnInfo?.maxTurns ?? proxyHealth?.onboardingMaxTurns ?? 15}턴`
        : '오프라인(직접 입력 가능)';

  return (
    <section className="ai-chat-panel" aria-label="AI 대화형 설계 온보딩">
      <header className="ai-chat-header">
        <div className="ai-chat-title-group">
          <div className="ai-chat-heading-row">
            <h2>AI 대화로 은퇴 설계하기</h2>
            <span className="ai-progress-pill" aria-live="polite">
              진행률 {status.progressPercent}%
            </span>
            <span
              className={`proxy-status-pill ${byokReady || (proxyAvailable && !onboardingExhausted) ? 'is-online' : ''} ${onboardingExhausted ? 'is-exhausted' : ''}`}
              aria-live="polite"
            >
              {proxyBadgeText}
            </span>
          </div>
          <p className="ai-chat-subtitle">
            모든 수치 계산은 결정론적 1-Won 엔진 도구로 실행됩니다. API 키 없이도 아래 프리셋과 7문항 빠른 입력이 0원으로 동작합니다.
          </p>
        </div>

        <div className="ai-chat-header-controls">
          <WizardLiveChip plan={plan} />
          <button
            type="button"
            className={`btn ai-byok-pill ${byokReady ? 'is-connected' : ''}`}
            onClick={onOpenByokSettings}
          >
            {byokReady
              ? `🔑 ${BYOK_PROVIDER_LABELS[byokConfig!.provider]} 연결됨`
              : '🔑 BYOK 키 설정'}
          </button>
        </div>
      </header>

      <div className="ai-progress-track" aria-hidden="true">
        <div
          className="ai-progress-fill"
          style={{ width: `${Math.max(4, Math.min(100, status.progressPercent))}%` }}
        />
      </div>

      <div className="ai-pii-banner" role="note">
        <strong>개인정보 최소화 안내:</strong> {PII_MINIMIZATION_WARNING_KR}
      </div>

      {proxyHealth?.turnstileRequired && !proxySessionToken && !byokReady && (
        <div className="turnstile-slot" role="region" aria-label="Turnstile 봇 방지 인증">
          {shouldRenderTurnstileWidget ? (
            <>
              <span>
                <strong>봇 방지 인증(Turnstile):</strong> 아래 체크를 완료하면 무료 온보딩이 시작됩니다.
              </span>
              <div ref={turnstileContainerRef} className="turnstile-widget-box" />
            </>
          ) : (
            <>
              <label htmlFor="nestway-turnstile-input">
                <strong>봇 방지 인증(Turnstile) 토큰:</strong>
              </label>
              <input
                id="nestway-turnstile-input"
                type="text"
                value={turnstileTokenInput}
                onChange={(e) => setTurnstileTokenInput(e.target.value)}
                placeholder="Turnstile 위젯 발급 토큰 입력 (첫 세션 생성 시 1회)"
                autoComplete="off"
              />
            </>
          )}
        </div>
      )}

      <div className="ocr-toolbar-row">
        <span>
          국민연금·증권사 캡처 이미지 자동입력 (Pro/BYOK 전용 · PNG/JPEG/WebP, 최대 5MB · 서버 메모리 추출 후 즉시 폐기)
        </span>
        <input
          ref={ocrFileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          style={{ display: 'none' }}
          onChange={handleOcrFileChange}
        />
        <button
          type="button"
          className="btn ocr-upload-btn"
          disabled={!ocrCanRun || isOcrLoading || isSending}
          onClick={() => ocrFileInputRef.current?.click()}
          title={
            ocrCanRun
              ? '캡처 이미지를 업로드해 후보 수치를 미리 확인합니다'
              : 'Pro 토큰 또는 BYOK API 키 연결 시 OCR 자동입력을 사용할 수 있습니다 (프록시 연결 필요)'
          }
        >
          {isOcrLoading ? '이미지 분석 중...' : '📷 캡처 이미지 OCR'}
        </button>
      </div>

      {ocrPreview && (
        <div className="ocr-preview-card" role="region" aria-label="OCR 추출 결과 확인">
          <div className="ocr-preview-head">
            <h3>OCR 추출 후보값 확인 (자동 반영 전 검토)</h3>
            <span className="ocr-discard-badge">
              {ocrPreview.discardedFromMemory ? '메모리에서 원본 즉시 폐기됨' : '확인 필요'}
            </span>
          </div>
          {ocrPreview.changedFields.length === 0 ? (
            <p>변경되는 허용 항목이 감지되지 않았습니다. 직접 입력하거나 다른 캡처 이미지를 시도해 주세요.</p>
          ) : (
            <ul className="ocr-diff-list">
              {ocrPreview.changedFields.map((field) => (
                <li key={field} className="ocr-diff-item">
                  <span>{field}</span>
                  <span className="ocr-diff-values">
                    {formatPreviewVal(readNestedValue(inputs, field))} →{' '}
                    {formatPreviewVal(readNestedValue(ocrPreview.previewInputs, field))}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {ocrPreview.warnings.length > 0 && (
            <div className="ocr-warnings" role="note">
              <ul>
                {ocrPreview.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="ocr-preview-actions">
            <button type="button" className="btn" onClick={() => setOcrPreview(null)}>
              취소
            </button>
            <button
              type="button"
              className="btn ai-primary-btn"
              disabled={ocrPreview.changedFields.length === 0}
              onClick={handleConfirmOcrApply}
            >
              적용하기
            </button>
          </div>
        </div>
      )}

      <div className="ai-preset-strip">
        <span className="ai-strip-label">빠른 시작 프리셋 (0원 · 즉시 진단)</span>
        <div className="ai-preset-buttons">
          {PRESET_SCENARIOS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="btn ai-preset-btn"
              disabled={isSending}
              onClick={() => handleApplyPreset(preset.id, preset.label)}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {!status.tier1Complete && activeQuestion && (
        <div className="ai-guided-card">
          <div className="ai-guided-head">
            <span className="ai-guided-step">필수 질문 {activeQuestion.step} / 7</span>
            <p className="ai-guided-prompt">{activeQuestion.prompt}</p>
            {activeQuestion.caution && (
              <p className="ai-guided-caution">※ {activeQuestion.caution}</p>
            )}
          </div>

          <div className="ai-guided-inputs">
            {activeQuestion.slot === 'household_age_retirement' && (
              <>
                <label className="ai-inline-field">
                  <span>가구 유형</span>
                  <select
                    value={hasSpouseInput ? 'couple' : 'single'}
                    onChange={(e) => setHasSpouseInput(e.target.value === 'couple')}
                  >
                    <option value="couple">부부</option>
                    <option value="single">1인 가구</option>
                  </select>
                </label>
                <label className="ai-inline-field">
                  <span>본인 나이</span>
                  <input
                    type="number"
                    min={20}
                    max={90}
                    value={ageSelfInput}
                    onChange={(e) => setAgeSelfInput(Number(e.target.value))}
                  />
                </label>
                {hasSpouseInput && (
                  <label className="ai-inline-field">
                    <span>배우자 나이</span>
                    <input
                      type="number"
                      min={20}
                      max={90}
                      value={ageSpouseInput}
                      onChange={(e) => setAgeSpouseInput(Number(e.target.value))}
                    />
                  </label>
                )}
                <label className="ai-inline-field">
                  <span>희망 은퇴 나이</span>
                  <input
                    type="number"
                    min={30}
                    max={80}
                    value={retireAgeInput}
                    onChange={(e) => setRetireAgeInput(Number(e.target.value))}
                  />
                </label>
              </>
            )}

            {activeQuestion.slot === 'monthly_living_expense' && (
              <label className="ai-inline-field">
                <span>순수 월 생활비 (만 원)</span>
                <input
                  type="number"
                  min={0}
                  step={10}
                  value={livingManInput}
                  onChange={(e) => setLivingManInput(Number(e.target.value))}
                />
              </label>
            )}

            {activeQuestion.slot === 'general_financial_assets' && (
              <label className="ai-inline-field">
                <span>일반 금융자산 총액 (억 원)</span>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={generalAssetEokInput}
                  onChange={(e) => setGeneralAssetEokInput(Number(e.target.value))}
                />
              </label>
            )}

            {activeQuestion.slot === 'sheltered_and_severance' && (
              <>
                <label className="ai-inline-field">
                  <span>ISA 잔액 (만 원)</span>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={selfIsaManInput}
                    onChange={(e) => setSelfIsaManInput(Number(e.target.value))}
                  />
                </label>
                <label className="ai-inline-field">
                  <span>연금저축 잔액 (만 원)</span>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={selfPensionManInput}
                    onChange={(e) => setSelfPensionManInput(Number(e.target.value))}
                  />
                </label>
                <label className="ai-inline-field">
                  <span>IRP 잔액 (만 원)</span>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={selfIrpManInput}
                    onChange={(e) => setSelfIrpManInput(Number(e.target.value))}
                  />
                </label>
                <label className="ai-inline-field">
                  <span>예상 퇴직금 (만 원)</span>
                  <input
                    type="number"
                    min={0}
                    step={500}
                    value={severanceManInput}
                    onChange={(e) => setSeveranceManInput(Number(e.target.value))}
                  />
                </label>
              </>
            )}

            {activeQuestion.slot === 'pre_retirement_savings' && (
              <label className="ai-inline-field">
                <span>은퇴 전 월 저축액 (만 원)</span>
                <input
                  type="number"
                  min={0}
                  step={10}
                  value={monthlySaveManInput}
                  onChange={(e) => setMonthlySaveManInput(Number(e.target.value))}
                />
              </label>
            )}

            {activeQuestion.slot === 'housing_profile' && (
              <>
                <label className="ai-inline-field">
                  <span>거주 형태</span>
                  <select
                    value={housingTypeInput}
                    onChange={(e) => setHousingTypeInput(e.target.value as 'own' | 'rent')}
                  >
                    <option value="own">자가</option>
                    <option value="rent">전월세</option>
                  </select>
                </label>
                {housingTypeInput === 'own' ? (
                  <label className="ai-inline-field">
                    <span>주택 공시가격 (억 원)</span>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={houseValueEokInput}
                      onChange={(e) => setHouseValueEokInput(Number(e.target.value))}
                    />
                  </label>
                ) : (
                  <>
                    <label className="ai-inline-field">
                      <span>전월세 보증금 (억 원)</span>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={leaseDepositEokInput}
                        onChange={(e) => setLeaseDepositEokInput(Number(e.target.value))}
                      />
                    </label>
                    <label className="ai-inline-field">
                      <span>월세 (만 원)</span>
                      <input
                        type="number"
                        min={0}
                        step={10}
                        value={monthlyRentManInput}
                        onChange={(e) => setMonthlyRentManInput(Number(e.target.value))}
                      />
                    </label>
                  </>
                )}
              </>
            )}

            {activeQuestion.slot === 'public_pension' && (
              <>
                <label className="ai-inline-field">
                  <span>본인 국민연금 월 (만 원)</span>
                  <input
                    type="number"
                    min={0}
                    step={5}
                    value={npsSelfManInput}
                    onChange={(e) => setNpsSelfManInput(Number(e.target.value))}
                  />
                </label>
                {hasSpouseInput && (
                  <label className="ai-inline-field">
                    <span>배우자 국민연금 월 (만 원)</span>
                    <input
                      type="number"
                      min={0}
                      step={5}
                      value={npsSpouseManInput}
                      onChange={(e) => setNpsSpouseManInput(Number(e.target.value))}
                    />
                  </label>
                )}
              </>
            )}

            <button
              type="button"
              className="btn ai-primary-btn"
              disabled={isSending}
              onClick={() => handleSubmitGuidedSlot(activeQuestion.slot)}
            >
              반영하고 다음으로
            </button>
          </div>
        </div>
      )}

      {latestDiagnosis && (
        <div className="ai-diagnosis-card" role="region" aria-label="1차 진단 요약">
          <div className="ai-diagnosis-top">
            <span className="ai-diagnosis-badge">{latestDiagnosis.verdictBadge}</span>
            <span className="ai-diagnosis-meta tabular-nums">
              100세 생존확률 <strong>{latestDiagnosis.survivalProbabilityPercent}%</strong> · 잔차{' '}
              {latestDiagnosis.maxResidual}원
            </span>
          </div>
          <div className="ai-diagnosis-grid tabular-nums">
            <div>
              <span>추천 전략</span>
              <strong>{latestDiagnosis.winnerTitle}</strong>
            </div>
            <div>
              <span>100세 순자산</span>
              <strong>{latestDiagnosis.finalNetFormatted}</strong>
            </div>
            <div>
              <span>지속가능 월 생활비</span>
              <strong>{latestDiagnosis.sustainableMonthlyFormatted}</strong>
            </div>
          </div>
          {latestDiagnosis.triggeredBranches.length > 0 && (
            <div className="ai-branch-actions">
              <span className="ai-strip-label">추천 심화 점검 (Tier 2)</span>
              <div className="ai-preset-buttons">
                {latestDiagnosis.triggeredBranches.map((branch) => (
                  <button
                    key={branch}
                    type="button"
                    className="btn ai-branch-btn"
                    disabled={isSending}
                    onClick={() => handleRunBranchAction(branch)}
                  >
                    {TIER2_BRANCH_LABELS[branch]}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="ai-diagnosis-ctas">
            <button type="button" className="btn" onClick={handleExportScenarioJson}>
              JSON 검증·다운로드
            </button>
            <button type="button" className="btn" onClick={() => onSwitchToManual(1)}>
              📝 직접 입력으로 수정
            </button>
            <button type="button" className="btn ai-primary-btn" onClick={onSwitchToBriefing}>
              📊 결과 브리핑 보기 →
            </button>
          </div>
        </div>
      )}

      <div className="ai-message-list" role="log" aria-live="polite" aria-label="대화 내역">
        {messages.length === 0 ? (
          <div className="ai-empty-state">
            <p>
              위 프리셋을 클릭하거나 필수 7문항 빠른 입력을 완료하면 1-Won 정합성 엔진으로 즉시 1차 진단이 생성됩니다.
            </p>
            <p className="ai-empty-sub">
              BYOK API 키를 연결하면 자연어 문장으로 조건 수정·시나리오 비교·세무 절벽 질문을 자유롭게 할 수 있습니다.
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <article
              key={msg.id}
              className={`ai-message ai-message--${msg.role} ${msg.error ? 'is-error' : ''}`}
            >
              <div className="ai-message-meta">
                <span>{msg.role === 'user' ? '나' : msg.isDeterministic ? '엔진 진단' : 'AI 코파일럿'}</span>
                {msg.toolNames && msg.toolNames.length > 0 && (
                  <span className="ai-tool-tag">{msg.toolNames.join(', ')}</span>
                )}
              </div>
              <p className="ai-message-body">{msg.content}</p>
              {msg.guardrailWarnings && msg.guardrailWarnings.length > 0 && (
                <div className="ai-guardrail-warning" role="alert">
                  <strong>안전 점검 안내:</strong>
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
      </div>

      {pendingPiiTypes && (
        <div className="ai-pii-confirm" role="alertdialog" aria-label="민감정보 감지 경고">
          <p>
            입력문에서 민감 개인정보 패턴(<strong>{pendingPiiTypes.join(', ')}</strong>)이 감지되었습니다. 원문은 화면에 표시하지 않습니다. 정말 전송할까요?
          </p>
          <div className="ai-pii-confirm-actions">
            <button type="button" className="btn" onClick={() => setPendingPiiTypes(null)}>
              취소하고 수정
            </button>
            <button
              type="button"
              className="btn ai-danger-btn"
              onClick={() => void sendChatMessage(draft.trim())}
            >
              위험 이해 후 전송
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <p className="ai-error-banner" role="alert">
          {errorMsg}
        </p>
      )}

      <form onSubmit={handleChatSubmit} className="ai-composer">
        <textarea
          rows={2}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (pendingPiiTypes) setPendingPiiTypes(null);
          }}
          placeholder={
            chatEnabled
              ? '예: "은퇴 시점을 62세로 늦추고 월 생활비 400만 원으로 비교해 줘"'
              : onboardingExhausted
                ? '무료 온보딩 턴이 종료되었습니다. 슬라이더·차트(0원) 또는 BYOK 키 연결을 이용해 주세요'
                : '자유 대화는 프록시 연결 또는 BYOK 키 설정 후 사용 가능합니다 (위 프리셋·7문항 입력은 0원 동작)'
          }
          disabled={!chatEnabled || isSending}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleChatSubmit(e);
            }
          }}
        />
        <div className="ai-composer-actions">
          {!chatEnabled ? (
            <button type="button" className="btn ai-primary-btn" onClick={onOpenByokSettings}>
              BYOK 키 연결
            </button>
          ) : isSending ? (
            <button
              type="button"
              className="btn ai-danger-btn"
              onClick={() => abortRef.current?.abort()}
            >
              응답 중단
            </button>
          ) : (
            <button type="submit" className="btn ai-primary-btn" disabled={!draft.trim()}>
              전송
            </button>
          )}
        </div>
      </form>

      <footer className="ai-disclaimer-footer">
        <p>{LEGAL_DISCLAIMER_KR}</p>
      </footer>
    </section>
  );
};
