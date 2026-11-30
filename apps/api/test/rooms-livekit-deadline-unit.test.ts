import { describe, expect, test } from "bun:test";
import {
  LiveKitTimeoutError,
  withLiveKitDeadlines,
  type LiveKitService,
  type MintTokenInput,
} from "../src/rooms/livekit";
import { FakeLiveKit } from "./support/rooms";

/**
 * Per-call deadline used by the bounds tests: small enough for a fast suite,
 * still far above a healthy in-process call.
 */
const TEST_DEADLINE_MS = 25;

function neverSettles(): Promise<never> {
  return new Promise<never>(() => {});
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** LiveKit fake whose every method never settles. */
class HangingService implements LiveKitService {
  createRoom(): Promise<void> {
    return neverSettles();
  }
  deleteRoom(): Promise<void> {
    return neverSettles();
  }
  listParticipants(): Promise<[]> {
    return neverSettles();
  }
  removeParticipant(): Promise<void> {
    return neverSettles();
  }
  mintToken(_input: MintTokenInput): Promise<never> {
    return neverSettles();
  }
}

describe("withLiveKitDeadlines", () => {
  const calls: ReadonlyArray<{
    readonly name: string;
    readonly operation: string;
    readonly invoke: (service: LiveKitService) => Promise<unknown>;
  }> = [
    {
      name: "createRoom",
      operation: "CreateRoom",
      invoke: (service) => service.createRoom("room-1"),
    },
    {
      name: "deleteRoom",
      operation: "DeleteRoom",
      invoke: (service) => service.deleteRoom("room-1"),
    },
    {
      name: "listParticipants",
      operation: "ListParticipants",
      invoke: (service) => service.listParticipants("room-1"),
    },
    {
      name: "removeParticipant",
      operation: "RemoveParticipant",
      invoke: (service) => service.removeParticipant("room-1", "user-1"),
    },
    {
      name: "mintToken",
      operation: "MintToken",
      invoke: (service) =>
        service.mintToken({
          identity: "user-1",
          roomId: "room-1",
          name: "Rider",
          pictureUrl: null,
          role: "member",
        }),
    },
  ];

  for (const call of calls) {
    test(`bounds ${call.name} with a ${call.operation} deadline`, async () => {
      const bounded = withLiveKitDeadlines(new HangingService(), {
        requestTimeoutMs: TEST_DEADLINE_MS,
        removeParticipantTimeoutMs: TEST_DEADLINE_MS,
        tokenTimeoutMs: TEST_DEADLINE_MS,
      });

      const started = performance.now();
      const error = await call.invoke(bounded).catch((caught: unknown) => caught);
      const elapsed = performance.now() - started;

      expect(error).toBeInstanceOf(LiveKitTimeoutError);
      expect((error as LiveKitTimeoutError).timeoutMs).toBe(TEST_DEADLINE_MS);
      expect((error as Error).message).toBe(
        `${call.operation} timed out after ${TEST_DEADLINE_MS} ms`,
      );
      expect(elapsed).toBeLessThan(1_000);
    });
  }

  test("a healthy call is passed through unchanged", async () => {
    const fake = new FakeLiveKit();
    fake.participants = [{ identity: "a", name: "A", metadata: null }];
    const bounded = withLiveKitDeadlines(fake, {
      requestTimeoutMs: TEST_DEADLINE_MS,
    });

    await bounded.createRoom("room-1");
    expect(await bounded.listParticipants("room-1")).toEqual([
      { identity: "a", name: "A", metadata: null },
    ]);
    await bounded.deleteRoom("room-1");

    expect(fake.created).toEqual(["room-1"]);
    expect(fake.deleted).toEqual(["room-1"]);
    expect(fake.listed).toEqual(["room-1"]);
  });

  test("a non-positive deadline disables the guard for that call", async () => {
    // `withRemoveParticipantDeadline` relies on this escape hatch for the
    // operations it does not bound.
    const slow = new FakeLiveKit();
    slow.listParticipants = async () => {
      await sleep(TEST_DEADLINE_MS * 2);
      return [{ identity: "a", name: "A", metadata: null }];
    };
    const unbounded = withLiveKitDeadlines(slow, { requestTimeoutMs: 0 });

    const participants = await unbounded.listParticipants("room-1");

    expect(participants).toHaveLength(1);
  });
});
