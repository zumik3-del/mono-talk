import { and, eq, isNull } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import {
  AccessToken,
  RoomServiceClient,
  WebhookReceiver,
} from "livekit-server-sdk";
import {
  LIVEKIT_TOKEN_TTL_MS,
  MAX_PARTICIPANTS,
  ROOM_DEPARTURE_TIMEOUT_SECONDS,
  ROOM_EMPTY_TIMEOUT_SECONDS,
} from "@mono-talk/shared";
import { ConfigError, type ApiConfig } from "../config";
import { roomMembers, rooms } from "../db/schema";
import type * as schema from "../db/schema";
import {
  noopRevocationHook,
  type RevocationHook,
} from "../auth/revocation";
import type { Logger } from "../logging";

/**
 * LiveKit boundary (design §7).
 *
 * Everything the rooms plugin needs from `livekit-server-sdk` sits behind these
 * interfaces, so tests inject fakes and no test touches the network. The real
 * implementations are one thin adapter each; route code never imports the SDK.
 */

/** A participant as the API exposes it (design §5.3). */
export interface LiveKitParticipant {
  readonly identity: string;
  readonly name: string;
  readonly metadata: string | null;
}

export interface MintTokenInput {
  readonly identity: string;
  readonly roomId: string;
  readonly name: string;
  readonly pictureUrl: string | null;
  readonly role: "owner" | "member";
}

export interface MintedToken {
  readonly token: string;
  /** Epoch milliseconds taken from the signed token's `exp`. */
  readonly expiresAt: number;
}

export interface LiveKitService {
  /** Creates the room with the v0.1 limits; an existing room is not an error. */
  createRoom(roomId: string): Promise<void>;
  /** Deletes the room and disconnects everyone; a missing room is not an error. */
  deleteRoom(roomId: string): Promise<void>;
  listParticipants(roomId: string): Promise<LiveKitParticipant[]>;
  /** Removes one participant; a missing participant is not an error. */
  removeParticipant(roomId: string, identity: string): Promise<void>;
  mintToken(input: MintTokenInput): Promise<MintedToken>;
}

/** Normalized shape of a LiveKit webhook, independent of the protobuf types. */
export interface LiveKitWebhookEvent {
  readonly id: string;
  readonly type: string;
  readonly roomId: string | null;
  readonly participantIdentity: string | null;
}

export interface LiveKitWebhookVerifier {
  /** Verifies the LiveKit signature and parses the body; throws on failure. */
  verify(
    body: string,
    authorization: string | null,
  ): Promise<LiveKitWebhookEvent>;
}

/** gRPC ALREADY_EXISTS / NOT_FOUND codes used by the LiveKit API. */
const GRPC_NOT_FOUND = 5;
const GRPC_ALREADY_EXISTS = 6;

function errorCode(error: unknown): number | string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" || typeof code === "string" ? code : null;
}

function messageContains(error: unknown, needle: string): boolean {
  const message =
    error instanceof Error ? error.message : String(error ?? "");
  return message.toLowerCase().includes(needle);
}

export function isAlreadyExists(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === GRPC_ALREADY_EXISTS ||
    code === "already_exists" ||
    messageContains(error, "already exists")
  );
}

export function isNotFound(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === GRPC_NOT_FOUND ||
    code === "not_found" ||
    messageContains(error, "not found")
  );
}

/** The API's LiveKit URL is a websocket URL; the admin client needs HTTP(S). */
function adminUrl(websocketUrl: string): string {
  return websocketUrl.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
}

/** Builds the real adapter, or null when LiveKit is not configured. */
export function createLiveKitService(
  config: ApiConfig,
): LiveKitService | null {
  const { url, apiKey, apiSecret } = config.livekit;
  if (url === null || apiKey === null || apiSecret === null) {
    return null;
  }
  const client = new RoomServiceClient(adminUrl(url), apiKey, apiSecret);

  return {
    async createRoom(roomId) {
      try {
        await client.createRoom({
          name: roomId,
          maxParticipants: MAX_PARTICIPANTS,
          emptyTimeout: ROOM_EMPTY_TIMEOUT_SECONDS,
          departureTimeout: ROOM_DEPARTURE_TIMEOUT_SECONDS,
        });
      } catch (error) {
        if (!isAlreadyExists(error)) {
          throw error;
        }
      }
    },

    async deleteRoom(roomId) {
      try {
        await client.deleteRoom(roomId);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },

    async listParticipants(roomId) {
      const participants = await client.listParticipants(roomId);
      return participants.map((participant) => ({
        identity: participant.identity,
        name: participant.name,
        metadata:
          participant.metadata.length === 0 ? null : participant.metadata,
      }));
    },

    async removeParticipant(roomId, identity) {
      try {
        await client.removeParticipant(roomId, identity);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },

    async mintToken(input) {
      const token = new AccessToken(apiKey, apiSecret, {
        identity: input.identity,
        name: input.name,
        metadata: JSON.stringify({
          name: input.name,
          pictureUrl: input.pictureUrl,
          role: input.role,
        }),
        ttl: Math.floor(LIVEKIT_TOKEN_TTL_MS / 1_000),
      });
      token.addGrant({
        roomJoin: true,
        room: input.roomId,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
      });
      const jwt = await token.toJwt();
      const payload = decodeJwtPayload(jwt);
      const exp = typeof payload.exp === "number" ? payload.exp : null;
      if (exp === null) {
        throw new Error("LiveKit token is missing exp");
      }
      return { token: jwt, expiresAt: exp * 1_000 };
    },
  };
}

/** Minimal JWT payload decoder; avoids pulling a jose dependency into routes. */
function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const encoded = parts[1];
  if (encoded === undefined) {
    return {};
  }
  const json = Buffer.from(encoded, "base64url").toString("utf8");
  const parsed: unknown = JSON.parse(json);
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

/** Builds the real webhook verifier, or null when LiveKit is not configured. */
export function createLiveKitWebhookVerifier(
  config: ApiConfig,
): LiveKitWebhookVerifier | null {
  const { apiKey, apiSecret } = config.livekit;
  if (apiKey === null || apiSecret === null) {
    return null;
  }
  const receiver = new WebhookReceiver(apiKey, apiSecret);

  return {
    async verify(body, authorization) {
      if (authorization === null || authorization.length === 0) {
        throw new Error("missing authorization header");
      }
      const event = await receiver.receive(body, authorization);
      return {
        id: event.id,
        type: event.event,
        roomId: event.room?.name ?? null,
        participantIdentity: event.participant?.identity ?? null,
      };
    },
  };
}

/**
 * Real revocation hook (design §3.4): eject the user from every open room they
 * are a roster member of. Best-effort by contract — a LiveKit failure must not
 * break the admin revocation that already deleted the sessions.
 */
export function createLiveKitRevocationHook(deps: {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly livekit: LiveKitService;
  readonly logger?: Logger;
}): RevocationHook {
  return {
    async revoke(target): Promise<void> {
      const rows = deps.db
        .select({ roomId: roomMembers.roomId })
        .from(roomMembers)
        .innerJoin(rooms, eq(rooms.id, roomMembers.roomId))
        .where(
          and(
            eq(roomMembers.userId, target.userId),
            isNull(roomMembers.removedAt),
            isNull(rooms.closedAt),
          ),
        )
        .all();

      for (const row of rows) {
        try {
          await deps.livekit.removeParticipant(row.roomId, target.userId);
        } catch (error) {
          deps.logger?.warn("rooms.revocation_failed", {
            roomId: row.roomId,
            userId: target.userId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  };
}

/**
 * Production guard: the API must not boot with the auth no-op hook or without
 * real LiveKit credentials, otherwise revocation silently fails to eject users
 * (design §3.4, §6.3). Called from createApp with NODE_ENV=production.
 */
export function assertProductionLiveKit(
  production: boolean,
  config: ApiConfig,
  revocation: RevocationHook,
): void {
  if (!production) {
    return;
  }
  const missing = [
    config.livekit.url === null ? "LIVEKIT_URL" : null,
    config.livekit.apiKey === null ? "LIVEKIT_API_KEY" : null,
    config.livekit.apiSecret === null ? "LIVEKIT_API_SECRET" : null,
  ].filter((key): key is string => key !== null);
  if (missing.length > 0) {
    throw new ConfigError(
      missing[0] ?? "LIVEKIT",
      `LiveKit is required in production; missing ${missing.join(", ")}`,
    );
  }
  if (revocation === noopRevocationHook) {
    throw new ConfigError(
      "LIVEKIT_API_SECRET",
      "a real RevocationHook is required in production; the auth no-op is not allowed",
    );
  }
}
