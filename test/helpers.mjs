import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateDataset } from '../src/engine/dataset.js';
import { makeSource } from '../src/engine/source.js';
import { externalSort } from '../src/engine/sorter.js';

/** A temp work dir that is removed when the test (or file) finishes. */
export function workDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extsort-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Runs the real engine against a deterministic dataset.
 * `datasetOpts` are generator options; `sortOpts` override budgets/strategies.
 */
export async function runSort(t, datasetOpts = {}, sortOpts = {}) {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'sorted.jsonl');
  const dataset = generateDataset({ count: 4000, seed: 7, keySpace: 120, ...datasetOpts });
  const report = await externalSort(
    {
      workDir: dir,
      outputPath,
      memoryBudgetBytes: 256 * 1024,
      handleBudget: 8,
      reservedHandles: 1,
      chunkStrategy: 'auto-fit',
      tieBreak: 'seq',
      ...sortOpts,
    },
    makeSource(dataset),
  );
  return { report, outputPath, dataset, dir };
}

export function readOutputLines(outputPath) {
  return fs.readFileSync(outputPath, 'utf8').split('\n').filter((l) => l.length > 0);
}

export function parseLine(line) {
  return JSON.parse(line);
}

/** The reference answer: sort by key, then by arrival index. */
export function referenceLines(dataset) {
  return dataset.lines
    .map((line) => {
      const rec = JSON.parse(line);
      return { key: rec.k, arrival: rec.a, line };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.arrival - b.arrival))
    .map((r) => r.line);
}

/** True when every equal-key group keeps strictly increasing arrival indices. */
export function arrivalOrderPreserved(lines) {
  let prevKey = null;
  let prevArrival = -1;
  for (const line of lines) {
    const { k, a } = JSON.parse(line);
    if (k === prevKey && a <= prevArrival) return false;
    prevKey = k;
    prevArrival = a;
  }
  return true;
}

export function isSortedByKey(lines) {
  let prev = null;
  for (const line of lines) {
    const { k } = JSON.parse(line);
    if (prev !== null && prev > k) return false;
    prev = k;
  }
  return true;
}
