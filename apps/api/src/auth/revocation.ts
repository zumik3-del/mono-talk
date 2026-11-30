/**
 * Revocation hook for live media (design §3.4).
 *
 * The durable lever is the allowlist; the session and per-request layers die
 * immediately, but a LiveKit JWT cannot be revoked. The rooms task (#2782)
 * supplies a `RevocationHook` that calls `RoomService.RemoveParticipant` for
 * every open room. Until then the default is a no-op and revocation still
 * deletes sessions and writes the audit row.
 */
export interface RevocationTarget {
  readonly userId: string;
  readonly email: string;
}

export interface RevocationHook {
  /**
   * Best-effort ejection from open rooms. Must not throw on an upstream
   * failure; the caller audits a warning and continues.
   */
  revoke(target: RevocationTarget): Promise<void>;
}

export const noopRevocationHook: RevocationHook = {
  async revoke(): Promise<void> {
    // Intentionally empty until LiveKit is wired (#2782).
  },
};
