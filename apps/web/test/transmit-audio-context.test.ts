import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/**
 * Shared AudioContext after #2825 (design §8.5).
 *
 * Chrome only honours `AudioContext.resume()` inside a user gesture, so the
 * room-card tap creates and unlocks the analysis context and the transmit
 * controller takes it over. A direct load or reload has no gesture: the fresh
 * context stays suspended and must resume on the first pointerdown/keydown.
 */

/**
 * The controller imports the AudioWorklet with Vite's `?worker&url` suffix,
 * which Bun cannot resolve. Shim only that specifier, as the session tests do.
 */
Bun.plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onResolve({ filter: /\?worker&url$/ }, (args) => ({
      path: args.path,
      namespace: "vite-worker-url",
    }));
    build.onLoad({ filter: /.*/, namespace: "vite-worker-url" }, () => ({
      contents: 'export default "/fake-vad-worklet.js";',
      loader: "js",
    }));
  },
});

interface FakeAudioContext {
  state: "suspended" | "running" | "closed";
  readonly resumeCalls: number;
  /** Stands in for Chrome's autoplay policy: a resume outside a gesture fails. */
  autoplayBlocked: boolean;
  resume(): Promise<void>;
}

let contexts: FakeAudioContext[] = [];
/** What a freshly constructed context does: Chrome refuses a gesture-less resume. */
let autoplayBlocked = false;

class CountingAudioContext {
  state: "suspended" | "running" | "closed" = "suspended";
  resumeCalls = 0;
  autoplayBlocked = autoplayBlocked;

  constructor() {
    contexts.push(this as unknown as FakeAudioContext);
  }

  resume = async (): Promise<void> => {
    this.resumeCalls += 1;
    if (this.autoplayBlocked) {
      throw new Error("NotAllowedError: resume requires a user gesture");
    }
    if (this.state !== "closed") {
      this.state = "running";
    }
  };
}

const globals = globalThis as unknown as Record<string, unknown>;
const savedAudioContext = globals.AudioContext;

const { TransmitController } = await import("../src/transmit/controller");
const { unlockAudio, takeAudioContext } = await import(
  "../src/transmit/audioUnlock"
);

interface ControllerInternals {
  audioContext: FakeAudioContext | null;
  armGestureResume(context: FakeAudioContext): void;
  disarmGestureResume(): void;
}

function internals(
  controller: InstanceType<typeof TransmitController>,
): ControllerInternals {
  return controller as unknown as ControllerInternals;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function gesture(type: "pointerdown" | "keydown"): void {
  document.dispatchEvent(new globalThis.window.Event(type, { bubbles: true }));
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/rooms" });
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  contexts = [];
  autoplayBlocked = false;
  globals.AudioContext = CountingAudioContext;
  // The shared slot is module state: never let one test hand its context over.
  takeAudioContext();
});

afterEach(() => {
  takeAudioContext();
  globals.AudioContext = savedAudioContext;
});

describe("shared AudioContext", () => {
  test("prepare() reuses the context the room-card tap unlocked", async () => {
    const shared = unlockAudio() as unknown as FakeAudioContext;
    expect(shared).not.toBeNull();
    expect(contexts).toHaveLength(1);
    expect(shared.state).toBe("running");

    const controller = new TransmitController();
    controller.prepare();

    // No second context: the tap's graph is what the worklet runs on.
    expect(contexts).toHaveLength(1);
    expect(internals(controller).audioContext).toBe(shared);
    expect(shared.resumeCalls).toBe(1);
  });

  test("a running context arms no gesture listener", async () => {
    const shared = unlockAudio() as unknown as FakeAudioContext;
    const controller = new TransmitController();
    controller.prepare();

    gesture("pointerdown");
    await flush();

    expect(shared.resumeCalls).toBe(1);
  });

  test("without a tap the context stays suspended and resumes on pointerdown", async () => {
    // Direct load or reload: `prepare()` runs outside a gesture.
    autoplayBlocked = true;
    const controller = new TransmitController();
    controller.prepare();

    const context = internals(controller).audioContext;
    expect(context).not.toBeNull();
    expect(contexts).toHaveLength(1);
    // `prepare()` still asks once; autoplay policy refuses it.
    expect(context?.resumeCalls).toBe(1);
    expect(context?.state).toBe("suspended");

    // The first tap is a gesture now: the listener resumes and disarms.
    if (context === null) {
      throw new Error("prepare() must create a context");
    }
    context.autoplayBlocked = false;
    gesture("pointerdown");
    await flush();

    expect(context.resumeCalls).toBe(2);
    expect(context.state).toBe("running");
  });

  test("keydown also resumes, and the listener disarms after the success", async () => {
    autoplayBlocked = true;
    const controller = new TransmitController();
    controller.prepare();
    const context = internals(controller).audioContext;
    if (context === null) {
      throw new Error("prepare() must create a context");
    }
    expect(context.state).toBe("suspended");

    context.autoplayBlocked = false;
    gesture("keydown");
    await flush();
    expect(context.resumeCalls).toBe(2);
    expect(context.state).toBe("running");

    // Both listeners are gone: a later tap must not resume again.
    gesture("pointerdown");
    gesture("keydown");
    await flush();
    expect(context.resumeCalls).toBe(2);
  });

  test("prepare() with an unsupported environment reports the error", () => {
    delete globals.AudioContext;
    const controller = new TransmitController();
    controller.prepare();

    expect(internals(controller).audioContext).toBeNull();
    expect(controller.getSnapshot().error).toBe("unsupported");
  });
});
