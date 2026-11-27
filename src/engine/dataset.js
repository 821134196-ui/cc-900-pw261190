import { SortFailure } from './errors.js';

/**
 * Deterministic JSONL dataset generator.
 *
 * Every record is `{"k":<key>,"a":<arrival>,"v":<payload>}`.
 * `a` is the *arrival index*: a globally unique, monotonically increasing
 * input position. It is what lets the sorter order equal keys by input order
 * even when the input has been split into many run batches.
 *
 * Keys are drawn from a deliberately small domain so duplicate-key groups are
 * common; some "hot" keys repeat far more often than the rest.
 */
export function makeRng(seed) {
  let a = (seed >>> 0) || 1;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_DATASET = Object.freeze({
  count: 120_000,
  seed: 20261127,
  keySpace: 900,
  hotKeys: 3,
  hotShare: 0.18,
  payloadBytes: 20,
});

/**
 * @param {typeof DEFAULT_DATASET & Record<string, any>} opts
 * @returns {{lines: string[], stats: object}}  (lines in arrival order)
 */
export function generateDataset(opts = {}) {
  const cfg = { ...DEFAULT_DATASET, ...opts };
  const count = Math.max(0, Math.floor(cfg.count));
  const keySpace = Math.max(1, Math.floor(cfg.keySpace));
  const hotKeys = Math.max(0, Math.floor(cfg.hotKeys));
  const hotShare = Math.min(0.95, Math.max(0, cfg.hotShare));
  const payloadBytes = Math.max(0, Math.floor(cfg.payloadBytes));
  const rng = makeRng(cfg.seed);
  const lines = new Array(count);
  const keyCounts = new Map();
  const payload = 'v'.repeat(payloadBytes);
  let duplicates = 0;
  for (let i = 0; i < count; i++) {
    let key;
    if (hotKeys > 0 && rng() < hotShare) {
      key = 'hot' + ((rng() * hotKeys) | 0);
    } else {
      key = 'k' + String((rng() * keySpace) | 0);
    }
    const seen = keyCounts.get(key) ?? 0;
    if (seen > 0) duplicates += 1;
    keyCounts.set(key, seen + 1);
    lines[i] = JSON.stringify({ k: key, a: i, v: payload });
  }
  const stats = {
    ...cfg,
    count,
    uniqueKeys: keyCounts.size,
    duplicateRecords: duplicates,
    hotKeys,
  };
  return { lines, stats };
}

export function writeDatasetFile(path, opts = {}) {
  const { lines, stats } = generateDataset(opts);
  return { path, lines, stats };
}
