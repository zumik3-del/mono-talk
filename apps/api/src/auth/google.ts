import { createRemoteJWKSet, jwtVerify } from "jose";
import type { ApiConfig } from "../config";
import type { Clock } from "./clock";

/** Identity claims the API needs from a Google id_token (design §6.1). */
export interface GoogleIdentityClaims {
  readonly sub: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly name: string;
  readonly pictureUrl: string | null;
}

export interface GoogleAuthorizationRequest {
  readonly state: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
}

export interface GoogleCodeExchangeRequest {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

/**
 * Google OAuth boundary.
 *
 * Injected so integration tests exercise the whole login flow without Google;
 * the default implementation talks to accounts.google.com.
 */
export interface GoogleOAuthClient {
  /** Builds the consent-screen URL (302 target for `start`). */
  authorizationUrl(request: GoogleAuthorizationRequest): string;
  /** Exchanges an authorization code for an id_token. */
  exchangeCode(request: GoogleCodeExchangeRequest): Promise<{ idToken: string }>;
}

/**
 * id_token verification boundary.
 *
 * The default verifies signature, issuer, audience and expiry through `jose`;
 * tests inject a verifier returning fixed claims.
 */
export interface GoogleIdTokenVerifier {
  verify(idToken: string): Promise<GoogleIdentityClaims>;
}

const AUTHORIZATION_ENDPOINT =
  "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

/** Google's OAuth client, or null when the deployment is not configured. */
export function createGoogleOAuthClient(
  config: ApiConfig,
  fetchImpl: typeof fetch = fetch,
): GoogleOAuthClient | null {
  const clientId = config.google.clientId;
  const clientSecret = config.google.clientSecret;
  if (clientId === null || clientSecret === null) {
    return null;
  }

  return {
    authorizationUrl({ state, codeChallenge, redirectUri }) {
      const url = new URL(AUTHORIZATION_ENDPOINT);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "openid email profile");
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      // Shared helmets: never silently reuse the last Google account.
      url.searchParams.set("prompt", "select_account");
      return url.toString();
    },

    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const response = await fetchImpl(TOKEN_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          code,
          code_verifier: codeVerifier,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });

      if (!response.ok) {
        throw new Error(`google token exchange failed: HTTP ${response.status}`);
      }

      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) {
        throw new Error("google token response is not an object");
      }
      const idToken = (body as Record<string, unknown>)["id_token"];
      if (typeof idToken !== "string" || idToken.length === 0) {
        throw new Error("google token response has no id_token");
      }
      return { idToken };
    },
  };
}

/** Google id_token verifier backed by `jose`, or null when unconfigured. */
export function createGoogleIdTokenVerifier(
  config: ApiConfig,
  clock: Clock,
): GoogleIdTokenVerifier | null {
  const clientId = config.google.clientId;
  if (clientId === null) {
    return null;
  }

  const jwks = createRemoteJWKSet(new URL(JWKS_URL));

  return {
    async verify(idToken) {
      const { payload } = await jwtVerify(idToken, jwks, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: clientId,
        clockTolerance: "5m",
        currentDate: new Date(clock.now()),
      });

      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        throw new Error("id_token has no subject");
      }
      if (typeof payload.email !== "string" || payload.email.length === 0) {
        throw new Error("id_token has no email");
      }

      const verified = payload.email_verified;
      const emailVerified = verified === true || verified === "true";

      return {
        sub: payload.sub,
        email: payload.email,
        emailVerified,
        name: typeof payload.name === "string" ? payload.name : "",
        pictureUrl:
          typeof payload.picture === "string" ? payload.picture : null,
      };
    },
  };
}
