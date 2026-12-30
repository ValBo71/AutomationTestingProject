import { test, expect } from '../../fixtures/api';
import { Branding } from '../../clients/SiteClient';
import { buildBooking, buildRoom, Expected } from '../../data/testData';
import {
  assertMatchesSchema,
  BrandingSchema,
  ReportSchema,
  ValidationErrorSchema,
} from '../../schemas/schemas';

/**
 * Branding and report are grouped as "site" because they are what the platform
 * exposes about itself rather than about its rooms and bookings.
 *
 * They make an instructive pair on authentication. Branding is readable by
 * anyone - reasonable, since the public page renders it - but writable only with
 * a token. The report has nothing public about it and is closed to anonymous
 * callers, if clumsily (see the statuses pinned below). Between them they show
 * the platform does understand the distinction, which is what makes the
 * unguarded message service look like an oversight rather than a policy.
 */
test.describe('Branding', () => {
  test('Branding is public and complete', async ({ request }) => {
    const response = await request.get('/api/branding');

    expect(response.status()).toBe(200);
    const branding = assertMatchesSchema(BrandingSchema, await response.json(), 'Branding');
    expect(branding.name).not.toHaveLength(0);
    expect(branding.map.latitude).toBeGreaterThan(-90);
    expect(branding.map.latitude).toBeLessThan(90);
  });

  test('Changing branding requires a token', async ({ request, baseURL }) => {
    const original = (await (await request.get('/api/branding')).json()) as Branding;

    /**
     * The body has to be one the validator accepts, or the answer is a 400
     * about the body and says nothing about the guard (validation runs first -
     * see auth.spec.ts). The seeded branding is not such a body: its logoUrl is
     * a relative path, which the validator refuses. So the only thing changed
     * here is that path, resolved against the site into the absolute URL of the
     * very same image.
     *
     * That choice is deliberate. If the guard were ever missing, this request
     * would be applied to a hotel everyone shares - and it would change nothing
     * anyone can see.
     */
    const valid: Branding = { ...original, logoUrl: new URL(original.logoUrl, baseURL).href };

    const response = await request.put('/api/branding', { data: valid });

    expect(response.status()).toBe(403);
  });

  test('logoUrl is validated as an absolute URL, so a relative path is refused', async ({ site }) => {
    const original = (await (await site.getBranding()).json()) as Branding;

    const response = await site.updateBranding({ ...original, logoUrl: '/images/rbp-logo.jpg' });

    // Worth pinning because the platform has shipped a relative path in this
    // field before, which made the settings screen impossible to save: the
    // form loaded a value the save endpoint would not take back.
    expect(response.status()).toBe(400);
    const body = assertMatchesSchema(ValidationErrorSchema, await response.json(), 'Branding validation error');
    expect(body.errorMessage).toContain('logoUrl');
    expect(body.fieldErrors).toEqual([Expected.brandingLogoUrlFormat]);
  });
});

test.describe('Report', () => {
  test('The report is protected and matches its contract', async ({ site, request }) => {
    // Closed to an anonymous caller, but with 400 rather than the 403 every
    // other service answers: the report service treats a missing cookie as a
    // malformed request. Asserted as-is - a client that takes "403 means log
    // in" as the rule never learns that this 400 means the same thing. (What it
    // does with a token it does not recognise is worse - known defect #2.)
    expect((await request.get('/api/report')).status()).toBe(400);

    const response = await site.getReport();
    expect(response.status()).toBe(200);
    assertMatchesSchema(ReportSchema, await response.json(), 'Report');
  });

  test('A booking made through the API turns up in the report', async ({
    rooms,
    book,
    site,
    janitor,
  }) => {
    const roomPayload = buildRoom();
    janitor.register(`room named ${roomPayload.roomName}`, () =>
      rooms.removeByNameAsync(roomPayload.roomName)
    );
    const room = await rooms.createRoomAsync(roomPayload);

    const payload = buildBooking(room.roomid, { firstname: 'Report', lastname: 'Probe' });
    await book(payload);

    // The report is a separate service reading the same data, so this is the
    // cheapest available check that the two are actually wired together.
    const entries = await site.reportEntriesAsync();
    const entry = entries.find(
      (item) => item.start === payload.bookingdates.checkin && item.title.includes('Report Probe')
    );

    expect(entry, 'the new booking should appear in the report').toBeDefined();
    expect(entry!.title).toContain(room.roomName);
    expect(entry!.end).toBe(payload.bookingdates.checkout);
  });
});
