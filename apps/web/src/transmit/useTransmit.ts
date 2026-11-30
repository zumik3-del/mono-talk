import { useSyncExternalStore } from "react";
import type { TransmitController, TransmitSnapshot } from "./controller";

/** React binding for the transmit controller (design §8.3). */
export function useTransmitSnapshot(
  controller: TransmitController,
): TransmitSnapshot {
  return useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
}
