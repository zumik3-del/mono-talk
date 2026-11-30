import { afterAll, describe, expect, test } from "bun:test";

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
