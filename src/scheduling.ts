/**
 * Schedule management against the Client Portal: the reads a booking needs
 * and the writes a client may make. Every endpoint here is documented, with
 * its provenance, in docs/SIMPLEPRACTICE-SCHEDULING.md.
 *
 * The writes were read out of the portal's shipped source and have NOT been
 * exercised against a live portal: a cancel is a real cancel, so there was no
 * read-only way to confirm them. Keep that in mind before trusting a shape
 * here over a live observation.
 */
import { hashConfirmPayload, McpToolError } from '@chrischall/mcp-utils';
import { OutcomeUnknownError, type SimplePracticeClient } from './client.js';
import { parseJsonString } from './jsonapi.js';

type Rec = Record<string, unknown>;

/** The portal pages appointments 50 at a time; this caps a lookup's scan. */
const PAGE_SIZE = 50;
const MAX_PAGES = 10;

// ---------------------------------------------------------------- context --

export interface PortalContext {
  host: string;
  practice: {
    id: string | undefined;
    name: string | undefined;
    timeZone: string;
    clientMayCancel: boolean | undefined;
    cancellationNoticeHours: number | undefined;
    autoAcceptsRequests: boolean | undefined;
  };
  currentClient: ClientRef | null;
  /** `permissions.selfScheduling`: the portal hides Cancel and Request without it. */
  maySelfSchedule: boolean;
}

export interface ClientRef {
  id: string;
  /** The JSON:API type as the portal answers it: `clients`, `clientCouples`. */
  type: string;
  name: string;
}

/**
 * The time zone used for display. The portal itself only honours a practice
 * zone that is a real IANA name, so anything else falls back to UTC rather
 * than throwing out of `Intl`.
 */
export function usableTimeZone(tz: unknown): string {
  if (typeof tz !== 'string' || !tz) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function personName(c: Rec): string {
  return [c.preferredName ?? c.firstName, c.lastName].filter(Boolean).join(' ');
}

function clientRef(c: unknown): ClientRef | null {
  if (!c || typeof c !== 'object') return null;
  const r = c as Rec;
  if (typeof r.id !== 'string' || typeof r.type !== 'string') return null;
  return { id: r.id, type: r.type, name: personName(r) };
}

export async function readContext(client: SimplePracticeClient): Promise<PortalContext> {
  const host = client.portalHost();
  const { records } = await client.list('/environment', { include: 'currentPractice,currentClient' });
  const env = records[0] ?? {};
  const practice = (env.currentPractice ?? {}) as Rec;
  const current = env.currentClient as Rec | undefined;
  const permissions = parseJsonString(current?.permissions);
  return {
    host,
    practice: {
      id: practice.id as string | undefined,
      name: practice.fullName as string | undefined,
      timeZone: usableTimeZone(practice.timeZone),
      clientMayCancel: practice.isClientAllowedToCancelAppt as boolean | undefined,
      cancellationNoticeHours: practice.clientCancellableHrs as number | undefined,
      autoAcceptsRequests: practice.autoAcceptAppointmentRequests as boolean | undefined,
    },
    currentClient: clientRef(current),
    maySelfSchedule: permissions?.selfScheduling === true,
  };
}

// -------------------------------------------------------------- formatting --

function zoneName(date: Date, tz: string): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName');
  /* v8 ignore next -- Intl always emits a timeZoneName part when asked for one */
  return part?.value ?? tz;
}

/** `Thu, 12/3/2026, 1:00 PM – 1:55 PM EST`, in the practice's zone. */
export function displayRange(start: unknown, end: unknown, tz: string): string | undefined {
  if (typeof start !== 'string') return undefined;
  const s = new Date(start);
  if (Number.isNaN(s.getTime())) return undefined;
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
  }).format(s);
  const time = (d: Date) =>
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d);
  const e = typeof end === 'string' ? new Date(end) : null;
  const range = e && !Number.isNaN(e.getTime()) ? `${time(s)} – ${time(e)}` : time(s);
  return `${day}, ${range} ${zoneName(s, tz)}`;
}

export interface LocationView {
  id: string | undefined;
  kind: 'telehealth' | 'in-person';
  name: string | undefined;
  address?: string;
}

export function locationView(office: unknown): LocationView | null {
  if (!office || typeof office !== 'object') return null;
  const o = office as Rec;
  if (o.isVideo === true) return { id: o.id as string | undefined, kind: 'telehealth', name: o.name as string | undefined };
  const address = [o.street, o.city, [o.state, o.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return {
    id: o.id as string | undefined,
    kind: 'in-person',
    name: o.name as string | undefined,
    ...(address ? { address } : {}),
  };
}

export function clinicianName(c: unknown): string | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const r = c as Rec;
  const name = [r.firstName, r.middleName, r.lastName].filter(Boolean).join(' ');
  const full = r.suffix ? `${name}, ${String(r.suffix)}` : name;
  return full || undefined;
}

// ------------------------------------------------------------ appointments --

export type AppointmentStatus = 'scheduled' | 'requested';

export interface AppointmentSnapshot {
  id: string;
  status: AppointmentStatus;
  confirmationStatus: unknown;
  start: unknown;
  end: unknown;
  when: string | undefined;
  service: unknown;
  clinician: { id: string | undefined; name: string | undefined };
  location: LocationView | null;
  fee: unknown;
  isCancellable: boolean;
  /** Everyone the appointment is for, as the portal names them. */
  clients: ClientRef[];
  /** More than one person is on it: changing it changes it for all of them. */
  shared: boolean;
}

/**
 * A couple record (`clientCouples`) is one appointment for two people — the
 * "Alison & Chris" case. A name that joins two people is read the same way,
 * because the cost of missing a shared appointment is cancelling someone
 * else's session without telling them.
 */
function isShared(clients: ClientRef[]): boolean {
  return clients.some((c) => /couple/i.test(c.type) || /\s(&|and)\s/i.test(c.name));
}

export function snapshotAppointment(a: Rec, status: AppointmentStatus, tz: string): AppointmentSnapshot {
  const clinician = a.clinician as Rec | undefined;
  const ref = clientRef(a.client);
  const clients = ref ? [ref] : [];
  return {
    id: String(a.id),
    status,
    confirmationStatus: a.confirmationStatus ?? null,
    start: a.startTime,
    end: a.endTime,
    when: displayRange(a.startTime, a.endTime, tz),
    service: a.serviceDescription ?? null,
    clinician: { id: clinician?.id as string | undefined, name: clinicianName(clinician) },
    location: locationView(a.office),
    fee: a.fee ?? null,
    isCancellable: a.isCancellable === true,
    clients,
    shared: isShared(clients),
  };
}

/** A version of an appointment that changes whenever anything a preview shows does. */
export function revisionOf(s: AppointmentSnapshot): string {
  return hashConfirmPayload(s);
}

/**
 * Find one appointment by id. The portal has no single-appointment read — its
 * own screens only ever list — so this scans both sides of the
 * pending-confirmation filter, page by page.
 */
export async function findAppointment(
  client: SimplePracticeClient,
  id: string,
  tz: string
): Promise<AppointmentSnapshot | null> {
  for (const status of ['scheduled', 'requested'] as const) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { records } = await client.list('/appointments', {
        include: 'clinician,office,client',
        filter: { hasPendingConfirmation: status === 'requested' },
        page: { number: page, size: PAGE_SIZE },
      });
      const hit = records.find((r) => String(r.id) === id);
      if (hit) return snapshotAppointment(hit, status, tz);
      if (records.length < PAGE_SIZE) break;
    }
  }
  return null;
}

export async function requireAppointment(
  client: SimplePracticeClient,
  id: string,
  tz: string
): Promise<AppointmentSnapshot> {
  const found = await findAppointment(client, id, tz);
  if (!found) {
    throw new McpToolError(`No scheduled or requested appointment ${id} in this Client Portal.`, {
      hint: 'List them with simplepractice_list_appointments (status "scheduled" and "requested") and use an id from there.',
    });
  }
  return found;
}

// ----------------------------------------------------------------- booking --

export interface ServiceView {
  id: string;
  description: unknown;
  durationMinutes: unknown;
  fee: unknown;
  /** The practice takes this service by phone only — it cannot be requested here. */
  callToBook: boolean;
}

export function serviceView(c: Rec): ServiceView {
  return {
    id: String(c.id),
    description: c.description ?? null,
    durationMinutes: c.duration ?? null,
    fee: c.rate ?? null,
    callToBook: c.callToBook === true,
  };
}

export async function listClinicians(client: SimplePracticeClient): Promise<Rec[]> {
  return (await client.list('/clinicians')).records;
}

export async function listServices(client: SimplePracticeClient, clinicianId: string): Promise<Rec[]> {
  return (await client.list('/cpt-codes', { filter: { clinicianId } })).records;
}

export async function listLocations(
  client: SimplePracticeClient,
  clinicianId: string,
  cptCodeId: string
): Promise<Rec[]> {
  return (await client.list('/offices', { filter: { clinicianId, cptCodeId } })).records;
}

export interface SlotView {
  start: string;
  end: string | undefined;
  display: string | undefined;
}

/**
 * Split `[start, end)` at UTC month boundaries: the portal only ever asks for
 * slots one calendar month at a time, so this never sends a range it does not.
 */
export function monthChunks(start: Date, end: Date): Array<[Date, Date]> {
  const chunks: Array<[Date, Date]> = [];
  let from = start;
  while (from < end) {
    const nextMonth = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const to = nextMonth < end ? nextMonth : end;
    chunks.push([from, to]);
    from = to;
  }
  return chunks;
}

export async function listSlots(
  client: SimplePracticeClient,
  q: { clinicianId: string; cptCodeId: string; officeId: string; start: Date; end: Date; timeZone: string }
): Promise<{ slots: SlotView[]; raw: Rec[] }> {
  const raw: Rec[] = [];
  const seen = new Map<number, SlotView>();
  for (const [from, to] of monthChunks(q.start, q.end)) {
    const { records } = await client.list('/slots', {
      filter: {
        clinicianId: q.clinicianId,
        cptCodeId: q.cptCodeId,
        officeId: q.officeId,
        startDate: from.toISOString(),
        endDate: to.toISOString(),
        timeZone: q.timeZone,
      },
    });
    raw.push(...records);
    for (const day of records) {
      const spots = Array.isArray(day.spots) ? (day.spots as Rec[]) : [];
      for (const spot of spots) {
        if (typeof spot.start !== 'string') continue;
        const at = Date.parse(spot.start);
        if (Number.isNaN(at) || at < q.start.getTime() || at >= q.end.getTime() || seen.has(at)) continue;
        const end = typeof spot.end === 'string' ? spot.end : undefined;
        seen.set(at, { start: spot.start, end, display: displayRange(spot.start, end, q.timeZone) });
      }
    }
  }
  const slots = [...seen.entries()].sort(([a], [b]) => a - b).map(([, s]) => s);
  return { slots, raw };
}

export interface BookingChoice {
  clinicianId: string;
  serviceId: string;
  locationId: string;
  startTime: string;
}

export interface ResolvedBooking {
  clinician: { id: string; name: string | undefined };
  service: ServiceView;
  location: LocationView;
  start: string;
  end: string | undefined;
  when: string;
  /** Whether the portal is offering exactly this start time right now. */
  offered: boolean;
}

/**
 * Turn ids into the names a preview shows, and check the time is one the
 * portal is offering right now. Unknown ids are refused here, before any
 * preview, so a confirmation can never be for something that does not exist.
 */
export async function resolveBooking(
  client: SimplePracticeClient,
  choice: BookingChoice,
  tz: string
): Promise<ResolvedBooking> {
  const startAt = Date.parse(choice.startTime);
  if (Number.isNaN(startAt)) {
    throw new McpToolError(`"${choice.startTime}" is not an ISO date-time.`, {
      hint: 'Pass a start time exactly as simplepractice_find_slots returned it.',
    });
  }
  const clinician = (await listClinicians(client)).find((c) => String(c.id) === choice.clinicianId);
  if (!clinician) {
    throw new McpToolError(`Clinician ${choice.clinicianId} is not bookable in this Client Portal.`, {
      hint: 'Use a clinician id from simplepractice_list_services.',
    });
  }
  const service = (await listServices(client, choice.clinicianId)).find((c) => String(c.id) === choice.serviceId);
  if (!service) {
    throw new McpToolError(`Service ${choice.serviceId} is not offered by clinician ${choice.clinicianId}.`, {
      hint: 'Use a service id listed under that clinician by simplepractice_list_services.',
    });
  }
  const office = (await listLocations(client, choice.clinicianId, choice.serviceId)).find(
    (o) => String(o.id) === choice.locationId
  );
  if (!office) {
    throw new McpToolError(`Location ${choice.locationId} is not offered for that clinician and service.`, {
      hint: 'Use a location id listed under that service by simplepractice_list_services.',
    });
  }
  const start = new Date(startAt);
  const { slots } = await listSlots(client, {
    clinicianId: choice.clinicianId,
    cptCodeId: choice.serviceId,
    officeId: choice.locationId,
    start,
    end: new Date(startAt + 24 * 60 * 60 * 1000),
    timeZone: tz,
  });
  const spot = slots.find((s) => Date.parse(s.start) === startAt);
  return {
    clinician: { id: choice.clinicianId, name: clinicianName(clinician) },
    service: serviceView(service),
    location: locationView(office) as LocationView,
    start: spot?.start ?? choice.startTime,
    end: spot?.end,
    // The start was validated above, so this always renders.
    when: displayRange(spot?.start ?? choice.startTime, spot?.end, tz) as string,
    offered: spot !== undefined,
  };
}

// ------------------------------------------------------------------ writes --

/** `clientCouples` → `client-couples`: the portal answers camelCase, takes dashed. */
export function dashedType(type: string): string {
  return type.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/** `DELETE /appointments/<id>` — cancel and withdraw are the same call in the portal. */
export async function deleteAppointment(client: SimplePracticeClient, id: string): Promise<void> {
  // The portal answers either the updated record or nothing at all; either
  // way success is the 2xx, which is all a caller needs.
  await client.request(`/appointments/${encodeURIComponent(id)}`, { method: 'DELETE', write: true });
}

/** Where a request stopped, when it did not complete. */
export class RequestStepError extends McpToolError {
  constructor(
    readonly step: 'reservation' | 'appointment',
    cause: McpToolError
  ) {
    super(
      step === 'reservation'
        ? `The time could not be held, so no request was made: ${cause.message}`
        : `The time was held, but the request itself was refused, so no request was made: ${cause.message}`,
      { hint: cause.hint ?? 'Pick another time with simplepractice_find_slots.' }
    );
    this.name = 'RequestStepError';
  }
}

/**
 * An unknown outcome stays unknown — that it may have been applied is the one
 * thing the caller must not lose. Anything else from a write is a definite
 * refusal (every request error is an McpToolError), named by its step.
 */
function rethrowStep(step: RequestStepError['step'], err: unknown): never {
  if (err instanceof OutcomeUnknownError) throw err;
  throw new RequestStepError(step, err as McpToolError);
}

/**
 * Request an appointment the way the portal does: first `POST /reservations`
 * holds the slot for this session, then `POST /appointments` (multipart)
 * submits the request — which names only the client and message, because the
 * server pairs it with the session's reservation.
 */
export async function submitRequest(
  client: SimplePracticeClient,
  ctx: PortalContext,
  booking: ResolvedBooking,
  forClient: ClientRef,
  message: string | undefined
): Promise<Rec> {
  try {
    await client.request('/reservations', {
      method: 'POST',
      write: true,
      query: { fields: { reservations: 'id' } },
      body: {
        data: {
          type: 'reservations',
          attributes: { startTime: booking.start },
          relationships: {
            practice: { data: ctx.practice.id ? { type: 'practices', id: ctx.practice.id } : null },
            clinician: { data: { type: 'clinicians', id: booking.clinician.id } },
            cptCode: { data: { type: 'cpt-codes', id: booking.service.id } },
            office: { data: { type: 'offices', id: booking.location.id } },
            channel: { data: null },
          },
        },
      },
    });
  } catch (err) {
    rethrowStep('reservation', err);
  }
  const form: Record<string, string> = {
    'data[type]': 'appointments',
    'data[attributes][schedulingSource]': 'client_portal',
    'data[relationships][client][data][type]': dashedType(forClient.type),
    'data[relationships][client][data][id]': forClient.id,
  };
  if (message) form['data[attributes][visitReason]'] = message;
  let document;
  try {
    ({ document } = await client.request('/appointments', { method: 'POST', write: true, form }));
  } catch (err) {
    rethrowStep('appointment', err);
  }
  const data = document.data;
  return data && !Array.isArray(data) ? { id: data.id, type: data.type, ...(data.attributes ?? {}) } : {};
}
