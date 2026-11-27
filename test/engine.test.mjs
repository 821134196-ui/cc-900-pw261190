import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SortFailure, STAGES } from '../src/engine/errors.js';
import { estimateRecordBytes, ESTIMATE_BASE_BYTES, ESTIMATE_BYTES_MULTIPLIER } from '../src/engine/cost.js';
import { byteLength } from '../src/engine/crc32.js';
import { HandlePool } from '../src/engine/handles.js';
import { MergeHeap } from '../src/engine/heap.js';
import { runSort, readOutputLines } from './helpers.mjs';

const run = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------
// Unit-level invariants
// ---------------------------------------------------------------------------
test('SortFailure carries a named stage and a stable code', () => {
  const err = new SortFailure('merge', 'handle-budget-exceeded', 'boom', { capacity: 2 });
  assert.equal(err.name, 'SortFailure');
  assert.equal(err.stage, 'merge');
  assert.equal(err.code, 'handle-budget-exceeded');
  assert.deepEqual(err.toJSON(), {
    name: 'SortFailure', stage: 'merge', code: 'handle-budget-exceeded',
    message: 'boom', details: { capacity: 2 },
  });
  assert.deepEqual(STAGES, [
    'plan', 'generate-runs', 'inject-faults', 'validate-runs', 'merge', 'finalize', 'verify-output',
  ]);
});

test('the memory estimator is monotone and covers the raw bytes it sees', () => {
  const a = estimateRecordBytes('k1', '{"k":"k1"}');
  const b = estimateRecordBytes('k1', '{"k":"k1"}'.repeat(2));
  assert.ok(a > 0);
  assert.ok(b > a);
  assert.equal(
    estimateRecordBytes('key', 'line'),
    ESTIMATE_BASE_BYTES + ESTIMATE_BYTES_MULTIPLIER * byteLength('key')
      + ESTIMATE_BYTES_MULTIPLIER * byteLength('line'),
  );
  assert.ok(estimateRecordBytes('key', 'line') > byteLength('key') + byteLength('line'));
});

test('the measured retained heap stays under the estimator (npm run measure-memory)', async () => {
  const { stdout } = await run(process.execPath, ['--expose-gc', 'scripts/measure-memory.mjs'], {
    cwd: ROOT, timeout: 120_000,
  });
  assert.match(stdout, /PASS/);
  assert.doesNotMatch(stdout, /FAIL/);
});

test('the merge heap is a stable min-heap on (key, seq)', () => {
  const heap = new MergeHeap((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.seq - b.seq));
  const items = [
    { key: 'b', seq: 2 }, { key: 'a', seq: 9 }, { key: 'a', seq: 3 },
    { key: 'c', seq: 1 }, { key: 'a', seq: 4 }, { key: 'b', seq: 1 },
  ];
  for (const it of items) heap.push(it);
  const out = [];
  while (heap.size > 0) out.push(heap.pop());
  assert.deepEqual(out.map((x) => `${x.key}${x.seq}`), ['a3', 'a4', 'a9', 'b1', 'b2', 'c1']);
});

test('HandlePool labels and peak are observable', () => {
  const pool = new HandlePool(4, 1);
  assert.equal(pool.capacity, 3);
  pool.acquire('reader');
  pool.acquire('reader');
  pool.acquire('writer');
  assert.equal(pool.peak, 3);
  assert.deepEqual(pool.peakLabels.sort(), ['reader', 'reader', 'writer']);
  assert.equal(pool.available, 0);
  pool.release('writer');
  assert.equal(pool.available, 1);
  assert.equal(pool.byLabel.get('writer'), undefined);
});

// ---------------------------------------------------------------------------
// End-to-end invariants of a successful sort
// ---------------------------------------------------------------------------
test('chunks never cross the derived byte ceiling; runs cover the input exactly', async (t) => {
  const { report, outputPath } = await runSort(
    t,
    { count: 4000, seed: 3 },
    { memoryBudgetBytes: 96 * 1024, handleBudget: 5 },
  );
  const limit = report.plan.chunkBytesLimit;
  for (const r of report.runs) {
    assert.ok(r.estimatedBytes <= limit, `run ${r.runId} used ${r.estimatedBytes} > ${limit}`);
    assert.ok(r.records > 0);
  }
  const total = report.runs.reduce((s, r) => s + r.records, 0);
  assert.equal(total, report.input.records);
  assert.ok(report.memory.peakEstimatedMB <= report.memory.chunkLimitMB);
  const lines = readOutputLines(outputPath);
  assert.equal(lines.length, report.input.records);
  assert.ok(fs.existsSync(outputPath));
  // The temp file is renamed away, never left behind.
  assert.equal(fs.existsSync(`${outputPath}.tmp`), false);
});

test('totalMs sums the named stages only (no double-counted merge passes)', async (t) => {
  const { report } = await runSort(
    t,
    { count: 3000 },
    { memoryBudgetBytes: 64 * 1024, handleBudget: 4 },
  );
  const named = STAGES.reduce((s, k) => s + (report.timings[k] ?? 0), 0);
  assert.ok(Math.abs(report.totalMs - named) < 0.2, `totalMs ${report.totalMs} vs named ${named}`);
  for (const k of Object.keys(report.timings)) {
    assert.ok(STAGES.includes(k), `unexpected timing key ${k}`);
  }
});

// ---------------------------------------------------------------------------
// HTTP surface (the page talks to these)
// ---------------------------------------------------------------------------
async function withServer(fn) {
  const port = 45000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForHttp(`http://127.0.0.1:${port}/`, 10_000);
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  }
}

async function waitForHttp(url, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`server did not start at ${url}`);
}

test('the UI server serializes a failed run with a compacted partial report', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/sort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        count: 3000, memoryMB: 0.0625, handles: 4,
        fault: { type: 'truncate-tail', target: 'last', bytes: 8 },
      }),
    });
    assert.equal(res.status, 422);
    const payload = await res.json();
    assert.equal(payload.status, 'failed');
    assert.equal(payload.stage, 'validate-runs');
    assert.ok(['run-truncated', 'run-corrupt'].includes(payload.code));
    assert.equal(payload.partialOutputRemoved, true);
    assert.ok(payload.partialReport);
    assert.equal(payload.partialReport.status, 'failed');
    assert.equal(payload.partialReport.layers.length, 0);
    assert.equal(payload.details.partialReport, undefined, 'partial report must not be duplicated inside details');
    assert.equal(payload.details.stack, undefined, 'stack traces must not leak');
    assert.equal(payload.previewFile, null);
  });
});

test('the UI server publishes a real sorted output file for preview', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/sort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 4000, memoryMB: 0.25, handles: 4, seed: 42 }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.status, 'ok');
    assert.equal(payload.report.verification.stable, true);
    assert.ok(payload.report.runs.length > 1);
    assert.ok(payload.previewFile);

    const preview = await fetch(`${base}${payload.previewFile}`);
    assert.equal(preview.status, 200);
    assert.ok(Number(preview.headers.get('x-total-bytes')) > 0);
    const text = await preview.text();
    const lines = text.split('\n').filter(Boolean).slice(0, 50);
    assert.ok(lines.length > 0);
    let prevKey = null;
    for (const line of lines) {
      const rec = JSON.parse(line);
      if (prevKey !== null) assert.ok(rec.k >= prevKey, 'preview lines must be sorted by key');
      prevKey = rec.k;
    }

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /有界外排序运行页/);
    const script = await fetch(`${base}/src/ui/app.js`);
    assert.equal(script.status, 200);
  });
});
