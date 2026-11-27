// Calibrates the retained-heap estimate used by the sorter.
//   npm run measure-memory
// Runs a child under --expose-gc, measures real retained heap per record for
// several record shapes, and compares it with estimateRecordBytes().
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { estimateRecordBytes } from '../src/engine/cost.js';

if (process.argv[2] !== '--child') {
  const out = execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--child'], {
    encoding: 'utf8',
  });
  const rows = out.trim().split('\n').map((l) => JSON.parse(l));
  const table = rows.map((r) => ({
    shape: r.shape, records: r.records, 'B/record measured': r.measured,
    'B/record estimated': r.estimated, 'estimate/measured': r.ratio,
  }));
  console.table(table);
  const min = Math.min(...rows.map((r) => r.ratio));
  console.log(JSON.stringify({
    minRatio: min,
    verdict: min >= 1
      ? 'PASS — estimate is conservative for every measured shape (chunks will stay under budget)'
      : 'FAIL — estimate under-counts a shape; raise ESTIMATE_BASE_BYTES',
  }, null, 2));
  process.exitCode = min >= 1 ? 0 : 1;
} else {
  // ---- child: measure retained heap -------------------------------------
  const CASES = [
    ['tiny (~20 B line)', (i) => ['k' + (i % 5), JSON.stringify({ k: 'k' + (i % 5), a: i })], 60_000],
    ['default (~52 B line)', (i) => ['hot' + (i % 3), JSON.stringify({ k: 'hot' + (i % 3), a: i, v: 'v'.repeat(20) })], 60_000],
    ['wide-200B', (i) => ['key-' + (i % 900) + 'x'.repeat(20), JSON.stringify({ k: 'key-' + (i % 900), a: i, v: 'v'.repeat(180) })], 60_000],
    ['wide-1KiB', (i) => ['k' + (i % 500), JSON.stringify({ k: 'k' + (i % 500), a: i, v: 'v'.repeat(1000) })], 30_000],
    ['wide-8KiB', (i) => ['k' + (i % 500), JSON.stringify({ k: 'k' + (i % 500), a: i, v: 'v'.repeat(8192) })], 8_000],
  ];
  for (const [shape, mk, records] of CASES) {
    global.gc(); global.gc();
    const before = process.memoryUsage().heapUsed;
    const keep = [];
    let estimated = 0;
    for (let i = 0; i < records; i++) {
      const [key, line] = mk(i);
      keep.push({ key, line, seq: i });
      estimated = estimateRecordBytes(key, line);
    }
    global.gc(); global.gc();
    const measured = (process.memoryUsage().heapUsed - before) / records;
    keep.length = 0;
    console.log(JSON.stringify({
      shape, records, measured: Math.round(measured), estimated,
      ratio: +(estimated / measured).toFixed(2),
    }));
  }
}
