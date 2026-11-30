import { describe, expect, test } from "bun:test";
import { auditEntries, sessions, users } from "../src/db/schema";
import {
  allow,
  disallow,
  createHarness,
  finishLogin,
  getWithSession,
  hashEmail,
  login,
  startLogin,
} from "./support/auth";

describe("login edge cases", () => {
  test("a non-allowlisted email creates neither a user nor a session, only a hashed denial audit", async () => {
    const h = createHarness();
    try {
      const result = await login(h, "Stranger@Example.com");
      expect(result.response.status).toBe(302);
      expect(result.response.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=not_allowed`,
      );
      expect(result.sessionCookie).toBeNull();
      expect(h.db.select().from(users).all()).toHaveLength(0);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);

      const audit = h.db.select().from(auditEntries).all();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorUserId: null,
        action: "auth.denied",
        targetType: "email",
      });
      expect(audit[0]?.targetId).toBe(hashEmail("Stranger@Example.com"));
      expect(audit[0]?.targetId).not.toContain("stranger");
      expect(audit[0]?.meta).toEqual({ reason: "not_allowed" });
      expect(JSON.stringify(audit)).not.toContain("Stranger@Example.com");
    } finally {
      h.cleanup();
    }
  });

  test("a different Google sub cannot take over an existing email", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const victim = await login(h, "rider@example.com", {
        sub: "sub-victim",
      });
      expect(victim.cookie).not.toBeNull();

      const takeover = await login(h, "rider@example.com", {
        sub: "sub-attacker",
      });
      expect(takeover.response.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=not_allowed`,
      );
      expect(takeover.sessionCookie).toBeNull();

      const rows = h.db.select().from(users).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.googleSub).toBe("sub-victim");
      expect(rows[0]?.email).toBe("rider@example.com");
      expect(h.db.select().from(sessions).all()).toHaveLength(1);
      expect(h.revocation.targets).toHaveLength(0);

      // The legitimate owner keeps working and the attack left no audit row
      // (the conflict is a log event, not an administrative action).
      const me = await getWithSession(h, "/me", victim.cookie);
      expect(me.status).toBe(200);
      expect(h.db.select().from(auditEntries).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("a known sub whose changed email is owned by another user is refused without merging", async () => {
    const h = createHarness();
    try {
      allow(h, "first@example.com");
      allow(h, "second@example.com");
      await login(h, "first@example.com", { sub: "sub-first" });
      const second = await login(h, "second@example.com", {
        sub: "sub-second",
      });
      expect(second.cookie).not.toBeNull();

      // sub-second now presents sub-first's email.
      const collision = await login(h, "first@example.com", {
        sub: "sub-second",
      });
      expect(collision.response.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=not_allowed`,
      );
      expect(collision.sessionCookie).toBeNull();

      const owners = h.db
        .select({ email: users.email, sub: users.googleSub })
        .from(users)
        .all()
        .sort((left, right) => left.email.localeCompare(right.email));
      expect(owners).toEqual([
        { email: "first@example.com", sub: "sub-first" },
        { email: "second@example.com", sub: "sub-second" },
      ]);
      // The existing sessions of both accounts survive a refused merge.
      expect(h.db.select().from(sessions).all()).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  test("a known sub changing to an allowlisted free address keeps its sessions", async () => {
    const h = createHarness();
    try {
      allow(h, "old@example.com");
      allow(h, "new@example.com");
      const first = await login(h, "old@example.com", { sub: "sub-1" });
      expect(first.cookie).not.toBeNull();

      const changed = await login(h, "new@example.com", { sub: "sub-1" });
      expect(changed.response.headers.get("location")).toBe(
        `${h.config.appOrigin}/rooms`,
      );
      const rows = h.db.select().from(users).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.email).toBe("new@example.com");
      expect(rows[0]?.googleSub).toBe("sub-1");
      expect(h.db.select().from(sessions).all()).toHaveLength(2);

      // The pre-change cookie now reports the updated profile.
      const me = await getWithSession(h, "/me", first.cookie);
      expect(me.status).toBe(200);
      const body = (await me.json()) as { user: { email: string } };
      expect(body.user.email).toBe("new@example.com");
    } finally {
      h.cleanup();
    }
  });

  test("a changed Google email that is not allowlisted revokes every session", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const first = await login(h, "rider@example.com", { sub: "sub-rider" });
      const second = await login(h, "rider@example.com", { sub: "sub-rider" });
      expect(h.db.select().from(sessions).all()).toHaveLength(2);

      const started = await startLogin(h);
      const changed = await finishLogin(h, started.state, {
        email: "changed@example.com",
        sub: "sub-rider",
      });
      expect(changed.headers.get("location")).toBe(
        `${h.config.appOrigin}/login?error=not_allowed`,
      );
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
      expect(h.db.select().from(users).all()[0]?.email).toBe(
        "changed@example.com",
      );

      expect((await getWithSession(h, "/me", first.cookie)).status).toBe(
        401,
      );
      expect((await getWithSession(h, "/me", second.cookie)).status).toBe(
        401,
      );
    } finally {
      h.cleanup();
    }
  });

  // Design §6.3: the email-change row also requires RemoveParticipant. Sessions
  // die in completeLogin and the callback now calls the revocation hook for the
  // known user id, so an open room ejects the rider immediately.
  test(
    "a changed non-allowlisted email ejects open rooms through the revocation hook",
    async () => {
      const h = createHarness();
      try {
        allow(h, "rider@example.com");
        await login(h, "rider@example.com", { sub: "sub-rider" });
        const user = h.db.select().from(users).all()[0];
        const started = await startLogin(h);
        await finishLogin(h, started.state, {
          email: "changed@example.com",
          sub: "sub-rider",
        });

        expect(h.revocation.targets).toHaveLength(1);
        expect(h.revocation.targets[0]?.userId).toBe(user?.id);
        expect(h.revocation.targets[0]?.email).toBe("changed@example.com");
      } finally {
        h.cleanup();
      }
    },
  );

  test("an email that was removed from the allowlist stops an existing session", async () => {
    const h = createHarness();
    try {
      allow(h, "rider@example.com");
      const result = await login(h, "rider@example.com");
      disallow(h, "rider@example.com");

      const me = await getWithSession(h, "/me", result.cookie);
      expect(me.status).toBe(403);
      expect(h.db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
