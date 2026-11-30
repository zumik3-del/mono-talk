import { useEffect, useRef } from "react";
import { RoomEvent, Track, type RemoteTrack, type Room } from "livekit-client";

/**
 * Plays every subscribed remote audio track (design §8.5, §9.1).
 *
 * `RoomAudioRenderer` from `@livekit/components-react` would pull a second
 * component library into the bundle for one `<audio>` element per track; this
 * is the same behaviour in ~40 lines and keeps the bundle lean.
 */
export function RemoteAudio({ room }: { readonly room: Room }) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const attach = (track: RemoteTrack): void => {
      if (track.kind !== Track.Kind.Audio) {
        return;
      }
      const element = track.attach();
      element.autoplay = true;
      element.setAttribute("playsinline", "true");
      container.appendChild(element);
    };

    const detach = (track: RemoteTrack): void => {
      for (const element of track.detach()) {
        element.remove();
      }
    };

    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.track !== undefined) {
          attach(publication.track as RemoteTrack);
        }
      }
    }

    room.on(RoomEvent.TrackSubscribed, attach);
    room.on(RoomEvent.TrackUnsubscribed, detach);

    return () => {
      room.off(RoomEvent.TrackSubscribed, attach);
      room.off(RoomEvent.TrackUnsubscribed, detach);
      container.replaceChildren();
    };
  }, [room]);

  return <div ref={containerRef} hidden aria-hidden="true" />;
}
