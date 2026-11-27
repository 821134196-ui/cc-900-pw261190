// Small, dependency-free CRC-32 (IEEE 802.3). Every run file is sealed with a
// checksum over its record body, so a truncated or corrupted segment is
// *detected* rather than silently accepted as a short-but-valid run.

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export const CRC_INIT = 0xffffffff;

/** Incremental update. Pass a native byte array / Buffer view. */
export function crc32Update(state, bytes) {
  let c = state >>> 0;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

export function crc32Final(state) {
  return (state ^ 0xffffffff) >>> 0;
}

export function crc32Bytes(bytes) {
  return crc32Final(crc32Update(CRC_INIT, bytes));
}

export function crc32String(str) {
  return crc32Bytes(utf8(str));
}

export function toHex(n) {
  return n.toString(16).padStart(8, '0');
}

const encoder = new TextEncoder();

export function utf8(str) {
  return encoder.encode(str);
}

export function byteLength(str) {
  return utf8(str).byteLength;
}

// FNV-1a over UTF-8 bytes. Cheap deterministic fingerprint used to compare
// duplicate-key arrival orderings between runs and between test runs.
export function fingerprint(str) {
  const bytes = utf8(str);
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return toHex(h) + '-' + bytes.length.toString(16);
}
