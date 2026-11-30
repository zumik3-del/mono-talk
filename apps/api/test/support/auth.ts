import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Logger } from "../../src/logging";
import type { ApiConfig } from "../../src/config";
import { createApp } from "../../src/app";
import { loadConfig } from "../../src/config";
import { ensureAdminBootstrap } from "../../src/db/bootstrap";
import { allowedEmails } from "../../src/db/schema";
import type {
  GoogleCodeExchangeRequest,
  GoogleIdentityClaims,
  GoogleIdTokenVerifier,
  GoogleOAuthClient,
} from "../../src/auth/google";
import type {
  RevocationHook,
  RevocationTarget,
} from "../../src/auth/revocation";
import type { RoomsOverrides } from "../../src/rooms";
import { silentLogger } from "../../src/logging";
import { createMigratedDatabase } from "./database";

/**
 * Shared harness for the auth integration suites.
 *
 * The production auth plugin is always the one under test; only the Google
 * boundary, the clock, the revocation hook and the logger are injected. Passing
 * `useProductionVerifier` leaves the id_token verifier unset so `authRoutes`
 * builds the real `jose` verifier (the JWKS fetch is stubbed per test).
 */
export const T0 = Date.UTC(2026, 10, 30, 10, 0, 0);
/**
 * Deployment-strength fixtures: the harness enables the test-only dev login in
 * many suites, which makes an https origin and a 32+ char salt mandatory
 * regardless of NODE_ENV. Keeping one set keeps every suite on the same
 * configuration and exercises the guarded path.
 */
export const APP_ORIGIN = "https://localhost:5173";
export const ADMIN_EMAIL = "admin@example.com";
export const TEST_IP = "203.0.113.5";
export const TEST_SALT = "0123456789abcdef0123456789abcdef";

export class TestClock {
  constructor(public current: number = T0) {}
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}

export class FakeGoogle implements GoogleOAuthClient {
  readonly exchanges: GoogleCodeExchangeRequest[] = [];
  nextIdToken = "fake-id-token";

  authorizationUrl(request: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
  }): string {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("state", request.state);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("redirect_uri", request.redirectUri);
    return url.toString();
  }

  async exchangeCode(
    request: GoogleCodeExchangeRequest,
  ): Promise<{ idToken: string }> {
    this.exchanges.push(request);
    return { idToken: this.nextIdToken };
  }
}

export class FakeVerifier implements GoogleIdTokenVerifier {
  claims: GoogleIdentityClaims | Error = {
    sub: "sub-rider",
    email: "rider@example.com",
    emailVerified: true,
    name: "Rider",
    pictureUrl: null,
  };

  async verify(idToken: string): Promise<GoogleIdentityClaims> {
    if (idToken !== "fake-id-token") {
      throw new Error("unexpected id_token");
    }
    if (this.claims instanceof Error) {
      throw this.claims;
    }
    return this.claims;
  }
}

export class FakeRevocation implements RevocationHook {
  readonly targets: RevocationTarget[] = [];
  async revoke(target: RevocationTarget): Promise<void> {
    this.targets.push(target);
  }
}

export interface Harness {
  readonly app: ReturnType<typeof createApp>;
  readonly db: ReturnType<typeof createMigratedDatabase>["handle"]["db"];
  readonly config: ApiConfig;
  readonly clock: TestClock;
  readonly google: FakeGoogle;
  readonly verifier: FakeVerifier;
  readonly revocation: FakeRevocation;
  /** Logger the app was built with; silent unless one was injected. */
  readonly logger: Logger;
  cleanup(): void;
}

export interface HarnessLiveKitEnv {
  readonly url?: string;
  readonly apiKey?: string;
  readonly apiSecret?: string;
}

/**
 * Opt-in `DEV_LOGIN_EMAIL`/`DEV_LOGIN_PASSWORD` values for the test-only login.
 * `second` additionally sets `DEV_LOGIN_SECOND_EMAIL`/`DEV_LOGIN_SECOND_PASSWORD`.
 */
export interface HarnessDevLoginEnv {
  readonly email?: string;
  readonly password?: string;
  readonly second?: {
    readonly email: string;
    readonly password: string;
  };
}

/** Opt-in Google OAuth credentials; `null` leaves `GOOGLE_*` unset. */
export interface HarnessGoogleEnv {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface HarnessOptions {
  readonly adminEmail?: string;
  readonly appOrigin?: string;
  readonly clock?: TestClock;
  readonly logger?: Logger;
  readonly google?: FakeGoogle;
  readonly verifier?: FakeVerifier;
  readonly revocation?: FakeRevocation;
  /** LiveKit service/verifier fakes for the rooms plugin (no network). */
  readonly rooms?: RoomsOverrides;
  /**
   * Leave `auth.revocation` unset so app.ts builds the real
   * `createLiveKitRevocationHook` over the injected rooms LiveKit service.
   */
  readonly useRealRevocation?: boolean;
  /** LiveKit credentials for `config.livekit` (token adapter, guard tests). */
  readonly livekitEnv?: HarnessLiveKitEnv;
  /**
   * Google OAuth credentials for `config.google`; defaults to the test client
   * pair and `null` leaves both `GOOGLE_*` variables unset.
   */
  readonly googleEnv?: HarnessGoogleEnv | null;
  /**
   * Opt-in test-only local login (`DEV_LOGIN_EMAIL`/`DEV_LOGIN_PASSWORD`, plus
   * the optional `DEV_LOGIN_SECOND_*` pair). Omitted (the default) leaves the
   * feature disabled, exactly like production without those variables;
   * process.env is never touched.
   */
  readonly devLogin?: HarnessDevLoginEnv | null;
  /** Exact paths that skip the global CSRF Origin check. */
  readonly csrfExemptPaths?: readonly string[];
  /**
   * Leave `idTokenVerifier` unset so the auth plugin builds the production
   * `jose` verifier. The injected `verifier` field then goes unused.
   */
  readonly useProductionVerifier?: boolean;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const temp = createMigratedDatabase();
  const adminEmail = options.adminEmail ?? ADMIN_EMAIL;
  const appOrigin = options.appOrigin ?? APP_ORIGIN;
  const livekitEnv = options.livekitEnv ?? {};
  const googleEnv =
    options.googleEnv === null
      ? null
      : options.googleEnv ?? {
          clientId: "test-client",
          clientSecret: "test-secret",
        };
  const devLoginEnv = options.devLogin ?? null;
  const config = loadConfig({
    NODE_ENV: "test",
    ADMIN_EMAIL: adminEmail,
    APP_ORIGIN: appOrigin,
    SESSION_IP_SALT: TEST_SALT,
    ...(googleEnv === null
      ? {}
      : {
          GOOGLE_CLIENT_ID: googleEnv.clientId,
          GOOGLE_CLIENT_SECRET: googleEnv.clientSecret,
        }),
    ...(devLoginEnv === null
      ? {}
      : {
          ...(devLoginEnv.email === undefined
            ? {}
            : { DEV_LOGIN_EMAIL: devLoginEnv.email }),
          ...(devLoginEnv.password === undefined
            ? {}
            : { DEV_LOGIN_PASSWORD: devLoginEnv.password }),
          ...(devLoginEnv.second === undefined
            ? {}
            : {
                DEV_LOGIN_SECOND_EMAIL: devLoginEnv.second.email,
                DEV_LOGIN_SECOND_PASSWORD: devLoginEnv.second.password,
              }),
        }),
    ...(livekitEnv.url === undefined ? {} : { LIVEKIT_URL: livekitEnv.url }),
    ...(livekitEnv.apiKey === undefined
      ? {}
      : { LIVEKIT_API_KEY: livekitEnv.apiKey }),
    ...(livekitEnv.apiSecret === undefined
      ? {}
      : { LIVEKIT_API_SECRET: livekitEnv.apiSecret }),
  });
  ensureAdminBootstrap(temp.handle.db, config.adminEmail ?? adminEmail, new Date(T0));

  const clock = options.clock ?? new TestClock();
  const google = options.google ?? new FakeGoogle();
  const verifier = options.verifier ?? new FakeVerifier();
  const revocation = options.revocation ?? new FakeRevocation();
  const logger = options.logger ?? silentLogger;
  const app = createApp({
    version: "test",
    uptime: () => 0,
    database: temp.handle,
    config,
    logger,
    ...(options.csrfExemptPaths === undefined
      ? {}
      : { csrfExemptPaths: options.csrfExemptPaths }),
    ...(options.rooms === undefined ? {} : { rooms: options.rooms }),
    auth: {
      clock,
      google,
      logger,
      ...(options.useRealRevocation ? {} : { revocation }),
      ...(options.useProductionVerifier ? {} : { idTokenVerifier: verifier }),
    },
  });

  return {
    app,
    db: temp.handle.db,
    config,
    clock,
    google,
    verifier,
    revocation,
    logger,
    cleanup: temp.cleanup,
  };
}

export function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const raw = response.headers.get("set-cookie");
  return raw === null ? [] : [raw];
}

export function cookieValue(
  cookies: readonly string[],
  name: string,
): string | null {
  const prefix = `${name}=`;
  for (const cookie of cookies) {
    if (cookie.startsWith(prefix)) {
      const raw = cookie.slice(prefix.length, cookie.indexOf(";"));
      return decodeURIComponent(raw);
    }
  }
  return null;
}

export function cookieHeader(
  cookies: readonly string[],
  name: string,
): {
  readonly value: string;
  readonly header: string;
} | null {
  const value = cookieValue(cookies, name);
  return value === null
    ? null
    : { value, header: `${name}=${encodeURIComponent(value)}` };
}

/** Mirrors SessionService.hashEmail with the harness salt. */
export function hashEmail(email: string): string {
  return createHash("sha256")
    .update(`${email.trim().toLowerCase()}${TEST_SALT}`)
    .digest("hex");
}

export function allow(h: Harness, email: string): void {
  h.db
    .insert(allowedEmails)
    .values({
      email: email.toLowerCase(),
      source: "admin",
      createdAt: new Date(T0),
    })
    .onConflictDoNothing()
    .run();
}

export function disallow(h: Harness, email: string): void {
  h.db
    .delete(allowedEmails)
    .where(eq(allowedEmails.email, email.toLowerCase()))
    .run();
}

export function url(path: string, origin: string = APP_ORIGIN): string {
  return `${origin}${path}`;
}

export interface StartResult {
  readonly response: Response;
  readonly state: string | null;
  readonly oauthCookie: string | null;
}

export async function startLogin(
  h: Harness,
  options: { next?: string; ip?: string } = {},
): Promise<StartResult> {
  const target = new URL(url("/auth/google/start", h.config.appOrigin));
  if (options.next !== undefined) {
    target.searchParams.set("next", options.next);
  }
  const response = await h.app.handle(
    new Request(target.toString(), {
      headers: { "x-forwarded-for": options.ip ?? TEST_IP },
    }),
  );
  const cookies = setCookies(response);
  const oauth = cookieHeader(cookies, "__Host-mt_oauth");
  return {
    response,
    state: oauth?.value ?? null,
    oauthCookie: oauth?.header ?? null,
  };
}

export interface FinishOptions {
  email?: string;
  sub?: string;
  emailVerified?: boolean;
  cookieState?: string | null;
  ip?: string;
  code?: string | null;
  error?: string;
  cookie?: string | null;
}

export async function finishLogin(
  h: Harness,
  state: string | null,
  options: FinishOptions = {},
): Promise<Response> {
  const email = options.email ?? "rider@example.com";
  h.verifier.claims = {
    sub: options.sub ?? `sub-${email}`,
    email,
    emailVerified: options.emailVerified ?? true,
    name: "Rider",
    pictureUrl: null,
  };

  const target = new URL(url("/auth/google/callback", h.config.appOrigin));
  if (options.code !== null) {
    target.searchParams.set("code", options.code ?? "auth-code");
  }
  if (state !== null) {
    target.searchParams.set("state", state);
  }
  if (options.error !== undefined) {
    target.searchParams.set("error", options.error);
  }
  const cookieState =
    options.cookieState === undefined ? state : options.cookieState;

  const headers = new Headers({
    "x-forwarded-for": options.ip ?? TEST_IP,
  });
  if (cookieState !== null) {
    headers.set(
      "cookie",
      `__Host-mt_oauth=${encodeURIComponent(cookieState)}`,
    );
  }
  if (options.cookie !== undefined && options.cookie !== null) {
    headers.append("cookie", options.cookie);
  }

  return h.app.handle(new Request(target.toString(), { headers }));
}

/** Default credentials for the test-only local login. */
export const DEV_LOGIN_EMAIL = "dev@example.com";
export const DEV_LOGIN_PASSWORD = "dev-password-1";
/** Optional second test-only local login account (two-device calls). */
export const DEV_LOGIN_SECOND_EMAIL = "dev2@example.com";
export const DEV_LOGIN_SECOND_PASSWORD = "dev-password-2";

export interface DevLoginOptions {
  email?: string;
  password?: string;
  ip?: string;
  /** `null` sends no Origin header; defaults to the configured app origin. */
  origin?: string | null;
}

/** `POST /auth/dev-login` through the production CSRF layer. */
export function postDevLogin(
  h: Harness,
  options: DevLoginOptions = {},
): Promise<Response> {
  return mutate(h, "/auth/dev-login", {
    method: "POST",
    origin:
      options.origin === undefined ? h.config.appOrigin : options.origin,
    body: {
      email: options.email ?? DEV_LOGIN_EMAIL,
      password: options.password ?? DEV_LOGIN_PASSWORD,
    },
    ...(options.ip === undefined ? {} : { ip: options.ip }),
  });
}

export interface LoginResult {
  readonly response: Response;
  readonly state: string | null;
  readonly cookie: string | null;
  readonly sessionCookie: string | null;
}

export async function login(
  h: Harness,
  email: string,
  options: Omit<FinishOptions, "email"> = {},
): Promise<LoginResult> {
  const start = await startLogin(h, { ip: options.ip });
  const response = await finishLogin(h, start.state, { ...options, email });
  const session = cookieHeader(setCookies(response), "__Host-mt_session");
  return {
    response,
    state: start.state,
    sessionCookie: session?.value ?? null,
    cookie: session?.header ?? null,
  };
}

export function getWithSession(
  h: Harness,
  path: string,
  cookie: string | null,
  ip: string = TEST_IP,
): Promise<Response> {
  const headers = new Headers({ "x-forwarded-for": ip });
  if (cookie !== null) {
    headers.set("cookie", cookie);
  }
  return h.app.handle(
    new Request(url(path, h.config.appOrigin), { headers }),
  );
}

export interface MutateOptions {
  method: string;
  cookie?: string | null;
  origin?: string | null;
  body?: unknown;
  ip?: string;
}

export function mutate(
  h: Harness,
  path: string,
  options: MutateOptions,
): Promise<Response> {
  const headers = new Headers({
    "x-forwarded-for": options.ip ?? TEST_IP,
  });
  if (options.cookie !== undefined && options.cookie !== null) {
    headers.set("cookie", options.cookie);
  }
  if (options.origin !== null) {
    headers.set("origin", options.origin ?? h.config.appOrigin);
  }
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  return h.app.handle(
    new Request(url(path, h.config.appOrigin), {
      method: options.method,
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
}

export async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as {
    error: { code: string };
  };
  return body.error.code;
}
