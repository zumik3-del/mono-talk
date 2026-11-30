import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Opaque cookie token: 32 random bytes, base64url encoded (design §6.4, I4). */
export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

/** SHA-256 hex digest; used for session ids and hashed emails/IPs. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Compares two secrets in constant time.
 *
 * Both values are hashed to a fixed 32-byte digest first, so the comparison
 * neither leaks the length through an early return nor throws on a length
 * mismatch (which `timingSafeEqual` does for raw buffers).
 */
export function secureEquals(a: string, b: string): boolean {
  const digest = (value: string): Buffer =>
    createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** PKCE S256 code challenge for a verifier (design §6.1). */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * UUIDv7 generator (design §4.1: ids sort by creation and are URL-safe).
 *
 * 48-bit big-endian Unix milliseconds, version 7, RFC 4122 variant, the rest
 * random. No dependency needed for a ten-line function.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  randomBytes(16).forEach((value, index) => {
    bytes[index] = value;
  });

  const view = new DataView(bytes.buffer);
  const timestamp = BigInt(now);
  view.setUint32(0, Number((timestamp >> 16n) & 0xffffffffn));
  view.setUint16(4, Number(timestamp & 0xffffn));
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);

  let hex = "";
  for (let index = 0; index < bytes.length; index += 1) {
    hex += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
