import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';
import { externalSort } from '../src/engine/sorter.js';
import {
  runSort, readOutputLines, referenceLines, arrivalOrderPreserved, isSortedByKey, workDir,
} from './helpers.mjs';

test('output is byte-identical to the reference (key, arrival) sort across many run batches', async (t) => {
  // 64 KiB forces ~14 runs and, with 4 handles (fan-in 2), several merge layers.
  const { report, outputPath, dataset } = await runSort(
    t,
    { count: 4000, keySpace: 40 },
    { memoryBudgetBytes: 64 * 1024, handleBudget: 4, reservedHandles: 1 },
  );
  const lines = readOutputLines(outputPath);
  assert.ok(report.runs.length >= 8, `expected many run batches, got ${report.runs.length}`);
  assert.ok(report.layers.length >= 2, `expected multiple merge layers, got ${report.layers.length}`);
  assert.deepEqual(lines, referenceLines(dataset));
  assert.ok(isSortedByKey(lines));
  assert.ok(arrivalOrderPreserved(lines));
  assert.equal(report.verification.stable, true);
  assert.equal(report.verification.recordSetMatches, true);
});

test('duplicate-key order is preserved for hot keys spread across batches', async (t) => {
  const { report, outputPath } = await runSort(
    t,
    { count: 3000, seed: 11, keySpace: 6 },
    { memoryBudgetBytes: 64 * 1024, handleBudget: 4 },
  );
  const lines = readOutputLines(outputPath);
  const byKey = new Map();
  for (const line of lines) {
    const { k, a } = JSON.parse(line);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(a);
  }
  assert.ok([...byKey.values()].some((seqs) => seqs.length > lines.length / 10), 'expected large duplicate groups');
  for (const [key, seqs] of byKey) {
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1], `key ${key} arrived out of order: ${seqs.slice(i - 2, i + 1)}`);
    }
  }
  // The report's own duplicate samples must agree.
  for (const group of report.verification.duplicateGroups) {
    assert.equal(group.ascending, true);
  }
});

test('chunk strategy changes run counts but never duplicate-key order', async (t) => {
  const datasetOpts = { count: 2500, keySpace: 18, seed: 99 };
  const auto = await runSort(t, datasetOpts, { memoryBudgetBytes: 64 * 1024, handleBudget: 6 });
  const fixed = await runSort(t, datasetOpts, {
    memoryBudgetBytes: 8 * 1024 * 1024,
    handleBudget: 6,
    chunkStrategy: 'fixed-records',
    chunkRecords: 37,
  });
  const fixedSmall = await runSort(t, datasetOpts, {
    memoryBudgetBytes: 8 * 1024 * 1024,
    handleBudget: 6,
    chunkStrategy: 'fixed-records',
    chunkRecords: 401,
  });

  assert.equal(auto.report.plan.chunkStrategy, 'auto-fit');
  assert.equal(fixed.report.plan.chunkRecords, 37);
  assert.notEqual(auto.report.runs.length, fixed.report.runs.length);
  assert.notEqual(fixed.report.runs.length, fixedSmall.report.runs.length);

  const reference = referenceLines(auto.dataset);
  for (const run of [auto, fixed, fixedSmall]) {
    const lines = readOutputLines(run.outputPath);
    assert.deepEqual(lines, reference, `chunk strategy changed the duplicate ordering (${run.report.plan.chunkStrategy})`);
    assert.ok(arrivalOrderPreserved(lines));
  }
});

test('an unstable comparator is refused at verify-output and publishes nothing', async (t) => {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'sorted.jsonl');
  const dataset = generateDataset({ count: 2000, seed: 7, keySpace: 4 });
  let failure = null;
  try {
    await externalSort(
      {
        workDir: dir, outputPath, memoryBudgetBytes: 64 * 1024,
        handleBudget: 4, reservedHandles: 1, tieBreak: 'none',
      },
      makeSource(dataset),
    );
  } catch (err) {
    failure = err;
  }
  if (!failure) {
    // If this dataset happened to survive the key-only heap, the sorter would
    // have verified it and published. Stability must not depend on luck: fail
    // loudly so the seed/dataset is adjusted instead.
    assert.fail('key-only comparator produced a stable, publishable output for this dataset');
  }
  assert.equal(failure.name, 'SortFailure');
  assert.equal(failure.stage, 'verify-output');
  assert.equal(failure.code, 'duplicate-order-unstable');
  assert.equal(failure.details.partialOutputRemoved, true);
  assert.equal(failure.details.partialReport.status, 'failed');
  assert.equal(fs.existsSync(outputPath), false);
  assert.equal(fs.existsSync(`${outputPath}.tmp`), false);
});
