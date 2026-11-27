import { SortFailure, STAGES } from './errors.js';
import { compareRecords, RunReader, RunWriter } from './runFile.js';
import { HandlePool } from './handles.js';
import { MergeHeap } from './heap.js';
import { estimateRecordBytes, MAX_RECORD_BYTES, ESTIMATE_BASE_BYTES, ESTIMATE_BYTES_MULTIPLIER } from './cost.js';
import { crc32Bytes, fingerprint, toHex } from './crc32.js';
import fs from 'node:fs';

export const DEFAULT_SORT_OPTIONS = Object.freeze({
  memoryBudgetBytes: 8 * 1024 * 1024,
  handleBudget: 12,
  reservedHandles: 1,
  chunkStrategy: 'auto-fit', // 'auto-fit' | 'fixed-records'
  chunkRecords: 4096,
  deepValidate: true,
  tieBreak: 'seq', // 'seq' = stable; 'none' = deliberately unstable (demo)
  previewLimit: 24,
  duplicatePreviewGroups: 3,
  duplicateGroupCapture: 16,
  observeFds: true,
});

const OUTPUT_CHUNK_BYTES = 64 * 1024;

/**
 * External merge sorter with three hard, independently observable budgets:
 *
 *   - memory: a chunk is closed *before* the next record would push its
 *     estimated retained heap over the ceiling. The estimator is calibrated
 *     and documented in cost.js. Verification is streaming and O(1) in memory.
 *   - file handles: every reader/writer checks a handle out of one pool whose
 *     capacity is `handleBudget - reservedHandles`. Merge fan-in is derived
 *     from that capacity, so the pool can never be oversubscribed. Real
 *     process descriptors are sampled on Linux as an independent check.
 *   - stability: equal keys are ordered by their unique arrival index, in
 *     every chunk batch and every intermediate merge layer.
 *
 * Output goes to `<out>.tmp`, is re-read and verified, and only then renamed.
 * Any failure aborts with a `SortFailure` tagged with a named stage; no
 * partial output is ever published.
 */
export class ExternalSorter {
  /**
   * @param {Partial<typeof DEFAULT_SORT_OPTIONS> & {workDir:string, outputPath:string, onStage?:Function}} opts
   */
  constructor(opts) {
    if (!opts || !opts.workDir) throw new SortFailure('plan', 'missing-workdir', 'workDir is required');
    if (!opts.outputPath) throw new SortFailure('plan', 'missing-output', 'outputPath is required');
    this.opts = { ...DEFAULT_SORT_OPTIONS, ...opts };
    this.pool = new HandlePool(this.opts.handleBudget, this.opts.reservedHandles);
    this.onStage = this.opts.onStage ?? null;
    this.inputDigest = { sum: 0, xor: 0 };
    this.runs = [];
    this.intermediatePaths = [];
    this.runSeq = 0;
    this.intermediateSeq = 0;
    this.fdObserver = this.opts.observeFds ? new FdObserver() : null;
    this.stats = {
      inputRecords: 0,
      inputBytes: 0,
      duplicateRecords: 0,
      duplicateKeys: 0,
      runs: [],
      layers: [],
      io: {
        runBodyBytesWritten: 0,
        intermediateBodyBytesWritten: 0,
        outputBodyBytesWritten: 0,
        runFilesWritten: 0,
        intermediateFilesWritten: 0,
        bytesReadFromRuns: 0,
        bytesReadFromOutput: 0,
      },
      memory: {
        budgetBytes: this.opts.memoryBudgetBytes,
        chunkBytesLimit: 0,
        peakEstimatedChunkBytes: 0,
        heapBaselineBytes: 0,
        heapAfterBytes: 0,
        peakHeapObservedBytes: 0,
      },
      timings: {},
      verification: null,
      output: null,
      fdPeak: 0,
      fdBudgetExceeded: false,
    };
  }

  get workDir() {
    return this.opts.workDir;
  }

  get outputTmpPath() {
    return `${this.opts.outputPath}.tmp`;
  }

  /** Stage 1: validate budgets and derive the chunk ceiling from memory. */
  plan() {
    const t0 = now();
    const { memoryBudgetBytes, chunkStrategy, chunkRecords } = this.opts;
    if (!Number.isFinite(memoryBudgetBytes) || memoryBudgetBytes < 64 * 1024) {
      throw new SortFailure('plan', 'invalid-memory-budget',
        `memory budget must be at least 64 KiB, got ${memoryBudgetBytes}`, {
          memoryBudgetBytes,
          minimumBytes: 64 * 1024,
        });
    }
    if (this.pool.capacity < 3) {
      throw new SortFailure('plan', 'handle-budget-too-small',
        `handle budget ${this.opts.handleBudget} leaves ${this.pool.capacity} usable after reserving ${this.opts.reservedHandles}; a merge needs at least 3 (one writer + two readers)`, {
          handleBudget: this.opts.handleBudget,
          reservedHandles: this.opts.reservedHandles,
          usable: this.pool.capacity,
          minimumUsable: 3,
        });
    }
    if (chunkStrategy === 'fixed-records') {
      if (!Number.isInteger(chunkRecords) || chunkRecords < 1) {
        throw new SortFailure('plan', 'invalid-chunk-records',
          `chunkRecords must be a positive integer, got ${chunkRecords}`, { chunkRecords });
      }
    } else if (chunkStrategy !== 'auto-fit') {
      throw new SortFailure('plan', 'unknown-chunk-strategy',
        `unknown chunk strategy "${chunkStrategy}"`, { chunkStrategy });
    }
    if (!['seq', 'none'].includes(this.opts.tieBreak)) {
      throw new SortFailure('plan', 'unknown-tiebreak',
        `tieBreak must be "seq" or "none", got "${this.opts.tieBreak}"`, { tieBreak: this.opts.tieBreak });
    }
    // The chunk may use 90% of the budget; the rest covers heap scaffolding,
    // the output buffer, and the single-record overshoot guard.
    const chunkBytesLimit = Math.floor(memoryBudgetBytes * 0.9);
    Object.assign(this.stats.memory, {
      chunkBytesLimit,
      heapBaselineBytes: process.memoryUsage().heapUsed,
      peakHeapObservedBytes: process.memoryUsage().heapUsed,
    });
    const fanIn = this.pool.capacity - 1; // one handle is always the active writer
    const plan = {
      memoryBudgetBytes,
      handleBudget: this.opts.handleBudget,
      reservedHandles: this.opts.reservedHandles,
      usableHandles: this.pool.capacity,
      fanIn,
      chunkStrategy,
      chunkRecords: chunkStrategy === 'fixed-records' ? chunkRecords : null,
      chunkBytesLimit,
      estimateModel: {
        baseBytes: ESTIMATE_BASE_BYTES,
        bytesMultiplier: ESTIMATE_BYTES_MULTIPLIER,
        maxRecordBytes: MAX_RECORD_BYTES,
      },
      tieBreak: this.opts.tieBreak,
    };
    this.stats.plan = plan;
    recordTiming(this.stats, 'plan', t0);
    this.emit('plan', plan);
    return plan;
  }

  /**
   * Stage 2: consume the source in arrival order, emitting sealed sorted runs.
   * A run is flushed *before* the next record would exceed the byte ceiling,
   * so the retained chunk never crosses the budget.
   *
   * @param {AsyncIterable<{key:string,line:string}>|Iterable<{key:string,line:string}>} source
   */
  async generateRuns(source) {
    const t0 = now();
    const { chunkStrategy, chunkRecords } = this.opts;
    const chunkBytesLimit = this.stats.memory.chunkBytesLimit;
    let seq = 0;
    let chunk = [];
    let chunkBytes = 0;
    const digest = { sum: 0, xor: 0 };

    const flush = () => {
      if (chunk.length === 0) return;
      chunk.sort(compareFor(this.opts.tieBreak));
      const name = `run-${String(this.runSeq).padStart(4, '0')}.run`;
      const writer = new RunWriter(this.workDir, name, this.pool, this.runSeq);
      writer.open();
      this.sampleFds();
      for (const rec of chunk) writer.append(rec);
      const info = writer.close();
      info.batch = this.runSeq;
      info.estimatedBytes = chunkBytes;
      info.firstKey = chunk[0].key;
      info.lastKey = chunk[chunk.length - 1].key;
      this.runs.push(info);
      this.stats.runs.push(info);
      this.stats.io.runBodyBytesWritten += info.bodyBytes;
      this.stats.io.runFilesWritten += 1;
      this.stats.memory.peakEstimatedChunkBytes = Math.max(
        this.stats.memory.peakEstimatedChunkBytes, chunkBytes,
      );
      this.runSeq += 1;
      chunk = [];
      chunkBytes = 0;
      this.emit('run-written', {
        runId: info.runId, batch: info.batch, records: info.records,
        bodyBytes: info.bodyBytes, estimatedBytes: info.estimatedBytes,
        firstKey: info.firstKey, lastKey: info.lastKey,
      });
    };

    for await (const rec of source) {
      if (!rec || typeof rec.key !== 'string' || typeof rec.line !== 'string') {
        throw new SortFailure('generate-runs', 'invalid-source-record',
          'source records must provide string key and line', { record: safeRecord(rec) });
      }
      const recordBytes = estimateRecordBytes(rec.key, rec.line);
      if (recordBytes > MAX_RECORD_BYTES) {
        throw new SortFailure('generate-runs', 'record-exceeds-maximum',
          `record at arrival ${seq} needs about ${recordBytes} B, above the ${MAX_RECORD_BYTES} B per-record ceiling`,
          { arrival: seq, recordBytes, maxRecordBytes: MAX_RECORD_BYTES });
      }
      if (chunkStrategy === 'auto-fit' && chunk.length > 0 && chunkBytes + recordBytes > chunkBytesLimit) {
        flush();
      }
      if (chunkStrategy === 'fixed-records' && chunkBytes + recordBytes > chunkBytesLimit) {
        throw new SortFailure('generate-runs', 'chunk-exceeds-memory-budget',
          `a fixed chunk of ${chunkRecords} records needs about ${humanBytes(chunkBytes + recordBytes)} of retained heap, above the ${humanBytes(chunkBytesLimit)} chunk ceiling (${humanBytes(this.opts.memoryBudgetBytes)} budget)`,
          {
            chunkRecords, estimatedChunkBytes: chunkBytes + recordBytes, chunkBytesLimit,
            memoryBudgetBytes: this.opts.memoryBudgetBytes,
          });
      }
      chunk.push({ key: rec.key, line: rec.line, seq });
      chunkBytes += recordBytes;
      const h = crc32Bytes(Buffer.from(rec.key + '\u0000' + seq, 'utf8'));
      digest.sum = (digest.sum + h) >>> 0;
      digest.xor = (digest.xor ^ h) >>> 0;
      seq += 1;
      if (chunkStrategy === 'fixed-records' && chunk.length >= chunkRecords) flush();
      if (seq % 4096 === 0) {
        this.stats.memory.peakHeapObservedBytes = Math.max(
          this.stats.memory.peakHeapObservedBytes, process.memoryUsage().heapUsed,
        );
      }
    }
    flush();
    this.stats.inputRecords = seq;
    this.stats.inputBytes = this.runs.reduce((s, r) => s + r.bodyBytes, 0);
    this.inputDigest = digest;
    this.stats.memory.peakHeapObservedBytes = Math.max(
      this.stats.memory.peakHeapObservedBytes, process.memoryUsage().heapUsed,
    );
    this.stats.memory.heapAfterBytes = process.memoryUsage().heapUsed;
    this.stats.plan.layers = predictLayers(this.runs.length, this.stats.plan.fanIn);
    recordTiming(this.stats, 'generate-runs', t0);
    this.emit('runs-complete', {
      runs: this.runs.length,
      inputRecords: seq,
      inputBodyBytes: this.stats.inputBytes,
      chunkBytesLimit: this.stats.memory.chunkBytesLimit,
    });
    return this.runs;
  }

  /**
   * Stage 3 (optional): fault the run layout to exercise the incomplete-
   * segment path end-to-end. Production callers never use it.
   */
  injectFaults(fault) {
    if (!fault) return;
    const t0 = now();
    const target = fault.target === 'last'
      ? this.runs[this.runs.length - 1]
      : this.runs[fault.targetRun ?? 0];
    if (!target) {
      throw new SortFailure('inject-faults', 'fault-target-missing',
        'fault injection requested but there are no run files', { fault });
    }
    const sizeBefore = fs.statSync(target.path).size;
    if (fault.type === 'truncate-tail') {
      const bytes = Math.max(1, fault.bytes ?? 8);
      const newSize = Math.max(0, sizeBefore - bytes);
      fs.truncateSync(target.path, newSize);
      this.stats.injectedFault = {
        type: 'truncate-tail', runId: target.runId, runName: target.name,
        bytes, sizeBefore, sizeAfter: newSize,
      };
    } else if (fault.type === 'flip-byte') {
      const at = Math.min(sizeBefore - 1, Math.max(16, fault.offset ?? Math.floor(sizeBefore / 2)));
      const fd = fs.openSync(target.path, 'r+');
      const buf = Buffer.from([0xff]);
      fs.writeSync(fd, buf, 0, 1, at);
      fs.closeSync(fd);
      this.stats.injectedFault = {
        type: 'flip-byte', runId: target.runId, runName: target.name, offset: at, size: sizeBefore,
      };
    } else {
      throw new SortFailure('inject-faults', 'unknown-fault',
        `unknown fault type "${fault.type}"`, { fault });
    }
    recordTiming(this.stats, 'inject-faults', t0);
    this.emit('fault-injected', this.stats.injectedFault);
  }

  /**
   * Stage 4: open every run, verify its seal and (if deep) recompute the body
   * checksum. A short, unsealed or byte-flipped run fails here with a named
   * stage instead of yielding a plausible-looking prefix.
   */
  validateRuns() {
    const t0 = now();
    let totalRecords = 0;
    for (const run of this.runs) {
      const reader = new RunReader(run.path, this.pool, this.readBufferBytes(),
        { stage: 'validate-runs', runId: run.runId, name: run.name });
      reader.open();
      this.sampleFds();
      if (this.opts.deepValidate) {
        while (reader.next() !== null) totalRecords += 1;
      } else if (reader.expectedRecords !== run.records) {
        reader._fail('run-truncated',
          `run seal declares ${reader.expectedRecords} records but the writer recorded ${run.records}`,
          { declaredRecords: reader.expectedRecords, writtenRecords: run.records });
      }
      this.stats.io.bytesReadFromRuns += reader.fileSize;
      reader.close();
    }
    if (this.opts.deepValidate && totalRecords !== this.stats.inputRecords) {
      throw new SortFailure('validate-runs', 'run-record-count-mismatch',
        `runs hold ${totalRecords} records but the input had ${this.stats.inputRecords}`,
        { runRecords: totalRecords, inputRecords: this.stats.inputRecords });
    }
    recordTiming(this.stats, 'validate-runs', t0);
    this.emit('runs-validated', { runs: this.runs.length, records: this.stats.inputRecords });
  }

  readBufferBytes() {
    const share = Math.floor(this.opts.memoryBudgetBytes / Math.max(4, this.pool.capacity));
    return Math.max(1024, Math.min(256 * 1024, share));
  }

  /**
   * Stage 5: k-way merge. Fan-in is `usableHandles - 1`. Extra intermediate
   * passes reduce the run count until the final pass writes the output.
   */
  merge() {
    const t0 = now();
    const fanIn = this.stats.plan.fanIn;
    let level = this.runs;
    let pass = 0;
    const opened = [];
    while (level.length > fanIn) {
      const next = [];
      const groups = [];
      for (let i = 0; i < level.length; i += fanIn) {
        const group = level.slice(i, i + fanIn);
        const name = `merge-${String(pass).padStart(2, '0')}-${String(this.intermediateSeq).padStart(4, '0')}.run`;
        const writer = new RunWriter(this.workDir, name, this.pool, 100000 + this.intermediateSeq);
        writer.open();
        const out = this.mergeGroup(group, (rec) => writer.append(rec), `merge-pass-${pass}`);
        const info = writer.close();
        opened.push(info.path);
        this.stats.io.intermediateBodyBytesWritten += info.bodyBytes;
        this.stats.io.intermediateFilesWritten += 1;
        this.intermediateSeq += 1;
        next.push(info);
        groups.push({ inputs: group.map((r) => r.runId ?? r.name), output: info.name, records: out.records });
      }
      this.stats.io.bytesReadFromRuns += level.reduce((s, r) => s + r.bodyBytes, 0);
      const layer = { pass, kind: 'intermediate', groups: groups.length, runsIn: level.length, runsOut: next.length };
      this.stats.layers.push(layer);
      this.emit('merge-pass', layer);
      level = next;
      pass += 1;
    }
    const writer = new OutputLineWriter(this.outputTmpPath, this.pool);
    writer.open();
    const out = this.mergeGroup(level, (rec) => writer.append(rec), 'merge-final');
    writer.close();
    this.stats.io.bytesReadFromRuns += level.reduce((s, r) => s + r.bodyBytes, 0);
    const layer = { pass, kind: 'final', groups: 1, runsIn: level.length, runsOut: 1, records: out.records };
    this.stats.layers.push(layer);
    this.stats.output = {
      tmpPath: this.outputTmpPath,
      records: out.records,
      digest: out.digest,
      monotonic: out.monotonic,
      stable: out.stable,
      firstKey: out.firstKey,
      lastKey: out.lastKey,
      preview: out.preview,
      duplicateOrderFingerprint: out.duplicateFingerprint,
    };
    this.stats.io.outputBodyBytesWritten = writer.bytesWritten;
    recordTiming(this.stats, 'merge', t0);
    this.emit('merged', this.stats.layers);
    return this.stats.output;
  }

  /**
   * Merge a group of sealed runs into `emit`. Holds at most
   * `group.length + 1` handles (readers + the active writer).
   */
  mergeGroup(inputs, emit, label) {
    const t0 = now();
    const readers = [];
    const heap = new MergeHeap(compareFor(this.opts.tieBreak));
    try {
      for (const run of inputs) {
        const reader = new RunReader(run.path, this.pool, this.readBufferBytes(),
          { stage: 'merge', runId: run.runId ?? run.name, name: run.name ?? run.path });
        reader.open();
        readers.push(reader);
        const rec = reader.next();
        if (rec) heap.push({ key: rec.key, seq: rec.seq, line: rec.line, reader });
      }
      this.sampleFds();
      const digest = { sum: 0, xor: 0 };
      let records = 0;
      let monotonic = true;
      let stable = true;
      let prev = null;
      let firstKey = null;
      let lastKey = null;
      const preview = [];
      const previewLimit = this.opts.previewLimit;
      const fpParts = [];
      while (heap.size > 0) {
        const item = heap.pop();
        if (firstKey === null) firstKey = item.key;
        if (prev !== null) {
          const cmp = compareKey(prev.key, item.key);
          if (cmp > 0) monotonic = false;
          if (cmp === 0 && this.opts.tieBreak === 'seq' && item.seq <= prev.seq) stable = false;
        }
        emit({ key: item.key, line: item.line, seq: item.seq });
        if (records < previewLimit) preview.push({ key: item.key, seq: item.seq, line: item.line });
        const h = crc32Bytes(Buffer.from(item.key + '\u0000' + item.seq, 'utf8'));
        digest.sum = (digest.sum + h) >>> 0;
        digest.xor = (digest.xor ^ h) >>> 0;
        if (fpParts.length < 64 && prev !== null && compareKey(prev.key, item.key) === 0) {
          fpParts.push(fingerprint(item.key + '|' + item.seq));
        }
        prev = item;
        lastKey = item.key;
        records += 1;
        const nextRec = item.reader.next();
        if (nextRec) heap.push({ key: nextRec.key, seq: nextRec.seq, line: nextRec.line, reader: item.reader });
        else item.reader.close();
      }
      for (const reader of readers) reader.close();
      recordTiming(this.stats, label, t0);
      return {
        records, digest, monotonic, stable, preview, firstKey, lastKey,
        duplicateFingerprint: fpParts.join(','),
      };
    } catch (err) {
      for (const reader of readers) reader.close();
      throw err;
    }
  }

  /** Stage 6: refuse to publish unless the merged result is provably complete. */
  finalize() {
    const t0 = now();
    const out = this.stats.output;
    if (!out || out.records !== this.stats.inputRecords) {
      throw new SortFailure('finalize', 'record-count-mismatch',
        `merged ${out ? out.records : 0} records but the input had ${this.stats.inputRecords}`,
        { merged: out ? out.records : 0, inputRecords: this.stats.inputRecords });
    }
    if (out.digest.sum !== this.inputDigest.sum || out.digest.xor !== this.inputDigest.xor) {
      throw new SortFailure('finalize', 'record-set-mismatch',
        'merged output record set does not match the input record set (lost or duplicated records)', {
          inputDigest: { sum: toHex(this.inputDigest.sum), xor: toHex(this.inputDigest.xor) },
          outputDigest: { sum: toHex(out.digest.sum), xor: toHex(out.digest.xor) },
        });
    }
    if (!out.monotonic) {
      throw new SortFailure('finalize', 'keys-not-monotonic',
        'merged output is not sorted by key; refusing to publish');
    }
    if (!out.stable) {
      throw new SortFailure('finalize', 'duplicate-order-unstable',
        'equal keys emerged out of arrival order; refusing to publish');
    }
    recordTiming(this.stats, 'finalize', t0);
  }

  /**
   * Stage 7: re-open the temp file and recompute all checks from the bytes on
   * disk. Streaming and O(1) in memory: keys are read in order, so duplicate
   * statistics are accumulated per key group, never in a map.
   */
  verifyOutput() {
    const t0 = now();
    const tmp = this.outputTmpPath;
    const finalPath = this.opts.outputPath;
    const digest = { sum: 0, xor: 0 };
    let records = 0;
    let monotonic = true;
    let stable = true;
    let prev = null;
    const preview = [];
    const duplicateGroups = [];
    const wantGroups = this.opts.duplicatePreviewGroups;
    const groupCap = this.opts.duplicateGroupCapture;
    let duplicateKeys = 0;
    let duplicateRecords = 0;
    // Current run of equal keys:
    let curKey = null;
    let curCount = 0;
    let curSeqs = [];
    let capturedGroup = false;
    // Bounded cross-key sample: the first record of selected key groups, one
    // per deterministic stride of *output position*, so the preview shows
    // slices across the whole key range without buffering the result.
    const previewGroups = [];
    const previewGroupsWanted = 256;
    let lastPreviewPos = -Infinity;
    let curFirstSeq = null;
    let curFirstLine = null;
    let sawRecords = 0;
    const totalExpected = this.stats.inputRecords;
    const stride = Math.max(1, Math.ceil(totalExpected / previewGroupsWanted));

    const closeGroup = () => {
      if (curKey === null) return;
      if (previewGroups.length > 0 && previewGroups[previewGroups.length - 1].key === curKey) {
        previewGroups[previewGroups.length - 1].groupSize = curCount;
      }
      if (curCount < 2) return;
      duplicateKeys += 1;
      duplicateRecords += curCount - 1;
      if (capturedGroup) {
        duplicateGroups.push({
          key: curKey,
          count: curCount,
          shown: curSeqs.length,
          seqs: curSeqs.slice(),
          ascending: curSeqs.every((s, i) => i === 0 || s > curSeqs[i - 1]),
        });
        capturedGroup = false;
      }
    };

    const capturePreviewGroup = () => {
      if (previewGroups.length >= previewGroupsWanted) return;
      previewGroups.push({ key: curKey, firstSeq: curFirstSeq, groupSize: 1, line: curFirstLine });
    };

    const reader = new JsonlSeqReader(tmp, this.pool, this.readBufferBytes());
    reader.open();
    let rec;
    while ((rec = reader.next()) !== null) {
      const key = rec.key;
      const seq = rec.seq;
      if (prev !== null) {
        if (compareKey(prev.key, key) > 0) monotonic = false;
        if (compareKey(prev.key, key) === 0 && seq <= prev.seq) stable = false;
      }
      if (preview.length < this.opts.previewLimit) preview.push({ key, seq, line: rec.line });
      const h = crc32Bytes(Buffer.from(key + '\u0000' + seq, 'utf8'));
      digest.sum = (digest.sum + h) >>> 0;
      digest.xor = (digest.xor ^ h) >>> 0;

      if (key !== curKey) {
        closeGroup();
        curKey = key;
        curCount = 1;
        curSeqs = [];
        curFirstSeq = seq;
        curFirstLine = rec.line;
        capturedGroup = duplicateGroups.length < wantGroups;
        // Position in the output, not the arrival index: the output is sorted
        // by key, so arrival seqs jump around. `sawRecords` is the group's
        // first record's output position.
        if (sawRecords === 0 || sawRecords - lastPreviewPos >= stride) {
          capturePreviewGroup();
          lastPreviewPos = sawRecords;
        }
      } else {
        curCount += 1;
      }
      if (capturedGroup && curSeqs.length < groupCap) curSeqs.push(seq);
      sawRecords += 1;

      prev = { key, seq };
      records += 1;
    }
    closeGroup();
    // Always include the final key group so the preview's tail is the last
    // key in the output, not a mid-range sample.
    if (curKey !== null && previewGroups.length < previewGroupsWanted
        && previewGroups[previewGroups.length - 1]?.key !== curKey) {
      previewGroups.push({ key: curKey, firstSeq: curFirstSeq, groupSize: curCount, line: curFirstLine });
    }
    reader.close();
    this.stats.io.bytesReadFromOutput = reader.fileSize;

    const verification = {
      records,
      inputRecords: this.stats.inputRecords,
      recordSetMatches: digest.sum === this.inputDigest.sum && digest.xor === this.inputDigest.xor,
      monotonic,
      stable,
      duplicateKeys,
      duplicateRecords,
      consumedBytes: reader.consumed,
      duplicateGroups,
      previewGroups,
    };
    this.stats.verification = verification;
    this.stats.duplicateKeys = duplicateKeys;
    this.stats.duplicateRecords = duplicateRecords;

    if (records !== this.stats.inputRecords) {
      throw new SortFailure('verify-output', 'record-count-mismatch',
        `output on disk holds ${records} records, expected ${this.stats.inputRecords}`, verification);
    }
    if (!verification.recordSetMatches) {
      throw new SortFailure('verify-output', 'record-set-mismatch',
        'output record set digest does not match the input digest', verification);
    }
    if (!monotonic) {
      throw new SortFailure('verify-output', 'keys-not-monotonic',
        'output on disk is not monotonically sorted by key', verification);
    }
    if (!stable) {
      throw new SortFailure('verify-output', 'duplicate-order-unstable',
        'output on disk does not preserve arrival order within equal keys', verification);
    }
    recordTiming(this.stats, 'verify-output', t0);
    const verified = { ...verification, preview };
    fs.renameSync(tmp, finalPath);
    this.stats.output.finalPath = finalPath;
    this.stats.output.verified = true;
    this.stats.output.bytes = fs.statSync(finalPath).size;
    this.stats.verification = verified;
    this.stats.memory.heapAfterBytes = process.memoryUsage().heapUsed;
    this.stats.memory.peakHeapObservedBytes = Math.max(
      this.stats.memory.peakHeapObservedBytes, process.memoryUsage().heapUsed,
    );
    this.sampleFds();
    this.emit('output-verified', verified);
    return verified;
  }

  cleanup() {
    for (const run of this.runs) safeUnlink(run.path);
    for (const path of this.intermediatePaths) safeUnlink(path);
    safeUnlink(this.outputTmpPath);
  }

  emit(stage, payload) {
    if (this.onStage) this.onStage(stage, payload);
  }

  /** Samples real process descriptors when the platform exposes them. */
  sampleFds() {
    if (!this.fdObserver) return;
    const n = this.fdObserver.count();
    if (n > this.stats.fdPeak) this.stats.fdPeak = n;
    if (this.pool.capacity > 0 && this.fdObserver.lastRunFileCount > this.pool.capacity) {
      this.stats.fdBudgetExceeded = true;
    }
  }

  get partialReport() {
    return this.buildReport('failed');
  }

  get report() {
    return this.buildReport('ok');
  }

  buildReport(status) {
    const io = this.stats.io;
    const inputBody = this.stats.inputBytes;
    const written = io.runBodyBytesWritten + io.intermediateBodyBytesWritten + io.outputBodyBytesWritten;
    return {
      status,
      plan: this.stats.plan,
      input: {
        records: this.stats.inputRecords,
        bodyBytes: inputBody,
        duplicateRecords: this.stats.duplicateRecords,
        duplicateKeys: this.stats.duplicateKeys,
        digest: { sum: toHex(this.inputDigest.sum), xor: toHex(this.inputDigest.xor) },
      },
      runs: this.stats.runs.map((r) => ({
        runId: r.runId, batch: r.batch, records: r.records, bytes: r.bytes,
        bodyBytes: r.bodyBytes, estimatedBytes: r.estimatedBytes,
        firstKey: r.firstKey, lastKey: r.lastKey,
      })),
      layers: this.stats.layers,
      io: {
        ...io,
        totalBodyBytesWritten: written,
        writeAmplification: inputBody > 0 ? round(written / inputBody, 3) : 0,
        outputBytes: this.stats.output?.bytes ?? 0,
        bytesReadTotal: io.bytesReadFromRuns + io.bytesReadFromOutput,
      },
      memory: {
        ...this.stats.memory,
        peakEstimatedMB: round(this.stats.memory.peakEstimatedChunkBytes / 1048576, 2),
        budgetMB: round(this.stats.memory.budgetBytes / 1048576, 2),
        chunkLimitMB: round(this.stats.memory.chunkBytesLimit / 1048576, 2),
        heapBaselineMB: round(this.stats.memory.heapBaselineBytes / 1048576, 2),
        peakHeapObservedMB: round(this.stats.memory.peakHeapObservedBytes / 1048576, 2),
        heapAfterMB: round(this.stats.memory.heapAfterBytes / 1048576, 2),
      },
      handles: {
        budget: this.pool.limit,
        reserved: this.pool.reserved,
        usable: this.pool.capacity,
        peak: this.pool.peak,
        peakLabels: this.pool.peakLabels,
        neverExceeded: this.pool.peak <= this.pool.capacity,
        observedProcessFdsPeak: this.fdObserver ? this.stats.fdPeak : null,
        observedRunFdsPeak: this.fdObserver ? this.fdObserver.peakRunFiles : null,
        observedRunFdsBudgetExceeded: this.stats.fdBudgetExceeded,
      },
      verification: this.stats.verification,
      preview: this.stats.output?.preview ?? [],
      // Only the named stages are published; per-pass merge timings are
      // internal detail that would double-count against `merge`.
      timings: Object.fromEntries(
        STAGES.filter((k) => this.stats.timings[k] !== undefined)
          .map((k) => [k, this.stats.timings[k]]),
      ),
      totalMs: round(STAGES.reduce((s, k) => s + (this.stats.timings[k] ?? 0), 0), 1),
      fault: this.stats.injectedFault ?? null,
      outputPath: this.stats.output?.finalPath ?? null,
    };
  }
}

/**
 * Stage the pipeline so every failure is attributable to a named stage.
 * @param {object} opts
 * @param {AsyncIterable<{key:string,line:string}>|Iterable<{key:string,line:string}>} source
 */
export async function externalSort(opts, source) {
  const sorter = new ExternalSorter(opts);
  try {
    sorter.plan();
    await sorter.generateRuns(source);
    sorter.injectFaults(opts.fault);
    sorter.validateRuns();
    sorter.merge();
    sorter.finalize();
    sorter.verifyOutput();
    sorter.cleanup();
    return sorter.report;
  } catch (err) {
    const failure = err instanceof SortFailure
      ? err
      : new SortFailure('generate-runs', 'internal-error', err.message, { stack: err.stack });
    // A failure never publishes output, and never leaves a partial temp file.
    safeUnlink(opts.outputPath);
    safeUnlink(`${opts.outputPath}.tmp`);
    // Attach the partial report so callers can see exactly what was produced
    // before the failure — but the failure itself still carries the stage.
    if (!failure.details.partialReport) {
      try { failure.details.partialReport = sorter.partialReport; } catch { /* ignore */ }
    }
    try { sorter.cleanup(); } catch { /* best effort */ }
    failure.details = { ...failure.details, partialOutputRemoved: true };
    throw failure;
  }
}

// ---------------------------------------------------------------------------
// Process-descriptor observer (Linux /proc; a no-op elsewhere).
// ---------------------------------------------------------------------------

class FdObserver {
  constructor() {
    this.supported = fs.existsSync('/proc/self/fd');
    this.lastRunFileCount = 0;
    this.peakRunFiles = 0;
  }

  count() {
    if (!this.supported) return 0;
    let n = 0;
    let runFiles = 0;
    try {
      for (const entry of fs.readdirSync('/proc/self/fd')) {
        let target;
        try { target = fs.readlinkSync('/proc/self/fd/' + entry); } catch { continue; }
        n += 1;
        if (target.endsWith('.run')) runFiles += 1;
      }
    } catch {
      return 0;
    }
    this.lastRunFileCount = runFiles;
    if (runFiles > this.peakRunFiles) this.peakRunFiles = runFiles;
    return n;
  }
}

// ---------------------------------------------------------------------------
// Published JSONL output writer/reader.
// ---------------------------------------------------------------------------

class OutputLineWriter {
  constructor(path, pool) {
    this.path = path;
    this.pool = pool;
    this.fd = null;
    this.buf = [];
    this.bufBytes = 0;
    this.bytesWritten = 0;
    this.records = 0;
  }

  open() {
    this.pool.acquire('writer');
    this.fd = fs.openSync(this.path, 'w');
    return this;
  }

  append(rec) {
    this.buf.push(rec.line, '\n');
    this.bufBytes += rec.line.length + 1;
    this.records += 1;
    if (this.bufBytes >= OUTPUT_CHUNK_BYTES) this.flush();
  }

  flush() {
    if (this.buf.length === 0) return;
    const bytes = Buffer.from(this.buf.join(''), 'utf8');
    fs.writeSync(this.fd, bytes, 0, bytes.length);
    this.bytesWritten += bytes.length;
    this.buf = [];
    this.bufBytes = 0;
  }

  close() {
    this.flush();
    fs.closeSync(this.fd);
    this.fd = null;
    this.pool.release('writer');
  }
}

class JsonlSeqReader {
  constructor(path, pool, readBufferBytes) {
    this.path = path;
    this.pool = pool;
    this.readBufferBytes = Math.max(1024, readBufferBytes | 0);
    this.fd = null;
    this.fileSize = 0;
    this.consumed = 0;
    this.pending = '';
    this.done = false;
  }

  open() {
    this.pool.acquire('reader');
    this.fd = fs.openSync(this.path, 'r');
    this.fileSize = fs.statSync(this.path).size;
    return this;
  }

  next() {
    while (true) {
      const nl = this.pending.indexOf('\n');
      if (nl >= 0) {
        const line = this.pending.slice(0, nl);
        this.pending = this.pending.slice(nl + 1);
        if (line.length === 0) continue;
        return parseOutputLine(line);
      }
      if (this.done) {
        if (this.pending.length === 0) return null;
        const line = this.pending;
        this.pending = '';
        return parseOutputLine(line);
      }
      const buf = Buffer.allocUnsafe(this.readBufferBytes);
      const got = fs.readSync(this.fd, buf, 0, buf.length, this.consumed);
      if (got === 0) { this.done = true; continue; }
      this.consumed += got;
      this.pending += buf.toString('utf8', 0, got);
    }
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
      this.pool.release('reader');
    }
  }
}

function parseOutputLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new SortFailure('verify-output', 'output-line-not-json',
      'output line is not valid JSON', { line: line.slice(0, 200) });
  }
  if (parsed.k === undefined || parsed.a === undefined) {
    throw new SortFailure('verify-output', 'output-line-missing-fields',
      'output line lacks "k" or "a"', { line: line.slice(0, 200) });
  }
  return { key: String(parsed.k), seq: parsed.a, line };
}

function compareFor(tieBreak) {
  if (tieBreak === 'seq') return compareRecords;
  // Demonstration mode: key-only comparison. Equal keys are then ordered by
  // whatever the heap happens to do — precisely the instability the stable
  // comparator exists to prevent.
  return (a, b) => compareKey(a.key, b.key);
}

function compareKey(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function predictLayers(runCount, fanIn) {
  if (runCount === 0) return 0;
  let layers = 1;
  let level = runCount;
  while (level > fanIn) {
    level = Math.ceil(level / fanIn);
    layers += 1;
  }
  return layers;
}

function recordTiming(stats, stage, t0) {
  stats.timings[stage] = round(now() - t0, 1);
}

function now() {
  return performance.now();
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1048576).toFixed(2)} MiB`;
}

function safeRecord(rec) {
  try {
    return { keys: Object.keys(rec ?? {}), sample: JSON.stringify(rec).slice(0, 120) };
  } catch {
    return { keys: [], sample: '<unserializable>' };
  }
}

function safeUnlink(path) {
  try { fs.unlinkSync(path); } catch { /* already gone */ }
}
