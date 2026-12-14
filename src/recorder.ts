import { INPUT_GAIN, levelSpeech } from "./level.ts";
import { SAMPLE_RATE, encodeWav } from "./wav.ts";

// RMS above this counts as sound: the composer pill's heard indicator uses it
// (silence with noise suppression stays well below). The live-draft gate and
// the final-pass trim read the same threshold, so it lives here, next to the
// level it gates.
export const SOUND_LEVEL = 0.01;

export interface Recording {
  // Mic loudness, as RMS from 0 to 1.
  level(): number;
  stop(): Promise<Uint8Array>;
  cancel(): void;
}

// Records the microphone, then decodes and resamples to 16 kHz mono WAV for
// the final pass. The analyser meter stays: the composer pill shows sound
// from it. When `options.onSamples` is given, the same stream is also tapped
// for live dictation (see below); without it there is no tap and only the
// recording runs. The tap and the analyser read through a fixed
// INPUT_GAIN: their samples are floats, so loud speech exceeds 1.0 unclipped.
// The recording is taken from the raw mic and levelled in stop() instead,
// because the recorder and the 16-bit WAV would clip it (see level.ts).
//
// `options.deviceId` pins the recording to one microphone (exact match). When
// that device is gone or unavailable the call falls back to the system default
// mic and reports it through `options.onFallback`, so dictation keeps working
// instead of failing on a stale deviceId. With no deviceId the OS default mic
// is used, as before.
export async function record(options?: {
  deviceId?: string;
  onFallback?: (message: string) => void;
  // Live-dictation tap: every tap block, at the AudioContext rate. The caller
  // downsamples to 16 kHz on arrival (see live-session.ts). Providing this is
  // what creates the ScriptProcessor tap; omitting it leaves recording alone.
  onSamples?: (samples: Float32Array, sampleRate: number) => void;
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
  const meter = new AudioContext();
  const analyser = meter.createAnalyser();
  const source = meter.createMediaStreamSource(stream);
  const gain = meter.createGain();
  gain.gain.value = INPUT_GAIN;
  source.connect(gain);
  gain.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  recorder.start();
  // Live-dictation tap. ScriptProcessorNode is deprecated but functional, and
  // the only tap that works from the single bundled gui-experimental.cjs:
  // AudioWorklet needs a separate loadable module file, which this plugin does
  // not ship. It only fires once it reaches the destination, so it goes through
  // a zero-gain node and stays inaudible. The callback must stay cheap: it just
  // copies the event buffer out (the browser reuses it) and hands it over.
  let tap: ScriptProcessorNode | undefined;
  if (options?.onSamples) {
    const onSamples = options.onSamples;
    const micRate = meter.sampleRate;
    tap = meter.createScriptProcessor(4096, 1, 1);
    const mute = meter.createGain();
    mute.gain.value = 0;
    gain.connect(tap);
    tap.connect(mute);
    mute.connect(meter.destination);
    tap.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      onSamples(new Float32Array(input), micRate);
    };
  }
  const release = () => {
    tap?.disconnect();
    gain.disconnect();
    source.disconnect();
    stream.getTracks().forEach((track) => track.stop());
    void meter.close();
  };

  return {
    level: () => {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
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
        return encodeWav(levelSpeech(audio.getChannelData(0)));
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
