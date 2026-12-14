import assert from "node:assert/strict";
import test from "node:test";

import { INPUT_GAIN } from "../src/level.ts";
import { record } from "../src/recorder.ts";
import { HEADER_BYTES } from "../src/wav.ts";

// Wiring tests for the recorder's audio topology (issue #16). The x8 gain node
// must sit ahead of the live tap and the analyser meter, while the
// MediaRecorder takes the raw mic: a gained stream clips there. stop() must then
// level the recording, or the final pass silently loses the quiet words the
// gain exists to save. The fakes are plain objects; real WebAudio rendering,
// the MediaRecorder codec and decodeAudioData are the Desktop hand-check's job.

interface FakeNode {
  connections: unknown[];
  disconnected: boolean;
  connect(target: unknown): void;
  disconnect(): void;
}

function makeNode(): FakeNode {
  const node: FakeNode = {
    connections: [],
    disconnected: false,
    connect(target: unknown) {
      node.connections.push(target);
    },
    disconnect() {
      node.disconnected = true;
    },
  };
  return node;
}

// Per-test state, reset by installFakes(). Tests in a file run sequentially,
// and node --test gives each file its own process.
const contexts: FakeAudioContext[] = [];
const recorders: FakeMediaRecorder[] = [];
const trackStops = { count: 0 };
// What the fake decodeAudioData returns for the recording.
let decoded = new Float32Array(0);

// The fake getUserMedia stream: the physical mic. Its tracks are what cancel()
// must stop.
const rawStream = {
  getTracks: () => [
    {
      stop: () => {
        trackStops.count += 1;
      },
    },
  ],
};

class FakeAudioContext {
  readonly sampleRate = 48000;
  readonly destination: FakeNode = makeNode();
  readonly gains: Array<FakeNode & { gain: { value: number } }> = [];
  readonly sources: Array<FakeNode & { stream: unknown }> = [];
  readonly analysers: Array<FakeNode & { fftSize: number }> = [];
  readonly taps: Array<FakeNode & { onaudioprocess: unknown }> = [];
  closed = false;

  constructor() {
    contexts.push(this);
  }

  async close() {
    this.closed = true;
  }

  createGain() {
    const node: FakeNode & { gain: { value: number } } = Object.assign(makeNode(), {
      gain: { value: 1 },
    });
    this.gains.push(node);
    return node;
  }

  createAnalyser() {
    const node: FakeNode & { fftSize: number } = Object.assign(makeNode(), { fftSize: 2048 });
    this.analysers.push(node);
    return node;
  }

  createMediaStreamSource(stream: unknown) {
    const node: FakeNode & { stream: unknown } = Object.assign(makeNode(), { stream });
    this.sources.push(node);
    return node;
  }

  createScriptProcessor() {
    const node: FakeNode & { onaudioprocess: unknown } = Object.assign(makeNode(), {
      onaudioprocess: null,
    });
    this.taps.push(node);
    return node;
  }

  async decodeAudioData() {
    return { getChannelData: () => decoded };
  }
}

class FakeMediaRecorder {
  state = "inactive";
  started = false;
  stopped = false;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  readonly stream: unknown;

  constructor(stream: unknown) {
    this.stream = stream;
    recorders.push(this);
  }

  start() {
    this.started = true;
    this.state = "recording";
  }

  stop() {
    this.stopped = true;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["encoded"]) });
    this.onstop?.();
  }
}

function installFakes() {
  contexts.length = 0;
  recorders.length = 0;
  trackStops.count = 0;

  // Node ships globals like `navigator` (defined via a getter) and Blob;
  // defineProperty overrides them where plain assignment could be refused.
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices: { getUserMedia: async () => rawStream } },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "AudioContext", {
    value: FakeAudioContext,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    value: FakeMediaRecorder,
    configurable: true,
    writable: true,
  });
}

test("record() puts the input gain ahead of the tap and the analyser, not the recorder (#16)", async () => {
  installFakes();
  await record({ onSamples: () => {} });

  assert.equal(contexts.length, 1);
  const meter = contexts[0];
  const [source] = meter.sources;
  const [inputGain, mute] = meter.gains;
  const [analyser] = meter.analysers;
  const [tap] = meter.taps;

  // In the graph, the raw mic stream feeds only the gain node.
  assert.equal(source.stream, rawStream);
  assert.deepEqual(source.connections, [inputGain]);

  // The gain carries the fixed factor and feeds the analyser and the tap:
  // one policy for live, gate and heard.
  assert.equal(inputGain.gain.value, INPUT_GAIN);
  assert.ok(inputGain.connections.includes(analyser));
  assert.ok(inputGain.connections.includes(tap));

  // The tap chain keeps the zero-gain mute -> destination quirk (the
  // ScriptProcessorNode only fires once it reaches the destination).
  assert.deepEqual(tap.connections, [mute]);
  assert.deepEqual(mute.connections, [meter.destination]);

  // The recorder takes the raw mic: the gained stream would clip in it.
  assert.equal(recorders.length, 1);
  const recorder = recorders[0];
  assert.equal(recorder.stream, rawStream);
  assert.equal(recorder.started, true);
});

test("record() without onSamples still records the raw stream (#16)", async () => {
  installFakes();
  await record();

  const meter = contexts[0];
  assert.equal(meter.taps.length, 0);
  assert.equal(meter.gains.length, 1); // no mute node without the tap
  const [source] = meter.sources;
  const [inputGain] = meter.gains;
  assert.deepEqual(source.connections, [inputGain]);
  assert.equal(recorders[0].stream, rawStream);
});

test("stop() lifts a quiet recording and never clips a loud one (#16)", async () => {
  const recordedPeak = async (level: number) => {
    installFakes();
    decoded = new Float32Array(16000).fill(level);
    const wav = await (await record()).stop();
    const view = new DataView(wav.buffer);
    return view.getInt16(HEADER_BYTES + 16000, true) / 0x7fff;
  };
  assert.ok(Math.abs((await recordedPeak(0.01)) - 0.01 * INPUT_GAIN) < 1e-3);
  assert.ok((await recordedPeak(0.8)) <= 0.9);
});

test("cancel() stops the raw mic tracks, disconnects the graph and closes the context (#16)", async () => {
  installFakes();
  const recording = await record({ onSamples: () => {} });
  const meter = contexts[0];
  const recorder = recorders[0];
  assert.equal(recorder.state, "recording");

  recording.cancel();

  assert.equal(recorder.state, "inactive");
  assert.equal(recorder.stopped, true);
  // The physical mic is the raw stream: its tracks are what must stop.
  assert.equal(trackStops.count, 1);
  assert.equal(meter.closed, true);
  assert.equal(meter.sources[0].disconnected, true);
  assert.equal(meter.gains[0].disconnected, true);
  assert.equal(meter.taps[0].disconnected, true);
});
