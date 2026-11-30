import type { Clock } from "./clock";

export interface RateLimitRule {
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  /** Whole seconds until the window resets; 0 when allowed. */
  readonly retryAfterSeconds: number;
}

interface Bucket {
  windowStart: number;
  count: number;
}

/** Buckets older than this are dropped during a sweep (design §11.3). */
const SWEEP_AFTER_MS = 5 * 60 * 1_000;

/**
 * Fixed-window in-memory rate limiter (design §11.3).
 *
 * One process, one API instance, so a `Map` is the whole store; no Redis. The
 * key is `scope \0 subject`, which lets one limiter serve IP- and user-scoped
 * rules without collisions.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly clock: Clock) {}

  /** Records one hit and reports whether the subject is still under the limit. */
  hit(scope: string, subject: string, rule: RateLimitRule): RateLimitResult {
    const now = this.clock.now();
    const key = `${scope}\u0000${subject}`;
    const bucket = this.buckets.get(key);

    if (bucket === undefined || now - bucket.windowStart >= rule.windowMs) {
      this.buckets.set(key, { windowStart: now, count: 1 });
      this.sweep(now);
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (bucket.count >= rule.limit) {
      const remainingMs = rule.windowMs - (now - bucket.windowStart);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1_000)),
      };
    }

    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drops stale buckets so a long-lived process does not grow unbounded. */
  private sweep(now: number): void {
    if (this.buckets.size < 1_000) {
      return;
    }
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStart > SWEEP_AFTER_MS) {
        this.buckets.delete(key);
      }
    }
  }
}
