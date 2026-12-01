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

/**
 * Regression for client review #2805: `teardownMic()` must unpublish the mic
 * track it stops.
 *
 * livekit-client 2.25 only mutes an ended user-provided track, so the
 * publication survives a device error. Without an explicit unpublish the
 * in-call Retry publishes a second `source=microphone` publication that lives
 * until leave (design §9.1 requires exactly one audio track).
 *
 * The wire is stubbed (no LiveKit server in a unit test), but the publication
 * registry asserted on is the session's real `LocalParticipant`: the fakes
 * mutate `trackPublications` exactly like the SDK does — add on publish, delete
 * by `trackSid` on unpublish.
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
  disconnectCount = 0;

  connect<T>(next: T): T {
    return next;
  }

  disconnect(): void {
    this.disconnectCount += 1;
  }
}

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "suspended";
  readonly destination = {};
  readonly audioWorklet = { addModule: async (): Promise<void> => undefined };
  closeCount = 0;

  resume = async (): Promise<void> => {
    if (this.state !== "closed") {
      this.state = "running";
    }
  };

  close = async (): Promise<void> => {
    this.closeCount += 1;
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
let getUserMediaError: Error | null = null;
let micStreams: FakeMediaStream[] = [];

function createAudioContext(): FakeAudioContext {
  const context = new FakeAudioContext();
  audioContexts.push(context);
  return context;
}

class CountingAudioWorkletNode extends FakeAudioWorkletNode {
  constructor() {
    super();
    workletNodes.push(this);
  }
}

function installGlobals(): void {
  installGlobal("MediaStreamTrack", FakeMediaStreamTrack);
  installGlobal("MediaStream", FakeMediaStream);
  installGlobal("AudioContext", createAudioContext);
  installGlobal("AudioWorkletNode", CountingAudioWorkletNode);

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
  readonly unpublishCalls: LocalAudioTrack[];
  readonly microphonePublications: () => LocalTrackPublication[];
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
    microphonePublications: () => microphonePublications(session),
  };
}

function microphonePublications(session: Session): LocalTrackPublication[] {
  return [...session.room.localParticipant.trackPublications.values()].filter(
    (publication) => publication.source === Track.Source.Microphone,
  );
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
  getUserMediaError = null;
  micStreams = [];
  rejections.length = 0;
  installGlobals();
});

function settled(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
}

test("device error then retry leaves exactly one microphone publication", async () => {
  const harness = createHarness();
  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.publishCalls).toHaveLength(1);
  const first = harness.publishCalls[0];
  expect(first).toBeDefined();
  expect(harness.microphonePublications()).toHaveLength(1);

  // Headset unplugged: the next capture attempt fails, so the in-call Retry
  // lands in the Error phase and the old publication must be released.
  getUserMediaError = new Error("device lost");
  await harness.session.retry();
  expect(harness.session.getSnapshot().phase).toBe("error");
  expect(harness.microphonePublications()).toHaveLength(0);
  expect(first?.isStopped).toBe(true);
  expect(harness.unpublishCalls).toContain(first as LocalAudioTrack);

  // Retry from Error must not add a second source=microphone publication.
  getUserMediaError = null;
  await harness.session.retry();

  const publications = harness.microphonePublications();
  expect(publications).toHaveLength(1);
  expect(publications[0]?.track).toBe(harness.publishCalls[1] as LocalAudioTrack);
  expect(harness.publishCalls).toHaveLength(2);
  expect(
    harness.session.room.localParticipant.getTrackPublication(
      Track.Source.Microphone,
    ),
  ).toBe(publications[0] as LocalTrackPublication);
  expect(harness.session.getSnapshot().phase).toBe("connected");

  await harness.session.leave();
  await settled();
  expect(harness.microphonePublications()).toHaveLength(0);
  expect(rejections).toHaveLength(0);
});

test("teardown twice and teardown with nothing published are safe", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.microphonePublications()).toHaveLength(1);

  await harness.session.dispose();
  expect(harness.microphonePublications()).toHaveLength(0);

  // Second dispose: nothing is published, nothing is left to unpublish.
  await harness.session.dispose();
  expect(harness.microphonePublications()).toHaveLength(0);
  expect(harness.unpublishCalls).toHaveLength(1);

  // A session that never joined has no track; dispose must still be safe.
  const idle = createHarness();
  await idle.session.dispose();
  expect(idle.unpublishCalls).toHaveLength(0);
  expect(idle.microphonePublications()).toHaveLength(0);

  await settled();
  expect(rejections).toHaveLength(0);
});

test("leave releases the published track, the worklet and the AudioContext", async () => {
  const harness = createHarness();
  await harness.session.join();

  const published = harness.publishCalls[0];
  const rawTracks = micStreams.flatMap((stream) => stream.tracks);
  expect(rawTracks.length).toBeGreaterThan(0);
  expect(workletNodes).toHaveLength(1);
  expect(audioContexts).toHaveLength(1);

  await harness.session.leave();
  await settled();

  expect(harness.microphonePublications()).toHaveLength(0);
  expect(published?.isStopped).toBe(true);
  for (const track of rawTracks) {
    expect(track.stopCount).toBeGreaterThan(0);
  }
  expect(workletNodes[0]?.disconnectCount).toBeGreaterThan(0);
  expect(workletNodes[0]?.port.onmessage).toBeNull();
  expect(audioContexts[0]?.closeCount).toBe(1);
  expect(audioContexts[0]?.state).toBe("closed");
  expect(harness.session.getSnapshot().phase).toBe("left");
  expect(rejections).toHaveLength(0);
});

test("the snapshot carries the room name from the join response", async () => {
  const harness = createHarness();
  // No prejoin fetch any more: the name is only known once join returns.
  expect(harness.session.getSnapshot().roomName).toBeNull();

  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.session.getSnapshot().roomName).toBe("Ride");

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});
