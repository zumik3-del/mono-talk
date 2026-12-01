import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { RoomSummary } from "@mono-talk/shared";

const WEB_ROOT = join(import.meta.dir, "..");

const PROBE = `
const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({
    url: String(url),
    method: init?.method ?? null,
    body: typeof init?.body === "string" ? init.body : null,
  });
  return new Response(
    JSON.stringify({ id: "room/1 main", name: "Night ride" }),
    { headers: { "content-type": "application/json" } },
  );
};
const { renameRoom } = await import("./src/api/rooms.ts");
const updated = await renameRoom("room/1 main", "Night ride");
console.log(JSON.stringify({ calls, updated }));
`;

interface RenameProbe {
  readonly calls: Array<{
    readonly url: string;
    readonly method: string | null;
    readonly body: string | null;
  }>;
  readonly updated: RoomSummary;
}

describe("rooms client", () => {
  test("renameRoom PATCHes the encoded room id with the new name", () => {
    const result = Bun.spawnSync({
      cmd: ["bun", "-e", PROBE],
      cwd: WEB_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });

    expect(result.exitCode ?? -1).toBe(0);
    const probe = JSON.parse(
      result.stdout.toString().trim(),
    ) as RenameProbe;

    expect(probe.calls).toEqual([
      {
        url: "/api/rooms/room%2F1%20main",
        method: "PATCH",
        body: JSON.stringify({ name: "Night ride" }),
      },
    ]);
    expect(probe.updated.name).toBe("Night ride");
  });
});
