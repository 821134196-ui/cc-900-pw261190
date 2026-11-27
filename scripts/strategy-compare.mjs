import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalSort } from '../src/engine/sorter.js';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';

/**
 * Chunking-strategy comparison at a fixed memory budget.
 *
 * The point of this script is the *stability* claim: whichever way the input is
 * cut into runs (auto-fit by estimated bytes, or fixed-records at several
 * sizes), equal keys come out in arrival order, byte-for-byte identical to a
 * naive in-memory (key, arrival) sort. What changes is the run layout: smaller
 * chunks mean more runs, more merge layers and more bytes written; larger
 * chunks mean more retained memory per run and eventually a budget failure.
 */
const COUNT = Number(process.env.STRATEGY_COUNT ?? 60000);
const MEMORY_MB = Number(process.env.STRATEGY_MEMORY_MB ?? 2);
const HANDLES = Number(process.env.STRATEGY_HANDLES ?? 8);

const dataset = generateDataset({ count: COUNT, seed: 20261127, keySpace: 900, payloadBytes: 20 });

// Reference answer computed in memory: sort by (key, arrival). The external
// sort's output must equal this line for line.
const reference = dataset.lines
  .map((line, i) => ({ key: JSON.parse(line).k, line, i }))
  .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i))
  .map((r) => r.line);

const cases = [
  { label: 'auto-fit', chunkStrategy: 'auto-fit' },
  { label: 'fixed 500', chunkStrategy: 'fixed-records', chunkRecords: 500 },
  { label: 'fixed 2000', chunkStrategy: 'fixed-records', chunkRecords: 2000 },
  { label: 'fixed 8000', chunkStrategy: 'fixed-records', chunkRecords: 8000 },
  { label: 'fixed 40000', chunkStrategy: 'fixed-records', chunkRecords: 40000 },
];

const rows = [];
for (const c of cases) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-'));
  const outputPath = path.join(workDir, 'sorted.jsonl');
  const t0 = performance.now();
  try {
    const r = await externalSort(
      {
        workDir,
        outputPath,
        memoryBudgetBytes: Math.round(MEMORY_MB * 1048576),
        handleBudget: HANDLES,
        reservedHandles: 1,
        chunkStrategy: c.chunkStrategy,
        chunkRecords: c.chunkRecords ?? 4096,
      },
      makeSource(dataset),
    );
    const lines = fs.readFileSync(outputPath, 'utf8').split('\n').filter(Boolean);
    const identical = lines.length === reference.length && lines.every((l, i) => l === reference[i]);
    rows.push({
      strategy: c.label,
      runs: r.runs.length,
      layers: r.layers.length,
      writeAmplification: r.io.writeAmplification,
      writtenMB: +(r.io.totalBodyBytesWritten / 1048576).toFixed(2),
      peakEstimatedMB: r.memory.peakEstimatedMB,
      chunkLimitMB: r.memory.chunkLimitMB,
      recordsPerRun: r.runs.length ? Math.round(r.input.records / r.runs.length) : 0,
      stable: r.verification.stable,
      identicalToReference: identical,
      status: 'ok',
      wallMs: Math.round(performance.now() - t0),
    });
  } catch (err) {
    rows.push({
      strategy: c.label, status: 'failed', stage: err.stage, code: err.code,
      message: err.message, wallMs: Math.round(performance.now() - t0),
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const outDir = path.dirname(fileURLToPath(import.meta.url));
const jsonPath = path.join(outDir, '..', 'docs', 'strategy-compare.json');
const meta = {
  generatedAt: new Date().toISOString(),
  dataset: { count: COUNT, seed: 20261127, keySpace: 900, payloadBytes: 20 },
  memoryMB: MEMORY_MB,
  handles: HANDLES,
};
fs.writeFileSync(jsonPath, JSON.stringify({ meta, rows }, null, 2));

const lines = [
  `Dataset: ${COUNT.toLocaleString()} records, seed 20261127, keySpace 900, 20 B payload; ` +
    `memory ${MEMORY_MB} MB, handles ${HANDLES} (fan-in ${Math.max(1, HANDLES - 2)}) — only the chunking strategy changes.`,
  '',
  '| chunking | runs | records/run | merge layers | write amplification | peak est. memory | stable | identical to (key, arrival) reference |',
  '|---|---:|---:|---:|---:|---:|---|---|',
];
for (const r of rows) {
  if (r.status !== 'ok') {
    lines.push(`| ${r.strategy} | — | — | — | — | — | — | failed at ${r.stage}: ${r.code} |`);
    continue;
  }
  lines.push(
    `| ${r.strategy} | ${r.runs} | ${r.recordsPerRun} | ${r.layers} | ${r.writeAmplification}× | ` +
    `${r.peakEstimatedMB} MB (limit ${r.chunkLimitMB} MB) | ${r.stable ? 'yes' : 'NO'} | ${r.identicalToReference ? 'yes' : 'NO'} |`,
  );
}
const md = lines.join('\n');
fs.writeFileSync(jsonPath.replace(/\.json$/, '.md'), md + '\n');
console.log(md);
console.error(`wrote ${jsonPath}`);
