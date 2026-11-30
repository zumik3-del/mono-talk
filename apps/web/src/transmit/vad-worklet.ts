import { VAD_WINDOW_MS } from "./constants";
import { EnergyGate, rmsToDbfs } from "./gate";

/**
 * AudioWorklet energy probe (design §8.4).
 *
 * Runs on the audio thread for as long as capture is live, which is what makes
 * the gate survive a hidden tab: `requestAnimationFrame` stops and timers are
 * throttled there, worklet frames are not. The analysis window is one Opus
 * frame (20 ms). The worklet is a thin wrapper over {@link EnergyGate}; all
 * threshold logic is unit-tested in `gate.ts`.
 */

// AudioWorkletGlobalScope globals, absent from the DOM typings.
declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}
declare function registerProcessor(
  name: string,
  processorCtor: new (options?: unknown) => AudioWorkletProcessor,
): void;

/** Message posted to the main thread once per analysis window. */
export interface VadProbeMessage {
  readonly type: "vad";
  readonly rmsDb: number;
  /** Audio-clock timestamp in milliseconds. */
  readonly at: number;
  /** The open confirmation completed on this window. */
  readonly speech: boolean;
  /** The close confirmation completed on this window. */
  readonly silence: boolean;
}

const WINDOW_SAMPLES = Math.max(
  1,
  Math.round((sampleRate * VAD_WINDOW_MS) / 1_000),
);

export class VadProcessor extends AudioWorkletProcessor {
  private readonly gate = new EnergyGate();
  private sumSquares = 0;
  private sampleCount = 0;

  override process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel === undefined) {
      return true;
    }

    for (let index = 0; index < channel.length; index += 1) {
      const sample = channel[index] ?? 0;
      this.sumSquares += sample * sample;
    }
    this.sampleCount += channel.length;

    if (this.sampleCount < WINDOW_SAMPLES) {
      return true;
    }

    const rms = Math.sqrt(this.sumSquares / this.sampleCount);
    this.sumSquares = 0;
    this.sampleCount = 0;

    const at = Math.round((currentFrame / sampleRate) * 1_000);
    const rmsDb = rmsToDbfs(rms);
    const result = this.gate.push(rmsDb, at);
    const message: VadProbeMessage = {
      type: "vad",
      rmsDb,
      at,
      speech: result.speech,
      silence: result.silence,
    };
    this.port.postMessage(message);
    return true;
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor("mono-talk-vad", VadProcessor);
}
