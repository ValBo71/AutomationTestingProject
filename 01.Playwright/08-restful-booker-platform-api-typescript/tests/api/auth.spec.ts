import { test, expect, markKnownDefect } from '../../fixtures/api';
import { tokenFromSetCookie } from '../../clients/AuthClient';
import { BookingClient } from '../../clients/BookingClient';
import { Api } from '../../data/endpoints';
import { AdminCredentials, buildRoom } from '../../data/testData';
import { assertMatchesSchema, ValidationErrorSchema } from '../../schemas/schemas';

/**
 * The auth service says everything with a status code and nothing with a body.
 *
 * A successful login is `200`, an empty body, and the token in a `Set-Cookie`
 * header. A refused login, a refused token and a missing token are all `403`
 * with an empty body. There is no error text to read, so these tests pin the
 * statuses - and pin the empty bodies too, because "the token is in the cookie,
 * not in the JSON" is exactly the kind of detail a client gets wrong.
 */
test.describe('Auth - issuing tokens', () => {
  test('Valid credentials answer 200 and hand the token over as a cookie', async ({ auth }) => {
    const response = await auth.login(AdminCredentials.username, AdminCredentials.password);

    expect(response.status()).toBe(200);
    expect(tokenFromSetCookie(response), 'login should set a token cookie').toBeTruthy();
    // Nothing in the body: a client that looks for {"token": "..."} finds none.
    expect(await response.text()).toBe('');
  });

  test('A wrong password is rejected with 403', async ({ auth }) => {
    const response = await auth.login(AdminCredentials.username, 'definitely-not-the-password');

    expect(response.status()).toBe(403);
    expect(tokenFromSetCookie(response), 'a refused login must not set a token').toBeNull();
    expect(await response.text()).toBe('');
  });

  test('An unknown username is rejected the same way as a wrong password', async ({ auth }) => {
    const wrongPassword = await auth.login(AdminCredentials.username, 'definitely-not-the-password');
    const unknownUser = await auth.login('no-such-user', AdminCredentials.password);

    // Identical response for both cases, which is the correct behaviour - a
    // different status or message would tell an attacker which usernames exist.
    expect(unknownUser.status()).toBe(403);
    expect(unknownUser.status()).toBe(wrongPassword.status());
    expect(await unknownUser.text()).toBe(await wrongPassword.text());
    expect(tokenFromSetCookie(unknownUser)).toBeNull();
  });

  test('Two logins issue two different tokens', async ({ auth }) => {
    const first = await auth.loginAsAdminAsync();
    const second = await auth.loginAsAdminAsync();

    expect(second).not.toBe(first);
  });
});

test.describe('Auth - validating tokens', () => {
  test('A freshly issued token validates', async ({ auth, adminToken }) => {
    const response = await auth.validate(adminToken);

    // 200 is the whole answer - there is no {"valid": true} to go with it.
    expect(response.status()).toBe(200);
  });

  test('A made-up token is refused with 403', async ({ auth }) => {
    const response = await auth.validate('not-a-real-token-at-all');

    expect(response.status()).toBe(403);
  });
});

test.describe('Auth - protecting endpoints', () => {
  /**
   * An id no instance will ever reach. The delete checks below are aimed at it
   * on purpose: the guard is evaluated before the lookup, so a protected route
   * answers 403 for it just the same - and if a guard were ever missing, the
   * request would hit nothing instead of deleting a room everyone shares.
   */
  const NO_SUCH_ID = 99_999_999;

  test('Reading bookings without a token is refused', async ({ anonymousBookings }) => {
    const response = await anonymousBookings.listForRoom(1);

    expect(response.status()).toBe(403);
  });

  test('Creating a room without a token is refused', async ({ anonymousRooms, rooms, janitor }) => {
    // A complete, valid room - see the next test for why that matters. Armed
    // for cleanup first: if the guard were missing, this request would create
    // the room for real.
    const payload = buildRoom();
    janitor.register(`room named ${payload.roomName}`, () =>
      rooms.removeByNameAsync(payload.roomName)
    );

    const response = await anonymousRooms.create(payload);

    expect(response.status()).toBe(403);
  });

  test('A broken body is turned down as 400 before the missing token is noticed', async ({
    anonymousRooms,
  }) => {
    // No token *and* no room type. The service validates first and answers
    // 400 with the list of broken rules - to a caller it has not identified.
    // Asserted as-is, because it is a trap for whoever writes the next
    // protection test: send a sloppy body and the 400 looks like a refusal,
    // while saying nothing at all about whether the endpoint is guarded.
    const response = await anonymousRooms.create({ roomName: '999', roomPrice: 100 });

    expect(response.status()).toBe(400);
    assertMatchesSchema(ValidationErrorSchema, await response.json(), 'Room validation error');
  });

  test('Deleting without a token is refused the same way', async ({
    anonymousRooms,
    anonymousBookings,
    byIdRoutes,
  }) => {
    expect((await anonymousRooms.remove(NO_SUCH_ID)).status()).toBe(403);
    expect((await anonymousBookings.remove(NO_SUCH_ID)).status()).toBe(403);
  });

  test('A token nobody issued is refused by the booking service', async ({ request }) => {
    // Until late 2026 this request crashed the booking service with a 500
    // (the original known defect #2). It is answered properly now - the same
    // input still crashes the report service, see the defect below.
    const response = await new BookingClient(request, 'totally-made-up-token').listForRoom(1);

    expect(response.status()).toBe(403);
  });
});

test.describe('Auth - ending a session', () => {
  /**
   * Logout used to be known defect #1: it reported success and revoked
   * nothing, so the same token kept validating and kept opening protected
   * endpoints. The platform revokes it now, and this is the test that defect
   * turned into - the "before" half is asserted too, so the "after" half
   * cannot pass against a token that never worked.
   */
  test('Logout revokes the token: it stops validating and stops opening protected endpoints', async ({
    auth,
    request,
  }) => {
    const token = await auth.loginAsAdminAsync();
    const asThisSession = new BookingClient(request, token);
    expect((await auth.validate(token)).status()).toBe(200);
    expect((await asThisSession.listForRoom(1)).status()).toBe(200);

    const logout = await auth.logout(token);
    expect(logout.status()).toBe(200);

    expect((await auth.validate(token)).status()).toBe(403);
    expect((await asThisSession.listForRoom(1)).status()).toBe(403);
  });

  test('Logging one session out leaves another one alone', async ({ auth }) => {
    const first = await auth.loginAsAdminAsync();
    const second = await auth.loginAsAdminAsync();

    expect((await auth.logout(first)).status()).toBe(200);

    // Worth pinning because every test in this suite logs in for itself: if
    // logout ended every admin session, parallel workers would knock each
    // other out and the failures would look random.
    expect((await auth.validate(second)).status()).toBe(200);
  });
});

test.describe('Auth - known defects', () => {
  /**
   * A syntactically valid but unknown token makes the report service throw
   * instead of rejecting the caller. The booking service and
   * /api/auth/validate handle the same input correctly with a 403, so the fault
   * is in how the report service consumes the cookie, not in the token format.
   *
   * Expected to fail only for the documented 500 (or the fixed 401/403). A 200
   * would be a far worse bug - the report handed to anyone - and must fail for
   * real.
   */
  test('DEFECT: an unknown token makes the report service return 500', async ({ request }) => {
    const response = await request.get(Api.report, {
      headers: { Cookie: 'token=totally-made-up-token' },
    });
    const status = response.status();

    markKnownDefect(
      { documented: status === 500, fixed: status === 401 || status === 403 },
      'Known defect #2: an unknown token makes the report service answer 500'
    );
    expect([401, 403]).toContain(status);
  });
});
