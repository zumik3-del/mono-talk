import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { Elysia } from "elysia";
import { Type } from "@sinclair/typebox";
import {
  ApiError,
  OAUTH_COOKIE_NAME,
  OAUTH_STATE_TTL_MS,
  RATE_LIMITS,
  REQUEST_ID_HEADER,
  SESSION_COOKIE_NAME,
  type AdminAllowlistEntry,
  type MeResponse,
} from "@mono-talk/shared";
import type { ApiConfig } from "../config";
import {
  allowedEmails,
  oauthStates,
  sessions,
  users,
} from "../db/schema";
import type * as schema from "../db/schema";
import { MUTATING_METHODS } from "../http/methods";
import { createLogger, type Logger } from "../logging";
import { isAllowlisted, isValidEmail, normalizeEmail } from "./allowlist";
import { writeAudit } from "./audit";
import { systemClock, type Clock } from "./clock";
import {
  clearCookie,
  readCookie,
  serializeCookie,
} from "./cookies";
import { pkceChallenge, randomToken, secureEquals } from "./crypto";
import {
  createGoogleIdTokenVerifier,
  createGoogleOAuthClient,
  type GoogleIdentityClaims,
  type GoogleIdTokenVerifier,
  type GoogleOAuthClient,
} from "./google";
import { completeLogin } from "./login";
import {
  FixedWindowRateLimiter,
  type RateLimitRule,
} from "./rate-limit";
import { noopRevocationHook, type RevocationHook } from "./revocation";
import {
  createRequestAuthenticator,
  type HeaderBag,
  type RequestAuthenticator,
} from "./guard";
import { SessionService } from "./sessions";

/**
 * Dependencies the auth plugin receives from app.ts. Injected overrides let
 * integration tests replace the Google boundary and control time; production
 * builds use the defaults below.
 */
export interface AuthRoutesDependencies {
  readonly db: BunSQLiteDatabase<typeof schema>;
  readonly config: ApiConfig;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly google?: GoogleOAuthClient;
  readonly idTokenVerifier?: GoogleIdTokenVerifier;
  readonly revocation?: RevocationHook;
  /**
   * Shared session authenticator. app.ts builds one instance for the auth and
   * rooms plugins so both use the same `api` rate-limit bucket; when omitted
   * (auth tests) the plugin builds its own with the same semantics.
   */
  readonly authenticate?: RequestAuthenticator;
  /**
   * Shared session store. app.ts passes one instance to the guard, this plugin
   * and rooms; when omitted (auth tests) the plugin builds its own.
   */
  readonly sessionService?: SessionService;
  /**
   * Shared rate-limit store. app.ts passes one instance to the guard, this
   * plugin and rooms, so login, admin and rooms buckets live in one map; when
   * omitted (auth tests) the plugin builds its own.
   */
  readonly limiter?: FixedWindowRateLimiter;
}

/** Optional overrides app.ts can forward without knowing their internals. */
export type AuthOverrides = Omit<
  AuthRoutesDependencies,
  "db" | "config"
>;

/** Entry of `GET /admin/users`. */
export interface AdminUserEntry {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly pictureUrl: string | null;
  readonly isAdmin: boolean;
  readonly createdAt: string;
  readonly lastLoginAt: string | null;
  readonly sessionCount: number;
}

const AddAllowlistBody = Type.Object(
  {
    email: Type.String({ minLength: 3, maxLength: 320 }),
    note: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);

/** Body of `POST /auth/dev-login` (test-only local login). */
const DevLoginBody = Type.Object(
  {
    email: Type.String({ minLength: 3, maxLength: 320 }),
    password: Type.String({ minLength: 1, maxLength: 1024 }),
  },
  { additionalProperties: false },
);

/** Response of `GET /auth/methods`; tells the login page which forms to render. */
export interface AuthMethodsResponse {
  readonly google: boolean;
  readonly local: boolean;
}

/**
 * Resolve the peer address used for IP rate limits (design §11.2).
 *
 * nginx sets `X-Real-IP` from the socket peer and appends the real peer to
 * `X-Forwarded-For` (`$proxy_add_x_forwarded_for`), so a client can only
 * prepend forged hops to XFF. The leftmost entry is attacker-controlled; trust
 * the nginx-set header and, as a fallback, the rightmost (proxy-appended) hop.
 */
function clientIp(request: Request): string {
  const real = request.headers.get("x-real-ip");
  if (real !== null && real.trim().length > 0) {
    return real.trim();
  }
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null) {
    const hops = forwarded.split(",");
    const last = hops[hops.length - 1]?.trim();
    if (last !== undefined && last.length > 0) {
      return last;
    }
  }
  return "unknown";
}

/** A `next` value is only accepted as a local absolute path (design §5.4). */
function validateReturnTo(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  if (!value.startsWith("/") || value.startsWith("//")) {
    return null;
  }
  if (value.startsWith("/\\") || /[\u0000-\u001f]/.test(value)) {
    return null;
  }
  return value;
}

function enforceRateLimit(
  limiter: FixedWindowRateLimiter,
  scope: string,
  subject: string,
  rule: RateLimitRule,
  headers: HeaderBag,
): void {
  const result = limiter.hit(scope, subject, rule);
  if (!result.allowed) {
    headers["retry-after"] = String(result.retryAfterSeconds);
    throw new ApiError("RATE_LIMITED");
  }
}

function redirectResponse(
  location: string,
  cookies: readonly string[],
  requestId: string | number | undefined,
): Response {
  const headers = new Headers({ location });
  if (requestId !== undefined) {
    headers.set(REQUEST_ID_HEADER, String(requestId));
  }
  for (const cookie of cookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(null, { status: 302, headers });
}

function emptyResponse(
  status: number,
  cookies: readonly string[],
  requestId: string | number | undefined,
): Response {
  const headers = new Headers();
  if (requestId !== undefined) {
    headers.set(REQUEST_ID_HEADER, String(requestId));
  }
  for (const cookie of cookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(null, { status, headers });
}

function requireAllowlistEntry(
  email: string,
  now: number,
): AdminAllowlistEntry {
  return {
    email,
    source: "admin",
    addedBy: null,
    createdAt: new Date(now).toISOString(),
    userId: null,
    lastLoginAt: null,
  };
}

/** Display name for a dev-login user: the email local part. */
function devLoginName(email: string): string {
  const at = email.indexOf("@");
  return at > 0 ? email.slice(0, at) : email;
}

/**
 * Auth, session and admin routes (design §5.2, §6, §11.2).
 *
 * Two macros protect routes: `requireAuth` re-validates the session and the
 * allowlist on every request and applies the overall API rate limit;
 * `requireAdmin` additionally checks the admin flag and the admin-mutation
 * limit. Google OAuth and id_token verification are injected boundaries.
 */
export function authRoutes(deps: AuthRoutesDependencies) {
  const { db, config } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger(config.logLevel);
  // Shared with the guard and the rooms plugin when app.ts supplies them; an
  // auth-only test gets a local instance with the same semantics.
  const limiter = deps.limiter ?? new FixedWindowRateLimiter(clock);
  const sessionService =
    deps.sessionService ?? new SessionService(db, config, clock);
  const googleClient = deps.google ?? createGoogleOAuthClient(config);
  const idTokenVerifier =
    deps.idTokenVerifier ?? createGoogleIdTokenVerifier(config, clock);
  const revocation = deps.revocation ?? noopRevocationHook;
  // Shared with the rooms plugin when app.ts supplies it; otherwise this
  // instance keeps the exact pre-extraction semantics for the auth suites.
  // A fallback authenticator reuses this plugin's stores, never a third copy.
  const authenticateRequest =
    deps.authenticate ??
    createRequestAuthenticator({
      db,
      config,
      clock,
      sessionService,
      limiter,
    });

  return (
    new Elysia({ name: "mono-talk-auth" })
      .macro({
        requireAuth: {
          resolve({ request, set }) {
            const auth = authenticateRequest(request, set.headers);
            return {
              currentUser: auth.user,
              currentSession: auth.session,
            };
          },
        },
        requireAdmin: {
          resolve({ request, set }) {
            const auth = authenticateRequest(request, set.headers);
            if (!auth.user.isAdmin) {
              throw new ApiError("FORBIDDEN");
            }
            if (MUTATING_METHODS.has(request.method)) {
              enforceRateLimit(
                limiter,
                "admin.mutation",
                auth.user.id,
                RATE_LIMITS.adminMutation,
                set.headers,
              );
            }
            return {
              currentUser: auth.user,
              currentSession: auth.session,
            };
          },
        },
      })
      // --- Login methods ---------------------------------------------------
      // Public capability probe: the login page renders a form only for a
      // method this deployment can actually complete.
      .get(
        "/auth/methods",
        (): AuthMethodsResponse => ({
          google: config.google.clientId !== null,
          local: config.devLogin !== null,
        }),
      )
      // --- OAuth -----------------------------------------------------------
      .get(
        "/auth/google/start",
        ({ request, set, query }) => {
          enforceRateLimit(
            limiter,
            "auth.start",
            clientIp(request),
            RATE_LIMITS.authStart,
            set.headers,
          );
          if (googleClient === null) {
            throw new ApiError("UPSTREAM_UNAVAILABLE");
          }

          const next = validateReturnTo(
            typeof query.next === "string" ? query.next : null,
          );
          const now = clock.now();
          const state = randomToken(32);
          const codeVerifier = randomToken(64);
          const redirectUri = `${config.appOrigin}/api/auth/google/callback`;

          db.insert(oauthStates)
            .values({
              state,
              codeVerifier,
              returnTo: next,
              createdAt: new Date(now),
              expiresAt: new Date(now + OAUTH_STATE_TTL_MS),
            })
            .run();

          const location = googleClient.authorizationUrl({
            state,
            codeChallenge: pkceChallenge(codeVerifier),
            redirectUri,
          });

          // `__Host-` requires Path=/ and no Domain, so the OAuth cookie is
          // scoped to the whole host rather than /api/auth.
          return redirectResponse(
            location,
            [
              serializeCookie(OAUTH_COOKIE_NAME, state, {
                path: "/",
                maxAgeSeconds: Math.floor(OAUTH_STATE_TTL_MS / 1_000),
              }),
            ],
            set.headers[REQUEST_ID_HEADER],
          );
        },
      )
      .get(
        "/auth/google/callback",
        async ({ request, set, query }) => {
          enforceRateLimit(
            limiter,
            "auth.callback",
            clientIp(request),
            RATE_LIMITS.authCallback,
            set.headers,
          );

          const oauthClear = clearCookie(OAUTH_COOKIE_NAME);
          const fail = (code: string) =>
            redirectResponse(
              `${config.appOrigin}/login?error=${code}`,
              [oauthClear],
              set.headers[REQUEST_ID_HEADER],
            );

          const stateParam =
            typeof query.state === "string" ? query.state : null;
          const codeParam =
            typeof query.code === "string" ? query.code : null;
          const errorParam =
            typeof query.error === "string" ? query.error : null;

          // Single use: consume the row even when the provider reports an
          // error or the cookie does not match (design §5.4).
          let stateRow: typeof oauthStates.$inferSelect | undefined;
          if (stateParam !== null) {
            stateRow = db
              .select()
              .from(oauthStates)
              .where(eq(oauthStates.state, stateParam))
              .limit(1)
              .get();
            db.delete(oauthStates)
              .where(eq(oauthStates.state, stateParam))
              .run();
          }

          if (errorParam !== null) {
            return fail(
              errorParam === "access_denied"
                ? "access_denied"
                : "upstream_error",
            );
          }

          const cookieState = readCookie(
            request.headers.get("cookie"),
            OAUTH_COOKIE_NAME,
          );
          if (
            stateParam === null ||
            codeParam === null ||
            stateRow === undefined ||
            cookieState === null ||
            cookieState !== stateParam
          ) {
            return fail("state_mismatch");
          }

          const now = clock.now();
          if (now > stateRow.expiresAt.getTime()) {
            return fail("state_mismatch");
          }
          if (googleClient === null || idTokenVerifier === null) {
            logger.error("auth.oauth.not_configured");
            return fail("upstream_error");
          }

          let idToken: string;
          try {
            ({ idToken } = await googleClient.exchangeCode({
              code: codeParam,
              codeVerifier: stateRow.codeVerifier,
              redirectUri: `${config.appOrigin}/api/auth/google/callback`,
            }));
          } catch (error) {
            logger.warn("auth.oauth.exchange_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            return fail("upstream_error");
          }

          let claims: GoogleIdentityClaims;
          try {
            claims = await idTokenVerifier.verify(idToken);
          } catch (error) {
            logger.warn("auth.oauth.verify_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            return fail("upstream_error");
          }

          const outcome = completeLogin(db, config, claims, now);

          if (outcome.kind === "email_unverified") {
            return fail("email_unverified");
          }
          if (outcome.kind === "email_conflict") {
            logger.warn("security.email_conflict", {
              emailHash: sessionService.hashEmail(outcome.email),
            });
            return fail("not_allowed");
          }
          if (outcome.kind === "not_allowed") {
            const emailHash = sessionService.hashEmail(outcome.email);
            writeAudit(db, {
              actorUserId: null,
              action: "auth.denied",
              targetType: "email",
              targetId: emailHash,
              meta: { reason: "not_allowed" },
              now,
            });
            logger.info("auth.denied", { emailHash, reason: "not_allowed" });
            if (outcome.revokedUserId !== undefined) {
              // RemoveParticipant backstop for a changed non-allowlisted email
              // (design §6.3); the sessions were already deleted by completeLogin.
              try {
                await revocation.revoke({
                  userId: outcome.revokedUserId,
                  email: outcome.email,
                });
              } catch (error) {
                logger.warn("auth.revocation_failed", {
                  userId: outcome.revokedUserId,
                  error:
                    error instanceof Error ? error.message : String(error),
                });
              }
            }
            return fail("not_allowed");
          }

          const ipHash = sessionService.hashIp(clientIp(request));
          const { token, session } = sessionService.create(
            outcome.user.id,
            request.headers.get("user-agent"),
            ipHash,
          );
          logger.info("auth.login", {
            userId: outcome.user.id,
            emailHash: sessionService.hashEmail(outcome.user.email),
          });

          const returnTo =
            validateReturnTo(stateRow.returnTo) ?? "/rooms";
          return redirectResponse(
            `${config.appOrigin}${returnTo}`,
            [sessionService.cookie(token, session), oauthClear],
            set.headers[REQUEST_ID_HEADER],
          );
        },
      )
      // --- Local test login (non-production only) --------------------------
      .post(
        "/auth/dev-login",
        ({ body, request, set }) => {
          // Same `api` bucket as authenticated traffic, keyed by the trusted
          // client address because this route has no session yet.
          enforceRateLimit(
            limiter,
            "api",
            clientIp(request),
            RATE_LIMITS.api,
            set.headers,
          );

          const devLogin = config.devLogin;
          if (devLogin === null) {
            // The feature is off; do not reveal whether the credentials are
            // missing or merely forbidden in production.
            throw new ApiError("NOT_FOUND");
          }

          const email = normalizeEmail(body.email);
          // The submitted email must match a configured account exactly and use
          // that account's password. Every configured password is compared
          // (constant time, no early exit) before the decision, so a
          // non-configured email costs the same as a wrong password and returns
          // the same 401 body: the route never reveals whether an email is
          // configured, allowlisted or neither. Keeping this gate before
          // completeLogin also stops a stray allowlisted address from minting a
          // `dev:<email>` user row that would pre-empt that person's first
          // Google login with email_conflict.
          const passwordMatches = devLogin.accounts.map((account) =>
            secureEquals(body.password, account.password),
          );
          const accountIndex = devLogin.accounts.findIndex(
            (account) => normalizeEmail(account.email) === email,
          );
          if (accountIndex < 0 || passwordMatches[accountIndex] !== true) {
            throw new ApiError("UNAUTHENTICATED");
          }

          const now = clock.now();
          const outcome = completeLogin(
            db,
            config,
            {
              // Synthetic sub keeps a dev user distinct from a real Google
              // account with the same email (the takeover guard still applies).
              sub: `dev:${email}`,
              email,
              emailVerified: true,
              name: devLoginName(email),
              pictureUrl: null,
            },
            now,
          );

          if (outcome.kind !== "ok") {
            const emailHash = sessionService.hashEmail(email);
            writeAudit(db, {
              actorUserId: null,
              action: "auth.denied",
              targetType: "email",
              targetId: emailHash,
              meta: { reason: "not_allowed", method: "dev_login" },
              now,
            });
            logger.info("auth.denied", {
              emailHash,
              reason: "not_allowed",
              method: "dev_login",
            });
            throw new ApiError("NOT_ALLOWED");
          }

          const ipHash = sessionService.hashIp(clientIp(request));
          const { token, session } = sessionService.create(
            outcome.user.id,
            request.headers.get("user-agent"),
            ipHash,
          );

          writeAudit(db, {
            actorUserId: outcome.user.id,
            action: "auth.dev_login",
            targetType: "user",
            targetId: outcome.user.id,
            // Never store the password, a password hash or the raw email.
            meta: null,
            now,
          });
          logger.info("auth.dev_login", { userId: outcome.user.id });

          return emptyResponse(
            204,
            [sessionService.cookie(token, session)],
            set.headers[REQUEST_ID_HEADER],
          );
        },
        { body: DevLoginBody },
      )
      // --- Session ---------------------------------------------------------
      .post(
        "/auth/logout",
        ({ currentUser, currentSession, set }) => {
          sessionService.deleteById(currentSession.id);
          logger.info("auth.logout", { userId: currentUser.id });
          return emptyResponse(
            204,
            [clearCookie(SESSION_COOKIE_NAME)],
            set.headers[REQUEST_ID_HEADER],
          );
        },
        { requireAuth: true },
      )
      .get(
        "/me",
        ({ currentUser, currentSession }): MeResponse => ({
          user: {
            id: currentUser.id,
            email: currentUser.email,
            name: currentUser.name,
            pictureUrl: currentUser.pictureUrl,
            isAdmin: currentUser.isAdmin,
          },
          session: {
            expiresAt: currentSession.expiresAt.toISOString(),
            absoluteExpiresAt:
              currentSession.absoluteExpiresAt.toISOString(),
          },
        }),
        { requireAuth: true },
      )
      // --- Admin: allowlist ------------------------------------------------
      .get(
        "/admin/allowlist",
        (): AdminAllowlistEntry[] => {
          const addedBy = alias(users, "added_by");
          const rows = db
            .select({
              email: allowedEmails.email,
              source: allowedEmails.source,
              createdAt: allowedEmails.createdAt,
              addedById: addedBy.id,
              addedByName: addedBy.name,
              userId: users.id,
              lastLoginAt: users.lastLoginAt,
            })
            .from(allowedEmails)
            .leftJoin(users, eq(users.email, allowedEmails.email))
            .leftJoin(addedBy, eq(addedBy.id, allowedEmails.addedByUserId))
            .orderBy(allowedEmails.email)
            .all();

          return rows.map((row) => ({
            email: row.email,
            source: row.source === "bootstrap" ? "bootstrap" : "admin",
            addedBy:
              row.addedById === null
                ? null
                : { id: row.addedById, name: row.addedByName ?? "" },
            createdAt: row.createdAt.toISOString(),
            userId: row.userId,
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
          }));
        },
        { requireAdmin: true },
      )
      .post(
        "/admin/allowlist",
        ({ body, set, currentUser }) => {
          const email = normalizeEmail(body.email);
          if (!isValidEmail(email)) {
            throw new ApiError("VALIDATION_FAILED", [
              { path: "/email", message: "must be a valid email address" },
            ]);
          }

          const now = clock.now();
          const inserted = db.transaction((tx) => {
            const rows = tx
              .insert(allowedEmails)
              .values({
                email,
                addedByUserId: currentUser.id,
                source: "admin",
                note: body.note ?? null,
                createdAt: new Date(now),
              })
              .onConflictDoNothing()
              .returning({ email: allowedEmails.email })
              .all();
            if (rows.length === 0) {
              return false;
            }
            writeAudit(tx, {
              actorUserId: currentUser.id,
              action: "allowlist.add",
              targetType: "email",
              targetId: email,
              meta: { note: body.note ?? null },
              now,
            });
            return true;
          });

          if (!inserted) {
            throw new ApiError("CONFLICT");
          }

          logger.info("admin.allowlist.add", {
            actorUserId: currentUser.id,
            targetEmailHash: sessionService.hashEmail(email),
          });
          set.status = 201;
          return {
            ...requireAllowlistEntry(email, now),
            addedBy: { id: currentUser.id, name: currentUser.name },
          } satisfies AdminAllowlistEntry;
        },
        { requireAdmin: true, body: AddAllowlistBody },
      )
      .delete(
        "/admin/allowlist/:email",
        async ({ params, currentUser, set }) => {
          const email = normalizeEmail(params.email);
          if (config.adminEmail !== null && email === config.adminEmail) {
            throw new ApiError("FORBIDDEN", [
              { path: "/email", message: "CANNOT_REMOVE_ADMIN" },
            ]);
          }

          const existing = db
            .select({ email: allowedEmails.email })
            .from(allowedEmails)
            .where(eq(allowedEmails.email, email))
            .limit(1)
            .get();
          if (existing === undefined) {
            throw new ApiError("NOT_FOUND");
          }

          const now = clock.now();
          const targetUser = db
            .select()
            .from(users)
            .where(eq(users.email, email))
            .limit(1)
            .get();

          const sessionsDeleted = db.transaction((tx) => {
            tx.delete(allowedEmails)
              .where(eq(allowedEmails.email, email))
              .run();
            const removed =
              targetUser === undefined
                ? 0
                : tx
                    .delete(sessions)
                    .where(eq(sessions.userId, targetUser.id))
                    .returning({ id: sessions.id })
                    .all().length;
            writeAudit(tx, {
              actorUserId: currentUser.id,
              action: "allowlist.remove",
              targetType: "email",
              targetId: email,
              meta: {
                userId: targetUser?.id ?? null,
                sessionsDeleted: removed,
              },
              now,
            });
            return removed;
          });

          if (targetUser !== undefined) {
            try {
              await revocation.revoke({
                userId: targetUser.id,
                email: targetUser.email,
              });
            } catch (error) {
              logger.warn("auth.revocation_failed", {
                userId: targetUser.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }

          logger.info("admin.allowlist.remove", {
            actorUserId: currentUser.id,
            targetEmailHash: sessionService.hashEmail(email),
            sessionsDeleted,
          });
          return emptyResponse(204, [], set.headers[REQUEST_ID_HEADER]);
        },
        { requireAdmin: true },
      )
      // --- Admin: users ----------------------------------------------------
      .get(
        "/admin/users",
        (): AdminUserEntry[] => {
          const now = clock.now();
          const nowDate = new Date(now);
          const rows = db
            .select({
              id: users.id,
              email: users.email,
              name: users.name,
              pictureUrl: users.pictureUrl,
              isAdmin: users.isAdmin,
              createdAt: users.createdAt,
              lastLoginAt: users.lastLoginAt,
            })
            .from(users)
            .orderBy(users.createdAt)
            .all();

          // Two simple queries instead of a correlated raw-SQL subquery: the
          // user table is tiny and this keeps timestamp mapping in drizzle.
          const counts = db
            .select({
              userId: sessions.userId,
              count: sql<number>`count(*)`,
            })
            .from(sessions)
            .where(
              and(
                isNull(sessions.revokedAt),
                gt(sessions.expiresAt, nowDate),
                gt(sessions.absoluteExpiresAt, nowDate),
              ),
            )
            .groupBy(sessions.userId)
            .all();
          const countByUser = new Map(
            counts.map((row) => [row.userId, Number(row.count)]),
          );

          return rows.map((row) => ({
            id: row.id,
            email: row.email,
            name: row.name,
            pictureUrl: row.pictureUrl,
            isAdmin: row.isAdmin,
            createdAt: row.createdAt.toISOString(),
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
            sessionCount: countByUser.get(row.id) ?? 0,
          }));
        },
        { requireAdmin: true },
      )
      .post(
        "/admin/users/:userId/revoke",
        async ({ params, currentUser, set }) => {
          const targetUser = db
            .select()
            .from(users)
            .where(eq(users.id, params.userId))
            .limit(1)
            .get();
          if (targetUser === undefined) {
            throw new ApiError("NOT_FOUND");
          }

          const now = clock.now();
          const sessionsDeleted = db.transaction((tx) => {
            const removed = tx
              .delete(sessions)
              .where(eq(sessions.userId, targetUser.id))
              .returning({ id: sessions.id })
              .all().length;
            writeAudit(tx, {
              actorUserId: currentUser.id,
              action: "user.revoke",
              targetType: "user",
              targetId: targetUser.id,
              meta: {
                emailHash: sessionService.hashEmail(targetUser.email),
                sessionsDeleted: removed,
              },
              now,
            });
            return removed;
          });

          try {
            await revocation.revoke({
              userId: targetUser.id,
              email: targetUser.email,
            });
          } catch (error) {
            logger.warn("auth.revocation_failed", {
              userId: targetUser.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }

          logger.info("admin.user.revoke", {
            actorUserId: currentUser.id,
            targetUserId: targetUser.id,
            sessionsDeleted,
          });
          return emptyResponse(204, [], set.headers[REQUEST_ID_HEADER]);
        },
        { requireAdmin: true },
      )
  );
}

/** Re-exported so rooms and later tasks can see the allowlist helper. */
export { isAllowlisted };
