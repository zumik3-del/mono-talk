import { afterAll, beforeEach, expect, test } from "bun:test";
import type { JoinResponse, MeResponse } from "@mono-talk/shared";
import {
  ConnectionState,
  RoomEvent,
  Track,
  TrackEvent,
  type LocalAudioTrack,
  type LocalTrackPublication,
  type RemoteParticipant,
  type TrackPublishOptions,
} from "livekit-client";
import type {
  CallSession as CallSessionType,
  ParticipantView,
} from "../src/livekit/session";
import type { TransmitMachine } from "../src/transmit/machine";

/**
 * The per-rider microphone state after #2869: `ParticipantView.isMutedByUser`
 * carries the rider's manual-mute decision, for the local rider from the
 * transmit latch and for a remote rider from the `mic` participant attribute.
 * The published track is muted by the hands-free gate after every pause, so it
 * is never read for this.
 *
 * The wire is stubbed (no LiveKit server in a unit test), but two things are
 * real: the session's own `LocalAudioTrack`, and the `Room` event emitter. The
 * fake `publishTrack` keeps the SDK wiring the session depends on - a track
 * mute/unmute is re-emitted as `RoomEvent.TrackMuted`/`TrackUnmuted`
 * (`Participant.addTrackPublication` + `Room.onLocalTrackMuted`), which is what
 * makes the roster rebuild after a gate move.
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

/** A remote rider as the session sees it: identity, name, metadata, attributes. */
class FakeRemoteParticipant {
  isSpeaking = false;
  readonly metadata: string | undefined = undefined;

  constructor(
    readonly identity: string,
    readonly name: string,
    /** Participant attributes; `{ mic: "muted" }` means "pressed Mute". */
    public attributes: Record<string, string> = {},
  ) {}
}

interface Harness {
  readonly session: Session;
  readonly publishCalls: LocalAudioTrack[];
  /** Every `setAttributes` the session sent, in order (a copy per call). */
  readonly attributeCalls: Record<string, string>[];
}

interface HarnessOptions {
  readonly random?: () => number;
}

function emitRoomEvent(
  session: Session,
  event: RoomEvent,
  ...args: unknown[]
): void {
  (
    session.room as unknown as {
      emit: (event: RoomEvent, ...args: unknown[]) => void;
    }
  ).emit(event, ...args);
}

function createHarness(options: HarnessOptions = {}): Harness {
  const session = new CallSession("room-1", ME, {
    joinRoom: async () => joinResponse(),
    leaveRoom: async () => undefined,
    // A deterministic backoff keeps the reconnect test fast.
    random: options.random ?? (() => 0),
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
    // The SDK forwards publication events to the participant and the room
    // (livekit-client 2.25: `Participant.addTrackPublication`,
    // `Room.onLocalTrackMuted`/`onLocalTrackUnmuted`).
    track.on(TrackEvent.Muted, () => {
      emitRoomEvent(
        session,
        RoomEvent.TrackMuted,
        publication,
        session.room.localParticipant,
      );
    });
    track.on(TrackEvent.Unmuted, () => {
      emitRoomEvent(
        session,
        RoomEvent.TrackUnmuted,
        publication,
        session.room.localParticipant,
      );
    });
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
  // The mute intent is a signal-layer update and there is no server here.
  // Record what the session sends, copying each patch so later mutations of
  // the argument object cannot rewrite history.
  const attributeCalls: Record<string, string>[] = [];
  participant.setAttributes = async (attributes) => {
    attributeCalls.push({ ...attributes });
  };

  return { session, publishCalls, attributeCalls };
}

function settled(ms = 20): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Polls `predicate` until it holds or the deadline passes. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await settled(10);
  }
  throw new Error("condition did not become true before the deadline");
}

interface ControllerInternals {
  machine: TransmitMachine;
  handleProbe(data: unknown): void;
}

function machineOf(session: Session): TransmitMachine {
  return (session.controller as unknown as ControllerInternals).machine;
}

interface VadFrame {
  readonly at: number;
  readonly rmsDb?: number;
  readonly speech?: boolean;
  readonly silence?: boolean;
}

/**
 * Feeds one worklet frame exactly like `AudioWorkletNode.port.onmessage` does:
 * speech/silence, then the tick carrying the audio-clock timestamp.
 */
function probe(session: Session, frame: VadFrame): void {
  const controller = session.controller as unknown as ControllerInternals;
  controller.handleProbe({
    type: "vad",
    speech: frame.speech ?? false,
    silence: frame.silence ?? false,
    rmsDb: frame.rmsDb ?? -20,
    at: frame.at,
  });
}

function localView(session: Session): ParticipantView {
  const view = session.getSnapshot().participants.find(
    (participant) => participant.isLocal,
  );
  if (view === undefined) {
    throw new Error("the local rider must be in the roster");
  }
  return view;
}

function participantView(
  session: Session,
  identity: string,
): ParticipantView | undefined {
  return session.getSnapshot().participants.find(
    (participant) => participant.identity === identity,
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
  rejections.length = 0;
  installGlobals();
});

test("the local rider's mic intent follows the mute latch, not the gate", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.session.getSnapshot().phase).toBe("connected");

  const track = harness.publishCalls[0] as LocalAudioTrack;
  const controller = harness.session.controller;

  // Joined muted: the gate is armed and nothing is transmitted.
  expect(controller.getSnapshot()).toMatchObject({
    state: "Armed",
    isTransmitting: false,
  });
  expect(localView(harness.session).isMutedByUser).toBe(false);

  // Speech opens the gate: the published track goes live, but a closed-then-open
  // hands-free gate is never a manual mute.
  probe(harness.session, { at: 0, rmsDb: -20, speech: true });
  await settled();
  expect(controller.getSnapshot().state).toBe("Open");
  expect(track.isMuted).toBe(false);
  expect(localView(harness.session).isMutedByUser).toBe(false);

  // Silence pauses transmission but the hangover tail is still sent.
  probe(harness.session, { at: 1_000, rmsDb: -120, silence: true });
  await settled();
  expect(machineOf(harness.session).state).toBe("Hangover");
  expect(localView(harness.session).isMutedByUser).toBe(false);

  // The hangover expires and the track is muted by the gate, not by the rider.
  probe(harness.session, { at: 1_400, rmsDb: -120 });
  await settled();
  expect(machineOf(harness.session).state).toBe("Armed");
  expect(track.isMuted).toBe(true);
  expect(localView(harness.session).isMutedByUser).toBe(false);

  // The gate reopens; the latch is still unset.
  probe(harness.session, { at: 2_000, rmsDb: -20, speech: true });
  await settled();
  expect(localView(harness.session).isMutedByUser).toBe(false);

  // Manual mute is the only thing that sets the intent.
  controller.requestMute();
  await settled();
  expect(controller.getSnapshot()).toMatchObject({
    state: "ManualMuted",
    isMuted: true,
    isTransmitting: false,
  });
  expect(track.isMuted).toBe(true);
  expect(localView(harness.session).isMutedByUser).toBe(true);

  // Unmuting re-arms the gate and clears the intent without transmitting.
  controller.requestUnmute();
  await settled();
  expect(machineOf(harness.session).state).toBe("Armed");
  expect(localView(harness.session).isMutedByUser).toBe(false);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a remote rider's mic intent follows the mic participant attribute", async () => {
  const harness = createHarness();
  await harness.session.join();

  const remote = new FakeRemoteParticipant("remote-1", "Mira");
  harness.session.room.remoteParticipants.set(
    remote.identity,
    remote as unknown as RemoteParticipant,
  );
  emitRoomEvent(harness.session, RoomEvent.ParticipantConnected, remote);
  await settled();

  const view = (): ParticipantView | undefined =>
    participantView(harness.session, "remote-1");

  expect(view()?.name).toBe("Mira");
  expect(view()?.isLocal).toBe(false);
  // No attribute means the rider never pressed Mute, whatever the track does.
  expect(view()?.isMutedByUser).toBe(false);

  // The local gate must not leak into a remote rider's row.
  probe(harness.session, { at: 0, rmsDb: -20, speech: true });
  await settled();
  expect(localView(harness.session).isMutedByUser).toBe(false);
  expect(view()?.isMutedByUser).toBe(false);

  // The intent arrives out of band, while the publication stays VAD-muted.
  remote.attributes = { mic: "muted" };
  emitRoomEvent(
    harness.session,
    RoomEvent.ParticipantAttributesChanged,
    { mic: "muted" },
    remote,
  );
  await settled();
  expect(view()?.isMutedByUser).toBe(true);

  // Clearing the latch flips the row back without a single track event.
  remote.attributes = { mic: "on" };
  emitRoomEvent(
    harness.session,
    RoomEvent.ParticipantAttributesChanged,
    { mic: "on" },
    remote,
  );
  await settled();
  expect(view()?.isMutedByUser).toBe(false);

  // The local rider's row still follows its own latch.
  expect(localView(harness.session).isMutedByUser).toBe(false);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

// ------------------------------------------ publishing the mic intent attribute

test("only the mute latch publishes the mic attribute, never a VAD gate move", async () => {
  const harness = createHarness();
  await harness.session.join();

  // A join publishes the current intent once, after connect.
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  // The whole gate cycle - speech, pause, hangover expiry, speech again - is
  // transport, not a decision by the rider.
  probe(harness.session, { at: 0, rmsDb: -20, speech: true });
  await settled();
  probe(harness.session, { at: 1_000, rmsDb: -120, silence: true });
  await settled();
  probe(harness.session, { at: 1_400, rmsDb: -120 });
  await settled();
  expect(machineOf(harness.session).state).toBe("Armed");
  probe(harness.session, { at: 2_000, rmsDb: -20, speech: true });
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "muted" }]);

  // The change detector must not echo an unchanged intent.
  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toHaveLength(2);

  harness.session.controller.requestUnmute();
  await settled();
  expect(harness.attributeCalls).toEqual([
    { mic: "on" },
    { mic: "muted" },
    { mic: "on" },
  ]);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a suspended link publishes nothing while the local row follows the live latch", async () => {
  const harness = createHarness();
  await harness.session.join();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();
  expect(machineOf(harness.session).state).toBe("Suspended");

  // A latch change during the outage is held back from the wire: `disconnected`
  // cleared the latch until the reconnect restores it, so any write here would
  // tell every other rider "on". Only the intent stays frozen - the rider's own
  // row shows the tap at once, because it reads the live latch (#2872).
  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);
  expect(localView(harness.session).isMutedByUser).toBe(true);

  // The reconnect restores the latch and publishes it.
  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();
  expect(machineOf(harness.session).state).toBe("ManualMuted");
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "muted" }]);
  expect(localView(harness.session).isMutedByUser).toBe(true);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a media reconnect republishes the unchanged mic intent", async () => {
  const harness = createHarness();
  await harness.session.join();

  // The rider mutes before the drop, so the intent is already on the wire and
  // the change detector would skip an unchanged value.
  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "muted" }]);

  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();
  expect(machineOf(harness.session).state).toBe("Suspended");
  expect(harness.attributeCalls).toHaveLength(2);

  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();
  expect(machineOf(harness.session).state).toBe("ManualMuted");
  // The SDK may have resumed the media or restarted it as a brand-new join
  // whose token carries no attributes, so the value is sent again even though
  // the intent did not change (#2872).
  expect(harness.attributeCalls).toEqual([
    { mic: "on" },
    { mic: "muted" },
    { mic: "muted" },
  ]);
  expect(localView(harness.session).isMutedByUser).toBe(true);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a reconnect that restores a cleared latch publishes it exactly once", async () => {
  const harness = createHarness({ random: () => 0 });
  await harness.session.join();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();
  expect(machineOf(harness.session).state).toBe("Suspended");
  // The drop cleared the latch; the tap is remembered for the restore.
  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  // A full media restart: the reconnect loop rejoins and restores the latch.
  harness.session.room.emit(RoomEvent.Disconnected);
  await waitFor(() => harness.session.getSnapshot().phase === "connected");
  expect(machineOf(harness.session).state).toBe("ManualMuted");
  // Exactly one write for the restore: restoring the latch notifies this class
  // too, and that notification must not spend a write of its own before the
  // forced publish sends the same value (#2872).
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "muted" }]);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("the local row follows a tap during a suspended link in both directions", async () => {
  const harness = createHarness();
  await harness.session.join();
  // The roster is rendered from the snapshot, so a subscriber must see the row
  // move during the outage - not only once the reconnect lands.
  const localRows: boolean[] = [];
  const unsubscribe = harness.session.subscribe(() => {
    localRows.push(localView(harness.session).isMutedByUser);
  });

  harness.session.room.emit(RoomEvent.Reconnecting);
  await settled();
  expect(harness.session.getSnapshot().phase).toBe("reconnecting");
  expect(localView(harness.session).isMutedByUser).toBe(false);

  harness.session.controller.requestMute();
  await settled();
  // The local row is live while the roster is suspended...
  expect(harness.session.getSnapshot().phase).toBe("reconnecting");
  expect(localView(harness.session).isMutedByUser).toBe(true);
  expect(localRows).toContain(true);
  // ...and the wire keeps the previous intent.
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  // The opposite tap behaves the same way: the row tracks the live latch, the
  // wire still writes nothing.
  harness.session.controller.requestUnmute();
  await settled();
  expect(localView(harness.session).isMutedByUser).toBe(false);
  expect(harness.attributeCalls).toEqual([{ mic: "on" }]);

  unsubscribe();

  // The reconnect republishes whatever latch survived the outage.
  harness.session.room.emit(RoomEvent.Reconnected);
  await settled();
  expect(machineOf(harness.session).state).toBe("Armed");
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "on" }]);
  expect(localView(harness.session).isMutedByUser).toBe(false);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});

test("a full reconnect republishes the unchanged latch after a fresh connect", async () => {
  const harness = createHarness({ random: () => 0 });
  await harness.session.join();
  harness.session.controller.requestMute();
  await settled();
  expect(harness.attributeCalls).toEqual([{ mic: "on" }, { mic: "muted" }]);

  // A fresh connection starts with an empty attribute map, so the intent is
  // sent again even though it did not change.
  harness.session.room.emit(RoomEvent.Disconnected);
  await waitFor(() => harness.session.getSnapshot().phase === "connected");

  expect(harness.attributeCalls).toEqual([
    { mic: "on" },
    { mic: "muted" },
    { mic: "muted" },
  ]);
  expect(localView(harness.session).isMutedByUser).toBe(true);

  await harness.session.dispose();
  expect(rejections).toHaveLength(0);
});
