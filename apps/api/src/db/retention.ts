import { and, isNotNull, lt, or } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { silentLogger, type Logger } from "../logging";
import {
  auditEntries,
  oauthStates,
  sessions,
  webhookEvents,
} from "./schema";
import type * as schema from "./schema";

/**
 * In-process retention sweeps (design §4.4).
 *
 * Every sweep is one parameterised `DELETE`; the scheduler is the only owner of
 * wall-clock time and timers, so tests exercise the sweep functions directly
 * and the server entrypoint is the only caller of `startRetentionSweeps`.
 */

const MINUTE_MS = 60 * 1_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** `oauth_states` rows are kept 10 minutes past their expiry. */
export const OAUTH_STATE_RETENTION_MS = 10 * MINUTE_MS;
/** `oauth_states` are swept every 5 minutes. */
export const OAUTH_STATE_SWEEP_INTERVAL_MS = 5 * MINUTE_MS;
/** Expired or revoked sessions are kept 7 days before deletion. */
export const SESSION_RETENTION_MS = 7 * DAY_MS;
/** Processed webhook ids are kept 24 hours for retry deduplication. */
export const WEBHOOK_EVENT_RETENTION_MS = 24 * HOUR_MS;
/** Audit rows are kept 90 days. */
export const AUDIT_ENTRY_RETENTION_MS = 90 * DAY_MS;
/** Sessions, webhook events and the rest run hourly. */
export const HOURLY_SWEEP_INTERVAL_MS = HOUR_MS;
/** Audit entries run daily. */
export const DAILY_SWEEP_INTERVAL_MS = DAY_MS;

type Database = BunSQLiteDatabase<typeof schema>;

/** Deletes `oauth_states` whose expiry is older than the retention window. */
export function sweepExpiredOAuthStates(db: Database, now: number): number {
  return db
    .delete(oauthStates)
    .where(lt(oauthStates.expiresAt, new Date(now - OAUTH_STATE_RETENTION_MS)))
    .returning({ state: oauthStates.state })
    .all().length;
}

/**
 * Deletes sessions that expired or were revoked more than 7 days ago.
 *
 * A session is stale when its sliding expiry has passed, or when it was revoked
 * and that revocation is older than the window. The strict `<` keeps the row
 * exactly at the boundary.
 */
export function sweepStaleSessions(db: Database, now: number): number {
  const cutoff = new Date(now - SESSION_RETENTION_MS);
  return db
    .delete(sessions)
    .where(
      or(
        lt(sessions.expiresAt, cutoff),
        and(
          isNotNull(sessions.revokedAt),
          lt(sessions.revokedAt, cutoff),
        ),
      ),
    )
    .returning({ id: sessions.id })
    .all().length;
}

/** Deletes `webhook_events` received more than 24 hours ago. */
export function sweepOldWebhookEvents(db: Database, now: number): number {
  return db
    .delete(webhookEvents)
    .where(
      lt(webhookEvents.receivedAt, new Date(now - WEBHOOK_EVENT_RETENTION_MS)),
    )
    .returning({ eventId: webhookEvents.eventId })
    .all().length;
}

/** Deletes `audit_entries` older than 90 days. */
export function sweepOldAuditEntries(db: Database, now: number): number {
  return db
    .delete(auditEntries)
    .where(
      lt(auditEntries.createdAt, new Date(now - AUDIT_ENTRY_RETENTION_MS)),
    )
    .returning({ id: auditEntries.id })
    .all().length;
}

/** Minimal timer surface so tests can drive the scheduler without waiting. */
export interface RetentionTimers {
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

const systemTimers: RetentionTimers = {
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface RetentionAsyncJob {
  readonly name: string;
  readonly intervalMs: number;
  readonly run: (now: number) => Promise<number>;
}

export interface RetentionSchedulerOptions {
  /** Injected clock; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Injected timers; defaults to the global interval functions. */
  readonly timers?: RetentionTimers;
  /** Injected logger; defaults to a level-filtered JSON logger. */
  readonly logger?: Logger;
  readonly asyncJobs?: readonly RetentionAsyncJob[];
}

export interface RetentionScheduler {
  /** Cancels every sweep; safe to call more than once. */
  stop(): void;
}

interface RetentionJob {
  readonly table: string;
  readonly intervalMs: number;
  readonly sweep: (db: Database, now: number) => number;
}

const JOBS: readonly RetentionJob[] = [
  {
    table: "oauth_states",
    intervalMs: OAUTH_STATE_SWEEP_INTERVAL_MS,
    sweep: sweepExpiredOAuthStates,
  },
  {
    table: "sessions",
    intervalMs: HOURLY_SWEEP_INTERVAL_MS,
    sweep: sweepStaleSessions,
  },
  {
    table: "webhook_events",
    intervalMs: HOURLY_SWEEP_INTERVAL_MS,
    sweep: sweepOldWebhookEvents,
  },
  {
    table: "audit_entries",
    intervalMs: DAILY_SWEEP_INTERVAL_MS,
    sweep: sweepOldAuditEntries,
  },
];

/**
 * Starts the interval-driven retention sweeps.
 *
 * Called by the server entrypoint after the port is bound and stopped during
 * graceful shutdown. `createApp` never starts it, so no test can trigger a
 * background delete.
 */
export function startRetentionSweeps(
  db: Database,
  options: RetentionSchedulerOptions = {},
): RetentionScheduler {
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? systemTimers;
  const logger = options.logger ?? silentLogger;
  let stopped = false;

  const handles = JOBS.map((job) =>
    timers.setInterval(() => {
      try {
        const deleted = job.sweep(db, now());
        if (deleted > 0) {
          logger.info("retention.sweep", {
            table: job.table,
            deleted,
          });
        }
      } catch (error) {
        logger.error("retention.sweep_failed", {
          table: job.table,
          error,
        });
      }
    }, job.intervalMs),
  );

  const asyncHandles = (options.asyncJobs ?? []).map((job) => {
    let inFlight = false;
    return timers.setInterval(() => {
      if (inFlight) {
        return;
      }
      inFlight = true;
      void Promise.resolve()
        .then(() => job.run(now()))
        .then((processed) => {
          if (processed > 0) {
            logger.info("retention.sweep", {
              job: job.name,
              processed,
            });
          }
        })
        .catch((error) => {
          logger.error("retention.sweep_failed", {
            job: job.name,
            error,
          });
        })
        .finally(() => {
          inFlight = false;
        });
    }, job.intervalMs);
  });

  return {
    stop: () => {
      if (stopped) {
        return;
      }
      stopped = true;
      for (const handle of [...handles, ...asyncHandles]) {
        timers.clearInterval(handle);
      }
    },
  };
}
