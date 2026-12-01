import { Type, type Static } from "@sinclair/typebox";
import { ROOM_NAME_MAX_LENGTH, ROOM_NAME_MIN_LENGTH } from "./constants";

/**
 * HTTP contract from design §5.3.
 *
 * TypeBox schemas are the validation source: Elysia routes reuse them as
 * request/response schemas and the web client can validate with them.
 */

export const UserSummarySchema = Type.Object(
  {
    id: Type.String(),
    email: Type.String(),
    name: Type.String(),
    pictureUrl: Type.Union([Type.String(), Type.Null()]),
    isAdmin: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type UserSummary = Static<typeof UserSummarySchema>;

export const SessionInfoSchema = Type.Object(
  {
    /** ISO 8601 timestamp. */
    expiresAt: Type.String(),
    /** ISO 8601 timestamp of the absolute session cap. */
    absoluteExpiresAt: Type.String(),
  },
  { additionalProperties: false },
);

export type SessionInfo = Static<typeof SessionInfoSchema>;

/** Body of `GET /api/me`. */
export const MeResponseSchema = Type.Object(
  {
    user: UserSummarySchema,
    session: SessionInfoSchema,
  },
  { additionalProperties: false },
);

export type MeResponse = Static<typeof MeResponseSchema>;

/** Body of `GET /auth/methods`; the login page renders a form per method. */
export const AuthMethodsResponseSchema = Type.Object(
  {
    /** Google OAuth is configured. */
    google: Type.Boolean(),
    /** The test-only local email/password login is configured. */
    local: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type AuthMethodsResponse = Static<
  typeof AuthMethodsResponseSchema
>;

/** Room name after trimming; uniqueness is not required (design §5.3). */
export const RoomNameSchema = Type.String({
  minLength: ROOM_NAME_MIN_LENGTH,
  maxLength: ROOM_NAME_MAX_LENGTH,
  description: "Room name after trimming.",
});

/** Body of `POST /api/rooms`. */
export const CreateRoomRequestSchema = Type.Object(
  { name: RoomNameSchema },
  { additionalProperties: false },
);

export type CreateRoomRequest = Static<typeof CreateRoomRequestSchema>;

/** Body of `PATCH /api/rooms/:roomId`. */
export const RenameRoomRequestSchema = Type.Object(
  { name: RoomNameSchema },
  { additionalProperties: false },
);

export type RenameRoomRequest = Static<typeof RenameRoomRequestSchema>;

export const RoomKindSchema = Type.Union([
  Type.Literal("main"),
  Type.Literal("event"),
]);

export type RoomKind = Static<typeof RoomKindSchema>;

export const RoomSummarySchema = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    kind: RoomKindSchema,
    ownerUserId: Type.Union([Type.String(), Type.Null()]),
    /** Roster rows with `removed_at IS NULL`. */
    memberCount: Type.Integer({ minimum: 0 }),
    /** LiveKit occupancy, cached for at most 5 s; null when LiveKit is down. */
    activeCount: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    isMember: Type.Boolean(),
    /** ISO 8601 timestamp, null while the room is open. */
    closedAt: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type RoomSummary = Static<typeof RoomSummarySchema>;

export const ParticipantSchema = Type.Object(
  {
    identity: Type.String(),
    name: Type.String(),
    pictureUrl: Type.Union([Type.String(), Type.Null()]),
    isSpeaking: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type Participant = Static<typeof ParticipantSchema>;

/** Body of `GET /rooms/:roomId`: the summary plus the live participant list. */
export const RoomDetailSchema = Type.Object(
  {
    room: RoomSummarySchema,
    participants: Type.Array(ParticipantSchema),
  },
  { additionalProperties: false },
);

export type RoomDetail = Static<typeof RoomDetailSchema>;

export const RoomMemberRoleSchema = Type.Union([
  Type.Literal("owner"),
  Type.Literal("member"),
]);

/** Roster entry returned by `GET /rooms/:roomId/members`. */
export const RoomMemberSummarySchema = Type.Object(
  {
    userId: Type.String(),
    name: Type.String(),
    pictureUrl: Type.Union([Type.String(), Type.Null()]),
    role: RoomMemberRoleSchema,
    /** ISO 8601 timestamp. */
    joinedAt: Type.String(),
    /** ISO 8601 timestamp, null before the member's first join event. */
    lastSeenAt: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type RoomMemberSummary = Static<typeof RoomMemberSummarySchema>;

/** Body of `POST /api/rooms/:roomId/join` (also used to refresh a token). */
export const JoinResponseSchema = Type.Object(
  {
    /** LiveKit JWT; memory-only in the client. */
    token: Type.String(),
    /** WebSocket URL of the LiveKit server. */
    url: Type.String(),
    /** Token expiry, ISO 8601. */
    expiresAt: Type.String(),
    room: RoomSummarySchema,
    participants: Type.Array(ParticipantSchema),
  },
  { additionalProperties: false },
);

export type JoinResponse = Static<typeof JoinResponseSchema>;

/** Entry of `GET /api/admin/allowlist`. */
export const AdminAllowlistEntrySchema = Type.Object(
  {
    email: Type.String(),
    source: Type.Union([Type.Literal("bootstrap"), Type.Literal("admin")]),
    addedBy: Type.Union([
      Type.Object(
        {
          id: Type.String(),
          name: Type.String(),
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    /** ISO 8601 timestamp. */
    createdAt: Type.String(),
    /** Matched user row, null before the first login. */
    userId: Type.Union([Type.String(), Type.Null()]),
    /** ISO 8601 timestamp, null before the first login. */
    lastLoginAt: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type AdminAllowlistEntry = Static<typeof AdminAllowlistEntrySchema>;

/** Entry of `GET /api/admin/users`. */
export const AdminUserEntrySchema = Type.Object(
  {
    id: Type.String(),
    email: Type.String(),
    name: Type.String(),
    pictureUrl: Type.Union([Type.String(), Type.Null()]),
    isAdmin: Type.Boolean(),
    /** ISO 8601 timestamp. */
    createdAt: Type.String(),
    /** ISO 8601 timestamp, null before the first login. */
    lastLoginAt: Type.Union([Type.String(), Type.Null()]),
    /** Sessions that are unrevoked and unexpired at read time. */
    sessionCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type AdminUserEntry = Static<typeof AdminUserEntrySchema>;
