import { describe, expect, test } from "bun:test";
import {
  CAP_REARM_MS,
  MAX_CONTINUOUS_TRANSMIT_MS,
} from "../src/transmit/constants";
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
  const changes: string[] = [];
  const machine = new TransmitMachine({
    actions,
    now: () => now,
    onChange: (previous, next) => {
      changes.push(`${previous}->${next}`);
      calls.push(`${previous}->${next}`);
    },
  }, initial);
  return {
    machine,
    calls,
    changes,
    setNow: (value: number) => {
      now = value;
    },
    clear: () => {
      calls.length = 0;
      changes.length = 0;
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

// ---------------------------------------------------------------------------
// Design §8.4 coverage audit.
//
// The matrix above executes every declared state x event pair and pins the
// resulting state, but a pinned state cannot tell an intentional no-op from a
// forgotten branch. The tables below classify EVERY pair exactly once as one of:
//
//   design      - the §8.4 transition table names this pair (possibly as "any")
//   no-op       - the design is silent and the machine explicitly ignores it
//   side effect - no state change, but the latch moves or a track action fires
//   conditional - the transition depends on the audio clock (cap / re-arm)
//
// The coverage test fails if a pair is missing or double-classified, which is
// what makes "the table is exhaustive" a test result rather than a reading.
// ---------------------------------------------------------------------------

type Pair = readonly [TransmitState, TransmitEventType];
type ActionCall = "mute" | "unmute" | "cue";

interface DesignRow {
  readonly from: TransmitState;
  readonly event: TransmitEventType;
  readonly docTo: TransmitState;
  readonly actualTo?: TransmitState;
  readonly actions?: readonly ActionCall[];
  readonly latch?: boolean;
  /** Set when the implementation deliberately differs from the §8.4 table. */
  readonly deviation?: string;
}

const ALL_STATES: readonly TransmitState[] = TRANSMIT_STATES;
const UNMUTED_STATES = ["Armed", "Open", "Hangover", "Capped"] as const;

/**
 * §8.4 transition table with its wildcards expanded. Rows whose target is
 * conditional (30 s cap, 2 s re-arm) are covered by the timed tests instead.
 */
const DESIGN_ROWS: readonly DesignRow[] = [
  { from: "Armed", event: "vad:speech", docTo: "Open", actions: ["unmute"] },
  { from: "Open", event: "vad:speech", docTo: "Open" },
  { from: "Hangover", event: "vad:speech", docTo: "Open" },
  { from: "Open", event: "vad:silence", docTo: "Hangover" },
  { from: "Hangover", event: "hangoverExpired", docTo: "Armed", actions: ["mute"] },
  ...UNMUTED_STATES.map((from): DesignRow => ({
    from,
    event: "muteRequested",
    docTo: "ManualMuted",
    // The cap already muted the track, so the machine skips a redundant call.
    actions: from === "Capped" ? [] : ["mute"],
    latch: true,
  })),
  { from: "ManualMuted", event: "unmuteRequested", docTo: "Armed", latch: false },
  ...ALL_STATES.map((from): DesignRow => ({
    from,
    event: "disconnected",
    docTo: "Suspended",
    actions: from === "Suspended" ? [] : ["mute"],
    latch: false,
  })),
  { from: "Suspended", event: "reconnected", docTo: "Armed", latch: false },
  ...ALL_STATES.map((from): DesignRow => ({
    from,
    event: "micPermissionDenied",
    docTo: "Error",
    actions: ["mute"],
  })),
  ...ALL_STATES.map((from): DesignRow => ({
    from,
    event: "deviceLost",
    docTo: "Error",
    actions: ["mute"],
  })),
  { from: "Armed", event: "track:muted", docTo: "ManualMuted", latch: true },
  { from: "Open", event: "track:muted", docTo: "ManualMuted", latch: true },
  { from: "Hangover", event: "track:muted", docTo: "ManualMuted", latch: true },
  { from: "ManualMuted", event: "track:muted", docTo: "ManualMuted", latch: true },
  {
    from: "Capped",
    event: "track:muted",
    docTo: "ManualMuted",
    actualTo: "Capped",
    latch: false,
    deviation:
      "§8.4 says any external mute becomes ManualMuted; under the cap the track is already muted by the cap and converting it into a rider latch would require a manual unmute before the gate could re-arm.",
  },
  {
    from: "Suspended",
    event: "track:muted",
    docTo: "ManualMuted",
    actualTo: "Suspended",
    latch: false,
    deviation:
      "§8.4 says any external mute becomes ManualMuted; while Suspended the machine's own disconnect mute echoes here and is not rider intent.",
  },
  {
    from: "Error",
    event: "track:muted",
    docTo: "ManualMuted",
    actualTo: "Error",
    latch: false,
    deviation:
      "§8.4 says any external mute becomes ManualMuted; in Error the track is muted and re-acquisition is what drives the next state.",
  },
  { from: "Error", event: "trackAcquired", docTo: "Armed", latch: false },
];

/** The design is silent and the machine does nothing observable. */
const NOOP_PAIRS: readonly Pair[] = [
  ["Armed", "vad:silence"],
  ["Armed", "vad:tick"],
  ["Armed", "hangoverExpired"],
  ["Armed", "unmuteRequested"],
  ["Armed", "reconnected"],
  ["Armed", "track:unmuted"],
  ["Armed", "trackAcquired"],
  ["Open", "hangoverExpired"],
  ["Open", "unmuteRequested"],
  ["Open", "reconnected"],
  ["Open", "track:unmuted"],
  ["Open", "trackAcquired"],
  ["Hangover", "vad:silence"],
  ["Hangover", "unmuteRequested"],
  ["Hangover", "reconnected"],
  ["Hangover", "track:unmuted"],
  ["Hangover", "trackAcquired"],
  ["Capped", "vad:speech"],
  ["Capped", "vad:silence"],
  ["Capped", "hangoverExpired"],
  ["Capped", "unmuteRequested"],
  ["Capped", "reconnected"],
  ["Capped", "trackAcquired"],
  ["ManualMuted", "vad:speech"],
  ["ManualMuted", "vad:silence"],
  ["ManualMuted", "vad:tick"],
  ["ManualMuted", "hangoverExpired"],
  ["ManualMuted", "muteRequested"],
  ["ManualMuted", "reconnected"],
  ["ManualMuted", "trackAcquired"],
  ["Suspended", "vad:speech"],
  ["Suspended", "vad:silence"],
  ["Suspended", "vad:tick"],
  ["Suspended", "hangoverExpired"],
  ["Suspended", "trackAcquired"],
  ["Error", "vad:speech"],
  ["Error", "vad:silence"],
  ["Error", "vad:tick"],
  ["Error", "hangoverExpired"],
  ["Error", "reconnected"],
  ["Error", "track:unmuted"],
];

interface SideEffectRow {
  readonly pair: Pair;
  readonly actions: readonly ActionCall[];
  readonly latch: boolean;
}

/** No state change, but the latch or a track action still moves. */
const SIDE_EFFECT_ROWS: readonly SideEffectRow[] = [
  { pair: ["Capped", "track:unmuted"], actions: ["mute"], latch: false },
  { pair: ["ManualMuted", "track:unmuted"], actions: ["mute"], latch: true },
  { pair: ["Suspended", "track:unmuted"], actions: ["mute"], latch: false },
  { pair: ["Suspended", "muteRequested"], actions: [], latch: true },
  { pair: ["Suspended", "unmuteRequested"], actions: [], latch: false },
  { pair: ["Error", "muteRequested"], actions: [], latch: true },
  { pair: ["Error", "unmuteRequested"], actions: [], latch: false },
];

/** The transition depends on the audio clock, not on the event alone. */
const CONDITIONAL_PAIRS: readonly Pair[] = [
  ["Open", "vad:tick"],
  ["Hangover", "vad:tick"],
  ["Capped", "vad:tick"],
];

function pairKey(state: TransmitState, event: TransmitEventType): string {
  return `${state}\u0000${event}`;
}

function pairLabel([state, event]: Pair): string {
  return `${state} + ${event}`;
}

function actionCalls(calls: readonly string[]): readonly string[] {
  return calls.filter(
    (call) => call === "mute" || call === "unmute" || call === "cue",
  );
}

describe("design §8.4 transition table", () => {
  for (const row of DESIGN_ROWS) {
    const expected = row.actualTo ?? row.docTo;
    test(`${row.from} + ${row.event} -> ${expected}${row.deviation ? " (documented deviation)" : ""}`, () => {
      const h = seeded(row.from);
      const before = h.machine.isLatched;
      const next = h.machine.dispatch(matrixEvent(row.from, row.event));

      expect(next).toBe(expected);
      expect(h.machine.state).toBe(expected);
      expect(actionCalls(h.calls)).toEqual(row.actions ?? []);
      expect(h.machine.isLatched).toBe(row.latch ?? before);
      expect(h.changes.length).toBe(expected === row.from ? 0 : 1);
    });
  }

  test("no documented transition disagrees with the implementation by accident", () => {
    for (const row of DESIGN_ROWS) {
      if (row.deviation !== undefined) {
        // A deviation must have been reviewed and must carry its reason.
        expect(row.actualTo).toBeDefined();
        expect(row.actualTo).not.toBe(row.docTo);
        expect(row.deviation.length).toBeGreaterThan(20);
      } else {
        expect(row.actualTo).toBeUndefined();
      }
    }
  });
});

describe("state x event audit", () => {
  test("every pair is documented, an explicit no-op, a side effect or conditional", () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    const add = (category: string, pair: Pair): void => {
      const key = pairKey(...pair);
      if (seen.has(key)) {
        duplicates.push(`${pairLabel(pair)} (${seen.get(key)} and ${category})`);
      }
      seen.set(key, category);
    };

    for (const row of DESIGN_ROWS) {
      add("design", [row.from, row.event]);
    }
    for (const pair of NOOP_PAIRS) {
      add("no-op", pair);
    }
    for (const row of SIDE_EFFECT_ROWS) {
      add("side effect", row.pair);
    }
    for (const pair of CONDITIONAL_PAIRS) {
      add("conditional", pair);
    }

    expect(duplicates).toEqual([]);
    const uncovered = TRANSMIT_STATES.flatMap((state) =>
      TRANSMIT_EVENT_TYPES.filter(
        (event) => !seen.has(pairKey(state, event)),
      ).map((event): Pair => [state, event]),
    );
    expect(uncovered.map(pairLabel)).toEqual([]);
    expect(seen.size).toBe(
      TRANSMIT_STATES.length * TRANSMIT_EVENT_TYPES.length,
    );
  });

  for (const pair of NOOP_PAIRS) {
    test(`${pairLabel(pair)} is an explicit no-op`, () => {
      const [state, event] = pair;
      const h = seeded(state);
      const before = h.machine.isLatched;

      const next = h.machine.dispatch(matrixEvent(state, event));

      expect(next).toBe(state);
      expect(h.machine.state).toBe(state);
      expect(h.calls).toEqual([]);
      expect(h.changes).toEqual([]);
      expect(h.machine.isLatched).toBe(before);
    });
  }

  for (const row of SIDE_EFFECT_ROWS) {
    test(`${pairLabel(row.pair)} changes only its documented effect`, () => {
      const [state, event] = row.pair;
      const h = seeded(state);

      const next = h.machine.dispatch(matrixEvent(state, event));

      expect(next).toBe(state);
      expect(h.machine.state).toBe(state);
      expect(h.changes).toEqual([]);
      expect(actionCalls(h.calls)).toEqual(row.actions);
      expect(h.machine.isLatched).toBe(row.latch);
    });
  }

  for (const pair of CONDITIONAL_PAIRS) {
    test(`${pairLabel(pair)} stays put unless the audio clock says otherwise`, () => {
      const [state, event] = pair;
      const h = seeded(state);
      const before = h.machine.isLatched;

      const next = h.machine.dispatch(matrixEvent(state, event));

      expect(next).toBe(state);
      expect(h.calls).toEqual([]);
      expect(h.machine.isLatched).toBe(before);
    });
  }
});

describe("safety properties", () => {
  test("no event makes the machine unmute while Suspended", () => {
    for (const eventType of TRANSMIT_EVENT_TYPES) {
      const h = seeded("Suspended");
      h.machine.dispatch(matrixEvent("Suspended", eventType));

      expect(h.calls).not.toContain("unmute");
      expect(h.machine.isTransmitting).toBe(false);
    }
  });

  test("a suspension freezes an open gate and only speech after reconnect reopens it", () => {
    const h = harness();
    h.machine.dispatch({ type: "vad:speech", at: 0 });
    expect(h.machine.state).toBe("Open");
    h.clear();

    h.machine.dispatch({ type: "disconnected", at: 100 });
    expect(h.machine.state).toBe("Suspended");
    expect(h.calls).toContain("mute");

    for (const eventType of [
      "vad:speech",
      "vad:silence",
      "vad:tick",
      "hangoverExpired",
      "unmuteRequested",
      "track:unmuted",
      "trackAcquired",
    ] as const) {
      h.machine.dispatch(matrixEvent("Suspended", eventType));
      expect(h.calls).not.toContain("unmute");
    }

    h.machine.dispatch({ type: "reconnected", at: 200 });
    expect(h.machine.state).toBe("Armed");
    expect(h.calls).not.toContain("unmute");

    h.machine.dispatch({ type: "vad:speech", at: 300 });
    expect(h.machine.state).toBe("Open");
    expect(h.calls).toContain("unmute");
  });

  test("a rider unmute during Suspended clears the pending latch but does not unmute", () => {
    const h = seeded("Suspended");
    h.machine.dispatch({ type: "muteRequested", at: 1 });
    expect(h.machine.isLatched).toBe(true);

    h.machine.dispatch({ type: "unmuteRequested", at: 2 });
    expect(h.machine.isLatched).toBe(false);
    expect(h.calls).not.toContain("unmute");

    h.machine.dispatch({ type: "reconnected", at: 3 });
    expect(h.machine.state).toBe("Armed");
  });

  test("a capped gate only re-arms after 2 s of continuous silence", () => {
    const h = seeded("Capped");

    // Speech and an explicit unmute must not bypass the cap latch.
    h.machine.dispatch({ type: "vad:speech", at: 30_500 });
    h.machine.dispatch({ type: "unmuteRequested", at: 30_600 });
    h.machine.dispatch({ type: "track:unmuted", at: 30_700 });
    expect(h.machine.state).toBe("Capped");
    expect(h.calls).not.toContain("unmute");

    // A single loud frame restarts the 2 s window, it does not merely pause it.
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 31_000 });
    h.machine.dispatch({ type: "vad:tick", rmsDb: -30, at: 31_500 });
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 31_520 });
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb: -60,
      at: 31_520 + CAP_REARM_MS - 1,
    });
    expect(h.machine.state).toBe("Capped");
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb: -60,
      at: 31_520 + CAP_REARM_MS,
    });
    expect(h.machine.state).toBe("Armed");
  });

  test("the 30 s cap restarts after a re-arm", () => {
    const h = seeded("Capped");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -60, at: 32_000 });
    expect(h.machine.state).toBe("Armed");

    h.machine.dispatch({ type: "vad:speech", at: 32_100 });
    expect(h.machine.state).toBe("Open");
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb: -20,
      at: 32_100 + MAX_CONTINUOUS_TRANSMIT_MS - 1,
    });
    expect(h.machine.state).toBe("Open");
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb: -20,
      at: 32_100 + MAX_CONTINUOUS_TRANSMIT_MS,
    });
    expect(h.machine.state).toBe("Capped");
  });

  test("a manual mute survives every event except an explicit unmute", () => {
    const unmutedStates: readonly TransmitState[] = [
      "Armed",
      "Open",
      "Hangover",
      "Capped",
    ];

    for (const eventType of TRANSMIT_EVENT_TYPES) {
      if (eventType === "unmuteRequested") {
        continue;
      }
      const h = seeded("ManualMuted");
      h.machine.dispatch(matrixEvent("ManualMuted", eventType));

      expect(unmutedStates).not.toContain(h.machine.state);
      expect(h.calls).not.toContain("unmute");
      expect(h.machine.isTransmitting).toBe(false);
    }
  });

  test("a manual mute is restored after a disconnect and after a device loss", () => {
    const disconnected = seeded("ManualMuted");
    disconnected.machine.dispatch({ type: "disconnected", at: 1 });
    expect(disconnected.machine.state).toBe("Suspended");
    disconnected.machine.dispatch({ type: "reconnected", at: 2 });
    expect(disconnected.machine.state).toBe("ManualMuted");
    expect(disconnected.machine.isLatched).toBe(true);

    const lost = seeded("ManualMuted");
    lost.machine.dispatch({ type: "deviceLost", at: 1 });
    expect(lost.machine.state).toBe("Error");
    lost.machine.dispatch({ type: "trackAcquired", at: 2 });
    expect(lost.machine.state).toBe("ManualMuted");
    expect(lost.machine.isLatched).toBe(true);
  });

  test("an external mute latches from every unmuted state", () => {
    for (const state of ["Armed", "Open", "Hangover"] as const) {
      const h = seeded(state);
      const next = h.machine.dispatch({ type: "track:muted", at: 1_000 });

      expect(next).toBe("ManualMuted");
      expect(h.machine.isLatched).toBe(true);
      expect(h.calls).not.toContain("unmute");
    }
  });

  test("an external mute during the cap or suspension does not invent a rider latch", () => {
    for (const state of ["Capped", "Suspended"] as const) {
      const h = seeded(state);
      h.machine.dispatch({ type: "track:muted", at: 1_000 });

      expect(h.machine.state).toBe(state);
      expect(h.machine.isLatched).toBe(false);
    }

    const suspended = seeded("Suspended");
    suspended.machine.dispatch({ type: "track:muted", at: 1_000 });
    suspended.machine.dispatch({ type: "reconnected", at: 2_000 });
    expect(suspended.machine.state).toBe("Armed");
    expect(suspended.machine.isLatched).toBe(false);
  });

  test("an external unmute is undone wherever opening the gate would be unsafe", () => {
    for (const state of ["Capped", "ManualMuted", "Suspended"] as const) {
      const h = seeded(state);
      h.machine.dispatch({ type: "track:unmuted", at: 1_000 });

      expect(h.machine.state).toBe(state);
      expect(h.calls).toContain("mute");
      expect(h.calls).not.toContain("unmute");
    }
  });

  test("the hangover expiry does not depend on further VAD frames", () => {
    const h = seeded("Hangover");
    h.machine.dispatch({ type: "hangoverExpired", at: 10_000 });

    expect(h.machine.state).toBe("Armed");
    expect(h.calls).toContain("mute");
  });
});

/**
 * `closeThresholdDbfs` from #2830: the machine's cap re-arm must follow the
 * configured sensitivity (7 dB below the open threshold). The default keeps
 * the fixed production close threshold.
 */
describe("configurable close threshold", () => {
  function machineWith(closeThresholdDbfs?: number) {
    const calls: string[] = [];
    let now = 0;
    const machine = new TransmitMachine({
      actions: {
        muteTrack: () => {
          calls.push("mute");
        },
        unmuteTrack: () => {
          calls.push("unmute");
        },
        cue: () => {
          calls.push("cue");
        },
      },
      now: () => now,
      closeThresholdDbfs,
    });
    return {
      machine,
      calls,
      setNow: (value: number) => {
        now = value;
      },
    };
  }

  function cappedAt(h: ReturnType<typeof machineWith>, rmsDb: number) {
    h.machine.dispatch({ type: "vad:speech", at: 0 });
    expect(h.machine.state).toBe("Open");
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb,
      at: MAX_CONTINUOUS_TRANSMIT_MS,
    });
    expect(h.machine.state).toBe("Capped");
    return MAX_CONTINUOUS_TRANSMIT_MS;
  }

  test("the default threshold counts -50 dBFS as silence for the re-arm", () => {
    const h = machineWith();
    const cappedAtMs = cappedAt(h, -50);

    h.machine.dispatch({ type: "vad:tick", rmsDb: -50, at: cappedAtMs + CAP_REARM_MS - 1 });
    expect(h.machine.state).toBe("Capped");
    h.machine.dispatch({ type: "vad:tick", rmsDb: -50, at: cappedAtMs + CAP_REARM_MS });
    expect(h.machine.state).toBe("Armed");
  });

  test("the most sensitive step keeps -50 dBFS above its close threshold", () => {
    const h = machineWith(-53);
    const cappedAtMs = cappedAt(h, -50);

    // -50 dBFS is above -53: it never starts the 2 s silence window.
    for (let offset = 500; offset <= 4_000; offset += 500) {
      h.machine.dispatch({
        type: "vad:tick",
        rmsDb: -50,
        at: cappedAtMs + offset,
      });
      expect(h.machine.state).toBe("Capped");
    }

    // A clearly quiet frame (-55, below -53) re-arms as usual.
    const quietAt = cappedAtMs + 5_000;
    h.machine.dispatch({ type: "vad:tick", rmsDb: -55, at: quietAt });
    h.machine.dispatch({
      type: "vad:tick",
      rmsDb: -55,
      at: quietAt + CAP_REARM_MS,
    });
    expect(h.machine.state).toBe("Armed");
  });
});
