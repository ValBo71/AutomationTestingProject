import { test, expect, armBookingNoticeCleanup, markKnownDefect } from '../../fixtures/api';
import { Room } from '../../clients/RoomClient';
import { buildBooking, buildRoom, Expected, futureStay } from '../../data/testData';
import {
  assertMatchesSchema,
  BookingListSchema,
  CreatedBookingSchema,
  MessageDetailSchema,
  ValidationErrorSchema,
} from '../../schemas/schemas';

/**
 * Bookings are tested against a room this suite creates rather than against the
 * sandbox's seeded rooms. Two reasons: the seeded rooms are shared with everyone
 * else using the instance, and the service rejects overlapping stays outright,
 * so tests that share a room would fail each other with a 409 under parallelism.
 */
test.describe('Bookings', () => {
  let room: Room;

  test.beforeEach(async ({ rooms, janitor }) => {
    const payload = buildRoom();
    // Armed by name before the room exists - see RoomClient.removeByNameAsync.
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );
    room = await rooms.createRoomAsync(payload);
  });

  test('A guest can book without being logged in', async ({
    anonymousBookings,
    bookings,
    messages,
    janitor,
  }) => {
    const payload = buildBooking(room.roomid);
    armBookingNoticeCleanup(janitor, messages, payload);

    // Deliberately the anonymous client: a guest booking a room has no account.
    const response = await anonymousBookings.create(payload);

    expect(response.status()).toBe(201);
    const body = assertMatchesSchema(CreatedBookingSchema, await response.json(), 'Created booking');
    janitor.register(`booking ${body.bookingid}`, () => bookings.remove(body.bookingid));

    // The id is reported twice - on the envelope and on the booking inside it.
    const booking = body.booking;
    expect(booking.bookingid).toBe(body.bookingid);
    expect(booking).toMatchObject({
      roomid: room.roomid,
      firstname: payload.firstname,
      lastname: payload.lastname,
      depositpaid: payload.depositpaid,
      bookingdates: payload.bookingdates,
    });
  });

  test('A new booking shows up when the room is queried', async ({ bookings, book }) => {
    const created = await book(buildBooking(room.roomid));

    const response = await bookings.listForRoom(room.roomid);

    expect(response.status()).toBe(200);
    const body = assertMatchesSchema(BookingListSchema, await response.json(), 'Booking list');
    expect(body.bookings.map((booking) => booking.bookingid)).toContain(created.bookingid);
  });

  test('A booking is removed and stops appearing in the room', async ({ bookings, book }) => {
    // Booked through the fixture although this test deletes the booking
    // itself: the janitor's second delete is answered 404 and ignored, and the
    // inbox notification still has to be cleaned up by someone.
    const created = await book(buildBooking(room.roomid));

    const removal = await bookings.remove(created.bookingid);
    expect(removal.status()).toBe(202);

    /**
     * Polled, because 202 means "accepted", not "done".
     *
     * Reading the list immediately after the delete passed three runs out of
     * four and then failed - the booking was still listed. The status code was
     * saying so all along: a service that answers 202 is telling the caller the
     * work is queued, so asserting on the next line asserts against a race the
     * API never promised to win.
     */
    await expect
      .poll(async () => (await bookings.listBookingsAsync(room.roomid)).map((b) => b.bookingid), {
        message: 'the deleted booking should stop being listed',
      })
      .not.toContain(created.bookingid);
  });

  /**
   * The side effect nothing in the booking response mentions: the booking
   * service writes to the message service, and the hotel finds a "You have a
   * new booking!" enquiry in its inbox carrying the guest's contact details.
   *
   * Pinned for two reasons. It is the only place the e-mail and phone a guest
   * sends end up - the booking itself does not return them. And it is why
   * every booking in this suite is made through the `book` fixture: deleting a
   * booking leaves this message where it is, so a test that tidied up only the
   * booking would leave one enquiry per run in an inbox everyone shares.
   *
   * Looked up by this booking's own e-mail and polled, since it is a second
   * service being written to and nothing promises it has happened by the time
   * the 201 arrives.
   */
  test('An accepted booking leaves a notification in the hotel inbox', async ({ book, messages }) => {
    const payload = buildBooking(room.roomid);
    await book(payload);

    await expect
      .poll(async () => (await messages.findBookingNoticesAsync(payload)).length, {
        message: 'the booking should be announced in the inbox exactly once',
      })
      .toBe(1);

    const [notice] = await messages.findBookingNoticesAsync(payload);
    const detail = assertMatchesSchema(
      MessageDetailSchema,
      await (await messages.getById(notice.id)).json(),
      'Booking notification'
    );
    expect(detail).toMatchObject({
      name: `${payload.firstname} ${payload.lastname}`,
      email: payload.email,
      phone: payload.phone,
    });
    expect(detail.description).toContain(payload.bookingdates.checkin);
    expect(detail.description).toContain(payload.bookingdates.checkout);
  });

  test('The response echoes the dates exactly as sent, with no timezone drift', async ({ book }) => {
    const dates = futureStay(3);
    const created = await book(buildBooking(room.roomid, { bookingdates: dates }));

    // Worth pinning: a service that parses these into timestamps and formats
    // them back in a different zone shifts a stay by a day, and the bug only
    // shows for guests in certain offsets.
    expect(created.bookingdates.checkin).toBe(dates.checkin);
    expect(created.bookingdates.checkout).toBe(dates.checkout);
  });
});

test.describe('Bookings - refusals', () => {
  let room: Room;

  test.beforeEach(async ({ rooms, janitor }) => {
    const payload = buildRoom();
    // Armed by name before the room exists - see RoomClient.removeByNameAsync.
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );
    room = await rooms.createRoomAsync(payload);
  });

  test('The same room cannot be booked twice for the same nights', async ({ bookings, book }) => {
    const dates = futureStay(2);
    await book(buildBooking(room.roomid, { bookingdates: dates }));

    const clash = await bookings.create(buildBooking(room.roomid, { bookingdates: dates }));

    // The status is the whole message: a 409 comes with an empty body, so
    // "those nights are taken" is something the client has to say for itself.
    expect(clash.status()).toBe(409);
    expect(await clash.text()).toBe('');
  });

  test('An overlapping stay is refused even when the dates are not identical', async ({
    bookings,
    book,
  }) => {
    const dates = futureStay(4);
    await book(buildBooking(room.roomid, { bookingdates: dates }));

    // Starts one day into the existing stay and runs past its end.
    const overlapStart = shiftDate(dates.checkin, 1);
    const overlapEnd = shiftDate(dates.checkout, 2);
    const overlap = await bookings.create(
      buildBooking(room.roomid, { bookingdates: { checkin: overlapStart, checkout: overlapEnd } })
    );

    expect(overlap.status()).toBe(409);
  });

  test('A booking with no first or last name is rejected field by field', async ({ bookings }) => {
    const payload = buildBooking(room.roomid);
    const response = await bookings.create({ ...payload, firstname: '', lastname: '' });

    expect(response.status()).toBe(400);
    const body = assertMatchesSchema(ValidationErrorSchema, await response.json(), 'Booking validation error');
    expect(body.fieldErrors).toEqual(
      expect.arrayContaining([Expected.blankFirstname, Expected.blankLastname])
    );
  });
});

test.describe('Bookings - the room filter', () => {
  /**
   * The collection route used to refuse a request that named no room ("Room ID
   * is required"). It answers now, with every booking in the instance - so the
   * filter is no longer a requirement, only a narrowing, and that is what is
   * checked: both lists hold this test's booking, and the filtered one holds
   * nothing that belongs to another room.
   *
   * Neither list is counted. The unfiltered one is the whole public instance,
   * other people's bookings included - which is also why it is not run through
   * the strict schema: a contract check on data this suite did not write would
   * fail on somebody else's row.
   */
  test('Without a room filter every booking is listed, with one only that room is', async ({
    rooms,
    bookings,
    book,
    janitor,
  }) => {
    const roomPayload = buildRoom();
    janitor.register(`room named ${roomPayload.roomName}`, () =>
      rooms.removeByNameAsync(roomPayload.roomName)
    );
    const room = await rooms.createRoomAsync(roomPayload);
    const created = await book(buildBooking(room.roomid));

    const everything = await bookings.listWithoutRoomFilter();
    expect(everything.status()).toBe(200);
    const all = ((await everything.json()) as { bookings: Array<{ bookingid: number }> }).bookings;
    expect(all.map((booking) => booking.bookingid)).toContain(created.bookingid);

    const filtered = await bookings.listBookingsAsync(room.roomid);
    expect(filtered.map((booking) => booking.bookingid)).toContain(created.bookingid);
    expect(filtered.every((booking) => booking.roomid === room.roomid)).toBe(true);
  });

  test('The unfiltered list is guarded like the filtered one', async ({ anonymousBookings }) => {
    const response = await anonymousBookings.listWithoutRoomFilter();

    expect(response.status()).toBe(403);
  });
});

test.describe('Bookings - known defects', () => {
  /**
   * A stay that ends before it starts is a malformed request, not a clash with
   * another guest, so it belongs in the 400 family. The service answers 409
   * with an empty body - exactly what it answers for a genuine double-booking.
   *
   * The practical cost is that a client cannot tell the two apart: "those dates
   * are taken, pick others" and "you have the dates backwards" need different
   * messages in the UI, and this response supports neither.
   *
   * Marked expected-to-fail only for the documented 409 (or the fixed 400). A
   * 201 would be a worse bug - the booking accepted - and must fail for real.
   */
  test('DEFECT: a reversed date range is reported as a conflict, not a bad request', async ({
    rooms,
    bookings,
    messages,
    janitor,
  }) => {
    const roomPayload = buildRoom();
    janitor.register(`room named ${roomPayload.roomName}`, () =>
      rooms.removeByNameAsync(roomPayload.roomName)
    );
    const room = await rooms.createRoomAsync(roomPayload);

    const stay = futureStay(5);
    const payload = buildBooking(room.roomid, {
      bookingdates: { checkin: stay.checkout, checkout: stay.checkin },
    });
    // Nothing should be created, so nothing should need cleaning up - but if
    // the service ever accepts this, neither the booking nor its inbox
    // notification may stay behind.
    armBookingNoticeCleanup(janitor, messages, payload);

    const response = await bookings.create(payload);
    const status = response.status();

    if (status === 201) {
      const created = (await response.json()) as { bookingid: number };
      janitor.register(`booking ${created.bookingid}`, () => bookings.remove(created.bookingid));
    }

    markKnownDefect(
      { documented: status === 409, fixed: status === 400 },
      'Known defect #7: a reversed date range answers 409 instead of 400'
    );
    expect(status).toBe(400);
  });
});

/**
 * Adds days to a yyyy-mm-dd string and returns the same format.
 *
 * The trailing Z is not decoration - drop it and this function is wrong by a
 * day on most machines. JavaScript parses a bare date ("2027-01-10") as UTC,
 * but a date *and time* without a zone ("2027-01-10T00:00:00") as local, so the
 * UTC calendar day underneath is not the one that was written, and every
 * setUTCDate call after it lands one day off. Measured here, in UTC+2:
 *
 *   '2027-01-10'            + 1 day -> 2027-01-11   correct
 *   '2027-01-10T00:00:00'   + 1 day -> 2027-01-10   silently wrong
 *   '2027-01-10T00:00:00Z'  + 1 day -> 2027-01-11   correct
 *
 * Worth spelling out because the failure it causes is the worst kind: the
 * overlap test would still create two bookings and still get its 409, so it
 * would pass while checking something other than what it claims - and the
 * suite would only notice west of Greenwich, where the drift goes the other
 * way and the stays stop overlapping.
 */
function shiftDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}
