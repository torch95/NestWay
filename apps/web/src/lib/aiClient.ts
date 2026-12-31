import {
  type AgentToolName,
  type GuardrailCheckResult,
  type InterviewState,
  type InterviewStatus,
  type JsonSchema,
  type PiiDetectionResult,
  type Tier1Slot,
  type Tier2Branch,
  type ToolDefinition,
  type ToolResult,
  advanceInterviewState,
  buildSystemPrompt,
  checkAssistantOutputGuardrails,
  detectPii,
  executeTool,
  extractAnsweredTier1Slots,
  listToolDefinitions,
} from '@nestway/agent';
import type { SimulationInputs } from '@nestway/engine';
import { type ByokConfig, validateApiKey, validateModelName } from './byokStorage';

export { validateApiKey, validateModelName };

export const MAX_TOOL_ROUNDS = 6;
export const AI_REQUEST_TIMEOUT_MS = 45_000;

export interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolNames?: string[];
  guardrailWarnings?: string[];
  requiredDisclaimer?: string;
  error?: string;
  isDeterministic?: boolean;
  quickActionId?: QuickActionId;
  toolPayload?: unknown;
  createdAt: number;
}

export interface SimpleChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface BuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export type QuickActionId =
  | 'diagnosis'
  | 'retire_plus_2y'
  | 'plan_b'
  | 'hi_dependent_cliff'
  | 'corporate_tax_cliff'
  | 'export_json';

export interface DeterministicQuickActionResult {
  actionId: QuickActionId;
  toolName: AgentToolName;
  title: string;
  summary: string;
  result: ToolResult;
}

export interface ByokChatTurnParams {
  config: ByokConfig;
  history: readonly SimpleChatTurn[];
  userMessage: string;
  currentInputs: SimulationInputs;
  interviewStatus?: InterviewStatus;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onPatchApplied?: (nextInputs: SimulationInputs, changedFields: string[], warnings: string[]) => void;
  onToolExecuted?: (toolName: AgentToolName, result: ToolResult, toolArgs?: Record<string, unknown>) => void;
}

export interface ByokChatTurnResult {
  replyText: string;
  toolCalls: Array<{ name: AgentToolName; ok: boolean }>;
  guardrail: GuardrailCheckResult;
  roundsUsed: number;
  latestInputs: SimulationInputs;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes any accidental API key echo (raw, URL-encoded upper/lower, double-encoded,
 * encodeURI, and '+'-for-space variants) from upstream errors and assistant replies.
 */
export function scrubApiKey(text: string, apiKey: string): string {
  const safeText = typeof text === 'string' ? text : String(text ?? '');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return safeText;
  const variants = new Set<string>();
  variants.add(key);
  variants.add(key.replace(/ /g, '+'));
  const jsonEscaped = JSON.stringify(key).slice(1, -1);
  if (jsonEscaped) {
    variants.add(jsonEscaped);
  }
  const uriEncoded = encodeURI(key);
  if (uriEncoded) {
    variants.add(uriEncoded);
    variants.add(uriEncoded.replace(/%20/gi, '+'));
  }
  const encoded = encodeURIComponent(key);
  if (encoded) {
    variants.add(encoded);
    variants.add(encoded.replace(/%20/gi, '+'));
    const doubleEncoded = encodeURIComponent(encoded);
    if (doubleEncoded) {
      variants.add(doubleEncoded);
    }
  }
  // Sort longest first so double-encoded variants are redacted before substrings.
  const ordered = Array.from(variants).filter(Boolean).sort((a, b) => b.length - a.length);
  let scrubbed = safeText;
  for (const variant of ordered) {
    if (variant.includes('%')) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegex(variant), 'gi'), '[REDACTED_KEY]');
    } else {
      scrubbed = scrubbed.split(variant).join('[REDACTED_KEY]');
    }
  }
  return scrubbed;
}

/**
 * Strips JSON Schema keywords rejected by Gemini OpenAPI-3.0 `functionDeclarations[].parameters`
 * (`additionalProperties`, `default`) and upper-cases `type`.
 */
export function toGeminiSchema(schema: JsonSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: schema.type.toUpperCase(),
  };
  if (schema.description !== undefined) out.description = schema.description;
  if (schema.enum !== undefined) out.enum = [...schema.enum];
  if (schema.required !== undefined) out.required = [...schema.required];
  if (schema.minimum !== undefined) out.minimum = schema.minimum;
  if (schema.maximum !== undefined) out.maximum = schema.maximum;
  if (schema.minItems !== undefined) out.minItems = schema.minItems;
  if (schema.maxItems !== undefined) out.maxItems = schema.maxItems;
  if (schema.items !== undefined) out.items = toGeminiSchema(schema.items);
  if (schema.properties !== undefined) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = toGeminiSchema(v);
    }
    out.properties = props;
  }
  return out;
}

export function checkUserInputPii(text: string): PiiDetectionResult {
  return detectPii(text);
}

/**
 * Builds Gemini generateContent request using header auth (x-goog-api-key, never query param).
 */
export function buildGeminiRequest(params: {
  model: string;
  apiKey: string;
  systemPrompt: string;
  contents: Array<Record<string, unknown>>;
  tools?: readonly ToolDefinition[];
}): BuiltRequest {
  const safeModel = validateModelName(params.model);
  const safeKey = validateApiKey(params.apiKey);
  const tools = params.tools ?? listToolDefinitions();
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent`,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': safeKey,
    },
    body: {
      systemInstruction: {
        parts: [{ text: params.systemPrompt }],
      },
      contents: params.contents,
      tools: [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: toGeminiSchema(t.inputSchema),
          })),
        },
      ],
    },
  };
}

/**
 * Builds OpenAI chat completions request. Deliberately omits `strict: true` because
 * open-ended SimulationInputs object properties fail OpenAI strict schema validation.
 */
export function buildOpenAiRequest(params: {
  model: string;
  apiKey: string;
  systemPrompt: string;
  messages: Array<Record<string, unknown>>;
  tools?: readonly ToolDefinition[];
}): BuiltRequest {
  const safeModel = validateModelName(params.model);
  const safeKey = validateApiKey(params.apiKey);
  const tools = params.tools ?? listToolDefinitions();
  return {
    url: 'https://api.openai.com/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${safeKey}`,
    },
    body: {
      model: safeModel,
      messages: [{ role: 'system', content: params.systemPrompt }, ...params.messages],
      tools: tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      })),
    },
  };
}

/**
 * Builds Anthropic Messages request with direct-browser CORS header.
 */
export function buildAnthropicRequest(params: {
  model: string;
  apiKey: string;
  systemPrompt: string;
  messages: Array<Record<string, unknown>>;
  tools?: readonly ToolDefinition[];
}): BuiltRequest {
  const safeModel = validateModelName(params.model);
  const safeKey = validateApiKey(params.apiKey);
  const tools = params.tools ?? listToolDefinitions();
  return {
    url: 'https://api.anthropic.com/v1/messages',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': safeKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: {
      model: safeModel,
      max_tokens: 2048,
      system: params.systemPrompt,
      messages: params.messages,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      })),
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Injects live React SimulationInputs when omitted so tools never silently fall back
 * to the `standard-50-60` preset.
 */
export function injectLiveInputs(
  toolName: string,
  rawArgs: unknown,
  liveInputs: SimulationInputs
): Record<string, unknown> {
  const args = isPlainRecord(rawArgs) ? { ...rawArgs } : {};
  if (toolName === 'patch_profile') {
    if (args.currentInputs === undefined) {
      args.currentInputs = liveInputs;
    }
  } else if (toolName === 'compare_what_if') {
    if (args.baselineInputs === undefined) {
      args.baselineInputs = liveInputs;
    }
  } else if (
    toolName === 'run_retirement_diagnosis' ||
    toolName === 'compute_plan_b' ||
    toolName === 'diagnose_corporate_and_tax_cliffs' ||
    toolName === 'export_scenario_json'
  ) {
    if (args.inputs === undefined) {
      args.inputs = liveInputs;
    }
  }
  return args;
}

function createAbortLink(outerSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, timeoutMs);

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    },
  };
}

async function fetchJsonChecked(
  req: BuiltRequest,
  apiKey: string,
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
  fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
  const link = createAbortLink(outerSignal, timeoutMs);
  try {
    const res = await fetchImpl(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: link.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      // Scrub BEFORE slicing so secrets straddling offset 240/500 cannot leak partial prefixes.
      let detail = scrubApiKey(rawText, apiKey).slice(0, 240);
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isPlainRecord(parsed)) {
          if (typeof parsed.error === 'string') {
            detail = scrubApiKey(parsed.error, apiKey).slice(0, 500);
          } else if (
            isPlainRecord(parsed.error) &&
            parsed.error.message !== undefined &&
            parsed.error.message !== null
          ) {
            if (typeof parsed.error.message === 'string' && parsed.error.message) {
              detail = scrubApiKey(parsed.error.message, apiKey).slice(0, 500);
            } else if (typeof parsed.error.message !== 'string') {
              detail = scrubApiKey(JSON.stringify(parsed.error.message), apiKey).slice(0, 500);
            }
          }
        }
      } catch {
        // use scrubbed truncated plain text
      }
      throw new Error(`API 오류 (${res.status}): ${scrubApiKey(detail, apiKey)}`);
    }
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainRecord(parsed)) {
      throw new Error('AI 응답 JSON 형식이 올바르지 않습니다.');
    }
    return parsed;
  } catch (err) {
    if (link.didTimeout()) {
      throw new Error(`AI 응답 시간(${Math.round(timeoutMs / 1000)}초)이 초과되었습니다. 잠시 후 다시 시도해 주세요.`);
    }
    if (outerSignal?.aborted) {
      throw new Error('요청이 사용자에 의해 취소되었습니다.');
    }
    const message = err instanceof Error ? err.message : '알 수 없는 네트워크 오류가 발생했습니다.';
    throw new Error(scrubApiKey(message, apiKey));
  } finally {
    link.cleanup();
  }
}

function executeAndTrackTool(
  name: string,
  rawArgs: unknown,
  currentInputsRef: { value: SimulationInputs },
  toolCalls: Array<{ name: AgentToolName; ok: boolean }>,
  onPatchApplied?: ByokChatTurnParams['onPatchApplied'],
  onToolExecuted?: ByokChatTurnParams['onToolExecuted']
): ToolResult {
  const injectedArgs = injectLiveInputs(name, rawArgs, currentInputsRef.value);
  const result = executeTool(name, injectedArgs);
  const toolName = name as AgentToolName;
  toolCalls.push({ name: toolName, ok: result.ok });
  if (result.ok && name === 'patch_profile' && isPlainRecord(result.data)) {
    const nextInputs = result.data.inputs as SimulationInputs | undefined;
    const changedFields = Array.isArray(result.data.changedFields)
      ? (result.data.changedFields as string[])
      : [];
    const warnings = Array.isArray(result.data.warnings) ? (result.data.warnings as string[]) : [];
    if (nextInputs && typeof nextInputs === 'object') {
      currentInputsRef.value = nextInputs;
      onPatchApplied?.(nextInputs, changedFields, warnings);
    }
  }
  onToolExecuted?.(toolName, result, injectedArgs);
  return result;
}

/**
 * Executes a single user turn with up to MAX_TOOL_ROUNDS of deterministic @nestway/agent tool calls.
 */
export async function runByokChatTurn(params: ByokChatTurnParams): Promise<ByokChatTurnResult> {
  const apiKey = validateApiKey(params.config.apiKey);
  const model = validateModelName(params.config.model);
  const timeoutMs = params.timeoutMs ?? AI_REQUEST_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const tools = listToolDefinitions();
  const systemPrompt = buildSystemPrompt(params.interviewStatus);
  const currentInputsRef = { value: params.currentInputs };
  const toolCalls: Array<{ name: AgentToolName; ok: boolean }> = [];

  let replyText = '';
  let roundsUsed = 0;

  switch (params.config.provider) {
    case 'gemini': {
      const contents: Array<Record<string, unknown>> = [
        ...params.history.map((h) => ({
          role: h.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: h.content }],
        })),
        { role: 'user', parts: [{ text: params.userMessage }] },
      ];

      let finished = false;
      while (roundsUsed < MAX_TOOL_ROUNDS) {
        roundsUsed += 1;
        const req = buildGeminiRequest({ model, apiKey, systemPrompt, contents, tools });
        const data = await fetchJsonChecked(req, apiKey, timeoutMs, params.signal, fetchImpl);
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        const firstCandidate = isPlainRecord(candidates[0]) ? candidates[0] : null;
        const content = firstCandidate && isPlainRecord(firstCandidate.content)
          ? firstCandidate.content
          : null;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        const fnCalls = parts.filter(
          (p): p is Record<string, unknown> => isPlainRecord(p) && isPlainRecord(p.functionCall)
        );

        if (fnCalls.length === 0) {
          replyText = parts
            .filter((p): p is Record<string, unknown> => isPlainRecord(p) && typeof p.text === 'string')
            .map((p) => String(p.text))
            .join('\n')
            .trim();
          finished = true;
          break;
        }

        // Preserve the entire model turn verbatim (including thoughtSignature when present).
        if (content) {
          contents.push(content);
        }

        const responseParts = fnCalls.map((part) => {
          const fc = part.functionCall as Record<string, unknown>;
          const name = typeof fc.name === 'string' ? fc.name : '';
          const toolResult = executeAndTrackTool(
            name,
            fc.args,
            currentInputsRef,
            toolCalls,
            params.onPatchApplied,
            params.onToolExecuted
          );
          return {
            functionResponse: {
              name,
              response: { result: toolResult },
            },
          };
        });

        contents.push({ role: 'user', parts: responseParts });
      }

      if (!finished) {
        throw new Error(`도구 호출 최대 횟수(${MAX_TOOL_ROUNDS}회)를 초과해 중단되었습니다.`);
      }
      break;
    }

    case 'openai': {
      const messages: Array<Record<string, unknown>> = [
        ...params.history.map((h) => ({ role: h.role, content: h.content })),
        { role: 'user', content: params.userMessage },
      ];

      let finished = false;
      while (roundsUsed < MAX_TOOL_ROUNDS) {
        roundsUsed += 1;
        const req = buildOpenAiRequest({ model, apiKey, systemPrompt, messages, tools });
        const data = await fetchJsonChecked(req, apiKey, timeoutMs, params.signal, fetchImpl);
        const choices = Array.isArray(data.choices) ? data.choices : [];
        const firstChoice = isPlainRecord(choices[0]) ? choices[0] : null;
        const message = firstChoice && isPlainRecord(firstChoice.message) ? firstChoice.message : null;
        const rawToolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];

        if (!message || rawToolCalls.length === 0) {
          replyText = message && typeof message.content === 'string' ? message.content.trim() : '';
          finished = true;
          break;
        }

        messages.push(message);
        for (const tc of rawToolCalls) {
          if (!isPlainRecord(tc)) continue;
          const callId = typeof tc.id === 'string' ? tc.id : `call_${roundsUsed}`;
          if (!isPlainRecord(tc.function)) {
            const missingFnResult: ToolResult = {
              ok: false,
              error: { code: 'INVALID_ARGS', message: 'tool_call.function 필드가 누락되었습니다.' },
            };
            toolCalls.push({ name: '' as AgentToolName, ok: false });
            params.onToolExecuted?.('' as AgentToolName, missingFnResult);
            messages.push({
              role: 'tool',
              tool_call_id: callId,
              content: JSON.stringify(missingFnResult),
            });
            continue;
          }
          const name = typeof tc.function.name === 'string' ? tc.function.name : '';
          let parsedArgs: unknown = {};
          if (typeof tc.function.arguments === 'string' && tc.function.arguments.trim()) {
            try {
              parsedArgs = JSON.parse(tc.function.arguments);
            } catch {
              parsedArgs = null;
            }
          } else if (isPlainRecord(tc.function.arguments)) {
            parsedArgs = tc.function.arguments;
          }
          let toolResult: ToolResult;
          if (parsedArgs === null) {
            toolResult = {
              ok: false,
              error: { code: 'INVALID_ARGS', message: 'tool arguments JSON 파싱 실패' },
            };
            toolCalls.push({ name: name as AgentToolName, ok: false });
            params.onToolExecuted?.(name as AgentToolName, toolResult);
          } else {
            toolResult = executeAndTrackTool(
              name,
              parsedArgs,
              currentInputsRef,
              toolCalls,
              params.onPatchApplied,
              params.onToolExecuted
            );
          }
          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: JSON.stringify(toolResult),
          });
        }
      }

      if (!finished) {
        throw new Error(`도구 호출 최대 횟수(${MAX_TOOL_ROUNDS}회)를 초과해 중단되었습니다.`);
      }
      break;
    }

    case 'anthropic': {
      const messages: Array<Record<string, unknown>> = [
        ...params.history.map((h) => ({ role: h.role, content: h.content })),
        { role: 'user', content: params.userMessage },
      ];

      let finished = false;
      while (roundsUsed < MAX_TOOL_ROUNDS) {
        roundsUsed += 1;
        const req = buildAnthropicRequest({ model, apiKey, systemPrompt, messages, tools });
        const data = await fetchJsonChecked(req, apiKey, timeoutMs, params.signal, fetchImpl);
        const blocks = Array.isArray(data.content) ? data.content : [];
        const toolUseBlocks = blocks.filter(
          (b): b is Record<string, unknown> => isPlainRecord(b) && b.type === 'tool_use'
        );

        if (data.stop_reason === 'tool_use' && toolUseBlocks.length === 0) {
          throw new Error('AI 응답이 tool_use 상태이지만 실행할 tool_use 블록이 누락되었습니다.');
        }

        if (data.stop_reason !== 'tool_use' && toolUseBlocks.length === 0) {
          replyText = blocks
            .filter(
              (b): b is Record<string, unknown> =>
                isPlainRecord(b) && b.type === 'text' && typeof b.text === 'string'
            )
            .map((b) => String(b.text))
            .join('\n')
            .trim();
          finished = true;
          break;
        }

        messages.push({ role: 'assistant', content: blocks });
        const resultBlocks = toolUseBlocks.map((block) => {
          const id = typeof block.id === 'string' ? block.id : `toolu_${roundsUsed}`;
          const name = typeof block.name === 'string' ? block.name : '';
          const toolResult = executeAndTrackTool(
            name,
            block.input,
            currentInputsRef,
            toolCalls,
            params.onPatchApplied,
            params.onToolExecuted
          );
          return {
            type: 'tool_result',
            tool_use_id: id,
            content: JSON.stringify(toolResult),
            is_error: !toolResult.ok,
          };
        });
        messages.push({ role: 'user', content: resultBlocks });
      }

      if (!finished) {
        throw new Error(`도구 호출 최대 횟수(${MAX_TOOL_ROUNDS}회)를 초과해 중단되었습니다.`);
      }
      break;
    }

    default: {
      throw new Error('지원하지 않는 AI 제공자입니다.');
    }
  }

  const scrubbedReplyText = scrubApiKey(replyText, apiKey);
  const usedCorporateTool = toolCalls.some((c) => c.name === 'diagnose_corporate_and_tax_cliffs');
  const guardrail = checkAssistantOutputGuardrails(scrubbedReplyText, {
    includesCorporateGuidance: usedCorporateTool || /법인|성실신고|임원\s*보수/.test(scrubbedReplyText),
    includesSincereFiling: /성실신고/.test(scrubbedReplyText),
    hasUserInputText: params.userMessage,
  });

  return {
    replyText: scrubbedReplyText || '응답 텍스트가 비어 있습니다. 조건을 조금 더 구체적으로 입력해 주세요.',
    toolCalls,
    guardrail,
    roundsUsed,
    latestInputs: currentInputsRef.value,
  };
}

function formatWonCompact(won: unknown): string {
  if (typeof won !== 'number' || !Number.isFinite(won)) return '-';
  const sign = won < 0 ? '-' : '';
  const abs = Math.abs(won);
  if (abs >= 100_000_000) {
    return `${sign}${(abs / 100_000_000).toFixed(2)}억 원`;
  }
  return `${sign}${Math.round(abs / 10_000).toLocaleString('ko-KR')}만 원`;
}

/**
 * Runs real deterministic @nestway/agent tools at 0 KRW cost without requiring an API key.
 */
export function runDeterministicQuickAction(
  actionId: QuickActionId,
  inputs: SimulationInputs
): DeterministicQuickActionResult {
  if (actionId === 'diagnosis') {
    const result = executeTool('run_retirement_diagnosis', {
      inputs,
      mcSamples: 100,
      includeChecklist: true,
    });
    if (!result.ok) {
      return {
        actionId,
        toolName: 'run_retirement_diagnosis',
        title: '핵심 은퇴 진단',
        summary: `진단 실행 실패: ${result.error.message}`,
        result,
      };
    }
    const d = result.data as Record<string, any>;
    const verdictBadge = d.verdict?.badge ?? '';
    const survival = d.survivalProbabilityPercent ?? '-';
    const winnerTitle = d.winnerTitle ?? '-';
    const activeNet = d.activeCard?.finalDisposableNetWorthFormatted ?? formatWonCompact(d.activeCard?.finalDisposableNetWorth);
    const monthly = d.activeCard?.sustainableMonthlyLivingExpenseFormatted ?? formatWonCompact(d.activeCard?.sustainableMonthlyLivingExpense);
    const residual = typeof d.maxAccountingResidualAbs === 'number' ? d.maxAccountingResidualAbs : '-';
    const summary = [
      `판정: ${verdictBadge} (100세 생존확률 ${survival}%)`,
      `추천 전략: ${winnerTitle}`,
      `100세 순자산: ${activeNet} · 지속가능 월 생활비: ${monthly}`,
      `회계 정합성 잔차: ${residual}원`,
    ].join('\n');
    return { actionId, toolName: 'run_retirement_diagnosis', title: '핵심 은퇴 진단', summary, result };
  }

  if (actionId === 'retire_plus_2y') {
    const baseRetireAge = inputs.transition.targetRetirementAgeSelf ?? 60;
    const targetRetireAge = baseRetireAge >= 80 ? baseRetireAge : Math.min(80, baseRetireAge + 2);
    const deltaYears = targetRetireAge - baseRetireAge;
    const deltaLabel = deltaYears === 0 ? `이미 상한 ${baseRetireAge}세` : `+${deltaYears}년`;
    const variantLabel = `은퇴 ${targetRetireAge}세 (${deltaLabel})`;
    const result = executeTool('compare_what_if', {
      baselineInputs: inputs,
      variants: [{ label: variantLabel, patch: { transition: { targetRetirementAgeSelf: targetRetireAge } } }],
      includeMc: true,
    });
    if (!result.ok) {
      return {
        actionId,
        toolName: 'compare_what_if',
        title: '은퇴 +2년 비교',
        summary: `비교 실행 실패: ${result.error.message}`,
        result,
      };
    }
    const d = result.data as Record<string, any>;
    const v = d.variants?.[0];
    const deltaNet = v?.deltaFromBaseline?.finalDisposableNetWorthFormatted ?? '-';
    const deltaMonthly = formatWonCompact(v?.deltaFromBaseline?.sustainableMonthlyLivingExpense);
    const deltaSurv =
      typeof v?.deltaFromBaseline?.survivalProbabilityPercent === 'number'
        ? `${v.deltaFromBaseline.survivalProbabilityPercent >= 0 ? '+' : ''}${v.deltaFromBaseline.survivalProbabilityPercent}%p`
        : '-';
    const summary = [
      `비교안: ${variantLabel}`,
      `100세 순자산 변화: ${deltaNet}`,
      `지속가능 월 생활비 변화: ${deltaMonthly}`,
      `생존확률 변화: ${deltaSurv} (고갈 전이: ${v?.deltaFromBaseline?.depletionTransition ?? 'none'})`,
    ].join('\n');
    return { actionId, toolName: 'compare_what_if', title: '은퇴 +2년 비교', summary, result };
  }

  if (actionId === 'plan_b') {
    const result = executeTool('compute_plan_b', { inputs });
    if (!result.ok) {
      return {
        actionId,
        toolName: 'compute_plan_b',
        title: 'Plan B 레버 계산',
        summary: `Plan B 계산 실패: ${result.error.message}`,
        result,
      };
    }
    const d = result.data as Record<string, any>;
    const livingCutLine =
      d.livingCut === null && !d.livingCutFormatted
        ? '생활비 조정안: 미적용 (현 조건 기준 산출 불가)'
        : `생활비 조정안: 월 ${d.livingCutFormatted ?? formatWonCompact(d.livingCut)} 감액`;
    const retireDelayLine =
      typeof d.retireDelayYears === 'number' && Number.isFinite(d.retireDelayYears)
        ? `은퇴 시기 조정안: +${d.retireDelayYears}년 연기`
        : '은퇴 시기 조정안: 미적용 (현 조건 기준 산출 불가)';
    const extraSavingsLine = !d.savingsApplicable
      ? '추가 저축안: 이미 은퇴 시점 도달로 미적용'
      : d.extraMonthlySavings === null && !d.extraMonthlySavingsFormatted
        ? '추가 저축안: 미적용 (현 조건 기준 산출 불가)'
        : `추가 저축안: 월 ${d.extraMonthlySavingsFormatted ?? formatWonCompact(d.extraMonthlySavings)}`;
    const summary = [
      `현재 생존확률: ${d.survivalProbabilityPercent ?? '-'}% · 월 여유/부족: ${d.monthlyBufferFormatted ?? formatWonCompact(d.monthlyBuffer)}`,
      livingCutLine,
      retireDelayLine,
      extraSavingsLine,
    ].join('\n');
    return { actionId, toolName: 'compute_plan_b', title: 'Plan B 레버 계산', summary, result };
  }

  if (actionId === 'hi_dependent_cliff') {
    const result = executeTool('diagnose_corporate_and_tax_cliffs', { inputs });
    if (!result.ok) {
      return {
        actionId,
        toolName: 'diagnose_corporate_and_tax_cliffs',
        title: '건보·피부양자 절벽 점검',
        summary: `진단 실패: ${result.error.message}`,
        result,
      };
    }
    const d = result.data as Record<string, any>;
    const cliff = d.healthAndDependentCliff;
    const selfDep = cliff?.selfDependent;
    const spouseDep = cliff?.spouseDependent;
    const monthlyFee = cliff?.regionalHealthEval?.monthlyTotal ?? cliff?.regionalHealthEval?.monthlyFee;
    const lines = [
      `은퇴 시점 재산세 과표 합계: ${formatWonCompact(cliff?.retirementYearPropertyTaxBase)}`,
      selfDep
        ? `본인 피부양자: ${selfDep.eligible ? `유지 가능 (여유 ${formatWonCompact(selfDep.headroom)})` : '탈락 위험'}`
        : '',
      spouseDep
        ? `배우자 피부양자: ${spouseDep.eligible ? `유지 가능 (여유 ${formatWonCompact(spouseDep.headroom)})` : '탈락 위험'}`
        : '',
      typeof monthlyFee === 'number' && Number.isFinite(monthlyFee)
        ? `예상 지역건보료(월): ${Math.round(monthlyFee).toLocaleString('ko-KR')}원`
        : '',
    ].filter(Boolean);
    return {
      actionId,
      toolName: 'diagnose_corporate_and_tax_cliffs',
      title: '건보·피부양자 절벽 점검',
      summary: lines.join('\n'),
      result,
    };
  }

  if (actionId === 'corporate_tax_cliff') {
    const result = executeTool('diagnose_corporate_and_tax_cliffs', { inputs });
    if (!result.ok) {
      return {
        actionId,
        toolName: 'diagnose_corporate_and_tax_cliffs',
        title: '법인·성실신고 절벽 점검',
        summary: `진단 실패: ${result.error.message}`,
        result,
      };
    }
    const d = result.data as Record<string, any>;
    const sf = d.sincereFiling;
    const lines = [
      d.noCorporation
        ? '현재 법인 전환 미설정 상태입니다 (권고: 개인 100%, 아래 수치는 참고 시뮬레이션 기준).'
        : '가족법인·세무 절벽 점검 결과:',
      typeof sf?.statusLine === 'string' && sf.statusLine
        ? `성실신고: ${sf.statusLine}`
        : '성실신고: 법인 수익 연도 없음 (참고치)',
      d.corporateReferenceNote ? d.corporateReferenceNote : '',
    ].filter(Boolean);
    return {
      actionId,
      toolName: 'diagnose_corporate_and_tax_cliffs',
      title: '법인·성실신고 절벽 점검',
      summary: lines.join('\n'),
      result,
    };
  }

  const result = executeTool('export_scenario_json', { inputs });
  if (!result.ok) {
    return {
      actionId: 'export_json',
      toolName: 'export_scenario_json',
      title: '시나리오 JSON 검증·내보내기',
      summary: `내보내기 실패: ${result.error.message}`,
      result,
    };
  }
  const d = result.data as Record<string, any>;
  return {
    actionId: 'export_json',
    toolName: 'export_scenario_json',
    title: '시나리오 JSON 검증·내보내기',
    summary: `파일명: ${d.filename}\n크기: ${d.byteLength} bytes · 왕복 정합성 검증: ${d.roundTripVerified ? 'PASS (오차 0원)' : '확인 필요'}`,
    result,
  };
}

/**
 * Advances InterviewState canonically from a completed @nestway/agent tool call.
 * Uses extractAnsweredTier1Slots directly on the validated patch object (never loose changedFields mapping)
 * and handles apply_preset when patch_profile was called with presetId.
 */
export function advanceInterviewFromToolCall(
  baseState: InterviewState,
  toolName: AgentToolName,
  result: ToolResult,
  toolArgs?: Record<string, unknown>
): InterviewState {
  if (!result.ok || !isPlainRecord(result.data)) return baseState;
  let nextState = baseState;

  if (toolName === 'patch_profile') {
    const appliedPresetId =
      typeof result.data.appliedPresetId === 'string' ? result.data.appliedPresetId : undefined;
    if (appliedPresetId) {
      nextState = advanceInterviewState(nextState, {
        type: 'apply_preset',
        presetId: appliedPresetId,
      });
    }

    const slotsToMark = new Set<Tier1Slot>();
    if (toolArgs && isPlainRecord(toolArgs.patch)) {
      for (const s of extractAnsweredTier1Slots(toolArgs.patch as Parameters<typeof extractAnsweredTier1Slots>[0])) {
        slotsToMark.add(s);
      }
    }
    if (toolArgs && Array.isArray(toolArgs.answeredSlots)) {
      for (const s of toolArgs.answeredSlots) {
        if (typeof s === 'string') slotsToMark.add(s as Tier1Slot);
      }
    }
    if (slotsToMark.size > 0) {
      if (nextState.stage === 'welcome') {
        nextState = advanceInterviewState(nextState, { type: 'start_tier1' });
      }
      nextState = advanceInterviewState(nextState, {
        type: 'answer_slots',
        slots: Array.from(slotsToMark),
      });
    }
    return nextState;
  }

  if (toolName === 'run_retirement_diagnosis') {
    const triggeredBranches = Array.isArray(result.data.triggeredTier2Branches)
      ? (result.data.triggeredTier2Branches as Tier2Branch[])
      : [];
    return advanceInterviewState(nextState, {
      type: 'complete_diagnosis',
      triggeredBranches,
    });
  }

  return baseState;
}

// ---------------------------------------------------------------------------
// Phase 3 Proxy SSE & In-Memory OCR Client Helpers
// ---------------------------------------------------------------------------

export const OCR_MAX_BYTES = 5 * 1024 * 1024;
export const OCR_ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AllowedOcrMime = (typeof OCR_ALLOWED_MIMES)[number];

export interface ProxyHealth {
  status: string;
  onboardingMaxTurns: number;
  providersConfigured: {
    gemini: boolean;
    openai: boolean;
    anthropic: boolean;
  };
  ocrAvailable: boolean;
  turnstileRequired: boolean;
  turnstileSiteKey?: string | null;
  devMode: boolean;
}

export interface ProxyTurnInfo {
  token: string;
  turn: number;
  remainingTurns: number;
  maxTurns: number;
}

export interface ProxySseEvent {
  event: string;
  data: unknown;
}

export interface ProxyToolEventMeta {
  args?: Record<string, unknown>;
  result?: {
    ok: boolean;
    appliedPresetId?: string;
    triggeredTier2Branches?: string[];
  };
}

export interface ProxyChatTurnParams {
  endpoint: 'onboarding' | 'copilot';
  history: readonly SimpleChatTurn[];
  userMessage: string;
  currentInputs: SimulationInputs;
  interviewStatus?: InterviewStatus;
  sessionToken?: string | null;
  turnstileToken?: string | null;
  proToken?: string | null;
  byokPassThrough?: ByokConfig | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onSession?: (info: ProxyTurnInfo) => void;
  onMeta?: (meta: { modelTier?: string; provider?: string; model?: string }) => void;
  onTool?: (name: string, ok: boolean, meta?: ProxyToolEventMeta) => void;
  onPatchApplied?: (nextInputs: SimulationInputs, changedFields: string[], warnings: string[]) => void;
  onDelta?: (text: string) => void;
}

export interface ProxyHttpError extends Error {
  code?: string;
  status?: number;
}

export interface ProxyChatTurnResult {
  replyText: string;
  toolCalls: Array<{ name: string; ok: boolean }>;
  guardrailWarnings: string[];
  requiredDisclaimer?: string;
  latestInputs: SimulationInputs;
  session?: ProxyTurnInfo;
  modelTier?: string;
  provider?: string;
  model?: string;
}

export interface OcrExtractResponse {
  candidatePatch: Record<string, Record<string, unknown>>;
  previewInputs: SimulationInputs;
  changedFields: string[];
  warnings: string[];
  requiresUserConfirmation: boolean;
  discardedFromMemory: boolean;
  provider?: string;
  model?: string;
}

/**
 * Pure SSE frame parser handling arbitrary chunk splits and CRLF line endings.
 */
export function createSseParser(onEvent: (ev: ProxySseEvent) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = '';
  let pendingCr = false;

  const normalizeChunk = (chunk: string): string => {
    let text = chunk;
    if (pendingCr) {
      pendingCr = false;
      if (text.startsWith('\n')) {
        text = text.slice(1);
      }
      text = '\n' + text;
    }
    if (text.endsWith('\r')) {
      pendingCr = true;
      text = text.slice(0, -1);
    }
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  };

  const dispatchBlock = (block: string) => {
    const normalized = block.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of normalized.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        const rawVal = line.slice(5);
        dataLines.push(rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal);
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let parsed: unknown = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    onEvent({ event: eventName, data: parsed });
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      buffer += normalizeChunk(chunk);
      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        if (block.trim()) dispatchBlock(block);
        sepIdx = buffer.indexOf('\n\n');
      }
    },
    flush() {
      if (pendingCr) {
        buffer += '\n';
        pendingCr = false;
      }
      if (buffer.trim()) {
        dispatchBlock(buffer);
      }
      buffer = '';
    },
  };
}

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: ProxySseEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = createSseParser(onEvent);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        parser.push(decoder.decode(value, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.flush();
  } finally {
    reader.releaseLock();
  }
}

export function isProxyProviderAvailable(health: ProxyHealth | null | undefined): boolean {
  if (!health || health.status !== 'ok') return false;
  return Boolean(
    health.providersConfigured?.gemini ||
      health.providersConfigured?.openai ||
      health.providersConfigured?.anthropic
  );
}

export async function fetchProxyHealth(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)
): Promise<ProxyHealth | null> {
  const link = createAbortLink(signal, 5_000);
  try {
    const res = await fetchImpl('/api/ai/health', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: link.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!isPlainRecord(data) || data.status !== 'ok') return null;
    const providers = isPlainRecord(data.providersConfigured) ? data.providersConfigured : {};
    return {
      status: 'ok',
      onboardingMaxTurns:
        typeof data.onboardingMaxTurns === 'number' ? data.onboardingMaxTurns : 15,
      providersConfigured: {
        gemini: Boolean(providers.gemini),
        openai: Boolean(providers.openai),
        anthropic: Boolean(providers.anthropic),
      },
      ocrAvailable: Boolean(data.ocrAvailable),
      turnstileRequired: Boolean(data.turnstileRequired),
      turnstileSiteKey:
        typeof data.turnstileSiteKey === 'string' && data.turnstileSiteKey.trim()
          ? data.turnstileSiteKey.trim()
          : null,
      devMode: Boolean(data.devMode),
    };
  } catch {
    return null;
  } finally {
    link.cleanup();
  }
}

export async function runProxyChatTurn(params: ProxyChatTurnParams): Promise<ProxyChatTurnResult> {
  const timeoutMs = params.timeoutMs ?? AI_REQUEST_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = params.endpoint === 'onboarding' ? '/api/ai/onboarding' : '/api/ai/copilot';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (params.endpoint === 'onboarding' && params.sessionToken) {
    headers['X-NestWay-Session'] = params.sessionToken;
  }
  if (params.endpoint === 'onboarding' && params.turnstileToken && !params.sessionToken) {
    headers['X-NestWay-Turnstile-Token'] = params.turnstileToken.trim();
  }
  if (params.endpoint === 'copilot' && params.proToken) {
    headers['X-NestWay-Pro-Token'] = params.proToken.trim();
  }
  const byokKey = params.byokPassThrough?.apiKey ?? '';
  if (params.endpoint === 'copilot' && params.byokPassThrough) {
    headers['X-NestWay-BYOK-Provider'] = params.byokPassThrough.provider;
    headers['X-NestWay-BYOK-Key'] = validateApiKey(params.byokPassThrough.apiKey);
    if (params.byokPassThrough.model) {
      headers['X-NestWay-BYOK-Model'] = validateModelName(params.byokPassThrough.model);
    }
  }

  const link = createAbortLink(params.signal, timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        userMessage: params.userMessage,
        history: params.history,
        currentInputs: params.currentInputs,
        ...(params.interviewStatus ? { interviewStatus: params.interviewStatus } : {}),
      }),
      signal: link.signal,
    });

    if (!res.ok) {
      const rawText = await res.text();
      let msg = scrubApiKey(rawText, byokKey).slice(0, 240);
      let code: string | undefined;
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isPlainRecord(parsed)) {
          if (typeof parsed.message === 'string') {
            msg = scrubApiKey(parsed.message, byokKey).slice(0, 500);
          }
          if (typeof parsed.code === 'string') {
            code = parsed.code;
          }
        }
      } catch {
        // keep scrubbed text slice
      }
      const err = new Error(msg || `프록시 요청 오류 (${res.status})`) as ProxyHttpError;
      if (code) err.code = code;
      err.status = res.status;
      throw err;
    }

    if (!res.body) {
      throw new Error('SSE 응답 스트림을 열 수 없습니다.');
    }

    let replyAcc = '';
    let doneReply = '';
    let guardrailWarnings: string[] = [];
    let requiredDisclaimer: string | undefined;
    let latestInputs = params.currentInputs;
    const toolCalls: Array<{ name: string; ok: boolean }> = [];
    let sessionInfo: ProxyTurnInfo | undefined;
    let modelTier: string | undefined;
    let provider: string | undefined;
    let model: string | undefined;
    let streamError: string | null = null;
    let receivedDone = false;

    await consumeSseStream(res.body, (ev) => {
      if (!isPlainRecord(ev.data)) return;
      if (ev.event === 'session') {
        const info: ProxyTurnInfo = {
          token: typeof ev.data.token === 'string' ? ev.data.token : '',
          turn: typeof ev.data.turn === 'number' ? ev.data.turn : 0,
          remainingTurns:
            typeof ev.data.remainingTurns === 'number' ? ev.data.remainingTurns : 0,
          maxTurns: typeof ev.data.maxTurns === 'number' ? ev.data.maxTurns : 15,
        };
        if (info.token) {
          sessionInfo = info;
          params.onSession?.(info);
        }
      } else if (ev.event === 'meta') {
        modelTier = typeof ev.data.modelTier === 'string' ? ev.data.modelTier : undefined;
        provider = typeof ev.data.provider === 'string' ? ev.data.provider : undefined;
        model = typeof ev.data.model === 'string' ? ev.data.model : undefined;
        params.onMeta?.({ modelTier, provider, model });
      } else if (ev.event === 'tool') {
        const name = typeof ev.data.name === 'string' ? ev.data.name : '';
        const args = isPlainRecord(ev.data.args) ? ev.data.args : undefined;
        const resultRec = isPlainRecord(ev.data.result) ? ev.data.result : undefined;
        const hasOwnResultOk = Boolean(
          resultRec && Object.prototype.hasOwnProperty.call(resultRec, 'ok')
        );
        const toolOk =
          ev.data.ok === true && (hasOwnResultOk ? resultRec!.ok === true : true);
        const meta: ProxyToolEventMeta | undefined =
          args || resultRec
            ? {
                ...(args ? { args } : {}),
                ...(resultRec
                  ? {
                      result: {
                        ok: toolOk,
                        ...(typeof resultRec.appliedPresetId === 'string'
                          ? { appliedPresetId: resultRec.appliedPresetId }
                          : {}),
                        ...(Array.isArray(resultRec.triggeredTier2Branches)
                          ? {
                              triggeredTier2Branches: resultRec.triggeredTier2Branches.filter(
                                (b): b is string => typeof b === 'string'
                              ),
                            }
                          : {}),
                      },
                    }
                  : {}),
              }
            : undefined;
        toolCalls.push({ name, ok: toolOk });
        params.onTool?.(name, toolOk, meta);
      } else if (ev.event === 'patch') {
        const nextInputs = ev.data.inputs as SimulationInputs | undefined;
        const changedFields = Array.isArray(ev.data.changedFields)
          ? (ev.data.changedFields as string[])
          : [];
        const warnings = Array.isArray(ev.data.warnings) ? (ev.data.warnings as string[]) : [];
        if (nextInputs && typeof nextInputs === 'object') {
          latestInputs = nextInputs;
          params.onPatchApplied?.(nextInputs, changedFields, warnings);
        }
      } else if (ev.event === 'delta') {
        if (typeof ev.data.text === 'string') {
          const safeDelta = scrubApiKey(ev.data.text, byokKey);
          replyAcc += safeDelta;
          params.onDelta?.(safeDelta);
        }
      } else if (ev.event === 'done') {
        receivedDone = true;
        if (typeof ev.data.reply === 'string') doneReply = ev.data.reply;
        if (Array.isArray(ev.data.guardrailWarnings)) {
          guardrailWarnings = ev.data.guardrailWarnings.filter(
            (w): w is string => typeof w === 'string'
          );
        }
        if (typeof ev.data.requiredDisclaimer === 'string') {
          requiredDisclaimer = ev.data.requiredDisclaimer;
        }
        if (isPlainRecord(ev.data.latestInputs)) {
          latestInputs = ev.data.latestInputs as unknown as SimulationInputs;
        }
      } else if (ev.event === 'error') {
        const msg =
          typeof ev.data.message === 'string'
            ? scrubApiKey(ev.data.message, byokKey).slice(0, 500)
            : '스트리밍 중 오류가 발생했습니다.';
        streamError = msg;
      }
    });

    if (streamError) {
      throw new Error(streamError);
    }
    if (!receivedDone) {
      throw new Error('SSE 응답 스트림이 완료 신호(done) 없이 예기치 않게 종료되었습니다.');
    }

    return {
      replyText: scrubApiKey(doneReply || replyAcc, byokKey),
      toolCalls,
      guardrailWarnings,
      requiredDisclaimer,
      latestInputs,
      session: sessionInfo,
      modelTier,
      provider,
      model,
    };
  } catch (err) {
    if (link.didTimeout()) {
      throw new Error(`AI 응답 시간(${Math.round(timeoutMs / 1000)}초)이 초과되었습니다.`);
    }
    if (params.signal?.aborted) {
      throw new Error('요청이 사용자에 의해 취소되었습니다.');
    }
    const rawMsg = err instanceof Error ? err.message : '프록시 네트워크 오류가 발생했습니다.';
    const wrapped = new Error(scrubApiKey(rawMsg, byokKey).slice(0, 500)) as ProxyHttpError;
    if (err && typeof err === 'object') {
      const code = (err as ProxyHttpError).code;
      const status = (err as ProxyHttpError).status;
      if (typeof code === 'string') wrapped.code = code;
      if (typeof status === 'number') wrapped.status = status;
    }
    throw wrapped;
  } finally {
    link.cleanup();
  }
}

export function validateOcrFile(file: { type: string; size: number }):
  | { ok: true; mimeType: AllowedOcrMime }
  | { ok: false; error: string } {
  const mime = file.type.split(';')[0].trim().toLowerCase();
  if (!(OCR_ALLOWED_MIMES as readonly string[]).includes(mime)) {
    return { ok: false, error: 'PNG, JPEG, WebP 이미지 파일만 업로드할 수 있습니다.' };
  }
  if (file.size <= 0) {
    return { ok: false, error: '빈 이미지 파일입니다.' };
  }
  if (file.size > OCR_MAX_BYTES) {
    return { ok: false, error: '이미지 크기가 5MB 제한을 초과했습니다.' };
  }
  return { ok: true, mimeType: mime as AllowedOcrMime };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function extractOcrCandidatePatch(params: {
  file: File;
  currentInputs: SimulationInputs;
  sessionToken?: string | null;
  proToken?: string | null;
  byokPassThrough?: ByokConfig | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<OcrExtractResponse> {
  const validation = validateOcrFile(params.file);
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  const fetchImpl = params.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (params.sessionToken) headers['X-NestWay-Session'] = params.sessionToken;
  if (params.proToken) headers['X-NestWay-Pro-Token'] = params.proToken;
  const byokKey = params.byokPassThrough?.apiKey ?? '';
  if (params.byokPassThrough) {
    headers['X-NestWay-BYOK-Provider'] = params.byokPassThrough.provider;
    headers['X-NestWay-BYOK-Key'] = validateApiKey(params.byokPassThrough.apiKey);
    if (params.byokPassThrough.model) {
      headers['X-NestWay-BYOK-Model'] = validateModelName(params.byokPassThrough.model);
    }
  }

  const rawBuffer = await params.file.arrayBuffer();
  const imageBase64 = arrayBufferToBase64(rawBuffer);
  // Zero local ArrayBuffer view best-effort once base64 encoded.
  new Uint8Array(rawBuffer).fill(0);

  const link = createAbortLink(params.signal, AI_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl('/api/ocr/extract', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        imageBase64,
        mimeType: validation.mimeType,
        currentInputs: params.currentInputs,
      }),
      signal: link.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      let msg = scrubApiKey(rawText, byokKey).slice(0, 240);
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isPlainRecord(parsed) && typeof parsed.message === 'string') {
          msg = scrubApiKey(parsed.message, byokKey).slice(0, 500);
        }
      } catch {
        // keep scrubbed text
      }
      throw new Error(msg || `OCR 요청 오류 (${res.status})`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('OCR 응답이 유효한 JSON 형식이 아닙니다.');
    }
    if (!isPlainRecord(parsed)) {
      throw new Error('OCR 응답 형식이 올바르지 않습니다.');
    }
    return parsed as unknown as OcrExtractResponse;
  } catch (err) {
    if (link.didTimeout()) {
      throw new Error(`OCR 응답 시간(${Math.round(AI_REQUEST_TIMEOUT_MS / 1000)}초)이 초과되었습니다.`);
    }
    if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw new Error('요청이 사용자에 의해 취소되었습니다.');
    }
    const msg = err instanceof Error ? err.message : 'OCR 네트워크 오류가 발생했습니다.';
    throw new Error(scrubApiKey(msg, byokKey).slice(0, 500));
  } finally {
    link.cleanup();
  }
}

