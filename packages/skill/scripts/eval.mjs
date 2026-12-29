import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const skillRoot = resolve(__dirname, '..');
const repoRoot = resolve(skillRoot, '../..');
const distDir = resolve(skillRoot, 'dist');

const esbuildCandidates = [
  resolve(repoRoot, 'node_modules/.bin/esbuild'),
  resolve(repoRoot, 'node_modules/@esbuild/linux-x64/bin/esbuild'),
];
const esbuildBin = esbuildCandidates.find((p) => existsSync(p));
if (!esbuildBin) {
  throw new Error('esbuild binary not found in root node_modules.');
}

mkdirSync(distDir, { recursive: true });
const evalEntry = resolve(skillRoot, 'evals/run_evals.ts');
const evalOut = resolve(distDir, 'evals.mjs');

execFileSync(
  esbuildBin,
  [
    evalEntry,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--log-level=warning',
    `--outfile=${evalOut}`,
  ],
  { cwd: repoRoot, stdio: 'inherit' }
);

execFileSync(process.execPath, [evalOut], { cwd: repoRoot, stdio: 'inherit' });
