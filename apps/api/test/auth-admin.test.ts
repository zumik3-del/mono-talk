import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AdminAllowlistEntry, ApiErrorBody } from "@mono-talk/shared";
import { auditEntries, sessions, users } from "../src/db/schema";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  disallow,
  errorCode,
  getWithSession,
  login,
  mutate,
  type Harness,
} from "./support/auth";

interface SignedIn {
  readonly admin: string;
  readonly member: string;
  readonly memberId: string;
}

async function signInBoth(h: Harness): Promise<SignedIn> {
  allow(h, "rider@example.com");
  const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
  const member = await login(h, "rider@example.com", { sub: "sub-rider" });
  if (admin.cookie === null || member.cookie === null) {
    throw new Error("both logins must succeed");
  }
  const memberId =
    h.db
      .select()
      .from(users)
      .all()
      .find((row) => row.email === "rider@example.com")?.id ?? "";
  return { admin: admin.cookie, member: member.cookie, memberId };
}

function audits(h: Harness): Array<{ action: string }> {
  return h.db.select().from(auditEntries).all();
}

describe("admin authorization matrix", () => {
  test("a member gets FORBIDDEN on every admin route without side effects", async () => {
    const h = createHarness();
    try {
      const { member, memberId } = await signInBoth(h);
      const before = {
        audits: h.db.select().from(auditEntries).all().length,
        sessions: h.db.select().from(sessions).all().length,
      };

      const reads = ["/admin/allowlist", "/admin/users"];
      for (const path of reads) {
        const response = await getWithSession(h, path, member);
        expect(response.status).toBe(403);
        expect(await errorCode(response)).toBe("FORBIDDEN");
      }

      const mutations: Array<{ path: string; method: string; body?: unknown }> =
        [
          {
            path: "/admin/allowlist",
            method: "POST",
            body: { email: "friend@example.com" },
          },
          {
            path: "/admin/allowlist/admin%40example.com",
            method: "DELETE",
          },
          { path: `/admin/users/${memberId}/revoke`, method: "POST" },
        ];
      for (const route of mutations) {
        const response = await mutate(h, route.path, {
          method: route.method,
          cookie: member,
          ...(route.body === undefined ? {} : { body: route.body }),
        });
        expect(response.status).toBe(403);
        expect(await errorCode(response)).toBe("FORBIDDEN");
      }

      // The member's own session and the bootstrap row are untouched.
      expect(h.db.select().from(sessions).all()).toHaveLength(
        before.sessions,
      );
      expect(audits(h)).toHaveLength(before.audits);
      expect(h.revocation.targets).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("anonymous callers get UNAUTHENTICATED on admin routes", async () => {
    const h = createHarness();
    try {
      const read = await getWithSession(h, "/admin/users", null);
      expect(read.status).toBe(401);
      expect(await errorCode(read)).toBe("UNAUTHENTICATED");

      const write = await mutate(h, "/admin/allowlist", {
        method: "POST",
        body: { email: "friend@example.com" },
      });
      expect(write.status).toBe(401);
      expect(await errorCode(write)).toBe("UNAUTHENTICATED");
    } finally {
      h.cleanup();
    }
  });

  test("an admin sees the matrix's allowed surface", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const allowlist = await getWithSession(h, "/admin/allowlist", admin);
      expect(allowlist.status).toBe(200);
      const usersList = await getWithSession(h, "/admin/users", admin);
      expect(usersList.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });
});

describe("allowlist administration", () => {
  test("add normalizes the email and writes exactly one audit row", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const adminId =
        h.db
          .select()
          .from(users)
          .all()
          .find((row) => row.email === ADMIN_EMAIL)?.id ?? "";

      const response = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "  New.Rider@Example.COM ", note: "friend" },
      });
      expect(response.status).toBe(201);
      const entry = (await response.json()) as AdminAllowlistEntry;
      expect(entry.email).toBe("new.rider@example.com");
      expect(entry.source).toBe("admin");
      expect(entry.addedBy?.id).toBe(adminId);
      expect(entry.userId).toBeNull();
      expect(entry.lastLoginAt).toBeNull();

      const rows = audits(h);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action).toBe("allowlist.add");

      const duplicate = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "new.rider@example.com" },
      });
      expect(duplicate.status).toBe(409);
      expect(await errorCode(duplicate)).toBe("CONFLICT");
      expect(audits(h)).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("an invalid email is a validation error and creates no audit row", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const response = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "not-an-email" },
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("VALIDATION_FAILED");
      expect(audits(h)).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("ADMIN_EMAIL cannot be removed from the allowlist", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      for (const email of [ADMIN_EMAIL, "ADMIN@Example.com"]) {
        const response = await mutate(
          h,
          `/admin/allowlist/${encodeURIComponent(email)}`,
          { method: "DELETE", cookie: admin },
        );
        expect(response.status).toBe(403);
        const body = (await response.json()) as ApiErrorBody;
        expect(body.error.code).toBe("FORBIDDEN");
        expect(body.error.details?.[0]?.message).toBe("CANNOT_REMOVE_ADMIN");
      }

      expect(
        h.db
          .select()
          .from(users)
          .all()
          .some((row) => row.email === ADMIN_EMAIL),
      ).toBe(true);
      // The bootstrap allowlist row is still there; a refused removal is not audited.
      expect(audits(h)).toHaveLength(0);
      expect(h.revocation.targets).toHaveLength(0);
      // The admin session survives its own refused self-removal.
      expect((await getWithSession(h, "/me", admin)).status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  test("removing an allowlisted user deletes sessions, revokes live media and audits once", async () => {
    const h = createHarness();
    try {
      const { admin, memberId } = await signInBoth(h);
      // A second device for the same rider.
      const second = await login(h, "rider@example.com", { sub: "sub-rider" });
      expect(h.db.select().from(sessions).all()).toHaveLength(3);

      const removed = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: admin },
      );
      expect(removed.status).toBe(204);
      expect(
        h.db
          .select()
          .from(sessions)
          .all()
          .filter((row) => row.userId === memberId),
      ).toHaveLength(0);
      expect(h.revocation.targets).toEqual([
        { userId: memberId, email: "rider@example.com" },
      ]);

      const rows = audits(h);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action).toBe("allowlist.remove");

      const meta = h.db.select().from(auditEntries).all()[0]?.meta;
      expect(meta).toMatchObject({
        userId: memberId,
        sessionsDeleted: 2,
      });

      // The second device's cookie is dead: the row was deleted, so 401.
      expect((await getWithSession(h, "/me", second.cookie)).status).toBe(
        401,
      );

      // Repeating the removal is a 404 and adds no second audit row.
      const repeat = await mutate(
        h,
        "/admin/allowlist/rider%40example.com",
        { method: "DELETE", cookie: admin },
      );
      expect(repeat.status).toBe(404);
      expect(await errorCode(repeat)).toBe("NOT_FOUND");
      expect(audits(h)).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  test("removing an allowlisted email without a user row audits once and does not invoke revocation", async () => {
    const h = createHarness();
    try {
      allow(h, "future@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const removed = await mutate(
        h,
        "/admin/allowlist/future%40example.com",
        { method: "DELETE", cookie: admin.cookie },
      );
      expect(removed.status).toBe(204);
      expect(h.revocation.targets).toHaveLength(0);
      const rows = audits(h);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action).toBe("allowlist.remove");
      expect(h.db.select().from(auditEntries).all()[0]?.meta).toMatchObject({
        userId: null,
        sessionsDeleted: 0,
      });
    } finally {
      h.cleanup();
    }
  });

  test("removing a non-allowlisted email is 404 with no audit row", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const response = await mutate(
        h,
        "/admin/allowlist/nobody%40example.com",
        { method: "DELETE", cookie: admin },
      );
      expect(response.status).toBe(404);
      expect(audits(h)).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("GET /admin/allowlist links allowlist rows to users", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const response = await getWithSession(h, "/admin/allowlist", admin);
      const entries = (await response.json()) as AdminAllowlistEntry[];
      const bootstrap = entries.find((entry) => entry.email === ADMIN_EMAIL);
      expect(bootstrap?.source).toBe("bootstrap");
      expect(bootstrap?.addedBy).toBeNull();
      expect(bootstrap?.userId).not.toBeNull();
      expect(bootstrap?.lastLoginAt).not.toBeNull();

      const rider = entries.find(
        (entry) => entry.email === "rider@example.com",
      );
      expect(rider?.source).toBe("admin");
      expect(rider?.addedBy).toBeNull();
      expect(rider?.userId).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

describe("user administration", () => {
  test("revoke deletes every session of the target and audits once", async () => {
    const h = createHarness();
    try {
      const { admin, member, memberId } = await signInBoth(h);
      const second = await login(h, "rider@example.com", { sub: "sub-rider" });

      const revoked = await mutate(
        h,
        `/admin/users/${encodeURIComponent(memberId)}/revoke`,
        { method: "POST", cookie: admin },
      );
      expect(revoked.status).toBe(204);
      expect(
        h.db
          .select()
          .from(sessions)
          .all()
          .filter((row) => row.userId === memberId),
      ).toHaveLength(0);
      expect(h.revocation.targets).toEqual([
        { userId: memberId, email: "rider@example.com" },
      ]);

      const rows = h.db.select().from(auditEntries).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "user.revoke",
        targetType: "user",
        targetId: memberId,
      });
      expect(rows[0]?.meta).toMatchObject({ sessionsDeleted: 2 });

      expect((await getWithSession(h, "/me", member)).status).toBe(401);
      expect((await getWithSession(h, "/me", second.cookie)).status).toBe(
        401,
      );
    } finally {
      h.cleanup();
    }
  });

  test("revoking an unknown user is 404 with no audit row", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      const response = await mutate(h, "/admin/users/no-such-user/revoke", {
        method: "POST",
        cookie: admin,
      });
      expect(response.status).toBe(404);
      expect(audits(h)).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("GET /admin/users counts only live sessions", async () => {
    const h = createHarness();
    try {
      const { admin, memberId } = await signInBoth(h);
      await login(h, "rider@example.com", { sub: "sub-rider" });
      const riderSessions = h.db
        .select()
        .from(sessions)
        .all()
        .filter((row) => row.userId === memberId);
      expect(riderSessions).toHaveLength(2);
      // One revoked, one expired: neither counts.
      h.db
        .update(sessions)
        .set({ revokedAt: new Date(h.clock.now()) })
        .where(eq(sessions.id, riderSessions[0]?.id ?? ""))
        .run();
      h.db
        .update(sessions)
        .set({ expiresAt: new Date(h.clock.now() - 1) })
        .where(eq(sessions.id, riderSessions[1]?.id ?? ""))
        .run();

      const response = await getWithSession(h, "/admin/users", admin);
      const body = (await response.json()) as Array<{
        id: string;
        email: string;
        isAdmin: boolean;
        sessionCount: number;
      }>;
      const rider = body.find((entry) => entry.email === "rider@example.com");
      expect(rider?.sessionCount).toBe(0);
      const adminEntry = body.find((entry) => entry.email === ADMIN_EMAIL);
      expect(adminEntry?.isAdmin).toBe(true);
      expect(adminEntry?.sessionCount).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("re-adding a removed email audits exactly once", async () => {
    const h = createHarness();
    try {
      const { admin } = await signInBoth(h);
      disallow(h, "rider@example.com");
      const added = await mutate(h, "/admin/allowlist", {
        method: "POST",
        cookie: admin,
        body: { email: "rider@example.com" },
      });
      expect(added.status).toBe(201);
      expect(
        h.db.select().from(auditEntries).all().filter(
          (row) => row.action === "allowlist.add",
        ),
      ).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });
});
