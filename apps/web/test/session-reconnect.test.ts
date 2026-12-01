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
import type { CallSession as CallSessionType } from "../src/livekit/session";
import type { TransmitMachine } from "../src/transmit/machine";

/**
 * Regression for the cloud-proxy signalling flap: the reverse proxy drops the
 * signalling WebSocket every 60-90 s while the media peer connection keeps
 * flowing. `RoomEvent.SignalReconnecting` must therefore be invisible — the
 * phase stays connected and the transmit gate is neither suspended nor muted.
 * Only a media-level `RoomEvent.Reconnecting` suspends the gate (design §8.7).
 *
 * The wire is stubbed (no LiveKit server in a unit test); events are injected
 * through the session's real `Room` emitter, so the session's own handlers run
 * exactly as they do against the SDK.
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

interface Harness {
  readonly session: Session;
  readonly publishCalls: LocalAudioTrack[];
}

function createHarness(): Harness {
  const session = new CallSession("room-1", ME, {
    joinRoom: async () => joinResponse(),
    leaveRoom: async () => undefined,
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
  };
  const publishCalls: LocalAudioTrack[] = [];
  let publicationSeq = 0;

  participant.publishTrack = async (track, options) => {
    publishCalls.push(track);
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

  return { session, publishCalls };
}

function settled(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
}

interface ControllerInternals {
  machine: TransmitMachine;
}

function machineOf(session: Session): TransmitMachine {
  return (session.controller as unknown as ControllerInternals).machine;
}

/** Drives the real machine into `Open`, as a VAD speech frame would. */
async function openGate(session: Session): Promise<void> {
  machineOf(session).dispatch({ type: "vad:speech", at: 0 });
  await settled();
}

/** Counts `notifyDisconnected()` calls while still running the real one. */
function countDisconnects(session: Session): () => number {
  const controller = session.controller;
  let calls = 0;
  const real = controller.notifyDisconnected.bind(controller);
  controller.notifyDisconnected = () => {
    calls += 1;
    real();
  };
  return () => calls;
}

/** Counts mute round trips on the published track. */
function countMutes(track: LocalAudioTrack): () => number {
  let calls = 0;
  const real = track.mute.bind(track);
  (track as unknown as { mute: () => Promise<LocalAudioTrack> }).mute = async () => {
    calls += 1;
    return real();
  };
  return () => calls;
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
  rejections.length = 0;
  installGlobals();
});

test("a signal-only drop keeps the phase connected and does not mute", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("connected");

  const disconnects = countDisconnects(harness.session);

  harness.session.room.emit(RoomEvent.SignalReconnecting);
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(disconnects()).toBe(0);
  // The gate is still armed and the latch untouched: nothing suspended it.
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
  });

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("an Open gate stays open across a signal-only drop and its resume", async () => {
  const harness = createHarness();
  await harness.session.join();
  const track = harness.publishCalls[0] as LocalAudioTrack;

  await openGate(harness.session);
  expect(machineOf(harness.session).state).toBe("Open");
  expect(track.isMuted).toBe(false);

  harness.session.room.emit(RoomEvent.SignalReconnecting);
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(machineOf(harness.session).state).toBe("Open");
  expect(track.isMuted).toBe(false);

  // Signal-only resumption: the speech-opening latch is not restored to Armed.
  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(machineOf(harness.session).state).toBe("Open");
  expect(track.isMuted).toBe(false);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a media Reconnecting still mutes and sets the phase to reconnecting", async () => {
  const harness = createHarness();
  await harness.session.join();
  const track = harness.publishCalls[0] as LocalAudioTrack;

  await openGate(harness.session);
  expect(track.isMuted).toBe(false);
  const mutes = countMutes(track);

  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();

  expect(mutes()).toBe(1);
  expect(track.isMuted).toBe(true);
  expect(machineOf(harness.session).state).toBe("Suspended");
  expect(harness.session.getSnapshot().phase).toBe("reconnecting");

  // Resumption restores the pre-reconnect latch (Armed here) and connected.
  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(machineOf(harness.session).state).toBe("Armed");

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a signal drop followed by a media Reconnecting mutes exactly once", async () => {
  const harness = createHarness();
  await harness.session.join();
  const track = harness.publishCalls[0] as LocalAudioTrack;

  await openGate(harness.session);
  const mutes = countMutes(track);

  harness.session.room.emit(RoomEvent.SignalReconnecting);
  await settled();
  expect(mutes()).toBe(0);
  expect(track.isMuted).toBe(false);
  expect(machineOf(harness.session).state).toBe("Open");

  // The SDK escalates to a media reconnect when the peer connection fails too.
  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();

  expect(mutes()).toBe(1);
  expect(track.isMuted).toBe(true);
  expect(harness.session.getSnapshot().phase).toBe("reconnecting");

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});
