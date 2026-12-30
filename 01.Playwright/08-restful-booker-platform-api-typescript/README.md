# restful-booker-platform — API & hybrid automation (Playwright + TypeScript)

API and API/UI automation against
[automationintesting.online](https://automationintesting.online), Mark
Winteringham's **restful-booker-platform** — a working hotel booking site built
as a set of separate services behind one gateway.

**60 tests, 8 spec files, all green.** 48 pure API tests and 12 hybrid tests that
cross the HTTP/browser boundary in both directions. Five of the 60 are known
defects, held open deliberately (see below).

Where `06-the-internet-ui-typescript` covers breadth and
`07-uitestingplayground-ui-typescript` covers awkward UI elements, this suite is
about a **system**: six services, a shared session, and a browser that has to
agree with the API about what exists.

---

## 🚀 Running

```bash
npm install
npx playwright install chromium

npm test              # everything - 60 tests
npm run test:api      # 48 API tests, no browser is launched at all
npm run test:ui       # 12 hybrid tests
npm run test:headed   # watch the hybrid tests in a real browser
npm run report        # open the HTML report
npm run typecheck     # tsc --noEmit
```

Credentials are `admin` / `password`, published on the site's own landing page.
There is nothing secret in this repository.

---

## 🧭 The scenario, end to end

### What is under test

Six services, reached through one gateway at `/api/*`:

| Service | Route | Guarded? | What it owns |
|---|---|---|---|
| Auth | `/api/auth/*` | — | Issues, validates and revokes tokens |
| Room | `/api/room` | writes only | The hotel's rooms |
| Booking | `/api/booking` | reads and deletes | Stays, and the rules about overlapping them |
| Message | `/api/message` | changes only — **reads are open** | Guest enquiries from the contact form |
| Branding | `/api/branding` | writes only | Hotel name, address, description |
| Report | `/api/report` | yes | A calendar view built from bookings |

They share more conventions than they used to (see
[When the platform itself changes](#when-the-platform-itself-changes)), and
still not all of them:

* **Creation** answers `201` with the new resource everywhere — but a booking
  comes wrapped in `{"bookingid": …, "booking": {…}}` while a room and a message
  come bare, and the same message id is `messageid` on one route and `id` on
  another. Updates and deletes answer `202`.
* **A rejected body** is `400` in one envelope across services, with a sentence
  per broken rule in `fieldErrors`. But validation runs *before* the token is
  looked at, so an anonymous caller with a broken body is told `400`, not `403`.
* **A missing or unknown token** is `403` with an empty body — except on the
  report, where a missing token is `400` and an unknown one is a `500`.
* **The token** is handed out in a `Set-Cookie` header, with an empty body, and
  every service reads it back from the cookie — except the auth service itself,
  whose validate and logout want it in the JSON body.
* **A refusal carries no text.** A wrong password, a missing token and a
  double-booking are a status code and an empty body.

**Documenting those inconsistencies is a large part of what this suite is
for** — a client written against one service's conventions silently mishandles
another's.

### How a test is wired

```
spec  ──▶  fixture  ──▶  client  ──▶  ApiClient  ──▶  Playwright request
                │            │
                │            └── typed helpers (createRoomAsync, …)
                └── janitor: undo stack, drained after every test
```

* **`core/apiClient.ts`** attaches the session cookie and hands back the raw
  `APIResponse`. It never throws on a non-2xx. That is deliberate: a client that
  throws on 4xx makes negative testing impossible, and on this platform the
  error responses are half the subject matter.
* **`clients/*.ts`** — one per service, plus typed `…Async` helpers for the
  common flows.
* **`fixtures/api.ts`** — authenticated and anonymous clients side by side, so
  "this endpoint is protected" is one line rather than a manual header dance.
  Logins go through a request context of their own: login sets a cookie, and a
  shared cookie jar would quietly authenticate the "anonymous" clients too.
* **`schemas/schemas.ts`** — Zod contracts, mostly `.strict()`, so a *new* field
  in a response is a reported change rather than a silent one.

### The flow the hybrid tests exercise

The platform keeps its session in a plain `token` cookie, and the admin screens
do nothing but read it. So a token minted over HTTP is indistinguishable from
one earned by filling the login form:

```ts
const token = await auth.loginAsAdminAsync();   // one HTTP call
await admin.loginWithTokenAsync(token);          // injected as a cookie
await admin.open();                              // lands on /admin/rooms
```

The login **form** is tested once, on purpose. Every other admin test starts from
an injected token — it removes a page load and a round-trip from each one, and
it stops a broken login form from failing twenty unrelated tests.

On top of that, state is pushed across the boundary in both directions:

| Direction | Scenario |
|---|---|
| API → UI | Create a room over HTTP, assert its row in the admin table |
| API → UI | Post a message over HTTP, assert it in the inbox and in the unread badge |
| API → UI | Delete a room over HTTP, reload, assert the row is gone |
| UI → API | Type a room into the admin form, assert the **room service** holds it |
| UI → API | Submit the public contact form, assert the **message service** holds it |
| API → API | Create a booking, assert the **report service** shows it |
| API → API | Create a booking, assert the **message service** received its notification |

Those last two rows matter more than they look: report and message are different
services from the one that took the booking, so they are the cheapest available
proof that the three are wired together.

---

## 🎯 Coverage

### Auth (`tests/api/auth.spec.ts`)
Token issuing (as a cookie, not in the body), validation, revocation on logout
and endpoint protection. Includes the check that a wrong password and an unknown
username produce **identical** responses — correct behaviour, and worth pinning,
because a helpful error message here is a way to enumerate accounts — and that
logging one session out leaves the others alone, which is what lets every test
log in for itself.

### Rooms (`tests/api/room.spec.ts`)
Public read, guarded write, full create/update/delete lifecycle, creation that
returns the new room with its id, and validation that reports every broken field
at once rather than stopping at the first.

### Bookings (`tests/api/booking.spec.ts`)
Anonymous guest booking, double-booking refusal, partial-overlap refusal,
per-field validation, the room filter, and the notification every accepted
booking drops into the hotel's inbox. Also pins that dates come back **exactly**
as sent — a service that round-trips them through a timezone shifts a guest's
stay by a day.

Every booking test creates its **own** room. The seeded rooms are shared with
everyone else using the instance, and overlapping stays are rejected outright,
so tests sharing a room would fail each other under parallelism.

### Messages (`tests/api/message.spec.ts`)
Contact form, inbox, read flag, deletion, and boundary validation either side of
the same rule — a 19-character body is refused, a 20-character body is accepted.
Testing only the middle of a range proves nothing about its edges.

### Branding & report (`tests/api/site.spec.ts`)
Public branding read with contract validation, guarded writes, `logoUrl`
validation, and the booking-to-report correlation described above.

### Hybrid (`tests/hybrid/*.spec.ts`)
Session sharing, room synchronisation both ways, message synchronisation both
ways, and the unread badge.

---

## 🐞 The five open defects

Each is kept as an expected failure rather than deleted or weakened. The
assertions describe what the platform *should* do, so the day any of these is
fixed the test turns red and says so, instead of quietly agreeing with a bug.

They do not use a bare `test.fail()`, which would count *any* failure as the
known defect - a worse regression, a `500`, a broken login in the setup. Each
test first observes the platform and then calls `markKnownDefect()`
(`fixtures/api.ts`): it is expected to fail only while the platform shows exactly
the documented behaviour, or once the defect is fixed (reported as an unexpected
pass). Anything else fails as an ordinary test.

The numbers are the ones the defects were first written up under. Two have been
retired since, so the list has gaps on purpose — see "Retired" below.

### 2. An unknown token crashes the report service — `auth.spec.ts`
A syntactically valid but unknown token produces `500` from `GET /api/report`.
The booking service and `/api/auth/validate` handle the same input correctly
with a `403`, so the fault is in how the report service consumes the cookie.
(Under this number the same crash was first recorded on the *booking* service.
That one is fixed; the report service still has it.)

### 3. The message service can be read by anyone — `message.spec.ts`
**The most serious finding here.** `/api/message` lists every enquiry and
`/api/message/{id}` returns the sender's name, e-mail address, phone number and
the full text of their message — with no token. The booking and report services
in the same platform do require one, and the message service itself demands one
to mark a message read or to delete it, so this is a missing guard on the reads
rather than a platform-wide design decision. It is worse than it first looks:
every booking is announced in this inbox with the guest's e-mail and phone, so
the open inbox leaks the contact details of people who never wrote a message.

### 4. A room created over HTTP is never offered to the public — `roomSync.spec.ts`
Commercially the most expensive one. Create a room, and `GET /api/room` returns
four rooms, the admin table lists four rooms — and the public page renders three
cards. The room cannot be booked by anyone, and nothing in the admin UI hints at
it.

Caching was the obvious explanation and it is wrong: a network trace of the page
load shows it calling `GET /api/room` on every visit, and the response it
receives contains the new room. The page fetches the full list and does not
render it. Watched across five reloads over a minute with a cache-busting query
string — three cards every time.

### 5. An unknown room id returns 500 instead of 404 — `room.spec.ts`
The body leaks the internal path (`"/room/9999"`), which incidentally confirms
the gateway prefix is stripped before the service sees it.

### 7. A reversed date range is reported as a conflict — `booking.spec.ts`
A checkout before the checkin gets `409` with an empty body — exactly what a
genuine double-booking gets. A client cannot tell the two apart, yet "those
dates are taken" and "you have the dates backwards" need different messages on
screen.


### Retired: three findings the platform no longer shows
Since the sandbox changed its contract in late November 2026 (see
[When the platform itself changes](#when-the-platform-itself-changes)) three
entries stopped reproducing. Their tests did what they were built to do - they
turned red as unexpected passes - and each is now an ordinary test asserting the
corrected behaviour:

* **#1 Logout did not log anything out.** The endpoint reported success and the
  token kept validating and kept opening protected endpoints. It is revoked now:
  *"Logout revokes the token…"* in `auth.spec.ts`, which also checks the token
  worked beforehand.
* **#2, as first recorded: an unknown token crashed the booking service** with a
  `500`. The booking service answers `403` now (*"A token nobody issued is
  refused by the booking service"*). The entry stays open because the report
  service has the same fault - see above.
* **#6 Room creation returned no id.** It answered `200 {"success": true}`, and
  the id had to be recovered by re-reading the collection and matching on the
  name. It answers `201` with the room now: *"Creation answers 201 and returns
  the new room, id included"* in `room.spec.ts`.

### Retired: a branding update that "wrote nothing"
Listed until 2026-09-27 as *"`PUT /api/branding` answers 200 and discards the
write"*. Re-measured after the sandbox was reseeded, it no longer holds: the write
does land, but only **20–90 seconds** after the `200` - a marker became visible
after 21 and 33 seconds, a restore after 61. The earlier one-minute observation
is consistent with that delay rather than with a lost write.

The test was removed rather than rewritten around the delay. Proving it means
changing the public hotel name for everyone using the instance for a minute or
two on every run, which is exactly the kind of pollution the rules below exist to
avoid. The same re-measurement also turned up two things the old test had been
hiding: the reseeded `logoUrl` is a relative path the validator itself rejects,
and names now accept letters and `&` only - so every save the test attempted was
a `400`, which a bare `test.fail()` had been counting as "defect still present".
---

## 🧹 Working against a shared instance

This is a public sandbox. Other people are using it at the same moment, and it
is reseeded periodically — the message ids and the seeded `logoUrl` both changed
mid-session, and on 2026-12-30 the inbox went back to its single seeded message
between two runs a few minutes apart. Three rules follow, and they shape most of
the code:

**1. Every test cleans up after itself, and the undo is armed *before* the
write.** `fixtures/api.ts` provides a `janitor` that drains newest-first after
every test, pass or fail.

That includes what a write causes elsewhere. Every accepted booking makes the
booking service post a *"You have a new booking!"* message to the inbox, and
deleting the booking leaves that message where it is - so a suite that tidied up
only its bookings left one enquiry per booking behind. The `book` fixture arms
both undos; the notification is found by the guest's e-mail, which
`buildBooking()` makes unique, because the sender name is the same for every
worker and matching on it would delete somebody else's.

**2. Cleanup is registered by something known before the write - a name, a
subject, an e-mail - not by id.** Creation returns the id now, but only once the
response has arrived and been parsed; an undo that waits for it leaves a window
in which a lost response or a thrown assertion leaks the item.

**3. No test asserts on a total.** Row counts, message counts and unread counts
all belong to the whole instance, never to one test. Assertions are scoped to a
known id, or to an invariant that holds whatever else is in the instance - "the
count equals the unread rows", "the badge shows the count the page received" -
never to an exact total or to a before/after difference other writers can move.

---

### When the sandbox itself is broken

Since 2026-10-24 the gateway in front of the services has been failing on its
own: every route with an id in the path (`/api/room/{id}`, `/api/booking/{id}`,
`/api/message/{id}`) answers a bare `500` for any verb, while the collection
routes keep working. In that state a test can still create a room, a booking or
a message, and can no longer read it back, change it or delete it - so every
run would leave data behind for everyone else, and the janitor could not undo
it.

`core/sandboxHealth.ts` checks for this once per worker, by reading one
existing room and one existing message by id. Both have to fail before it is
called an outage; one service failing alone is a defect, and the tests fail on
it. While the outage lasts:

- every test that writes (anything that asks for the `janitor`) and every test
  that needs a by-id route (the `byIdRoutes` fixture) is **skipped with that
  reason**, before it writes anything;
- the read-only, validation and authentication tests still run;
- in CI the run carries a `Sandbox outage` warning, so a green job with
  skipped tests says why on its summary page.

The day the routes answer again the probe passes and the full suite runs, with
no change to the code.

### When the platform itself changes

An outage can be waited out. A changed contract cannot, and this instance has
had one: between the pipeline runs of 2026-11-23 (green) and 2026-11-30 (red)
the sandbox began answering to a different contract, and every authenticated
test failed at once - on `Unexpected end of JSON input`, reading a token out of a
login body that was now empty.

| | Before | Since late November 2026 |
|---|---|---|
| Login | `200 {"token": "…"}` | `200`, empty body, `Set-Cookie: token=…` |
| Refused login / token | `401` / `403` with `{"error": "…"}` | `403`, empty body |
| Validate, logout | `{"valid": true}`, `{"success": true}` | `200`, empty body |
| Missing token | `401` on reads and writes, `403` on deletes | `403` everywhere (report: `400`) |
| Create room / message | `200 {"success": true}` | `201` with the resource |
| Create booking | `201` with the booking | `201 {"bookingid", "booking"}` |
| Validation errors | `{"errors": […]}`, or a bare array from messages | `{"error", "errorCode", "errorMessage", "fieldErrors": […]}` |
| Double-booking | `409 {"error": "Failed to create booking"}` | `409`, empty body |
| Bookings without a room filter | `400 "Room ID is required"` | `200`, every booking |
| Unread count requested by the page | `/api/message/count` | `/ui-api/message/count` |

The suite was updated to the right-hand column on 2026-12-30. Three recorded
findings had stopped reproducing and were retired (above); the rest still do.
If the instance ever moves back, the same single symptom will point here:
`AuthClient.loginAsAdminAsync` reports *"…set no token cookie"* and names the
body it got instead.

## 🔍 Five things that went wrong while writing this

Recorded because each one changed the code, and because the first is the kind of
mistake that ends up in a bug report to someone else's team.

**A defect that wasn't.** The branding write was first written up as a silent
no-op after a single write-then-read. Then the seeded `logoUrl` turned out to
have changed since the previous probe, which meant *something* had persisted, and
the whole conclusion was suspect. Cloudflare reports `cf-cache-status: DYNAMIC`
on the route, so CDN caching was ruled out too. The claim only went into the
suite once a marker written to `name` had been polled every five seconds for a
full minute — twelve reads, no change. The published finding is the one that
survived that; the first draft would have been wrong. And it did not last:
re-measured after a reseed, the write lands 20–90 seconds later, so the entry has
been retired (see "Retired" above). A minute was not long enough to wait.

**Five leaked rooms.** The `test.fail` room-creation test registered its cleanup
*after* the first assertion — in a test expected to fail on that very assertion,
so it never ran. Five rooms accumulated on the shared instance before the pattern
was spotted. Hence rule 1 above: arm the undo before the write, always.

**Counting things this suite does not own.** Three tests compared totals — row
counts and unread counts — before and after an action. All three failed once the
suite ran in parallel, because another worker's data landed in between. One
failed with 19 before and 18 *after* creating a message. Hence rule 3.

**Reading 202 as if it meant 200.** Deletion assertions were written on the line
after the delete, and passed three runs in four. `202 Accepted` means the work is
queued, not done — the status code had been saying so all along. They are polled
now.

**An anonymous client that would not have been.** When login started answering
with `Set-Cookie`, the obvious fix was to read the token from that header and
carry on. But a Playwright request context keeps a cookie jar, and every client
in a test shared one context - so after the login, the "anonymous" clients would
have sent the admin token with every request. The protection tests would have
failed for a confusing reason; the test documenting the unguarded inbox would
have gone on "passing" while proving nothing. Logins now go through a context of
their own (`authContext` in `fixtures/api.ts`).

---

## 📊 Stability

Before the contract change: eight consecutive full runs, ~18 seconds each.

Seven were clean at 56/56 (the count before the branding test was retired). One run had a single failure on a booking test that
could not be reproduced in six targeted repeats, and which came back as a `500`
from the host. Concurrency was investigated and ruled out as the cause: 22 rooms
created four-at-a-time and then sequentially returned `200` every time.

After the contract update of 2026-12-30: four consecutive full runs, all clean at
60/60 - two with the local settings (4 workers, ~20 seconds) and two with the CI
settings (2 workers, ~26 seconds). One of them ran with two look-alike messages
planted in the inbox first - one with the subject and sender name of a suite
booking notification - and both were still there afterwards.

Local `retries` is deliberately left at **0** so that host flakiness stays
visible rather than being quietly absorbed; CI uses 2. `RoomClient` retries
exactly once, and only on a `5xx` — never on a `4xx`, which would turn a real
validation failure into a confusing timeout.
