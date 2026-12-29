import {
  type AgentToolName,
  type GuardrailCheckResult,
  type InterviewStatus,
  type JsonSchema,
  type ToolDefinition,
  type ToolResult,
  buildSystemPrompt,
  checkAssistantOutputGuardrails,
  executeTool,
  listToolDefinitions,
} from '@nestway/agent';
import type { SimulationInputs } from '@nestway/engine';
import type { SelectedModelRoute } from './router';
import { scrubSecret } from './security';

export const MAX_TOOL_ROUNDS = 6;

export interface SimpleChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ToolEventResultSummary {
  ok: boolean;
  appliedPresetId?: string;
  triggeredTier2Branches?: string[];
}

export interface ToolEventMeta {
  args?: Record<string, unknown>;
  result?: ToolEventResultSummary;
}

export interface LlmStreamCallbacks {
  onTool?: (name: AgentToolName, ok: boolean, meta?: ToolEventMeta) => void;
  onPatch?: (nextInputs: SimulationInputs, changedFields: string[], warnings: string[]) => void;
  onDelta?: (text: string) => void;
}

export interface LlmTurnInput {
  route: SelectedModelRoute;
  history: readonly SimpleChatTurn[];
  userMessage: string;
  currentInputs: SimulationInputs;
  interviewStatus?: InterviewStatus;
  timeoutMs: number;
  signal?: AbortSignal;
  callbacks?: LlmStreamCallbacks;
}

export interface LlmTurnOutput {
  replyText: string;
  toolCalls: Array<{ name: AgentToolName; ok: boolean }>;
  guardrail: GuardrailCheckResult;
  latestInputs: SimulationInputs;
  roundsUsed: number;
}

export interface LlmProviderAdapter {
  runTurn(input: LlmTurnInput): Promise<LlmTurnOutput>;
}

export interface OcrExtractInput {
  route: SelectedModelRoute;
  imageBuffer: BufferInstance;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface OcrExtractOutput {
  rawPatch: unknown;
  notes?: string[];
}

export interface OcrProviderAdapter {
  extract(input: OcrExtractInput): Promise<OcrExtractOutput>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toGeminiSchema(schema: JsonSchema): Record<string, unknown> {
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

function injectLiveInputs(
  toolName: string,
  rawArgs: unknown,
  liveInputs: SimulationInputs
): Record<string, unknown> {
  const args = isPlainRecord(rawArgs) ? { ...rawArgs } : {};
  if (toolName === 'patch_profile') {
    if (args.currentInputs === undefined) args.currentInputs = liveInputs;
  } else if (toolName === 'compare_what_if') {
    if (args.baselineInputs === undefined) args.baselineInputs = liveInputs;
  } else if (
    toolName === 'run_retirement_diagnosis' ||
    toolName === 'compute_plan_b' ||
    toolName === 'diagnose_corporate_and_tax_cliffs' ||
    toolName === 'export_scenario_json'
  ) {
    if (args.inputs === undefined) args.inputs = liveInputs;
  }
  return args;
}

function createAbortLink(outerSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, timeoutMs);
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function fetchJsonChecked(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  secret: string,
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
  fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
  const link = createAbortLink(outerSignal, timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: link.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      // Scrub BEFORE slicing so secrets straddling offset 240/500 can never leak.
      let detail = scrubSecret(rawText, secret).slice(0, 240);
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (isPlainRecord(parsed)) {
          if (typeof parsed.error === 'string') {
            detail = scrubSecret(parsed.error, secret).slice(0, 500);
          } else if (
            isPlainRecord(parsed.error) &&
            parsed.error.message !== undefined &&
            parsed.error.message !== null
          ) {
            const msgStr =
              typeof parsed.error.message === 'string'
                ? parsed.error.message
                : JSON.stringify(parsed.error.message);
            if (msgStr) {
              detail = scrubSecret(msgStr, secret).slice(0, 500);
            }
          }
        }
      } catch {
        // keep scrubbed rawText slice
      }
      throw new Error(`UPSTREAM_${res.status}: ${detail}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('AI 응답이 유효한 JSON 형식이 아닙니다.');
    }
    if (!isPlainRecord(parsed)) {
      throw new Error('AI 응답 JSON 형식이 올바르지 않습니다.');
    }
    return parsed;
  } catch (err) {
    if (link.didTimeout()) {
      throw new Error(`AI 응답 시간(${Math.round(timeoutMs / 1000)}초)이 초과되었습니다.`);
    }
    const msg = err instanceof Error ? err.message : '네트워크 오류가 발생했습니다.';
    throw new Error(scrubSecret(msg, secret));
  } finally {
    link.cleanup();
  }
}

function buildSafeToolArgs(rawArgs: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawArgs)) return undefined;
  const safe: Record<string, unknown> = { ...rawArgs };
  delete safe.currentInputs;
  delete safe.baselineInputs;
  delete safe.inputs;
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function buildSafeToolResult(result: ToolResult): ToolEventResultSummary {
  if (!result.ok || !isPlainRecord(result.data)) {
    return { ok: result.ok };
  }
  const summary: ToolEventResultSummary = { ok: true };
  if (typeof result.data.appliedPresetId === 'string') {
    summary.appliedPresetId = result.data.appliedPresetId;
  }
  if (Array.isArray(result.data.triggeredTier2Branches)) {
    summary.triggeredTier2Branches = result.data.triggeredTier2Branches.filter(
      (b): b is string => typeof b === 'string'
    );
  }
  return summary;
}

function executeAndTrack(
  name: string,
  rawArgs: unknown,
  currentInputsRef: { value: SimulationInputs },
  toolCalls: Array<{ name: AgentToolName; ok: boolean }>,
  callbacks?: LlmStreamCallbacks
): ToolResult {
  const injected = injectLiveInputs(name, rawArgs, currentInputsRef.value);
  const result = executeTool(name, injected);
  const toolName = name as AgentToolName;
  toolCalls.push({ name: toolName, ok: result.ok });
  callbacks?.onTool?.(toolName, result.ok, {
    args: buildSafeToolArgs(rawArgs),
    result: buildSafeToolResult(result),
  });
  if (result.ok && name === 'patch_profile' && isPlainRecord(result.data)) {
    const nextInputs = result.data.inputs as SimulationInputs | undefined;
    const changedFields = Array.isArray(result.data.changedFields)
      ? (result.data.changedFields as string[])
      : [];
    const warnings = Array.isArray(result.data.warnings) ? (result.data.warnings as string[]) : [];
    if (nextInputs && typeof nextInputs === 'object') {
      currentInputsRef.value = nextInputs;
      callbacks?.onPatch?.(nextInputs, changedFields, warnings);
    }
  }
  return result;
}

export function chunkTextForSse(text: string, chunkSize = 80): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

export function createDefaultLlmAdapter(fetchImpl: typeof fetch = fetch): LlmProviderAdapter {
  return {
    async runTurn(input: LlmTurnInput): Promise<LlmTurnOutput> {
      const { route } = input;
      const tools: readonly ToolDefinition[] = listToolDefinitions();
      const systemPrompt = buildSystemPrompt(input.interviewStatus);
      const currentInputsRef = { value: input.currentInputs };
      const toolCalls: Array<{ name: AgentToolName; ok: boolean }> = [];
      let replyText = '';
      let roundsUsed = 0;

      if (!route.apiKey) {
        throw new Error('NO_PROVIDER_KEY: 서버에 설정된 AI API 키가 없습니다.');
      }

      if (route.provider === 'gemini') {
        const contents: Array<Record<string, unknown>> = [
          ...input.history.map((h) => ({
            role: h.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: h.content }],
          })),
          { role: 'user', parts: [{ text: input.userMessage }] },
        ];
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(route.model)}:generateContent`;
        const headers = {
          'Content-Type': 'application/json',
          'x-goog-api-key': route.apiKey,
        };
        const fnDecls = tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: toGeminiSchema(t.inputSchema),
        }));

        let finished = false;
        while (roundsUsed < MAX_TOOL_ROUNDS) {
          roundsUsed += 1;
          const data = await fetchJsonChecked(
            url,
            headers,
            {
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents,
              tools: [{ functionDeclarations: fnDecls }],
            },
            route.apiKey,
            input.timeoutMs,
            input.signal,
            fetchImpl
          );
          const candidates = Array.isArray(data.candidates) ? data.candidates : [];
          const first = isPlainRecord(candidates[0]) ? candidates[0] : null;
          const content = first && isPlainRecord(first.content) ? first.content : null;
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
          if (content) contents.push({ ...content, role: 'model' });
          const responseParts = fnCalls.map((part) => {
            const fc = part.functionCall as Record<string, unknown>;
            const name = typeof fc.name === 'string' ? fc.name : '';
            const toolResult = executeAndTrack(
              name,
              fc.args,
              currentInputsRef,
              toolCalls,
              input.callbacks
            );
            return { functionResponse: { name, response: { result: toolResult } } };
          });
          contents.push({ role: 'user', parts: responseParts });
        }
        if (!finished) {
          throw new Error(`도구 호출 최대 횟수(${MAX_TOOL_ROUNDS}회)를 초과해 중단되었습니다.`);
        }
      } else if (route.provider === 'openai') {
        const messages: Array<Record<string, unknown>> = [
          ...input.history.map((h) => ({ role: h.role, content: h.content })),
          { role: 'user', content: input.userMessage },
        ];
        const url = 'https://api.openai.com/v1/chat/completions';
        const headers = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${route.apiKey}`,
        };
        const oaiTools = tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        }));

        let finished = false;
        while (roundsUsed < MAX_TOOL_ROUNDS) {
          roundsUsed += 1;
          const data = await fetchJsonChecked(
            url,
            headers,
            {
              model: route.model,
              messages: [{ role: 'system', content: systemPrompt }, ...messages],
              tools: oaiTools,
            },
            route.apiKey,
            input.timeoutMs,
            input.signal,
            fetchImpl
          );
          const choices = Array.isArray(data.choices) ? data.choices : [];
          const first = isPlainRecord(choices[0]) ? choices[0] : null;
          const message = first && isPlainRecord(first.message) ? first.message : null;
          const rawCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
          if (!message || rawCalls.length === 0) {
            replyText = message && typeof message.content === 'string' ? message.content.trim() : '';
            finished = true;
            break;
          }
          messages.push(message);
          for (const tc of rawCalls) {
            if (!isPlainRecord(tc)) continue;
            const callId = typeof tc.id === 'string' ? tc.id : `call_${roundsUsed}`;
            const fn = isPlainRecord(tc.function) ? tc.function : null;
            const name = fn && typeof fn.name === 'string' ? fn.name : '';
            let parsedArgs: unknown = {};
            if (fn && typeof fn.arguments === 'string' && fn.arguments.trim()) {
              try {
                parsedArgs = JSON.parse(fn.arguments);
              } catch {
                parsedArgs = null;
              }
            } else if (fn && isPlainRecord(fn.arguments)) {
              parsedArgs = fn.arguments;
            }
            const toolResult: ToolResult =
              !fn || parsedArgs === null
                ? {
                    ok: false,
                    error: { code: 'INVALID_ARGS', message: 'tool arguments 파싱 실패' },
                  }
                : executeAndTrack(name, parsedArgs, currentInputsRef, toolCalls, input.callbacks);
            if (!fn || parsedArgs === null) {
              toolCalls.push({ name: name as AgentToolName, ok: false });
              input.callbacks?.onTool?.(name as AgentToolName, false);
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
      } else {
        const messages: Array<Record<string, unknown>> = [
          ...input.history.map((h) => ({ role: h.role, content: h.content })),
          { role: 'user', content: input.userMessage },
        ];
        const url = 'https://api.anthropic.com/v1/messages';
        const headers = {
          'Content-Type': 'application/json',
          'x-api-key': route.apiKey,
          'anthropic-version': '2023-06-01',
        };
        const anthTools = tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }));

        let finished = false;
        while (roundsUsed < MAX_TOOL_ROUNDS) {
          roundsUsed += 1;
          const data = await fetchJsonChecked(
            url,
            headers,
            {
              model: route.model,
              max_tokens: 2048,
              system: systemPrompt,
              messages,
              tools: anthTools,
            },
            route.apiKey,
            input.timeoutMs,
            input.signal,
            fetchImpl
          );
          const blocks = Array.isArray(data.content) ? data.content : [];
          const toolUses = blocks.filter(
            (b): b is Record<string, unknown> => isPlainRecord(b) && b.type === 'tool_use'
          );
          if (data.stop_reason === 'tool_use' && toolUses.length === 0) {
            throw new Error('Anthropic 응답이 tool_use를 반환했으나 tool_use 블록이 없습니다.');
          }
          if (data.stop_reason !== 'tool_use' && toolUses.length === 0) {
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
          const results = toolUses.map((b) => {
            const id = typeof b.id === 'string' ? b.id : `toolu_${roundsUsed}`;
            const name = typeof b.name === 'string' ? b.name : '';
            const toolResult = executeAndTrack(
              name,
              b.input,
              currentInputsRef,
              toolCalls,
              input.callbacks
            );
            return {
              type: 'tool_result',
              tool_use_id: id,
              content: JSON.stringify(toolResult),
              is_error: !toolResult.ok,
            };
          });
          messages.push({ role: 'user', content: results });
        }
        if (!finished) {
          throw new Error(`도구 호출 최대 횟수(${MAX_TOOL_ROUNDS}회)를 초과해 중단되었습니다.`);
        }
      }

      const scrubbed = scrubSecret(replyText, route.apiKey);
      const usedCorp = toolCalls.some((c) => c.name === 'diagnose_corporate_and_tax_cliffs');
      const guardrail = checkAssistantOutputGuardrails(scrubbed, {
        includesCorporateGuidance: usedCorp || /법인|성실신고|임원\s*보수/.test(scrubbed),
        includesSincereFiling: /성실신고/.test(scrubbed),
        hasUserInputText: input.userMessage,
      });

      const finalText = scrubbed || '응답 텍스트가 비어 있습니다. 조건을 조금 더 구체적으로 입력해 주세요.';
      for (const chunk of chunkTextForSse(finalText)) {
        input.callbacks?.onDelta?.(chunk);
      }

      return {
        replyText: finalText,
        toolCalls,
        guardrail,
        latestInputs: currentInputsRef.value,
        roundsUsed,
      };
    },
  };
}

const OCR_SYSTEM_PROMPT = [
  '당신은 대한민국 국민연금 예상수령액 안내문 및 증권사 잔고 캡처 이미지에서 숫자 항목만 JSON으로 추출하는 파서입니다.',
  '절대 금지: 성명, 주민등록번호, 계좌번호, 전화번호, 주소, 증권사 고객번호 등 개인식별정보(PII)는 절대 출력하지 마세요.',
  '확인된 항목만 순수 JSON 객체({ "patch": { ... }, "notes": [] })로 응답하세요. 추측하거나 없는 숫자를 지어내지 마세요.',
  '허용 섹션/필드(금액은 모두 원(KRW) 정수):',
  '- pension: hasSpouse, currentAgeSelf, currentAgeSpouse, expectedMonthlyPensionSelf, expectedMonthlyPensionSpouse, claimTimingSelf, claimTimingSpouse',
  '- asset: totalInvestment, growthEtfRatio, dividendEtfRatio, overseasEtfRatio, holdings',
  '- accounts: selfIsaBalance, spouseIsaBalance, selfPersonalPensionBalance, spousePersonalPensionBalance, selfRetirementPensionBalance, spouseRetirementPensionBalance',
  '- transition: targetRetirementAgeSelf, expectedSeverancePay, spouseExpectedSeverancePay, preRetirementMonthlySavings, serviceYears, spouseServiceYears',
  '- cashflow: targetNetMonthlyLivingExpense, monthlyFixedExpense',
  '- realEstate: housingType, officiallyAssessedValue, leaseDeposit, monthlyRent, ownership',
  '- corporate: executiveCount, executiveSalaryMonthly, annualFixedMaintenanceFee',
].join('\n');

function extractBalancedJsonObjectFrom(text: string, start: number): string | null {
  if (start < 0 || text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function tryParseJsonRecord(candidate: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(candidate);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractJsonObjectFromText(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  for (const fenceMatch of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const fromFence = tryParseJsonRecord(fenceMatch[1].trim());
    if (fromFence) return fromFence;
  }
  const direct = tryParseJsonRecord(trimmed);
  if (direct) return direct;
  let cursor = 0;
  while (cursor < trimmed.length) {
    const start = trimmed.indexOf('{', cursor);
    if (start === -1) break;
    const balanced = extractBalancedJsonObjectFrom(trimmed, start);
    if (balanced) {
      const fromBalanced = tryParseJsonRecord(balanced);
      if (fromBalanced) return fromBalanced;
    }
    cursor = start + 1;
  }
  throw new Error('OCR 응답이 유효한 JSON 객체 형식이 아닙니다.');
}

export function createDefaultOcrAdapter(fetchImpl: typeof fetch = fetch): OcrProviderAdapter {
  return {
    async extract(input: OcrExtractInput): Promise<OcrExtractOutput> {
      const { route } = input;
      if (!route.apiKey) {
        throw new Error('NO_PROVIDER_KEY: OCR 처리를 위한 AI API 키가 서버에 설정되어 있지 않습니다.');
      }
      const b64 = input.imageBuffer.toString('base64');
      let text = '';

      if (route.provider === 'gemini') {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(route.model)}:generateContent`;
        const data = await fetchJsonChecked(
          url,
          { 'Content-Type': 'application/json', 'x-goog-api-key': route.apiKey },
          {
            systemInstruction: { parts: [{ text: OCR_SYSTEM_PROMPT }] },
            contents: [
              {
                role: 'user',
                parts: [
                  { text: '이 이미지에서 허용된 은퇴 시뮬레이션 수치 항목만 JSON으로 추출해 주세요.' },
                  { inlineData: { mimeType: input.mimeType, data: b64 } },
                ],
              },
            ],
            generationConfig: { responseMimeType: 'application/json' },
          },
          route.apiKey,
          input.timeoutMs,
          input.signal,
          fetchImpl
        );
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        const first = isPlainRecord(candidates[0]) ? candidates[0] : null;
        const content = first && isPlainRecord(first.content) ? first.content : null;
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        text = parts
          .filter((p): p is Record<string, unknown> => isPlainRecord(p) && typeof p.text === 'string')
          .map((p) => String(p.text))
          .join('\n');
      } else if (route.provider === 'openai') {
        const url = 'https://api.openai.com/v1/chat/completions';
        const data = await fetchJsonChecked(
          url,
          { 'Content-Type': 'application/json', Authorization: `Bearer ${route.apiKey}` },
          {
            model: route.model,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: OCR_SYSTEM_PROMPT },
              {
                role: 'user',
                content: [
                  { type: 'text', text: '이 이미지에서 허용된 은퇴 시뮬레이션 수치 항목만 JSON으로 추출해 주세요.' },
                  { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${b64}` } },
                ],
              },
            ],
          },
          route.apiKey,
          input.timeoutMs,
          input.signal,
          fetchImpl
        );
        const choices = Array.isArray(data.choices) ? data.choices : [];
        const first = isPlainRecord(choices[0]) ? choices[0] : null;
        const msg = first && isPlainRecord(first.message) ? first.message : null;
        text = msg && typeof msg.content === 'string' ? msg.content : '';
      } else {
        const url = 'https://api.anthropic.com/v1/messages';
        const data = await fetchJsonChecked(
          url,
          {
            'Content-Type': 'application/json',
            'x-api-key': route.apiKey,
            'anthropic-version': '2023-06-01',
          },
          {
            model: route.model,
            max_tokens: 1500,
            system: OCR_SYSTEM_PROMPT,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: input.mimeType, data: b64 },
                  },
                  {
                    type: 'text',
                    text: '이 이미지에서 허용된 은퇴 시뮬레이션 수치 항목만 JSON으로 추출해 주세요.',
                  },
                ],
              },
            ],
          },
          route.apiKey,
          input.timeoutMs,
          input.signal,
          fetchImpl
        );
        const blocks = Array.isArray(data.content) ? data.content : [];
        text = blocks
          .filter(
            (b): b is Record<string, unknown> =>
              isPlainRecord(b) && b.type === 'text' && typeof b.text === 'string'
          )
          .map((b) => String(b.text))
          .join('\n');
      }

      const parsed = extractJsonObjectFromText(scrubSecret(text, route.apiKey));
      const notes = Array.isArray(parsed.notes)
        ? parsed.notes.filter((n): n is string => typeof n === 'string').slice(0, 10)
        : [];
      const rawPatch = isPlainRecord(parsed.patch) ? parsed.patch : parsed;
      return { rawPatch, notes };
    },
  };
}
