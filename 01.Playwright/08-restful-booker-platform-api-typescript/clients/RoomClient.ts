import { APIResponse } from '@playwright/test';
import { ApiClient, ensureOk, jsonOrNull } from '../core/apiClient';
import { Api } from '../data/endpoints';
import { RoomPayload } from '../data/testData';

export interface Room {
  roomid: number;
  roomName: string;
  type: string;
  accessible: boolean;
  roomPrice: number;
  features: string[];
  description: string;
  image: string;
}

export class RoomClient extends ApiClient {
  list(): Promise<APIResponse> {
    return this.get(Api.room.base);
  }

  getById(id: number): Promise<APIResponse> {
    return this.get(Api.room.byId(id));
  }

  create(payload: Partial<RoomPayload>): Promise<APIResponse> {
    return this.post(Api.room.base, { data: payload });
  }

  update(id: number, payload: Partial<Room>): Promise<APIResponse> {
    return this.put(Api.room.byId(id), { data: { roomid: id, ...payload } });
  }

  remove(id: number): Promise<APIResponse> {
    return this.delete(Api.room.byId(id));
  }

  /**
   * Deletes a room found by its name, and says nothing if there is none.
   *
   * This exists so cleanup can be registered *before* the room is created.
   * The id is only known once the create response has been received and
   * parsed, so an undo that waits for it leaves a window: a response that
   * never arrives, or an assertion that throws in between, would leak the room
   * onto the shared instance. Registering a name-based undo up front removes
   * that window entirely.
   *
   * Returns the delete response (or null when there was nothing to delete) so
   * the janitor can report a cleanup the service refused.
   */
  async removeByNameAsync(roomName: string): Promise<APIResponse | null> {
    const rooms = await this.listRoomsAsync();
    const match = rooms.find((room) => room.roomName === roomName);
    return match ? this.remove(match.roomid) : null;
  }

  async listRoomsAsync(): Promise<Room[]> {
    const response = await ensureOk(await this.list(), 'Listing rooms');
    const body = (await response.json()) as { rooms: Room[] };
    return body.rooms;
  }

  /**
   * Creates a room and returns it, as the service echoed it back.
   *
   * The create endpoint answers 201 with the new room, id included, so nothing
   * has to be read back. (It used to answer `{"success": true}` and the id had
   * to be recovered from the collection by name. The unique name buildRoom()
   * generates is still what cleanup is registered against.)
   */
  async createRoomAsync(payload: RoomPayload): Promise<Room> {
    let response = await this.create(payload);

    /**
     * One retry, and only for a 5xx.
     *
     * The host returned a single 500 "An unexpected error occurred" during a
     * full run. Concurrency was the obvious suspect and it was checked: 22
     * rooms created four-at-a-time and then sequentially, every one accepted. So
     * this is an occasional hiccup from a free-tier host, not a race worth
     * designing around, and one retry is enough to stop it derailing a run.
     *
     * Deliberately narrow. A 4xx is the service answering correctly and must
     * never be retried - that would turn a real validation failure into a
     * confusing timeout.
     */
    if (response.status() >= 500) {
      response = await this.create(payload);
    }

    if (!response.ok()) {
      throw new Error(`Room creation failed with ${response.status()}: ${await response.text()}`);
    }

    const created = await jsonOrNull<Room>(response);
    if (!created || typeof created.roomid !== 'number') {
      throw new Error(`Room creation answered ${response.status()} without the room: ${await response.text()}`);
    }
    return created;
  }
}
