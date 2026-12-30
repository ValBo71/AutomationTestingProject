import { test as base, expect, APIRequestContext, APIResponse } from '@playwright/test';
import { AuthClient } from '../clients/AuthClient';
import { Booking, BookingClient } from '../clients/BookingClient';
import { MessageClient } from '../clients/MessageClient';
import { RoomClient } from '../clients/RoomClient';
import { SiteClient } from '../clients/SiteClient';
import { BY_ID_OUTAGE_REASON, SandboxHealth, probeSandboxAsync } from '../core/sandboxHealth';
import { BookingPayload } from '../data/testData';

/**
 * Undo stack for anything a test writes to the sandbox.
 *
 * This instance is public and shared, so leaving rooms, bookings and messages
 * behind is not a tidiness problem - it is pollution other people have to work
 * around, and it eventually breaks this suite too, because a leaked booking
 * occupies dates and a leaked room shows up in list assertions.
 *
 * Deletions run newest-first so a booking is removed before the room it hangs
 * off, and a failure to clean up is reported without failing the test that
 * already passed - the test's own verdict should not be rewritten by the
 * janitor.
 *
 * "Reported" covers both ways a cleanup can fail: an undo that throws, and an
 * undo whose request the service refused. The clients never throw on a 4xx or
 * 5xx, so an undo returns its APIResponse and the janitor inspects it - without
 * that, a delete answered with 403 or 500 would leak silently. A 404 is not a
 * failure: the item is already gone, usually because the test deleted it itself.
 */
export class Janitor {
  private readonly undo: Array<{ label: string; run: () => Promise<unknown> }> = [];

  register(label: string, run: () => Promise<unknown>): void {
    this.undo.push({ label, run });
  }

  async runAsync(): Promise<void> {
    for (const item of this.undo.reverse()) {
      try {
        const result = await item.run();
        if (isApiResponse(result) && !result.ok() && result.status() !== 404) {
          console.warn(
            `[janitor] could not clean up ${item.label}: the service answered ${result.status()} ${await result.text()}`
          );
        }
      } catch (error) {
        console.warn(`[janitor] could not clean up ${item.label}: ${String(error)}`);
      }
    }
    this.undo.length = 0;
  }
}

function isApiResponse(value: unknown): value is APIResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as APIResponse).ok === 'function' &&
    typeof (value as APIResponse).status === 'function'
  );
}

interface ApiFixtures {
  /**
   * A request context that only ever talks to the auth service - see the note
   * on the fixture itself for why logins must not share the `request` jar.
   */
  authContext: APIRequestContext;
  /** A valid admin token, obtained once per test. */
  adminToken: string;
  /** Authenticated clients - the common case. */
  auth: AuthClient;
  rooms: RoomClient;
  bookings: BookingClient;
  messages: MessageClient;
  site: SiteClient;
  /** Unauthenticated counterparts, for proving endpoints are protected. */
  anonymousRooms: RoomClient;
  anonymousBookings: BookingClient;
  anonymousMessages: MessageClient;
  janitor: Janitor;
  /**
   * Books a stay as the admin and arms its cleanup - the booking *and* the
   * notification it drops into the inbox. Use this wherever the booking is
   * setup rather than the request under test.
   */
  book: (payload: BookingPayload) => Promise<Booking>;
  /**
   * Ask for this in a test that reads, changes or deletes one item by its id
   * without going through the janitor. It skips the test while the sandbox's
   * by-id routes are down - see core/sandboxHealth.ts.
   */
  byIdRoutes: void;
}

interface ApiWorkerFixtures {
  /** Probed once per worker; the answer does not change within a run. */
  sandboxHealth: SandboxHealth;
}

export const test = base.extend<ApiFixtures, ApiWorkerFixtures>({
  sandboxHealth: [
    async ({ playwright }, use, workerInfo) => {
      const baseURL = workerInfo.project.use.baseURL;
      const context = await playwright.request.newContext({ baseURL });
      const health = await probeSandboxAsync(context);
      await context.dispose();
      if (health.byIdRoutesDown) {
        // GitHub renders this as a warning on the run, so a green job with
        // skipped tests still says why on its summary page.
        const prefix = process.env.GITHUB_ACTIONS ? '::warning title=Sandbox outage::' : '[sandbox] ';
        console.warn(`${prefix}${BY_ID_OUTAGE_REASON} (${health.detail}). Tests that need those routes are skipped.`);
      }
      await use(health);
    },
    { scope: 'worker' },
  ],

  byIdRoutes: async ({ sandboxHealth }, use, testInfo) => {
    testInfo.skip(sandboxHealth.byIdRoutesDown, `${BY_ID_OUTAGE_REASON} (${sandboxHealth.detail})`);
    await use();
  },

  /**
   * Logins go through a context of their own, never through `request`.
   *
   * Login answers with `Set-Cookie: token=...`, and a Playwright request
   * context keeps a cookie jar: once a login has passed through it, every later
   * call that does not set a Cookie header itself is sent with that token. The
   * anonymous clients below share `request` and send no header - so a login
   * through the same context would quietly authenticate them, and every "this
   * endpoint is protected" test would start failing, or worse, the tests that
   * document an unguarded endpoint would pass without proving anything.
   *
   * Keeping the auth service on a separate jar means the token reaches the
   * other clients only when a test hands it over on purpose.
   */
  authContext: async ({ playwright, baseURL, extraHTTPHeaders }, use) => {
    const context = await playwright.request.newContext({ baseURL, extraHTTPHeaders });
    await use(context);
    await context.dispose();
  },

  /**
   * A fresh token per test, not one shared across the worker.
   *
   * Worker scope would be cheaper - one login instead of one per test. It is
   * not done because logout really does revoke a token now (see
   * tests/api/auth.spec.ts): a shared token ties every test in the worker to
   * whichever one ends that session, and the failures that follow - a 403 on a
   * room, on a booking - point nowhere near the cause. A login is one cheap
   * request; test independence is worth more than saving it.
   */
  adminToken: async ({ auth }, use) => {
    await use(await auth.loginAsAdminAsync());
  },

  auth: async ({ authContext }, use) => {
    await use(new AuthClient(authContext));
  },

  rooms: async ({ request, adminToken }, use) => {
    await use(new RoomClient(request, adminToken));
  },

  bookings: async ({ request, adminToken }, use) => {
    await use(new BookingClient(request, adminToken));
  },

  messages: async ({ request, adminToken }, use) => {
    await use(new MessageClient(request, adminToken));
  },

  site: async ({ request, adminToken }, use) => {
    await use(new SiteClient(request, adminToken));
  },

  /**
   * The unauthenticated clients are fixtures in their own right rather than
   * something a spec builds inline. It makes "this endpoint is protected" a
   * one-line test, and more importantly it makes the intent unmistakable: a
   * reader sees `anonymousRooms` and knows the missing token is the subject of
   * the test, not an oversight in its setup.
   *
   * They are only anonymous while no login has gone through `request` - which
   * is what the separate `authContext` above guarantees.
   */
  anonymousRooms: async ({ request }, use) => {
    await use(new RoomClient(request));
  },

  anonymousBookings: async ({ request }, use) => {
    await use(new BookingClient(request));
  },

  anonymousMessages: async ({ request }, use) => {
    await use(new MessageClient(request));
  },

  /**
   * Depends on `request` on purpose, although it never uses it directly.
   *
   * The undo closures call clients that send their requests through `request`,
   * so the janitor has to drain before that context is disposed. Playwright
   * tears a fixture down before the fixtures it depends on - not in reverse
   * order of declaration, and not in reverse order of how a test happens to list
   * them - so this dependency is what guarantees the order. Without it, a test
   * that asked for `({ janitor, rooms })` would run its cleanup on a closed
   * context.
   *
   * It also depends on `byIdRoutes`: a test that asks for a janitor is a test
   * that writes, and every undo is a delete by id. While those routes are down
   * nothing it creates could be removed, so the test is skipped before it
   * writes anything rather than left to pollute a shared instance.
   */
  janitor: async ({ request, byIdRoutes }, use) => {
    const janitor = new Janitor();
    await use(janitor);
    await janitor.runAsync();
  },

  /**
   * Both undos in one place, in the order they have to be armed: the
   * notification before the write (its key, the e-mail, is already known), the
   * booking right after it (its id is not known any sooner). The janitor
   * drains newest-first, so the booking goes, then its notification, then the
   * room the test registered before either.
   */
  book: async ({ bookings, messages, janitor }, use) => {
    await use(async (payload) => {
      armBookingNoticeCleanup(janitor, messages, payload);
      const booking = await bookings.createBookingAsync(payload);
      janitor.register(`booking ${booking.bookingid}`, () => bookings.remove(booking.bookingid));
      return booking;
    });
  },
});

/**
 * Arms the cleanup of the inbox notification a booking will leave behind.
 *
 * The booking service writes a "You have a new booking!" message for every
 * stay it accepts, and removing the booking does not remove it. It is found by
 * the guest's e-mail, which is known before the booking is made - so, like
 * every other undo here, it is registered before the write.
 *
 * For the tests that send the create request themselves; the `book` fixture
 * calls this for everything else.
 */
export function armBookingNoticeCleanup(janitor: Janitor, messages: MessageClient, payload: BookingPayload): void {
  janitor.register(`booking notification for ${payload.email}`, () =>
    messages.removeBookingNoticesAsync(payload)
  );
}

/**
 * Marks the running test as an expected failure - but only for the outcome it
 * documents.
 *
 * A plain `test.fail()` turns *any* failure into a pass: the documented defect,
 * but also a worse regression, a 500, or a broken setup step, all reported as
 * "known defect, still there". So a defect test first observes the platform,
 * then calls this:
 *
 *  - `documented`: the platform shows exactly the defect described. The test is
 *    expected to fail and does.
 *  - `fixed`: the platform now does the right thing. The test is still marked
 *    expected-to-fail, its assertions pass, and Playwright reports it as an
 *    unexpected pass - the signal to retire the defect entry.
 *  - neither: something else happened. The test runs as a normal test and fails
 *    for real, which is what a new problem deserves.
 */
export function markKnownDefect(outcome: { documented: boolean; fixed: boolean }, description: string): void {
  test.fail(outcome.documented || outcome.fixed, description);
}

export { expect };
