import assert from "node:assert/strict";
import test from "node:test";

import {
  ChunkServerUnavailable,
  buildMultipartBody,
  ensureChunkServer,
  parseInferenceResponse,
  stopChunkServer,
  transcribeChunkServer,
} from "../src/server.ts";

// Unit tests for the pure parts plus the poison state machine driven through a
// bogus binary path (the spawn dies during startup, no real server needed -
// CI has no runtime). Module state is per-file: node --test isolates files.

test("builds a multipart body with a single wav part", () => {
  const wav = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x10]);
  const { contentType, body } = buildMultipartBody(wav);
  const prefix = "multipart/form-data; boundary=";
  assert.ok(contentType.startsWith(prefix));
  const boundary = contentType.slice(prefix.length);
  assert.ok(boundary.length > 0);

  const buffer = Buffer.from(body);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunk.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    "utf8",
  );
  assert.ok(buffer.subarray(0, head.length).equals(head));
  assert.ok(buffer.subarray(head.length, head.length + wav.length).equals(Buffer.from(wav)));
  assert.equal(
    buffer.subarray(head.length + wav.length).toString("utf8"),
    `\r\n--${boundary}--\r\n`,
  );
});

test("parses the inference JSON and trims the text", () => {
  // The server returns a leading space and a trailing newline (verified live);
  // the newline arrives as a JSON escape, so double the backslash here.
  assert.equal(
    parseInferenceResponse('{"text":" The quick brown fox...\\n"}'),
    "The quick brown fox...",
  );
  assert.throws(() => parseInferenceResponse("not json"), /invalid JSON/);
  assert.throws(() => parseInferenceResponse('{"nope":1}'), /no text field/);
  assert.throws(() => parseInferenceResponse('{"text":42}'), /no text field/);
});

test("stopChunkServer is safe without a running server", () => {
  stopChunkServer();
  assert.doesNotThrow(() => stopChunkServer());
});

test("transcribeChunkServer refuses without a ready server", async () => {
  stopChunkServer();
  await assert.rejects(
    transcribeChunkServer(Uint8Array.from([1, 2, 3, 4])),
    ChunkServerUnavailable,
  );
});

test("poisons the slot after a failed start until stopped", async () => {
  stopChunkServer();
  // A bogus path makes the spawn die during startup (ENOENT on both platforms).
  const opts = {
    binary: "definitely-not-a-whisper-server-binary",
    model: "fake-model.bin",
    language: "en",
    threads: 1,
  };
  // First failure is a real error (with the startup log tail), not the
  // unavailable marker: the caller should see why it failed.
  await assert.rejects(ensureChunkServer(opts), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.ok(!(err instanceof ChunkServerUnavailable));
    return true;
  });
  // While poisoned, ensure fails fast without retrying the spawn...
  await assert.rejects(ensureChunkServer(opts), ChunkServerUnavailable);
  // ...and infer refuses too.
  await assert.rejects(
    transcribeChunkServer(Uint8Array.from([1, 2, 3, 4])),
    ChunkServerUnavailable,
  );
  // stopChunkServer clears the poison: the next ensure tries (and fails) again.
  stopChunkServer();
  await assert.rejects(ensureChunkServer(opts));
  stopChunkServer();
});
