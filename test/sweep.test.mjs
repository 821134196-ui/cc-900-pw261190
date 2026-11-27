import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('the budget sweep is deterministic for the same dataset and budgets', async () => {
  const outA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-a-')), 'a.json');
  const outB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-b-')), 'b.json');
  const env = { ...process.env, SWEEP_COUNT: '20000' };
  const args = ['scripts/budget-sweep.mjs'];
  await run(process.execPath, [...args, `--out=${outA}`], { cwd: ROOT, env, timeout: 240_000 });
  await run(process.execPath, [...args, `--out=${outB}`], { cwd: ROOT, env, timeout: 240_000 });
  const a = JSON.parse(fs.readFileSync(outA, 'utf8'));
  const b = JSON.parse(fs.readFileSync(outB, 'utf8'));
  assert.equal(a.rows.length, b.rows.length);

  const deterministic = (r) => ({
    memoryMB: r.memoryMB, handles: r.handles, fanIn: r.fanIn, runs: r.runs,
    layers: r.layers, mergePasses: r.mergePasses, writeAmplification: r.writeAmplification,
    writtenMB: r.writtenMB, peakEstimatedMB: r.peakEstimatedMB, handlesPeak: r.handlesPeak,
    records: r.records, stable: r.stable, monotonic: r.monotonic, status: r.status,
  });
  assert.deepEqual(a.rows.map(deterministic), b.rows.map(deterministic));

  // The documented trade-off must actually show up in the data.
  const ok = a.rows.filter((r) => r.status === 'ok');
  assert.ok(ok.every((r) => r.stable && r.monotonic));
  const byMem = (m) => ok.filter((r) => r.memoryMB === m && r.handles === 4)[0];
  const small = byMem(0.5);
  const large = byMem(16);
  assert.ok(small && large);
  assert.ok(small.runs > large.runs, 'smaller memory budget should create more runs');
  assert.ok(small.writeAmplification > large.writeAmplification,
    'smaller chunks should increase write amplification');
  assert.ok(small.peakEstimatedMB <= 0.5 + 1e-9);
  assert.ok(large.peakEstimatedMB <= 16 + 1e-9);
  // More handles never increase the layer count for the same memory budget,
  // and the real observed run descriptors stay within the usable budget.
  for (const mem of new Set(ok.map((r) => r.memoryMB))) {
    const row = ok.filter((r) => r.memoryMB === mem).sort((x, y) => x.handles - y.handles);
    for (let i = 1; i < row.length; i++) {
      assert.ok(row[i].layers <= row[i - 1].layers,
        `handles ${row[i].handles} produced more layers than handles ${row[i - 1].handles}`);
      assert.ok(row[i].handlesPeak <= row[i].handles);
    }
  }
});

test('CLI reports a failed sort as structured JSON with exit code 2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  const out = path.join(dir, 'o.jsonl');
  let failure = null;
  try {
    await run(process.execPath, [
      'scripts/sort-cli.mjs', '--quiet', '--count', '2000', '--memoryMB', '0.0625',
      '--handles', '3', '--out', out,
    ], { cwd: ROOT });
  } catch (err) {
    failure = err;
  }
  assert.ok(failure, 'a too-small handle budget must fail');
  assert.equal(failure.code, 2);
  const payload = JSON.parse(failure.stderr);
  assert.equal(payload.status, 'failed');
  assert.equal(payload.stage, 'plan');
  assert.equal(payload.code, 'handle-budget-too-small');
  assert.equal(fs.existsSync(out), false);
});

test('CLI success writes a sorted file and prints its report', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-ok-'));
  const out = path.join(dir, 'o.jsonl');
  const { stdout } = await run(process.execPath, [
    'scripts/sort-cli.mjs', '--quiet', '--count', '3000', '--memoryMB', '0.25',
    '--handles', '4', '--out', out,
  ], { cwd: ROOT });
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'ok');
  assert.equal(report.verification.stable, true);
  assert.ok(report.runs.length > 1);
  assert.ok(fs.existsSync(out));
  const lines = fs.readFileSync(out, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3000);
  assert.equal(report.verification.records, 3000);
});
