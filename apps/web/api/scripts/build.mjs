import { existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(__dirname, '..');
const repoRoot = resolve(apiRoot, '../../..');
const distDir = resolve(apiRoot, 'dist');

const esbuildCandidates = [
  resolve(repoRoot, 'node_modules/.bin/esbuild'),
  resolve(repoRoot, 'node_modules/@esbuild/linux-x64/bin/esbuild'),
];
const esbuildBin = esbuildCandidates.find((p) => existsSync(p));
if (!esbuildBin) {
  throw new Error('esbuild binary not found in root node_modules.');
}

mkdirSync(distDir, { recursive: true });

const entryPath = resolve(apiRoot, 'src/server.ts');
const outPath = resolve(apiRoot, 'dist/server.mjs');

execFileSync(
  esbuildBin,
  [
    entryPath,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--log-level=warning',
    `--outfile=${outPath}`,
  ],
  { cwd: repoRoot, stdio: 'inherit' }
);

const etfCatalogEntry = resolve(repoRoot, 'packages/engine/src/etfCatalogFallback.ts');
const etfCatalogOut = resolve(apiRoot, 'dist/etfCatalog.mjs');
execFileSync(
  esbuildBin,
  [
    etfCatalogEntry,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--log-level=warning',
    `--outfile=${etfCatalogOut}`,
  ],
  { cwd: repoRoot, stdio: 'inherit' }
);

console.log('[BUILD] apps/web/api/dist/server.mjs & etfCatalog.mjs ready');
