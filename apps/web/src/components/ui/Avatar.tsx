import type { ReactElement } from "react";
import { cn } from "./cn";

/** Avatar diameter; `sm` is the header size, `lg` the dialog profile size. */
export type AvatarSize = "sm" | "md" | "lg";

const BASE =
  "grid shrink-0 place-items-center overflow-hidden rounded-full border bg-surface-raised font-semibold text-secondary";

const SIZES: Readonly<Record<AvatarSize, string>> = {
  sm: "size-8 text-sm",
  md: "size-9 text-sm",
  lg: "size-12 text-base",
};

export interface AvatarProps {
  /** Display name; its first character is the fallback initial. */
  readonly name: string;
  /** Picture URL; falls back to the initial when null or empty. */
  readonly pictureUrl?: string | null;
  /** Diameter; defaults to `sm`. */
  readonly size?: AvatarSize;
  /** Draws the accent "speaking" ring used in the rider list. */
  readonly speaking?: boolean;
  /** Extra classes appended to the size's token classes. */
  readonly className?: string;
}

/**
 * Round identity mark: the rider's picture, or the initial of their name.
 *
 * The decorative `<img>` carries an empty `alt` because the adjacent name is
 * the accessible label; `speaking` swaps the neutral border for the
 * `mic-speaking` token ring without changing layout.
 */
export function Avatar({
  name,
  pictureUrl,
  size = "sm",
  speaking = false,
  className,
}: AvatarProps): ReactElement {
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className={cn(
        BASE,
        SIZES[size],
        speaking
          ? "border-mic-speaking text-mic-speaking ring-2 ring-mic-speaking"
          : "border-line",
        className,
      )}
    >
      {pictureUrl !== null && pictureUrl !== undefined && pictureUrl !== "" ? (
        <img
          src={pictureUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
        />
      ) : (
        initial
      )}
    </span>
  );
}
