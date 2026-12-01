import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Room, RoomEvent, type RemoteParticipant } from "livekit-client";
import type { JoinResponse, MeResponse } from "@mono-talk/shared";
import type { CallSession } from "../src/livekit/session";

/**
 * The riders list after #2828/#2869: local and remote riders share one
 * three-state mic icon, driven from the transmit latch / the `mic` participant
 * attribute (never the published track, which the hands-free gate mutes), and
 * the "Nobody else is here yet." hint is gone from both locales.
 *
 * The wire is stubbed exactly like room-screen.test.tsx (no LiveKit server in a
 * unit test); the render path, the transmit controller and its state machine are
 * real. The three local states are driven through the controller, never by
 * handing a state prop to the icon.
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

let joinCalls = 0;

function joinResponse(): JoinResponse {
  return {
    token: "e2e-token",
    url: "wss://livekit.invalid",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    room: {
      id: "room-1",
      name: "Sunday ride",
      ownerUserId: "user-1",
      memberCount: 3,
      activeCount: 1,
      isMember: true,
      closedAt: null,
    },
    participants: [],
  };
}

mock.module("../src/api/rooms", () => ({
  fetchRooms: async () => [],
  createRoom: async () => {
    throw new Error("createRoom must not be called");
  },
  fetchRoom: async () => {
    throw new Error("fetchRoom must not be called");
  },
  joinRoom: async () => {
    joinCalls += 1;
    return joinResponse();
  },
  leaveRoom: async () => undefined,
}));

/** A remote rider as the session sees it: identity, name, metadata, attributes. */
class FakeRemoteParticipant {
  isSpeaking = false;
  /**
   * The published track's mute state. The hands-free gate mutes the publication
   * after every pause, so `false` here is silence, never a manual mute (#2870).
   */
  public isMicrophoneEnabled = true;
  readonly metadata: string | undefined = undefined;

  constructor(
    readonly identity: string,
    readonly name: string,
    /** Participant attributes; `{ mic: "muted" }` means "pressed Mute". */
    public attributes: Record<string, string> = {},
  ) {}
}

class FakeMediaStreamTrack {
  private static nextId = 0;

  readonly kind = "audio";
  readonly id = `media-track-${(FakeMediaStreamTrack.nextId += 1)}`;
  enabled = true;

  addEventListener(): void {}
  removeEventListener(): void {}
  stop(): void {}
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

/** Every worklet the controller instantiated, newest last. */
const workletNodes: FakeAudioWorkletNode[] = [];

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

  disconnect(): void {}
}

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "running";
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
    connect: (next: unknown) => unknown;
    disconnect: () => void;
  } {
    return {
      connect: (next: unknown): unknown => next,
      disconnect: () => undefined,
    };
  }

  createGain(): {
    gain: { value: number };
    connect: (next: unknown) => unknown;
    disconnect: () => void;
  } {
    return {
      gain: { value: 0 },
      connect: (next: unknown): unknown => next,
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

function installMediaGlobals(): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.AudioContext = function createAudioContext(): FakeAudioContext {
    return new FakeAudioContext();
  };
  globals.AudioWorkletNode = FakeAudioWorkletNode;
  globals.MediaStream = FakeMediaStream;
  globals.MediaStreamTrack = FakeMediaStreamTrack;
}

function restoreMediaGlobals(): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  delete globals.AudioContext;
  delete globals.AudioWorkletNode;
  delete globals.MediaStream;
  delete globals.MediaStreamTrack;
}

type RoomScreenModule = typeof import("../src/screens/RoomScreen");
type I18nModule = typeof import("../src/i18n");
type SessionModule = typeof import("../src/livekit/session");

let RoomScreen: RoomScreenModule["RoomScreen"];
let I18nProvider: I18nModule["I18nProvider"];
let CallSessionClass: SessionModule["CallSession"];

/** Every session the screen constructed, in `join()` order. */
const sessions: CallSession[] = [];

type Restore = () => void;
const restores: Restore[] = [];

function patchPrototype(
  ctor: { prototype: object },
  name: string,
  replacement: null | ((this: CallSession, ...args: never[]) => unknown),
): void {
  const record = ctor.prototype as unknown as Record<string, unknown>;
  const original = record[name];
  record[name] = replacement;
  restores.push(() => {
    record[name] = original;
  });
}

/** livekit-client's `Room` puts the wire on instance fields. */
function stubWire(room: Room): void {
  const record = room as unknown as Record<string, unknown>;
  record.connect = async () => undefined;
  record.disconnect = async () => undefined;
  record.startAudio = async () => true;
  record.dispose = async () => undefined;
  // The mute intent is a signal-layer update and there is no server here.
  (room.localParticipant as unknown as Record<string, unknown>).setAttributes =
    async () => undefined;
}

let registered = false;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/rooms/room-1" });
  registered = true;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  // The transmit controller runs for real, so its VAD nodes need stand-ins.
  installMediaGlobals();

  ({ RoomScreen } = await import("../src/screens/RoomScreen"));
  ({ I18nProvider } = await import("../src/i18n"));
  ({ CallSession: CallSessionClass } = await import("../src/livekit/session"));

  // Media capture is not under test here.
  patchPrototype(CallSessionClass, "publishMutedMic", async () => undefined);
  patchPrototype(CallSessionClass, "teardownMic", async () => undefined);

  const proto = CallSessionClass.prototype as unknown as Record<
    string,
    unknown
  >;
  const realJoin = proto.join as (this: CallSession) => Promise<void>;
  patchPrototype(
    CallSessionClass,
    "join",
    async function (this: CallSession): Promise<void> {
      sessions.push(this);
      stubWire(this.room);
      await realJoin.call(this);
    },
  );
});

afterAll(async () => {
  while (restores.length > 0) {
    restores.pop()?.();
  }
  if (registered) {
    registered = false;
    await GlobalRegistrator.unregister();
  }
  restoreMediaGlobals();
});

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

let container: HTMLElement;
let root: Root | null;

beforeEach(() => {
  sessions.length = 0;
  joinCalls = 0;
  workletNodes.length = 0;
  globalThis.localStorage.setItem("mono-talk.locale", "en");
  container = document.createElement("div");
  document.body.append(container);
  root = null;
});

afterEach(async () => {
  if (root !== null) {
    const mounted = root;
    root = null;
    await act(async () => {
      mounted.unmount();
    });
  }
  await new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
  container.remove();
});

function screen(roomId: string): ReactElement {
  return createElement(
    I18nProvider,
    null,
    createElement(RoomScreen, {
      roomId,
      me: ME,
      onLogout: () => undefined,
      onNavigate: () => undefined,
    }),
  );
}

async function render(roomId = "room-1"): Promise<void> {
  await act(async () => {
    root = createRoot(container);
    root.render(screen(roomId));
  });
}

/** Flushes the join promise chain and the deferred-dispose timer. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  });
}

function onlySession(): CallSession {
  const [only] = sessions;
  if (only === undefined) {
    throw new Error("RoomScreen did not create a CallSession");
  }
  return only;
}

/**
 * The local rider's mic intent as the session snapshot carries it. Reading it
 * (instead of the rendered icon) is how a test can tell a repainted roster row
 * from one that follows the live transmit latch.
 */
function localMicIntent(): boolean | undefined {
  return onlySession()
    .getSnapshot()
    .participants.find((participant) => participant.isLocal)?.isMutedByUser;
}

function participantRows(): HTMLLIElement[] {
  return Array.from(
    container.querySelectorAll<HTMLLIElement>(
      'ul[data-testid="participants"] li',
    ),
  );
}

/** The row of the rider whose rendered text contains `name`. */
function rowOf(name: string): HTMLLIElement {
  const row = participantRows().find((element) =>
    element.textContent?.includes(name),
  );
  if (row === undefined) {
    throw new Error(`no participants row for ${name}`);
  }
  return row;
}

interface Mic {
  readonly element: HTMLSpanElement;
  readonly label: string | null;
  readonly tone: string | null;
  /** The muted glyph draws the 2,2 -> 22,22 strike-through line. */
  readonly crossed: boolean;
  /** The plain glyph keeps the microphone body as a <rect>. */
  readonly plain: boolean;
}

/** Reads the rendered icon of one rider row. */
function micOf(row: HTMLLIElement): Mic {
  const element = row.querySelector<HTMLSpanElement>('span[role="img"]');
  if (element === null) {
    throw new Error("the riders row must render a mic icon");
  }
  const svg = element.querySelector("svg");
  return {
    element,
    label: element.getAttribute("aria-label"),
    tone:
      ["text-mic-muted", "text-mic-silent", "text-mic-speaking"].find((tone) =>
        element.classList.contains(tone),
      ) ?? null,
    crossed: svg?.querySelector('line[x1="2"][y1="2"]') !== null,
    plain: svg?.querySelector("rect") !== null,
  };
}

/** The avatar mark of one rider row and whether it draws the speaking ring. */
function avatarOf(row: HTMLLIElement): {
  readonly speakingRing: boolean;
  readonly speakingBorder: boolean;
} {
  const element = row.firstElementChild;
  if (
    !(element instanceof HTMLElement) ||
    !element.classList.contains("rounded-full")
  ) {
    throw new Error("the riders row must start with the avatar");
  }
  return {
    speakingRing: element.classList.contains("ring-2"),
    speakingBorder: element.classList.contains("border-mic-speaking"),
  };
}

async function emitRoomEvent(
  event: RoomEvent,
  ...args: unknown[]
): Promise<void> {
  const room = onlySession().room as unknown as {
    emit: (event: RoomEvent, ...args: unknown[]) => void;
  };
  await act(async () => {
    room.emit(event, ...args);
  });
  await settle();
}

function addRemote(rider: FakeRemoteParticipant): void {
  onlySession().room.remoteParticipants.set(
    rider.identity,
    rider as unknown as RemoteParticipant,
  );
}

async function connectRemote(rider: FakeRemoteParticipant): Promise<void> {
  addRemote(rider);
  await emitRoomEvent(RoomEvent.ParticipantConnected, rider);
}

/**
 * Applies a remote rider's attributes the way the wire does: the participant
 * object changes first, then `ParticipantAttributesChanged` asks the roster to
 * rebuild (#2870).
 */
async function setRemoteAttributes(
  rider: FakeRemoteParticipant,
  attributes: Record<string, string>,
): Promise<void> {
  rider.attributes = attributes;
  await emitRoomEvent(
    RoomEvent.ParticipantAttributesChanged,
    attributes,
    rider,
  );
}

/** Puts a remote rider into the active-speaker list and repaints the roster. */
async function markSpeaking(rider: FakeRemoteParticipant): Promise<void> {
  rider.isSpeaking = true;
  (onlySession().room as unknown as { activeSpeakers: unknown[] }).activeSpeakers =
    [rider];
  await emitRoomEvent(RoomEvent.ActiveSpeakersChanged, [rider]);
}

/** Feeds one worklet frame through the real `AudioWorkletNode.port.onmessage`. */
async function vad(frame: {
  readonly at: number;
  readonly speech?: boolean;
  readonly silence?: boolean;
  readonly rmsDb?: number;
}): Promise<void> {
  const node = workletNodes.at(-1);
  if (node === undefined) {
    throw new Error("the transmit controller did not create a worklet node");
  }
  const onmessage = node.port.onmessage;
  if (onmessage === null) {
    throw new Error("the worklet port has no listener");
  }
  await act(async () => {
    onmessage({
      data: {
        type: "vad",
        speech: frame.speech ?? false,
        silence: frame.silence ?? false,
        rmsDb: frame.rmsDb ?? -20,
        at: frame.at,
      },
    } as MessageEvent);
  });
}

/** Starts the real VAD loop so speech can open the gate (no capture needed). */
async function startVad(): Promise<void> {
  const track = new FakeMediaStreamTrack();
  await act(async () => {
    await onlySession().controller.start(track as unknown as MediaStreamTrack);
  });
  expect(workletNodes.length).toBeGreaterThan(0);
}

describe("in-call riders list: local mic state", () => {
  test("joined and silent renders the plain grey icon, not the crossed one", async () => {
    await render();
    await settle();

    const mic = micOf(rowOf("Rider"));
    expect(mic.label).toBe("Microphone on");
    expect(mic.tone).toBe("text-mic-silent");
    expect(mic.plain).toBe(true);
    expect(mic.crossed).toBe(false);
  });

  test("manual mute renders the crossed rose icon", async () => {
    await render();
    await settle();

    await act(async () => {
      onlySession().controller.requestMute();
    });

    const mic = micOf(rowOf("Rider"));
    expect(onlySession().controller.getSnapshot().isMuted).toBe(true);
    expect(mic.label).toBe("Microphone off");
    expect(mic.tone).toBe("text-mic-muted");
    expect(mic.crossed).toBe(true);
    expect(mic.plain).toBe(false);
  });

  test("a VAD speech frame renders the plain emerald icon", async () => {
    await render();
    await settle();
    await startVad();

    await vad({ at: 0, rmsDb: -20, speech: true });

    expect(onlySession().controller.getSnapshot().isTransmitting).toBe(true);
    const mic = micOf(rowOf("Rider"));
    expect(mic.label).toBe("Microphone on");
    expect(mic.tone).toBe("text-mic-speaking");
    expect(mic.plain).toBe(true);
    expect(mic.crossed).toBe(false);
  });

  test("armed -> grey, transmitting -> green, manual mute -> red, unmute -> grey", async () => {
    await render();
    await settle();

    // Armed: the gate is closed but the rider never pressed Mute.
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-silent");
    expect(avatarOf(rowOf("Rider")).speakingRing).toBe(false);

    // Transmitting: the gate opened on speech; icon and avatar ring agree.
    await startVad();
    await vad({ at: 0, rmsDb: -20, speech: true });
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-speaking");
    expect(avatarOf(rowOf("Rider")).speakingRing).toBe(true);
    expect(avatarOf(rowOf("Rider")).speakingBorder).toBe(true);

    // The rider pressed Mute mid-speech: the latch overrides the gate.
    await act(async () => {
      onlySession().controller.requestMute();
    });
    expect(onlySession().controller.getSnapshot().isMuted).toBe(true);
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-muted");
    expect(micOf(rowOf("Rider")).crossed).toBe(true);
    expect(avatarOf(rowOf("Rider")).speakingRing).toBe(false);
    expect(avatarOf(rowOf("Rider")).speakingBorder).toBe(false);

    // Unmute re-arms the gate without transmitting: back to grey.
    await act(async () => {
      onlySession().controller.requestUnmute();
    });
    expect(onlySession().controller.getSnapshot()).toMatchObject({
      state: "Armed",
      isMuted: false,
    });
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-silent");
    expect(micOf(rowOf("Rider")).crossed).toBe(false);
    expect(avatarOf(rowOf("Rider")).speakingRing).toBe(false);
  });
});

describe("in-call riders list: remote mic state", () => {
  test("a manual mute renders the crossed rose icon, even while silent", async () => {
    await render();
    await settle();
    await connectRemote(
      new FakeRemoteParticipant("remote-1", "Mira", { mic: "muted" }),
    );

    const mic = micOf(rowOf("Mira"));
    expect(mic.label).toBe("Microphone off");
    expect(mic.tone).toBe("text-mic-muted");
    expect(mic.crossed).toBe(true);
    expect(mic.plain).toBe(false);
  });

  test("a rider who never pressed Mute but is quiet renders the plain grey icon", async () => {
    await render();
    await settle();
    const remote = new FakeRemoteParticipant("remote-1", "Mira", { mic: "on" });
    await connectRemote(remote);

    const mic = micOf(rowOf("Mira"));
    expect(mic.label).toBe("Microphone on");
    expect(mic.tone).toBe("text-mic-silent");
    expect(mic.plain).toBe(true);
    expect(mic.crossed).toBe(false);
  });

  test("a publication muted by the hands-free gate with no attribute is silent, not muted", async () => {
    await render();
    await settle();
    // The gate closed the published track after a pause: there is no manual
    // mute, so the row must stay grey (regression: red = track muted).
    const remote = new FakeRemoteParticipant("remote-1", "Mira");
    remote.isMicrophoneEnabled = false;
    await connectRemote(remote);

    const mic = micOf(rowOf("Mira"));
    expect(mic.label).toBe("Microphone on");
    expect(mic.tone).toBe("text-mic-silent");
    expect(mic.plain).toBe(true);
    expect(mic.crossed).toBe(false);
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(false);
  });

  test("the mic attribute wins over active speech and clearing it restores green/grey", async () => {
    await render();
    await settle();
    const remote = new FakeRemoteParticipant("remote-1", "Mira");
    await connectRemote(remote);

    // Speaking without a mute attribute: plain emerald icon and avatar ring.
    await markSpeaking(remote);
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-speaking");
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(true);

    // Pressing Mute while still in the active-speaker list: crossed icon and
    // no ring, proving intent wins over the audio level.
    await setRemoteAttributes(remote, { mic: "muted" });
    expect(micOf(rowOf("Mira")).label).toBe("Microphone off");
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");
    expect(micOf(rowOf("Mira")).crossed).toBe(true);
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(false);

    // Clearing the attribute repaints the row from the speaking set again.
    await setRemoteAttributes(remote, {});
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-speaking");
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(true);

    // Leaving the speaker list with the attribute still cleared: grey.
    remote.isSpeaking = false;
    (onlySession().room as unknown as { activeSpeakers: unknown[] }).activeSpeakers =
      [];
    await emitRoomEvent(RoomEvent.ActiveSpeakersChanged, []);
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-silent");
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(false);
  });

  test("a remote rider who never speaks flips to red on the attribute alone", async () => {
    await render();
    await settle();
    // Never in the speaker list and the gate never opened: the only input is
    // the out-of-band attribute, delivered by ParticipantAttributesChanged.
    const remote = new FakeRemoteParticipant("remote-1", "Mira");
    remote.isMicrophoneEnabled = false;
    await connectRemote(remote);

    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-silent");

    await setRemoteAttributes(remote, { mic: "muted" });

    expect(micOf(rowOf("Mira")).label).toBe("Microphone off");
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");
    expect(micOf(rowOf("Mira")).crossed).toBe(true);
    expect(avatarOf(rowOf("Mira")).speakingRing).toBe(false);
  });

  test("a rider who never pressed Mute and is speaking renders the plain emerald icon", async () => {
    await render();
    await settle();
    const remote = new FakeRemoteParticipant("remote-1", "Mira", { mic: "on" });
    await connectRemote(remote);

    remote.isSpeaking = true;
    (onlySession().room as unknown as { activeSpeakers: unknown[] }).activeSpeakers =
      [remote];
    await emitRoomEvent(RoomEvent.ActiveSpeakersChanged, [remote]);

    const mic = micOf(rowOf("Mira"));
    expect(mic.label).toBe("Microphone on");
    expect(mic.tone).toBe("text-mic-speaking");
    expect(mic.plain).toBe(true);
    expect(mic.crossed).toBe(false);
  });

  test("a remote rider's tone does not follow the local gate", async () => {
    await render();
    await settle();
    await connectRemote(
      new FakeRemoteParticipant("remote-1", "Mira", { mic: "muted" }),
    );

    await act(async () => {
      onlySession().controller.requestMute();
    });

    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-muted");
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");
    // Guard the assertion: a local speaking state must not repaint a muted
    // remote rider. Re-arm locally and confirm the remote stays crossed.
    await act(async () => {
      onlySession().controller.requestUnmute();
    });
    await startVad();
    await vad({ at: 0, speech: true });
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-speaking");
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");
  });
});

describe("in-call riders list: the local row reads the live latch", () => {
  test("a tap repaints the local row with the roster stale, the remote row keeps its attribute", async () => {
    await render();
    await settle();
    const remote = new FakeRemoteParticipant("remote-1", "Mira", {
      mic: "muted",
    });
    await connectRemote(remote);
    expect(micOf(rowOf("Rider")).tone).toBe("text-mic-silent");
    expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");

    // Freeze the roster rebuild: a tap must show at once even when nothing has
    // repainted the participant views yet, which is exactly what the local row
    // must not depend on (#2874). A roster refresh would repaint both rows, so
    // with it disabled only the live transmit snapshot can move the icon.
    patchPrototype(
      CallSessionClass,
      "refreshParticipants",
      function (this: CallSession): void {},
    );
    try {
      await act(async () => {
        onlySession().controller.requestMute();
      });

      // Guard: the roster really is stale, so the row below cannot be right by
      // accident from a repainted participant view.
      expect(localMicIntent()).toBe(false);
      expect(onlySession().controller.getSnapshot().isMuted).toBe(true);

      const muted = micOf(rowOf("Rider"));
      expect(muted.label).toBe("Microphone off");
      expect(muted.tone).toBe("text-mic-muted");
      expect(muted.crossed).toBe(true);
      expect(muted.plain).toBe(false);

      // The remote row still reads its participant attribute, not the local
      // latch, so the two rows stay independent derivations.
      expect(micOf(rowOf("Mira")).label).toBe("Microphone off");
      expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");

      // The opposite tap repaints the local row from the same stale roster.
      await act(async () => {
        onlySession().controller.requestUnmute();
      });
      expect(localMicIntent()).toBe(false);
      expect(onlySession().controller.getSnapshot().isMuted).toBe(false);
      expect(micOf(rowOf("Rider")).tone).toBe("text-mic-silent");
      expect(micOf(rowOf("Rider")).crossed).toBe(false);
      expect(micOf(rowOf("Mira")).tone).toBe("text-mic-muted");
    } finally {
      restores.pop()?.();
    }
  });
});

describe("in-call riders list: removed hint", () => {
  test("the local-only roster renders no 'Nobody else is here yet.'", async () => {
    await render();
    await settle();

    expect(participantRows()).toHaveLength(1);
    expect(container.textContent).not.toContain("Nobody else is here yet.");
    // The old hint also carried this styling; the text is what must be gone.
    expect(container.textContent).not.toMatch(/no one|nobody else/i);
  });

  test("the Russian locale renders no 'Больше пока никого нет.'", async () => {
    globalThis.localStorage.setItem("mono-talk.locale", "ru");
    await render();
    await settle();

    expect(participantRows()).toHaveLength(1);
    expect(container.textContent).not.toContain("Больше пока никого нет.");
    expect(container.textContent).not.toContain("Никого");
  });
});
