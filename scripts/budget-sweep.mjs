import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalSort } from '../src/engine/sorter.js';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';

// A reproducible budget matrix: same seed, same dataset, only the budgets
// change. Byte counts and run/layer counts are deterministic; wall-clock time
// is reported but is not part of the reproducibility claim.
const MEMORY_MB = [0.5, 1, 2, 4, 8, 16];
const HANDLES = [4, 8, 16];
const COUNT = Number(process.env.SWEEP_COUNT ?? 120000);

const dataset = generateDataset({
  count: COUNT,
  seed: 20261127,
  keySpace: 900,
  payloadBytes: 20,
});
const sourceFactory = () => makeSource(dataset);
const rows = [];

for (const memoryMB of MEMORY_MB) {
  for (const handles of HANDLES) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
    const outputPath = path.join(workDir, 'sorted.jsonl');
    const t0 = performance.now();
    try {
      const r = await externalSort(
        {
          workDir,
          outputPath,
          memoryBudgetBytes: Math.round(memoryMB * 1024 * 1024),
          handleBudget: handles,
          reservedHandles: 1,
          chunkStrategy: 'auto-fit',
          tieBreak: 'seq',
        },
        sourceFactory(),
      );
      rows.push({
        memoryMB,
        handles,
        usableHandles: r.handles.usable,
        fanIn: r.plan.fanIn,
        runs: r.runs.length,
        layers: r.layers.length,
        mergePasses: r.layers.filter((l) => l.kind === 'intermediate').length,
        writeAmplification: r.io.writeAmplification,
        writtenMB: +(r.io.totalBodyBytesWritten / 1048576).toFixed(2),
        peakEstimatedMB: r.memory.peakEstimatedMB,
        budgetMB: r.memory.budgetMB,
        handlesPeak: r.handles.peak,
        records: r.input.records,
        stable: r.verification.stable,
        monotonic: r.verification.monotonic,
        status: 'ok',
        wallMs: Math.round(performance.now() - t0),
      });
    } catch (err) {
      rows.push({
        memoryMB, handles, status: 'failed', stage: err.stage, code: err.code,
        message: err.message, wallMs: Math.round(performance.now() - t0),
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    process.stderr.write('.');
  }
}
process.stderr.write('\n');

const outArg = process.argv.find((a) => a.startsWith('--out='));
const outDir = path.dirname(fileURLToPath(import.meta.url));
const jsonPath = outArg ? outArg.slice(6) : path.join(outDir, '..', 'docs', 'budget-matrix.json');
const csvPath = jsonPath.replace(/\.json$/, '.csv');

const meta = {
  generatedAt: new Date().toISOString(),
  dataset: { count: COUNT, seed: 20261127, keySpace: 900, payloadBytes: 20 },
  memoryMB: MEMORY_MB, handles: HANDLES,
  note: 'byte counts / run counts / layer counts are deterministic for this dataset and budget; wallMs is not',
};
fs.writeFileSync(jsonPath, JSON.stringify({ meta, rows }, null, 2));
const header = ['memoryMB', 'handles', 'fanIn', 'runs', 'layers', 'mergePasses',
  'writeAmplification', 'writtenMB', 'peakEstimatedMB', 'budgetMB', 'handlesPeak', 'status', 'wallMs'];
fs.writeFileSync(csvPath, [header.join(','), ...rows.map((r) => header.map((k) => r[k] ?? '').join(','))].join('\n') + '\n');

console.log(markdownTable(rows, meta));
console.error(`wrote ${jsonPath}\nwrote ${csvPath}`);

function markdownTable(rows, meta) {
  const lines = [
    `Dataset: ${meta.dataset.count.toLocaleString()} records, seed ${meta.dataset.seed}, keySpace ${meta.dataset.keySpace}, ${meta.dataset.payloadBytes} B payload.`,
    '',
    '| memory budget | handles | fan-in | runs | merge layers | write amplification | peak est. chunk MB |',
    '|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of rows) {
    if (r.status !== 'ok') { lines.push(`| ${r.memoryMB} | ${r.handles} | — | — | — | — | failed: ${r.code} |`); continue; }
    lines.push(`| ${r.memoryMB} MB | ${r.handles} | ${r.fanIn} | ${r.runs} | ${r.layers} | ${r.writeAmplification}× | ${r.peakEstimatedMB} |`);
  }
  return lines.join('\n');
}
