import { byteLength } from './crc32.js';

/**
 * Approximate retained heap cost of one buffered record, in bytes.
 *
 * The model is `base + m·key + m·line`, calibrated against measured retained
 * heap (see `npm run measure-memory`, results in docs/BUDGET-MATRIX.md). It
 * deliberately *over*-counts by a small, roughly constant margin (~1.1–1.4×)
 * across record shapes, so a chunk closed at this estimate never exceeds the
 * real memory budget.
 *
 * Why a dedicated estimator at all: the budget must be enforced *before* V8
 * has allocated the memory. `process.memoryUsage()` is a lagging, GC-dependent
 * signal and is unavailable in the browser; the estimate is deterministic and
 * gives the same run boundaries in Node and in the browser, which is what
 * makes the run layout reproducible across environments.
 */
export const ESTIMATE_BASE_BYTES = 144;
export const ESTIMATE_BYTES_MULTIPLIER = 1.12;

export function estimateRecordBytes(key, line) {
  return ESTIMATE_BASE_BYTES
    + ESTIMATE_BYTES_MULTIPLIER * byteLength(key)
    + ESTIMATE_BYTES_MULTIPLIER * byteLength(line);
}

/**
 * Hard ceiling for a single serialized record. A record larger than this would
 * force pathological buffer growth during merge, so the sorter rejects it at
 * planning time with a named failure instead.
 */
export const MAX_RECORD_BYTES = 1 << 20; // 1 MiB
