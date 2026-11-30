import type {
  AdminAllowlistEntry,
  MeResponse,
} from "@mono-talk/shared";
import { apiFetch } from "./client";

/** Body of `GET /api/me` (design §5.3). */
export function fetchMe(): Promise<MeResponse> {
  return apiFetch<MeResponse>("/me");
}

/** Revokes the current session row and clears the cookie. */
export function logout(): Promise<void> {
  return apiFetch<void>("/auth/logout", { method: "POST" });
}

/** Browser entry point for the Google consent redirect. */
export function googleLoginUrl(next: string): string {
  const base: string = import.meta.env.VITE_API_BASE_URL ?? "/api";
  return `${base}/auth/google/start?next=${encodeURIComponent(next)}`;
}

/** Login methods this deployment can complete; from `GET /api/auth/methods`. */
export interface LoginMethods {
  readonly google: boolean;
  readonly local: boolean;
}

/** Which sign-in forms the login page should render. */
export function fetchLoginMethods(): Promise<LoginMethods> {
  return apiFetch<LoginMethods>("/auth/methods");
}

/**
 * Test-only local login: the API answers 204 and sets the normal session
 * cookie, so the page then reloads into the signed-in route.
 */
export function devLogin(email: string, password: string): Promise<void> {
  return apiFetch<void>("/auth/dev-login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}

/** Entry of `GET /api/admin/users`; mirrors the API's AdminUserEntry. */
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

export function fetchAllowlist(): Promise<AdminAllowlistEntry[]> {
  return apiFetch<AdminAllowlistEntry[]>("/admin/allowlist");
}

export function addAllowedEmail(
  email: string,
): Promise<AdminAllowlistEntry> {
  return apiFetch<AdminAllowlistEntry>("/admin/allowlist", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export function removeAllowedEmail(email: string): Promise<void> {
  return apiFetch<void>(
    `/admin/allowlist/${encodeURIComponent(email)}`,
    { method: "DELETE" },
  );
}

export function fetchAdminUsers(): Promise<AdminUserEntry[]> {
  return apiFetch<AdminUserEntry[]>("/admin/users");
}

export function revokeUser(userId: string): Promise<void> {
  return apiFetch<void>(
    `/admin/users/${encodeURIComponent(userId)}/revoke`,
    { method: "POST" },
  );
}
