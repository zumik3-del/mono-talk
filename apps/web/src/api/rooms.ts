import type {
  CreateRoomRequest,
  JoinResponse,
  RenameRoomRequest,
  RoomDetail,
  RoomSummary,
} from "@mono-talk/shared";
import { apiFetch } from "./client";

/** Room list (design §5.2 endpoint 8). */
export function fetchRooms(): Promise<RoomSummary[]> {
  return apiFetch<RoomSummary[]>("/rooms");
}

/** Creates a room; the caller is added as its owner. */
export function createRoom(name: string): Promise<RoomSummary> {
  const body: CreateRoomRequest = { name };
  return apiFetch<RoomSummary>("/rooms", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function renameRoom(
  roomId: string,
  name: string,
): Promise<RoomSummary> {
  const body: RenameRoomRequest = { name };
  return apiFetch<RoomSummary>(`/rooms/${encodeURIComponent(roomId)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** Pre-join roster and room summary. */
export function fetchRoom(roomId: string): Promise<RoomDetail> {
  return apiFetch<RoomDetail>(`/rooms/${encodeURIComponent(roomId)}`);
}

/** Mints a LiveKit token; also the idempotent token refresh (design §8.7). */
export function joinRoom(roomId: string): Promise<JoinResponse> {
  return apiFetch<JoinResponse>(
    `/rooms/${encodeURIComponent(roomId)}/join`,
    { method: "POST" },
  );
}

/** Records the leave for the roster; LiveKit disconnect is separate. */
export function leaveRoom(roomId: string): Promise<void> {
  return apiFetch<void>(`/rooms/${encodeURIComponent(roomId)}/leave`, {
    method: "POST",
  });
}
