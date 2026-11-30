import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { IconButton } from "../src/components/ui/IconButton";

/**
 * Type-level contracts of the primitive layer (#2848) that a runtime assertion
 * cannot express. `tsc` covers this file (it is a `.ts` test); an unused
 * `@ts-expect-error` fails `bun run typecheck`, so the guarantee is enforced.
 */
describe("primitive type contracts", () => {
  test("IconButton rejects a missing accessible name", () => {
    // @ts-expect-error `label` is required: an icon-only control has no text name.
    expect(() => createElement(IconButton, { children: "✕" })).not.toThrow();
  });
});
