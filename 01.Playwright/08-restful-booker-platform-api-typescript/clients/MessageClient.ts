import { APIResponse } from '@playwright/test';
import { ApiClient, ensureOk, jsonOrNull } from '../core/apiClient';
import { Api } from '../data/endpoints';
import { MessagePayload } from '../data/testData';

export interface MessageSummary {
  id: number;
  name: string;
  subject: string;
  read: boolean;
}

export interface MessageDetail {
  messageid: number;
  name: string;
  email: string;
  phone: string;
  subject: string;
  description: string;
}

/** What the booking service writes into the inbox for every stay it accepts. */
export const BOOKING_NOTICE_SUBJECT = 'You have a new booking!';

/** The part of a booking that its inbox notification can be recognised by. */
export interface BookingGuest {
  firstname: string;
  lastname: string;
  email: string;
}

export class MessageClient extends ApiClient {
  /** The contact form is public - a visitor writing in has no account. */
  create(payload: Partial<MessagePayload>): Promise<APIResponse> {
    return this.post(Api.message.base, { data: payload });
  }

  list(): Promise<APIResponse> {
    return this.get(Api.message.base);
  }

  getById(id: number): Promise<APIResponse> {
    return this.get(Api.message.byId(id));
  }

  /** Named "count" but reports only the messages still marked unread. */
  unreadCount(): Promise<APIResponse> {
    return this.get(Api.message.unreadCount);
  }

  markRead(id: number): Promise<APIResponse> {
    return this.put(Api.message.read(id), { data: { read: true } });
  }

  remove(id: number): Promise<APIResponse> {
    return this.delete(Api.message.byId(id));
  }

  /**
   * Subject-based undo, registered before a message is posted. See RoomClient.
   * Returns the delete response (or null when there was nothing to delete) so
   * the janitor can report a cleanup the service refused.
   */
  async removeBySubjectAsync(subject: string): Promise<APIResponse | null> {
    const messages = await this.listMessagesAsync();
    const match = messages.find((message) => message.subject === subject);
    return match ? this.remove(match.id) : null;
  }

  /**
   * Finds the notification(s) the booking service left in the inbox for a guest.
   *
   * Every booking that is accepted also produces a message here: subject
   * "You have a new booking!", sender "<firstname> <lastname>", and the guest's
   * e-mail and phone. Nothing in the booking response mentions it.
   *
   * The inbox list carries no e-mail, so candidates are narrowed by subject and
   * name and then confirmed on the detail route by the e-mail - which
   * buildBooking() makes unique per call. The name alone would not do: every
   * worker books as the same guest, so one test would pick up another test's
   * notification, or a stranger's.
   */
  async findBookingNoticesAsync(guest: BookingGuest): Promise<MessageSummary[]> {
    const sender = `${guest.firstname} ${guest.lastname}`;
    const candidates = (await this.listMessagesAsync()).filter(
      (message) => message.subject === BOOKING_NOTICE_SUBJECT && message.name === sender
    );

    const found: MessageSummary[] = [];
    for (const candidate of candidates) {
      const detail = await jsonOrNull<MessageDetail>(await this.getById(candidate.id));
      if (detail?.email === guest.email) found.push(candidate);
    }
    return found;
  }

  /**
   * Undo for the notification above, registered before a booking is made.
   *
   * Deleting a booking does not take its notification with it, so a suite that
   * cleans up only its bookings leaves one message behind per booking, in an
   * inbox everyone shares. Returns the last delete response - or the first one
   * the service refused - so the janitor can report it; null when there was
   * nothing to delete.
   */
  async removeBookingNoticesAsync(guest: BookingGuest): Promise<APIResponse | null> {
    let last: APIResponse | null = null;
    for (const notice of await this.findBookingNoticesAsync(guest)) {
      last = await this.remove(notice.id);
      if (!last.ok()) return last;
    }
    return last;
  }

  async listMessagesAsync(): Promise<MessageSummary[]> {
    const response = await ensureOk(await this.list(), 'Listing messages');
    const body = (await response.json()) as { messages: MessageSummary[] };
    return body.messages ?? [];
  }

  async unreadCountAsync(): Promise<number> {
    const response = await ensureOk(await this.unreadCount(), 'Reading the unread count');
    const body = (await response.json()) as { count: number };
    return body.count;
  }

  /**
   * Posts a message and resolves the id the service assigned it.
   *
   * The response is the stored message, so the id is read straight from it.
   * Mind the name: it is `messageid` here and on the detail route, but plain
   * `id` in the inbox list - the same number under two names.
   */
  async createMessageAsync(payload: MessagePayload): Promise<number> {
    const response = await this.create(payload);
    if (!response.ok()) {
      throw new Error(`Message creation failed with ${response.status()}: ${await response.text()}`);
    }

    const created = await jsonOrNull<MessageDetail>(response);
    if (!created || typeof created.messageid !== 'number') {
      throw new Error(`Message creation answered ${response.status()} without the message: ${await response.text()}`);
    }
    return created.messageid;
  }
}
