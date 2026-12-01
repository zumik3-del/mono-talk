import type { JoinResponse, RoomSummary } from "@mono-talk/shared";

export type RenameCall = { roomId: string; name: string };

export type RoomsApiState = {
  rooms: RoomSummary[];
  error: unknown;
  createError: unknown;
  createResult: RoomSummary | null;
  renameError: unknown;
  renameResult: RoomSummary | null;
  joinError: unknown;
  joinGate: Promise<void> | null;
  joinResult: (() => JoinResponse) | null;
  leaveError: unknown;
  leaveGate: Promise<void> | null;
  fetchCalls: number;
  createCalls: string[];
  renameCalls: RenameCall[];
  joinCalls: number;
  leaveCalls: number;
};

function emptyState(): RoomsApiState {
  return {
    rooms: [],
    error: null,
    createError: null,
    createResult: null,
    renameError: null,
    renameResult: null,
    joinError: null,
    joinGate: null,
    joinResult: null,
    leaveError: null,
    leaveGate: null,
    fetchCalls: 0,
    createCalls: [],
    renameCalls: [],
    joinCalls: 0,
    leaveCalls: 0,
  };
}

export const roomsApi: RoomsApiState = emptyState();

export function resetRoomsApi(): void {
  Object.assign(roomsApi, emptyState());
}

function forbidden(name: string): never {
  throw new Error(`${name} must not be called`);
}

export function createRoomsApiMock(): Record<string, unknown> {
  return {
    fetchRooms: async (): Promise<RoomSummary[]> => {
      roomsApi.fetchCalls += 1;
      if (roomsApi.error !== null) {
        throw roomsApi.error;
      }
      return roomsApi.rooms;
    },
    createRoom: async (name: string): Promise<RoomSummary> => {
      roomsApi.createCalls.push(name);
      if (roomsApi.createError !== null) {
        throw roomsApi.createError;
      }
      if (roomsApi.createResult === null) {
        return forbidden("createRoom");
      }
      return roomsApi.createResult;
    },
    renameRoom: async (roomId: string, name: string): Promise<RoomSummary> => {
      roomsApi.renameCalls.push({ roomId, name });
      if (roomsApi.renameError !== null) {
        throw roomsApi.renameError;
      }
      if (roomsApi.renameResult === null) {
        return forbidden("renameRoom");
      }
      return roomsApi.renameResult;
    },
    fetchRoom: async (): Promise<never> => forbidden("fetchRoom"),
    joinRoom: async (): Promise<JoinResponse> => {
      roomsApi.joinCalls += 1;
      if (roomsApi.joinGate !== null) {
        await roomsApi.joinGate;
      }
      if (roomsApi.joinError !== null) {
        throw roomsApi.joinError;
      }
      if (roomsApi.joinResult === null) {
        return forbidden("joinRoom");
      }
      return roomsApi.joinResult();
    },
    leaveRoom: async (): Promise<void> => {
      roomsApi.leaveCalls += 1;
      if (roomsApi.leaveGate !== null) {
        await roomsApi.leaveGate;
      }
      if (roomsApi.leaveError !== null) {
        throw roomsApi.leaveError;
      }
    },
  };
}
