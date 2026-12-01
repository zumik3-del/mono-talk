import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  test,
  type Mock,
} from "bun:test";
import type { JoinResponse, MeResponse } from "@mono-talk/shared";
import {
  ConnectionState,
  RoomEvent,
  Track,
  type LocalAudioTrack,
  type LocalTrackPublication,
  type TrackPublishOptions,
} from "livekit-client";
import type { CallSession as CallSessionType } from "../src/livekit/session";

/**
 * The mic-intent publish state machine after #2874: one writer at a time,
 * latest intent wins, a rejected write backs off 1 s / 2 s / 4 s and then gives
 * up until the next latch change, and no retry survives leaving, disposing or
 * a dropped link.
 *
 * Each test opens a write and settles it itself, so "in flight" and "rejected"
 * are choices of the test and never a matter of timing. The retry ladder runs on
 * a real 1 s / 2 s / 4 s schedule, so the tests that need it install fake timers
 * (and only after `join()` has finished on the real clock) and restore them in
 * `afterEach`.
 *
 * The wire is stubbed (no LiveKit server in a unit test), but the session's own
 * `LocalAudioTrack`, the transmit controller and its state machine are real.
 */

// Vite turns this import into a URL; Bun cannot resolve the `?worker&url`
// query, so shim it before the session module is loaded.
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

const { CallSession } = await import("../src/livekit/session");

type Session = CallSessionType;

const globals = globalThis as unknown as Record<string, unknown>;
const savedGlobals = new Map<string, unknown>();

function installGlobal(name: string, value: unknown): void {
  if (!savedGlobals.has(name)) {
    savedGlobals.set(name, globals[name]);
  }
  globals[name] = value;
}

class FakeMediaStreamTrack {
  private static nextId = 0;

  readonly kind = "audio";
  readonly id = `media-track-${(FakeMediaStreamTrack.nextId += 1)}`;
  enabled = true;
  stopCount = 0;

  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  stop(): void {
    this.stopCount += 1;
  }

  getConstraints(): MediaTrackConstraints {
    return {};
  }
}

class FakeMediaStream {
  constructor(readonly tracks: FakeMediaStreamTrack[]) {}

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }
}

class FakeAudioWorkletNode {
  readonly port: { onmessage: ((event: MessageEvent) => void) | null } = {
    onmessage: null,
  };

  connect<T>(next: T): T {
    return next;
  }

  disconnect(): void {}
}

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "suspended";
  readonly destination = {};
  readonly audioWorklet = { addModule: async (): Promise<void> => undefined };

  resume = async (): Promise<void> => {
    if (this.state !== "closed") {
      this.state = "running";
    }
  };

  close = async (): Promise<void> => {
    this.state = "closed";
  };

  createMediaStreamSource(): {
    connect: <T>(next: T) => T;
    disconnect: () => void;
  } {
    return { connect: <T>(next: T) => next, disconnect: () => undefined };
  }

  createGain(): {
    gain: { value: number };
    connect: <T>(next: T) => T;
    disconnect: () => void;
  } {
    return {
      gain: { value: 0 },
      connect: <T>(next: T) => next,
      disconnect: () => undefined,
    };
  }

  createMediaStreamDestination(): {
    stream: FakeMediaStream;
    disconnect: () => void;
  } {
    return {
      stream: new FakeMediaStream([new FakeMediaStreamTrack()]),
      disconnect: () => undefined,
    };
  }
}

/** `new AudioContext(...)` must construct, so install a factory function. */
function createAudioContext(): FakeAudioContext {
  return new FakeAudioContext();
}

function installGlobals(): void {
  installGlobal("MediaStreamTrack", FakeMediaStreamTrack);
  installGlobal("MediaStream", FakeMediaStream);
  installGlobal("AudioContext", createAudioContext);
  installGlobal("AudioWorkletNode", FakeAudioWorkletNode);

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async (): Promise<FakeMediaStream> =>
        new FakeMediaStream([new FakeMediaStreamTrack()]),
    },
  });
}

const ME: MeResponse = {
  user: {
    id: "user-1",
    email: "rider@example.com",
    name: "Rider",
    pictureUrl: null,
    isAdmin: false,
  },
  session: {
    expiresAt: "2027-01-01T00:00:00.000Z",
    absoluteExpiresAt: "2027-01-02T00:00:00.000Z",
  },
};

function joinResponse(): JoinResponse {
  return {
    token: "token",
    url: "wss://livekit.invalid",
    // Far enough out that the proactive refresh timer does not fire mid-test.
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    room: {
      id: "room-1",
      name: "Ride",
      ownerUserId: "user-1",
      memberCount: 1,
      activeCount: 1,
      isMember: true,
      closedAt: null,
    },
    participants: [],
  };
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** One `setAttributes` the session sent, pending until the test settles it. */
interface AttributeWrite {
  readonly value: string | undefined;
  resolve(): void;
  reject(error: unknown): void;
}

interface Harness {
  readonly session: Session;
  /** Every attribute write, in call order; each stays open until settled. */
  readonly writes: AttributeWrite[];
}

const WARN_MESSAGE = "could not publish the mic intent";

function createHarness(): Harness {
  const session = new CallSession("room-1", ME, {
    joinRoom: async () => joinResponse(),
    leaveRoom: async () => undefined,
    // A deterministic backoff keeps the reconnect paths fast.
    random: () => 0,
  });

  const room = session.room as unknown as {
    startAudio: () => Promise<boolean>;
    connect: (...args: unknown[]) => Promise<void>;
    disconnect: () => Promise<void>;
    dispose: () => Promise<void>;
  };
  room.startAudio = async () => true;
  room.connect = async () => undefined;
  room.disconnect = async () => undefined;
  room.dispose = async () => undefined;
  Object.defineProperty(session.room, "state", {
    configurable: true,
    get: () => ConnectionState.Connected,
  });

  const publications = session.room.localParticipant.trackPublications;
  const participant = session.room.localParticipant as unknown as {
    publishTrack: (
      track: LocalAudioTrack,
      options?: TrackPublishOptions,
    ) => Promise<unknown>;
    unpublishTrack: (track: LocalAudioTrack) => Promise<unknown>;
    setAttributes: (attributes: Record<string, string>) => Promise<void>;
  };
  let publicationSeq = 0;

  participant.publishTrack = async (track, options) => {
    publicationSeq += 1;
    const publication = {
      trackSid: `PA_${publicationSeq}`,
      kind: track.kind,
      source: options?.source ?? Track.Source.Unknown,
      track,
    };
    publications.set(
      publication.trackSid,
      publication as unknown as LocalTrackPublication,
    );
    return publication;
  };
  participant.unpublishTrack = async (track) => {
    for (const [trackSid, publication] of publications) {
      if (publication.track === track) {
        publications.delete(trackSid);
        (publication as { track?: unknown }).track = undefined;
        return publication;
      }
    }
    return undefined;
  };

  // Every write stays open until the test decides how the wire answers, which
  // is what makes "in flight" and "rejected" deterministic instead of a race.
  const writes: AttributeWrite[] = [];
  participant.setAttributes = (attributes) => {
    const gate = deferred();
    writes.push({
      value: attributes.mic,
      resolve: gate.resolve,
      reject: gate.reject,
    });
    return gate.promise;
  };

  return { session, writes };
}

/** `could not publish the mic intent` logs, one per intent by design. */
function warnCount(): number {
  return warnSpy.mock.calls.filter(
    ([message]) => message === WARN_MESSAGE,
  ).length;
}

/** Real-clock wait, used by the join path before the fake clock is installed. */
function settled(ms = 20): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Drains the promise continuations the session has pending. Under fake timers
 * no clock tick advances them, so the chain is stepped by yielding the
 * microtask queue a few times (the publish machine is only a handful of hops
 * deep); a single `await` is not enough for a rejection handler that schedules
 * a retry.
 */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
}

/**
 * Installs fake timers for the retry ladder. Installed only after `join()`, so
 * the connect path (and the token refresh it schedules) stays on the real
 * clock and its timer is not part of the fake registry.
 */
function useRetryClock(): void {
  jest.useFakeTimers();
}

/** Advances the retry ladder and lets the writes it triggers settle. */
async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await flush();
}

let warnSpy: Mock<(...args: unknown[]) => void>;

beforeEach(() => {
  rejections.length = 0;
  installGlobals();
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  warnSpy.mockRestore();
  if (jest.isFakeTimers()) {
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};
process.on("unhandledRejection", onRejection);

afterAll(() => {
  process.off("unhandledRejection", onRejection);
  for (const [name, value] of savedGlobals) {
    if (value === undefined) {
      delete globals[name];
    } else {
      globals[name] = value;
    }
  }
  delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
});

/** Joins and settles the join-time forced write, leaving `publishedMicIntent` "on". */
async function joined(): Promise<Harness> {
  const harness = createHarness();
  await harness.session.join();
  await settled();
  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);
  harness.writes[0]?.resolve();
  await settled();
  return harness;
}

// ------------------------------------------------- retry after a rejection

test("a rejected write is retried after 1 s with one log for the intent", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "muted"]);

  // The wire refuses the write: the intent stays wanted and is owed again.
  harness.writes[1]?.reject(new Error("signalling down"));
  await flush();
  expect(warnCount()).toBe(1);

  // Nothing fires before the first rung of the ladder.
  await advance(999);
  expect(harness.writes).toHaveLength(2);

  await advance(1);
  expect(harness.writes.map((write) => write.value)).toEqual([
    "on",
    "muted",
    "muted",
  ]);
  // One log per intent, not per attempt.
  expect(warnCount()).toBe(1);

  harness.writes[2]?.resolve();
  await flush();
  expect(harness.writes).toHaveLength(3);
  // The intent is on the wire, so the ladder stops instead of ticking on.
  await advance(60_000);
  expect(harness.writes).toHaveLength(3);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a burst during an in-flight write collapses to the last intent", async () => {
  const harness = createHarness();
  await harness.session.join();
  await settled();

  // The join-time forced publish is still in flight: the rider taps during it.
  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);

  harness.session.controller.requestMute();
  await flush();
  harness.session.controller.requestUnmute();
  await flush();
  harness.session.controller.requestMute();
  await flush();

  // Single writer: the burst queues behind the write in flight instead of
  // starting writes of its own.
  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);

  // The slow write lands ("on"), and exactly one write follows with the intent
  // the burst ended on.
  harness.writes[0]?.resolve();
  await flush();
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "muted"]);

  // Once that write settles, no superseded value is written afterwards.
  harness.writes[1]?.resolve();
  await flush();
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "muted"]);
  expect(warnCount()).toBe(0);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a rejected forced republish retries the same value after a reconnect", async () => {
  const harness = await joined();
  useRetryClock();

  // A media drop and its restore: the SDK may have lost the attribute, so the
  // unchanged intent is sent again.
  harness.session.room.emit(RoomEvent.Reconnecting);
  await flush();
  expect(harness.session.controller.getSnapshot().state).toBe("Suspended");
  harness.session.room.emit(RoomEvent.Reconnected);
  await flush();
  expect(harness.session.controller.getSnapshot().state).toBe("Armed");
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "on"]);

  harness.writes[1]?.reject(new Error("socket gone"));
  await flush();
  expect(warnCount()).toBe(1);

  await advance(1_000);
  // The retry re-sends a value that already equals the cached published intent.
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "on", "on"]);
  harness.writes[2]?.resolve();
  await flush();
  await advance(60_000);
  expect(harness.writes).toHaveLength(3);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a still-rejecting write stops after 1 s / 2 s / 4 s", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();

  // The initial write plus the three rungs of the ladder, all rejected.
  harness.writes[1]?.reject(new Error("down 1"));
  await flush();
  await advance(1_000);
  expect(harness.writes).toHaveLength(3);
  harness.writes[2]?.reject(new Error("down 2"));
  await flush();

  await advance(1_999);
  expect(harness.writes).toHaveLength(3);
  await advance(1);
  expect(harness.writes).toHaveLength(4);
  harness.writes[3]?.reject(new Error("down 3"));
  await flush();

  await advance(3_999);
  expect(harness.writes).toHaveLength(4);
  await advance(1);
  expect(harness.writes).toHaveLength(5);
  harness.writes[4]?.reject(new Error("down 4"));
  await flush();

  // Bounded: the ladder is spent and stays spent however long the call runs.
  await advance(600_000);
  expect(harness.writes).toHaveLength(5);
  expect(warnCount()).toBe(1);

  // The wire still says "on", so unmuting owes nothing; muting again publishes
  // at once and starts the ladder over.
  harness.session.controller.requestUnmute();
  await flush();
  expect(harness.writes).toHaveLength(5);
  harness.session.controller.requestMute();
  await flush();
  expect(harness.writes).toHaveLength(6);
  expect(harness.writes[5]?.value).toBe("muted");
  harness.writes[5]?.reject(new Error("down again"));
  await flush();
  await advance(1_000);
  expect(harness.writes).toHaveLength(7);
  expect(warnCount()).toBe(2);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

// ------------------------------------------ cancelling a pending retry

test("leave() drops a scheduled retry so no write follows the rider out", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  harness.writes[1]?.reject(new Error("down"));
  await flush();
  // One pending retry on the fake clock (the token refresh is a real timer made
  // before the fake clock was installed, so it is not counted here).
  expect(jest.getTimerCount()).toBe(1);

  await harness.session.leave();
  expect(harness.session.getSnapshot().phase).toBe("left");
  // The timer is cleared, not merely ignored by a generation check.
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("dispose() drops a scheduled retry so no write follows the unmount", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  harness.writes[1]?.reject(new Error("down"));
  await flush();
  expect(jest.getTimerCount()).toBe(1);

  await harness.session.dispose();
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);

  expect(rejections).toHaveLength(0);
});

test("a pending retry waits out the outage and the reconnect republishes the latch", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  harness.writes[1]?.reject(new Error("down"));
  await flush();
  expect(jest.getTimerCount()).toBe(1);

  // The link drops with a retry pending; the outage clears it instead of
  // racing the reconnect with a stale write.
  harness.session.room.emit(RoomEvent.Reconnecting);
  await flush();
  expect(harness.session.controller.getSnapshot().state).toBe("Suspended");
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);

  // The reconnect restores the latch ("muted") and force-publishes it.
  harness.session.room.emit(RoomEvent.Reconnected);
  await flush();
  expect(harness.session.controller.getSnapshot().state).toBe("ManualMuted");
  expect(harness.writes.map((write) => write.value)).toEqual([
    "on",
    "muted",
    "muted",
  ]);
  harness.writes[2]?.resolve();
  await flush();

  // No stale retry is left behind the force publish.
  await advance(60_000);
  expect(harness.writes).toHaveLength(3);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});
