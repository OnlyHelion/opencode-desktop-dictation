import { HOP_MS, SOUND_LEVEL, WINDOW_MS, resample } from "./chunks.ts";
import { SAMPLE_RATE, encodeWav } from "./wav.ts";

export interface Chunk {
  wav: Uint8Array;
  hasSpeech: boolean;
}

export interface Recording {
  // Mic loudness, as RMS from 0 to 1.
  level(): number;
  stop(): Promise<Uint8Array>;
  cancel(): void;
  // The latest live-dictation chunk: the last WINDOW_MS of 16 kHz mono WAV,
  // covering the most recent HOP_MS of new audio. Undefined while there is not
  // enough new audio yet, and for hops whose region is silent (RMS below
  // SOUND_LEVEL): each call advances past one hop, so consecutive calls cover
  // consecutive hops. Safe after stop()/cancel(): always undefined then.
  chunk(): Chunk | undefined;
}

// Records the microphone, then decodes and resamples to 16 kHz mono WAV.
// While recording, the same stream is also tapped for live dictation: raw PCM
// accumulates here and chunk() hands out overlapping 16 kHz slices. The final
// full-file WAV path (stop()) is unchanged and stays the final-pass source.
//
// `options.deviceId` pins the recording to one microphone (exact match). When
// that device is gone or unavailable the call falls back to the system default
// mic and reports it through `options.onFallback`, so dictation keeps working
// instead of failing on a stale deviceId. With no deviceId the OS default mic
// is used, as before.
export async function record(options?: {
  deviceId?: string;
  onFallback?: (message: string) => void;
}): Promise<Recording> {
  const base = { channelCount: 1, echoCancellation: true, noiseSuppression: true };
  let stream: MediaStream;
  if (options?.deviceId) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...base, deviceId: { exact: options.deviceId } },
      });
    } catch {
      // The chosen device is gone (unplugged, disabled): fall back to the
      // default mic so recording still starts, and say so.
      options.onFallback?.("Selected microphone unavailable - using the system default");
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base } });
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base } });
  }
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  recorder.start();
  const meter = new AudioContext();
  const analyser = meter.createAnalyser();
  const source = meter.createMediaStreamSource(stream);
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  // Live-dictation tap. ScriptProcessorNode is deprecated but functional, and the
  // only tap that works from the single bundled gui-experimental.cjs: AudioWorklet
  // needs a separate loadable module file, which this plugin does not ship. It only
  // fires once it reaches the destination, so it goes through a zero-gain node and
  // stays inaudible. The callback must stay cheap: it just copies samples out.
  const tap = meter.createScriptProcessor(4096, 1, 1);
  const mute = meter.createGain();
  mute.gain.value = 0;
  source.connect(tap);
  tap.connect(mute);
  mute.connect(meter.destination);
  // Captured blocks, kept as a list instead of one growing array so the tap
  // callback stays cheap. The event buffer is reused by the browser, so copy it.
  const blocks: Float32Array[] = [];
  let sampleCount = 0;
  tap.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    blocks.push(new Float32Array(input));
    sampleCount += input.length;
  };
  const hopSamples = Math.round((meter.sampleRate * HOP_MS) / 1000);
  const windowSamples = Math.round((meter.sampleRate * WINDOW_MS) / 1000);
  // Samples already covered by earlier chunk() hops.
  let cursor = 0;
  let finished = false;
  const sliceSamples = (start: number, length: number) => {
    const out = new Float32Array(length);
    let written = 0;
    let position = 0;
    for (const block of blocks) {
      if (position + block.length <= start) {
        position += block.length;
        continue;
      }
      const from = Math.max(0, start - position);
      const to = Math.min(block.length, start + length - position);
      if (to > from) out.set(block.subarray(from, to), written);
      written += to - from;
      position += block.length;
      if (written === length) break;
    }
    return out;
  };
  const release = () => {
    finished = true;
    stream.getTracks().forEach((track) => track.stop());
    void meter.close();
  };

  return {
    level: () => {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    },
    chunk: () => {
      if (finished || sampleCount - cursor < hopSamples) return undefined;
      const hopStart = cursor;
      cursor += hopSamples;
      // The window is wider than the hop so consecutive chunks overlap; clamp the
      // hop region into it when a call arrives very late.
      const windowStart = Math.max(0, sampleCount - windowSamples);
      const window = sliceSamples(windowStart, sampleCount - windowStart);
      const hopFrom = Math.max(0, hopStart - windowStart);
      const hopTo = Math.min(cursor, sampleCount) - windowStart;
      const hop = window.subarray(hopFrom, hopTo);
      // Empty only if a call arrives later than a whole window after the hop.
      if (hop.length === 0) return undefined;
      const rms = Math.sqrt(hop.reduce((sum, sample) => sum + sample * sample, 0) / hop.length);
      // Silent hops emit no chunk: silence carries no words to transcribe.
      if (rms < SOUND_LEVEL) return undefined;
      return { wav: encodeWav(resample(window, meter.sampleRate, SAMPLE_RATE)), hasSpeech: true };
    },
    stop: async () => {
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.stop();
      await stopped;
      release();
      const encoded = await new Blob(chunks).arrayBuffer();
      // A mic that delivered nothing (device glitch, exclusive-mode hold) leaves
      // no decodable bytes, and decodeAudioData rejects on an empty buffer, which
      // would kill the whole dictation with a cryptic error. Return silence
      // instead: the final pass hears nothing and the user gets a clear message.
      if (encoded.byteLength === 0) return encodeWav(new Float32Array(0));
      const context = new AudioContext({ sampleRate: SAMPLE_RATE });
      try {
        const audio = await context.decodeAudioData(encoded);
        return encodeWav(audio.getChannelData(0));
      } catch {
        return encodeWav(new Float32Array(0));
      } finally {
        await context.close();
      }
    },
    cancel: () => {
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}
