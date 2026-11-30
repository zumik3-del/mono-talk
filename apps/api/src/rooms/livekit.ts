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

/** Sleep seam for the bounded removal retry; tests inject a no-op. */
export type SleepFn = (ms: number) => Promise<void>;

const realSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Design §3.4: RemoveParticipant is retried three times, 1 s apart. */
export const REMOVE_PARTICIPANT_MAX_ATTEMPTS = 3;
export const REMOVE_PARTICIPANT_RETRY_DELAY_MS = 1_000;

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

export interface RemoveParticipantFailure {
  /** 1-based number of the failed attempt. */
  readonly attempt: number;
  /** Total attempts allowed by this call. */
  readonly attempts: number;
  readonly error: unknown;
  /** True when this was the last allowed attempt. */
  readonly final: boolean;
}

export interface RemoveParticipantRetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: SleepFn;
  /** Called for every failed attempt so the caller can log its own event. */
  readonly onFailure: (failure: RemoveParticipantFailure) => void;
}

/**
 * Removes a participant, retrying a transient failure (design §3.4).
 *
 * The loop is bounded so a request never hangs: at most `attempts` calls and
 * `attempts - 1` waits. Returns false when every attempt failed; never throws.
 */
export async function removeParticipantWithRetry(
  livekit: LiveKitService,
  roomId: string,
  identity: string,
  options: RemoveParticipantRetryOptions,
): Promise<boolean> {
  const attempts = Math.max(
    1,
    options.attempts ?? REMOVE_PARTICIPANT_MAX_ATTEMPTS,
  );
  const delayMs = options.delayMs ?? REMOVE_PARTICIPANT_RETRY_DELAY_MS;
  const sleep = options.sleep ?? realSleep;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await livekit.removeParticipant(roomId, identity);
      return true;
    } catch (error) {
      const final = attempt === attempts;
      options.onFailure({ attempt, attempts, error, final });
      if (final) {
        return false;
      }
      await sleep(delayMs);
    }
  }
  return false;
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
 * break the admin revocation that already deleted the sessions — but each
 * ejection is retried a bounded number of times before it is given up.
 */
export function createLiveKitRevocationHook(deps: {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly livekit: LiveKitService;
  readonly logger?: Logger;
  /** Test seams for the bounded retry; production uses the defaults. */
  readonly sleep?: SleepFn;
  readonly retryDelayMs?: number;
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
        const fields = (failure: RemoveParticipantFailure) => ({
          roomId: row.roomId,
          userId: target.userId,
          attempt: failure.attempt,
          attempts: failure.attempts,
          error:
            failure.error instanceof Error
              ? failure.error.message
              : String(failure.error),
        });

        await removeParticipantWithRetry(
          deps.livekit,
          row.roomId,
          target.userId,
          {
            ...(deps.retryDelayMs === undefined
              ? {}
              : { delayMs: deps.retryDelayMs }),
            ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
            onFailure: (failure) => {
              deps.logger?.warn("rooms.revocation_attempt_failed", {
                ...fields(failure),
                final: failure.final,
              });
              if (failure.final) {
                // All attempts failed: the revoked user may keep media-only
                // access until the token TTL; surface it for the operator.
                deps.logger?.warn("rooms.revocation_failed", fields(failure));
              }
            },
          },
        );
      }
    },
  };
}

/** Compose defaults for local development (docker-compose.yml, .env.example). */
export const DEVELOPMENT_LIVEKIT_API_KEY = "devkey";
export const DEVELOPMENT_LIVEKIT_API_SECRET = "secret";

/** Minimum LIVEKIT_API_SECRET length in production: an HS256 signing key. */
export const MIN_LIVEKIT_API_SECRET_LENGTH = 32;

/**
 * True for hosts that cannot be reached from outside the deployment network:
 * loopback, docker/compose service names, RFC1918 and IPv6 local ranges. A
 * `ws://` URL to such a host stays inside the host network; anything else is a
 * public URL and must use TLS (`wss://`).
 */
function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  // Docker compose service DNS is a single label (`livekit`) and never leaves
  // the host network.
  if (!host.includes(".") && !host.includes(":")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4 !== null) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254)
    );
  }
  // IPv6 loopback, unique-local (fc00::/7) and link-local (fe80::/10).
  return (
    host === "::1" ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host)
  );
}

/**
 * Production guard: the API must not boot with the auth no-op hook or with
 * credentials that make LiveKit tokens forgeable (design §3.4, §6.3). Called
 * from createApp with NODE_ENV=production; dev/test behaviour is untouched.
 */
export function assertProductionLiveKit(
  production: boolean,
  config: ApiConfig,
  revocation: RevocationHook,
): void {
  if (!production) {
    return;
  }
  const { url, apiKey, apiSecret } = config.livekit;
  if (url === null || apiKey === null || apiSecret === null) {
    const missing = [
      url === null ? "LIVEKIT_URL" : null,
      apiKey === null ? "LIVEKIT_API_KEY" : null,
      apiSecret === null ? "LIVEKIT_API_SECRET" : null,
    ].filter((key): key is string => key !== null);
    throw new ConfigError(
      missing[0] ?? "LIVEKIT",
      `LiveKit is required in production; missing ${missing.join(", ")}`,
    );
  }

  // A publicly known HS256 key lets anyone mint a roomJoin token for any room
  // and identity, which is the whole authorization model for the SFU.
  if (apiKey === DEVELOPMENT_LIVEKIT_API_KEY) {
    throw new ConfigError(
      "LIVEKIT_API_KEY",
      `must not use the development default "${DEVELOPMENT_LIVEKIT_API_KEY}" when NODE_ENV=production`,
    );
  }
  if (apiSecret === DEVELOPMENT_LIVEKIT_API_SECRET) {
    throw new ConfigError(
      "LIVEKIT_API_SECRET",
      "must not use the development default when NODE_ENV=production",
    );
  }
  if (apiSecret.length < MIN_LIVEKIT_API_SECRET_LENGTH) {
    throw new ConfigError(
      "LIVEKIT_API_SECRET",
      `must be at least ${MIN_LIVEKIT_API_SECRET_LENGTH} characters when NODE_ENV=production`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(
      "LIVEKIT_URL",
      `expected an absolute ws(s) URL, got "${url}"`,
    );
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new ConfigError(
      "LIVEKIT_URL",
      `expected a ws(s) URL, got "${url}"`,
    );
  }
  if (parsed.protocol === "ws:" && !isInternalHost(parsed.hostname)) {
    throw new ConfigError(
      "LIVEKIT_URL",
      `must use wss for a public host when NODE_ENV=production, got "${url}"`,
    );
  }

  if (revocation === noopRevocationHook) {
    throw new ConfigError(
      "LIVEKIT_API_SECRET",
      "a real RevocationHook is required in production; the auth no-op is not allowed",
    );
  }
}
