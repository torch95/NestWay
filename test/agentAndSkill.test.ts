import {
  LEGAL_DISCLAIMER_KR,
  TIER1_SLOTS,
  advanceInterviewState,
  buildSystemPrompt,
  checkAssistantOutputGuardrails,
  createInterviewState,
  detectPii,
  executeTool,
  getInterviewStatus,
  listToolDefinitions,
} from '@nestway/agent';
import {
  PRESET_SCENARIOS,
  type SimulationInputs,
  parseScenarioJson,
} from '@nestway/engine';

declare function require(id: string): {
  spawnSync(
    cmd: string,
    args: string[],
    opts?: { input?: string; encoding?: string; cwd?: string }
  ): { status: number | null; stdout: string; stderr: string; error?: Error };
  existsSync(p: string): boolean;
  readFileSync(p: string, enc: string): string;
};
declare const process: { execPath: string; cwd(): string };

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

console.log('Running @nestway/agent & @nestway/skill Integration Tests...');

// 1. Tool registry & exact 6 tools
const defs = listToolDefinitions();
check(defs.length === 6, `Expected 6 tools, got ${defs.length}`);
const expectedToolNames = [
  'patch_profile',
  'run_retirement_diagnosis',
  'compute_plan_b',
  'compare_what_if',
  'diagnose_corporate_and_tax_cliffs',
  'export_scenario_json',
];
for (const name of expectedToolNames) {
  check(defs.some((d) => d.name === name), `Missing tool definition: ${name}`);
}

// 2. Patch profile & validation guards
const patchOk = executeTool('patch_profile', { presetId: 'standard-50-60' });
check(patchOk.ok === true, 'patch_profile standard-50-60 must succeed');
const baseInputs = (patchOk as { ok: true; data: { inputs: SimulationInputs } }).data.inputs;

const negRes = executeTool('patch_profile', {
  currentInputs: baseInputs,
  patch: { asset: { totalInvestment: -500 } },
});
check(!negRes.ok && negRes.error.code === 'NEGATIVE_VALUE', 'Negative asset must be rejected');

const ageRes = executeTool('patch_profile', {
  currentInputs: baseInputs,
  patch: { pension: { currentAgeSelf: 120 } },
});
check(!ageRes.ok && ageRes.error.code === 'AGE_OUT_OF_RANGE', 'Age > 99 must be rejected');

const protoRes = executeTool(
  'patch_profile',
  JSON.parse('{"patch":{"__proto__":{"polluted":true}}}')
);
check(!protoRes.ok && protoRes.error.code === 'FORBIDDEN_KEY', 'Prototype pollution key must be rejected');

const tooManyHoldings = Array.from({ length: 51 }, (_, i) => ({
  ticker: `T${i}`,
  name: `ETF ${i}`,
  market: 'KRX',
  amount: 1_000_000,
  category: 'INDEX',
  expenseRatio: 0.1,
  actualExpenseRatio: 0.1,
  dividendYield: 2,
  dividendCycle: 'Quarterly',
  expectedGrowthRate: 5,
  productType: 'domestic_listed',
}));
const holdingsRes = executeTool('patch_profile', {
  currentInputs: baseInputs,
  patch: { asset: { holdings: tooManyHoldings } },
});
check(!holdingsRes.ok && holdingsRes.error.code === 'TOO_MANY_HOLDINGS', '>50 holdings must be rejected');

const tooManyEvents = Array.from({ length: 6 }, (_, i) => ({
  id: `e${i}`,
  ageSelf: 60 + i,
  type: 'outflow',
  amount: 1_000_000,
  label: 'ev',
}));
const eventsRes = executeTool('patch_profile', {
  currentInputs: baseInputs,
  patch: { cashflow: { lumpSumEvents: tooManyEvents } },
});
check(!eventsRes.ok && eventsRes.error.code === 'TOO_MANY_EVENTS', '>5 lumpSumEvents must be rejected');

const unknownToolRes = executeTool('does_not_exist', {});
check(!unknownToolRes.ok && unknownToolRes.error.code === 'UNKNOWN_TOOL', 'Unknown tool must fail');

// 3. All 6 tools end-to-end
const diagRes = executeTool('run_retirement_diagnosis', { inputs: baseInputs, mcSamples: 20 });
check(diagRes.ok, 'run_retirement_diagnosis must succeed');
const diagData = (diagRes as { ok: true; data: { maxAccountingResidualAbs: number; disclaimer: string } }).data;
check(diagData.maxAccountingResidualAbs === 0, 'Diagnosis accounting residual must be 0');
check(diagData.disclaimer === LEGAL_DISCLAIMER_KR, 'Diagnosis must attach verbatim disclaimer');

const planBRes = executeTool('compute_plan_b', { inputs: baseInputs });
check(planBRes.ok, 'compute_plan_b must succeed');

const whatIfRes = executeTool('compare_what_if', {
  baselineInputs: baseInputs,
  includeMc: false,
  variants: [
    { label: '저축+100만', patch: { transition: { preRetirementMonthlySavings: 6_000_000 } } },
    { label: '생활비-50만', patch: { cashflow: { targetNetMonthlyLivingExpense: 4_500_000 } } },
  ],
});
check(whatIfRes.ok, 'compare_what_if must succeed');

const corpRefRes = executeTool('diagnose_corporate_and_tax_cliffs', {
  inputs: baseInputs,
  monthlyWorkIncomeForPensionCheck: 4_500_000,
});
check(corpRefRes.ok, 'diagnose_corporate_and_tax_cliffs must succeed');
const corpData = (corpRefRes as { ok: true; data: { noCorporation: boolean; corporateReferenceNote?: string; publicPensionWorkReduction?: { monthlyReduction: number } } }).data;
check(corpData.publicPensionWorkReduction?.monthlyReduction === 0, '4.5M monthly income < 5,193,511 -> 0 reduction');
if (corpData.noCorporation) {
  check(Boolean(corpData.corporateReferenceNote?.includes('참고치')), 'noCorporation must annotate 법인 미설립 참고치');
}

const exportRes = executeTool('export_scenario_json', {
  inputs: baseInputs,
  nowIso: '2026-12-29T00:00:00.000Z',
});
check(exportRes.ok, 'export_scenario_json must succeed');
const expData = (exportRes as {
  ok: true;
  data: { filename: string; json: string; byteLength: number; roundTripVerified: boolean; maxRoundTripDiffWon: number };
}).data;
check(expData.roundTripVerified && expData.maxRoundTripDiffWon === 0, 'Export round-trip must have 0-Won drift');
check(expData.byteLength <= 1_048_576, 'Export must be <= 1MB');
const parsedExport = parseScenarioJson(expData.json);
check(parsedExport.transition.targetRetirementAgeSelf === baseInputs.transition.targetRetirementAgeSelf, 'Exported JSON must round-trip cleanly');

// 4. Progressive Disclosure Interview FSM
let fsm = createInterviewState();
check(getInterviewStatus(fsm).stage === 'welcome', 'FSM starts at welcome');
fsm = advanceInterviewState(fsm, { type: 'start_tier1' });
check(getInterviewStatus(fsm).stage === 'tier1', 'FSM transitions to tier1');

// Attempting export before Tier 1 completion stays in tier1
fsm = advanceInterviewState(fsm, { type: 'request_export' });
check(getInterviewStatus(fsm).stage === 'tier1', 'FSM must block export before Tier 1 complete');

fsm = advanceInterviewState(fsm, { type: 'answer_slots', slots: [...TIER1_SLOTS] });
check(getInterviewStatus(fsm).tier1Complete === true, 'FSM tier1Complete after all 7 slots');
fsm = advanceInterviewState(fsm, { type: 'complete_diagnosis', triggeredBranches: ['corporate', 'plan_b'] });
check(getInterviewStatus(fsm).stage === 'tier2', 'FSM enters tier2 after diagnosis');
fsm = advanceInterviewState(fsm, { type: 'enter_branch', branch: 'corporate' });
fsm = advanceInterviewState(fsm, { type: 'complete_branch', branch: 'corporate' });
check(getInterviewStatus(fsm).exploredBranches.includes('corporate'), 'FSM records explored branch');
fsm = advanceInterviewState(fsm, { type: 'mark_exported' });
check(getInterviewStatus(fsm).stage === 'export' && getInterviewStatus(fsm).exported === true, 'FSM reaches export stage');

const prompt = buildSystemPrompt(getInterviewStatus(fsm));
check(prompt.includes('No-Math-by-LLM'), 'System prompt must enforce No-Math-by-LLM');
check(prompt.includes('중복 복리 주의'), 'System prompt must warn about duplicate compounding');
check(prompt.includes('세무사법 제2조') && prompt.includes('자본시장법 제6조'), 'System prompt must include legal disclaimer');
check(!prompt.includes('ENGINE_ANALYSIS_REPORT'), 'System prompt must never cite stale ENGINE_ANALYSIS_REPORT');

// 5. Guardrails & PII detection (no raw echo)
const fakeRrn = ['900101', '2345678'].join('-');
const fakePhone = ['010', '9876', '5432'].join('-');
const pii = detectPii(`제 번호는 ${fakePhone} 주민번호 ${fakeRrn}`);
check(pii.detectedTypes.includes('rrn') && pii.detectedTypes.includes('mobile_phone'), 'PII detector must catch RRN and phone');
const badOut = checkAssistantOutputGuardrails(`SCHD 지금 사세요 형식적 매매로 세금 회피 보장 ${fakeRrn}`);
check(!badOut.safe, 'Unsafe assistant output must fail guardrails');
for (const w of badOut.warnings) {
  check(!w.includes(fakeRrn) && !w.includes(fakePhone), 'Warnings must not echo raw PII');
}

// 6. Bundled @nestway/skill CLI & MCP real child-process tests
const fs = require('fs');
const cp = require('child_process');
const cliPath = 'packages/skill/dist/cli.mjs';
const mcpPath = 'packages/skill/dist/mcp.mjs';

if (fs.existsSync(cliPath) && fs.existsSync(mcpPath)) {
  // 6a. CLI --list-tools
  const cliList = cp.spawnSync(process.execPath, [cliPath, '--list-tools'], { encoding: 'utf8' });
  check(cliList.status === 0, `CLI --list-tools failed: ${cliList.stderr}`);
  const parsedList = JSON.parse(cliList.stdout) as { tools: unknown[] };
  check(parsedList.tools.length === 6, 'CLI --list-tools must return 6 tools');

  // 6b. CLI --preset --json
  const cliPreset = cp.spawnSync(process.execPath, [cliPath, '--preset', 'standard-50-60', '--json'], { encoding: 'utf8' });
  check(cliPreset.status === 0, `CLI --preset failed: ${cliPreset.stderr}`);
  const presetDiag = JSON.parse(cliPreset.stdout) as { maxAccountingResidualAbs: number };
  check(presetDiag.maxAccountingResidualAbs === 0, 'CLI preset diagnosis residual must be 0');

  // 6c. CLI --tool patch_profile
  const cliTool = cp.spawnSync(
    process.execPath,
    [cliPath, '--tool', 'patch_profile', '--args', '{"presetId":"corp-100-focus"}'],
    { encoding: 'utf8' }
  );
  check(cliTool.status === 0, `CLI --tool failed: ${cliTool.stderr}`);
  const toolOut = JSON.parse(cliTool.stdout) as { appliedPresetId: string };
  check(toolOut.appliedPresetId === 'corp-100-focus', 'CLI --tool preset mismatch');

  // 6d. CLI --export
  const cliExp = cp.spawnSync(process.execPath, [cliPath, '--export', '--preset', 'standard-50-60'], { encoding: 'utf8' });
  check(cliExp.status === 0, `CLI --export failed: ${cliExp.stderr}`);
  const rt = parseScenarioJson(cliExp.stdout);
  check(rt.transition.targetRetirementAgeSelf === PRESET_SCENARIOS.find((p) => p.id === 'standard-50-60')!.inputs.transition.targetRetirementAgeSelf, 'CLI export round-trip mismatch');

  // 6e. CLI bad flag exits non-zero
  const cliBad = cp.spawnSync(process.execPath, [cliPath, '--nonexistent-flag'], { encoding: 'utf8' });
  check(cliBad.status !== 0, 'CLI bad flag must exit non-zero');

  // 6f. MCP stdio JSON-RPC 2.0 end-to-end
  const mcpLines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'patch_profile', arguments: { presetId: 'standard-50-60' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'patch_profile', arguments: { patch: { asset: { totalInvestment: -10 } } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }),
    '{bad json',
    JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'nonexistent/method' }),
    JSON.stringify({ jsonrpc: '2.0', id: 9 }),
  ].join('\n') + '\n';

  const mcpRun = cp.spawnSync(process.execPath, [mcpPath], { input: mcpLines, encoding: 'utf8' });
  check(mcpRun.status === 0, `MCP server must exit 0 on EOF, got ${mcpRun.status} stderr=${mcpRun.stderr}`);

  const outLines = mcpRun.stdout.trim().split('\n').filter(Boolean);
  // 11 input lines, 1 notification -> EXACTLY 10 JSON-RPC responses (zero bytes for notifications/initialized!)
  check(outLines.length === 10, `Expected exactly 10 MCP responses (0 for notification), got ${outLines.length}: ${mcpRun.stdout}`);

  const responses = outLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const byId = new Map<unknown, Record<string, unknown>>(responses.map((r) => [r.id, r]));

  const initResp = byId.get(1)?.result as { protocolVersion: string; serverInfo: { name: string; version: string } };
  check(initResp.protocolVersion === '2024-11-05', 'MCP protocolVersion must be 2024-11-05');
  check(initResp.serverInfo.name === 'nestway-skill-mcp' && initResp.serverInfo.version === '1.2.26', 'MCP serverInfo mismatch');

  check(JSON.stringify(byId.get(2)?.result) === '{}', 'MCP ping must return {}');

  const listResp = byId.get(3)?.result as { tools: unknown[] };
  check(listResp.tools.length === 6, 'MCP tools/list must return 6 tools');

  const callOk = byId.get(4)?.result as { isError: boolean; content: Array<{ text: string }> };
  check(callOk.isError === false && JSON.parse(callOk.content[0].text).appliedPresetId === 'standard-50-60', 'MCP tools/call success mismatch');

  const callErr = byId.get(5)?.result as { isError: boolean; content: Array<{ text: string }> };
  check(callErr.isError === true && JSON.parse(callErr.content[0].text).code === 'NEGATIVE_VALUE', 'MCP domain error must return isError=true');

  check((byId.get(6)?.error as { code: number })?.code === -32602, 'MCP unknown tool must return -32602');
  check((byId.get(7)?.error as { code: number })?.code === -32602, 'MCP missing tool name must return -32602');

  const parseErr = responses.find((r) => (r.error as { code?: number })?.code === -32700);
  check(Boolean(parseErr && parseErr.id === null), 'MCP parse error must return -32700 with id null');

  check((byId.get(8)?.error as { code: number })?.code === -32601, 'MCP unknown method must return -32601');
  check((byId.get(9)?.error as { code: number })?.code === -32600, 'MCP invalid request must return -32600');
} else {
  throw new Error('packages/skill/dist/{cli,mcp}.mjs missing — run npm run build -w @nestway/skill first.');
}

console.log('ALL @nestway/agent & @nestway/skill checks passed!');
