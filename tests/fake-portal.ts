import { SimplePracticeClient } from '../src/client.js';
import { tempStore } from './helpers.js';

/**
 * A routed stand-in for the Client Portal API, for the scheduling tools: they
 * make many reads per call, so a response queue would be brittle. Shapes
 * follow docs/SIMPLEPRACTICE-SCHEDULING.md. All names are fictional.
 */

type Rec = Record<string, unknown>;

export interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  /** Throw instead of answering — a dropped connection. */
  throws?: string;
}

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export const TZ = 'America/New_York';

export function appointment(over: Rec = {}): Rec {
  return {
    id: '7001',
    startTime: '2026-12-03T13:00:00.000-05:00',
    endTime: '2026-12-03T13:55:00.000-05:00',
    serviceDescription: 'TELEHEALTH CoParenting Session (55 min)',
    isCancellable: true,
    confirmationStatus: null,
    fee: '150.0',
    clinicianId: '101',
    officeId: '201',
    client: { id: '301', type: 'clientCouples', firstName: 'Sam & Alex', lastName: '' },
    ...over,
  };
}

export interface PortalState {
  practice: Rec;
  currentClient: Rec;
  scheduled: Rec[];
  requested: Rec[];
  clinicians: Rec[];
  services: Record<string, Rec[]>;
  offices: Rec[];
  spots: Array<{ start: string; end?: string }>;
  onDelete?: (id: string) => Reply;
  /** Runs after each appointments read is answered — to change the portal mid-call. */
  afterAppointmentsRead?: () => void;
  onReservation?: () => Reply;
  onAppointment?: () => Reply;
}

export function defaultState(): PortalState {
  return {
    practice: {
      id: '9',
      fullName: 'Example Counseling',
      timeZone: TZ,
      isClientAllowedToCancelAppt: true,
      clientCancellableHrs: 24,
      autoAcceptAppointmentRequests: false,
    },
    currentClient: {
      id: '300',
      type: 'clients',
      firstName: 'Sam',
      lastName: 'Rivera',
      permissions: '{"selfScheduling":true,"appointments":true}',
    },
    scheduled: [appointment()],
    requested: [],
    clinicians: [{ id: '101', firstName: 'Dana', lastName: 'Reyes', profileTitle: 'LCSW' }],
    services: {
      '101': [
        { id: '401', description: 'TELEHEALTH CoParenting Session (55 min)', duration: 55, rate: 150, callToBook: false },
        { id: '402', description: 'Intake', duration: 60, rate: 200, callToBook: true },
      ],
    },
    offices: [
      { id: '201', name: 'Video Office', isVideo: true },
      { id: '202', name: 'Main Office', street: '1 Main St', city: 'Charlotte', state: 'NC', zip: '28202', isVideo: false },
    ],
    spots: [
      { start: '2026-12-10T13:00:00.000-05:00', end: '2026-12-10T13:55:00.000-05:00' },
      { start: '2026-12-10T15:00:00.000-05:00', end: '2026-12-10T15:55:00.000-05:00' },
    ],
  };
}

function appointmentDoc(list: Rec[], s: PortalState): Rec {
  const data = list.map((a) => {
    const { id, clinicianId, officeId, client, ...attributes } = a;
    const c = client as Rec | undefined;
    return {
      id,
      type: 'appointments',
      attributes,
      relationships: {
        ...(clinicianId ? { clinician: { data: { id: clinicianId, type: 'clinicians' } } } : {}),
        ...(officeId ? { office: { data: { id: officeId, type: 'offices' } } } : {}),
        ...(c ? { client: { data: { id: c.id, type: c.type } } } : {}),
      },
    };
  });
  const included = [
    ...s.clinicians.map(({ id, ...attributes }) => ({ id, type: 'clinicians', attributes })),
    ...s.offices.map(({ id, ...attributes }) => ({ id, type: 'offices', attributes })),
    ...list
      .map((a) => a.client as Rec | undefined)
      .filter((c): c is Rec => !!c)
      .map(({ id, type, ...attributes }) => ({ id, type, attributes })),
  ];
  return { data, included };
}

const resource = (type: string) => ({ id, ...attributes }: Rec) => ({ id, type, attributes });

export function fakePortal(state: PortalState = defaultState()) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const path = u.pathname.replace('/client-portal-api', '');
    const body =
      init.body instanceof FormData
        ? Object.fromEntries(init.body.entries())
        : typeof init.body === 'string'
          ? JSON.parse(init.body)
          : undefined;
    calls.push({ method, path, query: u.searchParams, body });

    let reply: Reply;
    if (method === 'GET' && path === '/environment') {
      const { id: cid, type: ctype, ...cattrs } = state.currentClient;
      const { id: pid, ...pattrs } = state.practice;
      reply = {
        body: {
          data: [
            {
              id: '1',
              type: 'environments',
              relationships: {
                currentPractice: { data: { id: pid, type: 'practices' } },
                currentClient: { data: { id: cid, type: ctype } },
              },
            },
          ],
          included: [
            { id: pid, type: 'practices', attributes: pattrs },
            { id: cid, type: ctype, attributes: cattrs },
          ],
        },
      };
    } else if (method === 'GET' && path === '/appointments') {
      const pending = u.searchParams.get('filter[hasPendingConfirmation]') === 'true';
      const size = Number(u.searchParams.get('page[size]'));
      const page = Number(u.searchParams.get('page[number]'));
      const list = (pending ? state.requested : state.scheduled).slice((page - 1) * size, page * size);
      reply = { body: appointmentDoc(list, state) };
      state.afterAppointmentsRead?.();
    } else if (method === 'GET' && path === '/clinicians') {
      reply = { body: { data: state.clinicians.map(resource('clinicians')) } };
    } else if (method === 'GET' && path === '/cpt-codes') {
      const list = state.services[u.searchParams.get('filter[clinicianId]') ?? ''] ?? [];
      reply = { body: { data: list.map(resource('cptCodes')) } };
    } else if (method === 'GET' && path === '/offices') {
      reply = { body: { data: state.offices.map(resource('offices')) } };
    } else if (method === 'GET' && path === '/slots') {
      reply = {
        body: { data: [{ id: '2026-12-10', type: 'slots', attributes: { date: '2026-12-10', spots: state.spots } }] },
      };
    } else if (method === 'DELETE' && path.startsWith('/appointments/')) {
      const id = path.split('/').pop() as string;
      reply = state.onDelete?.(id) ?? { status: 204, raw: '' };
      if ((reply.status ?? 200) < 400 && !reply.throws) {
        state.scheduled = state.scheduled.filter((a) => a.id !== id);
        state.requested = state.requested.filter((a) => a.id !== id);
      }
    } else if (method === 'POST' && path === '/reservations') {
      reply = state.onReservation?.() ?? { status: 201, body: { data: { id: '88', type: 'reservations' } } };
    } else if (method === 'POST' && path === '/appointments') {
      reply = state.onAppointment?.() ?? {
        status: 201,
        body: { data: { id: '7002', type: 'appointments', attributes: { confirmationStatus: 'Pending' } } },
      };
    } else {
      reply = { status: 200, raw: '<html>shell</html>' };
    }

    if (reply.throws) throw new Error(reply.throws);
    const status = reply.status ?? 200;
    const text = reply.raw ?? JSON.stringify(reply.body ?? {});
    // A real Response (null body where the status forbids one): the client
    // streams the body through mcp-utils' fetchBounded.
    return new Response([204, 205, 304].includes(status) ? null : text, {
      status,
      headers: new Headers({ 'content-type': reply.raw?.startsWith('<') ? 'text/html' : 'application/vnd.api+json' }),
    });
  }) as unknown as typeof fetch;

  const client = new SimplePracticeClient({ fetchImpl, store: tempStore() });
  client.saveSession('simplepractice-session=abc123');
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { client, calls, writes, state };
}
