import { describe, expect, test } from "bun:test";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  AdminAllowlistEntrySchema,
  AdminUserEntrySchema,
  ApiErrorBodySchema,
  AuthMethodsResponseSchema,
  JoinResponseSchema,
  MeResponseSchema,
  RoomDetailSchema,
  RoomMemberSummarySchema,
  RoomSummarySchema,
} from "@mono-talk/shared";
import {
  ADMIN_EMAIL,
  allow,
  createHarness,
  getWithSession,
  login,
  mutate,
} from "./support/auth";
import { FakeLiveKit, joinAs } from "./support/rooms";

/**
 * Contract test against the real routes.
 *
 * `shared-contract.test.ts` proves the TypeBox schemas accept hand-written
 * fixtures; this suite boots the production `createApp` in-process and feeds
 * every response the web consumes into its shared schema. A handler that
 * drifts from the contract fails here even when the fixtures still pass.
 */
async function expectContract(
  schema: TSchema,
  response: Response,
  expectedStatus = 200,
): Promise<unknown> {
  expect(response.status).toBe(expectedStatus);
  const body: unknown = await response.json();
  const errors = [...Value.Errors(schema, body)].map((error) => ({
    path: error.path,
    message: error.message,
  }));
  expect(errors).toEqual([]);
  expect(Value.Check(schema, body)).toBe(true);
  return body;
}

describe("API responses match the shared contract", () => {
  test("login methods, session and admin surfaces", async () => {
    const h = createHarness({ rooms: { livekit: new FakeLiveKit() } });
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const member = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (admin.cookie === null || member.cookie === null) {
        throw new Error("both logins must succeed");
      }

      await expectContract(
        AuthMethodsResponseSchema,
        await getWithSession(h, "/auth/methods", null),
      );
      await expectContract(
        MeResponseSchema,
        await getWithSession(h, "/me", member.cookie),
      );
      await expectContract(
        Type.Array(AdminAllowlistEntrySchema),
        await getWithSession(h, "/admin/allowlist", admin.cookie),
      );
      await expectContract(
        AdminAllowlistEntrySchema,
        await mutate(h, "/admin/allowlist", {
          method: "POST",
          cookie: admin.cookie,
          body: { email: "friend@example.com" },
        }),
        201,
      );
      await expectContract(
        Type.Array(AdminUserEntrySchema),
        await getWithSession(h, "/admin/users", admin.cookie),
      );
    } finally {
      h.cleanup();
    }
  });

  test("room create, list, detail, join, roster and the error envelope", async () => {
    const h = createHarness({ rooms: { livekit: new FakeLiveKit() } });
    try {
      allow(h, "rider@example.com");
      const admin = await login(h, ADMIN_EMAIL, { sub: "sub-admin" });
      const member = await login(h, "rider@example.com", { sub: "sub-rider" });
      if (admin.cookie === null || member.cookie === null) {
        throw new Error("both logins must succeed");
      }

      const created = (await expectContract(
        RoomSummarySchema,
        await mutate(h, "/rooms", {
          method: "POST",
          cookie: admin.cookie,
          body: { name: "Sunday ride" },
        }),
        201,
      )) as { id: string };

      await expectContract(
        RoomSummarySchema,
        await mutate(h, `/rooms/${created.id}`, {
          method: "PATCH",
          cookie: admin.cookie,
          body: { name: "Renamed ride" },
        }),
      );
      await expectContract(
        Type.Array(RoomSummarySchema),
        await getWithSession(h, "/rooms", admin.cookie),
      );
      await expectContract(
        RoomDetailSchema,
        await getWithSession(h, `/rooms/${created.id}`, member.cookie),
      );
      await expectContract(
        JoinResponseSchema,
        await joinAs(h, member.cookie, created.id),
      );
      await expectContract(
        Type.Array(RoomMemberSummarySchema),
        await getWithSession(h, `/rooms/${created.id}/members`, member.cookie),
      );
      await expectContract(
        ApiErrorBodySchema,
        await getWithSession(h, "/rooms/does-not-exist", member.cookie),
        404,
      );
    } finally {
      h.cleanup();
    }
  });
});
