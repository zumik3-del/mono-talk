/**
 * Minimal cookie helpers.
 *
 * Elysia's cookie jar is typed per route and hides the raw header; the session
 * and OAuth cookies are security-sensitive enough to serialise explicitly so
 * their attributes are visible in one place (design §6.4).
 */
export interface CookieOptions {
  /** Defaults to `/`. */
  readonly path?: string;
  /** Omit for a session cookie. */
  readonly maxAgeSeconds?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: "Lax" | "Strict" | "None";
}

/** Parses a request `Cookie` header into a name -> value map. */
export function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === null) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    if (name.length === 0) {
      continue;
    }
    let value = rawValue;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      // Keep the raw value: malformed encoding must not crash a request.
    }
    cookies.set(name, value);
  }
  return cookies;
}

/** Reads one cookie from a request header, or null when absent. */
export function readCookie(
  header: string | null,
  name: string,
): string | null {
  return parseCookies(header).get(name) ?? null;
}

function attributes(options: CookieOptions): string[] {
  const parts = [`Path=${options.path ?? "/"}`];
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  }
  if (options.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  if (options.secure !== false) {
    parts.push("Secure");
  }
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  return parts;
}

/** Serialises a `Set-Cookie` value with secure defaults. */
export function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  return [`${name}=${encodeURIComponent(value)}`, ...attributes(options)].join(
    "; ",
  );
}

/** Serialises a deletion (`Max-Age=0`) for the named cookie. */
export function clearCookie(name: string, path = "/"): string {
  return serializeCookie(name, "", { path, maxAgeSeconds: 0 });
}
