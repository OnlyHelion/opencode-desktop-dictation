// The transport encoding for recorded buffers. The Psychoscript sandbox
// declares no btoa/atob, and the Process service's stdin is text-only, so
// the bytes that cross the Contracts boundary (window half -> app half) and
// the bytes that reach the engine's file writer both ride as base64 strings.
// Strict RFC 4648: the encoder never emits whitespace; the decoder skips
// whitespace (a reader-side tool may wrap lines) and rejects anything else.
//
// The decoder is two pure passes (scanInto: chars -> 6-bit values, whitespace
// skipped; emitInto: value groups -> bytes), because a 5-minute recording
// rides as ~12.8 MB of base64 and the host aborts any synchronous stretch
// longer than 250 ms without an await: the app half drives the passes in
// chunks (gui/chunked.js) and yields between them. decode() below is the
// whole-input composition; a string-building decode (clean += char) is
// quadratic in the host VM's string model and was the tracer bullet's first
// 250 ms guard abort. No dependencies - pure module, seam-1 tested in
// test/gui-base64.test.ts.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// charCode -> 6-bit value, -1 for anything outside the alphabet.
const VALUES = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) VALUES[ALPHABET.charCodeAt(i)] = i;

// The value scan stores for "=", distinguishable from an invalid character
// (-1, which scanInto never stores - it throws) so emitInto can tell padding
// from garbage without looking at the source string again.
const PAD = -2;

// ASCII whitespace only: \n \r \t and space. Anything else invalid throws.
function isWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Encodes bytes as base64 with "=" padding (RFC 4648, no line breaks).
 * Linear: one pass pushing four-character groups, one join.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function encode(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : -1;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : -1;
    parts.push(ALPHABET[b0 >> 2]);
    parts.push(ALPHABET[((b0 & 0x03) << 4) | (b1 < 0 ? 0 : b1 >> 4)]);
    parts.push(b1 < 0 ? "=" : ALPHABET[((b1 & 0x0f) << 2) | (b2 < 0 ? 0 : b2 >> 6)]);
    parts.push(b2 < 0 ? "=" : ALPHABET[b2 & 0x3f]);
  }
  return parts.join("");
}

/**
 * Pass 1 of the decode: the source characters of [from, to) become 6-bit
 * values (or PAD for "=") written into `values` starting at `offset`;
 * whitespace is skipped. Position-independent - any slice boundary works -
 * so the app half can scan a 12.8 MB string in chunks and yield between.
 * @param {string} text
 * @param {number} from inclusive
 * @param {number} to exclusive
 * @param {Int8Array} values destination (must hold every non-whitespace char)
 * @param {number} offset where to start writing
 * @returns {number} the new value count (offset advanced)
 */
function scanInto(text, from, to, values, offset) {
  let size = offset;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (isWhitespace(code)) continue;
    if (code === 0x3d) {
      values[size++] = PAD;
      continue;
    }
    // Above ASCII the table has no entry: the old string-building decode
    // read undefined here and silently stored zero; the contract rejects.
    const value = code < 128 ? VALUES[code] : -1;
    if (value < 0) throw new Error("Invalid base64 character");
    values[size++] = value;
  }
  return size;
}

/**
 * Pass 2 of the decode: the value groups [groupFrom, groupTo) (group g is
 * values[g*4 .. g*4+4)) become bytes written into `out` starting at `offset`.
 * Group-local: only the final group of the whole count may carry padding.
 * @param {Int8Array} values
 * @param {number} count total values scanned (multiple of 4)
 * @param {number} groupFrom inclusive
 * @param {number} groupTo exclusive
 * @param {Uint8Array} out destination
 * @param {number} offset where to start writing
 * @returns {number} the new byte count (offset advanced)
 */
function emitInto(values, count, groupFrom, groupTo, out, offset) {
  if (count % 4 !== 0) throw new Error("Invalid base64: bad length");
  const totalGroups = count / 4;
  let size = offset;
  for (let g = groupFrom; g < groupTo; g++) {
    const i = g * 4;
    const final = i + 4 === count;
    let pad = 0;
    if (final && values[i + 3] === PAD) pad = values[i + 2] === PAD ? 2 : 1;
    else if (values[i + 2] === PAD || values[i + 3] === PAD)
      throw new Error("Invalid base64: misplaced padding");
    const group = [];
    for (let k = 0; k < 4 - pad; k++) {
      const value = values[i + k];
      if (value < 0) throw new Error("Invalid base64 character");
      group.push(value);
    }
    out[size++] = (group[0] << 2) | (group[1] >> 4);
    if (pad < 2) out[size++] = ((group[1] & 0x0f) << 4) | (group[2] >> 2);
    if (pad < 1) out[size++] = ((group[2] & 0x03) << 6) | group[3];
  }
  return size;
}

/**
 * Decodes base64 back to bytes (the whole-input composition of the two
 * passes). Whitespace is skipped; a length that is not a multiple of 4, a
 * character outside the alphabet, or "=" anywhere but the final group's end
 * is an error - every producer on this path is ours.
 * @param {string} text
 * @returns {Uint8Array}
 */
function decode(text) {
  const values = new Int8Array(text.length);
  const count = scanInto(text, 0, text.length, values, 0);
  if (count % 4 !== 0) throw new Error("Invalid base64: bad length");
  const out = new Uint8Array((count / 4) * 3);
  const size = emitInto(values, count, 0, count / 4, out, 0);
  return size === out.length ? out : out.subarray(0, size);
}

module.exports = { encode, decode, scanInto, emitInto };
