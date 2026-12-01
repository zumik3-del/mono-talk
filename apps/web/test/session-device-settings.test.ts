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
 * Join-muted and threshold threading after #2830.
 *
 * `CallSession` reads the device settings once per call: the join-muted flag
 * sets the manual latch right after the mic is published muted, and the
 * sensitivity thresholds ride into the worklet node's `processorOptions`. The
 * wire is stubbed (no LiveKit server in a unit test) but the session's own
 * `LocalAudioTrack`, the transmit controller and the machine are real.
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
const { JOIN_MUTED_STORAGE_KEY, MIC_SENSITIVITY_STORAGE_KEY } = await import(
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

interface WorkletOptions {
  readonly processorOptions?: {
    readonly openThresholdDbfs?: unknown;
    readonly closeThresholdDbfs?: unknown;
  };
}

class FakeAudioWorkletNode {
  private static nextId = 0;

  readonly id = (FakeAudioWorkletNode.nextId += 1);
  readonly port: { onmessage: ((event: MessageEvent) => void) | null } = {
    onmessage: null,
  };
  readonly options: WorkletOptions | undefined;

  constructor(_context?: unknown, _name?: unknown, options?: unknown) {
    // AudioWorkletNode(context, name, options): only the third argument is the
    // node options the controller passes the gate thresholds through.
    this.options = options as WorkletOptions | undefined;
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

  return {
    session,
    publishCalls,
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
    throw new Error("the mic must be published on join");
  }
  return track;
}

function workletNode(): FakeAudioWorkletNode {
  const node = workletNodes[0];
  if (node === undefined) {
    throw new Error("the VAD worklet node must be created on join");
  }
  return node;
}

test("join with the setting on lands in ManualMuted with a muted publication", async () => {
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  const harness = createHarness();

  await harness.session.join();

  expect(harness.session.getSnapshot().phase).toBe("connected");
  expect(harness.microphonePublications()).toHaveLength(1);
  const published = publishedTrack(harness);
  // Published before the latch, but muted: no audio leaves before Unmute.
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

test("Unmute returns to armed and the next speech opens the gate", async () => {
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  const harness = createHarness();
  await harness.session.join();
  const published = publishedTrack(harness);
  const node = workletNode();

  harness.session.controller.requestUnmute();
  expect(harness.session.controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isMuted: false,
    isTransmitting: false,
  });
  // Armed, not yet transmitting: the track stays muted until the VAD speaks.
  expect(published.isMuted).toBe(true);

  await probe(node, {
    rmsDb: -20,
    at: 1_020,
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

test("a mid-call setting change does not touch the current call", async () => {
  // Joined unmuted; turning the setting on mid-call must not latch the gate.
  const unmuted = createHarness();
  await unmuted.session.join();
  expect(unmuted.session.controller.getSnapshot().state).toBe("Armed");

  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  await probe(workletNode(), {
    rmsDb: -20,
    at: 1_000,
    speech: true,
    silence: false,
  });
  expect(unmuted.session.controller.getSnapshot().state).toBe("Open");
  expect(unmuted.session.controller.getSnapshot().isTransmitting).toBe(true);
  expect(publishedTrack(unmuted).isMuted).toBe(false);
  await unmuted.session.dispose();
  await settled();

  // Joined muted; clearing the setting mid-call must not unmute the gate.
  storage.values.clear();
  storage.values.set(JOIN_MUTED_STORAGE_KEY, "true");
  const muted = createHarness();
  await muted.session.join();
  expect(muted.session.controller.getSnapshot().state).toBe("ManualMuted");

  storage.values.set(JOIN_MUTED_STORAGE_KEY, "false");
  const mutedNode = workletNodes[workletNodes.length - 1];
  if (mutedNode === undefined) {
    throw new Error("the muted session must create a worklet node");
  }
  await probe(mutedNode, {
    rmsDb: -20,
    at: 2_000,
    speech: true,
    silence: false,
  });
  expect(muted.session.controller.getSnapshot().state).toBe("ManualMuted");
  expect(muted.session.controller.getSnapshot().isMuted).toBe(true);
  expect(publishedTrack(muted).isMuted).toBe(true);

  await muted.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});

test("the stored sensitivity reaches the worklet processorOptions", async () => {
  storage.values.set(MIC_SENSITIVITY_STORAGE_KEY, "4");
  const harness = createHarness();
  await harness.session.join();

  expect(workletNodes).toHaveLength(1);
  expect(workletNode().options?.processorOptions).toEqual({
    openThresholdDbfs: -46,
    closeThresholdDbfs: -53,
  });

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});

test("without a stored sensitivity the worklet gets the fixed thresholds", async () => {
  const harness = createHarness();
  await harness.session.join();

  expect(workletNode().options?.processorOptions).toEqual({
    openThresholdDbfs: -38,
    closeThresholdDbfs: -45,
  });

  await harness.session.dispose();
  await settled();
  expect(rejections).toHaveLength(0);
});
