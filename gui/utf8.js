// The UTF-8 codec for the hint pipeline. The sandbox declares no
// TextEncoder/TextDecoder (opencode.d.ts globals are task/console/timers/
// AbortSignal/AbortController/module/exports/require only), and the sherpa
// tokens file is UTF-8 that may carry non-ASCII tokens for the model's 25
// European languages. Strict: lone surrogates and malformed sequences throw
// instead of silently substituting - a corrupt vocab file reaches the engine.
// Both directions are linear builds (array push + join): the host aborts any
// synchronous stretch over 250 ms, and a per-character string += is
// quadratic in its string model (the tracer bullet's first guard abort).
// Pure module, seam-1 tested in test/gui-utf8.test.ts.

/**
 * Encodes a string as UTF-8 bytes (CESU never: an unpaired surrogate throws).
 * @param {string} text
 * @returns {Uint8Array}
 */
function encode(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
      continue;
    }
    if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error("Lone surrogate in input");
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error("Lone surrogate in input");
    }
    if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Decodes UTF-8 bytes back to a string. Overlong encodings, stray
 * continuation bytes, truncated sequences and surrogate code points throw.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decode(bytes) {
  const parts = [];
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i];
    let code;
    let length;
    if (lead < 0x80) {
      code = lead;
      length = 1;
    } else if (lead >= 0xc2 && lead <= 0xdf) {
      code = lead & 0x1f;
      length = 2;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      code = lead & 0x0f;
      length = 3;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      code = lead & 0x07;
      length = 4;
    } else {
      throw new Error("Invalid UTF-8 lead byte");
    }
    if (i + length > bytes.length) throw new Error("Truncated UTF-8 sequence");
    for (let k = 1; k < length; k++) {
      const byte = bytes[i + k];
      if ((byte & 0xc0) !== 0x80) throw new Error("Invalid UTF-8 continuation byte");
      code = (code << 6) | (byte & 0x3f);
    }
    i += length;
    const min = length === 2 ? 0x80 : length === 3 ? 0x800 : length === 4 ? 0x10000 : 0;
    if (code < min) throw new Error("Overlong UTF-8 sequence");
    if (code > 0x10ffff) throw new Error("UTF-8 code point out of range");
    if (code >= 0xd800 && code <= 0xdfff) throw new Error("UTF-16 surrogate in input");
    if (code < 0x10000) {
      parts.push(String.fromCharCode(code));
    } else {
      const pair = code - 0x10000;
      parts.push(String.fromCharCode(0xd800 + (pair >> 10), 0xdc00 + (pair & 0x3ff)));
    }
  }
  return parts.join("");
}

module.exports = { encode, decode };
