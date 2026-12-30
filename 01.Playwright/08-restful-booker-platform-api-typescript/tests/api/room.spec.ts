import { test, expect, markKnownDefect } from '../../fixtures/api';
import { buildRoom, Expected } from '../../data/testData';
import {
  assertMatchesSchema,
  RoomListSchema,
  RoomSchema,
  ValidationErrorSchema,
} from '../../schemas/schemas';

/**
 * Rooms are split into reading, writing and known defects rather than kept in
 * one block, because the three have different requirements. The reading tests
 * are safe against the seeded rooms and need no cleanup at all. Every writing
 * test creates its own room and arms an undo before it does, since the instance
 * is public and this suite's workers run in parallel - a leaked room is visible
 * to everyone else using it, and there is no way to sweep one up afterwards
 * except by hand.
 */
test.describe('Rooms - reading', () => {
  test('The room list is returned to anyone, logged in or not', async ({ anonymousRooms }) => {
    const response = await anonymousRooms.list();

    expect(response.status()).toBe(200);
    const body = assertMatchesSchema(RoomListSchema, await response.json(), 'Room list');
    expect(body.rooms.length).toBeGreaterThan(0);
  });

  test('A single room can be fetched by its id', async ({ rooms, byIdRoutes }) => {
    // Reads whichever room happens to be first rather than creating one. The
    // point here is that the by-id route agrees with the collection route, and
    // any room proves that - so this test stays a pure read, with nothing to
    // clean up and nothing that another worker can trip over.
    const [first] = await rooms.listRoomsAsync();

    const response = await rooms.getById(first.roomid);

    expect(response.status()).toBe(200);
    const room = assertMatchesSchema(RoomSchema, await response.json(), 'Single room');
    expect(room).toMatchObject({ roomid: first.roomid, roomName: first.roomName });
  });
});

test.describe('Rooms - writing', () => {
  test('A room is created, appears in the list, and is deleted again', async ({ rooms, janitor }) => {
    const payload = buildRoom({ roomPrice: 249, type: 'Suite' });
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );

    const created = await rooms.createRoomAsync(payload);

    expect(created).toMatchObject({
      roomName: payload.roomName,
      type: 'Suite',
      roomPrice: 249,
      accessible: payload.accessible,
    });
    expect(created.features).toEqual(expect.arrayContaining(payload.features));

    const removal = await rooms.remove(created.roomid);
    expect(removal.status()).toBe(202);

    // 202 is "accepted", not "done" - see the note in booking.spec.ts.
    await expect
      .poll(async () => (await rooms.listRoomsAsync()).map((room) => room.roomid), {
        message: 'the deleted room should stop being listed',
      })
      .not.toContain(created.roomid);
  });

  test('An update replaces the room and echoes the new state back', async ({ rooms, janitor }) => {
    const payload = buildRoom();
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );
    const created = await rooms.createRoomAsync(payload);

    const response = await rooms.update(created.roomid, {
      roomName: created.roomName,
      type: 'Single',
      accessible: false,
      roomPrice: 99,
      features: ['WiFi'],
      description: 'Updated by the suite.',
      image: created.image,
    });

    // 202 Accepted, where create answers 201 - and like create, it returns the room.
    expect(response.status()).toBe(202);
    const updated = assertMatchesSchema(RoomSchema, await response.json(), 'Updated room');
    expect(updated).toMatchObject({
      roomid: created.roomid,
      type: 'Single',
      accessible: false,
      roomPrice: 99,
    });
    expect(updated.features).toEqual(['WiFi']);
  });

  /**
   * Was known defect #6: creation answered 200 `{"success": true}` with no id,
   * and the caller had to re-read the whole collection and match on the name to
   * learn what it had just made. It answers 201 with the room now, so this is
   * an ordinary test - and RoomClient.createRoomAsync reads the id from here.
   *
   * The id is cross-checked against the collection rather than taken on trust:
   * an id that the list does not agree with would be worse than no id at all.
   */
  test('Creation answers 201 and returns the new room, id included', async ({ rooms, janitor }) => {
    const payload = buildRoom();
    // Armed before the write and by name: until the response is parsed there
    // is no id to clean up with, and an assertion that throws must not leak it.
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );

    const response = await rooms.create(payload);

    expect(response.status()).toBe(201);
    const created = assertMatchesSchema(RoomSchema, await response.json(), 'Created room');
    const { features, ...rest } = payload;
    expect(created).toMatchObject(rest);
    expect(created.features).toEqual(expect.arrayContaining(features));

    const listed = (await rooms.listRoomsAsync()).find((room) => room.roomName === payload.roomName);
    expect(listed?.roomid, 'the list should know the room under the id creation returned').toBe(created.roomid);
  });

  test('Creation is rejected when the name is blank and the price is below one', async ({ rooms }) => {
    const response = await rooms.create(buildRoom({ roomName: '', roomPrice: -5 }));

    expect(response.status()).toBe(400);
    const body = assertMatchesSchema(ValidationErrorSchema, await response.json(), 'Room validation error');
    expect(body.fieldErrors).toEqual(
      expect.arrayContaining([Expected.roomNameRequired, Expected.roomPriceTooLow])
    );
  });

  test('Creation reports every invalid field at once, not just the first', async ({ rooms }) => {
    const response = await rooms.create({ roomName: '', roomPrice: 0 });

    expect(response.status()).toBe(400);
    const body = assertMatchesSchema(ValidationErrorSchema, await response.json(), 'Room validation error');
    // A validator that stops at the first problem forces the caller to
    // round-trip once per mistake, so this is worth pinning down.
    expect(body.fieldErrors.length).toBeGreaterThan(1);
  });
});

test.describe('Rooms - known defects', () => {
  /**
   * Asking for a room that does not exist produces a stack-trace style 500
   * rather than a 404. The response even leaks the internal path ("/room/9999"),
   * confirming the gateway prefix is stripped before the service sees it.
   */
  test('DEFECT: an unknown room id returns 500 instead of 404', async ({ rooms }) => {
    const response = await rooms.getById(999_999);
    const status = response.status();

    markKnownDefect(
      { documented: status === 500, fixed: status === 404 },
      'Known defect #5: an unknown room id answers 500 instead of 404'
    );
    expect(status).toBe(404);
  });
});
