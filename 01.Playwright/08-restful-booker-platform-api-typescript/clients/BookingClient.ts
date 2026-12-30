import { APIResponse } from '@playwright/test';
import { ApiClient, ensureOk, jsonOrNull } from '../core/apiClient';
import { Api } from '../data/endpoints';
import { BookingPayload } from '../data/testData';

export interface Booking {
  bookingid: number;
  roomid: number;
  firstname: string;
  lastname: string;
  depositpaid: boolean;
  bookingdates: { checkin: string; checkout: string };
}

export class BookingClient extends ApiClient {
  /** Reading bookings requires an authenticated caller. */
  listForRoom(roomId: number): Promise<APIResponse> {
    return this.get(Api.booking.byRoom(roomId));
  }

  /** Omits the roomid: the service then answers with every booking it holds. */
  listWithoutRoomFilter(): Promise<APIResponse> {
    return this.get(Api.booking.base);
  }

  getById(id: number): Promise<APIResponse> {
    return this.get(Api.booking.byId(id));
  }

  /** Creating a booking is public - a guest is not logged in when they book. */
  create(payload: Partial<BookingPayload>): Promise<APIResponse> {
    return this.post(Api.booking.base, { data: payload });
  }

  update(id: number, payload: Partial<BookingPayload>): Promise<APIResponse> {
    return this.put(Api.booking.byId(id), { data: payload });
  }

  remove(id: number): Promise<APIResponse> {
    return this.delete(Api.booking.byId(id));
  }

  async createBookingAsync(payload: BookingPayload): Promise<Booking> {
    const response = await this.create(payload);
    if (response.status() !== 201) {
      throw new Error(`Booking creation failed with ${response.status()}: ${await response.text()}`);
    }
    // The envelope is {"bookingid": n, "booking": {...}} - the booking itself
    // sits one level down, and carries its id as well.
    const body = await jsonOrNull<{ bookingid: number; booking: Booking }>(response);
    if (!body?.booking || typeof body.booking.bookingid !== 'number') {
      throw new Error(`Booking creation answered 201 without the booking: ${await response.text()}`);
    }
    return body.booking;
  }

  async listBookingsAsync(roomId: number): Promise<Booking[]> {
    const response = await ensureOk(await this.listForRoom(roomId), `Listing bookings for room ${roomId}`);
    const body = (await response.json()) as { bookings: Booking[] };
    return body.bookings ?? [];
  }
}
