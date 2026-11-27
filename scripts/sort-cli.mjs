import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { externalSort } from '../src/engine/sorter.js';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';

const args = parseArgs(process.argv.slice(2));
const count = intArg(args.count, 120_000);

if (!args.quiet) console.log(`generating ${count.toLocaleString()} records…`);
const gen0 = performance.now();
const dataset = generateDataset({
  count,
  seed: intArg(args.seed, 20261127),
  keySpace: intArg(args.keys, 900),
  payloadBytes: intArg(args.payload, 20),
});
const genMs = performance.now() - gen0;

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extsort-'));
const outputPath = args.out ?? path.join(workDir, 'sorted.jsonl');

const t0 = performance.now();
let report;
try {
  report = await externalSort(
    {
      workDir,
      outputPath,
      memoryBudgetBytes: Math.round(numArg(args.memoryMB, 8) * 1024 * 1024),
      handleBudget: intArg(args.handles, 12),
      reservedHandles: intArg(args.reserved, 1),
      chunkStrategy: args.strategy ?? 'auto-fit',
      chunkRecords: intArg(args['chunk-records'], 4096),
      tieBreak: args.tieBreak ?? 'seq',
      deepValidate: args.deep !== 'false',
    },
    makeSource(dataset),
  );
} catch (err) {
  console.error(JSON.stringify({
    status: 'failed',
    stage: err.stage ?? 'unknown',
    code: err.code ?? err.name,
    message: err.message,
    details: err.details ?? null,
    partialOutputRemoved: true,
  }, null, 2));
  fs.rmSync(workDir, { recursive: true, force: true });
  process.exitCode = 2;
}

if (report) {
  console.log(JSON.stringify({
    ...report,
    wallMs: Math.round(performance.now() - t0),
    generateMs: Math.round(genMs),
    dataset: dataset.stats,
    outputPath: args.out ?? null,
  }, null, 2));
  if (!args.out) fs.rmSync(workDir, { recursive: true, force: true });
} else {
  fs.rmSync(workDir, { recursive: true, force: true });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[++i];
    } else {
      out[a.slice(2)] = 'true';
    }
  }
  return out;
}

function intArg(v, fallback) {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function numArg(v, fallback) {
  const n = Number.parseFloat(v ?? '');
  return Number.isFinite(n) ? n : fallback;
}
