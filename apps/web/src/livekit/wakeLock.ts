/**
 * Best-effort screen wake lock (design §8.5, §8.6).
 *
 * Chrome Android supports `navigator.wakeLock`; Firefox Android does not, and
 * a PWA cannot hold a foreground service. The in-call screen therefore shows
 * an explicit screen-off warning instead of pretending either exists.
 */

export function isWakeLockSupported(): boolean {
  return typeof navigator !== "undefined" && "wakeLock" in navigator;
}

export class ScreenWakeLockKeeper {
  private sentinel: WakeLockSentinel | null = null;
  private active = false;

  start(): void {
    if (this.active) {
      return;
    }
    this.active = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    void this.acquire();
  }

  async stop(): Promise<void> {
    this.active = false;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    await this.release();
  }

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") {
      void this.acquire();
    }
  };

  private async acquire(): Promise<void> {
    if (!this.active || this.sentinel !== null || !isWakeLockSupported()) {
      return;
    }
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      this.sentinel = sentinel;
      sentinel.addEventListener("release", () => {
        this.sentinel = null;
      });
    } catch {
      // Denied or unsupported: the UI's explicit warning covers it.
    }
  }

  private async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (sentinel !== null) {
      await sentinel.release().catch(() => undefined);
    }
  }
}
