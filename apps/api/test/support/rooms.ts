import { createHash } from "node:crypto";
import { AccessToken } from "livekit-server-sdk";
import {
  LIVEKIT_TOKEN_TTL_MS,
  type JoinResponse,
  type RoomSummary,
} from "@mono-talk/shared";
import { eq } from "drizzle-orm";
import {
  auditEntries,
  roomMembers,
  users,
  webhookEvents,
} from "../../src/db/schema";
import type {
  LiveKitParticipant,
  LiveKitService,
  LiveKitWebhookEvent,
  LiveKitWebhookVerifier,
  MintTokenInput,
  MintedToken,
} from "../../src/rooms/livekit";
import {
  mutate,
  type Harness,
} from "./auth";

/**
 * Rooms/LiveKit test boundary.
 *
 * The production route always runs; only the LiveKit service, the webhook
 * verifier and the revocation hook are replaced. Every fake is in-memory, so
 * the suites never open a socket or need a LiveKit server (design §12.1).
 */

export function liveKitTwirpError(input: {
  code: string;
  status: number;
  message: string;
}): Error {
  return Object.assign(new Error(input.message), {
    code: input.code,
    status: input.status,
  });
}

export function liveKitNotFoundError(roomId: string): Error {
  return liveKitTwirpError({
    code: "not_found",
    status: 404,
    message: `room ${roomId} does not exist`,
  });
}

export class FakeLiveKit implements LiveKitService {
  /** Participants returned by the next `listParticipants` call. */
  participants: LiveKitParticipant[] = [];
  readonly participantsByRoom = new Map<string, LiveKitParticipant[]>();
  readonly failures = new Map<string, Error>();
  readonly created: string[] = [];
  readonly deleted: string[] = [];
  readonly listed: string[] = [];
  readonly removed: Array<{ roomId: string; identity: string }> = [];
  readonly mintInputs: MintTokenInput[] = [];
  /** Replace to delegate to the real AccessToken adapter (token tests). */
  mintTokenOverride: LiveKitService["mintToken"] | null = null;

  async createRoom(roomId: string): Promise<void> {
    this.created.push(roomId);
  }

  async deleteRoom(roomId: string): Promise<void> {
    this.deleted.push(roomId);
  }

  async listParticipants(roomId: string): Promise<LiveKitParticipant[]> {
    this.listed.push(roomId);
    const failure = this.failures.get(roomId);
    if (failure !== undefined) {
      throw failure;
    }
    const participants = this.participantsByRoom.get(roomId) ?? this.participants;
    return participants.map((participant) => ({ ...participant }));
  }

  async removeParticipant(roomId: string, identity: string): Promise<void> {
    this.removed.push({ roomId, identity });
  }

  async mintToken(input: MintTokenInput): Promise<MintedToken> {
    this.mintInputs.push(input);
    if (this.mintTokenOverride !== null) {
      return this.mintTokenOverride(input);
    }
    return {
      token: "fake-livekit-token",
      expiresAt: Date.now() + LIVEKIT_TOKEN_TTL_MS,
    };
  }
}

/**
 * FakeLiveKit whose RemoveParticipant never settles: a hung LiveKit call that
 * only the boundary deadline can end. Wrap it with
 * `withRemoveParticipantDeadline` and a small `timeoutMs` in tests.
 */
export class HangingLiveKit extends FakeLiveKit {
  attempts = 0;

  override removeParticipant(
    roomId: string,
    identity: string,
  ): Promise<void> {
    this.attempts += 1;
    this.removed.push({ roomId, identity });
    return new Promise<void>(() => {});
  }
}

export class FakeWebhookVerifier implements LiveKitWebhookVerifier {
  event: LiveKitWebhookEvent = {
    id: "evt-default",
    type: "track_published",
    roomId: null,
    participantIdentity: null,
    participantCount: null,
  };
  /** When set, only these authorization headers are accepted. */
  accepted: Set<string> | null = null;
  readonly expired = new Set<string>();
  error: Error | null = null;
  readonly calls: Array<{ body: string; authorization: string | null }> = [];

  async verify(
    body: string,
    authorization: string | null,
  ): Promise<LiveKitWebhookEvent> {
    this.calls.push({ body, authorization });
    if (this.error !== null) {
      throw this.error;
    }
    if (this.accepted !== null) {
      if (authorization === null) {
        throw new Error("missing authorization header");
      }
      if (this.expired.has(authorization)) {
        throw new Error("webhook token expired");
      }
      if (!this.accepted.has(authorization)) {
        throw new Error("webhook signature is invalid");
      }
    }
    return this.event;
  }
}

/** Creates a room through the API; throws when the call is not a 201. */
export async function createRoomAs(
  h: Harness,
  cookie: string,
  name = "Ride",
): Promise<RoomSummary> {
  const response = await mutate(h, "/rooms", {
    method: "POST",
    cookie,
    body: { name },
  });
  if (response.status !== 201) {
    throw new Error(`create room failed: ${response.status}`);
  }
  return (await response.json()) as RoomSummary;
}

export function joinAs(
  h: Harness,
  cookie: string,
  roomId: string,
): Promise<Response> {
  return mutate(h, `/rooms/${roomId}/join`, { method: "POST", cookie });
}

export async function joinBody(response: Response): Promise<JoinResponse> {
  return (await response.json()) as JoinResponse;
}

/** Inserts a user row directly; no allowlist row is created. */
export function seedUser(
  h: Harness,
  input: {
    id: string;
    email: string;
    name?: string;
    pictureUrl?: string | null;
    isAdmin?: boolean;
  },
): string {
  h.db
    .insert(users)
    .values({
      id: input.id,
      googleSub: `sub-${input.id}`,
      email: input.email.toLowerCase(),
      name: input.name ?? "Seed",
      pictureUrl: input.pictureUrl ?? null,
      isAdmin: input.isAdmin ?? false,
      createdAt: new Date(0),
      lastLoginAt: null,
    })
    .run();
  return input.id;
}

export function memberRow(h: Harness, roomId: string, userId: string) {
  return h.db
    .select()
    .from(roomMembers)
    .where(eq(roomMembers.roomId, roomId))
    .all()
    .find((row) => row.userId === userId);
}

export function auditActions(h: Harness): string[] {
  return h.db
    .select()
    .from(auditEntries)
    .all()
    .map((row) => row.action);
}

export function webhookEventCount(h: Harness): number {
  return h.db.select().from(webhookEvents).all().length;
}

export function userByName(h: Harness, email: string) {
  return h.db
    .select()
    .from(users)
    .all()
    .find((row) => row.email === email.toLowerCase());
}

/** Posts a raw webhook body; the caller decides the Authorization header. */
export function postWebhook(
  h: Harness,
  body: string,
  authorization: string | null,
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (authorization !== null) {
    headers.set("authorization", authorization);
  }
  return h.app.handle(
    new Request(`${h.config.appOrigin}/livekit/webhook`, {
      method: "POST",
      headers,
      body,
    }),
  );
}

/** LiveKit's webhook JSON shape (the protobuf message in JSON form). */
export function webhookBody(event: {
  id: string;
  type: string;
  roomId?: string | null;
  identity?: string | null;
}): string {
  return JSON.stringify({
    event: event.type,
    id: event.id,
    ...(event.roomId === undefined || event.roomId === null
      ? {}
      : { room: { name: event.roomId } }),
    ...(event.identity === undefined || event.identity === null
      ? {}
      : { participant: { identity: event.identity } }),
  });
}

/**
 * Signs a webhook body exactly as LiveKit does: a JWT carrying the base64
 * SHA-256 of the body, signed with the API secret (`WebhookReceiver`).
 */
export async function signWebhookBody(
  body: string,
  apiKey: string,
  apiSecret: string,
  options: { ttlSeconds?: number } = {},
): Promise<string> {
  const digest = createHash("sha256").update(body).digest("base64");
  const token = new AccessToken(apiKey, apiSecret, {
    identity: "livekit-webhook",
    ttl: options.ttlSeconds ?? 60,
  });
  token.sha256 = digest;
  return token.toJwt();
}
