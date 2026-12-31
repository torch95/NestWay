import {
  DEFAULT_ACTIVE_SENIOR_CONFIG,
  DEFAULT_SIMULATION_INPUTS,
  type EtfHolding,
  type SimulationInputs,
  calculateCurrentShelteredTotal,
  defineInputs,
  rebalanceHoldingsToTotal,
} from '@nestway/engine';
import type { DeepPartial, ToolError } from './types';

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const MAX_HOLDINGS_COUNT = 50;
export const MAX_LUMP_SUM_EVENTS = 5;

const SECTION_KEYS: readonly (keyof SimulationInputs)[] = [
  'asset',
  'realEstate',
  'cashflow',
  'corporate',
  'pension',
  'accounts',
  'transition',
  'hybrid',
];

const ENUM_SETS: Record<string, ReadonlySet<string>> = {
  inputMode: new Set(['macro', 'detailed']),
  shelteredInputMode: new Set(['macro', 'detailed']),
  housingType: new Set(['own', 'rent']),
  targetHousingType: new Set(['own', 'rent']),
  ownership: new Set(['single', 'joint']),
  strategy: new Set(['keep', 'downsize', 'housing_pension', 'sell_rent']),
  spendingMode: new Set(['flat', 'active_senior']),
  taxType: new Set(['transparent', 'normal']),
  taxRecognitionMode: new Set(['yearly', 'realized']),
  liquidationTaxMode: new Set(['simple_gross', 'capital_return_exempt']),
  injectionTiming: new Set(['now', 'retirement']),
  exitStrategy: new Set([
    'lump_sum_liquidation',
    'phased_dividend_reduction',
    'family_share_transfer',
  ]),
  fundingStructure: new Set(['shareholder_loan', 'capital_stock']),
  terminalValuationMode: new Set(['liquidation', 'inheritance']),
  claimTimingSelf: new Set(['early', 'normal', 'deferred']),
  claimTimingSpouse: new Set(['early', 'normal', 'deferred']),
  selfSeveranceType: new Set(['pension', 'severance_pay']),
  spouseSeveranceType: new Set(['pension', 'severance_pay']),
  viewMode: new Set(['nominal', 'real']),
  marketStressScenario: new Set([
    'none',
    'early_drop_20',
    'early_drop_30',
    'dotcom_crash',
    'gfc_2008',
    'stagflation',
  ]),
  market: new Set(['KRX', 'US']),
  dividendCycle: new Set(['Monthly', 'Quarterly', 'Annual', 'None']),
  productType: new Set(['overseas_direct', 'domestic_listed', 'covered_call', 'other']),
  type: new Set(['inflow', 'outflow']),
};

// Numeric fields that may legitimately be negative (return shifts & MC paths).
const SIGNED_NUMERIC_FIELDS: ReadonlySet<string> = new Set([
  'returnShiftPct',
  'returnPathPct',
]);

const AGE_FIELDS: ReadonlySet<string> = new Set([
  'currentAgeSelf',
  'currentAgeSpouse',
  'targetRetirementAgeSelf',
]);

const PERCENT_100_FIELDS: ReadonlySet<string> = new Set([
  'growthEtfRatio',
  'dividendEtfRatio',
  'overseasEtfRatio',
  'selfOwnershipPercent',
  'personalRatio',
  'corporateRatio',
  'fairMarketValueRatio',
  'downsizingCorpAllocationRatio',
]);

const HOLDING_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'ticker',
  'name',
  'market',
  'amount',
  'ratio',
  'category',
  'expenseRatio',
  'actualExpenseRatio',
  'dividendYield',
  'dividendCycle',
  'expectedGrowthRate',
  'productType',
  'taxStandardRatio',
]);

const LUMP_SUM_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'id',
  'ageSelf',
  'type',
  'amount',
  'label',
]);

const REAL_ESTATE_TRANSITION_KEYS: ReadonlySet<string> = new Set([
  'strategy',
  'downsizingAge',
  'downsizedAssessedValue',
  'downsizingActualSurplusCash',
  'downsizingCorpAllocationRatio',
  'targetHousingType',
  'targetLeaseDeposit',
  'targetMonthlyRent',
  'housingPensionStartAge',
  'housingPensionMonthlyPayout',
  'monthlyRentExpense',
]);

const ACTIVE_SENIOR_KEYS: ReadonlySet<string> = new Set([
  'spendingMode',
  'activeSeniorDelta',
  'activeAgeEnd',
  'stableAgeEnd',
  'applyCareShock',
  'careShockMonthlyExpense',
]);

const SECTION_ALLOWED_KEYS: Record<keyof SimulationInputs, ReadonlySet<string>> = {
  asset: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.asset),
    'selfOwnershipPercent',
    'initialUnrealizedGainPercent',
    'returnShiftPct',
    'returnPathPct',
  ]),
  realEstate: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.realEstate),
    'housingType',
    'leaseDeposit',
    'monthlyRent',
    'apply2024HealthReform',
    'includePropertyTax',
    'indexAssessedValueToInflation',
    'hasDependentSponsor',
    'transition',
  ]),
  cashflow: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.cashflow),
    'spendingMode',
    'activeSeniorConfig',
    'lumpSumEvents',
  ]),
  corporate: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.corporate),
    'executiveSalaryMonthly',
    'indexMaintenanceFeeToInflation',
    'liquidationTaxMode',
    'usePrecisionSolver',
    'injectionTiming',
    'exitStrategy',
    'phasedExitDurationYears',
    'fundingStructure',
    'terminalValuationMode',
  ]),
  pension: new Set([...Object.keys(DEFAULT_SIMULATION_INPUTS.pension), 'hasSpouse']),
  accounts: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.accounts),
    'selfSeveranceType',
    'selfRetirementTransferToIrp',
    'spouseSeveranceType',
    'spouseRetirementTransferToIrp',
    'irpExpectedReturnRate',
    'overrideSymmetricAccountReturns',
    'shelteredInputMode',
    'shelteredHoldings',
    'applyIrpRiskAssetCap',
  ]),
  transition: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.transition),
    'spouseExpectedSeverancePay',
    'serviceYears',
    'spouseServiceYears',
  ]),
  hybrid: new Set([
    ...Object.keys(DEFAULT_SIMULATION_INPUTS.hybrid),
    'useAutoOptimalRatio',
  ]),
};

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export const MAX_JSON_DEPTH = 32;

/**
 * Iteratively checks whether a JSON-like value exceeds maxDepth nesting levels
 * without risking call-stack overflow on deeply nested adversarial payloads.
 */
export function exceedsJsonDepth(value: unknown, maxDepth = MAX_JSON_DEPTH): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const seen = new WeakSet<object>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (typeof cur.value !== 'object' || cur.value === null) continue;
    if (cur.depth > maxDepth) return true;
    if (seen.has(cur.value)) continue;
    seen.add(cur.value);
    if (Array.isArray(cur.value)) {
      for (let i = cur.value.length - 1; i >= 0; i--) {
        const item = cur.value[i];
        if (typeof item === 'object' && item !== null) {
          stack.push({ value: item, depth: cur.depth + 1 });
        }
      }
    } else if (isPlainObject(cur.value)) {
      const keys = Object.getOwnPropertyNames(cur.value);
      for (let i = keys.length - 1; i >= 0; i--) {
        const next = cur.value[keys[i]];
        if (typeof next === 'object' && next !== null) {
          stack.push({ value: next, depth: cur.depth + 1 });
        }
      }
    }
  }
  return false;
}

/**
 * Iteratively detects prototype-pollution keys (__proto__, constructor, prototype)
 * including own enumerable properties created by JSON.parse.
 * Guarded by MAX_JSON_DEPTH to avoid stack overflow or runaway traversal.
 */
export function findForbiddenKey(
  value: unknown,
  path = '$',
  seen: WeakSet<object> = new WeakSet()
): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const stack: Array<{ value: unknown; path: string; depth: number }> = [
    { value, path, depth: 0 },
  ];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (typeof cur.value !== 'object' || cur.value === null) continue;
    if (cur.depth > MAX_JSON_DEPTH) continue;
    if (seen.has(cur.value)) continue;
    seen.add(cur.value);
    if (Array.isArray(cur.value)) {
      for (let i = cur.value.length - 1; i >= 0; i--) {
        const item = cur.value[i];
        if (typeof item === 'object' && item !== null) {
          stack.push({ value: item, path: `${cur.path}[${i}]`, depth: cur.depth + 1 });
        }
      }
      continue;
    }
    if (isPlainObject(cur.value)) {
      const keys = Object.getOwnPropertyNames(cur.value);
      for (let i = 0; i < keys.length; i++) {
        if (FORBIDDEN_KEYS.has(keys[i])) {
          return `${cur.path}.${keys[i]}`;
        }
      }
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        const next = cur.value[key];
        if (typeof next === 'object' && next !== null) {
          stack.push({ value: next, path: `${cur.path}.${key}`, depth: cur.depth + 1 });
        }
      }
    }
  }
  return null;
}

export class ValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ValidationError';
  }
}

type ExpectedScalarType = 'number' | 'boolean' | 'string' | 'number[]';

function collectScalarTypes(
  obj: Record<string, unknown>,
  out: Record<string, ExpectedScalarType>
): void {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (k === 'returnPathPct') {
        out[k] = 'number[]';
      }
      continue;
    }
    const t = typeof v;
    if (t === 'number' || t === 'boolean' || t === 'string') {
      out[k] = t;
    } else if (t === 'object') {
      collectScalarTypes(v as Record<string, unknown>, out);
    }
  }
}

const EXPECTED_FIELD_TYPES: Record<string, ExpectedScalarType> = {};
collectScalarTypes(
  DEFAULT_SIMULATION_INPUTS as unknown as Record<string, unknown>,
  EXPECTED_FIELD_TYPES
);
collectScalarTypes(
  DEFAULT_ACTIVE_SENIOR_CONFIG as unknown as Record<string, unknown>,
  EXPECTED_FIELD_TYPES
);
// Optional fields and array-item fields not present as scalars on DEFAULT_SIMULATION_INPUTS
Object.assign(EXPECTED_FIELD_TYPES, {
  returnShiftPct: 'number',
  returnPathPct: 'number[]',
  injectionTiming: 'string',
  serviceYears: 'number',
  spouseServiceYears: 'number',
  // EtfHolding fields
  ticker: 'string',
  name: 'string',
  market: 'string',
  amount: 'number',
  ratio: 'number',
  category: 'string',
  expenseRatio: 'number',
  actualExpenseRatio: 'number',
  dividendYield: 'number',
  dividendCycle: 'string',
  expectedGrowthRate: 'number',
  productType: 'string',
  taxStandardRatio: 'number',
  // LumpSumCashflowEvent fields
  id: 'string',
  ageSelf: 'number',
  type: 'string',
  label: 'string',
} satisfies Record<string, ExpectedScalarType>);

function assertFiniteNumber(val: unknown, fieldPath: string): number {
  if (typeof val !== 'number') {
    throw new ValidationError('INVALID_TYPE', `${fieldPath}: 숫자여야 합니다.`);
  }
  if (!Number.isFinite(val)) {
    throw new ValidationError('INVALID_NUMBER', `${fieldPath}: 유한한 숫자여야 합니다.`);
  }
  return val;
}

const SECONDARY_AGE_FIELDS: ReadonlySet<string> = new Set([
  'downsizingAge',
  'housingPensionStartAge',
  'ageSelf',
  'activeAgeEnd',
  'stableAgeEnd',
  'selfPersonalPensionStartAge',
  'spousePersonalPensionStartAge',
  'selfRetirementPensionStartAge',
  'spouseRetirementPensionStartAge',
]);

function validateScalarField(key: string, val: unknown, path: string): void {
  if (val === undefined) return;

  const expectedType = EXPECTED_FIELD_TYPES[key];
  if (!expectedType) {
    throw new ValidationError('INVALID_TYPE', `${path}: 스키마에 정의되지 않은 필드입니다.`);
  }

  if (expectedType === 'number[]') {
    if (!Array.isArray(val)) {
      throw new ValidationError('INVALID_TYPE', `${path}: 배열이어야 합니다.`);
    }
    for (let i = 0; i < val.length; i++) {
      assertFiniteNumber(val[i], `${path}[${i}]`);
    }
    return;
  }

  if (expectedType === 'boolean') {
    if (typeof val !== 'boolean') {
      throw new ValidationError('INVALID_TYPE', `${path}: 불리언(true/false)이어야 합니다.`);
    }
    return;
  }

  if (expectedType === 'string') {
    if (typeof val !== 'string') {
      throw new ValidationError('INVALID_TYPE', `${path}: 문자열이어야 합니다.`);
    }
    const allowed = ENUM_SETS[key];
    if (allowed && !allowed.has(val)) {
      throw new ValidationError(
        'INVALID_ENUM',
        `${path}: 허용되지 않는 값 "${val}" 입니다 (허용: ${Array.from(allowed).join(', ')}).`
      );
    }
    return;
  }

  // expectedType === 'number'
  const n = assertFiniteNumber(val, path);

  if (key === 'executiveCount') {
    if (n !== 1 && n !== 2) {
      throw new ValidationError('INVALID_ENUM', `${path}: 임원 수는 1 또는 2만 허용됩니다.`);
    }
    return;
  }

  if (AGE_FIELDS.has(key)) {
    if (!Number.isInteger(n)) {
      throw new ValidationError('INVALID_INTEGER', `${path}: 연령은 정수여야 합니다.`);
    }
    if (n < 20 || n > 99) {
      throw new ValidationError('AGE_OUT_OF_RANGE', `${path}: 연령은 20~99세 범위여야 합니다.`);
    }
    return;
  }

  if (SECONDARY_AGE_FIELDS.has(key)) {
    if (!Number.isInteger(n)) {
      throw new ValidationError('INVALID_INTEGER', `${path}: 연령은 정수여야 합니다.`);
    }
    if (n < 20 || n > 100) {
      throw new ValidationError('AGE_OUT_OF_RANGE', `${path}: 연령은 20~100세 범위여야 합니다.`);
    }
    return;
  }

  if (key === 'initialUnrealizedGainPercent') {
    if (n < 0 || n > 90) {
      throw new ValidationError(
        'OUT_OF_RANGE',
        `${path}: 미실현 평가차익 비중은 0~90% 범위여야 합니다.`
      );
    }
    return;
  }

  if (key === 'taxStandardRatio') {
    if (n < 0 || n > 1) {
      throw new ValidationError(
        'OUT_OF_RANGE',
        `${path}: 과세표준비율은 0~1 범위여야 합니다.`
      );
    }
    return;
  }

  if (PERCENT_100_FIELDS.has(key)) {
    if (n < 0 || n > 100) {
      throw new ValidationError(
        'OUT_OF_RANGE',
        `${path}: 비율은 0~100 범위여야 합니다.`
      );
    }
    return;
  }

  if (!SIGNED_NUMERIC_FIELDS.has(key) && n < 0) {
    throw new ValidationError(
      'NEGATIVE_VALUE',
      `${path}: 음수 값은 허용되지 않습니다 (${n}).`
    );
  }
}

function validateHolding(item: unknown, path: string): EtfHolding {
  if (!isPlainObject(item)) {
    throw new ValidationError('INVALID_HOLDING', `${path}: 객체 형식이어야 합니다.`);
  }
  for (const key of Object.keys(item)) {
    if (!HOLDING_ALLOWED_KEYS.has(key)) {
      throw new ValidationError('UNKNOWN_FIELD', `${path}.${key}: 허용되지 않는 보유종목 필드입니다.`);
    }
    validateScalarField(key, item[key], `${path}.${key}`);
  }
  if (typeof item.ticker !== 'string' || item.ticker.trim().length === 0) {
    throw new ValidationError('INVALID_HOLDING', `${path}.ticker: 비어있지 않은 문자열이어야 합니다.`);
  }
  return item as unknown as EtfHolding;
}

function validateLumpSumEvent(item: unknown, path: string): void {
  if (!isPlainObject(item)) {
    throw new ValidationError('INVALID_EVENT', `${path}: 객체 형식이어야 합니다.`);
  }
  for (const key of Object.keys(item)) {
    if (!LUMP_SUM_ALLOWED_KEYS.has(key)) {
      throw new ValidationError('UNKNOWN_FIELD', `${path}.${key}: 허용되지 않는 일시 현금흐름 필드입니다.`);
    }
    validateScalarField(key, item[key], `${path}.${key}`);
  }
  if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0) {
    throw new ValidationError('NEGATIVE_VALUE', `${path}.amount: 0 이상의 유한한 숫자여야 합니다.`);
  }
}

export interface MergePatchResult {
  inputs: SimulationInputs;
  changedFields: string[];
  warnings: string[];
}

function cleanSpouseFields(
  inputs: SimulationInputs,
  warnings: string[]
): SimulationInputs {
  if (inputs.pension.hasSpouse !== false) return inputs;
  const residual: string[] = [];
  const next = structuredClone(inputs);

  if (next.pension.expectedMonthlyPensionSpouse > 0) {
    residual.push('pension.expectedMonthlyPensionSpouse');
    next.pension.expectedMonthlyPensionSpouse = 0;
  }
  if (next.accounts.spouseIsaBalance > 0) {
    residual.push('accounts.spouseIsaBalance');
    next.accounts.spouseIsaBalance = 0;
  }
  if (next.accounts.spouseIsaAnnualAddition > 0) {
    residual.push('accounts.spouseIsaAnnualAddition');
    next.accounts.spouseIsaAnnualAddition = 0;
  }
  if (next.accounts.spousePersonalPensionBalance > 0) {
    residual.push('accounts.spousePersonalPensionBalance');
    next.accounts.spousePersonalPensionBalance = 0;
  }
  if (next.accounts.spousePersonalPensionAnnualAddition > 0) {
    residual.push('accounts.spousePersonalPensionAnnualAddition');
    next.accounts.spousePersonalPensionAnnualAddition = 0;
  }
  if (next.accounts.spouseRetirementPensionBalance > 0) {
    residual.push('accounts.spouseRetirementPensionBalance');
    next.accounts.spouseRetirementPensionBalance = 0;
  }
  if ((next.transition.spouseExpectedSeverancePay ?? 0) > 0) {
    residual.push('transition.spouseExpectedSeverancePay');
    next.transition.spouseExpectedSeverancePay = 0;
  }
  if (next.corporate.executiveCount === 2) {
    residual.push('corporate.executiveCount');
    next.corporate.executiveCount = 1;
  }
  if (next.realEstate.ownership === 'joint') {
    residual.push('realEstate.ownership');
    next.realEstate.ownership = 'single';
  }
  if (residual.length > 0) {
    warnings.push(
      `hasSpouse=false 적용에 따라 배우자 잔여 항목(${residual.join(', ')})을 0/단독 기준으로 정리했습니다.`
    );
  }
  return next;
}

/**
 * Validates a full SimulationInputs-like object strictly at the tool trust boundary.
 */
export function validateSimulationInputs(raw: unknown): SimulationInputs {
  const forbidden = findForbiddenKey(raw);
  if (forbidden) {
    throw new ValidationError('FORBIDDEN_KEY', `금지된 키(${forbidden})가 감지되었습니다.`);
  }
  if (!isPlainObject(raw)) {
    throw new ValidationError('INVALID_INPUTS', 'inputs는 객체 형식이어야 합니다.');
  }
  if (Object.keys(raw).filter((k) => raw[k] !== undefined).length === 0) {
    throw new ValidationError(
      'EMPTY_INPUTS',
      'inputs는 최소 1개 이상의 유효한 섹션을 포함해야 합니다.'
    );
  }
  const merged = validateAndMergePatch(DEFAULT_SIMULATION_INPUTS, raw);
  const hasDefinedField = Object.values(raw).some(
    (sec) => isPlainObject(sec) && Object.values(sec).some((v) => v !== undefined)
  );
  if (!hasDefinedField) {
    throw new ValidationError(
      'EMPTY_INPUTS',
      'inputs는 최소 1개 이상의 유효한 섹션 필드를 포함해야 합니다.'
    );
  }
  return merged.inputs;
}

/**
 * Strictly validates a partial SimulationInputs patch and deep-merges it into base inputs.
 * Preserves decimal initialUnrealizedGainPercent (e.g., 33.5) without rounding.
 */
export function validateAndMergePatch(
  base: SimulationInputs,
  patch: unknown
): MergePatchResult {
  const forbidden = findForbiddenKey(patch);
  if (forbidden) {
    throw new ValidationError('FORBIDDEN_KEY', `금지된 키(${forbidden})가 감지되었습니다.`);
  }
  if (!isPlainObject(patch)) {
    throw new ValidationError('INVALID_PATCH', 'patch는 객체 형식이어야 합니다.');
  }

  const changedFields: string[] = [];
  const warnings: string[] = [];
  const baseClone = structuredClone(base);
  const nextPartial: Record<string, unknown> = {};

  for (const section of Object.keys(patch)) {
    if (!(SECTION_KEYS as readonly string[]).includes(section)) {
      throw new ValidationError(
        'UNKNOWN_SECTION',
        `알 수 없는 섹션 "${section}" 입니다.`
      );
    }
    const secKey = section as keyof SimulationInputs;
    const secVal = patch[section];
    if (secVal === undefined) continue;
    if (!isPlainObject(secVal)) {
      throw new ValidationError(
        'INVALID_SECTION',
        `${section}: 객체 형식이어야 합니다.`
      );
    }

    const allowedKeys = SECTION_ALLOWED_KEYS[secKey];
    const baseSec = baseClone[secKey] as unknown as Record<string, unknown>;
    const mergedSec: Record<string, unknown> = { ...baseSec };

    for (const field of Object.keys(secVal)) {
      if (!allowedKeys.has(field)) {
        throw new ValidationError(
          'UNKNOWN_FIELD',
          `${section}.${field}: 허용되지 않는 필드입니다.`
        );
      }
      const val = secVal[field];
      if (val === undefined) continue;
      const path = `${section}.${field}`;

      if (field === 'holdings' || field === 'shelteredHoldings') {
        if (!Array.isArray(val)) {
          throw new ValidationError('INVALID_TYPE', `${path}: 배열이어야 합니다.`);
        }
        if (val.length > MAX_HOLDINGS_COUNT) {
          throw new ValidationError(
            'TOO_MANY_HOLDINGS',
            `${path}: 최대 ${MAX_HOLDINGS_COUNT}개까지만 허용됩니다 (입력: ${val.length}).`
          );
        }
        mergedSec[field] = val.map((item, i) => validateHolding(item, `${path}[${i}]`));
        changedFields.push(path);
        continue;
      }

      if (field === 'lumpSumEvents') {
        if (!Array.isArray(val)) {
          throw new ValidationError('INVALID_TYPE', `${path}: 배열이어야 합니다.`);
        }
        if (val.length > MAX_LUMP_SUM_EVENTS) {
          throw new ValidationError(
            'TOO_MANY_EVENTS',
            `${path}: 최대 ${MAX_LUMP_SUM_EVENTS}건까지만 허용됩니다 (입력: ${val.length}).`
          );
        }
        val.forEach((ev, i) => validateLumpSumEvent(ev, `${path}[${i}]`));
        mergedSec[field] = val.map((ev) => ({ ...(ev as Record<string, unknown>) }));
        changedFields.push(path);
        continue;
      }

      if (field === 'transition' && secKey === 'realEstate') {
        if (!isPlainObject(val)) {
          throw new ValidationError('INVALID_TYPE', `${path}: 객체 형식이어야 합니다.`);
        }
        const baseTr = (baseSec.transition as Record<string, unknown>) || { strategy: 'keep' };
        const nextTr: Record<string, unknown> = { ...baseTr };
        for (const tk of Object.keys(val)) {
          if (!REAL_ESTATE_TRANSITION_KEYS.has(tk)) {
            throw new ValidationError(
              'UNKNOWN_FIELD',
              `${path}.${tk}: 허용되지 않는 부동산 전환 필드입니다.`
            );
          }
          if (val[tk] === undefined) continue;
          validateScalarField(tk, val[tk], `${path}.${tk}`);
          nextTr[tk] = val[tk];
          changedFields.push(`${path}.${tk}`);
        }
        mergedSec[field] = nextTr;
        continue;
      }

      if (field === 'activeSeniorConfig' && secKey === 'cashflow') {
        if (!isPlainObject(val)) {
          throw new ValidationError('INVALID_TYPE', `${path}: 객체 형식이어야 합니다.`);
        }
        const baseAs = (baseSec.activeSeniorConfig as Record<string, unknown>) || {
          ...DEFAULT_ACTIVE_SENIOR_CONFIG,
        };
        const nextAs: Record<string, unknown> = { ...baseAs };
        for (const ak of Object.keys(val)) {
          if (!ACTIVE_SENIOR_KEYS.has(ak)) {
            throw new ValidationError(
              'UNKNOWN_FIELD',
              `${path}.${ak}: 허용되지 않는 활동기 설정 필드입니다.`
            );
          }
          if (val[ak] === undefined) continue;
          validateScalarField(ak, val[ak], `${path}.${ak}`);
          nextAs[ak] = val[ak];
          changedFields.push(`${path}.${ak}`);
        }
        mergedSec[field] = nextAs;
        continue;
      }

      validateScalarField(field, val, path);
      // Preserve decimal initialUnrealizedGainPercent without rounding.
      mergedSec[field] = val;
      changedFields.push(path);
    }

    nextPartial[secKey] = mergedSec;
  }

  let normalized = defineInputs({
    ...baseClone,
    ...(nextPartial as DeepPartial<SimulationInputs>),
  } as Partial<SimulationInputs>);

  // Explicitly ensure initialUnrealizedGainPercent decimal precision isn't altered
  const rawGainPct = (patch.asset as Record<string, unknown> | undefined)?.initialUnrealizedGainPercent;
  if (typeof rawGainPct === 'number') {
    normalized.asset.initialUnrealizedGainPercent = rawGainPct;
  }

  normalized = cleanSpouseFields(normalized, warnings);

  if (normalized.transition.targetRetirementAgeSelf < normalized.pension.currentAgeSelf) {
    throw new ValidationError(
      'INVALID_RETIREMENT_AGE',
      `transition.targetRetirementAgeSelf(${normalized.transition.targetRetirementAgeSelf})는 pension.currentAgeSelf(${normalized.pension.currentAgeSelf}) 이상이어야 합니다.`
    );
  }

  // Guard hybrid ratio consistency when manually specified
  if (isPlainObject(patch.hybrid)) {
    const h = patch.hybrid;
    if (typeof h.personalRatio === 'number' && typeof h.corporateRatio === 'number') {
      if (Math.abs(h.personalRatio + h.corporateRatio - 100) > 1e-6) {
        throw new ValidationError(
          'INVALID_HYBRID_RATIO',
          `hybrid.personalRatio(${h.personalRatio}) + hybrid.corporateRatio(${h.corporateRatio})는 100이어야 합니다.`
        );
      }
    } else if (typeof h.personalRatio === 'number' && typeof h.corporateRatio !== 'number') {
      normalized.hybrid.corporateRatio = Math.max(0, 100 - h.personalRatio);
    } else if (typeof h.corporateRatio === 'number' && typeof h.personalRatio !== 'number') {
      normalized.hybrid.personalRatio = Math.max(0, 100 - h.corporateRatio);
    }
  }

  // Auto-rebalance ETF holdings proportionally when totals change without an explicit holdings array patch.
  const assetPatch = isPlainObject(patch.asset) ? patch.asset : null;
  if (
    assetPatch &&
    assetPatch.totalInvestment !== undefined &&
    assetPatch.holdings === undefined &&
    normalized.asset.holdings &&
    normalized.asset.holdings.length > 0
  ) {
    normalized.asset.holdings = rebalanceHoldingsToTotal(
      normalized.asset.holdings,
      normalized.asset.totalInvestment
    );
  }

  const accountsPatch = isPlainObject(patch.accounts) ? patch.accounts : null;
  const pensionPatch = isPlainObject(patch.pension) ? patch.pension : null;
  const shelteredBalanceTouched =
    Boolean(
      accountsPatch &&
        (accountsPatch.selfIsaBalance !== undefined ||
          accountsPatch.spouseIsaBalance !== undefined ||
          accountsPatch.selfPersonalPensionBalance !== undefined ||
          accountsPatch.spousePersonalPensionBalance !== undefined ||
          accountsPatch.selfRetirementPensionBalance !== undefined ||
          accountsPatch.spouseRetirementPensionBalance !== undefined)
    ) || Boolean(pensionPatch && pensionPatch.hasSpouse !== undefined);
  if (
    shelteredBalanceTouched &&
    (!accountsPatch || accountsPatch.shelteredHoldings === undefined) &&
    normalized.accounts.shelteredHoldings &&
    normalized.accounts.shelteredHoldings.length > 0
  ) {
    const shelteredTotal = calculateCurrentShelteredTotal(
      normalized.accounts,
      normalized.pension.hasSpouse ?? true
    );
    if (shelteredTotal > 0) {
      normalized.accounts.shelteredHoldings = rebalanceHoldingsToTotal(
        normalized.accounts.shelteredHoldings,
        shelteredTotal
      );
    }
  }

  return { inputs: normalized, changedFields, warnings };
}

export function toToolError(err: unknown): ToolError {
  if (err instanceof ValidationError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { code: 'EXECUTION_ERROR', message: err.message };
  }
  return { code: 'UNKNOWN_ERROR', message: String(err) };
}
