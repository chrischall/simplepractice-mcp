import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { registerScheduleTools } from '../src/tools/schedule.js';
import { appointment, defaultState, fakePortal, type PortalState } from './fake-portal.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.SIMPLEPRACTICE_PRACTICE = 'examplecounseling';
  // Date only: the request deadline still needs real timers.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T15:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  process.env = { ...saved };
});

type Elicit = NonNullable<Parameters<typeof createTestHarness>[1]>['elicitation'];

async function harnessFor(state: PortalState = defaultState(), elicitation?: Elicit) {
  const portal = fakePortal(state);
  const harness = await createTestHarness(
    (server) => registerScheduleTools(server, portal.client),
    elicitation ? { elicitation } : undefined
  );
  return { ...portal, harness };
}

type Harness = Awaited<ReturnType<typeof harnessFor>>['harness'];

const out = <T = any>(r: unknown) => parseToolResult<T>(r as never);

async function phase1(harness: Harness, tool: string, args: Record<string, unknown>) {
  const preview = out(await harness.callTool(tool, args));
  expect(preview.status).toBe('confirmation-required');
  return preview;
}

async function confirmed(harness: Harness, tool: string, args: Record<string, unknown>) {
  const preview = await phase1(harness, tool, args);
  return harness.callTool(tool, { ...args, confirmToken: preview.confirmToken });
}

const CANCEL = 'simplepractice_cancel_appointment';
const WITHDRAW = 'simplepractice_withdraw_request';
const REQUEST = 'simplepractice_request_appointment';
const RESCHEDULE = 'simplepractice_reschedule_appointment';

const NEW_SLOT = '2026-12-10T13:00:00.000-05:00';
const BOOKING = { clinicianId: '101', serviceId: '401', locationId: '201', startTime: NEW_SLOT };

// ------------------------------------------------------------------ reads --

describe('simplepractice_list_services', () => {
  it('lists each clinician with their services and the locations each is offered at', async () => {
    const { harness, calls } = await harnessFor();
    const res = out(await harness.callTool('simplepractice_list_services', {}));
    expect(res.practice).toEqual({ name: 'Example Counseling', portal: 'examplecounseling.clientsecure.me', timeZone: 'America/New_York' });
    const [dana] = res.clinicians;
    expect(dana).toMatchObject({ id: '101', name: 'Dana Reyes', title: 'LCSW' });
    expect(dana.services[0]).toEqual({
      id: '401',
      description: 'TELEHEALTH CoParenting Session (55 min)',
      durationMinutes: 55,
      fee: 150,
      callToBook: false,
      locations: [
        { id: '201', kind: 'telehealth', name: 'Video Office' },
        { id: '202', kind: 'in-person', name: 'Main Office', address: '1 Main St, Charlotte, NC 28202' },
      ],
    });
    expect(dana.services[1]).toMatchObject({ id: '402', callToBook: true });
    const officeCall = calls.find((c) => c.path === '/offices')!;
    expect(officeCall.query.get('filter[clinicianId]')).toBe('101');
    expect(officeCall.query.get('filter[cptCodeId]')).toBe('401');
    await harness.close();
  });

  it('returns the portal records untouched under view "full"', async () => {
    const { harness } = await harnessFor();
    const res = out(await harness.callTool('simplepractice_list_services', { view: 'full' }));
    expect(res.clinicians[0]).toMatchObject({ id: '101', type: 'clinicians', firstName: 'Dana' });
    expect(res.clinicians[0].services[0].locations[0]).toMatchObject({ type: 'offices', isVideo: true });
    await harness.close();
  });
});

describe('simplepractice_find_slots', () => {
  const ids = { clinicianId: '101', serviceId: '401', locationId: '201' };

  it('defaults to the next 14 days and shows times in the practice time zone', async () => {
    const { harness, calls } = await harnessFor();
    const res = out(await harness.callTool('simplepractice_find_slots', ids));
    expect(res.timeZone).toBe('America/New_York');
    expect(res.range).toEqual({ start: '2026-11-30T15:00:00.000Z', end: '2026-12-14T15:00:00.000Z' });
    expect(res.slots[0]).toEqual({
      start: NEW_SLOT,
      end: '2026-12-10T13:55:00.000-05:00',
      display: 'Thu, 12/10/2026, 1:00 PM – 1:55 PM EST',
    });
    expect(res.count).toBe(2);
    expect(res).not.toHaveProperty('days');
    const slotCalls = calls.filter((c) => c.path === '/slots');
    // The range crosses a month boundary, and the portal asks a month at a time.
    expect(slotCalls).toHaveLength(2);
    expect(slotCalls[0].query.get('filter[timeZone]')).toBe('America/New_York');
    expect(slotCalls[0].query.get('filter[officeId]')).toBe('201');
    expect(slotCalls[0].query.get('filter[endDate]')).toBe('2026-12-01T00:00:00.000Z');
    await harness.close();
  });

  it('moves a past start up to now, and includes the raw days under view "full"', async () => {
    const { harness } = await harnessFor();
    const res = out(
      await harness.callTool('simplepractice_find_slots', { ...ids, startDate: '2026-01-01', endDate: '2026-12-31', view: 'full' })
    );
    expect(res.range.start).toBe('2026-11-30T15:00:00.000Z');
    expect(res.days.length).toBeGreaterThan(0);
    await harness.close();
  });

  it('refuses an empty or backwards range', async () => {
    const { harness } = await harnessFor();
    const res = await harness.callTool('simplepractice_find_slots', { ...ids, endDate: '2026-11-01' });
    expect(res.isError).toBe(true);
    await harness.close();
  });

  it('refuses a range longer than 62 days', async () => {
    const { harness } = await harnessFor();
    const res = await harness.callTool('simplepractice_find_slots', { ...ids, endDate: '2027-06-01' });
    expect(res.isError).toBe(true);
    await harness.close();
  });
});

// ----------------------------------------------------------------- cancel --

describe('simplepractice_cancel_appointment', () => {
  it('previews everything the user needs to see, and changes nothing', async () => {
    const { harness, writes } = await harnessFor();
    const res = await phase1(harness, CANCEL, { appointmentId: '7001' });
    expect(res.preview).toEqual({
      wouldDo: 'Cancel this appointment',
      practice: { name: 'Example Counseling', portal: 'examplecounseling.clientsecure.me', timeZone: 'America/New_York' },
      appointment: {
        id: '7001',
        status: 'scheduled',
        when: 'Thu, 12/3/2026, 1:00 PM – 1:55 PM EST',
        start: '2026-12-03T13:00:00.000-05:00',
        end: '2026-12-03T13:55:00.000-05:00',
        service: 'TELEHEALTH CoParenting Session (55 min)',
        clinician: 'Dana Reyes',
        location: { id: '201', kind: 'telehealth', name: 'Video Office' },
        fee: '150.0',
      },
      clients: ['Sam & Alex'],
      shared: true,
      sharedWarning: expect.stringMatching(/SHARED APPOINTMENT/),
      cancellationPolicy: {
        clientMayCancelInPortal: true,
        cancellationNoticeHours: 24,
        policyText: null,
        note: expect.stringMatching(/no cancellation-policy or late-fee text/),
      },
      note: expect.stringMatching(/takes no cancellation reason/),
    });
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('cancels exactly once with the token', async () => {
    const { harness, writes } = await harnessFor();
    const res = out(await confirmed(harness, CANCEL, { appointmentId: '7001' }));
    expect(res).toMatchObject({ status: 'cancelled', dispatched: true, shared: true });
    expect(writes()).toEqual([expect.objectContaining({ method: 'DELETE', path: '/appointments/7001', body: undefined })]);
    await harness.close();
  });

  it('refuses a reused token', async () => {
    const state = defaultState();
    state.scheduled.push(appointment({ id: '7003' }));
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, CANCEL, { appointmentId: '7001' });
    await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    // Put it back, so only the token can stop a second cancel.
    state.scheduled.push(appointment());
    const replay = await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    expect(replay.isError).toBe(true);
    expect(out(replay).error).toBe('TOKEN_REUSED');
    expect(writes()).toHaveLength(1);
    await harness.close();
  });

  it('refuses an expired token', async () => {
    const { harness, writes } = await harnessFor();
    const preview = await phase1(harness, CANCEL, { appointmentId: '7001' });
    vi.setSystemTime(new Date('2026-11-30T15:11:00Z'));
    const res = await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    expect(out(res).error).toBe('TOKEN_EXPIRED');
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses a token used for a different appointment', async () => {
    const state = defaultState();
    state.scheduled.push(appointment({ id: '7003' }));
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, CANCEL, { appointmentId: '7001' });
    const res = await harness.callTool(CANCEL, { appointmentId: '7003', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses a token from another tool', async () => {
    const state = defaultState();
    state.requested.push(appointment({ id: '7005', confirmationStatus: 'Pending' }));
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, WITHDRAW, { appointmentId: '7005' });
    const res = await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses, with a fresh preview, when the appointment moved between preview and token', async () => {
    const state = defaultState();
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, CANCEL, { appointmentId: '7001' });
    state.scheduled = [appointment({ startTime: '2026-12-03T14:00:00.000-05:00' })];
    const res = await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    const body = out(res);
    expect(body.error).toBe('DRAFT_CHANGED');
    expect(body.preview.appointment.start).toBe('2026-12-03T14:00:00.000-05:00');
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('asks again, with the fresh preview, when the appointment changes while the prompt is open', async () => {
    const state = defaultState();
    const prompts: string[] = [];
    const { harness, writes } = await harnessFor(state, async (req: any) => {
      prompts.push(req.params.message);
      if (prompts.length === 1) {
        // The practice moves the appointment while the user is reading.
        state.scheduled = [appointment({ startTime: '2026-12-03T16:00:00.000-05:00', endTime: '2026-12-03T16:55:00.000-05:00' })];
        return { action: 'accept', content: { confirmed: true } };
      }
      return { action: 'decline' };
    });
    await harness.callTool(CANCEL, { appointmentId: '7001' });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatch(/1:00 PM/);
    expect(prompts[1]).toMatch(/4:00 PM/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('re-reads right before acting, and refuses with a fresh preview if it changed after approval', async () => {
    const state = defaultState();
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, CANCEL, { appointmentId: '7001' });
    // Changes after phase 2's own read and token check, before the DELETE.
    let reads = 0;
    state.afterAppointmentsRead = () => {
      if (++reads === 1) state.scheduled = [appointment({ startTime: '2026-12-03T16:00:00.000-05:00' })];
    };
    const res = await harness.callTool(CANCEL, { appointmentId: '7001', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    const body = out(res);
    expect(body).toMatchObject({ status: 'changed', dispatched: false, changed: ['appointment'] });
    expect(body.preview.appointment.start).toBe('2026-12-03T16:00:00.000-05:00');
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('cancels on an accepted prompt, and does nothing on a declined one', async () => {
    const accepted = await harnessFor(defaultState(), async () => ({ action: 'accept', content: { confirmed: true } }));
    expect(out(await accepted.harness.callTool(CANCEL, { appointmentId: '7001' })).status).toBe('cancelled');
    expect(accepted.writes()).toHaveLength(1);
    await accepted.harness.close();

    const declined = await harnessFor(defaultState(), async () => ({ action: 'decline' }));
    await declined.harness.callTool(CANCEL, { appointmentId: '7001' });
    expect(declined.writes()).toHaveLength(0);
    await declined.harness.close();
  });

  it('refuses an appointment the portal marks not cancellable, before any preview', async () => {
    const state = defaultState();
    state.scheduled = [appointment({ isCancellable: false })];
    const { harness, writes } = await harnessFor(state);
    const res = await harness.callTool(CANCEL, { appointmentId: '7001' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/will not cancel appointment 7001/);
    expect(JSON.stringify(res)).toMatch(/more than 24 hours ahead/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses when the practice does not allow portal cancellation at all', async () => {
    const state = defaultState();
    state.practice.isClientAllowedToCancelAppt = false;
    state.practice.clientCancellableHrs = null;
    const { harness, writes } = await harnessFor(state);
    const res = await harness.callTool(CANCEL, { appointmentId: '7001' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).not.toMatch(/hours ahead/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses when the login has no self-scheduling permission', async () => {
    const state = defaultState();
    state.currentClient.permissions = '{"selfScheduling":false}';
    const { harness } = await harnessFor(state);
    expect((await harness.callTool(CANCEL, { appointmentId: '7001' })).isError).toBe(true);
    await harness.close();
  });

  it('points a pending request at withdraw_request', async () => {
    const state = defaultState();
    state.requested.push(appointment({ id: '7005' }));
    const { harness } = await harnessFor(state);
    const res = await harness.callTool(CANCEL, { appointmentId: '7005' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/simplepractice_withdraw_request/);
    await harness.close();
  });

  it('refuses an id that is not listed', async () => {
    const { harness } = await harnessFor();
    const res = await harness.callTool(CANCEL, { appointmentId: '9999' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/No scheduled or requested appointment 9999/);
    await harness.close();
  });

  it('finds an appointment past the first page', async () => {
    const state = defaultState();
    state.scheduled = Array.from({ length: 50 }, (_, i) => appointment({ id: String(6000 + i) }));
    state.scheduled.push(appointment());
    const { harness, calls } = await harnessFor(state);
    await phase1(harness, CANCEL, { appointmentId: '7001' });
    expect(calls.some((c) => c.path === '/appointments' && c.query.get('page[number]') === '2')).toBe(true);
    await harness.close();
  });

  it('reports an unknown outcome on a 5xx, once, and tells the caller to look first', async () => {
    const state = defaultState();
    state.onDelete = () => ({ status: 503, raw: 'unavailable' });
    const { harness, writes } = await harnessFor(state);
    const res = await confirmed(harness, CANCEL, { appointmentId: '7001' });
    expect(res.isError).toBe(true);
    const body = out(res);
    expect(body).toMatchObject({ status: 'unknown', dispatched: 'unknown', appointmentId: '7001' });
    expect(body.note).toMatch(/Do NOT retry.*simplepractice_list_appointments/);
    expect(writes()).toHaveLength(1);
    await harness.close();
  });

  it('reports an unknown outcome when the connection drops', async () => {
    const state = defaultState();
    state.onDelete = () => ({ throws: 'socket hang up' });
    const { harness } = await harnessFor(state);
    expect(out(await confirmed(harness, CANCEL, { appointmentId: '7001' })).status).toBe('unknown');
    await harness.close();
  });

  it('reports a definite refusal from the portal as an error', async () => {
    const state = defaultState();
    state.onDelete = () => ({ status: 422, body: { errors: [{ title: 'Too late to cancel' }] } });
    const { harness } = await harnessFor(state);
    const res = await confirmed(harness, CANCEL, { appointmentId: '7001' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/Too late to cancel/);
    await harness.close();
  });

  it('treats a single-client appointment as not shared', async () => {
    const state = defaultState();
    state.scheduled = [appointment({ client: { id: '300', type: 'clients', firstName: 'Sam', lastName: 'Rivera' } })];
    const { harness } = await harnessFor(state);
    const res = await phase1(harness, CANCEL, { appointmentId: '7001' });
    expect(res.preview).toMatchObject({ clients: ['Sam Rivera'], shared: false });
    expect(res.preview).not.toHaveProperty('sharedWarning');
    await harness.close();
  });
});

describe('simplepractice_withdraw_request', () => {
  it('withdraws a pending request with the same DELETE the portal uses', async () => {
    const state = defaultState();
    state.requested.push(appointment({ id: '7005', confirmationStatus: 'Pending' }));
    const { harness, writes } = await harnessFor(state);
    const res = out(await confirmed(harness, WITHDRAW, { appointmentId: '7005' }));
    expect(res.status).toBe('withdrawn');
    expect(writes()).toEqual([expect.objectContaining({ method: 'DELETE', path: '/appointments/7005' })]);
    await harness.close();
  });

  it('points a scheduled appointment at cancel_appointment', async () => {
    const { harness, writes } = await harnessFor();
    const res = await harness.callTool(WITHDRAW, { appointmentId: '7001' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/simplepractice_cancel_appointment/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });
});

// ---------------------------------------------------------------- request --

describe('simplepractice_request_appointment', () => {
  it('previews the request and changes nothing', async () => {
    const { harness, writes } = await harnessFor();
    const res = await phase1(harness, REQUEST, { ...BOOKING, message: 'Hello' });
    expect(res.preview).toEqual({
      wouldDo: 'Request this appointment from the practice',
      practice: { name: 'Example Counseling', portal: 'examplecounseling.clientsecure.me', timeZone: 'America/New_York' },
      requested: {
        when: 'Thu, 12/10/2026, 1:00 PM – 1:55 PM EST',
        start: NEW_SLOT,
        end: '2026-12-10T13:55:00.000-05:00',
        service: 'TELEHEALTH CoParenting Session (55 min)',
        durationMinutes: 55,
        clinician: 'Dana Reyes',
        location: { id: '201', kind: 'telehealth', name: 'Video Office' },
        fee: 150,
      },
      clients: ['Sam Rivera'],
      shared: false,
      message: 'Hello',
      note: expect.stringMatching(/This is a REQUEST/),
    });
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('holds the slot, then submits the request as the portal does', async () => {
    const { harness, writes } = await harnessFor();
    const res = out(await confirmed(harness, REQUEST, { ...BOOKING, message: 'Hello' }));
    const [reservation, request] = writes();
    expect(reservation).toMatchObject({ method: 'POST', path: '/reservations' });
    expect(reservation.query.get('fields[reservations]')).toBe('id');
    expect(reservation.body).toEqual({
      data: {
        type: 'reservations',
        attributes: { startTime: NEW_SLOT },
        relationships: {
          practice: { data: { type: 'practices', id: '9' } },
          clinician: { data: { type: 'clinicians', id: '101' } },
          cptCode: { data: { type: 'cpt-codes', id: '401' } },
          office: { data: { type: 'offices', id: '201' } },
          channel: { data: null },
        },
      },
    });
    expect(request).toMatchObject({ method: 'POST', path: '/appointments' });
    expect(request.body).toEqual({
      'data[type]': 'appointments',
      'data[attributes][schedulingSource]': 'client_portal',
      'data[attributes][visitReason]': 'Hello',
      'data[relationships][client][data][type]': 'clients',
      'data[relationships][client][data][id]': '300',
    });
    expect(res).toMatchObject({ dispatched: true, appointment: { id: '7002', status: 'requested', for: 'Sam Rivera' } });
    await harness.close();
  });

  it('omits the message field when there is none, and reports an auto-accepted request as scheduled', async () => {
    const state = defaultState();
    state.practice.autoAcceptAppointmentRequests = true;
    state.onAppointment = () => ({ status: 201, body: { data: { id: '7002', type: 'appointments', attributes: { confirmationStatus: 'Show' } } } });
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, REQUEST, BOOKING);
    expect(preview.preview.note).toMatch(/auto-accepts/);
    const res = out(await harness.callTool(REQUEST, { ...BOOKING, confirmToken: preview.confirmToken }));
    expect(writes()[1].body).not.toHaveProperty('data[attributes][visitReason]');
    expect(res.appointment.status).toBe('scheduled');
    await harness.close();
  });

  it('copes with a created record the portal returns without data', async () => {
    const state = defaultState();
    state.onAppointment = () => ({ status: 201, raw: '' });
    const { harness } = await harnessFor(state);
    const res = out(await confirmed(harness, REQUEST, BOOKING));
    expect(res.appointment).toMatchObject({ id: null, status: 'requested' });
    await harness.close();
  });

  it('refuses a time the portal is not offering', async () => {
    const { harness, writes } = await harnessFor();
    const res = await harness.callTool(REQUEST, { ...BOOKING, startTime: '2026-12-10T09:00:00.000-05:00' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/not an open time/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses, before acting, when the slot is taken after approval', async () => {
    const state = defaultState();
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, REQUEST, BOOKING);
    state.spots = [];
    const res = await harness.callTool(REQUEST, { ...BOOKING, confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses a phone-only service', async () => {
    const { harness, writes } = await harnessFor();
    const res = await harness.callTool(REQUEST, { ...BOOKING, serviceId: '402' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/only be booked by phone/);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it.each([
    [{ clinicianId: '999' }, /Clinician 999 is not bookable/],
    [{ serviceId: '999' }, /Service 999 is not offered/],
    [{ locationId: '999' }, /Location 999 is not offered/],
    [{ startTime: 'next tuesday' }, /not an ISO date-time/],
  ])('refuses unknown choices: %o', async (change, message) => {
    const { harness, writes } = await harnessFor();
    const res = await harness.callTool(REQUEST, { ...BOOKING, ...change });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(message);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('refuses when the login has no self-scheduling permission', async () => {
    const state = defaultState();
    state.currentClient.permissions = '{"selfScheduling":false}';
    const { harness } = await harnessFor(state);
    const res = await harness.callTool(REQUEST, BOOKING);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/cannot request appointments/);
    await harness.close();
  });

  it('refuses a token reused with a changed message', async () => {
    const { harness, writes } = await harnessFor();
    const preview = await phase1(harness, REQUEST, { ...BOOKING, message: 'A' });
    const res = await harness.callTool(REQUEST, { ...BOOKING, message: 'B', confirmToken: preview.confirmToken });
    expect(res.isError).toBe(true);
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('stops at the hold when the portal refuses it, and never submits', async () => {
    const state = defaultState();
    state.onReservation = () => ({ status: 422, body: { errors: [{ title: 'Slot is no longer available' }] } });
    const { harness, writes } = await harnessFor(state);
    const res = await confirmed(harness, REQUEST, BOOKING);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/could not be held, so no request was made: Slot is no longer available/);
    expect(writes()).toHaveLength(1);
    await harness.close();
  });

  it('says so when the hold worked but the request was refused', async () => {
    const state = defaultState();
    state.onAppointment = () => ({ status: 422, body: { errors: [{ title: 'Nope' }] } });
    const { harness } = await harnessFor(state);
    const res = await confirmed(harness, REQUEST, BOOKING);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/time was held, but the request itself was refused/);
    await harness.close();
  });

  it('reports unknown when the hold times out, and does not go on to submit', async () => {
    const state = defaultState();
    state.onReservation = () => ({ status: 504, raw: 'gateway timeout' });
    const { harness, writes } = await harnessFor(state);
    const res = out(await confirmed(harness, REQUEST, BOOKING));
    expect(res.status).toBe('unknown');
    expect(writes()).toHaveLength(1);
    await harness.close();
  });

  it('reports unknown when the submit fails in transit', async () => {
    const state = defaultState();
    state.onAppointment = () => ({ throws: 'ECONNRESET' });
    const { harness, writes } = await harnessFor(state);
    const res = out(await confirmed(harness, REQUEST, BOOKING));
    expect(res.status).toBe('unknown');
    expect(writes()).toHaveLength(2);
    await harness.close();
  });
});

// ------------------------------------------------------------- reschedule --

describe('simplepractice_reschedule_appointment', () => {
  const ARGS = { appointmentId: '7001', newStartTime: NEW_SLOT };

  it('previews the current and the new time, the people on it and the policy, and changes nothing', async () => {
    const { harness, writes } = await harnessFor();
    const res = await phase1(harness, RESCHEDULE, ARGS);
    expect(res.preview).toMatchObject({
      wouldDo: expect.stringMatching(/Request the new time, then cancel the current appointment only once/),
      practice: { name: 'Example Counseling' },
      current: { id: '7001', when: 'Thu, 12/3/2026, 1:00 PM – 1:55 PM EST', clinician: 'Dana Reyes' },
      new: {
        when: 'Thu, 12/10/2026, 1:00 PM – 1:55 PM EST',
        service: 'TELEHEALTH CoParenting Session (55 min)',
        location: { kind: 'telehealth' },
        fee: 150,
      },
      clients: ['Sam & Alex'],
      shared: true,
      sharedWarning: expect.any(String),
      cancellationPolicy: { cancellationNoticeHours: 24, policyText: null },
      notes: [expect.stringMatching(/REQUEST/), expect.stringMatching(/no cancellation reason/)],
    });
    expect(writes()).toHaveLength(0);
    await harness.close();
  });

  it('requests first, then cancels — for the people on the appointment', async () => {
    const { harness, writes } = await harnessFor();
    const res = out(await confirmed(harness, RESCHEDULE, { ...ARGS, message: 'Moving a week' }));
    expect(writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      'POST /reservations',
      'POST /appointments',
      'DELETE /appointments/7001',
    ]);
    // The couple record, not the login's own client.
    expect(writes()[1].body).toMatchObject({
      'data[relationships][client][data][type]': 'client-couples',
      'data[relationships][client][data][id]': '301',
      'data[attributes][visitReason]': 'Moving a week',
    });
    expect(res).toMatchObject({
      status: 'rescheduled',
      newRequest: { id: '7002', status: 'requested', for: 'Sam & Alex' },
      cancelled: { id: '7001' },
      shared: true,
    });
    await harness.close();
  });

  it('never cancels when the new request is refused', async () => {
    const state = defaultState();
    state.onReservation = () => ({ status: 422, body: { errors: [{ title: 'Taken' }] } });
    const { harness, writes } = await harnessFor(state);
    const res = await confirmed(harness, RESCHEDULE, ARGS);
    expect(res.isError).toBe(true);
    expect(out(res)).toMatchObject({
      status: 'not-rescheduled',
      newRequest: 'not created',
      currentAppointment: { id: '7001', state: expect.stringMatching(/NOT cancelled/) },
    });
    expect(writes().some((w) => w.method === 'DELETE')).toBe(false);
    await harness.close();
  });

  it('never cancels when the new request has an unknown outcome', async () => {
    const state = defaultState();
    state.onAppointment = () => ({ status: 500, raw: 'oops' });
    const { harness, writes } = await harnessFor(state);
    const res = out(await confirmed(harness, RESCHEDULE, ARGS));
    expect(res).toMatchObject({ status: 'unknown', newRequest: expect.stringMatching(/unknown/) });
    expect(res.currentAppointment.state).toMatch(/NOT cancelled/);
    expect(writes().some((w) => w.method === 'DELETE')).toBe(false);
    await harness.close();
  });

  it('reports both states when the cancel is refused after the request succeeded', async () => {
    const state = defaultState();
    state.onDelete = () => ({ status: 422, body: { errors: [{ title: 'Cancellation window passed' }] } });
    const { harness } = await harnessFor(state);
    const res = await confirmed(harness, RESCHEDULE, ARGS);
    expect(res.isError).toBe(true);
    expect(out(res)).toMatchObject({
      status: 'partial',
      newRequest: { id: '7002' },
      currentAppointment: { id: '7001', state: 'still scheduled: the cancel was refused' },
      error: 'Cancellation window passed',
      note: expect.stringMatching(/now has both/),
    });
    await harness.close();
  });

  it('reports both states when the cancel outcome is unknown', async () => {
    const state = defaultState();
    state.onDelete = () => ({ status: 502, raw: 'bad gateway' });
    const { harness, writes } = await harnessFor(state);
    const res = out(await confirmed(harness, RESCHEDULE, ARGS));
    expect(res).toMatchObject({ status: 'partial', currentAppointment: { state: expect.stringMatching(/^unknown/) } });
    expect(res.note).toMatch(/Do NOT retry/);
    expect(writes().filter((w) => w.method === 'DELETE')).toHaveLength(1);
    await harness.close();
  });

  it('takes an explicit service, clinician and location', async () => {
    const { harness } = await harnessFor();
    const res = await phase1(harness, RESCHEDULE, { ...ARGS, serviceId: '401', clinicianId: '101', locationId: '202' });
    expect(res.preview.new.location).toMatchObject({ kind: 'in-person', name: 'Main Office' });
    await harness.close();
  });

  it('asks for serviceId when the current service cannot be matched', async () => {
    const state = defaultState();
    state.scheduled = [appointment({ serviceDescription: 'Something retired' })];
    const { harness } = await harnessFor(state);
    const res = await harness.callTool(RESCHEDULE, ARGS);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/Pass serviceId/);
    await harness.close();
  });

  it('asks for clinician and location when the appointment does not name them', async () => {
    const state = defaultState();
    state.scheduled = [appointment({ clinicianId: undefined, officeId: undefined })];
    const { harness } = await harnessFor(state);
    const res = await harness.callTool(RESCHEDULE, ARGS);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/Pass clinicianId and locationId/);
    await harness.close();
  });

  it('refuses a move to the time it is already at', async () => {
    const state = defaultState();
    state.spots = [{ start: '2026-12-03T13:00:00.000-05:00', end: '2026-12-03T13:55:00.000-05:00' }];
    const { harness } = await harnessFor(state);
    const res = await harness.callTool(RESCHEDULE, { appointmentId: '7001', newStartTime: '2026-12-03T13:00:00.000-05:00' });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/already at/);
    await harness.close();
  });

  it('refuses a pending request, an uncancellable appointment and a time not offered', async () => {
    const pending = defaultState();
    pending.requested = [appointment()];
    pending.scheduled = [];
    let h = await harnessFor(pending);
    expect(JSON.stringify(await h.harness.callTool(RESCHEDULE, ARGS))).toMatch(/pending request/);
    await h.harness.close();

    const locked = defaultState();
    locked.scheduled = [appointment({ isCancellable: false })];
    h = await harnessFor(locked);
    expect(JSON.stringify(await h.harness.callTool(RESCHEDULE, ARGS))).toMatch(/will not cancel/);
    await h.harness.close();

    h = await harnessFor();
    const res = await h.harness.callTool(RESCHEDULE, { ...ARGS, newStartTime: '2026-12-11T09:00:00.000-05:00' });
    expect(JSON.stringify(res)).toMatch(/not an open time/);
    expect(h.writes()).toHaveLength(0);
    await h.harness.close();
  });

  it('requests for the login\'s own client when the appointment names nobody', async () => {
    const state = defaultState();
    state.scheduled = [appointment({ client: undefined })];
    const { harness, writes } = await harnessFor(state);
    await confirmed(harness, RESCHEDULE, ARGS);
    expect(writes()[1].body).toMatchObject({ 'data[relationships][client][data][id]': '300' });
    await harness.close();
  });

  it('refuses, with a fresh preview, when the appointment changes after approval', async () => {
    const state = defaultState();
    const { harness, writes } = await harnessFor(state);
    const preview = await phase1(harness, RESCHEDULE, ARGS);
    let reads = 0;
    state.afterAppointmentsRead = () => {
      if (++reads === 1) state.scheduled = [appointment({ fee: '175.0' })];
    };
    const res = out(await harness.callTool(RESCHEDULE, { ...ARGS, confirmToken: preview.confirmToken }));
    expect(res).toMatchObject({ status: 'changed', changed: ['current'] });
    expect(res.preview.current.fee).toBe('175.0');
    expect(writes()).toHaveLength(0);
    await harness.close();
  });
});

describe('a portal that leaves fields out', () => {
  function sparse(): PortalState {
    const state = defaultState();
    state.practice = { id: '9', timeZone: 'America/New_York' };
    state.clinicians = [{ id: '101' }];
    state.spots = [{ start: NEW_SLOT }];
    state.scheduled = [
      { id: '7001', isCancellable: true, clinicianId: '101', officeId: '201', client: { id: '301', type: 'clients' } },
    ];
    return state;
  }

  it('lists a nameless clinician as nulls', async () => {
    const { harness } = await harnessFor(sparse());
    const res = out(await harness.callTool('simplepractice_list_services', {}));
    expect(res.practice.name).toBeNull();
    expect(res.clinicians[0]).toMatchObject({ name: null, title: null });
    await harness.close();
  });

  it('previews a cancel with nulls where the portal sent nothing, and names a nameless client by id', async () => {
    const { harness } = await harnessFor(sparse());
    const res = await phase1(harness, CANCEL, { appointmentId: '7001' });
    expect(res.preview.appointment).toMatchObject({ when: null, start: null, end: null, clinician: null, fee: null });
    expect(res.preview.clients).toEqual(['clients 301']);
    expect(res.preview.cancellationPolicy).toMatchObject({ clientMayCancelInPortal: null, cancellationNoticeHours: null });
    await harness.close();
  });

  it('previews a request for a slot with no end and a nameless clinician', async () => {
    const { harness } = await harnessFor(sparse());
    const res = await phase1(harness, REQUEST, BOOKING);
    expect(res.preview.requested).toMatchObject({ end: null, clinician: null, when: 'Thu, 12/10/2026, 1:00 PM EST' });
    await harness.close();
  });
});

