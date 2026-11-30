import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clinicianName,
  dashedType,
  displayRange,
  listSlots,
  locationView,
  monthChunks,
  readContext,
  serviceView,
  snapshotAppointment,
  submitRequest,
  usableTimeZone,
  type PortalContext,
  type ResolvedBooking,
} from '../src/scheduling.js';
import { makeSignedInClient } from './helpers.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.SIMPLEPRACTICE_PRACTICE = 'examplecounseling';
});
afterEach(() => {
  process.env = { ...saved };
});

describe('usableTimeZone', () => {
  it('keeps a real IANA zone', () => {
    expect(usableTimeZone('America/New_York')).toBe('America/New_York');
  });

  it.each([undefined, '', 42, 'Eastern Time (US & Canada)'])('falls back to UTC for %o', (tz) => {
    expect(usableTimeZone(tz)).toBe('UTC');
  });
});

describe('displayRange', () => {
  it('renders a start alone when there is no usable end', () => {
    expect(displayRange('2026-12-03T18:00:00Z', 'nonsense', 'America/New_York')).toBe('Thu, 12/3/2026, 1:00 PM EST');
  });

  it('is undefined for a missing or unparseable start', () => {
    expect(displayRange(undefined, undefined, 'UTC')).toBeUndefined();
    expect(displayRange('soon', undefined, 'UTC')).toBeUndefined();
  });
});

describe('names and places', () => {
  it('reads an office with no address as just its name', () => {
    expect(locationView({ id: '1', name: 'Room', isVideo: false })).toEqual({ id: '1', kind: 'in-person', name: 'Room' });
    expect(locationView(null)).toBeNull();
  });

  it('adds a suffix, and is undefined for a nameless or missing clinician', () => {
    expect(clinicianName({ firstName: 'Dana', lastName: 'Reyes', suffix: 'PhD' })).toBe('Dana Reyes, PhD');
    expect(clinicianName({})).toBeUndefined();
    expect(clinicianName(undefined)).toBeUndefined();
  });

  it('dashes the camelCase type the portal answers with', () => {
    expect(dashedType('clientCouples')).toBe('client-couples');
    expect(dashedType('clients')).toBe('clients');
  });

  it('projects a sparse service and a sparse appointment to nulls rather than dropping keys', () => {
    expect(serviceView({ id: 5 })).toEqual({ id: '5', description: null, durationMinutes: null, fee: null, callToBook: false });
    const s = snapshotAppointment({ id: 1, client: { id: '3' } }, 'scheduled', 'UTC');
    expect(s).toMatchObject({ id: '1', service: null, fee: null, clients: [], shared: false, isCancellable: false });
  });
});

describe('monthChunks', () => {
  it('splits a range at month boundaries and is empty for an empty range', () => {
    const a = new Date('2026-11-30T00:00:00Z');
    const b = new Date('2027-01-02T00:00:00Z');
    expect(monthChunks(a, b).map(([x, y]) => [x.toISOString(), y.toISOString()])).toEqual([
      ['2026-11-30T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
      ['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
      ['2027-01-01T00:00:00.000Z', '2027-01-02T00:00:00.000Z'],
    ]);
    expect(monthChunks(a, a)).toEqual([]);
  });
});

describe('listSlots', () => {
  it('skips malformed days and spots, and keeps a spot with no end', async () => {
    const { client } = makeSignedInClient([
      {
        body: {
          data: [
            { id: 'a', type: 'slots', attributes: { spots: 'none' } },
            {
              id: 'b',
              type: 'slots',
              attributes: {
                spots: [{ end: 'x' }, { start: 'garbage' }, { start: '2026-12-10T18:00:00Z' }, { start: '2026-12-10T18:00:00Z' }],
              },
            },
          ],
        },
      },
    ]);
    const { slots } = await listSlots(client, {
      clinicianId: '1',
      cptCodeId: '2',
      officeId: '3',
      start: new Date('2026-12-10T00:00:00Z'),
      end: new Date('2026-12-11T00:00:00Z'),
      timeZone: 'UTC',
    });
    expect(slots).toEqual([{ start: '2026-12-10T18:00:00Z', end: undefined, display: 'Thu, 12/10/2026, 6:00 PM UTC' }]);
  });
});

describe('readContext', () => {
  it('copes with an environment that names no practice or client', async () => {
    const { client } = makeSignedInClient([{ body: { data: [] } }]);
    const ctx = await readContext(client);
    expect(ctx).toMatchObject({ currentClient: null, maySelfSchedule: false, practice: { timeZone: 'UTC' } });
  });
});

describe('submitRequest', () => {
  const ctx = { practice: { id: undefined } } as unknown as PortalContext;
  const booking = {
    start: '2026-12-10T18:00:00Z',
    clinician: { id: '1' },
    service: { id: '2' },
    location: { id: '3' },
  } as unknown as ResolvedBooking;

  it('sends a null practice when the environment named none, and returns attribute-less records', async () => {
    const { client, calls } = makeSignedInClient([
      { status: 201, body: { data: { id: '88', type: 'reservations' } } },
      { status: 201, body: { data: { id: '9', type: 'appointments' } } },
    ]);
    const created = await submitRequest(client, ctx, booking, { id: '7', type: 'clients', name: 'X' }, undefined);
    expect(JSON.parse(calls[0].init.body as string).data.relationships.practice).toEqual({ data: null });
    expect(created).toEqual({ id: '9', type: 'appointments' });
  });
});
