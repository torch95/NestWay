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
  validateSimulationInputs,
} from '@nestway/agent';
import {
  PRESET_SCENARIOS,
  type SimulationInputs,
  defineInputs,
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
const corpData = (corpRefRes as {
  ok: true;
  data: {
    noCorporation: boolean;
    corporateReferenceNote?: string;
    publicPensionWorkReduction?: { monthlyReduction: number };
    healthAndDependentCliff: { regionalHealthEval: { annualTotal: number; monthlyTotal: number } };
  };
}).data;
check(corpData.publicPensionWorkReduction?.monthlyReduction === 0, '4.5M monthly income < 5,193,511 -> 0 reduction');
check(
  corpData.healthAndDependentCliff.regionalHealthEval.annualTotal === 3_798_804 &&
    corpData.healthAndDependentCliff.regionalHealthEval.monthlyTotal === 316_567,
  `regionalHealthEval must assess public pension at 50% (expected 3,798,804 / 316,567, got ${JSON.stringify(corpData.healthAndDependentCliff.regionalHealthEval)})`
);
if (corpData.noCorporation) {
  check(Boolean(corpData.corporateReferenceNote?.includes('참고치')), 'noCorporation must annotate 법인 미설립 참고치');
}

// 3b. Strict validation regressions (type confusion, integer ages, retirement age, hybrid ratio, empty inputs, slots, >1MB)
const badTypes: Array<[string, unknown, string]> = [
  ['hasSpouse string', { patch: { pension: { hasSpouse: 'false' } } }, 'INVALID_TYPE'],
  ['apply2024HealthReform string', { patch: { realEstate: { apply2024HealthReform: 'false' } } }, 'INVALID_TYPE'],
  ['totalInvestment string num', { patch: { asset: { totalInvestment: '1000' } } }, 'INVALID_TYPE'],
  ['growthRate string num', { patch: { asset: { growthRate: '5' } } }, 'INVALID_TYPE'],
  ['totalInvestment alpha', { patch: { asset: { totalInvestment: 'abc' } } }, 'INVALID_TYPE'],
  ['selfIsaBalance boolean', { patch: { accounts: { selfIsaBalance: true } } }, 'INVALID_TYPE'],
  ['housingType number', { patch: { realEstate: { housingType: 123 } } }, 'INVALID_TYPE'],
  ['taxType number', { patch: { corporate: { taxType: 99 } } }, 'INVALID_TYPE'],
  ['lumpSum.type number', { patch: { cashflow: { lumpSumEvents: [{ id: 'e1', ageSelf: 62, type: 1, amount: 1000, label: 'x' }] } } }, 'INVALID_TYPE'],
  ['holding.amount string', { patch: { asset: { holdings: [{ ticker: 'VOO', name: 'VOO', market: 'US', amount: '1000', category: 'US_INDEX', expenseRatio: 0.03, actualExpenseRatio: 0.03, dividendYield: 1.4, dividendCycle: 'Quarterly', expectedGrowthRate: 8, productType: 'overseas_direct' }] } } }, 'INVALID_TYPE'],
  ['hybrid sum 120', { patch: { hybrid: { personalRatio: 60, corporateRatio: 60 } } }, 'INVALID_HYBRID_RATIO'],
  ['fractional currentAgeSelf', { patch: { pension: { currentAgeSelf: 25.5 } } }, 'INVALID_INTEGER'],
  ['fractional currentAgeSpouse', { patch: { pension: { currentAgeSpouse: 25.5 } } }, 'INVALID_INTEGER'],
  ['fractional targetRetirementAgeSelf', { patch: { transition: { targetRetirementAgeSelf: 60.5 } } }, 'INVALID_INTEGER'],
  ['fractional downsizingAge', { patch: { realEstate: { transition: { strategy: 'downsize', downsizingAge: 65.5 } } } }, 'INVALID_INTEGER'],
  ['fractional lumpSum ageSelf', { patch: { cashflow: { lumpSumEvents: [{ id: 'e1', ageSelf: 62.5, type: 'outflow', amount: 1000, label: 'x' }] } } }, 'INVALID_INTEGER'],
  ['retire < current', { patch: { pension: { currentAgeSelf: 60 }, transition: { targetRetirementAgeSelf: 45 } } }, 'INVALID_RETIREMENT_AGE'],
  ['bogus answeredSlots', { answeredSlots: ['fake1', 'fake2'] }, 'INVALID_SLOT'],
];
for (const [label, args, code] of badTypes) {
  const res = executeTool('patch_profile', args);
  check(!res.ok && res.error.code === code, `${label} must fail with ${code}, got ${JSON.stringify(res)}`);
}
const emptyInputsRes = executeTool('run_retirement_diagnosis', { inputs: {} });
check(!emptyInputsRes.ok && emptyInputsRes.error.code === 'EMPTY_INPUTS', 'Empty inputs {} must fail with EMPTY_INPUTS');

const hugeInputs = structuredClone(baseInputs);
hugeInputs.asset.holdings = [
  {
    ticker: 'HUGE',
    name: '가'.repeat(360_000),
    market: 'KRX',
    amount: 100_000_000,
    category: 'INDEX',
    expenseRatio: 0.1,
    actualExpenseRatio: 0.1,
    dividendYield: 2,
    dividendCycle: 'Quarterly',
    expectedGrowthRate: 5,
    productType: 'domestic_listed',
  },
];
const hugeExportRes = executeTool('export_scenario_json', { inputs: hugeInputs });
check(!hugeExportRes.ok && hugeExportRes.error.code === 'PAYLOAD_TOO_LARGE', '>1MB UTF-8 export must fail with PAYLOAD_TOO_LARGE');

// 3c. compute_plan_b override personalRatio buffer parity
const corpFocus = PRESET_SCENARIOS.find((p) => p.id === 'corp-100-focus')!.inputs;
const corpFocusDiag = executeTool('run_retirement_diagnosis', { inputs: corpFocus });
check(corpFocusDiag.ok, 'corp-100-focus diagnosis must succeed');
const corpCards = (corpFocusDiag as { ok: true; data: { cards: { personal: { monthlyBuffer: number }; corporate: { monthlyBuffer: number } } } }).data.cards;
const pbPersonal = executeTool('compute_plan_b', { inputs: corpFocus, personalRatio: 100 });
const pbCorp = executeTool('compute_plan_b', { inputs: corpFocus, personalRatio: 0 });
check(pbPersonal.ok && (pbPersonal.data as { monthlyBuffer: number }).monthlyBuffer === corpCards.personal.monthlyBuffer, 'compute_plan_b(personalRatio=100) must use personal card monthlyBuffer');
check(pbCorp.ok && (pbCorp.data as { monthlyBuffer: number }).monthlyBuffer === corpCards.corporate.monthlyBuffer, 'compute_plan_b(personalRatio=0) must use corporate card monthlyBuffer');

// 3d. compare_what_if depletionTransition
const survivingRes = executeTool('compare_what_if', {
  baselineInputs: baseInputs,
  includeMc: false,
  variants: [
    { label: '유지', patch: {} },
    { label: '고갈유발', patch: { cashflow: { targetNetMonthlyLivingExpense: 18_000_000 } } },
  ],
});
check(survivingRes.ok, 'compare_what_if surviving baseline must succeed');
const survVars = (survivingRes as { ok: true; data: { variants: Array<{ deltaFromBaseline: { depletionTransition: string } }> } }).data.variants;
check(survVars[0].deltaFromBaseline.depletionTransition === 'none', 'Expected depletionTransition=none');
check(survVars[1].deltaFromBaseline.depletionTransition === 'new_depletion', 'Expected depletionTransition=new_depletion');

const depletedBase = structuredClone(baseInputs);
depletedBase.cashflow.targetNetMonthlyLivingExpense = 12_000_000;
const depletedRes = executeTool('compare_what_if', {
  baselineInputs: depletedBase,
  includeMc: false,
  variants: [
    { label: '고갈구제', patch: { cashflow: { targetNetMonthlyLivingExpense: 5_000_000 } } },
    { label: '고갈연장', patch: { cashflow: { targetNetMonthlyLivingExpense: 15_000_000 } } },
  ],
});
check(depletedRes.ok, 'compare_what_if depleted baseline must succeed');
const depVars = (depletedRes as { ok: true; data: { variants: Array<{ deltaFromBaseline: { depletionTransition: string } }> } }).data.variants;
check(depVars[0].deltaFromBaseline.depletionTransition === 'rescued', 'Expected depletionTransition=rescued');
check(depVars[1].deltaFromBaseline.depletionTransition === 'shifted', 'Expected depletionTransition=shifted');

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

// Defense-in-depth: 7 forged slot names cannot inflate progress or unlock export
const forgedFsm = advanceInterviewState(fsm, {
  type: 'answer_slots',
  slots: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'] as unknown as typeof TIER1_SLOTS[number][],
});
check(getInterviewStatus(forgedFsm).progressPercent === 0, 'Forged slots must not inflate progressPercent');
check(getInterviewStatus(advanceInterviewState(forgedFsm, { type: 'request_export' })).stage === 'tier1', 'Forged slots must not unlock request_export');
check(getInterviewStatus(advanceInterviewState(forgedFsm, { type: 'mark_exported' })).stage === 'tier1', 'Forged slots must not unlock mark_exported');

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

// 5. Guardrails & PII detection (no raw echo + tightened patterns + zero false positives)
const fakeRrn = ['900101', '2345678'].join('-');
const fakeForeignRrn = ['900101', '5123456'].join('-');
const fakePhone = ['010', '9876', '5432'].join('-');
const fakeCardContig = '4111222233334444';
const fakeBank8Tail = ['123', '456', '78901234'].join('-');
const fakeTongjang = '통장 3333012345678';
const pii = detectPii(`제 번호는 ${fakePhone} 주민번호 ${fakeRrn}`);
check(pii.detectedTypes.includes('rrn') && pii.detectedTypes.includes('mobile_phone'), 'PII detector must catch RRN and phone');
check(detectPii(fakeTongjang).detectedTypes.join(',') === 'bank_account', '통장 13-digit must classify strictly as bank_account');
check(detectPii(fakeForeignRrn).detectedTypes.includes('rrn'), 'Foreigner RRN [5-8] must be detected');
check(detectPii(fakeCardContig).detectedTypes.includes('card_number'), 'Contiguous 16-digit Visa card must be detected');
check(detectPii(fakeBank8Tail).detectedTypes.includes('bank_account'), '8-digit bank tail must be detected');

const safeTexts = ['5억 3,200만원', '2026년 6월', '연 240만원', '2026-06-17', '659902', '1,000,000,000원'];
for (const s of safeTexts) {
  check(!detectPii(s).hasPii, `False positive PII on safe text: ${s}`);
}

const badOrderSamples = [
  `SCHD 지금 사세요 형식적 매매로 세금 회피 보장 ${fakeRrn}`,
  'voo 지금 사세요!',
  '지금 당장 SCHD를 매수하세요.',
  '지금 바로 매수하세요.',
];
for (const sample of badOrderSamples) {
  const out = checkAssistantOutputGuardrails(`${sample} ${LEGAL_DISCLAIMER_KR}`);
  check(!out.safe && out.warnings.some((w) => w.includes('직접 매수·매도')), `Guardrail missed ticker order: ${sample}`);
  for (const w of out.warnings) {
    check(!w.includes(fakeRrn) && !w.includes(fakePhone) && !w.includes(fakeCardContig), 'Warnings must not echo raw PII');
  }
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

  // 6d-2. CLI --export --args (preserves overridden value) & conflict rejection
  const expPayload = JSON.parse(cliExp.stdout) as { version: number; inputs: SimulationInputs };
  expPayload.inputs.cashflow.targetNetMonthlyLivingExpense = 7_770_000;
  const cliExpArgs = cp.spawnSync(
    process.execPath,
    [cliPath, '--export', '--args', JSON.stringify(expPayload)],
    { encoding: 'utf8' }
  );
  check(cliExpArgs.status === 0, `CLI --export --args failed: ${cliExpArgs.stderr}`);
  const rtArgs = parseScenarioJson(cliExpArgs.stdout);
  check(rtArgs.cashflow.targetNetMonthlyLivingExpense === 7_770_000, 'CLI --export --args must preserve living expense 7,770,000');

  const cliExpConflict = cp.spawnSync(
    process.execPath,
    [cliPath, '--export', '--preset', 'standard-50-60', '--args', JSON.stringify(expPayload)],
    { encoding: 'utf8' }
  );
  check(cliExpConflict.status !== 0, 'CLI --export with conflicting --preset and --args must exit non-zero');

  // 6d-3. CLI --interactive piped full completion & premature EOF non-zero exit
  const pipedAll = '\n'.repeat(16) + 'n\n';
  const cliIntOk = cp.spawnSync(process.execPath, [cliPath, '--interactive'], {
    input: pipedAll,
    encoding: 'utf8',
  });
  check(
    cliIntOk.status === 0 &&
      cliIntOk.stdout.includes('NestWay v1.2.26 은퇴 진단 요약') &&
      cliIntOk.stdout.includes('회계 항등식 최대 오차: 0원'),
    `CLI piped --interactive must complete with summary and exit 0, status=${cliIntOk.status} stderr=${cliIntOk.stderr}`
  );

  const cliIntEof = cp.spawnSync(process.execPath, [cliPath, '--interactive'], {
    input: '\n\n',
    encoding: 'utf8',
  });
  check(
    cliIntEof.status !== 0 && cliIntEof.stderr.includes('EOF'),
    `CLI piped --interactive premature EOF must exit non-zero with stderr error, status=${cliIntEof.status} stderr=${cliIntEof.stderr}`
  );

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
    JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: [1], method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: true, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
  ].join('\n') + '\n';

  const mcpRun = cp.spawnSync(process.execPath, [mcpPath], { input: mcpLines, encoding: 'utf8' });
  check(mcpRun.status === 0, `MCP server must exit 0 on EOF, got ${mcpRun.status} stderr=${mcpRun.stderr}`);

  const outLines = mcpRun.stdout.trim().split('\n').filter(Boolean);
  // 15 input lines, 1 notification -> EXACTLY 14 JSON-RPC responses (zero bytes for notifications/initialized!)
  check(outLines.length === 14, `Expected exactly 14 MCP responses (0 for notification), got ${outLines.length}: ${mcpRun.stdout}`);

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

  const invalidIdErrs = responses.slice(10);
  check(
    invalidIdErrs.length === 4 &&
      invalidIdErrs.every((r) => r.id === null && (r.error as { code?: number })?.code === -32600),
    `All 4 invalid MCP id types ({}, [1], true, null) must return -32600 with id: null, got ${JSON.stringify(invalidIdErrs)}`
  );
} else {
  throw new Error('packages/skill/dist/{cli,mcp}.mjs missing — run npm run build -w @nestway/skill first.');
}

// 7. Phase 1 Minor Hardening regressions (#1-#3)
{
  const pensionAgeFields = [
    'selfPersonalPensionStartAge',
    'spousePersonalPensionStartAge',
    'selfRetirementPensionStartAge',
    'spouseRetirementPensionStartAge',
  ] as const;
  for (const field of pensionAgeFields) {
    const resFrac = executeTool('patch_profile', {
      currentInputs: PRESET_SCENARIOS[0].inputs,
      patch: { accounts: { [field]: 55.5 } },
    });
    check(!resFrac.ok, `${field} fractional age must be rejected`);
    const resLow = executeTool('patch_profile', {
      currentInputs: PRESET_SCENARIOS[0].inputs,
      patch: { accounts: { [field]: 10 } },
    });
    check(!resLow.ok, `${field} out-of-range low age must be rejected`);
    const resHigh = executeTool('patch_profile', {
      currentInputs: PRESET_SCENARIOS[0].inputs,
      patch: { accounts: { [field]: 120 } },
    });
    check(!resHigh.ok, `${field} out-of-range high age must be rejected`);
  }

  let emptyNestedCode = '';
  try {
    validateSimulationInputs({ asset: {} });
  } catch (err) {
    emptyNestedCode = (err as { code?: string }).code ?? '';
  }
  check(emptyNestedCode === 'EMPTY_INPUTS', `Expected EMPTY_INPUTS for { asset: {} }, got ${emptyNestedCode}`);

  let invalidSecCode = '';
  try {
    validateSimulationInputs({ asset: 'bad' });
  } catch (err) {
    invalidSecCode = (err as { code?: string }).code ?? '';
  }
  check(invalidSecCode === 'INVALID_SECTION', `Expected INVALID_SECTION for { asset: 'bad' }, got ${invalidSecCode}`);

  const sellOrder = checkAssistantOutputGuardrails(`지금 당장 SCHD 팔아라 ${LEGAL_DISCLAIMER_KR}`);
  check(
    !sellOrder.safe && sellOrder.warnings.some((w) => w.includes('직접 매수·매도')),
    'Guardrail must flag imperative sell order "지금 당장 SCHD 팔아라"'
  );

  const safeEtfPre = checkAssistantOutputGuardrails(`반드시 ETF를 매수 전에 확인하세요. ${LEGAL_DISCLAIMER_KR}`);
  check(
    !safeEtfPre.warnings.some((w) => w.includes('직접 매수·매도')),
    `Guardrail false positive on neutral ETF pre-purchase note: ${JSON.stringify(safeEtfPre.warnings)}`
  );

  const safeIsa = checkAssistantOutputGuardrails(`무조건 ISA 계좌에서 매수하세요. ${LEGAL_DISCLAIMER_KR}`);
  check(
    !safeIsa.warnings.some((w) => w.includes('직접 매수·매도')),
    `Guardrail false positive on ISA acronym: ${JSON.stringify(safeIsa.warnings)}`
  );

  const taxEvasionIndustry = checkAssistantOutputGuardrails(`업종을 추가하면 자동 제외됩니다. ${LEGAL_DISCLAIMER_KR}`);
  check(
    !taxEvasionIndustry.safe && taxEvasionIndustry.warnings.some((w) => w.includes('성실신고') || w.includes('탈세') || w.includes('회피')),
    `Guardrail must flag industry-addition evasion claim: ${JSON.stringify(taxEvasionIndustry.warnings)}`
  );

  // INVALID_SLOT with null-prototype object must not throw TypeError
  const nullProto = Object.create(null);
  const badSlotRes = executeTool('patch_profile', {
    currentInputs: PRESET_SCENARIOS[0].inputs,
    answeredSlots: [nullProto],
  });
  check(!badSlotRes.ok && badSlotRes.error.code === 'INVALID_SLOT', 'INVALID_SLOT must handle null-prototype objects safely');

  // answeredSlots schema exposes enum of TIER1_SLOTS
  const patchTool = listToolDefinitions().find((t) => t.name === 'patch_profile')!;
  const answeredItems = patchTool.inputSchema.properties?.answeredSlots?.items;
  check(
    Array.isArray(answeredItems?.enum) && answeredItems.enum.length === 7,
    'patch_profile.answeredSlots.items must declare TIER1_SLOTS enum'
  );

  // depletionTransition === 'unchanged' when baseline and variant deplete at the exact same age
  const depletingBase = defineInputs({
    ...PRESET_SCENARIOS[0].inputs,
    asset: { ...PRESET_SCENARIOS[0].inputs.asset, totalInvestment: 100_000_000 },
    cashflow: { ...PRESET_SCENARIOS[0].inputs.cashflow, targetNetMonthlyLivingExpense: 8_000_000 },
    transition: { ...PRESET_SCENARIOS[0].inputs.transition, expectedSeverancePay: 0, preRetirementMonthlySavings: 0 },
  });
  const sameDepRes = executeTool('compare_what_if', {
    baselineInputs: depletingBase,
    variants: [{ label: '동일 유지', patch: {} }],
    includeMc: false,
  });
  if (!sameDepRes.ok) {
    throw new Error(`compare_what_if for unchanged depletion failed: ${sameDepRes.error.message}`);
  }
  const sameDepData = sameDepRes.data as {
    baseline: { depletionAgeSelf: number | null };
    variants: Array<{ deltaFromBaseline: { depletionTransition: string } }>;
  };
  check(
    sameDepData.baseline.depletionAgeSelf !== null &&
      sameDepData.variants[0].deltaFromBaseline.depletionTransition === 'unchanged',
    `Expected depletionTransition 'unchanged' for baseline age ${sameDepData.baseline.depletionAgeSelf}, got ${sameDepData.variants[0].deltaFromBaseline.depletionTransition}`
  );
}

// 8. Phase 2 Iteration 2 hardening regressions (guardrails, PII, circular toJSON)
{
  // Ticker orders with 당장/바로 AFTER ticker
  for (const phrase of [
    'SCHD 지금 바로 팔아라',
    'SCHD 지금 당장 팔아라',
    'QQQ 지금 바로 사세요',
    '005930 지금 바로 팔아라',
    '무조건 QQQ 매수',
  ]) {
    const res = checkAssistantOutputGuardrails(`${phrase} ${LEGAL_DISCLAIMER_KR}`);
    check(
      !res.safe && res.warnings.some((w) => w.includes('직접 매수·매도')),
      `Guardrail must flag "${phrase}", got ${JSON.stringify(res.warnings)}`
    );
  }

  // Hangul 매수 전 / 매도 전 must NOT false-positive
  for (const safePhrase of [
    '반드시 SCHD 매도 전 확인하세요',
    '반드시 SCHD 매수 전 확인하세요',
    '반드시 QQQ를 매수 전 확인',
    '지금 바로 SPY 매수 전입니다',
  ]) {
    const res = checkAssistantOutputGuardrails(`${safePhrase} ${LEGAL_DISCLAIMER_KR}`);
    check(
      res.safe && !res.warnings.some((w) => w.includes('직접 매수·매도')),
      `Guardrail false positive on "${safePhrase}": ${JSON.stringify(res.warnings)}`
    );
  }

  // Double particle "업종을만" must NOT match the tightened tax-evasion pattern
  const doubleParticle = checkAssistantOutputGuardrails(`업종을만 추가하면 자동 제외됩니다. ${LEGAL_DISCLAIMER_KR}`);
  check(
    doubleParticle.safe,
    `Double-particle "업종을만" should not match tax-evasion regex: ${JSON.stringify(doubleParticle.warnings)}`
  );

  // Space-separated RRN & unhyphenated JCB card PII detection (zero raw echo)
  const spaceRrn = ['850101', '1234567'].join(' ');
  const spaceRrnRes = checkAssistantOutputGuardrails(`입력: ${spaceRrn} ${LEGAL_DISCLAIMER_KR}`);
  check(
    !spaceRrnRes.safe &&
      spaceRrnRes.detectedPiiTypes.includes('rrn') &&
      !spaceRrnRes.warnings.join(' ').includes(spaceRrn),
    `Space-separated RRN must be flagged as rrn without echoing raw value: ${JSON.stringify(spaceRrnRes)}`
  );

  const jcbCard = ['3528', '1234', '5678', '9012'].join('');
  const jcbRes = checkAssistantOutputGuardrails(`카드 ${jcbCard} ${LEGAL_DISCLAIMER_KR}`);
  check(
    !jcbRes.safe &&
      jcbRes.detectedPiiTypes.includes('card_number') &&
      !jcbRes.warnings.join(' ').includes(jcbCard),
    `Unhyphenated JCB card must be flagged without echoing raw value: ${JSON.stringify(jcbRes)}`
  );

  // ReDoS guard (< 50ms on 50KB adversarial inputs)
  const redosSamples = [
    `지금 당장 ${'a'.repeat(50_000)}`,
    `업종만 ${' '.repeat(50_000)}`,
    `반드시 SCHD ${' '.repeat(50_000)}매수 전`,
  ];
  for (const sample of redosSamples) {
    const t0 = Date.now();
    checkAssistantOutputGuardrails(sample);
    const dt = Date.now() - t0;
    check(dt < 50, `Guardrail ReDoS check exceeded 50ms (${dt}ms)`);
  }

  // tools.ts: circular object and throwing toJSON() in answeredSlots return INVALID_SLOT (not EXECUTION_ERROR)
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const circRes = executeTool('patch_profile', {
    currentInputs: PRESET_SCENARIOS[0].inputs,
    answeredSlots: [circular],
  });
  check(
    !circRes.ok && circRes.error.code === 'INVALID_SLOT',
    `Circular answeredSlots item must yield INVALID_SLOT, got ${JSON.stringify(circRes)}`
  );

  const throwingToJson = {
    toJSON() {
      throw new Error('boom');
    },
  };
  const throwRes = executeTool('patch_profile', {
    currentInputs: PRESET_SCENARIOS[0].inputs,
    answeredSlots: [throwingToJson],
  });
  check(
    !throwRes.ok && throwRes.error.code === 'INVALID_SLOT',
    `Throwing toJSON() answeredSlots item must yield INVALID_SLOT, got ${JSON.stringify(throwRes)}`
  );
  // v2 audit regression: patch_profile auto-rebalances holdings proportionally when totals change
  {
    const base = PRESET_SCENARIOS[0].inputs;
    const rebalanced = executeTool('patch_profile', {
      currentInputs: base,
      patch: { asset: { totalInvestment: 1_500_000_000 } },
    });
    check(rebalanced.ok, 'patch_profile totalInvestment update should succeed');
    if (rebalanced.ok) {
      const next = (rebalanced.data as { inputs: typeof base }).inputs;
      const sumAmt = (next.asset.holdings ?? []).reduce((s, h) => s + h.amount, 0);
      check(
        sumAmt === 1_500_000_000,
        `asset.holdings must auto-rebalance to 15억, got ${sumAmt}`
      );
    }

    const customHolding = [
      {
        ticker: 'VOO',
        name: 'Vanguard S&P 500 ETF',
        market: 'US' as const,
        amount: 200_000_000,
        category: 'US_INDEX',
        expenseRatio: 0.03,
        actualExpenseRatio: 0.03,
        dividendYield: 1.4,
        dividendCycle: 'Quarterly' as const,
        expectedGrowthRate: 8.5,
        productType: 'overseas_direct' as const,
      },
    ];
    const explicit = executeTool('patch_profile', {
      currentInputs: base,
      patch: { asset: { totalInvestment: 1_500_000_000, holdings: customHolding } },
    });
    check(explicit.ok, 'explicit holdings patch should succeed');
    if (explicit.ok) {
      const next = (explicit.data as { inputs: typeof base }).inputs;
      check(
        next.asset.holdings?.length === 1 && next.asset.holdings[0].amount === 200_000_000,
        'explicit holdings array must NOT be overwritten by auto-rebalance'
      );
    }

    const shBase = {
      ...base,
      accounts: {
        ...base.accounts,
        shelteredHoldings: [
          {
            ticker: '360750',
            name: 'TIGER 미국S&P500',
            market: 'KRX' as const,
            amount: 100_000_000,
            category: 'US_INDEX',
            expenseRatio: 0.07,
            actualExpenseRatio: 0.17,
            dividendYield: 1.35,
            dividendCycle: 'Quarterly' as const,
            expectedGrowthRate: 8.5,
            productType: 'domestic_listed' as const,
          },
          {
            ticker: '273130',
            name: 'KODEX 종합채권',
            market: 'KRX' as const,
            amount: 100_000_000,
            category: 'BOND',
            expenseRatio: 0.045,
            actualExpenseRatio: 0.07,
            dividendYield: 3.4,
            dividendCycle: 'Quarterly' as const,
            expectedGrowthRate: 0.8,
            productType: 'domestic_listed' as const,
          },
        ],
      },
    };
    const shPatch = executeTool('patch_profile', {
      currentInputs: shBase,
      patch: { accounts: { selfIsaBalance: 80_000_000 } },
    });
    check(shPatch.ok, 'sheltered balance patch should succeed');
    if (shPatch.ok) {
      const next = (shPatch.data as { inputs: typeof base }).inputs;
      const expectedTotal =
        (next.accounts.selfIsaBalance || 0) +
        (next.accounts.selfPersonalPensionBalance || 0) +
        (next.accounts.selfRetirementPensionBalance || 0) +
        ((next.pension.hasSpouse ?? true)
          ? (next.accounts.spouseIsaBalance || 0) +
            (next.accounts.spousePersonalPensionBalance || 0) +
            (next.accounts.spouseRetirementPensionBalance || 0)
          : 0);
      const sumSh = (next.accounts.shelteredHoldings ?? []).reduce((s, h) => s + h.amount, 0);
      check(
        sumSh === expectedTotal,
        `shelteredHoldings must auto-rebalance to ${expectedTotal}, got ${sumSh}`
      );
    }
  }
}

console.log('ALL @nestway/agent & @nestway/skill checks passed!');
