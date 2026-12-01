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
import { ApiRequestError } from "../src/api/client";
import type { CallSession as CallSessionType } from "../src/livekit/session";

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
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    room: {
      id: "room-1",
      name: "Ride",
      kind: "event",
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

interface AttributeWrite {
  readonly value: string | undefined;
  resolve(): void;
  reject(error: unknown): void;
}

interface Harness {
  readonly session: Session;
  readonly writes: AttributeWrite[];
}

const WARN_MESSAGE = "could not publish the mic intent";

function createHarness(): Harness {
  const session = new CallSession("room-1", ME, {
    joinRoom: async () => joinResponse(),
    leaveRoom: async () => undefined,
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

function warnCount(): number {
  return warnSpy.mock.calls.filter(
    ([message]) => message === WARN_MESSAGE,
  ).length;
}

function settled(ms = 20): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
}

function useRetryClock(): void {
  jest.useFakeTimers();
}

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

async function joined(): Promise<Harness> {
  const harness = createHarness();
  await harness.session.join();
  await settled();
  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);
  harness.writes[0]?.resolve();
  await settled();
  return harness;
}

test("a rejected write is retried after 1 s with one log for the intent", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "muted"]);

  harness.writes[1]?.reject(new Error("signalling down"));
  await flush();
  expect(warnCount()).toBe(1);

  await advance(999);
  expect(harness.writes).toHaveLength(2);

  await advance(1);
  expect(harness.writes.map((write) => write.value)).toEqual([
    "on",
    "muted",
    "muted",
  ]);
  expect(warnCount()).toBe(1);

  harness.writes[2]?.resolve();
  await flush();
  expect(harness.writes).toHaveLength(3);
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

  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);

  harness.session.controller.requestMute();
  await flush();
  harness.session.controller.requestUnmute();
  await flush();
  harness.session.controller.requestMute();
  await flush();

  expect(harness.writes.map((write) => write.value)).toEqual(["on"]);

  harness.writes[0]?.resolve();
  await flush();
  expect(harness.writes.map((write) => write.value)).toEqual(["on", "muted"]);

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

  await advance(600_000);
  expect(harness.writes).toHaveLength(5);
  expect(warnCount()).toBe(1);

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

test("leave() drops a scheduled retry so no write follows the rider out", async () => {
  const harness = await joined();
  useRetryClock();

  harness.session.controller.requestMute();
  await flush();
  harness.writes[1]?.reject(new Error("down"));
  await flush();
  expect(jest.getTimerCount()).toBe(1);

  await harness.session.leave();
  expect(harness.session.getSnapshot().phase).toBe("left");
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

  harness.session.room.emit(RoomEvent.Reconnecting);
  await flush();
  expect(harness.session.controller.getSnapshot().state).toBe("Suspended");
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);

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

  await advance(60_000);
  expect(harness.writes).toHaveLength(3);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

function rejectNextPublish(
  harness: Harness,
  error: unknown,
): () => number {
  const participant = harness.session.room.localParticipant as unknown as {
    publishTrack: () => Promise<unknown>;
  };
  let attempts = 0;
  participant.publishTrack = async () => {
    attempts += 1;
    throw error;
  };
  return () => attempts;
}

function pendingRetry(harness: Harness): Promise<void> {
  harness.session.controller.requestMute();
  return flush().then(() => {
    harness.writes[1]?.reject(new Error("signalling down"));
  });
}

test("an ApiRequestError from a failed republish clears the pending retry", async () => {
  const harness = await joined();
  useRetryClock();

  await pendingRetry(harness);
  await flush();
  expect(jest.getTimerCount()).toBe(1);
  expect(warnCount()).toBe(1);

  const attempts = rejectNextPublish(
    harness,
    new ApiRequestError("internal", 500, "INTERNAL"),
  );

  await harness.session.retry();

  expect(attempts()).toBe(1);
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("INTERNAL");
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("ROOM_FULL from a failed republish returns to prejoin with no retry", async () => {
  const harness = await joined();
  useRetryClock();

  await pendingRetry(harness);
  await flush();
  expect(jest.getTimerCount()).toBe(1);

  const attempts = rejectNextPublish(
    harness,
    new ApiRequestError("room full", 409, "ROOM_FULL"),
  );

  await harness.session.retry();

  expect(attempts()).toBe(1);
  expect(harness.session.getSnapshot().phase).toBe("prejoin");
  expect(harness.session.getSnapshot().errorCode).toBe("ROOM_FULL");
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a permission error from a failed republish clears the pending retry", async () => {
  const harness = await joined();
  useRetryClock();

  await pendingRetry(harness);
  await flush();
  expect(jest.getTimerCount()).toBe(1);

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async (): Promise<never> => {
        throw new DOMException(
          "microphone permission denied",
          "NotAllowedError",
        );
      },
    },
  });

  await harness.session.retry();

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Error",
    error: "permission",
  });
  expect(jest.getTimerCount()).toBe(0);

  await advance(60_000);
  expect(harness.writes).toHaveLength(2);
  expect(warnCount()).toBe(1);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});
