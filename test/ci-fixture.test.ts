import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { hasDecodableSamples } from "../src/parakeet.ts";
import { assertWav } from "../src/wav.ts";

// The CI full-decode job (ticket #38) decodes this fixture with the real
// engine: assertWav rejects anything encodeWav did not write, and the engine
// aborts below MIN_DECODABLE_SAMPLES, so the committed fixture must pass both
// production guards. This pins the artifact against corruption, eol mangling
// or a replacement with silence, locally instead of on the runner.
test("the CI decode fixture passes the production WAV guards", () => {
  const file = path.join(import.meta.dirname, "fixtures", "ci-tone-3s.wav");
  const wav = new Uint8Array(fs.readFileSync(file));
  assertWav(wav);
  assert.ok(hasDecodableSamples(wav), "fixture must hold enough samples for the engine");
});
