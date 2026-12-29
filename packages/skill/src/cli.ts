import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  type DeepPartial,
  LEGAL_DISCLAIMER_KR,
  PII_MINIMIZATION_WARNING_KR,
  TIER1_QUESTIONS,
  executeTool,
  listToolDefinitions,
} from '@nestway/agent';
import {
  PRESET_SCENARIOS,
  type SimulationInputs,
  parseScenarioJson,
} from '@nestway/engine';

interface ParsedFlags {
  help: boolean;
  listTools: boolean;
  json: boolean;
  exportMode: boolean;
  interactive: boolean;
  tool?: string;
  argsJson?: string;
  argsFile?: string;
  preset?: string;
  out?: string;
}

function printHelp(): void {
  const lines = [
    'NestWay v1.2.26 Skill CLI',
    '',
    'Usage:',
    '  nestway-cli --help',
    '  nestway-cli --list-tools',
    '  nestway-cli --tool <name> [--args \'<json>\' | --args-file <path>]',
    '  nestway-cli --preset <id> [--json]',
    '  nestway-cli --export [--preset <id> | --args \'<json>\' | --args-file <path>] [--out <path>]',
    '  nestway-cli --json < input.json',
    '  nestway-cli --interactive',
    '',
    `Presets: ${PRESET_SCENARIOS.map((p) => p.id).join(', ')}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseFlags(argv: string[]): ParsedFlags {
  const flags: ParsedFlags = {
    help: false,
    listTools: false,
    json: false,
    exportMode: false,
    interactive: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        flags.help = true;
        break;
      case '--list-tools':
        flags.listTools = true;
        break;
      case '--json':
        flags.json = true;
        break;
      case '--export':
        flags.exportMode = true;
        break;
      case '--interactive':
      case '-i':
        flags.interactive = true;
        break;
      case '--tool':
        if (i + 1 >= argv.length) throw new Error('--tool requires a tool name.');
        flags.tool = argv[++i];
        break;
      case '--args':
        if (i + 1 >= argv.length) throw new Error('--args requires a JSON string.');
        flags.argsJson = argv[++i];
        break;
      case '--args-file':
        if (i + 1 >= argv.length) throw new Error('--args-file requires a file path.');
        flags.argsFile = argv[++i];
        break;
      case '--preset':
        if (i + 1 >= argv.length) throw new Error('--preset requires a preset ID.');
        flags.preset = argv[++i];
        break;
      case '--out':
        if (i + 1 >= argv.length) throw new Error('--out requires an output file path.');
        flags.out = argv[++i];
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return flags;
}

async function readStdinAll(): Promise<string> {
  return new Promise((res, rej) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => res(data));
    process.stdin.on('error', rej);
  });
}

function formatDiagnosisSummaryKr(diag: Record<string, unknown>, presetLabel?: string): string {
  const verdict = diag.verdict as { badge: string; headline: string };
  const activeCard = diag.activeCard as {
    personalRatio: number;
    corporateRatio: number;
    finalDisposableNetWorthFormatted: string;
    sustainableMonthlyLivingExpenseFormatted: string;
    monthlyBufferFormatted: string;
    totalLifetimeTaxAndHealthCostFormatted: string;
  };
  const survival = diag.survivalProbabilityPercent as number;
  const residual = diag.maxAccountingResidualAbs as number;
  const branches = diag.triggeredTier2BranchLabels as Array<{ branch: string; label: string }>;

  const lines = [
    `=== NestWay v1.2.26 은퇴 진단 요약${presetLabel ? ` (${presetLabel})` : ''} ===`,
    `판정: [${verdict.badge}] ${verdict.headline}`,
    `생존확률(MC): ${survival}%`,
    `권고 배분: 개인 ${activeCard.personalRatio}% : 법인 ${activeCard.corporateRatio}%`,
    `100세 가처분 순자산: ${activeCard.finalDisposableNetWorthFormatted}`,
    `지속가능 월생활비: ${activeCard.sustainableMonthlyLivingExpenseFormatted} (여유분: ${activeCard.monthlyBufferFormatted})`,
    `평생 세금·건보료 합계: ${activeCard.totalLifetimeTaxAndHealthCostFormatted}`,
    `회계 항등식 최대 오차: ${residual}원`,
    ...(branches.length > 0
      ? [`권장 심화 분기: ${branches.map((b) => b.label).join(' / ')}`]
      : []),
    '',
    LEGAL_DISCLAIMER_KR,
  ];
  return `${lines.join('\n')}\n`;
}

function parseManwon(raw: string, fallback: number): number {
  const trimmed = raw.trim().replace(/,/g, '');
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`유효하지 않은 금액 입력입니다: ${raw}`);
  }
  return Math.round(num * 10_000);
}

function parseEok(raw: string, fallback: number): number {
  const trimmed = raw.trim().replace(/,/g, '');
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`유효하지 않은 억 단위 금액 입력입니다: ${raw}`);
  }
  return Math.round(num * 100_000_000);
}

function parseIntOrFallback(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`유효하지 않은 숫자입니다: ${raw}`);
  }
  return Math.round(num);
}

async function runInteractive(): Promise<void> {
  process.stdout.write(`${PII_MINIMIZATION_WARNING_KR}\n\n`);
  process.stdout.write('NestWay v1.2.26 Tier 1 필수 7문항 대화형 진단을 시작합니다. (Enter = 기본값)\n\n');
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lineQueue: string[] = [];
  let stdinClosed = false;
  let pendingResolve: ((line: string | null) => void) | null = null;

  rl.on('line', (line) => {
    if (pendingResolve) {
      const resolveFn = pendingResolve;
      pendingResolve = null;
      resolveFn(line);
    } else {
      lineQueue.push(line);
    }
  });
  rl.on('close', () => {
    stdinClosed = true;
    if (pendingResolve) {
      const resolveFn = pendingResolve;
      pendingResolve = null;
      resolveFn(null);
    }
  });

  const ask = async (prompt: string, options?: { optional?: boolean }): Promise<string> => {
    process.stdout.write(prompt);
    let line: string | null;
    if (lineQueue.length > 0) {
      line = lineQueue.shift()!;
    } else if (stdinClosed) {
      line = null;
    } else {
      line = await new Promise<string | null>((resolveFn) => {
        pendingResolve = resolveFn;
      });
    }
    if (line === null) {
      if (options?.optional) return '';
      throw new Error('입력이 조기 종료(EOF)되어 대화형 진단을 완료하지 못했습니다.');
    }
    return line;
  };

  try {
    const patch: DeepPartial<SimulationInputs> = {
      pension: {},
      transition: {},
      cashflow: {},
      asset: {},
      accounts: {},
      realEstate: {},
    };

    // Q1
    process.stdout.write(`[Q1/7] ${TIER1_QUESTIONS[0].prompt}\n`);
    const hasSpouseAns = (await ask('  배우자 유무 (y/n, 기본 y): ')).trim().toLowerCase();
    const hasSpouse = hasSpouseAns !== 'n' && hasSpouseAns !== 'no';
    patch.pension!.hasSpouse = hasSpouse;
    patch.pension!.currentAgeSelf = parseIntOrFallback(await ask('  본인 현재 나이 (기본 50): '), 50);
    if (hasSpouse) {
      patch.pension!.currentAgeSpouse = parseIntOrFallback(await ask('  배우자 현재 나이 (기본 48): '), 48);
    }
    patch.transition!.targetRetirementAgeSelf = parseIntOrFallback(
      await ask('  은퇴 예정 나이 (기본 60): '),
      60
    );

    // Q2
    process.stdout.write(`\n[Q2/7] ${TIER1_QUESTIONS[1].prompt}\n`);
    patch.cashflow!.targetNetMonthlyLivingExpense = parseManwon(
      await ask('  은퇴 후 목표 순수 월생활비 (만 원 단위, 기본 500): '),
      5_000_000
    );

    // Q3
    process.stdout.write(`\n[Q3/7] ${TIER1_QUESTIONS[2].prompt}\n`);
    patch.asset!.totalInvestment = parseEok(
      await ask('  일반 금융자산 총액 (억 원 단위, 기본 10): '),
      1_000_000_000
    );

    // Q4
    process.stdout.write(`\n[Q4/7] ${TIER1_QUESTIONS[3].prompt}\n`);
    if (TIER1_QUESTIONS[3].caution) {
      process.stdout.write(`  ※ ${TIER1_QUESTIONS[3].caution}\n`);
    }
    patch.accounts!.selfIsaBalance = parseEok(await ask('  본인 ISA 잔액 (억 원, 기본 0.5): '), 50_000_000);
    patch.accounts!.selfPersonalPensionBalance = parseEok(
      await ask('  본인 연금저축 잔액 (억 원, 기본 0.6): '),
      60_000_000
    );
    patch.accounts!.selfRetirementPensionBalance = parseEok(
      await ask('  본인 현재 IRP/DC 잔액 (억 원, 기본 1.0): '),
      100_000_000
    );
    patch.transition!.expectedSeverancePay = parseEok(
      await ask('  은퇴일 추가 수령 예상 퇴직금 (억 원, 기본 0): '),
      0
    );

    // Q5
    process.stdout.write(`\n[Q5/7] ${TIER1_QUESTIONS[4].prompt}\n`);
    patch.transition!.preRetirementMonthlySavings = parseManwon(
      await ask('  은퇴 전 월 저축액 (만 원 단위, 기본 500): '),
      5_000_000
    );

    // Q6
    process.stdout.write(`\n[Q6/7] ${TIER1_QUESTIONS[5].prompt}\n`);
    const htAns = (await ask('  거주 형태 (own/rent, 기본 own): ')).trim().toLowerCase();
    const housingType = htAns === 'rent' ? 'rent' : 'own';
    patch.realEstate!.housingType = housingType;
    if (housingType === 'own') {
      patch.realEstate!.officiallyAssessedValue = parseEok(
        await ask('  주택 공시가격 (억 원, 기본 12): '),
        1_200_000_000
      );
      if (hasSpouse) {
        const ownAns = (await ask('  명의 (joint/single, 기본 joint): ')).trim().toLowerCase();
        patch.realEstate!.ownership = ownAns === 'single' ? 'single' : 'joint';
      } else {
        patch.realEstate!.ownership = 'single';
      }
    } else {
      patch.realEstate!.officiallyAssessedValue = 0;
      patch.realEstate!.leaseDeposit = parseEok(
        await ask('  전세보증금 (억 원, 기본 5): '),
        500_000_000
      );
      patch.realEstate!.monthlyRent = parseManwon(
        await ask('  월세 (만 원, 기본 0): '),
        0
      );
    }

    // Q7
    process.stdout.write(`\n[Q7/7] ${TIER1_QUESTIONS[6].prompt}\n`);
    patch.pension!.expectedMonthlyPensionSelf = parseManwon(
      await ask('  본인 예상 국민연금 월 수령액 (만 원, 기본 180): '),
      1_800_000
    );
    if (hasSpouse) {
      patch.pension!.expectedMonthlyPensionSpouse = parseManwon(
        await ask('  배우자 예상 국민연금 월 수령액 (만 원, 기본 80): '),
        800_000
      );
    }

    const patchRes = executeTool('patch_profile', { patch });
    if (!patchRes.ok) {
      throw new Error(`${patchRes.error.code}: ${patchRes.error.message}`);
    }
    const inputs = (patchRes.data as { inputs: SimulationInputs }).inputs;
    const diagRes = executeTool('run_retirement_diagnosis', { inputs });
    if (!diagRes.ok) {
      throw new Error(`${diagRes.error.code}: ${diagRes.error.message}`);
    }
    process.stdout.write('\n');
    process.stdout.write(formatDiagnosisSummaryKr(diagRes.data as Record<string, unknown>));

    const saveAns = (await ask('\n웹앱 호환 JSON 파일로 저장할까요? (y/N): ', { optional: true })).trim().toLowerCase();
    if (saveAns === 'y' || saveAns === 'yes') {
      const expRes = executeTool('export_scenario_json', { inputs });
      if (!expRes.ok) {
        throw new Error(`${expRes.error.code}: ${expRes.error.message}`);
      }
      const expData = expRes.data as { filename: string; json: string; importInstruction: string };
      const outPath = resolve(expData.filename);
      writeFileSync(outPath, expData.json, 'utf8');
      process.stdout.write(`저장 완료: ${outPath}\n${expData.importInstruction}\n`);
    }
  } finally {
    rl.close();
  }
}

async function resolveInputsFromFlags(flags: ParsedFlags): Promise<{ inputs: SimulationInputs; label?: string }> {
  const sources = [
    flags.preset !== undefined ? '--preset' : null,
    flags.argsJson !== undefined ? '--args' : null,
    flags.argsFile !== undefined ? '--args-file' : null,
  ].filter((s): s is string => s !== null);
  if (sources.length > 1) {
    throw new Error(`Use only one of ${sources.join(', ')}, not multiple.`);
  }
  if (flags.preset !== undefined) {
    const preset = PRESET_SCENARIOS.find((p) => p.id === flags.preset);
    if (!preset) {
      throw new Error(
        `알 수 없는 프리셋 "${flags.preset}" 입니다. 허용: ${PRESET_SCENARIOS.map((p) => p.id).join(', ')}`
      );
    }
    return { inputs: preset.inputs, label: preset.label };
  }
  if (flags.argsJson !== undefined) {
    return { inputs: parseScenarioJson(flags.argsJson) };
  }
  if (flags.argsFile !== undefined) {
    const raw = readFileSync(flags.argsFile, 'utf8');
    return { inputs: parseScenarioJson(raw) };
  }
  if (!process.stdin.isTTY) {
    const raw = (await readStdinAll()).trim();
    if (raw) {
      return { inputs: parseScenarioJson(raw) };
    }
  }
  const fallback = PRESET_SCENARIOS.find((p) => p.id === 'standard-50-60')!;
  return { inputs: fallback.inputs, label: fallback.label };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));

  if (flags.help) {
    printHelp();
    return;
  }

  if (flags.listTools) {
    process.stdout.write(`${JSON.stringify({ tools: listToolDefinitions() }, null, 2)}\n`);
    return;
  }

  if (flags.interactive) {
    await runInteractive();
    return;
  }

  if (flags.exportMode) {
    const { inputs } = await resolveInputsFromFlags(flags);
    const res = executeTool('export_scenario_json', { inputs });
    if (!res.ok) {
      process.stderr.write(`${JSON.stringify(res.error)}\n`);
      process.exit(1);
    }
    const data = res.data as { filename: string; json: string; byteLength: number; roundTripVerified: boolean; maxRoundTripDiffWon: number };
    if (flags.out) {
      writeFileSync(flags.out, data.json, 'utf8');
      process.stdout.write(
        `${JSON.stringify({ savedTo: flags.out, filename: data.filename, byteLength: data.byteLength, roundTripVerified: data.roundTripVerified, maxRoundTripDiffWon: data.maxRoundTripDiffWon }, null, 2)}\n`
      );
    } else {
      process.stdout.write(`${data.json}\n`);
    }
    return;
  }

  if (flags.tool) {
    let parsedArgs: unknown = {};
    if (flags.argsJson !== undefined && flags.argsFile !== undefined) {
      throw new Error('Use either --args or --args-file, not both.');
    }
    if (flags.argsJson !== undefined) {
      parsedArgs = JSON.parse(flags.argsJson);
    } else if (flags.argsFile !== undefined) {
      parsedArgs = JSON.parse(readFileSync(flags.argsFile, 'utf8'));
    } else if (!process.stdin.isTTY) {
      const raw = (await readStdinAll()).trim();
      if (raw) parsedArgs = JSON.parse(raw);
    }

    const res = executeTool(flags.tool, parsedArgs);
    if (!res.ok) {
      process.stderr.write(`${JSON.stringify(res)}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    return;
  }

  if (flags.preset) {
    const { inputs, label } = await resolveInputsFromFlags(flags);
    const res = executeTool('run_retirement_diagnosis', { inputs });
    if (!res.ok) {
      process.stderr.write(`${JSON.stringify(res.error)}\n`);
      process.exit(1);
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      process.stdout.write(formatDiagnosisSummaryKr(res.data as Record<string, unknown>, label));
    }
    return;
  }

  if (flags.json) {
    const raw = (await readStdinAll()).trim();
    if (!raw) {
      throw new Error('--json mode requires JSON input on stdin ({ tool, arguments } or SimulationInputs).');
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.tool === 'string') {
      const res = executeTool(parsed.tool, parsed.arguments ?? {});
      if (!res.ok) {
        process.stderr.write(`${JSON.stringify(res)}\n`);
        process.exit(1);
      }
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    const inputs = parseScenarioJson(raw);
    const diag = executeTool('run_retirement_diagnosis', { inputs });
    const exp = executeTool('export_scenario_json', { inputs });
    if (!diag.ok) {
      process.stderr.write(`${JSON.stringify(diag)}\n`);
      process.exit(1);
    }
    if (!exp.ok) {
      process.stderr.write(`${JSON.stringify(exp)}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, diagnosis: diag.data, export: exp.data }, null, 2)}\n`);
    return;
  }

  printHelp();
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[nestway-cli error] ${msg}\n`);
  process.exit(1);
});
