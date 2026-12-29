import {
  DEPENDENT_PROPERTY_TAX_BASE_CAP,
  type OptimizationMasterPlan,
  type PlanVerdict,
  type SimulationInputs,
  shouldShowPlanB,
} from '@nestway/engine';
import type {
  DeepPartial,
  InterviewEvent,
  InterviewState,
  InterviewStatus,
  Tier1Question,
  Tier1Slot,
  Tier2Branch,
} from './types';

export const TIER1_QUESTIONS: readonly Tier1Question[] = [
  {
    slot: 'household_age_retirement',
    step: 1,
    prompt: '본인(및 배우자 유무·나이)의 현재 나이와 몇 세에 은퇴하실 계획인가요?',
    fields: [
      'pension.hasSpouse',
      'pension.currentAgeSelf',
      'pension.currentAgeSpouse',
      'transition.targetRetirementAgeSelf',
    ],
    caution: '55세 이전 은퇴 시 사적연금 중도인출 16.5% 페널티를 피하기 위한 가교(Bridge) 자산 설계가 필요합니다.',
  },
  {
    slot: 'monthly_living_expense',
    step: 2,
    prompt: '은퇴 후 세금·건보료를 제외한 순수 월 생활비(현재 물가 기준)로 얼마를 계획하시나요?',
    fields: ['cashflow.targetNetMonthlyLivingExpense', 'cashflow.monthlyFixedExpense'],
  },
  {
    slot: 'general_financial_assets',
    step: 3,
    prompt: '연금·절세계좌 외에 현재 보유 중인 일반 금융자산(예금·주식·ETF) 총액은 얼마인가요?',
    fields: [
      'asset.totalInvestment',
      'asset.selfOwnershipPercent',
      'asset.initialUnrealizedGainPercent',
    ],
  },
  {
    slot: 'sheltered_and_severance',
    step: 4,
    prompt:
      '현재 보유 중인 ISA·연금저축·IRP 잔액과, 은퇴 시 추가로 받을 예상 퇴직금(본인/배우자)은 얼마인가요?',
    fields: [
      'accounts.selfIsaBalance',
      'accounts.spouseIsaBalance',
      'accounts.selfPersonalPensionBalance',
      'accounts.spousePersonalPensionBalance',
      'accounts.selfRetirementPensionBalance',
      'accounts.spouseRetirementPensionBalance',
      'transition.expectedSeverancePay',
      'transition.spouseExpectedSeverancePay',
    ],
    caution:
      '중복 복리 주의: 이미 계좌에 입금된 IRP/DC 잔액과 퇴사일 일시 수령 예상 퇴직금을 반드시 분리해 입력해 주세요.',
  },
  {
    slot: 'pre_retirement_savings',
    step: 5,
    prompt: '은퇴 전까지 매월 얼마를 더 저축할 수 있나요? (이미 은퇴 시점이면 0원)',
    fields: [
      'transition.preRetirementMonthlySavings',
      'accounts.selfIsaAnnualAddition',
      'accounts.spouseIsaAnnualAddition',
      'accounts.selfPersonalPensionAnnualAddition',
      'accounts.spousePersonalPensionAnnualAddition',
    ],
  },
  {
    slot: 'housing_profile',
    step: 6,
    prompt: '거주 형태(자가/전월세)와 주택 공시가격(또는 전세보증금·월세), 소유 명의(단독/공동)는 어떻게 되나요?',
    fields: [
      'realEstate.housingType',
      'realEstate.officiallyAssessedValue',
      'realEstate.leaseDeposit',
      'realEstate.monthlyRent',
      'realEstate.ownership',
    ],
  },
  {
    slot: 'public_pension',
    step: 7,
    prompt: '정상수령(출생연도별 법정 개시연령) 기준 본인·배우자 예상 국민연금 월 수령액은 얼마인가요?',
    fields: [
      'pension.expectedMonthlyPensionSelf',
      'pension.expectedMonthlyPensionSpouse',
    ],
  },
] as const;

export const TIER1_SLOTS: readonly Tier1Slot[] = TIER1_QUESTIONS.map((q) => q.slot);

export const TIER2_BRANCH_LABELS: Record<Tier2Branch, string> = {
  plan_b: 'Plan B (생활비 감액·은퇴 연기·추가 저축 레버)',
  corporate: '가족법인 손익분기 · 성실신고(22%) · 출구전략 · 임원보수',
  hi_dependent: '건강보험 피부양자 · 금융소득 1,000만/2,000만 절벽',
  portfolio_stress: '포트폴리오(ETF 상세 구성) · 시장 하락 스트레스 테스트',
  estate: '상속세 · 배우자 증여(§97의2) · 주주 가수금(§45의5)',
};

export function createInterviewState(): InterviewState {
  return {
    stage: 'welcome',
    answeredSlots: [],
    presetAppliedId: null,
    diagnosisCompleted: false,
    triggeredBranches: [],
    exploredBranches: [],
    activeBranch: null,
    exported: false,
    turnCount: 0,
  };
}

export function getInterviewStatus(state: InterviewState): InterviewStatus {
  const answeredSet = new Set(state.answeredSlots);
  const missingTier1Slots = state.presetAppliedId
    ? []
    : TIER1_SLOTS.filter((slot) => !answeredSet.has(slot));
  const tier1Complete = missingTier1Slots.length === 0;
  const nextQuestion =
    state.stage === 'welcome'
      ? TIER1_QUESTIONS[0]
      : missingTier1Slots.length > 0
        ? TIER1_QUESTIONS.find((q) => q.slot === missingTier1Slots[0]) ?? null
        : null;

  const answeredCanonicalCount = TIER1_SLOTS.filter((slot) => answeredSet.has(slot)).length;

  let progressPercent = 0;
  if (state.exported) {
    progressPercent = 100;
  } else if (state.stage === 'export') {
    progressPercent = 90;
  } else if (state.diagnosisCompleted) {
    progressPercent = 75 + Math.min(15, state.exploredBranches.length * 5);
  } else if (state.presetAppliedId) {
    progressPercent = 65;
  } else {
    progressPercent = Math.round((answeredCanonicalCount / TIER1_SLOTS.length) * 65);
  }

  return {
    stage: state.stage,
    answeredSlots: [...state.answeredSlots],
    missingTier1Slots,
    nextQuestion,
    tier1Complete,
    presetAppliedId: state.presetAppliedId,
    diagnosisCompleted: state.diagnosisCompleted,
    triggeredBranches: [...state.triggeredBranches],
    exploredBranches: [...state.exploredBranches],
    activeBranch: state.activeBranch,
    exported: state.exported,
    turnCount: state.turnCount,
    progressPercent,
  };
}

function hasAllTier1Slots(state: InterviewState): boolean {
  const answeredSet = new Set(state.answeredSlots);
  return TIER1_SLOTS.every((slot) => answeredSet.has(slot));
}

function addUnique<T>(list: readonly T[], items: readonly T[]): T[] {
  const seen = new Set(list);
  const out = [...list];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Infers which Tier 1 slots are touched by a partial SimulationInputs patch.
 */
export function extractAnsweredTier1Slots(patch: DeepPartial<SimulationInputs>): Tier1Slot[] {
  const slots: Tier1Slot[] = [];

  if (
    patch.pension &&
    (patch.pension.hasSpouse !== undefined ||
      patch.pension.currentAgeSelf !== undefined ||
      patch.pension.currentAgeSpouse !== undefined) &&
    patch.transition?.targetRetirementAgeSelf !== undefined
  ) {
    slots.push('household_age_retirement');
  } else if (
    patch.pension?.currentAgeSelf !== undefined ||
    patch.transition?.targetRetirementAgeSelf !== undefined
  ) {
    slots.push('household_age_retirement');
  }

  if (
    patch.cashflow?.targetNetMonthlyLivingExpense !== undefined ||
    patch.cashflow?.monthlyFixedExpense !== undefined
  ) {
    slots.push('monthly_living_expense');
  }

  if (patch.asset?.totalInvestment !== undefined) {
    slots.push('general_financial_assets');
  }

  if (
    patch.accounts &&
    (patch.accounts.selfIsaBalance !== undefined ||
      patch.accounts.spouseIsaBalance !== undefined ||
      patch.accounts.selfPersonalPensionBalance !== undefined ||
      patch.accounts.spousePersonalPensionBalance !== undefined ||
      patch.accounts.selfRetirementPensionBalance !== undefined ||
      patch.accounts.spouseRetirementPensionBalance !== undefined)
  ) {
    slots.push('sheltered_and_severance');
  } else if (
    patch.transition?.expectedSeverancePay !== undefined ||
    patch.transition?.spouseExpectedSeverancePay !== undefined
  ) {
    slots.push('sheltered_and_severance');
  }

  if (patch.transition?.preRetirementMonthlySavings !== undefined) {
    slots.push('pre_retirement_savings');
  }

  if (
    patch.realEstate &&
    (patch.realEstate.housingType !== undefined ||
      patch.realEstate.officiallyAssessedValue !== undefined ||
      patch.realEstate.leaseDeposit !== undefined ||
      patch.realEstate.monthlyRent !== undefined ||
      patch.realEstate.ownership !== undefined)
  ) {
    slots.push('housing_profile');
  }

  if (
    patch.pension &&
    (patch.pension.expectedMonthlyPensionSelf !== undefined ||
      patch.pension.expectedMonthlyPensionSpouse !== undefined)
  ) {
    slots.push('public_pension');
  }

  return slots;
}

/**
 * Determines which Tier 2 deep-dive branches are relevant after a diagnosis.
 */
export function detectTier2Branches(
  inputs: SimulationInputs,
  plan: OptimizationMasterPlan,
  verdict: PlanVerdict,
  survivalProbabilityPercent: number
): Tier2Branch[] {
  const branches: Tier2Branch[] = [];

  if (
    verdict.level !== 'safe' ||
    shouldShowPlanB(survivalProbabilityPercent, plan.activeCard.monthlyBuffer)
  ) {
    branches.push('plan_b');
  }

  if (
    plan.recommendation.corporateRatio > 0 ||
    plan.optimalHybrid.corporateRatio > 0 ||
    plan.breakEven.isAboveBreakEven ||
    plan.sincereFilingSummary.likelyYears > 0 ||
    (inputs.asset.totalInvestment || 0) >= 800_000_000
  ) {
    branches.push('corporate');
  }

  const fmv = (inputs.realEstate.fairMarketValueRatio || 60) / 100;
  const totalPropBase = (inputs.realEstate.officiallyAssessedValue || 0) * fmv;
  const annualDividendEstimate = Math.round(
    (inputs.asset.totalInvestment || 0) * (plan.portfolio.effectiveDividendYield / 100)
  );
  if (
    inputs.realEstate.hasDependentSponsor ||
    totalPropBase >= DEPENDENT_PROPERTY_TAX_BASE_CAP * 0.85 ||
    annualDividendEstimate >= 9_000_000
  ) {
    branches.push('hi_dependent');
  }

  if (
    inputs.asset.inputMode === 'detailed' ||
    inputs.accounts.shelteredInputMode === 'detailed' ||
    inputs.transition.marketStressScenario !== 'none' ||
    verdict.level !== 'safe'
  ) {
    branches.push('portfolio_stress');
  }

  const totalAssetsWithHouse =
    plan.activeCard.finalBookNetWorth + (inputs.realEstate.officiallyAssessedValue || 0);
  if (
    inputs.corporate.terminalValuationMode === 'inheritance' ||
    inputs.corporate.fundingStructure === 'shareholder_loan' ||
    totalAssetsWithHouse >= 2_500_000_000 ||
    (inputs.pension.hasSpouse &&
      inputs.asset.selfOwnershipPercent !== undefined &&
      (inputs.asset.selfOwnershipPercent >= 70 || inputs.asset.selfOwnershipPercent <= 30))
  ) {
    branches.push('estate');
  }

  return branches;
}

/**
 * Transitions the Progressive Disclosure interview state machine safely.
 */
export function advanceInterviewState(
  state: InterviewState,
  event: InterviewEvent
): InterviewState {
  const nextTurn = state.turnCount + 1;

  switch (event.type) {
    case 'start_tier1':
      return {
        ...state,
        stage: state.diagnosisCompleted ? state.stage : 'tier1',
        turnCount: nextTurn,
      };

    case 'apply_preset':
      return {
        ...state,
        stage: 'tier1',
        presetAppliedId: event.presetId,
        answeredSlots: [...TIER1_SLOTS],
        turnCount: nextTurn,
      };

    case 'answer_slots': {
      const allowedSet = new Set<string>(TIER1_SLOTS);
      const validSlots = event.slots.filter((s) => allowedSet.has(s));
      const answeredSlots = addUnique(state.answeredSlots, validSlots);
      const nextStage = state.stage === 'welcome' ? 'tier1' : state.stage;
      return {
        ...state,
        stage: nextStage,
        answeredSlots,
        turnCount: nextTurn,
      };
    }

    case 'complete_diagnosis': {
      const triggeredBranches = addUnique(state.triggeredBranches, event.triggeredBranches);
      return {
        ...state,
        stage: 'tier2',
        diagnosisCompleted: true,
        triggeredBranches,
        turnCount: nextTurn,
      };
    }

    case 'enter_branch': {
      const triggeredBranches = addUnique(state.triggeredBranches, [event.branch]);
      return {
        ...state,
        stage: 'tier2',
        triggeredBranches,
        activeBranch: event.branch,
        turnCount: nextTurn,
      };
    }

    case 'complete_branch': {
      const exploredBranches = addUnique(state.exploredBranches, [event.branch]);
      return {
        ...state,
        exploredBranches,
        activeBranch: state.activeBranch === event.branch ? null : state.activeBranch,
        turnCount: nextTurn,
      };
    }

    case 'request_export': {
      const canExport = state.presetAppliedId !== null || hasAllTier1Slots(state);
      if (!canExport) {
        return {
          ...state,
          stage: 'tier1',
          turnCount: nextTurn,
        };
      }
      return {
        ...state,
        stage: 'export',
        turnCount: nextTurn,
      };
    }

    case 'mark_exported': {
      const canExport = state.presetAppliedId !== null || hasAllTier1Slots(state);
      if (!canExport) {
        return {
          ...state,
          stage: 'tier1',
          turnCount: nextTurn,
        };
      }
      return {
        ...state,
        stage: 'export',
        exported: true,
        turnCount: nextTurn,
      };
    }
  }
}
