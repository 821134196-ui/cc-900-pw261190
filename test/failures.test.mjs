import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';
import { externalSort } from '../src/engine/sorter.js';
import { HandlePool } from '../src/engine/handles.js';
import { SortFailure } from '../src/engine/errors.js';
import { runSort, readOutputLines, workDir } from './helpers.mjs';

for (const fault of [
  { type: 'truncate-tail', target: 'last', bytes: 8 },
  { type: 'truncate-tail', target: 'last', bytes: 200 },
  { type: 'flip-byte', target: 'last', offset: 64 },
]) {
  test(`a faulted run stops at validate-runs with a named failure (${fault.type}/${fault.bytes ?? fault.offset})`, async (t) => {
    const dir = workDir(t);
    const outputPath = path.join(dir, 'sorted.jsonl');
    const dataset = generateDataset({ count: 3000, seed: 5, keySpace: 60 });
    let failure = null;
    try {
      await externalSort(
        {
          workDir: dir, outputPath, memoryBudgetBytes: 64 * 1024,
          handleBudget: 4, reservedHandles: 1, fault,
        },
        makeSource(dataset),
      );
    } catch (err) {
      failure = err;
    }
    assert.ok(failure, 'sort with a faulted run must fail');
    assert.equal(failure.name, 'SortFailure');
    assert.equal(failure.stage, 'validate-runs');
    assert.ok(['run-truncated', 'run-corrupt'].includes(failure.code), `unexpected code ${failure.code}`);
    // The response must not look like a valid short result.
    assert.equal(fs.existsSync(outputPath), false);
    assert.equal(fs.existsSync(`${outputPath}.tmp`), false);
    assert.equal(failure.details.partialOutputRemoved, true);
    // A partial report shows how far it got, without claiming success.
    const partial = failure.details.partialReport;
    assert.equal(partial.status, 'failed');
    assert.ok(partial.runs.length >= 2);
    assert.equal(partial.layers.length, 0);
    assert.equal(partial.verification, null);
    // All run files were removed on failure.
    const leftovers = fs.readdirSync(dir).filter((n) => n.endsWith('.run'));
    assert.deepEqual(leftovers, []);
  });
}

test('a faulted run is never silently accepted when deep validation is off', async (t) => {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'sorted.jsonl');
  const dataset = generateDataset({ count: 2000, seed: 6 });
  let failure = null;
  try {
    await externalSort(
      {
        workDir: dir, outputPath, memoryBudgetBytes: 128 * 1024, handleBudget: 6,
        deepValidate: false, fault: { type: 'truncate-tail', target: 'last', bytes: 12 },
      },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure, 'a sealed-run check must still catch the truncation without deep validation');
  assert.equal(failure.stage, 'validate-runs');
});

test('a flipped-byte run fails as run-corrupt, not run-truncated', async (t) => {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'sorted.jsonl');
  const dataset = generateDataset({ count: 4000, seed: 8 });
  let failure = null;
  try {
    await externalSort(
      {
        workDir: dir, outputPath, memoryBudgetBytes: 64 * 1024, handleBudget: 4,
        fault: { type: 'flip-byte', target: 'last', offset: 30 },
      },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure);
  assert.equal(failure.stage, 'validate-runs');
  assert.equal(failure.code, 'run-corrupt');
  assert.match(failure.message, /checksum/i);
});

test('handle budget is enforced and observed', async (t) => {
  const pool = new HandlePool(3, 1);
  pool.acquire('a');
  pool.acquire('b');
  assert.throws(() => pool.acquire('c'), (err) => err instanceof SortFailure
    && err.code === 'handle-budget-exceeded'
    && err.stage === 'merge');
  pool.release('a');
  pool.acquire('c');
  assert.equal(pool.peak, 2);

  const { report } = await runSort(
    t,
    { count: 4000 },
    { memoryBudgetBytes: 64 * 1024, handleBudget: 5, reservedHandles: 1 },
  );
  assert.equal(report.handles.budget, 5);
  assert.equal(report.handles.usable, 4);
  assert.equal(report.handles.neverExceeded, true);
  assert.ok(report.handles.peak <= 4);
  assert.equal(report.plan.fanIn, 3);
  if (report.handles.observedRunFdsPeak !== null) {
    assert.ok(
      report.handles.observedRunFdsPeak <= report.handles.usable,
      `process actually held ${report.handles.observedRunFdsPeak} run fds, budget ${report.handles.usable}`,
    );
    assert.equal(report.handles.observedRunFdsBudgetExceeded, false);
  }
});

test('a handle budget below the minimum fails at plan with an explanation', async (t) => {
  const dir = workDir(t);
  const dataset = generateDataset({ count: 100, seed: 1 });
  let failure = null;
  try {
    await externalSort(
      { workDir: dir, outputPath: path.join(dir, 'o.jsonl'), memoryBudgetBytes: 64 * 1024, handleBudget: 3, reservedHandles: 1 },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure);
  assert.equal(failure.stage, 'plan');
  assert.equal(failure.code, 'handle-budget-too-small');
  assert.equal(failure.details.usable, 2);
  assert.equal(failure.details.minimumUsable, 3);
});

test('a memory budget below the floor fails at plan', async (t) => {
  const dir = workDir(t);
  const dataset = generateDataset({ count: 100, seed: 1 });
  let failure = null;
  try {
    await externalSort(
      { workDir: dir, outputPath: path.join(dir, 'o.jsonl'), memoryBudgetBytes: 1024, handleBudget: 8 },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure);
  assert.equal(failure.stage, 'plan');
  assert.equal(failure.code, 'invalid-memory-budget');
});

test('a fixed chunk that cannot fit the memory budget fails at generate-runs', async (t) => {
  const dir = workDir(t);
  const dataset = generateDataset({ count: 500, seed: 1, payloadBytes: 300 });
  let failure = null;
  try {
    await externalSort(
      {
        workDir: dir, outputPath: path.join(dir, 'o.jsonl'),
        memoryBudgetBytes: 64 * 1024, handleBudget: 4,
        chunkStrategy: 'fixed-records', chunkRecords: 4000,
      },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure);
  assert.equal(failure.stage, 'generate-runs');
  assert.equal(failure.code, 'chunk-exceeds-memory-budget');
  assert.equal(fs.existsSync(path.join(dir, 'o.jsonl')), false);
});

test('a truncated output temp file is not published', async (t) => {
  // Simulate a crash after merge by calling the stages directly.
  const { ExternalSorter } = await import('../src/engine/sorter.js');
  const dir = workDir(t);
  const outputPath = path.join(dir, 'sorted.jsonl');
  const dataset = generateDataset({ count: 2000, seed: 3 });
  const sorter = new ExternalSorter({
    workDir: dir, outputPath, memoryBudgetBytes: 64 * 1024, handleBudget: 4,
  });
  sorter.plan();
  await sorter.generateRuns(makeSource(dataset));
  sorter.validateRuns();
  sorter.merge();
  const tmp = `${outputPath}.tmp`;
  const size = fs.statSync(tmp).size;
  fs.truncateSync(tmp, Math.floor(size / 2));
  assert.throws(() => sorter.verifyOutput(), (err) => err instanceof SortFailure
    && err.stage === 'verify-output');
  assert.equal(fs.existsSync(outputPath), false);
});

test('partial report is attached to every failure and carries no output path', async (t) => {
  const dir = workDir(t);
  let failure = null;
  try {
    await externalSort(
      {
        workDir: dir, outputPath: path.join(dir, 'o.jsonl'),
        memoryBudgetBytes: 64 * 1024, handleBudget: 4,
        fault: { type: 'truncate-tail', target: 'last', bytes: 4 },
      },
      makeSource(generateDataset({ count: 1000, seed: 2 })),
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(failure.details.partialReport);
  assert.equal(failure.details.partialReport.status, 'failed');
  assert.equal(failure.details.partialOutputRemoved, true);
  assert.equal(fs.readdirSync(dir).length, 0);
});
