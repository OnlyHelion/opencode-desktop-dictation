// The transport encoding for recorded buffers. The Psychoscript sandbox
// declares no btoa/atob, and the Process service's stdin is text-only, so
// the bytes that cross the Contracts boundary (window half -> app half) and
// the bytes that reach the engine's file writer both ride as base64 strings.
// Strict RFC 4648: the encoder never emits whitespace; the decoder skips
// whitespace (a reader-side tool may wrap lines) and rejects anything else.
// No dependencies - pure module, seam-1 tested in test/gui-base64.test.ts.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// charCode -> 6-bit value, -1 for anything outside the alphabet.
const VALUES = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) VALUES[ALPHABET.charCodeAt(i)] = i;

// ASCII whitespace only: \n \r \t and space. Anything else invalid throws.
function isWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Encodes bytes as base64 with "=" padding (RFC 4648, no line breaks).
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
 * Decodes base64 back to bytes. Whitespace is skipped; a length that is not
 * a multiple of 4, a character outside the alphabet, or "=" anywhere but the
 * final group's end is an error - every producer on this path is ours.
 * @param {string} text
 * @returns {Uint8Array}
 */
function decode(text) {
  let clean = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isWhitespace(code)) continue;
    clean += text[i];
  }
  if (clean.length % 4 !== 0) throw new Error("Invalid base64: bad length");
  const out = new Uint8Array((clean.length / 4) * 3);
  let size = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const final = i + 4 === clean.length;
    let pad = 0;
    if (final && clean[i + 3] === "=") pad = clean[i + 2] === "=" ? 2 : 1;
    else if (clean[i + 2] === "=" || clean[i + 3] === "=")
      throw new Error("Invalid base64: misplaced padding");
    const group = [];
    for (let k = 0; k < 4 - pad; k++) {
      const value = VALUES[clean.charCodeAt(i + k)];
      if (value < 0) throw new Error("Invalid base64 character");
      group.push(value);
    }
    out[size++] = (group[0] << 2) | (group[1] >> 4);
    if (pad < 2) out[size++] = ((group[1] & 0x0f) << 4) | (group[2] >> 2);
    if (pad < 1) out[size++] = ((group[2] & 0x03) << 6) | group[3];
  }
  return size === out.length ? out : out.subarray(0, size);
}

module.exports = { encode, decode };
