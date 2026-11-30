/**
 * Methods that mutate state and must carry a same-origin `Origin` header
 * (design §6.4). Shared by the global CSRF hook and the admin rate limit so the
 * two can never drift apart.
 */
export const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
