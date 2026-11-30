/**
 * Joins class names, dropping empty values.
 *
 * The primitives below compose a fixed token-based class list with a caller's
 * `className`; this keeps that composition readable without a dependency.
 */
export function cn(
  ...parts: ReadonlyArray<string | false | null | undefined>
): string {
  return parts.filter((part): part is string => Boolean(part)).join(" ");
}
