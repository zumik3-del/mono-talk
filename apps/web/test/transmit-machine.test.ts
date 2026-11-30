import { describe, expect, test } from "bun:test";
import {
  TRANSMIT_EVENT_TYPES,
  TRANSMIT_STATES,
  TransmitMachine,
  type TransmitActions,
  type TransmitEvent,
  type TransmitEventType,
  type TransmitState,
} from "../src/transmit/machine";

function harness(initial: TransmitState = "Armed") {
  const calls: string[] = [];
  const actions: TransmitActions = {
    muteTrack: () => {
      calls.push("mute");
    },
    unmuteTrack: () => {
      calls.push("unmute");
    },
    cue: () => {
      calls.push("cue");
    },
  };
  let now = 0;
  const machine = new TransmitMachine({
    actions,
    now: () => now,
    onChange: (previous, next) => {
      calls.push(`${previous}->${next}`);
    },
  }, initial);
  return {
    machine,
    calls,
    setNow: (value: number) => {
      now = value;
    },
    clear: () => {
      calls.length = 0;
    },
  };
}

/** Puts a fresh machine into `state` through real events, then clears actions. */
function seeded(state: TransmitState) {
  const h = harness();
  switch (state) {
    case "Armed":
      break;
    case "Open":
      h.machine.dispatch({ type: "vad:speech", at: 0 });
      break;
    case "Hangover":
      h.machine.dispatch({ type: "vad:speech", at: 0 });
      h.machine.dispatch({ type: "vad:silence", at: 100 });
      break;
    case "Capped":
      h.machine.dispatch({ type: "vad:speech", at: 0 });
      h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 30_000 });
      break;
    case "ManualMuted":
      h.machine.dispatch({ type: "muteRequested", at: 0 });
      break;
    case "Suspended":
      h.machine.dispatch({ type: "disconnected", at: 0 });
      break;
    case "Error":
      h.machine.dispatch({ type: "micPermissionDenied", at: 0 });
      break;
  }
  expect(h.machine.state).toBe(state);
  h.clear();
  return h;
}

/** Event instance used by the state x event matrix, with a state-safe clock. */
function matrixEvent(
  state: TransmitState,
  type: TransmitEventType,
): TransmitEvent {
  switch (type) {
    case "vad:tick":
      // Open is seeded at 0 and Hangover at 100, so this timestamp neither hits
      // the 30 s cap nor expires the 400 ms hangover by accident.
      return { type, rmsDb: -50, at: state === "Hangover" ? 200 : 1_000 };
    default:
      return { type, at: 1_000 };
  }
}

const EXPECTED: Readonly<
  Record<TransmitState, Readonly<Record<TransmitEventType, TransmitState>>>
> = {
  Armed: {
    "vad:speech": "Open",
    "vad:silence": "Armed",
    "vad:tick": "Armed",
    hangoverExpired: "Armed",
    muteRequested: "ManualMuted",
    unmuteRequested: "Armed",
    disconnected: "Suspended",
    reconnected: "Armed",
    "track:muted": "ManualMuted",
    "track:unmuted": "Armed",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Armed",
  },
  Open: {
    "vad:speech": "Open",
    "vad:silence": "Hangover",
    "vad:tick": "Open",
    hangoverExpired: "Open",
    muteRequested: "ManualMuted",
    unmuteRequested: "Open",
    disconnected: "Suspended",
    reconnected: "Open",
    "track:muted": "ManualMuted",
    "track:unmuted": "Open",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Open",
  },
  Hangover: {
    "vad:speech": "Open",
    "vad:silence": "Hangover",
    "vad:tick": "Hangover",
    hangoverExpired: "Armed",
    muteRequested: "ManualMuted",
    unmuteRequested: "Hangover",
    disconnected: "Suspended",
    reconnected: "Hangover",
    "track:muted": "ManualMuted",
    "track:unmuted": "Hangover",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Hangover",
  },
  Capped: {
    "vad:speech": "Capped",
    "vad:silence": "Capped",
    "vad:tick": "Capped",
    hangoverExpired: "Capped",
    muteRequested: "ManualMuted",
    unmuteRequested: "Capped",
    disconnected: "Suspended",
    reconnected: "Capped",
    "track:muted": "Capped",
    "track:unmuted": "Capped",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Capped",
  },
  ManualMuted: {
    "vad:speech": "ManualMuted",
    "vad:silence": "ManualMuted",
    "vad:tick": "ManualMuted",
    hangoverExpired: "ManualMuted",
    muteRequested: "ManualMuted",
    unmuteRequested: "Armed",
    disconnected: "Suspended",
    reconnected: "ManualMuted",
    "track:muted": "ManualMuted",
    "track:unmuted": "ManualMuted",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "ManualMuted",
  },
  Suspended: {
    "vad:speech": "Suspended",
    "vad:silence": "Suspended",
    "vad:tick": "Suspended",
    hangoverExpired: "Suspended",
    muteRequested: "Suspended",
    unmuteRequested: "Suspended",
    disconnected: "Suspended",
    reconnected: "Armed",
    "track:muted": "Suspended",
    "track:unmuted": "Suspended",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Suspended",
  },
  Error: {
    "vad:speech": "Error",
    "vad:silence": "Error",
    "vad:tick": "Error",
    hangoverExpired: "Error",
    muteRequested: "Error",
    unmuteRequested: "Error",
    disconnected: "Suspended",
    reconnected: "Error",
    "track:muted": "Error",
    "track:unmuted": "Error",
    micPermissionDenied: "Error",
    deviceLost: "Error",
    trackAcquired: "Armed",
  },
};

describe("transmit state machine", () => {
  for (const state of TRANSMIT_STATES) {
    for (const eventType of TRANSMIT_EVENT_TYPES) {
      test(`${state} + ${eventType} -> ${EXPECTED[state][eventType]}`, () => {
        const h = seeded(state);
        const next = h.machine.dispatch(matrixEvent(state, eventType));
        expect(next).toBe(EXPECTED[state][eventType]);
        expect(h.machine.state).toBe(EXPECTED[state][eventType]);
      });
    }
  }

  test("the matrix covers every state and event", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...TRANSMIT_STATES].sort());
    for (const state of TRANSMIT_STATES) {
      expect(Object.keys(EXPECTED[state]).sort()).toEqual(
        [...TRANSMIT_EVENT_TYPES].sort(),
      );
    }
  });

  test("Armed opens, unmutes and records the open time", () => {
    const h = harness();
    h.machine.dispatch({ type: "vad:speech", at: 100 });
    expect(h.machine.state).toBe("Open");
    expect(h.machine.isTransmitting).toBe(true);
    expect(h.calls).toContain("unmute");
  });

  test("Open hands over to Hangover without muting", () => {
    const h = seeded("Open");
    h.machine.dispatch({ type: "vad:silence", at: 500 });
    expect(h.machine.state).toBe("Hangover");
    expect(h.calls).not.toContain("mute");
  });

  test("Hangover + speech reopens without a mute round trip", () => {
    const h = seeded("Hangover");
    h.machine.dispatch({ type: "vad:speech", at: 200 });
    expect(h.machine.state).toBe("Open");
    expect(h.calls).not.toContain("mute");
    expect(h.calls).not.toContain("unmute");
  });

  test("Hangover expires after 400 ms and mutes", () => {
    const h = seeded("Hangover");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 499 });
    expect(h.machine.state).toBe("Hangover");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 500 });
    expect(h.machine.state).toBe("Armed");
    expect(h.calls).toContain("mute");
  });

  test("continuous transmit caps at 30 s, mutes, then cues", () => {
    const h = seeded("Open");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -20, at: 29_999 });
    expect(h.machine.state).toBe("Open");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -20, at: 30_000 });
    expect(h.machine.state).toBe("Capped");
    expect(h.machine.isAutoMuted).toBe(true);
    expect(h.machine.isTransmitting).toBe(false);
    expect(h.calls.filter((call) => !call.includes("->"))).toEqual([
      "mute",
      "cue",
    ]);
  });

  test("a Hangover still counts toward the 30 s cap", () => {
    const h = seeded("Hangover");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 30_000 });
    expect(h.machine.state).toBe("Capped");
  });

  test("a capped gate re-arms only after 2 s below the close threshold", () => {
    const h = seeded("Capped");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 31_999 });
    expect(h.machine.state).toBe("Capped");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 32_000 });
    expect(h.machine.state).toBe("Armed");
  });

  test("noise above the close threshold keeps the cap latched", () => {
    const h = seeded("Capped");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -44, at: 31_000 });
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 32_000 });
    expect(h.machine.state).toBe("Capped");
  });

  test("a manual mute survives a reconnect, an unlatched call does not", () => {
    const h = seeded("ManualMuted");
    h.machine.dispatch({ type: "disconnected", at: 1_000 });
    h.machine.dispatch({ type: "reconnected", at: 2_000 });
    expect(h.machine.state).toBe("ManualMuted");
    expect(h.machine.isLatched).toBe(true);

    const ready = harness();
    ready.machine.dispatch({ type: "disconnected", at: 0 });
    ready.machine.dispatch({ type: "reconnected", at: 1 });
    expect(ready.machine.state).toBe("Armed");
  });

  test("a capped gate reconnects to Armed, not ManualMuted", () => {
    const h = seeded("Capped");
    h.machine.dispatch({ type: "disconnected", at: 31_000 });
    h.machine.dispatch({ type: "reconnected", at: 32_000 });
    expect(h.machine.state).toBe("Armed");
  });

  test("never unmutes while suspended", () => {
    const h = seeded("Suspended");
    h.machine.dispatch({ type: "vad:speech", at: 1_000 });
    h.machine.dispatch({ type: "track:unmuted", at: 1_000 });
    expect(h.machine.state).toBe("Suspended");
    expect(h.calls).not.toContain("unmute");
  });

  test("the VAD never clears a manual mute", () => {
    const h = seeded("ManualMuted");
    h.machine.dispatch({ type: "vad:speech", at: 1_000 });
    h.machine.dispatch({ type: "vad:tick", rmsDb: -10, at: 1_020 });
    expect(h.machine.state).toBe("ManualMuted");
    expect(h.machine.isLatched).toBe(true);
  });

  test("an external mute latches from an unmuted state", () => {
    const h = seeded("Open");
    h.machine.dispatch({ type: "track:muted", at: 1_000 });
    expect(h.machine.state).toBe("ManualMuted");
    expect(h.machine.isLatched).toBe(true);
  });

  test("an external unmute cannot clear the rider's latch", () => {
    const h = seeded("ManualMuted");
    h.machine.dispatch({ type: "track:unmuted", at: 1_000 });
    expect(h.machine.state).toBe("ManualMuted");
    expect(h.calls).toContain("mute");
  });

  test("a manual mute during Suspended is restored on reconnect", () => {
    const h = seeded("Suspended");
    h.machine.dispatch({ type: "muteRequested", at: 1_000 });
    h.machine.dispatch({ type: "reconnected", at: 2_000 });
    expect(h.machine.state).toBe("ManualMuted");
  });

  test("the cap resets when the gate closes normally", () => {
    const h = seeded("Open");
    h.machine.dispatch({ type: "vad:silence", at: 29_000 });
    h.machine.dispatch({ type: "hangoverExpired", at: 29_400 });
    expect(h.machine.state).toBe("Armed");
    h.machine.dispatch({ type: "vad:speech", at: 30_000 });
    h.machine.dispatch({ type: "vad:tick", rmsDb: -20, at: 40_000 });
    expect(h.machine.state).toBe("Open");
  });
});

describe("timed state uses event timestamps", () => {
  test("a tick with the injected clock advances the hangover", () => {
    const h = harness();
    h.setNow(0);
    h.machine.dispatch({ type: "vad:speech" });
    h.machine.dispatch({ type: "vad:silence" });
    h.setNow(401);
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 401 });
    expect(h.machine.state).toBe("Armed");
  });
});
