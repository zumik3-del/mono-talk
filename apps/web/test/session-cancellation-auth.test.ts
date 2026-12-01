import { afterAll, beforeEach, expect, test } from "bun:test";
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
import { TOKEN_REFRESH_LEAD_MS } from "../src/transmit/constants";
import type { CallSession as CallSessionType } from "../src/livekit/session";

/**
 * Regression for #2842: an in-flight `join()`/reconnect continuation must not
 * publish, resurrect the socket or flip the phase after leave/dispose, and a
 * 401/403 from the API must stop the reconnect loop instead of retrying the
 * revoked cookie.
 *
 * Every continuation captures the session generation before its first await;
 * these tests drive the races explicitly with deferred promises (join request,
 * permission prompt, `room.connect`, `publishTrack`) and then leave/dispose
 * while that promise is still pending.
 *
 * The wire is stubbed (no LiveKit server in a unit test), but the session's real
 * `Room`, `LocalAudioTrack`, transmit controller and VAD machine are used.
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

  createMediaStreamSource(): { connect: <T>(next: T) => T; disconnect: () => void } {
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
      getUserMedia: async (): Promise<FakeMediaStream> => {
        control.mediaStarted?.resolve();
        if (control.mediaGate !== null) {
          await control.mediaGate.promise;
        }
        const stream = new FakeMediaStream([new FakeMediaStreamTrack()]);
        micStreams.push(stream);
        return stream;
      },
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

function joinResponse(
  expiresAt = new Date(Date.now() + 60 * 60_000).toISOString(),
): JoinResponse {
  return {
    token: "token",
    url: "wss://livekit.invalid",
    // Far enough out that the proactive refresh timer does not fire mid-test
    // unless a test asks for a short-lived token explicitly.
    expiresAt,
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

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Race knobs: every await point a leave/dispose can win against. */
interface Control {
  connectGate: Deferred<void> | null;
  mediaGate: Deferred<void> | null;
  mediaStarted: Deferred<void> | null;
  publishGate: Deferred<void> | null;
  publishStarted: Deferred<void> | null;
}

let control: Control;
let micStreams: FakeMediaStream[] = [];

function freshControl(): Control {
  return {
    connectGate: null,
    mediaGate: null,
    mediaStarted: null,
    publishGate: null,
    publishStarted: null,
  };
}

interface HarnessOptions {
  readonly joinRoom?: (call: number) => Promise<JoinResponse>;
  readonly random?: () => number;
}

interface Harness {
  readonly session: Session;
  readonly publishCalls: LocalAudioTrack[];
  readonly unpublishCalls: LocalAudioTrack[];
  readonly joinRoomCalls: () => number;
  readonly connectCalls: () => number;
  readonly disconnectCalls: () => number;
  readonly publications: () => LocalTrackPublication[];
}

function createHarness(options: HarnessOptions = {}): Harness {
  let joinRoomCalls = 0;
  let connectCalls = 0;
  let disconnectCalls = 0;

  const session = new CallSession("room-1", ME, {
    joinRoom: async () => {
      joinRoomCalls += 1;
      if (options.joinRoom !== undefined) {
        return options.joinRoom(joinRoomCalls);
      }
      return joinResponse();
    },
    leaveRoom: async () => undefined,
    random: options.random ?? (() => 0.5),
  });

  const room = session.room as unknown as {
    startAudio: () => Promise<boolean>;
    connect: (...args: unknown[]) => Promise<void>;
    disconnect: () => Promise<void>;
    dispose: () => Promise<void>;
  };
  room.startAudio = async () => true;
  room.connect = async () => {
    connectCalls += 1;
    if (control.connectGate !== null) {
      await control.connectGate.promise;
    }
  };
  room.disconnect = async () => {
    disconnectCalls += 1;
  };
  room.dispose = async () => undefined;
  // `retry()` takes the in-call path only while the room reports connected.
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
  };
  const publishCalls: LocalAudioTrack[] = [];
  const unpublishCalls: LocalAudioTrack[] = [];
  let publicationSeq = 0;

  participant.publishTrack = async (track, publishOptions) => {
    publishCalls.push(track);
    control.publishStarted?.resolve();
    if (control.publishGate !== null) {
      await control.publishGate.promise;
    }
    publicationSeq += 1;
    const publication = {
      trackSid: `PA_${publicationSeq}`,
      kind: track.kind,
      source: publishOptions?.source ?? Track.Source.Unknown,
      track,
    };
    publications.set(
      publication.trackSid,
      publication as unknown as LocalTrackPublication,
    );
    return publication;
  };
  participant.unpublishTrack = async (track) => {
    unpublishCalls.push(track);
    for (const [trackSid, publication] of publications) {
      if (publication.track === track) {
        publications.delete(trackSid);
        (publication as { track?: unknown }).track = undefined;
        return publication;
      }
    }
    return undefined;
  };

  return {
    session,
    publishCalls,
    unpublishCalls,
    joinRoomCalls: () => joinRoomCalls,
    connectCalls: () => connectCalls,
    disconnectCalls: () => disconnectCalls,
    publications: () =>
      [...session.room.localParticipant.trackPublications.values()].filter(
        (publication) => publication.source === Track.Source.Microphone,
      ),
  };
}

/** True when the controller was stopped and never restarted after that. */
function controllerStopped(session: Session): boolean {
  return (session.controller as unknown as { stopped: boolean }).stopped;
}

function settled(ms = 20): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for the session state");
    }
    await settled(5);
  }
}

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

beforeEach(() => {
  control = freshControl();
  micStreams = [];
  rejections.length = 0;
  installGlobals();
});

// ---------------------------------------------------------------- join races

test("leave while the join request is pending stays left and never publishes", async () => {
  const joinGate = deferred<JoinResponse>();
  const harness = createHarness({ joinRoom: () => joinGate.promise });

  const joinPromise = harness.session.join();
  await waitFor(() => harness.joinRoomCalls() === 1);

  await harness.session.leave();
  expect(harness.session.getSnapshot().phase).toBe("left");

  joinGate.resolve(joinResponse());
  await joinPromise;
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.connectCalls()).toBe(0);
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.publications()).toHaveLength(0);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(harness.disconnectCalls()).toBeGreaterThanOrEqual(1);
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("leave while the permission prompt is pending stops the late capture", async () => {
  const harness = createHarness();
  control.mediaStarted = deferred<void>();
  control.mediaGate = deferred<void>();

  const joinPromise = harness.session.join();
  await control.mediaStarted.promise;

  await harness.session.leave();
  expect(harness.session.getSnapshot().phase).toBe("left");

  control.mediaGate.resolve();
  await joinPromise;
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.publications()).toHaveLength(0);
  expect(controllerStopped(harness.session)).toBe(true);
  const rawTracks = micStreams.flatMap((stream) => stream.tracks);
  expect(rawTracks.length).toBeGreaterThan(0);
  for (const track of rawTracks) {
    expect(track.stopCount).toBeGreaterThan(0);
  }
  expect(rejections).toHaveLength(0);
});

test("leave while room.connect is pending never publishes", async () => {
  const harness = createHarness();
  control.connectGate = deferred<void>();

  const joinPromise = harness.session.join();
  await waitFor(() => harness.connectCalls() === 1);

  await harness.session.leave();
  control.connectGate.resolve();
  await joinPromise;
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.publications()).toHaveLength(0);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(harness.disconnectCalls()).toBeGreaterThanOrEqual(1);
  expect(rejections).toHaveLength(0);
});

test("leave while the publish is in flight releases the orphaned track", async () => {
  const harness = createHarness();
  control.publishStarted = deferred<void>();
  control.publishGate = deferred<void>();

  const joinPromise = harness.session.join();
  await control.publishStarted.promise;

  await harness.session.leave();
  control.publishGate.resolve();
  await joinPromise;
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.publishCalls).toHaveLength(1);
  expect(harness.publications()).toHaveLength(0);
  const published = harness.publishCalls[0] as LocalAudioTrack;
  expect(published.isStopped).toBe(true);
  expect(harness.unpublishCalls).toContain(published);
  const rawTracks = micStreams.flatMap((stream) => stream.tracks);
  for (const track of rawTracks) {
    expect(track.stopCount).toBeGreaterThan(0);
  }
  expect(rejections).toHaveLength(0);
});

// ------------------------------------------------- reconnect / retry races

test("leave during a pending reconnect request never republishes or reconnects", async () => {
  let reconnectGate: Deferred<JoinResponse> | null = null;
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 1) {
        return Promise.resolve(joinResponse());
      }
      reconnectGate = deferred<JoinResponse>();
      return reconnectGate.promise;
    },
  });

  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.publications()).toHaveLength(1);

  harness.session.room.emit(RoomEvent.Disconnected);
  await waitFor(() => harness.joinRoomCalls() === 2);
  expect(harness.session.getSnapshot().phase).toBe("reconnecting");

  await harness.session.leave();
  reconnectGate!.resolve(joinResponse());
  await settled(60);

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.publishCalls).toHaveLength(1);
  expect(harness.publications()).toHaveLength(0);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(harness.disconnectCalls()).toBeGreaterThanOrEqual(1);
  expect(rejections).toHaveLength(0);
});

test("dispose during the reconnect publish releases the track and stays down", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.publications()).toHaveLength(1);

  control.publishStarted = deferred<void>();
  control.publishGate = deferred<void>();

  harness.session.room.emit(RoomEvent.Disconnected);
  await control.publishStarted.promise;

  await harness.session.dispose();
  control.publishGate.resolve();
  await settled(60);

  expect(harness.session.getSnapshot().phase).not.toBe("connected");
  expect(harness.publishCalls).toHaveLength(2);
  expect(harness.publications()).toHaveLength(0);
  const published = harness.publishCalls[1] as LocalAudioTrack;
  expect(published.isStopped).toBe(true);
  expect(harness.unpublishCalls).toContain(published);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(rejections).toHaveLength(0);
});

test("leave during the connected-retry publish never flips back to connected", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("connected");

  control.publishStarted = deferred<void>();
  control.publishGate = deferred<void>();

  // The room still reports connected, so Retry takes the in-call publish path.
  const retryPromise = harness.session.retry();
  await control.publishStarted.promise;

  await harness.session.leave();
  expect(harness.session.getSnapshot().phase).toBe("left");

  control.publishGate.resolve();
  await retryPromise;
  await settled(60);

  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(harness.publishCalls).toHaveLength(2);
  expect(harness.publications()).toHaveLength(0);
  const published = harness.publishCalls[1] as LocalAudioTrack;
  expect(published.isStopped).toBe(true);
  expect(rejections).toHaveLength(0);
});

// ------------------------------------------------------- auth-failure paths

test("a 401 from join lands in error with UNAUTHENTICATED and ignores socket events", async () => {
  const harness = createHarness({
    joinRoom: () =>
      Promise.reject(new ApiRequestError("unauthenticated", 401, null)),
  });

  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("UNAUTHENTICATED");
  expect(harness.connectCalls()).toBe(0);
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.publications()).toHaveLength(0);

  // A revoked session must not be resurrected by a socket event.
  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("a 403 from join maps to FORBIDDEN and keeps an envelope code", async () => {
  const forbidden = createHarness({
    joinRoom: () => Promise.reject(new ApiRequestError("forbidden", 403, null)),
  });
  await forbidden.session.join();
  expect(forbidden.session.getSnapshot().phase).toBe("error");
  expect(forbidden.session.getSnapshot().errorCode).toBe("FORBIDDEN");
  expect(forbidden.publishCalls).toHaveLength(0);

  const notAllowed = createHarness({
    joinRoom: () =>
      Promise.reject(new ApiRequestError("not allowed", 403, "NOT_ALLOWED")),
  });
  await notAllowed.session.join();
  expect(notAllowed.session.getSnapshot().phase).toBe("error");
  expect(notAllowed.session.getSnapshot().errorCode).toBe("NOT_ALLOWED");

  await forbidden.session.dispose();
  await notAllowed.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("an auth failure from the token refresh stops the call and releases the mic", async () => {
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 1) {
        return Promise.resolve(
          joinResponse(
            new Date(Date.now() + TOKEN_REFRESH_LEAD_MS + 20).toISOString(),
          ),
        );
      }
      return Promise.reject(new ApiRequestError("revoked", 401, null));
    },
  });

  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.publications()).toHaveLength(1);
  const published = harness.publishCalls[0] as LocalAudioTrack;

  // The short-lived token fires the proactive refresh, which now returns 401.
  await waitFor(() => harness.joinRoomCalls() === 2, 1_000);
  await settled(100);

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("UNAUTHENTICATED");
  expect(harness.publications()).toHaveLength(0);
  expect(published.isStopped).toBe(true);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(harness.disconnectCalls()).toBeGreaterThanOrEqual(1);
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("a 403 from the reconnect room lookup stops the loop at the first attempt", async () => {
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 1) {
        return Promise.resolve(joinResponse());
      }
      return Promise.reject(new ApiRequestError("revoked", 403, null));
    },
  });

  await harness.session.join();
  expect(harness.publications()).toHaveLength(1);
  const published = harness.publishCalls[0] as LocalAudioTrack;

  harness.session.room.emit(RoomEvent.Disconnected);
  await waitFor(() => harness.joinRoomCalls() === 2, 2_000);
  await settled(100);

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("FORBIDDEN");
  expect(harness.joinRoomCalls()).toBe(2);
  expect(harness.publications()).toHaveLength(0);
  expect(published.isStopped).toBe(true);
  expect(controllerStopped(harness.session)).toBe(true);
  expect(harness.disconnectCalls()).toBeGreaterThanOrEqual(1);

  // No second attempt: a revoked session is not a network blip.
  await settled(600);
  expect(harness.joinRoomCalls()).toBe(2);
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

// ------------------------------------------------------ regression guards

test("a network error during reconnect still reuses the cached token", async () => {
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 1) {
        return Promise.resolve(joinResponse());
      }
      if (call === 2) {
        return Promise.reject(new Error("network down"));
      }
      return Promise.resolve(joinResponse());
    },
  });

  await harness.session.join();
  harness.session.room.emit(RoomEvent.Disconnected);

  await waitFor(() => harness.publishCalls.length === 2, 2_000);
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.joinRoomCalls()).toBe(2);
  expect(harness.publications()).toHaveLength(1);
  expect(harness.session.getSnapshot().errorCode).toBeNull();
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("ROOM_FULL at join keeps the prejoin phase with its code", async () => {
  const harness = createHarness({
    joinRoom: () =>
      Promise.reject(new ApiRequestError("room full", 409, "ROOM_FULL")),
  });

  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("prejoin");
  expect(harness.session.getSnapshot().errorCode).toBe("ROOM_FULL");
  expect(harness.connectCalls()).toBe(0);
  expect(harness.publishCalls).toHaveLength(0);
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("ROOM_CLOSED at join lands in the error phase with its code", async () => {
  const harness = createHarness({
    joinRoom: () =>
      Promise.reject(new ApiRequestError("room closed", 409, "ROOM_CLOSED")),
  });

  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("ROOM_CLOSED");
  expect(harness.publishCalls).toHaveLength(0);
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("a ROOM_FULL reconnect keeps retrying and can reconnect", async () => {
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 2) {
        return Promise.reject(
          new ApiRequestError("retry", 409, "ROOM_FULL"),
        );
      }
      return Promise.resolve(joinResponse());
    },
  });

  await harness.session.join();
  harness.session.room.emit(RoomEvent.Disconnected);

  // Attempt 1 fails with ROOM_FULL, attempt 2 succeeds on the cached token; a
  // slot can free, so the loop must neither stop nor surface an error phase.
  await waitFor(() => harness.publishCalls.length === 2, 3_000);
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.joinRoomCalls()).toBe(3);
  expect(harness.publications()).toHaveLength(1);
  expect(harness.session.getSnapshot().errorCode).toBeNull();
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});

test("a ROOM_CLOSED reconnect is terminal: error phase, mic torn down, no second join", async () => {
  const harness = createHarness({
    joinRoom: (call) => {
      if (call === 2) {
        return Promise.reject(
          new ApiRequestError("closed", 409, "ROOM_CLOSED"),
        );
      }
      return Promise.resolve(joinResponse());
    },
  });

  await harness.session.join();
  expect(harness.publishCalls).toHaveLength(1);

  harness.session.room.emit(RoomEvent.Disconnected);
  await waitFor(
    () => harness.session.getSnapshot().phase === "error",
    3_000,
  );

  // A closed room never reopens, so the loop stops instead of retrying, the
  // microphone is released and the error card keeps the code for Back/Retry.
  expect(harness.session.getSnapshot().errorCode).toBe("ROOM_CLOSED");
  expect(harness.joinRoomCalls()).toBe(2);
  expect(harness.publishCalls).toHaveLength(1);
  expect(harness.publications()).toHaveLength(0);
  expect(harness.unpublishCalls).toHaveLength(1);
  expect(controllerStopped(harness.session)).toBe(true);
  const rawTracks = micStreams.flatMap((stream) => stream.tracks);
  expect(rawTracks.length).toBeGreaterThan(0);
  for (const track of rawTracks) {
    expect(track.stopCount).toBeGreaterThan(0);
  }

  await settled(600);
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.getSnapshot().errorCode).toBe("ROOM_CLOSED");
  expect(harness.joinRoomCalls()).toBe(2);
  expect(harness.publishCalls).toHaveLength(1);
  expect(rejections).toHaveLength(0);

  await harness.session.dispose();
});
