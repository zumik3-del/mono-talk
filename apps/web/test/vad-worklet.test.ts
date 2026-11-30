import { afterAll, describe, expect, test } from "bun:test";
import {
  VAD_CLOSE_THRESHOLD_DBFS,
  VAD_OPEN_THRESHOLD_DBFS,
} from "../src/transmit/constants";

interface ProbeMessage {
  readonly type: string;
  readonly rmsDb: number;
  readonly at: number;
  readonly speech: boolean;
  readonly silence: boolean;
}

class MockPort {
  readonly messages: ProbeMessage[] = [];

  postMessage(message: ProbeMessage): void {
    this.messages.push(message);
  }
}

class MockProcessor {
  readonly port = new MockPort();

  process(): boolean {
    return true;
  }
}

const globals = globalThis as unknown as Record<string, unknown>;
const saved = {
  sampleRate: globals.sampleRate,
  currentFrame: globals.currentFrame,
  AudioWorkletProcessor: globals.AudioWorkletProcessor,
  registerProcessor: globals.registerProcessor,
};

let registeredName: string | null = null;
globals.sampleRate = 48_000;
globals.currentFrame = 0;
globals.AudioWorkletProcessor = MockProcessor;
globals.registerProcessor = (name: string) => {
  registeredName = name;
};

const modulePromise = import("../src/transmit/vad-worklet");

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete globals[key];
    } else {
      globals[key] = value;
    }
  }
});

function sineBlock(amplitude: number, phase: number): Float32Array {
  const block = new Float32Array(128);
  for (let index = 0; index < block.length; index += 1) {
    block[index] =
      amplitude * Math.sin(phase + (2 * Math.PI * 1_000 * index) / 48_000);
  }
  return block;
}

describe("VAD worklet wrapper", () => {
  test("registers the processor and emits per-window RMS", async () => {
    await modulePromise;
    expect(registeredName).toBe("mono-talk-vad");
  });

  test("opens on a tone and closes on silence", async () => {
    const { VadProcessor } = await modulePromise;
    const processor = new VadProcessor() as unknown as {
      process: (
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>,
      ) => boolean;
      port: MockPort;
    };

    let frame = 0;
    const feed = (amplitude: number): void => {
      globals.currentFrame = frame;
      frame += 128;
      processor.process(
        [[sineBlock(amplitude, frame / 10)]],
        [[new Float32Array(128)]],
        {},
      );
    };

    // ~80 ms of a 1 kHz tone: three analysis windows, enough for the 40 ms
    // open confirmation.
    for (let block = 0; block < 24; block += 1) {
      feed(0.5);
    }
    const messages = processor.port.messages;
    expect(messages.length).toBeGreaterThanOrEqual(3);
    const first = messages[0] as ProbeMessage;
    expect(first.type).toBe("vad");
    expect(first.rmsDb).toBeGreaterThan(-15);
    expect(messages.some((message) => message.speech)).toBe(true);

    // Silence for well over the 250 ms close confirmation.
    const before = messages.length;
    for (let block = 0; block < 120; block += 1) {
      feed(0);
    }
    const silent = processor.port.messages.slice(before);
    expect(silent.some((message) => message.silence)).toBe(true);
    expect(silent[0]?.rmsDb).toBe(Number.NEGATIVE_INFINITY);
  });
});

/**
 * Sensitivity threading from #2830: the worklet reads the configured
 * thresholds from `processorOptions`, and the bare construction keeps the
 * fixed production thresholds. A ~-43 dBFS tone sits between the least
 * sensitive step (-30) and the most sensitive one (-46).
 */
describe("VAD worklet sensitivity thresholds", () => {
  interface TestProcessor {
    process: (
      inputs: Float32Array[][],
      outputs: Float32Array[][],
      parameters: Record<string, Float32Array>,
    ) => boolean;
    port: MockPort;
  }

  /** Feeds `blocks` 128-sample blocks of a 1 kHz tone. */
  function feedTone(
    processor: TestProcessor,
    amplitude: number,
    blocks: number,
  ): ProbeMessage[] {
    let frame = 0;
    for (let block = 0; block < blocks; block += 1) {
      globals.currentFrame = frame;
      frame += 128;
      processor.process(
        [[sineBlock(amplitude, frame / 10)]],
        [[new Float32Array(128)]],
        {},
      );
    }
    return processor.port.messages;
  }

  async function createProcessor(options?: unknown): Promise<TestProcessor> {
    const { VadProcessor } = await modulePromise;
    return new VadProcessor(options) as unknown as TestProcessor;
  }

  test("a ~-43 dBFS tone opens at the most sensitive step", async () => {
    const processor = await createProcessor({
      processorOptions: { openThresholdDbfs: -46, closeThresholdDbfs: -53 },
    });

    const messages = feedTone(processor, 0.01, 24);

    expect(messages.length).toBeGreaterThanOrEqual(3);
    const first = messages[0] as ProbeMessage;
    expect(first.rmsDb).toBeGreaterThan(-44);
    expect(first.rmsDb).toBeLessThan(-42);
    expect(messages.some((message) => message.speech)).toBe(true);
  });

  test("the same quiet tone stays closed at the least sensitive step", async () => {
    const processor = await createProcessor({
      processorOptions: { openThresholdDbfs: -30, closeThresholdDbfs: -37 },
    });

    const messages = feedTone(processor, 0.01, 48);

    expect(messages.length).toBeGreaterThanOrEqual(6);
    expect(messages.some((message) => message.speech)).toBe(false);
    expect(messages.every((message) => !message.silence)).toBe(true);
  });

  test("the default construction keeps the fixed production thresholds", async () => {
    expect(VAD_OPEN_THRESHOLD_DBFS).toBe(-38);
    expect(VAD_CLOSE_THRESHOLD_DBFS).toBe(-45);

    // ~-39.5 dBFS is below the open threshold: no speech on the default gate.
    const quiet = await createProcessor();
    const quietMessages = feedTone(quiet, 0.015, 48);
    expect(quietMessages.some((message) => message.speech)).toBe(false);

    // ~-33.5 dBFS clears it.
    const loud = await createProcessor();
    const loudMessages = feedTone(loud, 0.03, 24);
    expect(loudMessages.some((message) => message.speech)).toBe(true);
  });

  test("a missing close threshold falls back to the fixed one", async () => {
    const processor = await createProcessor({
      processorOptions: { openThresholdDbfs: -46 },
    });

    // Opens on the configured -46 with the ~-43 dBFS tone.
    const openMessages = feedTone(processor, 0.01, 24);
    expect(openMessages.some((message) => message.speech)).toBe(true);

    // ~-48 dBFS is below the fallback close threshold (-45) but above a
    // hypothetical configured -53, so closing here proves the fallback.
    const belowClose = feedTone(processor, 0.0056, 120);
    expect(belowClose.some((message) => message.silence)).toBe(true);
  });
});
