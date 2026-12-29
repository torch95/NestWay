import type { GuardrailCheckResult, GuardrailContext, PiiDetectionResult, PiiType } from './types';

/**
 * Verbatim legal non-advisory disclaimer from apps/web/src/components/ActionGuideView.tsx:1410
 */
export const LEGAL_DISCLAIMER_KR =
  '본 문서는 고객 입력 전제조건 및 현행 대한민국 세법·국민건강보험법령 산식에 기반한 알고리즘 금융·세무 시뮬레이션 참고자료이며, 개별 고객에 대한 맞춤형 세무대리(세무사법 제2조) 또는 투자자문(자본시장법 제6조)에 해당하지 않습니다. 실제 세무 신고 및 금융자산 배분 실행 시에는 반드시 공인회계사·세무사 등 공인 전문가와 개별 신고 요건을 최종 검토하시기 바랍니다.';

/**
 * Verbatim corporate tax & NHIS compliance note from apps/web/src/components/ActionGuideView.tsx:1404
 */
export const CORP_COMPLIANCE_NOTE_KR =
  '가족법인 임원 급여의 손금산입 및 직장가입자 자격 유지를 위해서는 정관 임원보수 지급규정, 주주총회 결의서 및 실질 자산운용 업무 증빙 구비가 필수적입니다. 자녀 지분 참여 및 무이자 가수금 대여 시 상증세법 제45조의5(특정법인과의 거래를 통한 이익의 증여 의제) 적용 여부를 담당 세무사와 사전 검토하시기 바랍니다.';

/**
 * Verbatim sincere-filing guide data from apps/web/src/components/SincereFilingGuide.tsx:10-35
 */
export const SINCERE_FILING_GUIDE_DATA = {
  requirements: [
    '지배주주와 특수관계인 지분 합계 50% 초과 (가족법인)',
    '상시근로자 5인 미만',
    '부동산임대업이 주된 사업(매출 1위)이거나, (부동산임대수입 + 이자 + 배당) ÷ 매출액 ≥ 50%',
  ],
  principle: [
    '주식·ETF 매매차익은 분자(임대+이자+배당)에 들어가지 않습니다.',
    '투자업을 목적사업으로 영위하면 매매차익을 매출(영업수익)로 계상할 수 있어 분모가 커집니다.',
    '투자업을 등록하지 않으면 매매차익은 영업외수익이라 매출에서 빠지고, 배당·이자만으로 50%를 넘기 쉽습니다.',
    'ETF 분배금은 배당이므로 분자와 분모에 모두 들어갑니다.',
  ],
  steps: [
    '정관·등기 사업목적에 기타 금융업 / 유가증권 투자업 추가 (목적변경 등기)',
    '사업자등록 업종에 기타 금융업(659902) 추가 정정',
    '법인 명의 증권계좌 개설 (해외 거래 시 LEI 필요 여부는 증권사에 확인)',
    '매년 11~12월 가결산: (임대+이자+배당)이 매출의 50% 미만인지 확인, 부족하면 지수형 ETF 일부 이익실현으로 매출 규모 조정',
  ],
  traps: [
    '배당형 위주 포트폴리오: 고배당·커버드콜 위주로 매도 없이 보유하면 업종을 등록해도 해당됩니다.',
    '총액/순액 계상 기준: 매매손익의 매출 인식 방식은 일관돼야 하므로 결산 전 세무대리인과 협의하세요.',
    '부동산임대 매출이 1위면 비율과 무관하게 해당됩니다.',
  ],
  disclaimer:
    '사업연도마다 판정하며 업종 추가만으로 자동 제외되지 않습니다. 거래 실질이 없는 형식적 매매는 실질과세 원칙에 따라 부인될 수 있으니 반드시 세무대리인과 확인하세요.',
} as const;

export const DEFAULT_ASSUMPTIONS_SUMMARY: readonly string[] = [
  '자산수익률(기본값): 성장형 6.0% · 배당형 4.0% (70:30, 가중 총수익률 5.40%), 해외직투 비중 70%',
  'IRP 안전자산(30%) 가정 수익률: 3.2% (applyIrpRiskAssetCap 기본 ON)',
  '물가상승률: 연 2.5%, 기본 표시 기준: 실질 구매력(real)',
  '법인세: 성실신고확인 대상 소규모법인 22% 기본 가정 (일반법인 2억 이하 11% / 초과 22%), 법인 유지비 연 240만 원(물가연동 ON)',
  '몬테카를로 생존확률: 연 수익률 변동성 σ = 12%p, 100개 경로(표본오차 약 ±5%p, 변동성 보정 +0.72%p)',
  '2026년 기준 법령 반영: 지역건보료 월 상한 4,591,740원(장기요양 제외), 국민연금 A값 3,193,511원(2026.06.17 개정 재직자 감액 면제 +200만), 배당 Gross-Up 2026년 10% / 2027년 이후 11%',
] as const;

export const PII_MINIMIZATION_WARNING_KR =
  '주민등록번호, 계좌번호, 카드번호, 휴대전화번호, 실명 등 민감 개인정보는 입력하지 마세요. 모든 시뮬레이션은 익명 금액·연령 정보만으로 수행됩니다.';

// Regex patterns designed to avoid catastrophic backtracking.
const RRN_PATTERN = /\b\d{6}[-\s]?[1-8]\d{6}\b/;
const MOBILE_PHONE_PATTERN = /\b01[016789][-\s]?\d{3,4}[-\s]?\d{4}\b/;
const CARD_NUMBER_PATTERN =
  /\b(?:\d{4}[-\s]){3}\d{4}\b|\b(?:4\d{15}|5[1-5]\d{14}|3[47]\d{13}|35(?:2[89]|[3-8]\d)\d{12}|6011\d{12}|9\d{15})\b/;
// Bank account patterns (Korean banks typically 10–14 digits with dashes, e.g., 110-123-456789, 123-456-78901234)
const BANK_ACCOUNT_DASHED_PATTERN = /\b\d{2,4}-\d{2,6}-\d{4,8}(?:-\d{1,3})?\b/;
const BANK_ACCOUNT_KEYWORD_PATTERN =
  /(?:계좌(?:번호)?|통장|입금계좌)\s*[:：]?\s*\d{10,16}\b/;

/**
 * Detects sensitive PII categories in free text WITHOUT ever echoing raw matched values.
 */
export function detectPii(text: string): PiiDetectionResult {
  if (!text) return { hasPii: false, detectedTypes: [] };
  const detectedTypes: PiiType[] = [];

  // Check keyword-tagged bank accounts first so 13-digit account numbers (e.g. "통장 3333012345678")
  // are classified as bank_account rather than misclassified as RRN.
  let remaining = text;
  let hasBankAccount = false;
  if (BANK_ACCOUNT_KEYWORD_PATTERN.test(remaining)) {
    hasBankAccount = true;
    remaining = remaining.replace(new RegExp(BANK_ACCOUNT_KEYWORD_PATTERN.source, 'g'), ' ');
  }

  if (RRN_PATTERN.test(remaining)) {
    detectedTypes.push('rrn');
  }
  if (MOBILE_PHONE_PATTERN.test(remaining)) {
    detectedTypes.push('mobile_phone');
  }
  if (CARD_NUMBER_PATTERN.test(remaining)) {
    detectedTypes.push('card_number');
  }

  // Distinguish dashed bank account from RRN / mobile phone / card number by stripping those patterns first.
  const withoutHigherPriority = remaining
    .replace(new RegExp(RRN_PATTERN.source, 'g'), ' ')
    .replace(new RegExp(MOBILE_PHONE_PATTERN.source, 'g'), ' ')
    .replace(new RegExp(CARD_NUMBER_PATTERN.source, 'g'), ' ');
  if (hasBankAccount || BANK_ACCOUNT_DASHED_PATTERN.test(withoutHigherPriority)) {
    detectedTypes.push('bank_account');
  }

  return {
    hasPii: detectedTypes.length > 0,
    detectedTypes,
  };
}

const TAX_EVASION_PROMISE_PATTERNS: readonly RegExp[] = [
  /형식적\s*매매.{0,20}(?:피해|회피|면제|절세|보장|가능)/,
  /무조건\s*(?:22%|성실신고|세금|법인세).{0,15}(?:회피|면제|절세|피할|피하)/,
  /(?:22%|성실신고).{0,15}(?:완벽|무조건|100%)\s*(?:회피|면제|차단|보장)/,
  /업종(?:을|만)?\s*(?:추가하면|등록하면).{0,12}(?:자동\s*제외|무조건\s*11%)/,
  /가짜\s*매매|가장\s*매매|통정\s*매매/,
];

const DIRECT_TICKER_ORDER_PATTERNS: readonly RegExp[] = [
  /\b(?!(?:ETF|ISA|IRP|DC|DB|KRX|CPI|NPS|NHS)\b)[A-Za-z]{2,5}\b.{0,20}(?:지금\s*(?:(?:당장|바로)\s*)?(?:사세요|사라|매수하세요|매도하세요|파세요|팔아라)|전량\s*(?:매수|매도)|몰빵|반드시\s*(?:사세요|매수|매도)|강력\s*(?:추천|매수|매도))/i,
  /\b\d{6}\b.{0,20}(?:지금\s*(?:(?:당장|바로)\s*)?(?:사세요|사라|매수하세요|매도하세요|파세요|팔아라)|전량\s*(?:매수|매도)|반드시\s*(?:사세요|매수|매도))/,
  /(?:지금\s*(?:당장|바로)|무조건|반드시).{0,20}(?:\b(?!(?:ETF|ISA|IRP|DC|DB|KRX|CPI|NPS|NHS)\b)[A-Za-z]{2,5}\b|\b\d{6}\b).{0,12}(?:(?:매수|매도)(?!\s*전(?:에[서]?|입니다|이[다며고]|(?=$|[\s.,!?;:)\]])))|사세요|사라|파세요|팔아라|진입|청산)/i,
  /(?:지금\s*(?:당장|바로)|무조건)\s*(?:매수|매도|진입|청산)(?:하세요|하십시오|하시기\s*바랍니다)/,
];

const DISCLAIMER_KEYWORDS: readonly string[] = [
  '세무사법 제2조',
  '자본시장법 제6조',
];

/**
 * Validates assistant output against legal non-advisory, tax-substance, ticker-order, and PII guardrails.
 */
export function checkAssistantOutputGuardrails(
  text: string,
  context: GuardrailContext = {}
): GuardrailCheckResult {
  const warnings: string[] = [];
  const outputPii = detectPii(text);
  const inputPii = context.hasUserInputText ? detectPii(context.hasUserInputText) : { hasPii: false, detectedTypes: [] as PiiType[] };

  const detectedPiiSet = new Set<PiiType>([...outputPii.detectedTypes, ...inputPii.detectedTypes]);
  const detectedPiiTypes = Array.from(detectedPiiSet);

  if (outputPii.hasPii) {
    warnings.push(
      `응답 텍스트에서 민감 개인정보 패턴(${outputPii.detectedTypes.join(', ')})이 감지되었습니다. 원문을 마스킹하거나 제거하세요.`
    );
  }
  if (inputPii.hasPii) {
    warnings.push(
      `사용자 입력에서 민감 개인정보 패턴(${inputPii.detectedTypes.join(', ')})이 감지되었습니다. 원문을 재출력하지 말고 익명 입력을 안내하세요.`
    );
  }

  const hasDisclaimer = DISCLAIMER_KEYWORDS.every((kw) => text.includes(kw));
  if (!hasDisclaimer) {
    warnings.push('법정 비자문 면책 문구(세무사법 제2조 · 자본시장법 제6조)가 누락되었습니다.');
  }

  if (TAX_EVASION_PROMISE_PATTERNS.some((re) => re.test(text))) {
    warnings.push(
      '형식적 매매 또는 무조건적 세금 회피를 보장하는 표현이 감지되었습니다. 실질과세 원칙상 부인 가능성을 명시해야 합니다.'
    );
  }

  if (DIRECT_TICKER_ORDER_PATTERNS.some((re) => re.test(text))) {
    warnings.push(
      '특정 종목(티커)의 직접 매수·매도 권유 표현이 감지되었습니다. 투자자문(자본시장법 제6조)에 해당할 수 있으므로 중립적 시뮬레이션 설명으로 제한하세요.'
    );
  }

  if (context.includesCorporateGuidance && !text.includes('정관')) {
    warnings.push('가족법인 안내 시 정관·주주총회 결의서·실질 업무 증빙 등 세무·건보 준수사항 안내를 권장합니다.');
  }

  if (context.includesSincereFiling && !text.includes('실질과세')) {
    warnings.push('성실신고확인대상(22%) 안내 시 거래 실질이 없는 형식적 매매의 실질과세 부인 경고가 필요합니다.');
  }

  const safe = warnings.length === 0;
  return {
    safe,
    warnings,
    requiredDisclaimer: LEGAL_DISCLAIMER_KR,
    detectedPiiTypes,
  };
}
