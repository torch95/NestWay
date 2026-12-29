export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends ReadonlyArray<infer U>
      ? ReadonlyArray<U>
      : T[K] extends object
        ? DeepPartial<T[K]>
        : T[K];
};

export type JsonSchema = {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  enum?: readonly (string | number | boolean)[];
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  default?: unknown;
};

export interface ToolError {
  code: string;
  message: string;
}

export type ToolResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: ToolError };

export type AgentToolName =
  | 'patch_profile'
  | 'run_retirement_diagnosis'
  | 'compute_plan_b'
  | 'compare_what_if'
  | 'diagnose_corporate_and_tax_cliffs'
  | 'export_scenario_json';

export interface ToolDefinition {
  name: AgentToolName;
  description: string;
  inputSchema: JsonSchema;
}

export type InterviewStage = 'welcome' | 'tier1' | 'tier2' | 'export';

export type Tier1Slot =
  | 'household_age_retirement'
  | 'monthly_living_expense'
  | 'general_financial_assets'
  | 'sheltered_and_severance'
  | 'pre_retirement_savings'
  | 'housing_profile'
  | 'public_pension';

export type Tier2Branch =
  | 'plan_b'
  | 'corporate'
  | 'hi_dependent'
  | 'portfolio_stress'
  | 'estate';

export interface Tier1Question {
  slot: Tier1Slot;
  step: number;
  prompt: string;
  fields: readonly string[];
  caution?: string;
}

export interface InterviewState {
  stage: InterviewStage;
  answeredSlots: Tier1Slot[];
  presetAppliedId: string | null;
  diagnosisCompleted: boolean;
  triggeredBranches: Tier2Branch[];
  exploredBranches: Tier2Branch[];
  activeBranch: Tier2Branch | null;
  exported: boolean;
  turnCount: number;
}

export interface InterviewStatus {
  stage: InterviewStage;
  answeredSlots: Tier1Slot[];
  missingTier1Slots: Tier1Slot[];
  nextQuestion: Tier1Question | null;
  tier1Complete: boolean;
  presetAppliedId: string | null;
  diagnosisCompleted: boolean;
  triggeredBranches: Tier2Branch[];
  exploredBranches: Tier2Branch[];
  activeBranch: Tier2Branch | null;
  exported: boolean;
  turnCount: number;
  progressPercent: number;
}

export type InterviewEvent =
  | { type: 'start_tier1' }
  | { type: 'apply_preset'; presetId: string }
  | { type: 'answer_slots'; slots: Tier1Slot[] }
  | { type: 'complete_diagnosis'; triggeredBranches: Tier2Branch[] }
  | { type: 'enter_branch'; branch: Tier2Branch }
  | { type: 'complete_branch'; branch: Tier2Branch }
  | { type: 'request_export' }
  | { type: 'mark_exported' };

export type PiiType = 'rrn' | 'mobile_phone' | 'card_number' | 'bank_account';

export interface PiiDetectionResult {
  hasPii: boolean;
  detectedTypes: PiiType[];
}

export interface GuardrailContext {
  includesCorporateGuidance?: boolean;
  includesSincereFiling?: boolean;
  hasUserInputText?: string;
}

export interface GuardrailCheckResult {
  safe: boolean;
  warnings: string[];
  requiredDisclaimer: string;
  detectedPiiTypes: PiiType[];
}
