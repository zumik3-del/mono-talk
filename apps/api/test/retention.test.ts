import { afterEach, describe, expect, test } from "bun:test";
import { ROOM_IDLE_SWEEP_INTERVAL_MS } from "@mono-talk/shared";
import {
  OAUTH_STATE_RETENTION_MS,
  OAUTH_STATE_SWEEP_INTERVAL_MS,
  SESSION_RETENTION_MS,
  WEBHOOK_EVENT_RETENTION_MS,
  AUDIT_ENTRY_RETENTION_MS,
  HOURLY_SWEEP_INTERVAL_MS,
  DAILY_SWEEP_INTERVAL_MS,
  startRetentionSweeps,
  sweepExpiredOAuthStates,
  sweepOldAuditEntries,
  sweepOldWebhookEvents,
  sweepStaleSessions,
  type RetentionTimers,
} from "../src/db/retention";
import {
  auditEntries,
  oauthStates,
  sessions,
  users,
  webhookEvents,
} from "../src/db/schema";
import { silentLogger } from "../src/logging";
import { createMigratedDatabase, type TempDatabase } from "./support/database";

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

let temp: TempDatabase | null = null;

function database(): TempDatabase {
  temp = createMigratedDatabase();
  return temp;
}

afterEach(() => {
  temp?.cleanup();
  temp = null;
});

function seedUser(id = "user-1"): void {
  if (temp === null) {
    throw new Error("database not created");
  }
  temp.handle.db
    .insert(users)
    .values({
      id,
      googleSub: `sub-${id}`,
      email: `${id}@example.com`,
      createdAt: new Date(NOW - 1_000),
    })
    .run();
}

function seedSession(
  id: string,
  values: { expiresAt: number; revokedAt?: number | null; userId?: string },
): void {
  if (temp === null) {
    throw new Error("database not created");
  }
  temp.handle.db
    .insert(sessions)
    .values({
      id,
      userId: values.userId ?? "user-1",
      createdAt: new Date(NOW - 30 * 24 * 60 * 60 * 1_000),
      lastSeenAt: new Date(NOW - 1_000),
      expiresAt: new Date(values.expiresAt),
      absoluteExpiresAt: new Date(NOW + 60 * 24 * 60 * 60 * 1_000),
      revokedAt:
        values.revokedAt === undefined || values.revokedAt === null
          ? null
          : new Date(values.revokedAt),
    })
    .run();
}

describe("retention sweeps", () => {
  test("oauth_states: exact 10-minute boundary is kept, one millisecond older is deleted", () => {
    const db = database().handle.db;
    const cutoff = NOW - OAUTH_STATE_RETENTION_MS;
    const insert = (state: string, expiresAt: number): void => {
      db.insert(oauthStates)
        .values({
          state,
          codeVerifier: "verifier",
          returnTo: null,
          createdAt: new Date(NOW - 60_000),
          expiresAt: new Date(expiresAt),
        })
        .run();
    };
    insert("at-boundary", cutoff);
    insert("older", cutoff - 1);
    insert("fresh", NOW);

    expect(sweepExpiredOAuthStates(db, NOW)).toBe(1);
    expect(
      db
        .select()
        .from(oauthStates)
        .all()
        .map((row) => row.state)
        .sort(),
    ).toEqual(["at-boundary", "fresh"]);
  });

  test("sessions: exact 7-day expiry boundary is kept, one millisecond older is deleted", () => {
    const db = database().handle.db;
    seedUser();
    const cutoff = NOW - SESSION_RETENTION_MS;
    seedSession("at-boundary", { expiresAt: cutoff });
    seedSession("older", { expiresAt: cutoff - 1 });
    // Expired but not yet 7 days old: must survive.
    seedSession("recently-expired", { expiresAt: NOW - 24 * 60 * 60 * 1_000 });

    expect(sweepStaleSessions(db, NOW)).toBe(1);
    expect(
      db
        .select()
        .from(sessions)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(["at-boundary", "recently-expired"]);
  });

  test("sessions: a revocation older than 7 days is deleted even when expiry is in the future", () => {
    const db = database().handle.db;
    seedUser();
    const cutoff = NOW - SESSION_RETENTION_MS;
    seedSession("revoked-at-boundary", {
      expiresAt: NOW + 60_000,
      revokedAt: cutoff,
    });
    seedSession("revoked-older", {
      expiresAt: NOW + 60_000,
      revokedAt: cutoff - 1,
    });
    seedSession("revoked-recently", {
      expiresAt: NOW + 60_000,
      revokedAt: NOW - 1_000,
    });

    expect(sweepStaleSessions(db, NOW)).toBe(1);
    expect(
      db
        .select()
        .from(sessions)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(["revoked-at-boundary", "revoked-recently"]);
  });

  test("webhook_events: exact 24-hour boundary is kept, one millisecond older is deleted", () => {
    const db = database().handle.db;
    const cutoff = NOW - WEBHOOK_EVENT_RETENTION_MS;
    const insert = (eventId: string, receivedAt: number): void => {
      db.insert(webhookEvents)
        .values({ eventId, receivedAt: new Date(receivedAt) })
        .run();
    };
    insert("at-boundary", cutoff);
    insert("older", cutoff - 1);
    insert("fresh", NOW);

    expect(sweepOldWebhookEvents(db, NOW)).toBe(1);
    expect(
      db
        .select()
        .from(webhookEvents)
        .all()
        .map((row) => row.eventId)
        .sort(),
    ).toEqual(["at-boundary", "fresh"]);
  });

  test("audit_entries: exact 90-day boundary is kept, one millisecond older is deleted", () => {
    const db = database().handle.db;
    const cutoff = NOW - AUDIT_ENTRY_RETENTION_MS;
    const insert = (id: string, createdAt: number): void => {
      db.insert(auditEntries)
        .values({
          id,
          action: "allowlist.add",
          targetType: "email",
          targetId: "x@example.com",
          createdAt: new Date(createdAt),
        })
        .run();
    };
    insert("at-boundary", cutoff);
    insert("older", cutoff - 1);
    insert("fresh", NOW);

    expect(sweepOldAuditEntries(db, NOW)).toBe(1);
    expect(
      db
        .select()
        .from(auditEntries)
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(["at-boundary", "fresh"]);
  });
});

describe("retention scheduler", () => {
  class FakeTimers implements RetentionTimers {
    readonly entries: Array<{
      readonly callback: () => void;
      readonly intervalMs: number;
      active: boolean;
    }> = [];

    setInterval(callback: () => void, intervalMs: number): unknown {
      const entry = { callback, intervalMs, active: true };
      this.entries.push(entry);
      return entry;
    }

    clearInterval(handle: unknown): void {
      (handle as { active: boolean }).active = false;
    }
  }

  test("registers the design §4.4 intervals, sweeps with the injected clock and stops every timer", () => {
    const temp = database();
    const db = temp.handle.db;
    seedUser();
    seedSession("expired-old", {
      expiresAt: NOW - SESSION_RETENTION_MS - 1,
    });
    db.insert(oauthStates)
      .values({
        state: "expired-state",
        codeVerifier: "verifier",
        returnTo: null,
        createdAt: new Date(NOW - 60_000),
        expiresAt: new Date(NOW - OAUTH_STATE_RETENTION_MS - 1),
      })
      .run();

    const timers = new FakeTimers();
    const scheduler = startRetentionSweeps(db, {
      now: () => NOW,
      timers,
      logger: silentLogger,
    });

    expect(timers.entries.map((entry) => entry.intervalMs)).toEqual([
      OAUTH_STATE_SWEEP_INTERVAL_MS,
      HOURLY_SWEEP_INTERVAL_MS,
      HOURLY_SWEEP_INTERVAL_MS,
      DAILY_SWEEP_INTERVAL_MS,
    ]);

    for (const entry of timers.entries) {
      entry.callback();
    }

    expect(db.select().from(oauthStates).all()).toHaveLength(0);
    expect(db.select().from(sessions).all()).toHaveLength(0);

    scheduler.stop();
    expect(timers.entries.every((entry) => !entry.active)).toBe(true);

    // stop() is idempotent.
    scheduler.stop();
  });

  test("runs the idle-room sweep as an async job, skips an overlapping tick and cancels it", async () => {
    const db = database().handle.db;
    const runs: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const flush = async (): Promise<void> => {
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    };

    const timers = new FakeTimers();
    const scheduler = startRetentionSweeps(db, {
      now: () => NOW,
      timers,
      logger: silentLogger,
      asyncJobs: [
        {
          name: "rooms.idle",
          intervalMs: ROOM_IDLE_SWEEP_INTERVAL_MS,
          run: async (now) => {
            runs.push(now);
            await gate;
            return 2;
          },
        },
      ],
    });

    expect(timers.entries.map((entry) => entry.intervalMs)).toEqual([
      OAUTH_STATE_SWEEP_INTERVAL_MS,
      HOURLY_SWEEP_INTERVAL_MS,
      HOURLY_SWEEP_INTERVAL_MS,
      DAILY_SWEEP_INTERVAL_MS,
      ROOM_IDLE_SWEEP_INTERVAL_MS,
    ]);
    const asyncEntry = timers.entries[4];
    if (asyncEntry === undefined) {
      throw new Error("the async job interval must be registered");
    }

    asyncEntry.callback();
    asyncEntry.callback();
    await flush();
    expect(runs).toEqual([NOW]);

    release();
    await flush();

    asyncEntry.callback();
    await flush();
    expect(runs).toEqual([NOW, NOW]);

    scheduler.stop();
    expect(timers.entries.every((entry) => !entry.active)).toBe(true);
  });
});
