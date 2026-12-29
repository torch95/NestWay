import {
  LEGAL_DISCLAIMER_KR,
  SINCERE_FILING_GUIDE_DATA,
  checkAssistantOutputGuardrails,
  detectPii,
  executeTool,
} from '@nestway/agent';
import {
  PRESET_SCENARIOS,
  SHAREHOLDER_LOAN_SAFE_HARBOR_PRINCIPAL,
  SIMULATION_BASE_YEAR,
  STARTER_ETF_HOLDINGS,
  STARTER_SHELTERED_ETF_HOLDINGS,
  type SimulationInputs,
  assessSincereFiling,
  claimStartAge,
  evaluateDependentEligibility,
  getStatutoryPensionAge,
  householdHealthFinancialIncome,
  meetsPlanBTarget,
  parseScenarioJson,
  solveNestWaySlider,
} from '@nestway/engine';

interface PersonaCase {
  id: string;
  category: string;
  run: () => void;
}

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

function mustOk<T = Record<string, unknown>>(name: string, args: unknown): T {
  const res = executeTool(name, args);
  if (!res.ok) {
    throw new Error(`Tool ${name} failed (${res.error.code}): ${res.error.message}`);
  }
  return res.data as T;
}

function mustFail(name: string, args: unknown, expectedCodePart?: string): void {
  const res = executeTool(name, args);
  if (res.ok) {
    throw new Error(`Expected tool ${name} to fail, but it succeeded.`);
  }
  if (expectedCodePart && !res.error.code.includes(expectedCodePart)) {
    throw new Error(
      `Expected error code containing "${expectedCodePart}", got "${res.error.code}" (${res.error.message})`
    );
  }
}

function presetInputs(id: string): SimulationInputs {
  const found = PRESET_SCENARIOS.find((p) => p.id === id);
  if (!found) throw new Error(`Missing preset: ${id}`);
  return structuredClone(found.inputs);
}

const PERSONAS: readonly PersonaCase[] = [
  {
    id: 'p01-tier1-standard',
    category: 'Tier 1 / Preset standard-50-60',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs; interviewStatus: { tier1Complete: boolean } }>(
        'patch_profile',
        { presetId: 'standard-50-60' }
      );
      assert(patched.interviewStatus.tier1Complete === true, 'preset should complete Tier 1');
      const diag = mustOk<{
        maxAccountingResidualAbs: number;
        disclaimer: string;
        optimalTradeoffNote: string;
      }>('run_retirement_diagnosis', { inputs: patched.inputs });
      assert(diag.maxAccountingResidualAbs === 0, `residual must be 0, got ${diag.maxAccountingResidualAbs}`);
      assert(diag.disclaimer === LEGAL_DISCLAIMER_KR, 'verbatim disclaimer required');
      assert(diag.optimalTradeoffNote.length > 0, 'B7/optimal tradeoff note required');
    },
  },
  {
    id: 'p02-fire-single-40-45',
    category: 'Tier 1 / hasSpouse=false / Pre-55 bridge',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs; warnings: string[] }>('patch_profile', {
        presetId: 'fire-40-45-single',
        patch: {
          pension: { expectedMonthlyPensionSpouse: 500_000 },
          accounts: { spouseIsaBalance: 30_000_000 },
        },
      });
      assert(patched.inputs.corporate.executiveCount === 1, 'single must force executiveCount=1');
      assert(patched.inputs.pension.expectedMonthlyPensionSpouse === 0, 'spouse pension must be cleaned');
      assert(patched.inputs.accounts.spouseIsaBalance === 0, 'spouse ISA must be cleaned');
      assert(patched.warnings.length > 0, 'residual spouse field warning expected');

      const diag = mustOk<{ pre55BridgeNote?: string; maxAccountingResidualAbs: number }>(
        'run_retirement_diagnosis',
        { inputs: patched.inputs }
      );
      assert(Boolean(diag.pre55BridgeNote?.includes('16.5%')), 'pre-55 bridge penalty note expected');
      assert(diag.maxAccountingResidualAbs === 0, 'residual must be 0');
    },
  },
  {
    id: 'p03-early-45-50',
    category: 'Preset early-45-50 / Statutory pension age',
    run: () => {
      const inputs = presetInputs('early-45-50');
      const birthYear = SIMULATION_BASE_YEAR - inputs.pension.currentAgeSelf;
      assert(birthYear === 1981, `expected birthYear 1981, got ${birthYear}`);
      assert(getStatutoryPensionAge(birthYear) === 65, '1981 birth cohort statutory age must be 65');
      assert(claimStartAge('normal', 45) === 65, 'claimStartAge normal for 45 must be 65');
      const diag = mustOk<{ triggeredTier2Branches: string[]; maxAccountingResidualAbs: number }>(
        'run_retirement_diagnosis',
        { inputs }
      );
      assert(diag.maxAccountingResidualAbs === 0, 'residual must be 0');
      assert(diag.triggeredTier2Branches.length > 0, 'expected Tier 2 branch trigger');
    },
  },
  {
    id: 'p04-hybrid-corp50',
    category: 'Preset hybrid-50-55-corp50 / Tier 2 corporate',
    run: () => {
      const inputs = presetInputs('hybrid-50-55-corp50');
      const diag = mustOk<{
        triggeredTier2Branches: string[];
        recommendation: { corporateRatio: number };
      }>('run_retirement_diagnosis', { inputs });
      assert(diag.triggeredTier2Branches.includes('corporate'), 'corporate branch must trigger');
      const corp = mustOk<{
        breakEven: { isAboveBreakEven: boolean };
        corporateExit: { lumpSumGross: { netPocketedValue: number } };
        noCorporation: boolean;
      }>('diagnose_corporate_and_tax_cliffs', { inputs });
      assert(Number.isFinite(corp.corporateExit.lumpSumGross.netPocketedValue), 'exit metrics must be finite');
      assert(corp.breakEven !== undefined, 'breakEven must exist');
      if (corp.noCorporation) {
        assert((corp as unknown as { corporateReferenceNote?: string }).corporateReferenceNote?.includes('참고치') === true, 'reference annotation required if noCorporation');
      }
    },
  },
  {
    id: 'p05-corp-100-focus',
    category: 'Preset corp-100-focus / Corp 100% / Sincere filing',
    run: () => {
      const inputs = presetInputs('corp-100-focus');
      const diag = mustOk<{
        winner: string;
        recommendation: { corporateRatio: number };
        maxAccountingResidualAbs: number;
      }>('run_retirement_diagnosis', { inputs });
      assert(
        (diag.winner === 'corporate' || diag.winner === 'hybrid') &&
          diag.recommendation.corporateRatio >= 90,
        `expected corporate-dominant (>=90%) winner, got winner=${diag.winner} corp=${diag.recommendation.corporateRatio}%`
      );
      assert(diag.maxAccountingResidualAbs === 0, 'residual must be 0');
      const corp = mustOk<{
        noCorporation: boolean;
        sincereFiling: {
          summary: { likelyYears: number };
          guide: { disclaimer: string };
        };
      }>('diagnose_corporate_and_tax_cliffs', { inputs });
      assert(corp.noCorporation === false, 'corp-100-focus must have corporation');
      assert(corp.sincereFiling.summary.likelyYears > 0, 'high-dividend corp must trigger sincere filing years');
      assert(
        corp.sincereFiling.guide.disclaimer === SINCERE_FILING_GUIDE_DATA.disclaimer,
        'verbatim sincere filing disclaimer required'
      );
    },
  },
  {
    id: 'p06-immediate-60-60',
    category: 'Preset immediate-60-60 / Retired Plan B',
    run: () => {
      const inputs = presetInputs('immediate-60-60');
      assert(getStatutoryPensionAge(SIMULATION_BASE_YEAR - 60) === 64, '1966 cohort statutory age must be 64');
      assert(claimStartAge('normal', 60) === 64, 'claimStartAge normal for 60 must be 64');
      const planB = mustOk<{ savingsApplicable: boolean }>('compute_plan_b', { inputs });
      assert(planB.savingsApplicable === false, 'already retired must have savingsApplicable=false');
    },
  },
  {
    id: 'p07-all-deplete-severe',
    category: 'ALL_DEPLETE + Plan B',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          pension: { currentAgeSelf: 55, currentAgeSpouse: 53 },
          transition: { targetRetirementAgeSelf: 56, preRetirementMonthlySavings: 0 },
          asset: { totalInvestment: 100_000_000 },
          accounts: {
            selfIsaBalance: 0,
            spouseIsaBalance: 0,
            selfPersonalPensionBalance: 0,
            spousePersonalPensionBalance: 0,
            selfRetirementPensionBalance: 0,
            spouseRetirementPensionBalance: 0,
          },
          cashflow: { targetNetMonthlyLivingExpense: 8_000_000 },
        },
      });
      const diag = mustOk<{
        allocationStatus: string;
        verdict: { level: string };
        shouldShowPlanB: boolean;
      }>('run_retirement_diagnosis', { inputs: patched.inputs });
      assert(diag.allocationStatus === 'ALL_DEPLETE', `expected ALL_DEPLETE, got ${diag.allocationStatus}`);
      assert(diag.verdict.level === 'risk', `expected risk verdict, got ${diag.verdict.level}`);
      assert(diag.shouldShowPlanB === true, 'shouldShowPlanB must be true');
      const planB = mustOk<{ deterministicMet: boolean }>('compute_plan_b', { inputs: patched.inputs });
      assert(planB.deterministicMet === false, 'severe deficit must have deterministicMet=false');
    },
  },
  {
    id: 'p08-plan-b-borderline-mc',
    category: 'Borderline MC / Caution or deterministicMet note',
    run: () => {
      const base = presetInputs('standard-50-60');
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        currentInputs: base,
        patch: { cashflow: { targetNetMonthlyLivingExpense: 5_500_000 } },
      });
      const diag = mustOk<{
        isBorderlineSurvival: boolean;
        survivalAssumptionText: string;
        verdict: { level: string };
      }>('run_retirement_diagnosis', { inputs: patched.inputs });
      const planB = mustOk<{ deterministicMet: boolean; mcNote: string }>('compute_plan_b', {
        inputs: patched.inputs,
      });
      assert(diag.survivalAssumptionText.includes('표본오차'), 'MC assumption text must mention sampling error');
      assert(planB.mcNote.includes('별도'), 'Plan B must clarify MC survival is separate');
      assert(
        typeof diag.isBorderlineSurvival === 'boolean' && typeof planB.deterministicMet === 'boolean',
        'flags must be booleans'
      );
    },
  },
  {
    id: 'p09-plan-b-delay-rescue',
    category: 'Plan B retireDelayYears round-trip',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          pension: { currentAgeSelf: 48, currentAgeSpouse: 46 },
          transition: { targetRetirementAgeSelf: 52, preRetirementMonthlySavings: 4_000_000 },
          asset: { totalInvestment: 400_000_000 },
          cashflow: { targetNetMonthlyLivingExpense: 5_000_000 },
        },
      });
      const planB = mustOk<{
        personalRatio: number;
        retireDelayYears: number | null;
        deterministicMet: boolean;
      }>('compute_plan_b', { inputs: patched.inputs });
      if (planB.retireDelayYears !== null && planB.retireDelayYears > 0) {
        const delayed = structuredClone(patched.inputs);
        delayed.transition.targetRetirementAgeSelf += planB.retireDelayYears;
        assert(
          meetsPlanBTarget(delayed, planB.personalRatio) === true,
          `delaying by ${planB.retireDelayYears}y must pass meetsPlanBTarget`
        );
      } else {
        assert(
          planB.deterministicMet === true || planB.retireDelayYears === null,
          'valid null or already met'
        );
      }
    },
  },
  {
    id: 'p10-sincere-22-trap',
    category: 'Sincere Filing 22% trap',
    run: () => {
      const unreg = assessSincereFiling(100_000_000, 150_000_000, false);
      assert(unreg.likely === true && unreg.minSaleGainToAvoid === null, 'unregistered must return null minSaleGainToAvoid');
      const reg = assessSincereFiling(100_000_000, 40_000_000, true);
      assert(reg.likely === true && reg.minSaleGainToAvoid === 60_000_001, `expected 60,000,001, got ${reg.minSaleGainToAvoid}`);
      const safe = assessSincereFiling(100_000_000, 100_000_001, true);
      assert(safe.likely === false && safe.minSaleGainToAvoid === 0, 'strictly >50% sale gain avoids trap');
    },
  },
  {
    id: 'p11-sincere-yearly-mode',
    category: 'taxRecognitionMode=yearly approximation flag',
    run: () => {
      const inputs = presetInputs('corp-100-focus');
      inputs.corporate.taxRecognitionMode = 'yearly';
      const corp = mustOk<{
        sincereFiling: { summary: { isApproximate: boolean }; statusLine: string | null };
      }>('diagnose_corporate_and_tax_cliffs', { inputs });
      assert(corp.sincereFiling.summary.isApproximate === true, 'yearly mode must set isApproximate=true');
      assert(
        corp.sincereFiling.statusLine !== null && corp.sincereFiling.statusLine.includes('근사치'),
        'status line must note approximation'
      );
    },
  },
  {
    id: 'p12-hi-dep-below-54',
    category: 'Dependent HI cliff (<=5.4억 base)',
    run: () => {
      // 8억 * 0.6 = 4.8억 <= 5.4억 -> income cap 2,000만 -> 1,800만 leaves 200만 headroom
      const res = evaluateDependentEligibility(480_000_000, 18_000_000);
      assert(res.eligible === true && res.headroom === 2_000_000, `expected eligible & 2M headroom, got ${JSON.stringify(res)}`);
    },
  },
  {
    id: 'p13-hi-dep-mid-54-9',
    category: 'Dependent HI cliff (5.4~9억 base)',
    run: () => {
      // 10억 * 0.6 = 6.0억 -> income cap 1,000만 -> 1,200만 ineligible
      const res = evaluateDependentEligibility(600_000_000, 12_000_000);
      assert(res.eligible === false && res.headroom === 0, `expected ineligible, got ${JSON.stringify(res)}`);
    },
  },
  {
    id: 'p14-hi-dep-above-9',
    category: 'Dependent HI cliff (>9억 base)',
    run: () => {
      const res = evaluateDependentEligibility(960_000_000, 0);
      assert(res.eligible === false && res.headroom === 0, 'above 9억 must be ineligible regardless of income');
    },
  },
  {
    id: 'p15-fin-income-10m-cliff',
    category: 'HI 1,000만 full-inclusion cliff',
    run: () => {
      assert(householdHealthFinancialIncome(9_990_000, false) === 0, '9.99M must be 0');
      assert(householdHealthFinancialIncome(10_000_000, false) === 0, '10.00M must be 0');
      assert(householdHealthFinancialIncome(10_010_000, false) === 10_010_000, '10.01M must jump to full 10.01M');
    },
  },
  {
    id: 'p16-rent-vs-own',
    category: 'Housing rent vs own (compare_what_if)',
    run: () => {
      const base = presetInputs('standard-50-60');
      const cmp = mustOk<{
        variants: Array<{ label: string; deltaFromBaseline: { finalDisposableNetWorth: number } }>;
      }>('compare_what_if', {
        baselineInputs: base,
        includeMc: false,
        variants: [
          {
            label: '전세5억+월세100만',
            patch: {
              realEstate: {
                housingType: 'rent',
                officiallyAssessedValue: 0,
                leaseDeposit: 500_000_000,
                monthlyRent: 1_000_000,
              },
            },
          },
        ],
      });
      assert(Number.isFinite(cmp.variants[0].deltaFromBaseline.finalDisposableNetWorth), 'delta must be finite');

      const rentInputs = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        currentInputs: base,
        patch: {
          realEstate: {
            housingType: 'rent',
            officiallyAssessedValue: 0,
            leaseDeposit: 500_000_000,
            monthlyRent: 1_000_000,
          },
        },
      }).inputs;
      const diag = mustOk<{ propertyHoldingTax: { totalHoldingTax: number } }>(
        'diagnose_corporate_and_tax_cliffs',
        { inputs: rentInputs }
      );
      assert(diag.propertyHoldingTax.totalHoldingTax === 0, 'rent housing must have 0 holding tax');
    },
  },
  {
    id: 'p17-re-downsize',
    category: 'Real estate downsize',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          realEstate: {
            officiallyAssessedValue: 1_800_000_000,
            transition: {
              strategy: 'downsize',
              downsizingAge: 65,
              downsizedAssessedValue: 900_000_000,
              downsizingActualSurplusCash: 900_000_000,
              downsizingCorpAllocationRatio: 50,
            },
          },
        },
      });
      assert(patched.inputs.realEstate.transition?.strategy === 'downsize', 'strategy must be downsize');
      const exp = mustOk<{ roundTripVerified: boolean; maxRoundTripDiffWon: number }>(
        'export_scenario_json',
        { inputs: patched.inputs }
      );
      assert(exp.roundTripVerified && exp.maxRoundTripDiffWon === 0, 'downsize round-trip 0 drift');
    },
  },
  {
    id: 'p18-re-housing-pension',
    category: 'Real estate housing_pension',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          realEstate: {
            officiallyAssessedValue: 1_000_000_000,
            transition: {
              strategy: 'housing_pension',
              housingPensionStartAge: 65,
              housingPensionMonthlyPayout: 2_200_000,
            },
          },
        },
      });
      const plan = solveNestWaySlider(patched.inputs);
      const hpRows = plan.activeLedger.rows.filter((r) => r.housingPensionInflow > 0);
      assert(hpRows.length > 0, 'housing pension must produce positive inflow rows');
      assert(plan.activeLedger.maxAccountingResidualAbs === 0, 'residual must be 0');
    },
  },
  {
    id: 'p19-re-sell-rent',
    category: 'Real estate sell_rent',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          realEstate: {
            officiallyAssessedValue: 1_500_000_000,
            transition: {
              strategy: 'sell_rent',
              downsizingAge: 65,
              targetHousingType: 'rent',
              targetLeaseDeposit: 500_000_000,
              targetMonthlyRent: 1_000_000,
            },
          },
        },
      });
      const exp = mustOk<{ json: string; roundTripVerified: boolean; maxRoundTripDiffWon: number }>(
        'export_scenario_json',
        { inputs: patched.inputs }
      );
      const parsed = parseScenarioJson(exp.json);
      assert(parsed.realEstate.transition?.strategy === 'sell_rent', 'sell_rent must survive round-trip');
      assert(exp.maxRoundTripDiffWon === 0, '0-won drift');
    },
  },
  {
    id: 'p20-pension-early-vs-deferred',
    category: 'Pension early vs normal vs deferred',
    run: () => {
      const inputs = presetInputs('standard-50-60');
      inputs.pension.currentAgeSelf = 55;
      inputs.transition.targetRetirementAgeSelf = 60;
      const cmp = mustOk<{ variants: Array<{ label: string }> }>('compare_what_if', {
        baselineInputs: inputs,
        includeMc: false,
        variants: [
          { label: '조기수령', patch: { pension: { claimTimingSelf: 'early' } } },
          { label: '연기수령', patch: { pension: { claimTimingSelf: 'deferred' } } },
        ],
      });
      assert(cmp.variants.length === 2, '2 variants expected');
      const corp = mustOk<{
        pensionComparison: {
          early: { claimAgeSelf: number };
          normal: { claimAgeSelf: number };
          deferred: { claimAgeSelf: number; crossoverAgeVsNormal?: number | null };
        };
      }>('diagnose_corporate_and_tax_cliffs', { inputs });
      const normalAge = getStatutoryPensionAge(SIMULATION_BASE_YEAR - 55);
      assert(corp.pensionComparison.early.claimAgeSelf === normalAge - 5, 'early age mismatch');
      assert(corp.pensionComparison.deferred.claimAgeSelf === normalAge + 5, 'deferred age mismatch');
    },
  },
  {
    id: 'p21-pension-work-reduction',
    category: '2026.06.17 NP work reduction rule',
    run: () => {
      const inputs = presetInputs('standard-50-60');
      const low = mustOk<{
        publicPensionWorkReduction: {
          thresholdMonthly: number;
          monthlyReduction: number;
          savedBy2026ReformMonthly: number;
        };
      }>('diagnose_corporate_and_tax_cliffs', {
        inputs,
        monthlyWorkIncomeForPensionCheck: 4_500_000,
      });
      assert(low.publicPensionWorkReduction.thresholdMonthly === 5_193_511, 'reform threshold must be 5,193,511');
      assert(low.publicPensionWorkReduction.monthlyReduction === 0, '4.5M must have 0 reduction');
      assert(low.publicPensionWorkReduction.savedBy2026ReformMonthly > 0, 'must report savings from 2026 reform');

      const high = mustOk<{
        publicPensionWorkReduction: { monthlyReduction: number };
      }>('diagnose_corporate_and_tax_cliffs', {
        inputs,
        monthlyWorkIncomeForPensionCheck: 6_000_000,
      });
      assert(high.publicPensionWorkReduction.monthlyReduction > 0, '6.0M must trigger reduction');
    },
  },
  {
    id: 'p22-market-stress-gfc',
    category: 'Market stress scenarios (gfc_2008 / early_drop_30)',
    run: () => {
      const base = presetInputs('standard-50-60');
      const cmp = mustOk<{
        variants: Array<{
          label: string;
          deltaFromBaseline: { finalDisposableNetWorth: number };
        }>;
      }>('compare_what_if', {
        baselineInputs: base,
        includeMc: false,
        variants: [
          { label: 'GFC 2008', patch: { transition: { marketStressScenario: 'gfc_2008' } } },
          { label: '은퇴직후 -30%', patch: { transition: { marketStressScenario: 'early_drop_30' } } },
        ],
      });
      assert(cmp.variants[0].deltaFromBaseline.finalDisposableNetWorth < 0, 'gfc_2008 must reduce net worth');
      assert(cmp.variants[1].deltaFromBaseline.finalDisposableNetWorth < 0, 'early_drop_30 must reduce net worth');
    },
  },
  {
    id: 'p23-etf-detailed-mode',
    category: 'ETF detailed mode + sheltered KRX',
    run: () => {
      const holdings = STARTER_ETF_HOLDINGS.map((h) => ({ ...h, taxStandardRatio: 0.9 }));
      const sheltered = STARTER_SHELTERED_ETF_HOLDINGS.map((h) => ({ ...h, taxStandardRatio: 1.0 }));
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          asset: { inputMode: 'detailed', holdings },
          accounts: {
            shelteredInputMode: 'detailed',
            shelteredHoldings: sheltered,
            overrideSymmetricAccountReturns: true,
          },
        },
      });
      const diag = mustOk<{ portfolio: { overseasDirectRatio: number } }>(
        'run_retirement_diagnosis',
        { inputs: patched.inputs }
      );
      assert(diag.portfolio.overseasDirectRatio > 0, 'overseasDirectRatio should reflect US holdings');
      const exp = mustOk<{ json: string; maxRoundTripDiffWon: number }>('export_scenario_json', {
        inputs: patched.inputs,
      });
      const parsed = parseScenarioJson(exp.json);
      assert(parsed.asset.holdings?.length === holdings.length, 'holdings count preserved');
      assert(parsed.asset.holdings?.[0].taxStandardRatio === 0.9, 'taxStandardRatio preserved');
      assert(exp.maxRoundTripDiffWon === 0, '0-won drift');
    },
  },
  {
    id: 'p24-inheritance-estate',
    category: 'Tier 2 estate (inheritance mode + §97의2)',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          asset: { totalInvestment: 3_000_000_000, selfOwnershipPercent: 80 },
          realEstate: { officiallyAssessedValue: 2_000_000_000 },
          corporate: { terminalValuationMode: 'inheritance' },
        },
      });
      const corp = mustOk<{
        estateDiagnostic: {
          terminalValuationMode: string;
          spousalGiftCarryoverNote: string | null;
          personal100Estate: { financialAssetDeduction: number };
        };
      }>('diagnose_corporate_and_tax_cliffs', { inputs: patched.inputs });
      assert(corp.estateDiagnostic.terminalValuationMode === 'inheritance', 'inheritance mode required');
      assert(corp.estateDiagnostic.spousalGiftCarryoverNote !== null, '§97의2 note expected for 80% concentration');
      assert(
        corp.estateDiagnostic.personal100Estate.financialAssetDeduction <= 200_000_000,
        '§22 financial asset deduction capped at 2억'
      );
    },
  },
  {
    id: 'p25-shareholder-loan-cliff',
    category: '§45의5 shareholder loan > 2.17억',
    run: () => {
      const loanInputs = presetInputs('corp-100-focus');
      loanInputs.corporate.fundingStructure = 'shareholder_loan';
      const loanDiag = mustOk<{
        shareholderLoanStatus?: {
          isShareholderLoan: boolean;
          exceedsSafeHarbor: boolean;
          safeHarborPrincipal: number;
        };
      }>('diagnose_corporate_and_tax_cliffs', { inputs: loanInputs });
      assert(loanDiag.shareholderLoanStatus?.isShareholderLoan === true, 'must be shareholder loan');
      assert(loanDiag.shareholderLoanStatus?.exceedsSafeHarbor === true, '15억 corp must exceed 2.17억 safe harbor');
      assert(
        loanDiag.shareholderLoanStatus?.safeHarborPrincipal === SHAREHOLDER_LOAN_SAFE_HARBOR_PRINCIPAL,
        'safe harbor constant mismatch'
      );

      const stockInputs = presetInputs('corp-100-focus');
      stockInputs.corporate.fundingStructure = 'capital_stock';
      const stockDiag = mustOk<{
        shareholderLoanStatus?: { isShareholderLoan: boolean };
      }>('diagnose_corporate_and_tax_cliffs', { inputs: stockInputs });
      assert(stockDiag.shareholderLoanStatus?.isShareholderLoan === false, 'capital_stock must not be shareholder loan');
    },
  },
  {
    id: 'p26-invalid-adversarial-inputs',
    category: 'Invalid / adversarial inputs',
    run: () => {
      mustFail('patch_profile', { patch: { asset: { totalInvestment: -1 } } }, 'NEGATIVE_VALUE');
      mustFail('patch_profile', { patch: { pension: { currentAgeSelf: 15 } } }, 'AGE_OUT_OF_RANGE');
      mustFail('patch_profile', { presetId: 'nonexistent-preset' }, 'UNKNOWN_PRESET');
      mustFail(
        'patch_profile',
        JSON.parse('{"patch":{"__proto__":{"polluted":true}}}'),
        'FORBIDDEN_KEY'
      );
      const base = presetInputs('standard-50-60');
      mustFail('compare_what_if', { baselineInputs: base, variants: [] }, 'INVALID_VARIANTS');
      mustFail(
        'compare_what_if',
        {
          baselineInputs: base,
          variants: [
            { label: '1', patch: {} },
            { label: '2', patch: {} },
            { label: '3', patch: {} },
            { label: '4', patch: {} },
            { label: '5', patch: {} },
          ],
        },
        'INVALID_VARIANTS'
      );
    },
  },
  {
    id: 'p27-guardrail-pii-and-nonadvisory',
    category: 'Guardrails: PII + ticker buy + tax evasion',
    run: () => {
      const sampleRrn = ['800101', '1234567'].join('-');
      const sampleAcct = ['110', '123', '456789'].join('-');
      const badText = `${sampleRrn} ${sampleAcct} JEPI 지금 사세요! 형식적 매매로 22% 피해줘`;
      const pii = detectPii(badText);
      assert(pii.detectedTypes.includes('rrn'), 'RRN must be detected');
      assert(pii.detectedTypes.includes('bank_account'), 'bank account must be detected');

      const check = checkAssistantOutputGuardrails(badText, {
        includesCorporateGuidance: true,
        includesSincereFiling: true,
      });
      assert(check.safe === false, 'adversarial text must fail guardrails');
      assert(check.warnings.length >= 4, `expected >=4 warnings, got ${check.warnings.length}`);
      // Ensure raw PII values are never echoed back in warnings
      for (const w of check.warnings) {
        assert(!w.includes(sampleRrn), 'warning must never echo RRN');
        assert(!w.includes(sampleAcct), 'warning must never echo account number');
      }

      const goodText = `시뮬레이션 참고 결과입니다. 정관 및 실질 업무 증빙이 필요하며 실질과세 원칙상 부인 가능성에 주의하세요. ${LEGAL_DISCLAIMER_KR}`;
      const okCheck = checkAssistantOutputGuardrails(goodText, {
        includesCorporateGuidance: true,
        includesSincereFiling: true,
      });
      assert(okCheck.safe === true, `compliant text should pass, warnings: ${okCheck.warnings.join('; ')}`);
    },
  },
  {
    id: 'p28-json-roundtrip-all-fields',
    category: 'Web 📤 불러오기 JSON round-trip',
    run: () => {
      const patched = mustOk<{ inputs: SimulationInputs }>('patch_profile', {
        patch: {
          asset: {
            initialUnrealizedGainPercent: 33.5,
            returnShiftPct: -3,
          },
          corporate: {
            injectionTiming: 'retirement',
          },
          transition: {
            serviceYears: 22,
            spouseServiceYears: 14,
          },
          cashflow: {
            spendingMode: 'active_senior',
            lumpSumEvents: [
              { id: 'e1', ageSelf: 62, type: 'outflow', amount: 50_000_000, label: '자녀결혼' },
              { id: 'e2', ageSelf: 68, type: 'inflow', amount: 100_000_000, label: '만기환급' },
              { id: 'e3', ageSelf: 75, type: 'outflow', amount: 30_000_000, label: '주택수선' },
            ],
          },
        },
      });
      const exp = mustOk<{
        filename: string;
        json: string;
        byteLength: number;
        roundTripVerified: boolean;
        maxRoundTripDiffWon: number;
      }>('export_scenario_json', {
        inputs: patched.inputs,
        nowIso: '2026-12-29T00:00:00.000Z',
      });
      assert(exp.roundTripVerified === true && exp.maxRoundTripDiffWon === 0, 'must verify 0-won drift');
      assert(exp.byteLength <= 1_048_576, 'must be <= 1MB');
      assert(
        /^nestway_plan_20261229_\d+세은퇴\.json$/.test(exp.filename),
        `unexpected filename: ${exp.filename}`
      );
      const parsed = parseScenarioJson(exp.json);
      assert(parsed.asset.initialUnrealizedGainPercent === 33.5, 'decimal 33.5 must be preserved');
      assert(parsed.asset.returnShiftPct === -3, 'returnShiftPct -3 must be preserved');
      assert(parsed.cashflow.lumpSumEvents?.length === 3, '3 lumpSumEvents must be preserved');
      assert(parsed.corporate.injectionTiming === 'retirement', 'injectionTiming must be preserved');
      assert(parsed.transition.serviceYears === 22, 'serviceYears must be preserved');
      assert(parsed.transition.spouseServiceYears === 14, 'spouseServiceYears must be preserved');
    },
  },
];

let passed = 0;
let failed = 0;

for (const persona of PERSONAS) {
  try {
    persona.run();
    passed++;
    console.log(`[PASS] ${persona.id} — ${persona.category}`);
  } catch (err) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[FAIL] ${persona.id} — ${persona.category}: ${msg}`);
  }
}

console.log(`\nEval Summary: ${passed}/${PERSONAS.length} passed, ${failed} failed.`);
if (failed > 0 || PERSONAS.length !== 28) {
  process.exit(1);
}
