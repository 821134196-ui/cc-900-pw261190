import fs from 'node:fs';
import { CRC_INIT, crc32Final, crc32Update, toHex } from './crc32.js';
import { SortFailure } from './errors.js';

/**
 * Sealed run-file layout
 * ----------------------
 *   header (16 B):  magic "XRUN" | u32 version | u32 runId | u32 reserved
 *   body:           record* where record = u32 keyLen | u32 lineLen | u32 seq
 *                                             | key (UTF-8) | line (UTF-8)
 *   footer (20 B):  magic "XEND" | u32 recordCount | u32 bodyBytes
 *                                | u32 bodyCrc | u32 footerCrc
 *
 * The footer is written last, so any truncation of the tail removes the
 * "XEND" marker and/or lands the file end before the declared end. A flipped
 * byte in the body is caught by `bodyCrc`. Neither is ever treated as "a
 * shorter, still-correct run": the reader raises a named failure, and the
 * sorter never publishes output for a failed sort.
 */

const MAGIC = 'XRUN';
const END_MAGIC = 'XEND';
const VERSION = 1;
const HEADER_BYTES = 16;
const FOOTER_BYTES = 20;

export function compareRecords(a, b) {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return a.seq - b.seq;
}

/** @param {string} dir @param {string} name @param {import('./handles.js').HandlePool} pool */
export class RunWriter {
  constructor(dir, name, pool, runId) {
    this.dir = dir;
    this.name = name;
    this.path = dir + '/' + name;
    this.pool = pool;
    this.runId = runId;
    this.fd = null;
    this.records = 0;
    this.bodyBytes = 0;
    this.crc = CRC_INIT;
    this.closed = false;
  }

  open() {
    this.pool.acquire('writer');
    this.fd = fs.openSync(this.path, 'w');
    const header = Buffer.alloc(HEADER_BYTES);
    header.write(MAGIC, 0, 'ascii');
    header.writeUInt32LE(VERSION, 4);
    header.writeUInt32LE(this.runId, 8);
    header.writeUInt32LE(0, 12);
    fs.writeSync(this.fd, header, 0, header.length);
    return this;
  }

  append(record) {
    if (this.closed) throw new Error('append after close');
    const keyBytes = Buffer.from(record.key, 'utf8');
    const lineBytes = Buffer.from(record.line, 'utf8');
    const frame = Buffer.allocUnsafe(12 + keyBytes.length + lineBytes.length);
    frame.writeUInt32LE(keyBytes.length, 0);
    frame.writeUInt32LE(lineBytes.length, 4);
    frame.writeUInt32LE(record.seq >>> 0, 8);
    keyBytes.copy(frame, 12);
    lineBytes.copy(frame, 12 + keyBytes.length);
    fs.writeSync(this.fd, frame, 0, frame.length);
    this.records += 1;
    this.bodyBytes += frame.length;
    this.crc = crc32Update(this.crc, frame);
  }

  close() {
    if (this.closed) return this.info();
    const footer = Buffer.allocUnsafe(FOOTER_BYTES);
    footer.write(END_MAGIC, 0, 'ascii');
    footer.writeUInt32LE(this.records, 4);
    footer.writeUInt32LE(this.bodyBytes, 8);
    footer.writeUInt32LE(crc32Final(this.crc), 12);
    // CRC over the first 16 footer bytes, so a mangled footer is also caught.
    footer.writeUInt32LE(crc32Update(CRC_INIT, footer.subarray(0, 16)), 16);
    fs.writeSync(this.fd, footer, 0, footer.length);
    fs.closeSync(this.fd);
    this.pool.release('writer');
    this.fd = null;
    this.closed = true;
    return this.info();
  }

  info() {
    return {
      runId: this.runId,
      path: this.path,
      name: this.name,
      records: this.records,
      bytes: HEADER_BYTES + this.bodyBytes + FOOTER_BYTES,
      bodyBytes: this.bodyBytes,
    };
  }
}

/** @param {string} path @param {import('./handles.js').HandlePool} pool @param {number} readBufferBytes */
export class RunReader {
  constructor(path, pool, readBufferBytes, meta = {}) {
    this.path = path;
    this.pool = pool;
    this.readBufferBytes = Math.max(256, readBufferBytes | 0);
    this.meta = meta;
    this.fd = null;
    this.buf = Buffer.allocUnsafe(this.readBufferBytes);
    this.bufPos = 0;
    this.bufLen = 0;
    this.filePos = 0; // bytes physically read from disk
    this.fileSize = -1;
    this.consumed = 0; // body bytes parsed
    this.bodyEnd = 0;
    this.records = 0;
    this.expectedRecords = -1;
    this.expectedBodyBytes = -1;
    this.expectedCrc = -1;
    this.crc = CRC_INIT;
    this.done = false;
    this.seal = null;
  }

  open() {
    this.pool.acquire('reader');
    this.fd = fs.openSync(this.path, 'r');
    this.fileSize = fs.fstatSync(this.fd).size;
    if (this.fileSize < HEADER_BYTES + FOOTER_BYTES) {
      this._fail('run-truncated',
        `run file is ${this.fileSize} B, below the header+footer floor (${HEADER_BYTES + FOOTER_BYTES} B)`,
        { fileSize: this.fileSize });
    }
    const header = this._readAt(0, HEADER_BYTES);
    if (header.toString('ascii', 0, 4) !== MAGIC) {
      this._fail('run-corrupt', 'invalid run header magic', { fileSize: this.fileSize });
    }
    const version = header.readUInt32LE(4);
    if (version !== VERSION) {
      this._fail('run-corrupt', `unsupported run version ${version}`, { version });
    }
    this.headerRunId = header.readUInt32LE(8);
    this.filePos = HEADER_BYTES;
    // Read the footer directly from the end so truncation can be diagnosed
    // precisely (declared vs present bytes), not just "EOF while parsing".
    const trailerOffset = this.fileSize - FOOTER_BYTES;
    const trailer = this._readAt(trailerOffset, FOOTER_BYTES);
    if (trailer.toString('ascii', 0, 4) !== END_MAGIC) {
      this._fail('run-truncated',
        `run trail marker missing at byte ${trailerOffset}; file ends without a complete sealed footer`,
        { fileSize: this.fileSize, trailerOffset, expectedTrailerBytes: FOOTER_BYTES });
    }
    if (trailer.readUInt32LE(16) !== crc32Update(CRC_INIT, trailer.subarray(0, 16))) {
      this._fail('run-corrupt', 'run footer checksum mismatch', { fileSize: this.fileSize });
    }
    this.expectedRecords = trailer.readUInt32LE(4);
    this.expectedBodyBytes = trailer.readUInt32LE(8);
    this.expectedCrc = trailer.readUInt32LE(12);
    this.bodyEnd = this.expectedBodyBytes;
    if (this.fileSize !== HEADER_BYTES + this.expectedBodyBytes + FOOTER_BYTES) {
      this._fail('run-truncated',
        `run declares ${this.expectedBodyBytes} B of records but the file size implies ${this.fileSize - HEADER_BYTES - FOOTER_BYTES} B`,
        {
          declaredBodyBytes: this.expectedBodyBytes,
          presentBodyBytes: this.fileSize - HEADER_BYTES - FOOTER_BYTES,
          declaredRecords: this.expectedRecords,
        });
    }
    return this;
  }

  /** @returns {{key:string,line:string,seq:number}|null} */
  next() {
    if (this.done) return null;
    if (this.consumed >= this.bodyEnd) {
      this._finish();
      return null;
    }
    const head = this._read(12);
    const keyLen = head.readUInt32LE(0);
    const lineLen = head.readUInt32LE(4);
    const seq = head.readUInt32LE(8);
    this.crc = crc32Update(this.crc, head); // before the payload read reuses the buffer
    if (this.consumed + 12 + keyLen + lineLen > this.bodyEnd) {
      this._fail('run-truncated',
        `record ${this.records + 1} runs ${12 + keyLen + lineLen} B past the declared body end`,
        { recordsSoFar: this.records, keyLen, lineLen });
    }
    const payload = this._read(keyLen + lineLen);
    this.crc = crc32Update(this.crc, payload);
    this.consumed += 12 + keyLen + lineLen;
    this.records += 1;
    const key = payload.toString('utf8', 0, keyLen);
    const line = payload.toString('utf8', keyLen, keyLen + lineLen);
    return { key, line, seq };
  }

  _finish() {
    this.done = true;
    if (this.records !== this.expectedRecords) {
      this._fail('run-truncated',
        `run seal declares ${this.expectedRecords} records, reader parsed ${this.records}`,
        { expectedRecords: this.expectedRecords, parsedRecords: this.records });
    }
    const actualCrc = crc32Final(this.crc);
    if (actualCrc !== this.expectedCrc) {
      this._fail('run-corrupt',
        `run body checksum mismatch (declared ${toHex(this.expectedCrc)}, computed ${toHex(actualCrc)})`,
        { expectedCrc: toHex(this.expectedCrc), actualCrc: toHex(actualCrc), records: this.records });
    }
    this.seal = { records: this.records, bodyBytes: this.consumed, crc: toHex(actualCrc) };
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
      this.pool.release('reader');
    }
  }

  _fail(code, message, details) {
    const err = new SortFailure(this.meta.stage ?? 'merge', code, message, {
      runId: this.meta.runId ?? this.headerRunId ?? null,
      runName: this.meta.name ?? null,
      path: this.path,
      ...details,
    });
    this.close();
    throw err;
  }

  _readAt(offset, n) {
    const out = Buffer.allocUnsafe(n);
    let read = 0;
    while (read < n) {
      const got = fs.readSync(this.fd, out, read, n - read, offset + read);
      if (got === 0) {
        this._fail('run-truncated', `unexpected EOF at byte ${offset + read}`, { fileSize: this.fileSize });
      }
      read += got;
    }
    return out;
  }

  /**
   * Returns a view of the next n body bytes. Valid bytes live in
   * buf[bufPos .. bufPos+bufLen); reads append after bufPos+bufLen and only
   * compact/grow when needed, never once per record.
   */
  _read(n) {
    if (n > this.buf.length) {
      const grown = Buffer.allocUnsafe(Math.max(n, this.buf.length * 2));
      this.buf.copy(grown, 0, this.bufPos, this.bufPos + this.bufLen);
      this.buf = grown;
      this.bufPos = 0;
    } else if (this.bufPos + this.bufLen + n > this.buf.length && this.bufPos > 0) {
      this.buf.copy(this.buf, 0, this.bufPos, this.bufPos + this.bufLen);
      this.bufPos = 0;
    }
    while (this.bufLen < n) {
      const free = this.buf.length - this.bufPos - this.bufLen;
      const got = fs.readSync(this.fd, this.buf, this.bufPos + this.bufLen, free, this.filePos);
      if (got === 0) {
        this._fail('run-truncated',
          `unexpected EOF after ${this.consumed} B of records (declared ${this.bodyEnd} B)`,
          { consumed: this.consumed, declaredBodyBytes: this.bodyEnd });
      }
      this.bufLen += got;
      this.filePos += got;
    }
    const out = this.buf.subarray(this.bufPos, this.bufPos + n);
    this.bufPos += n;
    this.bufLen -= n;
    if (this.bufLen === 0) this.bufPos = 0;
    return out;
  }
}
