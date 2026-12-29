import {
  COMPREHENSIVE_FINANCIAL_INCOME_THRESHOLD,
  CORPORATE_DIVIDEND_GROSS_UP_RATE,
  CORPORATE_DIVIDEND_GROSS_UP_RATE_2027,
  HEALTH_INSURANCE_FINANCIAL_INCOME_CLIFF,
  PLAN_B_MAX_DELAY_YEARS,
  PLAN_B_MAX_EXTRA_SAVINGS,
  PRESET_SCENARIOS,
  SIMULATION_BASE_YEAR,
  type SimulationInputs,
  VERDICT_BUFFER_MIN_WON,
  assessSincereFiling,
  buildScenarioFilename,
  calculateAnnualPropertyHoldingTax,
  calculateCurrentLiquidAssets,
  calculateHouseholdCombinedTax,
  calculatePublicPensionWorkReduction,
  calculateRegionalHealthInsurance,
  claimStartAge,
  classifyPlanVerdict,
  computePlanBLevers,
  evaluateDependentEligibility,
  evaluateSensitivityBand,
  formatDdayAmount,
  formatKRW,
  householdHealthFinancialIncome,
  isBorderlineSurvival,
  optimalTradeoffNote,
  parseScenarioJson,
  pickActiveCard,
  resolveSponsoredRegionalHealthInsurance,
  serializeScenario,
  shouldShowPlanB,
  sincereFilingStatusLine,
  solveNestWaySlider,
  solveSustainableMonthlyLiving,
  strategyCardPills,
  survivalAssumptionText,
} from '@nestway/engine';
import {
  CORP_COMPLIANCE_NOTE_KR,
  DEFAULT_ASSUMPTIONS_SUMMARY,
  LEGAL_DISCLAIMER_KR,
  SINCERE_FILING_GUIDE_DATA,
} from './guardrails';
import {
  TIER1_SLOTS,
  TIER2_BRANCH_LABELS,
  advanceInterviewState,
  createInterviewState,
  detectTier2Branches,
  extractAnsweredTier1Slots,
  getInterviewStatus,
} from './interview';
import type {
  AgentToolName,
  DeepPartial,
  InterviewState,
  Tier1Slot,
  Tier2Branch,
  ToolDefinition,
  ToolResult,
} from './types';
import {
  ValidationError,
  findForbiddenKey,
  isPlainObject,
  toToolError,
  validateAndMergePatch,
  validateSimulationInputs,
} from './validation';

const MAX_SCENARIO_BYTES = 1_048_576;
const PRESET_IDS = PRESET_SCENARIOS.map((p) => p.id);

export const AGENT_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'patch_profile',
    description:
      'Merges and strictly validates partial SimulationInputs updates, or loads one of the 6 NestWay preset scenarios. Enforces non-negative monetary values, valid ages (20~99), enum checks, max 50 holdings, max 5 lumpSumEvents, prototype-pollution protection, and updates the Progressive Disclosure interview status.',
    inputSchema: {
      type: 'object',
      properties: {
        currentInputs: {
          type: 'object',
          description: 'Optional existing SimulationInputs baseline. Defaults to NestWay standard defaults.',
        },
        patch: {
          type: 'object',
          description: 'Partial SimulationInputs object to validate and deep-merge.',
        },
        presetId: {
          type: 'string',
          enum: PRESET_IDS,
          description: 'Optional preset scenario ID from PRESET_SCENARIOS.',
        },
        answeredSlots: {
          type: 'array',
          items: { type: 'string', enum: TIER1_SLOTS },
          description: 'Optional Tier 1 interview slots marked as answered.',
        },
        activeBranch: {
          type: 'string',
          enum: ['plan_b', 'corporate', 'hi_dependent', 'portfolio_stress', 'estate'],
          description: 'Optional Tier 2 deep-dive branch to enter.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_retirement_diagnosis',
    description:
      'Runs the deterministic NestWay v1.2.26 optimization engine (solveNestWaySlider) and Monte Carlo sensitivity band (evaluateSensitivityBand), returning compact verdict, active/personal/corporate/hybrid strategy cards, Day-One blueprint, key age milestones, triggered Tier 2 branches, 1-Won accounting residual verification, default assumptions, and legal disclaimer.',
    inputSchema: {
      type: 'object',
      required: ['inputs'],
      properties: {
        inputs: {
          type: 'object',
          description: 'Complete SimulationInputs object (use patch_profile to construct/update).',
        },
        mcSamples: {
          type: 'integer',
          minimum: 10,
          maximum: 200,
          default: 100,
          description: 'Monte Carlo sample count (default 100, range 10..200).',
        },
        includeCurve: {
          type: 'boolean',
          default: false,
          description: 'Include compact personal/corporate allocation curve points.',
        },
        includeChecklist: {
          type: 'boolean',
          default: true,
          description: 'Include chronological actionChecklist items.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'compute_plan_b',
    description:
      'Computes single-lever quantitative Plan B adjustments (monthly living expense cut, retirement delay years, extra pre-retirement monthly savings) using the deterministic ledger criterion (월 여유분 >= 100만 원).',
    inputSchema: {
      type: 'object',
      required: ['inputs'],
      properties: {
        inputs: {
          type: 'object',
          description: 'Complete SimulationInputs object.',
        },
        personalRatio: {
          type: 'number',
          minimum: 0,
          maximum: 100,
          description: 'Optional personal allocation ratio (0..100). Defaults to active recommendation.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'compare_what_if',
    description:
      'Compares a baseline SimulationInputs against 1 to 4 named partial overrides with exact TypeScript deltas (no LLM arithmetic) for net worth, sustainable monthly living expense, lifetime tax & health costs, recommended ratio, depletion age, and optional MC survival probability.',
    inputSchema: {
      type: 'object',
      required: ['baselineInputs', 'variants'],
      properties: {
        baselineInputs: {
          type: 'object',
          description: 'Baseline SimulationInputs object.',
        },
        variants: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          description: '1 to 4 named partial SimulationInputs patches to compare against baseline.',
          items: {
            type: 'object',
            required: ['label', 'patch'],
            properties: {
              label: { type: 'string', description: 'Short Korean/English label for this variant.' },
              patch: { type: 'object', description: 'DeepPartial<SimulationInputs> override.' },
            },
            additionalProperties: false,
          },
        },
        includeMc: {
          type: 'boolean',
          default: true,
          description: 'Whether to include Monte Carlo survival probability deltas (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'diagnose_corporate_and_tax_cliffs',
    description:
      'Aggregates corporate break-even, exit strategy comparison (annotated 법인 미설립 참고치 if no corporation), executive count comparison, sincere-filing 22% trap & verbatim guide, shareholder loan §45의5 safe harbor, estate/gift diagnostic, regional HI & dependent eligibility cliff, 2026/2027 Gross-Up combined tax, property holding tax, and 2026.06.17 public pension work reduction check.',
    inputSchema: {
      type: 'object',
      required: ['inputs'],
      properties: {
        inputs: {
          type: 'object',
          description: 'Complete SimulationInputs object.',
        },
        monthlyWorkIncomeForPensionCheck: {
          type: 'number',
          minimum: 0,
          description: 'Optional monthly work/business income (KRW) to test 2026.06.17 National Pension reduction rule.',
        },
        investmentBusinessRegistered: {
          type: 'boolean',
          default: true,
          description: 'Whether the family corporation registered securities investment business (659902) for revenue accounting.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'export_scenario_json',
    description:
      'Exports a NestWay web-app compatible { version: 1, inputs } JSON string and filename, and self-verifies via parseScenarioJson() round-trip (<= 1,048,576 bytes, 0-Won drift).',
    inputSchema: {
      type: 'object',
      required: ['inputs'],
      properties: {
        inputs: {
          type: 'object',
          description: 'Complete SimulationInputs object to export.',
        },
        nowIso: {
          type: 'string',
          description: 'Optional ISO date string for deterministic filename generation.',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export function listToolDefinitions(): ToolDefinition[] {
  return AGENT_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

function summarizeCard(card: ReturnType<typeof pickActiveCard>) {
  return {
    strategyType: card.strategyType,
    strategyName: card.strategyName,
    personalRatio: card.personalRatio,
    corporateRatio: card.corporateRatio,
    finalDisposableNetWorth: card.finalDisposableNetWorth,
    finalDisposableNetWorthFormatted: formatKRW(card.finalDisposableNetWorth),
    finalBookNetWorth: card.finalBookNetWorth,
    finalBookNetWorthFormatted: formatKRW(card.finalBookNetWorth),
    totalLifetimeTaxAndHealthCost: card.totalLifetimeTaxAndHealthCost,
    totalLifetimeTaxAndHealthCostFormatted: formatKRW(card.totalLifetimeTaxAndHealthCost),
    totalLifetimeTaxAndHealthSaved: card.totalLifetimeTaxAndHealthSaved,
    totalLifetimeTaxAndHealthSavedFormatted: formatKRW(card.totalLifetimeTaxAndHealthSaved),
    sustainableMonthlyLivingExpense: card.sustainableMonthlyLivingExpense,
    sustainableMonthlyLivingExpenseFormatted: formatKRW(card.sustainableMonthlyLivingExpense),
    monthlyBuffer: card.monthlyBuffer,
    monthlyBufferFormatted: formatKRW(card.monthlyBuffer),
    isSustainable: card.isSustainable,
    preservationRatioPercent: card.preservationRatioPercent,
    finalAssetMultiple: card.finalAssetMultiple,
    minDisposableNetWorthDuringRetirement: card.minDisposableNetWorthDuringRetirement,
    minAssetAgeSelf: card.minAssetAgeSelf,
    depletionAgeSelf: card.depletionAgeSelf,
    realEstateHealthInsShielded: card.realEstateHealthInsShielded,
  };
}

function sumShelteredBalance(inputs: SimulationInputs): number {
  const hasSpouse = inputs.pension.hasSpouse ?? true;
  const a = inputs.accounts;
  const self =
    (a.selfIsaBalance || 0) +
    (a.selfPersonalPensionBalance || 0) +
    (a.selfRetirementPensionBalance || 0);
  const spouse = hasSpouse
    ? (a.spouseIsaBalance || 0) +
      (a.spousePersonalPensionBalance || 0) +
      (a.spouseRetirementPensionBalance || 0)
    : 0;
  return self + spouse;
}

function execPatchProfile(args: Record<string, unknown>) {
  let state: InterviewState = createInterviewState();
  let currentInputs: SimulationInputs;

  if (args.currentInputs !== undefined) {
    currentInputs = validateSimulationInputs(args.currentInputs);
  } else {
    currentInputs = validateSimulationInputs(PRESET_SCENARIOS.find((p) => p.id === 'standard-50-60')!.inputs);
  }

  let appliedPresetId: string | undefined;
  let changedFields: string[] = [];
  let warnings: string[] = [];

  if (args.presetId !== undefined) {
    if (typeof args.presetId !== 'string') {
      throw new ValidationError('INVALID_PRESET', 'presetId는 문자열이어야 합니다.');
    }
    const preset = PRESET_SCENARIOS.find((p) => p.id === args.presetId);
    if (!preset) {
      throw new ValidationError(
        'UNKNOWN_PRESET',
        `알 수 없는 presetId "${args.presetId}" 입니다. 허용: ${PRESET_IDS.join(', ')}`
      );
    }
    currentInputs = structuredClone(preset.inputs);
    appliedPresetId = preset.id;
    state = advanceInterviewState(state, { type: 'apply_preset', presetId: preset.id });
    changedFields.push('preset');
  }

  if (args.patch !== undefined) {
    const merged = validateAndMergePatch(currentInputs, args.patch);
    currentInputs = merged.inputs;
    changedFields = [...changedFields, ...merged.changedFields];
    warnings = [...warnings, ...merged.warnings];
    const inferredSlots = extractAnsweredTier1Slots(args.patch as DeepPartial<SimulationInputs>);
    if (inferredSlots.length > 0) {
      state = advanceInterviewState(state, { type: 'answer_slots', slots: inferredSlots });
    }
  }

  if (args.answeredSlots !== undefined) {
    if (!Array.isArray(args.answeredSlots)) {
      throw new ValidationError('INVALID_SLOT', 'answeredSlots는 문자열 배열이어야 합니다.');
    }
    const allowedSlots = new Set<string>(TIER1_SLOTS);
    const validSlots: Tier1Slot[] = [];
    for (const s of args.answeredSlots) {
      if (typeof s !== 'string' || !allowedSlots.has(s)) {
        let slotLabel: string;
        if (typeof s === 'string') {
          slotLabel = s.slice(0, 64);
        } else {
          try {
            slotLabel = JSON.stringify(s)?.slice(0, 64) ?? typeof s;
          } catch {
            slotLabel = '[invalid-slot]';
          }
        }
        throw new ValidationError(
          'INVALID_SLOT',
          `알 수 없는 Tier 1 슬롯 "${slotLabel}" 입니다. 허용: ${TIER1_SLOTS.join(', ')}`
        );
      }
      validSlots.push(s as Tier1Slot);
    }
    if (validSlots.length > 0) {
      state = advanceInterviewState(state, { type: 'answer_slots', slots: validSlots });
    }
  }

  if (typeof args.activeBranch === 'string') {
    const validBranches: Tier2Branch[] = [
      'plan_b',
      'corporate',
      'hi_dependent',
      'portfolio_stress',
      'estate',
    ];
    if (!validBranches.includes(args.activeBranch as Tier2Branch)) {
      throw new ValidationError('INVALID_BRANCH', `알 수 없는 Tier 2 분기 "${args.activeBranch}" 입니다.`);
    }
    state = advanceInterviewState(state, {
      type: 'enter_branch',
      branch: args.activeBranch as Tier2Branch,
    });
  }

  const currentLiquidAssets = calculateCurrentLiquidAssets(currentInputs);
  const shelteredTotal = sumShelteredBalance(currentInputs);

  return {
    inputs: currentInputs,
    ...(appliedPresetId ? { appliedPresetId } : {}),
    changedFields,
    currentLiquidAssets,
    currentLiquidAssetsFormatted: formatKRW(currentLiquidAssets),
    shelteredTotal,
    shelteredTotalFormatted: formatKRW(shelteredTotal),
    warnings,
    interviewStatus: getInterviewStatus(state),
  };
}

function execRunRetirementDiagnosis(args: Record<string, unknown>) {
  const inputs = validateSimulationInputs(args.inputs);
  let mcSamples = 100;
  if (args.mcSamples !== undefined) {
    if (typeof args.mcSamples !== 'number' || !Number.isInteger(args.mcSamples) || args.mcSamples < 10 || args.mcSamples > 200) {
      throw new ValidationError('INVALID_MC_SAMPLES', 'mcSamples는 10~200 사이의 정수여야 합니다.');
    }
    mcSamples = args.mcSamples;
  }
  const includeCurve = Boolean(args.includeCurve);
  const includeChecklist = args.includeChecklist !== false;

  const plan = solveNestWaySlider(inputs);
  const activeCard = pickActiveCard(plan);
  if (!Number.isFinite(plan.activeLedger.finalDisposableNetWorth)) {
    throw new ValidationError('NON_FINITE_RESULT', '시뮬레이션 결과 순자산이 유한하지 않습니다.');
  }

  const band = evaluateSensitivityBand(inputs, plan.activeLedger.personalRatio, mcSamples);
  const verdict = classifyPlanVerdict({
    allocationStatus: plan.allocationStatus,
    depletionAgeSelf: activeCard.depletionAgeSelf,
    totalUnmetSpendingNeed: plan.activeLedger.totalUnmetSpendingNeed,
    survivalProbabilityPercent: band.survivalProbabilityPercent,
    monthlyBuffer: activeCard.monthlyBuffer,
  });

  const isReal = inputs.transition.viewMode === 'real';
  const rows = plan.activeLedger.rows;
  const retireAge = inputs.transition.targetRetirementAgeSelf;
  const pensionAge = claimStartAge(inputs.pension.claimTimingSelf, inputs.pension.currentAgeSelf);
  const targetAges = Array.from(new Set([retireAge, pensionAge, 75, 85, 100])).sort((a, b) => a - b);

  const milestones = targetAges
    .map((age) => rows.find((r) => r.ageSelf === age))
    .filter((r): r is NonNullable<typeof r> => Boolean(r))
    .map((r) => ({
      ageSelf: r.ageSelf,
      ageSpouse: r.ageSpouse,
      stageLabel: r.stageLabel,
      endBookTotal: r.endBookTotal,
      endDisposableNetWorth: r.endDisposableNetWorth,
      endDisposableNetWorthFormatted: formatKRW(
        isReal ? Math.round(r.endDisposableNetWorth * r.discountFactor) : r.endDisposableNetWorth
      ),
      annualTaxHealthAndFees: r.totalTaxHealthAndFees,
      unmetSpendingNeed: r.unmetSpendingNeed,
      accountingResidual: r.accountingResidual,
    }));

  const bp = plan.activeLedger.blueprint;
  const triggeredTier2Branches = detectTier2Branches(
    inputs,
    plan,
    verdict,
    band.survivalProbabilityPercent
  );

  const pre55BridgeNote =
    retireAge < 55
      ? `은퇴 예정 연령(${retireAge}세)이 만 55세 미만입니다. 사적연금 중도인출 시 16.5% 기타소득세 페널티가 적용되므로 일반·ISA 계좌를 활용한 가교(Bridge) 인출 설계가 중요합니다.`
      : null;

  return {
    verdict,
    shouldShowPlanB: shouldShowPlanB(band.survivalProbabilityPercent, activeCard.monthlyBuffer),
    isBorderlineSurvival: isBorderlineSurvival(band.survivalProbabilityPercent),
    survivalProbabilityPercent: band.survivalProbabilityPercent,
    survivalAssumptionText: survivalAssumptionText(band.mcAssumptions, band.survivalProbabilityPercent),
    allocationStatus: plan.allocationStatus,
    winner: plan.winner,
    winnerTitle: plan.winnerTitle,
    winnerAdvantageOverRunnerUp: plan.winnerAdvantageOverRunnerUp,
    winnerAdvantageOverRunnerUpFormatted: formatKRW(plan.winnerAdvantageOverRunnerUp),
    recommendation: plan.recommendation,
    activeCard: summarizeCard(activeCard),
    cards: {
      personal: summarizeCard(plan.cards.personal),
      corporate: summarizeCard(plan.cards.corporate),
      hybrid: summarizeCard(plan.cards.hybrid),
    },
    cardPills: {
      personal: strategyCardPills('personal', plan.winner, plan.recommendation),
      corporate: strategyCardPills('corporate', plan.winner, plan.recommendation),
      hybrid: strategyCardPills('hybrid', plan.winner, plan.recommendation),
    },
    optimalTradeoffNote: optimalTradeoffNote(
      [plan.cards.personal, plan.cards.corporate, plan.cards.hybrid],
      plan.winner,
      plan.recommendation
    ),
    blueprint: {
      ...bp,
      totalCapitalAtRetirementDisplay: formatDdayAmount(
        bp.totalCapitalAtRetirement,
        rows,
        retireAge,
        isReal
      ),
      allocIrpDisplay: formatDdayAmount(bp.allocIrp, rows, retireAge, isReal),
      allocIsaDisplay: formatDdayAmount(bp.allocIsa, rows, retireAge, isReal),
      allocPersonalPensionDisplay: formatDdayAmount(bp.allocPersonalPension, rows, retireAge, isReal),
      allocTaxableDisplay: formatDdayAmount(bp.allocTaxable, rows, retireAge, isReal),
      allocCorporateDisplay: formatDdayAmount(bp.allocCorporate, rows, retireAge, isReal),
    },
    portfolio: plan.portfolio,
    sensitivity: {
      minus2FinalNetWorth: band.minus2FinalNetWorth,
      minus2FinalNetWorthFormatted: formatKRW(band.minus2FinalNetWorth),
      baseFinalNetWorth: band.baseFinalNetWorth,
      baseFinalNetWorthFormatted: formatKRW(band.baseFinalNetWorth),
      plus2FinalNetWorth: band.plus2FinalNetWorth,
      plus2FinalNetWorthFormatted: formatKRW(band.plus2FinalNetWorth),
      minus2DepletionAge: band.minus2DepletionAge,
      baseDepletionAge: band.baseDepletionAge,
      plus2DepletionAge: band.plus2DepletionAge,
      p10FinalNetWorth: band.p10FinalNetWorth,
      p50FinalNetWorth: band.p50FinalNetWorth,
      p90FinalNetWorth: band.p90FinalNetWorth,
      mcAssumptions: band.mcAssumptions,
    },
    milestones,
    ...(includeChecklist ? { actionChecklist: plan.actionChecklist } : {}),
    ...(includeCurve ? { allocationCurve: plan.allocationCurve } : {}),
    triggeredTier2Branches,
    triggeredTier2BranchLabels: triggeredTier2Branches.map((b) => ({
      branch: b,
      label: TIER2_BRANCH_LABELS[b],
    })),
    ...(pre55BridgeNote ? { pre55BridgeNote } : {}),
    maxAccountingResidualAbs: plan.activeLedger.maxAccountingResidualAbs,
    assumedDefaults: DEFAULT_ASSUMPTIONS_SUMMARY,
    disclaimer: LEGAL_DISCLAIMER_KR,
  };
}

function execComputePlanB(args: Record<string, unknown>) {
  const inputs = validateSimulationInputs(args.inputs);
  const plan = solveNestWaySlider(inputs);
  let personalRatio = plan.activeLedger.personalRatio;
  if (args.personalRatio !== undefined) {
    if (
      typeof args.personalRatio !== 'number' ||
      !Number.isFinite(args.personalRatio) ||
      args.personalRatio < 0 ||
      args.personalRatio > 100
    ) {
      throw new ValidationError('OUT_OF_RANGE', 'personalRatio는 0~100 범위여야 합니다.');
    }
    personalRatio = args.personalRatio;
  }

  const levers = computePlanBLevers(inputs, personalRatio);
  const roundedRatio = Math.round(personalRatio);
  const monthlyBuffer =
    roundedRatio === plan.activeLedger.personalRatio
      ? pickActiveCard(plan).monthlyBuffer
      : roundedRatio === 100
        ? plan.cards.personal.monthlyBuffer
        : roundedRatio === 0
          ? plan.cards.corporate.monthlyBuffer
          : roundedRatio === plan.cards.hybrid.personalRatio
            ? plan.cards.hybrid.monthlyBuffer
            : solveSustainableMonthlyLiving(inputs, roundedRatio, undefined, 12) -
              inputs.cashflow.targetNetMonthlyLivingExpense;
  const band = evaluateSensitivityBand(inputs, personalRatio, 100);
  const needsPlanB = shouldShowPlanB(band.survivalProbabilityPercent, monthlyBuffer);

  return {
    personalRatio,
    monthlyBuffer,
    monthlyBufferFormatted: formatKRW(monthlyBuffer),
    shouldShowPlanB: needsPlanB,
    survivalProbabilityPercent: band.survivalProbabilityPercent,
    deterministicMet: levers.deterministicMet,
    livingCut: levers.livingCut,
    livingCutFormatted: levers.livingCut === null ? null : formatKRW(levers.livingCut),
    retireDelayYears: levers.retireDelayYears,
    savingsApplicable: levers.savingsApplicable,
    extraMonthlySavings: levers.extraMonthlySavings,
    extraMonthlySavingsFormatted:
      levers.extraMonthlySavings === null ? null : formatKRW(levers.extraMonthlySavings),
    maxDelayYears: PLAN_B_MAX_DELAY_YEARS,
    maxExtraSavings: PLAN_B_MAX_EXTRA_SAVINGS,
    bufferThresholdWon: VERDICT_BUFFER_MIN_WON,
    mcNote:
      'Plan B 단일 레버는 결정론 원장 기준(월 여유분 ≥ 100만 원)으로 탐색하며, 몬테카를로 생존확률 판정은 별도입니다.',
    disclaimer: LEGAL_DISCLAIMER_KR,
  };
}

interface VariantMetrics {
  finalDisposableNetWorth: number;
  finalDisposableNetWorthFormatted: string;
  sustainableMonthlyLivingExpense: number;
  sustainableMonthlyLivingExpenseFormatted: string;
  totalLifetimeTaxAndHealthCost: number;
  totalLifetimeTaxAndHealthCostFormatted: string;
  recommendedPersonalRatio: number;
  depletionAgeSelf: number | null;
  allocationStatus: 'OK' | 'ALL_DEPLETE';
  survivalProbabilityPercent?: number;
}

function measureVariant(inputs: SimulationInputs, includeMc: boolean): VariantMetrics {
  const plan = solveNestWaySlider(inputs);
  const card = pickActiveCard(plan);
  const metrics: VariantMetrics = {
    finalDisposableNetWorth: card.finalDisposableNetWorth,
    finalDisposableNetWorthFormatted: formatKRW(card.finalDisposableNetWorth),
    sustainableMonthlyLivingExpense: card.sustainableMonthlyLivingExpense,
    sustainableMonthlyLivingExpenseFormatted: formatKRW(card.sustainableMonthlyLivingExpense),
    totalLifetimeTaxAndHealthCost: card.totalLifetimeTaxAndHealthCost,
    totalLifetimeTaxAndHealthCostFormatted: formatKRW(card.totalLifetimeTaxAndHealthCost),
    recommendedPersonalRatio: plan.recommendation.personalRatio,
    depletionAgeSelf: card.depletionAgeSelf,
    allocationStatus: plan.allocationStatus,
  };
  if (includeMc) {
    metrics.survivalProbabilityPercent = evaluateSensitivityBand(
      inputs,
      plan.activeLedger.personalRatio,
      100
    ).survivalProbabilityPercent;
  }
  return metrics;
}

function execCompareWhatIf(args: Record<string, unknown>) {
  const baselineInputs = validateSimulationInputs(args.baselineInputs);
  if (!Array.isArray(args.variants) || args.variants.length < 1 || args.variants.length > 4) {
    throw new ValidationError(
      'INVALID_VARIANTS',
      'variants는 1개 이상 4개 이하의 배열이어야 합니다.'
    );
  }
  const includeMc = args.includeMc !== false;
  const baseline = measureVariant(baselineInputs, includeMc);

  const variants = args.variants.map((rawVar, idx) => {
    if (!isPlainObject(rawVar) || typeof rawVar.label !== 'string' || !rawVar.label.trim()) {
      throw new ValidationError(
        'INVALID_VARIANT',
        `variants[${idx}]: label(비어있지 않은 문자열)과 patch가 필요합니다.`
      );
    }
    const label = rawVar.label.trim();
    let merged: ReturnType<typeof validateAndMergePatch>;
    try {
      merged = validateAndMergePatch(baselineInputs, rawVar.patch);
    } catch (e) {
      const err = toToolError(e);
      throw new ValidationError(err.code, `[variant "${label}"] ${err.message}`);
    }
    const metrics = measureVariant(merged.inputs, includeMc);
    const depletionAgeChange =
      baseline.depletionAgeSelf === null && metrics.depletionAgeSelf === null
        ? 0
        : baseline.depletionAgeSelf !== null && metrics.depletionAgeSelf !== null
          ? metrics.depletionAgeSelf - baseline.depletionAgeSelf
          : null;
    const depletionTransition: 'none' | 'rescued' | 'new_depletion' | 'shifted' | 'unchanged' =
      baseline.depletionAgeSelf === null && metrics.depletionAgeSelf === null
        ? 'none'
        : baseline.depletionAgeSelf !== null && metrics.depletionAgeSelf === null
          ? 'rescued'
          : baseline.depletionAgeSelf === null && metrics.depletionAgeSelf !== null
            ? 'new_depletion'
            : metrics.depletionAgeSelf === baseline.depletionAgeSelf
              ? 'unchanged'
              : 'shifted';

    return {
      label,
      ...metrics,
      changedFields: merged.changedFields,
      deltaFromBaseline: {
        finalDisposableNetWorth:
          metrics.finalDisposableNetWorth - baseline.finalDisposableNetWorth,
        finalDisposableNetWorthFormatted: formatKRW(
          metrics.finalDisposableNetWorth - baseline.finalDisposableNetWorth
        ),
        sustainableMonthlyLivingExpense:
          metrics.sustainableMonthlyLivingExpense - baseline.sustainableMonthlyLivingExpense,
        totalLifetimeTaxAndHealthCost:
          metrics.totalLifetimeTaxAndHealthCost - baseline.totalLifetimeTaxAndHealthCost,
        recommendedPersonalRatio:
          metrics.recommendedPersonalRatio - baseline.recommendedPersonalRatio,
        ...(includeMc &&
        metrics.survivalProbabilityPercent !== undefined &&
        baseline.survivalProbabilityPercent !== undefined
          ? {
              survivalProbabilityPercent:
                metrics.survivalProbabilityPercent - baseline.survivalProbabilityPercent,
            }
          : {}),
        depletionAgeChange,
        depletionTransition,
      },
    };
  });

  const bestVariant = [...variants].sort(
    (a, b) => b.finalDisposableNetWorth - a.finalDisposableNetWorth
  )[0];

  return {
    baseline,
    variants,
    bestVariantLabel: bestVariant.label,
    disclaimer: LEGAL_DISCLAIMER_KR,
  };
}

function execDiagnoseCorporateAndTaxCliffs(args: Record<string, unknown>) {
  const inputs = validateSimulationInputs(args.inputs);
  const investmentBusinessRegistered =
    args.investmentBusinessRegistered === undefined
      ? true
      : Boolean(args.investmentBusinessRegistered);

  if (args.monthlyWorkIncomeForPensionCheck !== undefined) {
    if (
      typeof args.monthlyWorkIncomeForPensionCheck !== 'number' ||
      !Number.isFinite(args.monthlyWorkIncomeForPensionCheck) ||
      args.monthlyWorkIncomeForPensionCheck < 0
    ) {
      throw new ValidationError(
        'NEGATIVE_VALUE',
        'monthlyWorkIncomeForPensionCheck는 0 이상의 유한한 숫자여야 합니다.'
      );
    }
  }

  const plan = solveNestWaySlider(inputs);
  const noCorporation = plan.recommendation.corporateRatio === 0;
  const rows = plan.activeLedger.rows;
  const retireRow =
    rows.find((r) => r.ageSelf === inputs.transition.targetRetirementAgeSelf) ?? rows[0];
  const retireYearCalendar = SIMULATION_BASE_YEAR + (retireRow.yearIndex - 1);
  const hasSpouse = inputs.pension.hasSpouse ?? true;
  const fmvRatio = (inputs.realEstate.fairMarketValueRatio || 60) / 100;
  const isRent = inputs.realEstate.housingType === 'rent';
  const assessedValue = isRent ? 0 : inputs.realEstate.officiallyAssessedValue || 0;
  const leaseDeposit = isRent ? inputs.realEstate.leaseDeposit || 0 : 0;

  // Sincere filing first retirement year assessment
  const firstCorpRow =
    rows.find((r) => r.corpDividendIncome > 0 || r.corpRealizedSaleGain > 0) ?? retireRow;
  const firstRetirementYearAssessment = assessSincereFiling(
    firstCorpRow.corpDividendIncome,
    firstCorpRow.corpRealizedSaleGain,
    investmentBusinessRegistered
  );

  // Health & dependent eligibility cliff at retirement year
  const propBaseTotal = assessedValue * fmvRatio;
  const isJoint = hasSpouse && inputs.realEstate.ownership === 'joint';
  const selfPropBase = isJoint ? propBaseTotal / 2 : propBaseTotal;
  const spousePropBase = hasSpouse ? (isJoint ? propBaseTotal / 2 : 0) : 0;

  const estAnnualDividend = Math.round(
    inputs.asset.totalInvestment * (plan.portfolio.effectiveDividendYield / 100)
  );
  const selfShare = hasSpouse ? (inputs.asset.selfOwnershipPercent ?? 50) / 100 : 1;
  const selfFinIncome = Math.round(estAnnualDividend * selfShare);
  const spouseFinIncome = hasSpouse ? estAnnualDividend - selfFinIncome : 0;

  const selfPubPension = Math.round((inputs.pension.expectedMonthlyPensionSelf || 0) * 12);
  const spousePubPension = hasSpouse
    ? Math.round((inputs.pension.expectedMonthlyPensionSpouse || 0) * 12)
    : 0;

  const healthFinIncome = householdHealthFinancialIncome(
    estAnnualDividend,
    hasSpouse,
    selfShare
  );

  const regionalHealthEval = calculateRegionalHealthInsurance({
    assessedPropertyValue: assessedValue,
    leaseDeposit,
    ownership: inputs.realEstate.ownership,
    fairMarketValueRatio: inputs.realEstate.fairMarketValueRatio,
    apply2024Reform: inputs.realEstate.apply2024HealthReform ?? true,
    assessableAnnualIncome: Math.round((selfPubPension + spousePubPension) * 0.5) + healthFinIncome,
    hasSpouse,
  });

  const selfDependent = evaluateDependentEligibility(
    selfPropBase,
    selfPubPension + (selfFinIncome > HEALTH_INSURANCE_FINANCIAL_INCOME_CLIFF ? selfFinIncome : 0)
  );
  const spouseDependent = hasSpouse
    ? evaluateDependentEligibility(
        spousePropBase,
        spousePubPension +
          (spouseFinIncome > HEALTH_INSURANCE_FINANCIAL_INCOME_CLIFF ? spouseFinIncome : 0)
      )
    : undefined;

  const sponsoredEvaluation = resolveSponsoredRegionalHealthInsurance({
    hasDependentSponsor: inputs.realEstate.hasDependentSponsor ?? false,
    hasSpouse,
    assessedPropertyValue: assessedValue,
    leaseDeposit,
    ownership: inputs.realEstate.ownership,
    fairMarketValueRatio: inputs.realEstate.fairMarketValueRatio,
    apply2024Reform: inputs.realEstate.apply2024HealthReform ?? true,
    selfPublicPension: selfPubPension,
    spousePublicPension: spousePubPension,
    selfFinancialIncome: selfFinIncome,
    spouseFinancialIncome: spouseFinIncome,
    regionalHealthEval,
  });

  // Combined tax check (2026 10% vs 2027+ 11% Gross-Up)
  const activeGrossUp =
    retireYearCalendar >= 2027
      ? CORPORATE_DIVIDEND_GROSS_UP_RATE_2027
      : CORPORATE_DIVIDEND_GROSS_UP_RATE;

  const retirementYearCombinedTax = calculateHouseholdCombinedTax({
    taxableDividend: estAnnualDividend,
    corpDividend: retireRow.stage8CorpFallbackDividend,
    selfPublicPension: selfPubPension,
    spousePublicPension: spousePubPension,
    selfOtherBase: 0,
    spouseOtherBase: 0,
    hasSpouse,
    dividendSelfShare: selfShare,
    grossUpRate: activeGrossUp,
  });

  // Property holding tax
  const propertyHoldingTax = calculateAnnualPropertyHoldingTax({
    assessedPropertyValue: assessedValue,
    ownership: inputs.realEstate.ownership,
    hasSpouse,
    ageSelf: inputs.transition.targetRetirementAgeSelf,
  });

  // Public pension work reduction (2026.06.17 reform)
  const publicPensionWorkReduction =
    typeof args.monthlyWorkIncomeForPensionCheck === 'number'
      ? calculatePublicPensionWorkReduction(
          inputs.pension.expectedMonthlyPensionSelf || 0,
          args.monthlyWorkIncomeForPensionCheck,
          true
        )
      : undefined;

  const referenceAnnotation = noCorporation
    ? '법인 미설립 참고치 (권고 배분: 개인 100%, 아래 법인 출구·임원보수 수치는 법인 100% 가정 시 참고용)'
    : undefined;

  return {
    noCorporation,
    ...(referenceAnnotation ? { corporateReferenceNote: referenceAnnotation } : {}),
    breakEven: plan.breakEven,
    corporateExit: {
      ...(noCorporation ? { annotation: '법인 미설립 참고치' } : {}),
      ...plan.corporateExit,
    },
    executiveComparison: {
      ...(noCorporation ? { annotation: '법인 미설립 참고치' } : {}),
      ...plan.executiveComparison,
    },
    sincereFiling: {
      summary: plan.sincereFilingSummary,
      statusLine: sincereFilingStatusLine(plan.sincereFilingSummary),
      firstRetirementYearAssessment,
      guide: SINCERE_FILING_GUIDE_DATA,
    },
    shareholderLoanStatus: plan.shareholderLoanStatus ?? plan.estateDiagnostic.shareholderLoanStatus,
    estateDiagnostic: plan.estateDiagnostic,
    healthAndDependentCliff: {
      retirementYearPropertyTaxBase: Math.round(propBaseTotal),
      selfPropertyTaxBase: Math.round(selfPropBase),
      ...(hasSpouse ? { spousePropertyTaxBase: Math.round(spousePropBase) } : {}),
      selfDependent,
      ...(spouseDependent ? { spouseDependent } : {}),
      regionalHealthEval,
      sponsoredEvaluation,
      financialIncomeCliffWon: HEALTH_INSURANCE_FINANCIAL_INCOME_CLIFF,
    },
    combinedTaxCheck: {
      comprehensiveThresholdWon: COMPREHENSIVE_FINANCIAL_INCOME_THRESHOLD,
      grossUp2026: CORPORATE_DIVIDEND_GROSS_UP_RATE,
      grossUp2027: CORPORATE_DIVIDEND_GROSS_UP_RATE_2027,
      appliedGrossUpRate: activeGrossUp,
      retirementYearCalendar: retireYearCalendar,
      retirementYearCombinedTax,
    },
    propertyHoldingTax,
    pensionComparison: plan.pensionComparison,
    ...(publicPensionWorkReduction ? { publicPensionWorkReduction } : {}),
    complianceNote: CORP_COMPLIANCE_NOTE_KR,
    disclaimer: LEGAL_DISCLAIMER_KR,
  };
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1; // surrogate pair
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function execExportScenarioJson(args: Record<string, unknown>) {
  const inputs = validateSimulationInputs(args.inputs);
  let now = new Date();
  if (args.nowIso !== undefined) {
    if (typeof args.nowIso !== 'string') {
      throw new ValidationError('INVALID_DATE', 'nowIso는 ISO 날짜 문자열이어야 합니다.');
    }
    const parsedDate = new Date(args.nowIso);
    if (Number.isNaN(parsedDate.getTime())) {
      throw new ValidationError('INVALID_DATE', `유효하지 않은 날짜 문자열입니다: ${args.nowIso}`);
    }
    now = parsedDate;
  }

  const json = serializeScenario(inputs);
  const byteLength = utf8ByteLength(json);
  if (byteLength > MAX_SCENARIO_BYTES) {
    throw new ValidationError(
      'PAYLOAD_TOO_LARGE',
      `시나리오 JSON 크기(${byteLength} bytes)가 1MB(${MAX_SCENARIO_BYTES} bytes)를 초과합니다.`
    );
  }

  const filename = buildScenarioFilename(inputs, now);

  // Round-trip verification against @nestway/engine's parseScenarioJson (used by webapp 📤 불러오기)
  const roundTripped = parseScenarioJson(json);
  const origPlan = solveNestWaySlider(inputs);
  const rtPlan = solveNestWaySlider(roundTripped);
  const maxRoundTripDiffWon = Math.abs(
    origPlan.activeLedger.finalDisposableNetWorth - rtPlan.activeLedger.finalDisposableNetWorth
  );
  if (maxRoundTripDiffWon !== 0) {
    throw new ValidationError(
      'ROUND_TRIP_DRIFT',
      `JSON 왕복 검증에서 ${maxRoundTripDiffWon}원 오차가 발생했습니다.`
    );
  }

  return {
    filename,
    byteLength,
    json,
    roundTripVerified: true,
    maxRoundTripDiffWon: 0,
    importInstruction: 'NestWay 웹앱 상단 [📤 불러오기] 버튼으로 바로 적용할 수 있습니다.',
  };
}

/**
 * Dispatches one of the 6 deterministic @nestway/agent tools safely.
 */
export function executeTool(name: string, rawArgs: unknown): ToolResult {
  try {
    const forbidden = findForbiddenKey(rawArgs);
    if (forbidden) {
      throw new ValidationError('FORBIDDEN_KEY', `금지된 키(${forbidden})가 감지되었습니다.`);
    }
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isPlainObject(args)) {
      throw new ValidationError('INVALID_ARGS', '도구 인자는 JSON 객체여야 합니다.');
    }

    switch (name as AgentToolName) {
      case 'patch_profile':
        return { ok: true, data: execPatchProfile(args) };
      case 'run_retirement_diagnosis':
        return { ok: true, data: execRunRetirementDiagnosis(args) };
      case 'compute_plan_b':
        return { ok: true, data: execComputePlanB(args) };
      case 'compare_what_if':
        return { ok: true, data: execCompareWhatIf(args) };
      case 'diagnose_corporate_and_tax_cliffs':
        return { ok: true, data: execDiagnoseCorporateAndTaxCliffs(args) };
      case 'export_scenario_json':
        return { ok: true, data: execExportScenarioJson(args) };
      default:
        return {
          ok: false,
          error: {
            code: 'UNKNOWN_TOOL',
            message: `알 수 없는 도구 "${name}" 입니다.`,
          },
        };
    }
  } catch (err) {
    return {
      ok: false,
      error: toToolError(err),
    };
  }
}
