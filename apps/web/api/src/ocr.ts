// Memory-only OCR extraction pipeline.
// SECURITY INVARIANT: ZERO filesystem imports, ZERO temp files, imageBuffer.fill(0) in finally.
import {
  MAX_JSON_DEPTH,
  exceedsJsonDepth,
  findForbiddenKey,
  validateAndMergePatch,
} from '@nestway/agent';
import { DEFAULT_SIMULATION_INPUTS, type SimulationInputs } from '@nestway/engine';
import type { OcrProviderAdapter } from './providers';
import type { SelectedModelRoute } from './router';

export type AllowedOcrMime = 'image/png' | 'image/jpeg' | 'image/webp';

export const ALLOWED_OCR_MIMES: ReadonlySet<string> = new Set<AllowedOcrMime>([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

// Explicit allowlist of simulation fields relevant to National Pension & brokerage captures.
export const OCR_FIELD_ALLOWLIST: Record<string, ReadonlySet<string>> = {
  pension: new Set([
    'hasSpouse',
    'currentAgeSelf',
    'currentAgeSpouse',
    'expectedMonthlyPensionSelf',
    'expectedMonthlyPensionSpouse',
    'claimTimingSelf',
    'claimTimingSpouse',
  ]),
  asset: new Set([
    'totalInvestment',
    'growthEtfRatio',
    'dividendEtfRatio',
    'overseasEtfRatio',
    'holdings',
  ]),
  accounts: new Set([
    'selfIsaBalance',
    'spouseIsaBalance',
    'selfPersonalPensionBalance',
    'spousePersonalPensionBalance',
    'selfRetirementPensionBalance',
    'spouseRetirementPensionBalance',
  ]),
  transition: new Set([
    'targetRetirementAgeSelf',
    'expectedSeverancePay',
    'spouseExpectedSeverancePay',
    'preRetirementMonthlySavings',
    'serviceYears',
    'spouseServiceYears',
  ]),
  cashflow: new Set(['targetNetMonthlyLivingExpense', 'monthlyFixedExpense']),
  realEstate: new Set([
    'housingType',
    'officiallyAssessedValue',
    'leaseDeposit',
    'monthlyRent',
    'ownership',
  ]),
  corporate: new Set(['executiveCount', 'executiveSalaryMonthly', 'annualFixedMaintenanceFee']),
};

export interface OcrHttpError extends Error {
  status: 400 | 413 | 415 | 502;
  code: string;
}

function makeOcrError(status: OcrHttpError['status'], code: string, message: string): OcrHttpError {
  const err = new Error(message) as OcrHttpError;
  err.status = status;
  err.code = code;
  return err;
}

export function normalizeClaimedMime(raw: string): string {
  return raw.split(';')[0].trim().toLowerCase();
}

/**
 * Sniffs true image MIME type using binary magic bytes (never trusts Content-Type alone).
 */
export function sniffImageMime(buf: Uint8Array): AllowedOcrMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: "RIFF"...."WEBP"
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function filterAllowedOcrPatch(
  rawPatch: unknown
): { filtered: Record<string, Record<string, unknown>>; warnings: string[] } {
  const warnings: string[] = [];
  const filtered: Record<string, Record<string, unknown>> = {};
  if (!isPlainRecord(rawPatch)) {
    warnings.push('OCR 추출 결과가 객체 형식이 아니어서 무시되었습니다.');
    return { filtered, warnings };
  }

  if (exceedsJsonDepth(rawPatch, MAX_JSON_DEPTH)) {
    warnings.push('OCR 추출 결과가 허용 중첩 깊이를 초과하여 차단되었습니다.');
    return { filtered, warnings };
  }

  const forbidden = findForbiddenKey(rawPatch);
  if (forbidden) {
    warnings.push(`허용되지 않는 키(${forbidden})가 감지되어 차단되었습니다.`);
    return { filtered, warnings };
  }

  for (const [section, sectionVal] of Object.entries(rawPatch)) {
    const allowedKeys = OCR_FIELD_ALLOWLIST[section];
    if (!allowedKeys) {
      if (section !== 'notes') {
        warnings.push(`비허용 섹션(${section})은 자동입력에서 제외되었습니다.`);
      }
      continue;
    }
    if (!isPlainRecord(sectionVal)) {
      warnings.push(`섹션(${section}) 형식이 올바르지 않아 제외되었습니다.`);
      continue;
    }
    const cleanSection: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(sectionVal)) {
      if (!allowedKeys.has(key)) {
        warnings.push(`비허용 필드(${section}.${key})는 자동입력에서 제외되었습니다.`);
        continue;
      }
      cleanSection[key] = val;
    }
    if (Object.keys(cleanSection).length > 0) {
      filtered[section] = cleanSection;
    }
  }
  return { filtered, warnings };
}

export interface SanitizedOcrResult {
  candidatePatch: Record<string, Record<string, unknown>>;
  previewInputs: SimulationInputs;
  changedFields: string[];
  warnings: string[];
}

export function sanitizeOcrCandidatePatch(
  rawPatch: unknown,
  currentInputs: SimulationInputs = DEFAULT_SIMULATION_INPUTS
): SanitizedOcrResult {
  const { filtered, warnings } = filterAllowedOcrPatch(rawPatch);
  if (Object.keys(filtered).length === 0) {
    return {
      candidatePatch: {},
      previewInputs: currentInputs,
      changedFields: [],
      warnings,
    };
  }
  const merged = validateAndMergePatch(currentInputs, filtered as never);
  const allWarnings = [...warnings, ...merged.warnings];

  // Build candidatePatch strictly from validated merged values for the changed paths.
  const candidatePatch: Record<string, Record<string, unknown>> = {};
  for (const [section, fields] of Object.entries(filtered)) {
    const mergedSection = merged.inputs[section as keyof SimulationInputs] as unknown as Record<
      string,
      unknown
    >;
    if (!mergedSection || typeof mergedSection !== 'object') continue;
    const cleanOut: Record<string, unknown> = {};
    for (const key of Object.keys(fields)) {
      if (mergedSection[key] !== undefined) {
        cleanOut[key] = mergedSection[key];
      }
    }
    if (Object.keys(cleanOut).length > 0) {
      candidatePatch[section] = cleanOut;
    }
  }

  if (
    candidatePatch.pension?.hasSpouse === false &&
    merged.warnings.some((w) => w.includes('hasSpouse=false'))
  ) {
    allWarnings.push(
      '배우자 없음(hasSpouse=false) 반영 시 미리보기에 표시된 정리 대상 배우자 항목도 함께 초기화됩니다.'
    );
  }

  return {
    candidatePatch,
    previewInputs: merged.inputs,
    changedFields: merged.changedFields,
    warnings: allWarnings,
  };
}

export interface OcrPipelineResult {
  candidatePatch: Record<string, Record<string, unknown>>;
  previewInputs: SimulationInputs;
  changedFields: string[];
  warnings: string[];
  requiresUserConfirmation: true;
  discardedFromMemory: true;
  provider: string;
  model: string;
}

/**
 * Memory-only OCR extraction: verifies MIME + magic bytes, runs adapter,
 * sanitizes candidate fields, and ALWAYS zeros imageBuffer in finally.
 */
export async function runInMemoryOcrExtraction(params: {
  imageBuffer: BufferInstance;
  claimedMimeType: string;
  currentInputs?: SimulationInputs;
  ocrAdapter: OcrProviderAdapter;
  route: SelectedModelRoute;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<OcrPipelineResult> {
  const { imageBuffer } = params;
  try {
    if (imageBuffer.length === 0) {
      throw makeOcrError(400, 'EMPTY_IMAGE', '이미지 데이터가 비어 있습니다.');
    }
    if (imageBuffer.length > params.maxBytes) {
      throw makeOcrError(
        413,
        'IMAGE_TOO_LARGE',
        `이미지 크기가 허용 한도(${params.maxBytes} bytes)를 초과했습니다.`
      );
    }
    const claimed = normalizeClaimedMime(params.claimedMimeType);
    if (!ALLOWED_OCR_MIMES.has(claimed)) {
      throw makeOcrError(
        415,
        'UNSUPPORTED_MIME',
        'PNG, JPEG, WebP 이미지만 업로드할 수 있습니다.'
      );
    }
    const sniffed = sniffImageMime(imageBuffer);
    if (!sniffed || sniffed !== claimed) {
      throw makeOcrError(
        415,
        'MIME_MISMATCH',
        '이미지 파일 형식(매직 바이트)이 선언된 MIME 타입과 일치하지 않습니다.'
      );
    }

    const extracted = await params.ocrAdapter.extract({
      route: params.route,
      imageBuffer,
      mimeType: sniffed,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });

    const sanitized = sanitizeOcrCandidatePatch(
      extracted.rawPatch,
      params.currentInputs ?? DEFAULT_SIMULATION_INPUTS
    );
    const notes = Array.isArray(extracted.notes) ? extracted.notes : [];

    return {
      candidatePatch: sanitized.candidatePatch,
      previewInputs: sanitized.previewInputs,
      changedFields: sanitized.changedFields,
      warnings: [...sanitized.warnings, ...notes],
      requiresUserConfirmation: true,
      discardedFromMemory: true,
      provider: params.route.provider,
      model: params.route.model,
    };
  } finally {
    // Immediate in-memory wipe regardless of success or error path.
    imageBuffer.fill(0);
  }
}
