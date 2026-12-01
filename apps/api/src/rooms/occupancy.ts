/**
 * In-memory LiveKit occupancy cache (design §5.4, §7.5).
 *
 * Presence is LiveKit's; the database has no presence table. The list endpoint
 * reads this cache (5 s TTL) and the webhook keeps it honest by adjusting or
 * dropping entries. A missing entry means "unknown" and is refreshed from
 * LiveKit on the next read.
 */
interface Entry {
  count: number;
  refreshedAt: number;
}

export class OccupancyCache {
  private readonly entries = new Map<string, Entry>();

  /** Returns the cached count when fresher than `maxAgeMs`, else null. */
  peek(roomId: string, now: number, maxAgeMs: number): number | null {
    const entry = this.entries.get(roomId);
    if (entry === undefined || now - entry.refreshedAt > maxAgeMs) {
      return null;
    }
    return entry.count;
  }

  /** Stores a count read from LiveKit. */
  set(roomId: string, count: number, now: number): void {
    this.entries.set(roomId, { count: Math.max(0, count), refreshedAt: now });
  }

  /**
   * Applies a webhook delta when a fresh entry exists; otherwise leaves the
   * entry absent so the next read re-lists participants.
   *
   * Rule: an adjustment never extends the TTL. `refreshedAt` keeps the time of
   * the LiveKit snapshot that produced the count, because only a fresh
   * `listParticipants` read may reset the staleness clock. A webhook delta
   * changes the count, not the age of the snapshot, so an entry `peek` already
   * treats as expired stays expired (and is not resurrected) until the next
   * `set`. The `now` argument is intentionally ignored.
   */
  adjust(roomId: string, delta: number, _now: number): void {
    const entry = this.entries.get(roomId);
    if (entry === undefined) {
      return;
    }
    this.entries.set(roomId, {
      count: Math.max(0, entry.count + delta),
      refreshedAt: entry.refreshedAt,
    });
  }

  delete(roomId: string): void {
    this.entries.delete(roomId);
  }
}
