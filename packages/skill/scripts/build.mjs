import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

const targets = [
  { entry: 'src/cli.ts', outfile: 'dist/cli.mjs' },
  { entry: 'src/mcp.ts', outfile: 'dist/mcp.mjs' },
];

for (const { entry, outfile } of targets) {
  const entryPath = resolve(skillRoot, entry);
  const outPath = resolve(skillRoot, outfile);
  execFileSync(
    esbuildBin,
    [
      entryPath,
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--log-level=warning',
      '--banner:js=#!/usr/bin/env node',
      `--outfile=${outPath}`,
    ],
    { cwd: repoRoot, stdio: 'inherit' }
  );
  chmodSync(outPath, 0o755);
  console.log(`[BUILD] ${outfile} ready`);
}
