import { beforeAll, describe, expect, test } from "bun:test";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWK,
} from "jose";
import { createGoogleIdTokenVerifier } from "../src/auth/google";
import { loadConfig } from "../src/config";
import { sessions, users } from "../src/db/schema";
import {
  T0,
  TestClock,
  allow,
  createHarness,
  login,
  setCookies,
} from "./support/auth";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUER = "https://accounts.google.com";
const CLIENT_ID = "test-client";
const KID = "test-kid";

let signingKey: CryptoKey;
let publicJwk: JWK;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

interface JwksFetchCounter {
  calls: number;
}

/**
 * Serves a local JWKS for Google's certificate URL during `fn`.
 *
 * `createRemoteJWKSet` reads the global `fetch` when it loads the key set, so
 * the production verifier exercises the real jose signature/claim path against
 * a locally generated key. Every other URL falls through to the real fetch.
 */
async function withJwks<T>(
  jwk: JWK,
  fn: (counter: JwksFetchCounter) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const counter: JwksFetchCounter = { calls: 0 };
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (href === GOOGLE_JWKS_URL) {
      counter.calls += 1;
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return original(input, init);
  }) as typeof fetch;

  try {
    return await fn(counter);
  } finally {
    globalThis.fetch = original;
  }
}

function verifier(clock: TestClock = new TestClock()) {
  const config = loadConfig({
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "test-secret",
  });
  const built = createGoogleIdTokenVerifier(config, clock);
  if (built === null) {
    throw new Error("verifier is null with a configured client id");
  }
  return built;
}

interface TokenOptions {
  readonly key?: CryptoKey;
  readonly kid?: string;
  readonly issuer?: string;
  readonly audience?: string;
  readonly expiresInSeconds?: number;
  readonly payload?: Record<string, unknown>;
}

async function signToken(options: TokenOptions = {}): Promise<string> {
  const nowSeconds = Math.floor(T0 / 1_000);
  const payload: Record<string, unknown> = {
    email: "rider@example.com",
    email_verified: true,
    name: "Rider",
    ...options.payload,
  };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KID })
    .setIssuer(options.issuer ?? GOOGLE_ISSUER)
    .setAudience(options.audience ?? CLIENT_ID)
    .setSubject((payload["sub"] as string | undefined) ?? "sub-rider")
    .setIssuedAt(nowSeconds)
    .setExpirationTime(
      nowSeconds + (options.expiresInSeconds ?? 60 * 60),
    )
    .sign(options.key ?? signingKey);
}

/** Runs a verification expecting a jose error, and returns its code. */
async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      const code = (error as Error & { code?: string }).code;
      return typeof code === "string" ? code : error.message;
    }
    return "not-an-error";
  }
  throw new Error("expected the verifier to reject the token");
}

describe("production jose id_token verifier", () => {
  test("accepts a valid token from the locally served JWKS", async () => {
    await withJwks(publicJwk, async (counter) => {
      const claims = await verifier().verify(await signToken());
      expect(claims).toEqual({
        sub: "sub-rider",
        email: "rider@example.com",
        emailVerified: true,
        name: "Rider",
        pictureUrl: null,
      });
      // The production path really fetched the certificate set.
      expect(counter.calls).toBe(1);
    });
  });

  test("accepts the alternate Google issuer form and string email_verified", async () => {
    await withJwks(publicJwk, async () => {
      const claims = await verifier().verify(
        await signToken({
          issuer: "accounts.google.com",
          payload: { email_verified: "true" },
        }),
      );
      expect(claims.emailVerified).toBe(true);
    });
  });

  test("rejects a wrong issuer", async () => {
    await withJwks(publicJwk, async () => {
      const token = await signToken({
        issuer: "https://evil.example",
      });
      expect(await rejectionCode(verifier().verify(token))).toBe(
        "ERR_JWT_CLAIM_VALIDATION_FAILED",
      );
    });
  });

  test("rejects a wrong audience", async () => {
    await withJwks(publicJwk, async () => {
      const token = await signToken({ audience: "another-client" });
      expect(await rejectionCode(verifier().verify(token))).toBe(
        "ERR_JWT_CLAIM_VALIDATION_FAILED",
      );
    });
  });

  test("rejects an expired token beyond the five-minute tolerance", async () => {
    await withJwks(publicJwk, async () => {
      const token = await signToken({ expiresInSeconds: -10 * 60 });
      expect(await rejectionCode(verifier().verify(token))).toBe(
        "ERR_JWT_EXPIRED",
      );
    });
  });

  test("rejects a token signed by a different key", async () => {
    await withJwks(publicJwk, async () => {
      const token = await signToken({ key: otherKey });
      expect(await rejectionCode(verifier().verify(token))).toBe(
        "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
      );
    });
  });

  test("rejects a token without sub or email", async () => {
    await withJwks(publicJwk, async () => {
      const noEmail = await signToken({ payload: { email: undefined } });
      expect(await rejectionCode(verifier().verify(noEmail))).toBe(
        "id_token has no email",
      );

      const noSub = await signToken({ payload: { sub: "" } });
      expect(await rejectionCode(verifier().verify(noSub))).toBe(
        "id_token has no subject",
      );
    });
  });

  test("drives a real login end to end, including email_verified=false denial", async () => {
    await withJwks(publicJwk, async () => {
      const h = createHarness({ useProductionVerifier: true });
      try {
        allow(h, "rider@example.com");
        h.google.nextIdToken = await signToken();
        const accepted = await login(h, "rider@example.com");
        expect(accepted.response.status).toBe(302);
        expect(accepted.response.headers.get("location")).toBe(
          `${h.config.appOrigin}/rooms`,
        );
        expect(setCookies(accepted.response).length).toBeGreaterThan(0);
        expect(h.db.select().from(users).all()).toHaveLength(1);
        expect(h.db.select().from(sessions).all()).toHaveLength(1);

        h.google.nextIdToken = await signToken({
          payload: { email_verified: false },
        });
        const denied = await login(h, "rider@example.com");
        expect(denied.response.headers.get("location")).toBe(
          `${h.config.appOrigin}/login?error=email_unverified`,
        );
        expect(denied.sessionCookie).toBeNull();
        expect(h.db.select().from(users).all()).toHaveLength(1);
      } finally {
        h.cleanup();
      }
    });
  });
});
