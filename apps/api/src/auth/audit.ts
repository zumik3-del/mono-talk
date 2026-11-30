import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { auditEntries } from "../db/schema";
import type * as schema from "../db/schema";
import { uuidv7 } from "./crypto";

/** The subset of the drizzle client an audit insert needs; works for `tx`. */
export type AuditWriter = Pick<
  BunSQLiteDatabase<typeof schema>,
  "insert"
>;

export interface AuditInput {
  readonly actorUserId: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly meta: Record<string, unknown> | null;
  readonly now: number;
}

/**
 * Writes an audit row inside the caller's transaction (invariant I8).
 *
 * Callers must not use this for a best-effort side effect: the audit row and
 * the effect it records share one transaction.
 */
export function writeAudit(writer: AuditWriter, input: AuditInput): void {
  writer
    .insert(auditEntries)
    .values({
      id: uuidv7(input.now),
      actorUserId: input.actorUserId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      meta: input.meta,
      createdAt: new Date(input.now),
    })
    .run();
}
