# SimplePractice Client Portal — scheduling endpoints

Base, headers and auth are as in [SIMPLEPRACTICE-API.md](SIMPLEPRACTICE-API.md).

**Provenance.** Everything below was read from the portal's public sourcemaps
(`widget-cdn.simplepractice.com/assets/chunk.ec0ef493d834c46be061.js.map`,
fetched 2026-11-30): adapters, models, routes and services of the
`client-portal` app. **None of it has been confirmed against a live portal
yet.** Each row says what would confirm it. Read endpoints can be confirmed
with a signed-in session; the write endpoints can only be confirmed by doing a
real write.

Source files cited are paths inside the sourcemap's `client-portal/` tree.

## Summary

| Need | Endpoint | Status |
|---|---|---|
| Cancel a scheduled appointment | `DELETE /appointments/<id>` | source only |
| Withdraw a pending request | `DELETE /appointments/<id>` (same call) | source only |
| Bookable services | `GET /cpt-codes?filter[clinicianId]=` | source only |
| Clinicians | `GET /clinicians` | source only |
| Locations | `GET /offices?filter[clinicianId]=&filter[cptCodeId]=` | source only |
| Open slots | `GET /slots?filter[...]` | source only |
| Hold a slot | `POST /reservations` | source only |
| Submit the request | `POST /appointments` (multipart form-data) | source only |
| Native reschedule | **none exists** | source: no reschedule code anywhere |

## Cancel / withdraw

`services/appointment.js` → `adapter.deleteRecord(...)`:

```
DELETE /client-portal-api/appointments/<id>
```

- **No body.** Ember's `deleteRecord` sends none. The signed-in portal's
  cancel modal (`components/site/appointments/appointment-card.hbs`) is just
  "Cancel appointment — No, Keep It / Yes, Cancel It". **There is no reason
  or message field.**
- The `cancelReason` attribute (max 150 chars, required) belongs only to the
  **unauthenticated SMS/email attendance flow** (`routes/client-attendance.js`,
  `PATCH /unauthenticated-appointments/<token>`). That flow is keyed by a
  per-reminder token this server never sees. It is not usable here.
- **Response:** either a JSON:API document, which the app pushes into its
  store (the updated record), or an empty body. On an empty body the app
  assumes "cancel resulted in access destruction" and reloads the environment.
  That happens for a prospective client whose only appointment was the
  request.
- **Withdrawing a request is the same call.** The Requested tab
  (`routes/site/appointments/requested.js`) reuses `destroyModel` → the same
  `DELETE`. The post-booking confirmation page also cancels the just-made
  request this way.
- **Who may cancel.** The Cancel button shows only when
  `currentClient.permissions.selfScheduling && appointment.isCancellable`.
  Otherwise the portal shows "Call to cancel <practice phone>".

### Cancellation policy / late fee

**The portal shows no policy text and no fee before cancelling.** The only
related data is on the practice record (`models/practice.js`, already
included by `/environment` as `currentPractice`):

| Attribute | Meaning |
|---|---|
| `isClientAllowedToCancelAppt` | practice allows client cancellation at all |
| `clientCancellableHrs` | cancellation window in hours; `isCancellable` goes false inside it |
| `timeZone` | practice time zone |
| `selfScheduleMinimumLeadTime` | minimum lead time for requests |
| `autoAcceptAppointmentRequests` | **a request may be confirmed immediately**, so it would come back scheduled, not requested |

The fee available is the service rate (`cpt-codes[].rate`) and
`appointments[].fee`. Any late-cancel fee lives outside the portal.

## Booking flow (existing, signed-in client)

Route order: clinician → service → location → date → (message) → information
→ confirmation (`routes/-request/*`, `services/widget-steps.js`).

### Clinicians — `routes/-request/clinician.js`

```
GET /clinicians?filter[officeId]=&filter[globalMonarchChannelId]=
```

Both filters are optional. Attributes include `firstName`, `lastName`,
`middleName`, `suffix`, `profileTitle`, `nextAvailability`, and the `cptCodes`
relationship. A single clinician is auto-selected.

### Services — `routes/-request/service.js`

```
GET /cpt-codes?filter[clinicianId]=<id>[&filter[officeId]=]
```

`cpt-code` attributes: `description`, `duration` (minutes), `rate` (float),
`callToBook` (boolean: cannot be self-requested), `requireCreditCardForNewClients`.

### Locations — `routes/-request/location.js`

```
GET /offices?filter[clinicianId]=<id>&filter[cptCodeId]=<id>
```

`office` attributes: `name`, `street`, `city`, `state`, `zip`, `isVideo`
(telehealth), `isPublic`.

### Slots — `routes/-request/date.js`, `models/slot.js`

```
GET /slots?filter[clinicianId]=&filter[cptCodeId]=&filter[officeId]=
          &filter[startDate]=<ISO>&filter[endDate]=<ISO>&filter[timeZone]=<IANA>
```

`startDate` is `max(requested, now)`. The app asks for one calendar month at a
time (to `endOf('month')`). One `slot` record per day: `id` = `YYYY-MM-DD`,
`date`, `spots: [{ start, end }]` (ISO timestamps).

### Hold a slot — `routes/-request/date.js` `persistReservationTask`

```
POST /reservations?fields[reservations]=id
{ data: { type: 'reservations',
          attributes: { startTime: <ISO> },
          relationships: { practice, clinician, cptCode, office, channel } } }
```

Plain JSON:API (there is no reservation adapter). **This is a write.** It
holds the slot server-side for this session. How long the hold lasts, and
whether an abandoned hold must be released, is unknown.

### Submit — `routes/-request/-mixins/persist-appointment.js`, `services/pending-appointment.js`

```
POST /appointments
Content-Type: multipart/form-data
data[type]=appointments
data[attributes][visitReason]=<message ≤ 600 chars>
data[attributes][schedulingSource]=...
data[relationships][client][data][type|id]=<current client>
...
```

- **The body does not name the clinician, service, office or time.** The
  server pairs the appointment with the reservation this session just made.
  So "request appointment" is two writes, in order: reservation, then
  appointment.
- The appointment adapter mixes in `ember-cli-form-data`, which turns every
  POST/PATCH body into `FormData` (`data[attributes][x]` keys). It is not
  known whether the API would also accept `application/vnd.api+json`. The app
  only sends JSON in its test build.
- The result is the created appointment. Expect `confirmationStatus:
  "Pending"`, unless `autoAcceptAppointmentRequests` is on.

## Reschedule

There is **no reschedule endpoint, route or UI string** anywhere in the
source. A portal user reschedules by cancelling and requesting again. The
tool therefore has to compose: reservation → appointment request → cancel
the old one.

## Shared appointments

`appointments[].client` is a polymorphic `treatable-client` and can be a
`client-couple` (e.g. "Alison & Chris"). Cancelling deletes the appointment
for everyone on it. The portal does not warn about this.

## How the tools use this

| Tool | Calls |
|---|---|
| `simplepractice_list_services` | `/environment`, `/clinicians`, `/cpt-codes` per clinician, `/offices` per clinician and service |
| `simplepractice_find_slots` | `/slots`, split at month boundaries as the portal does |
| `simplepractice_request_appointment` | the reads above to resolve names and confirm the slot is offered, then `POST /reservations` → `POST /appointments` |
| `simplepractice_cancel_appointment` / `_withdraw_request` | the `/appointments` lists to re-read it, then `DELETE /appointments/<id>` |
| `simplepractice_reschedule_appointment` | request (as above), and only once that succeeds, `DELETE` the old one |

Re-reading an appointment means scanning `GET /appointments` (both sides of
`hasPendingConfirmation`, up to 10 pages each). The portal itself never
fetches a single appointment by id, so neither does this server.

Every write goes through the same confirmation gate as the sign-in email. The
gate binds the arguments **and the preview shown**, then reads again
immediately before acting. A transport failure, timeout, 5xx or HTML answer
on a write is reported as `status: "unknown"` and never retried.

## Decisions

- **No cancellation reason.** The signed-in API has no field for one (above),
  so the cancel tools take none rather than accept text that would go nowhere.
- **A reschedule's new request is for whoever is on the current appointment**
  (the couple record, for a shared one), not necessarily the login's own
  client. The portal's own flow always requests for `currentClient`, so this
  is where the two could differ. See below.

## Open questions

1. **Live confirmation.** No endpoint here has been called against a live
   portal yet. The read endpoints need only a signed-in session. The writes
   can only be confirmed by a real cancel or request.
2. **Reservation hold lifetime.** If `POST /appointments` is refused after
   `POST /reservations` succeeded, a hold may linger. The tools say so, but how
   long it lasts is unknown.
3. **JSON vs multipart for `POST /appointments`.** Implemented as multipart,
   matching production. Unknown whether JSON would also be accepted.
4. **Requesting for a couple record.** Whether `POST /appointments` accepts a
   `client-couples` client when the session's `currentClient` is an
   individual. If it does not, the reschedule is refused at the request step,
   and the current appointment is left untouched.
5. **Cancelling a shared appointment.** The portal deletes it for everyone on
   it. Whether the other client is notified is the practice's configuration,
   and not visible here.
