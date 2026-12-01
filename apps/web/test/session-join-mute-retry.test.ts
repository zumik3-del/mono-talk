import { afterAll, beforeEach, expect, test } from "bun:test";
import type { JoinResponse, MeResponse } from "@mono-talk/shared";
import {
  ConnectionState,
  Track,
  type LocalAudioTrack,
  type LocalTrackPublication,
  type TrackPublishOptions,
} from "livekit-client";
import type { CallSession as CallSessionType } from "../src/livekit/session";
import type { VadProbeMessage } from "../src/transmit/vad-worklet";

/**
 * Regression for review #2836: an in-call Retry must honour the join-muted
 * preference when that retry performs the *first* successful publish.
 *
 * A permission error after `room.connect` resolved leaves the room connected
 * with no published track, so the gate sits in `Error`. The next Retry takes
 * `retry()`'s connected branch and publishes the mic for the first time; the
 * join preference has never been applied yet and must be applied there.
 *
 * The other half of the contract is the once-per-call flag: a retry that comes
 * after a successful join (the rider may have unmuted, or turned the preference
 * on mid-call) must resume the current latch instead of re-reading and
 * re-applying the setting.
 *
 * The wire is stubbed (no LiveKit server in a unit test) but the session's own
 * `LocalAudioTrack`, the transmit controller and the VAD machine are real.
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
const { JOIN_MUTED_STORAGE_KEY } = await import(
  "../src/settings/deviceSettings"
);

type Session = CallSessionType;

const globals = globalThis as unknown as Record<string, unknown>;
const savedGlobals = new Map<string, unknown>();

function installGlobal(name: string, value: unknown): void {
  if (!savedGlobals.has(name)) {
    savedGlobals.set(name, globals[name]);
  }
  globals[name] = value;
}

class FakeStorage {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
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

  constructor() {
    workletNodes.push(this);
  }

  connect<T>(next: T): T {
    return next;
  }

  disconnect(): void {
    // No graph in the fake.
  }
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

let audioContexts: FakeAudioContext[] = [];
let workletNodes: FakeAudioWorkletNode[] = [];
let micStreams: FakeMediaStream[] = [];
let storage: FakeStorage;
/** When set, the next `getUserMedia` rejects instead of capturing. */
let getUserMediaError: Error | null = null;

function createAudioContext(): FakeAudioContext {
  const context = new FakeAudioContext();
  audioContexts.push(context);
  return context;
}

function installGlobals(): void {
  installGlobal("MediaStreamTrack", FakeMediaStreamTrack);
  installGlobal("MediaStream", FakeMediaStream);
  installGlobal("AudioContext", createAudioContext);
  installGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  installGlobal("localStorage", storage);

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async (): Promise<FakeMediaStream> => {
        if (getUserMediaError !== null) {
          throw getUserMediaError;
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
  readonly microphonePublications: () => LocalTrackPublication[];
  /** Join requests; stays at 1 while `retry()` uses the connected branch. */
  readonly joinRoomCalls: () => number;
}

function createHarness(): Harness {
  let joinRoomCalls = 0;
  const session = new CallSession("room-1", ME, {
    joinRoom: async () => {
      joinRoomCalls += 1;
      return joinResponse();
    },
    leaveRoom: async () => undefined,
  });

  const room = session.room as unknown as {
    startAudio: () => Promise<boolean>;
    connect: (...args: unknown[]) => Promise<void>;
    disconnect: () => Promise<void>;
    dispose: () => Promise<void>;
  };
  room.startAudio = async () => true;
  // `connect` resolves, so a later capture failure leaves the room connected.
  room.connect = async () => undefined;
  room.disconnect = async () => undefined;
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

  return {
    session,
    publishCalls,
    joinRoomCalls: () => joinRoomCalls,
    microphonePublications: () => {
      return [
        ...session.room.localParticipant.trackPublications.values(),
      ].filter(
        (publication) => publication.source === Track.Source.Microphone,
      );
    },
  };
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
  audioContexts = [];
  workletNodes = [];
  micStreams = [];
  storage = new FakeStorage();
  getUserMediaError = null;
  rejections.length = 0;
  installGlobals();
});

function settled(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
}

/** Feeds one analysis window as the audio thread would. */
async function probe(
  node: FakeAudioWorkletNode,
  message: Omit<VadProbeMessage, "type">,
): Promise<void> {
  node.port.onmessage?.({
    data: { type: "vad", ...message },
  } as MessageEvent);
  await settled();
}

function publishedTrack(harness: Harness): LocalAudioTrack {
  const track = harness.publishCalls[0];
  if (track === undefined) {
    throw new Error("the mic must be published");
  }
  return track;
}

function workletNode(index = 0): FakeAudioWorkletNode {
  const node = workletNodes[index];
  if (node === undefined) {
    throw new Error(`the VAD worklet node #${index} must be created`);
  }
  return node;
}

test("a retry that is the first successful publish honours join-muted", async () => {
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  const harness = createHarness();

  // The room connects, then the capture gesture is denied: `join()` ends in
  // `error` with the room still connected and nothing published.
  getUserMediaError = new DOMException(
    "microphone permission denied",
    "NotAllowedError",
  );
  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Error",
    error: "permission",
  });
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.microphonePublications()).toHaveLength(0);
  expect(harness.joinRoomCalls()).toBe(1);

  // Retry takes the connected branch; this publish is the first success, so it
  // must still honour the join preference.
  getUserMediaError = null;
  await harness.session.retry();

  expect(harness.joinRoomCalls()).toBe(1);
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.publishCalls).toHaveLength(1);
  expect(harness.microphonePublications()).toHaveLength(1);
  const published = publishedTrack(harness);
  // Published muted before the latch: no audio leaves before Unmute.
  expect(published.isMuted).toBe(true);
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "ManualMuted",
    isMuted: true,
    isTransmitting: false,
    isAutoMuted: false,
    error: null,
  });

  // A speech window must not open a manually muted gate.
  await probe(workletNode(), {
    rmsDb: -20,
    at: 1_000,
    speech: true,
    silence: false,
  });
  expect(harness.session.controller.getSnapshot().state).toBe("ManualMuted");
  expect(harness.session.controller.getSnapshot().isTransmitting).toBe(false);
  expect(published.isMuted).toBe(true);

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});

test("with the preference off the same retry resumes and speech opens", async () => {
  const harness = createHarness();

  getUserMediaError = new DOMException(
    "microphone permission denied",
    "NotAllowedError",
  );
  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.publishCalls).toHaveLength(0);
  expect(harness.joinRoomCalls()).toBe(1);

  getUserMediaError = null;
  await harness.session.retry();

  expect(harness.joinRoomCalls()).toBe(1);
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.publishCalls).toHaveLength(1);
  const published = publishedTrack(harness);
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
    error: null,
  });
  // Armed, not transmitting: the track stays muted until the VAD speaks.
  expect(published.isMuted).toBe(true);

  await probe(workletNode(), {
    rmsDb: -20,
    at: 1_000,
    speech: true,
    silence: false,
  });
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Open",
    isMuted: false,
    isTransmitting: true,
  });
  expect(published.isMuted).toBe(false);

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});

test("a rider who unmuted before a retry stays unmuted across retries", async () => {
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  const harness = createHarness();
  await harness.session.join();
  expect(harness.session.controller.getSnapshot().state).toBe("ManualMuted");

  // Rider taps Unmute before the Retry: the gate is armed, the latch cleared.
  harness.session.controller.requestUnmute();
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
  });

  // Two successful republishes: neither may re-read the preference and latch.
  await harness.session.retry();
  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
  });

  await harness.session.retry();
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
  });
  expect(harness.microphonePublications()).toHaveLength(1);
  expect(harness.publishCalls).toHaveLength(3);

  // Not re-latched: speech still opens the gate.
  await probe(workletNode(workletNodes.length - 1), {
    rmsDb: -20,
    at: 1_000,
    speech: true,
    silence: false,
  });
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Open",
    isTransmitting: true,
  });

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});

test("enabling the preference mid-call does not mute on retry", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.session.controller.getSnapshot().state).toBe("Armed");

  // Turned on in the profile dialog after the call joined unmuted.
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  await harness.session.retry();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
  });

  await probe(workletNode(workletNodes.length - 1), {
    rmsDb: -20,
    at: 1_000,
    speech: true,
    silence: false,
  });
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Open",
    isTransmitting: true,
  });

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});
