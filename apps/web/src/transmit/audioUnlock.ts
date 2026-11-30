/**
 * Shared AudioContext handed from the room-list tap to the call.
 *
 * Chrome only honours `resume()` inside a user gesture, so the context is
 * created and resumed on the room card (a click) and taken over by the
 * transmit controller when the call starts. This module must not import
 * LiveKit: the rooms list is in the initial bundle and must not pull the call
 * chunk in (design §8.5).
 */

let sharedContext: AudioContext | null = null;

function createContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") {
    return null;
  }
  try {
    return new AudioContext({ sampleRate: 48_000 });
  } catch {
    try {
      return new AudioContext();
    } catch {
      return null;
    }
  }
}

/**
 * Creates or resumes the shared context and returns it. Call inside the click
 * gesture that opens a room; a later controller takes it with
 * `takeAudioContext()`.
 */
export function unlockAudio(): AudioContext | null {
  if (sharedContext === null || sharedContext.state === "closed") {
    sharedContext = createContext();
  }
  const context = sharedContext;
  if (context !== null && context.state === "suspended") {
    void context.resume().catch(() => undefined);
  }
  return context;
}

/** Hands the shared context to the caller and clears the module slot. */
export function takeAudioContext(): AudioContext | null {
  const context = sharedContext;
  sharedContext = null;
  return context;
}
