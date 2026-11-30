import { useEffect, useRef } from "react";
import type { CallSession } from "./session";

/**
 * Plays every subscribed remote audio track (design §8.5, §9.1).
 *
 * The wiring lives on the session (`attachRemoteAudio`), so this component
 * never touches the LiveKit room. `RoomAudioRenderer` from
 * `@livekit/components-react` would pull a second component library into the
 * bundle for one `<audio>` element per track; this is the same behaviour in a
 * few lines and keeps the bundle lean.
 */
export function RemoteAudio({ session }: { readonly session: CallSession }) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }
    return session.attachRemoteAudio(container);
  }, [session]);

  return <div ref={containerRef} hidden aria-hidden="true" />;
}
