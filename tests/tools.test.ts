import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { createTestHarness, parseToolResult, textOf } from '@chrischall/mcp-utils/test';
import { registerAuthTools } from '../src/tools/auth.js';
import { registerAccountTools } from '../src/tools/account.js';
import { registerAppointmentTools } from '../src/tools/appointments.js';
import { registerBillingTools } from '../src/tools/billing.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { makeClient, makeSignedInClient, type StubResponse } from './helpers.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.SIMPLEPRACTICE_PRACTICE = 'achievebalancetherapy';
});
afterEach(() => {
  process.env = { ...saved };
});

async function harnessFor(
  register: Parameters<typeof registerAuthTools>[0] extends never ? never : any,
  responses: StubResponse[],
  signedIn = true
) {
  const made = signedIn ? makeSignedInClient(responses) : makeClient(responses);
  const harness = await createTestHarness((server) => register(server, made.client));
  return { ...made, harness };
}

describe('simplepractice_get_account', () => {
  const environmentDoc: StubResponse = {
    body: {
      data: {
        id: 'production',
        type: 'environments',
        relationships: {
          currentPractice: { data: { id: '1', type: 'practices' } },
          currentClient: { data: { id: '9', type: 'clients' } },
          currentClientOptions: { data: [{ id: '9', type: 'clients' }] },
        },
      },
      included: [
        {
          id: '1',
          type: 'practices',
          attributes: {
            fullName: 'Achieve Balance, PLLC',
            timeZone: 'America/New_York',
            isClientAllowedToCancelAppt: false,
            clientCancellableHrs: 24,
          },
        },
        {
          id: '9',
          type: 'clients',
          attributes: { firstName: 'Sam', lastName: 'Hall', preferredName: null },
        },
      ],
    },
  };

  it('reports the practice, the current client, and the cancellation policy', async () => {
    const { harness } = await harnessFor(registerAccountTools, [environmentDoc]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_get_account'));
    expect(out.practice.name).toBe('Achieve Balance, PLLC');
    expect(out.practice.timeZone).toBe('America/New_York');
    // Worth surfacing: telling someone they can cancel when the practice says
    // otherwise is the kind of wrong answer that costs a late-cancel fee.
    expect(out.practice.clientMayCancelAppointments).toBe(false);
    expect(out.practice.cancellationNoticeHours).toBe(24);
    expect(out.currentClient.name).toBe('Sam Hall');
    await harness.close();
  });

  it('always returns clients as a list, since one login can cover several', async () => {
    const { harness } = await harnessFor(registerAccountTools, [environmentDoc]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_get_account'));
    expect(Array.isArray(out.clients)).toBe(true);
    expect(out.clients).toEqual([{ id: '9', name: 'Sam Hall' }]);
    await harness.close();
  });

  it('prefers a preferred name over the given name', async () => {
    const doc = structuredClone(environmentDoc) as any;
    doc.body.included[1].attributes.preferredName = 'Sammy';
    const { harness } = await harnessFor(registerAccountTools, [doc]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_get_account'));
    expect(out.currentClient.name).toBe('Sammy Hall');
    await harness.close();
  });

  it('degrades to undefined fields rather than throwing on a bare environment', async () => {
    const { harness } = await harnessFor(registerAccountTools, [{ body: { data: null } }]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_get_account'));
    expect(out.clients).toEqual([]);
    await harness.close();
  });
});

describe('simplepractice_list_appointments', () => {
  const appointmentsDoc: StubResponse = {
    body: {
      data: [
        {
          id: '55',
          type: 'appointments',
          attributes: {
            startTime: '2026-09-02T10:00:00-04:00',
            serviceDescription: 'Psychotherapy, 45 min',
            isCancellable: true,
          },
          relationships: {
            clinician: { data: { id: '3', type: 'clinicians' } },
            office: { data: { id: '7', type: 'offices' } },
          },
        },
      ],
      included: [
        { id: '3', type: 'clinicians', attributes: { firstName: 'Dana', lastName: 'Reyes' } },
        { id: '7', type: 'offices', attributes: { name: 'Main Office', isVideo: false } },
      ],
    },
  };

  it('asks for the scheduled side of the pending-confirmation filter by default', async () => {
    const { harness, calls } = await harnessFor(registerAppointmentTools, [appointmentsDoc]);
    await harness.callTool('simplepractice_list_appointments');
    expect(calls[0].url).toContain('filter%5BhasPendingConfirmation%5D=false');
    expect(calls[0].url).toContain('include=clinician%2Coffice%2Cclient');
    await harness.close();
  });

  it('flips the filter for requested appointments', async () => {
    const { harness, calls } = await harnessFor(registerAppointmentTools, [appointmentsDoc]);
    await harness.callTool('simplepractice_list_appointments', { status: 'requested' });
    expect(calls[0].url).toContain('filter%5BhasPendingConfirmation%5D=true');
    await harness.close();
  });

  it('joins the clinician and office into a readable projection', async () => {
    const { harness } = await harnessFor(registerAppointmentTools, [appointmentsDoc]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_list_appointments'));
    expect(out.appointments[0]).toMatchObject({
      clinician: 'Dana Reyes',
      location: 'Main Office',
      service: 'Psychotherapy, 45 min',
    });
    await harness.close();
  });

  it('labels a video office as telehealth rather than as an address', async () => {
    const doc = structuredClone(appointmentsDoc) as any;
    doc.body.included[1].attributes = { name: 'Telehealth', isVideo: true };
    const { harness } = await harnessFor(registerAppointmentTools, [doc]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_list_appointments'));
    expect(out.appointments[0].location).toBe('telehealth');
    await harness.close();
  });

  it('returns full records on view:"full"', async () => {
    const { harness } = await harnessFor(registerAppointmentTools, [appointmentsDoc]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_appointments', { view: 'full' })
    );
    expect(out.appointments[0]).toHaveProperty('type', 'appointments');
    await harness.close();
  });

  it('reports hasMore only when the page came back full', async () => {
    const { harness } = await harnessFor(registerAppointmentTools, [appointmentsDoc]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_appointments', { pageSize: 1 })
    );
    // The API sends no total, so a full page is the only "there may be more".
    expect(out.hasMore).toBe(true);
    await harness.close();
  });

  it('tolerates an appointment whose relationships were not included', async () => {
    const { harness } = await harnessFor(registerAppointmentTools, [
      { body: { data: [{ id: '1', type: 'appointments', attributes: {} }] } },
    ]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_list_appointments'));
    expect(out.appointments[0].clinician).toBeUndefined();
    expect(out.appointments[0].location).toBeUndefined();
    await harness.close();
  });
});

describe('simplepractice_list_appointments over a date range', () => {
  const LIST = 'simplepractice_list_appointments';
  beforeEach(() => {
    process.env.MCP_USER_TZ = 'America/New_York';
  });

  const row = (id: string, startTime?: string) => ({
    id,
    type: 'appointments',
    attributes: { serviceDescription: `Visit ${id}`, ...(startTime ? { startTime } : {}) },
  });
  const pageOf = (...data: unknown[]): StubResponse => ({ body: { data } });
  const lines = async (responses: StubResponse[], args: Record<string, unknown>) => {
    const { harness, calls } = await harnessFor(registerAppointmentTools, responses);
    const { data } = parseToolResult<{ data: string[] }>(await harness.callTool(LIST, { view: 'brief', ...args }));
    await harness.close();
    return { data, calls };
  };
  const ids = (out: any) => out.appointments.map((a: any) => a.id);

  // Deliberately out of order: the API documents no sort.
  const week = pageOf(
    row('after', '2026-11-15T09:00:00-05:00'),
    row('last', '2026-11-14T23:30:00-05:00'),
    row('before', '2026-11-08T09:00:00-05:00'),
    row('first', '2026-11-09T00:00:00-05:00')
  );

  it('keeps the first and last day and drops what is outside, in brief and in compact', async () => {
    const range = { start: '2026-11-09', end: '2026-11-14' };
    expect((await lines([week], range)).data).toEqual([
      'Visit last — 2026-11-14 — scheduled',
      'Visit first — 2026-11-09 — scheduled',
    ]);
    const { harness } = await harnessFor(registerAppointmentTools, [week]);
    const out = parseToolResult<any>(await harness.callTool(LIST, range));
    expect(ids(out)).toEqual(['last', 'first']);
    expect(out).toMatchObject({ count: 2, hasMore: false, undatedNotShown: 0 });
    expect(out).not.toHaveProperty('nextPage');
    await harness.close();
  });

  it("judges the day in the user's zone, the same day the line prints", async () => {
    // 02:00Z on the 11th is the evening of the 10th in New York.
    const evening = pageOf(row('1', '2026-11-11T02:00:00Z'));
    expect((await lines([evening], { start: '2026-11-10', end: '2026-11-10' })).data).toEqual([
      'Visit 1 — 2026-11-10 — scheduled',
    ]);
    expect((await lines([evening], { start: '2026-11-11', end: '2026-11-11' })).data).toEqual(['-- none']);
  });

  it('leaves an omitted end open', async () => {
    expect((await lines([week], { start: '2026-11-14' })).data).toEqual([
      'Visit after — 2026-11-15 — scheduled',
      'Visit last — 2026-11-14 — scheduled',
    ]);
    expect((await lines([week], { end: '2026-11-08' })).data).toEqual(['Visit before — 2026-11-08 — scheduled']);
  });

  it('counts undated appointments in one note instead of dropping them', async () => {
    const range = { start: '2026-11-10', end: '2026-11-10' };
    const one = await lines([pageOf(row('1', '2026-11-10T09:00:00-05:00'), row('2'))], range);
    expect(one.data).toEqual(['-- 1 appointment with no date not shown', 'Visit 1 — 2026-11-10 — scheduled']);
    const two = await lines([pageOf(row('2'), row('3'))], range);
    expect(two.data).toEqual(['-- 2 appointments with no date not shown', '-- none']);
  });

  it('reads every page, since an in-range appointment may be on any of them', async () => {
    const { data, calls } = await lines(
      [
        pageOf(row('1', '2026-12-01T09:00:00-05:00'), row('2', '2026-11-10T09:00:00-05:00')),
        pageOf(row('3', '2026-11-10T15:00:00-05:00')),
      ],
      { start: '2026-11-10', end: '2026-11-10', pageSize: 2 }
    );
    expect(data).toEqual(['Visit 2 — 2026-11-10 — scheduled', 'Visit 3 — 2026-11-10 — scheduled']);
    expect(calls.map((c) => new URL(c.url).searchParams.get('page[number]'))).toEqual(['1', '2']);
    // No date filter is documented on this endpoint, so none is sent.
    for (const c of calls) expect(decodeURIComponent(c.url)).not.toMatch(/2026-11-10|start|end\b/);
  });

  it('stops after 10 pages and says so, never "-- none"', async () => {
    const far = Array.from({ length: 12 }, (_, i) => pageOf(row(String(i), '2026-12-01T09:00:00-05:00')));
    const range = { start: '2026-11-10', end: '2026-11-10', pageSize: 1 };
    const { data, calls } = await lines(far, range);
    expect(calls).toHaveLength(10);
    expect(data).toEqual(['-- more']);

    const undated = Array.from({ length: 10 }, (_, i) => pageOf(row(String(i))));
    expect((await lines(undated, range)).data).toEqual(['-- 10 appointments with no date not shown', '-- more']);

    const { harness } = await harnessFor(registerAppointmentTools, far);
    const out = parseToolResult<any>(await harness.callTool(LIST, { ...range, page: 3 }));
    expect(out).toMatchObject({ page: 3, count: 0, hasMore: true, nextPage: 13 });
    await harness.close();
  });

  it('refuses a range that ends before it starts, and a date that is not YYYY-MM-DD, without reading', async () => {
    const { harness, calls } = await harnessFor(registerAppointmentTools, [week]);
    const backwards = await harness.callTool(LIST, { start: '2026-11-14', end: '2026-11-09' });
    expect(backwards.isError).toBe(true);
    expect(textOf(backwards)).toMatch(/end must not be before start/);
    const bad = await harness.callTool(LIST, { start: 'tomorrow' });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await harness.close();
  });

  it('with no dates reads one page and answers exactly as before', async () => {
    const full = pageOf(row('1', '2026-12-01T09:00:00-05:00'), row('2'));
    const { data, calls } = await lines([full, week], { pageSize: 2 });
    expect(calls).toHaveLength(1);
    expect(data).toEqual(['Visit 1 — 2026-12-01 — scheduled', 'Visit 2 — no date — scheduled', '-- more']);
    const { harness } = await harnessFor(registerAppointmentTools, [full]);
    const out = parseToolResult<any>(await harness.callTool(LIST, { pageSize: 2 }));
    expect(Object.keys(out)).toEqual(['status', 'page', 'count', 'hasMore', 'appointments']);
    expect(ids(out)).toEqual(['1', '2']);
    await harness.close();
  });
});

describe('simplepractice_list_billing_items', () => {
  it('maps each kind onto the filter the portal actually sends', async () => {
    const cases: Array<[string, string]> = [
      ['invoice', 'filter%5BthisType%5D=invoice'],
      ['statement', 'filter%5BthisType%5D=statement'],
      ['superbill', 'filter%5BthisType%5D=superbill'],
      ['receipt', 'filter%5BthisType%5D=receipt'],
    ];
    for (const [kind, expected] of cases) {
      const { harness, calls } = await harnessFor(registerBillingTools, [{ body: { data: [] } }]);
      await harness.callTool('simplepractice_list_billing_items', { kind });
      expect(calls[0].url).toContain(expected);
      await harness.close();
    }
  });

  it('sends both the paired filters for account history', async () => {
    const { harness, calls } = await harnessFor(registerBillingTools, [{ body: { data: [] } }]);
    await harness.callTool('simplepractice_list_billing_items', { kind: 'account-history' });
    expect(calls[0].url).toContain('filter%5BthisType%5D=billable-item%2Cpayment');
    expect(calls[0].url).toContain('filter%5BthisTypeCondition%5D=unallocated');
    await harness.close();
  });

  it('treats an empty result as a real answer, with the balance from meta', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      { body: { data: [], meta: { endBalance: '0.0' } } },
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_billing_items')
    );
    expect(out.count).toBe(0);
    expect(out.endBalance).toBe('0.0');
    expect(out.nextCursor).toBeNull();
    await harness.close();
  });

  it('pages by cursorId, not by id', async () => {
    const { harness, calls } = await harnessFor(registerBillingTools, [
      {
        body: {
          data: [{ id: '12', type: 'invoices', attributes: { cursorId: 'c-12' } }],
          meta: { endBalance: '1' },
        },
      },
      { body: { data: [] } },
    ]);
    const first = parseToolResult<any>(
      await harness.callTool('simplepractice_list_billing_items', { pageSize: 1 })
    );
    // Using .id here would silently page from the wrong place.
    expect(first.nextCursor).toBe('c-12');
    await harness.callTool('simplepractice_list_billing_items', {
      pageSize: 1,
      before: first.nextCursor,
    });
    expect(calls[1].url).toContain('page%5Bbefore%5D=c-12');
    await harness.close();
  });

  // `billing-items` is the one read here with no projection — five polymorphic
  // `thisType` shapes under one endpoint — so the blind rung is all it has.
  // These two assert both halves of the same call: the decoration goes and the
  // money does not. A `view` that dropped `amount` or kept `practiceLogoUrl`
  // would pass one of them and fail the other.
  it('strips media off billing items by default and keeps the amounts', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      {
        body: {
          data: [
            {
              id: '12',
              type: 'invoices',
              attributes: {
                cursorId: 'c-12',
                amount: '150.00',
                logoUrl: 'https://cdn.simplepractice.com/practice-logo.png',
                documentUrl: 'https://cdn.simplepractice.com/invoice-12.pdf',
              },
            },
          ],
        },
      },
    ]);
    const out = parseToolResult<any>(await harness.callTool('simplepractice_list_billing_items'));
    expect(out.items[0].logoUrl).toBeUndefined();
    expect(out.items[0].amount).toBe('150.00');
    // A .pdf is not an image extension and `documentUrl` is not a media key:
    // the link to the invoice itself has to survive the rung that shrinks it.
    expect(out.items[0].documentUrl).toBe('https://cdn.simplepractice.com/invoice-12.pdf');
    await harness.close();
  });

  it('returns the untouched billing item on view:"full"', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      {
        body: {
          data: [
            {
              id: '12',
              type: 'invoices',
              attributes: { logoUrl: 'https://cdn.simplepractice.com/practice-logo.png' },
            },
          ],
        },
      },
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_billing_items', { view: 'full' })
    );
    expect(out.items[0].logoUrl).toBe('https://cdn.simplepractice.com/practice-logo.png');
    await harness.close();
  });

  // `view` is ours, not SimplePractice's. `client.list` serialises whatever it
  // is handed into the query string, so a handler that forwarded its whole
  // input would send `view=compact` to an API that never defined it — a bug two
  // sibling repos shipped. Asserting on the URL is the only way to catch it:
  // the response looks identical either way.
  it('never forwards view to the API', async () => {
    const { harness, calls } = await harnessFor(registerBillingTools, [{ body: { data: [] } }]);
    await harness.callTool('simplepractice_list_billing_items', { view: 'full' });
    expect(calls[0].url).not.toContain('view');
    await harness.close();
  });

  it('offers no cursor when the page was short', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      { body: { data: [{ id: '1', type: 'invoices', attributes: { cursorId: 'c-1' } }] } },
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_billing_items', { pageSize: 50 })
    );
    expect(out.nextCursor).toBeNull();
    await harness.close();
  });

  // Billing overview and cards are relationships on /clients/<id>, NOT
  // collections. `/client-billing-overviews` and `/cards` are not API paths at
  // all — the portal answers them with HTTP 200 and its app shell, which is
  // exactly why the first cut of these tools looked fine and returned nothing.
  const environmentResponse: StubResponse = {
    body: {
      data: {
        id: 'production',
        type: 'environments',
        relationships: { currentClient: { data: { id: '90000001', type: 'clients' } } },
      },
      included: [{ id: '90000001', type: 'clients', attributes: {} }],
    },
  };

  const clientWith = (included: unknown[], relationship: string, ref: unknown): StubResponse => ({
    body: {
      data: {
        id: '90000001',
        type: 'clients',
        attributes: {},
        relationships: { [relationship]: { data: ref } },
      },
      included,
    },
  });

  it('reads the billing overview off the client record, not a collection', async () => {
    const { harness, calls } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith(
        [
          {
            id: '1',
            type: 'clientBillingOverviews',
            attributes: { balanceDue: 0, invoicesCount: 0, insuranceInfoCount: 1 },
          },
        ],
        'clientBillingOverview',
        { id: '1', type: 'clientBillingOverviews' }
      ),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_get_billing_overview')
    );
    expect(calls[1].url).toContain('/clients/90000001');
    expect(calls[1].url).toContain('include=clientBillingOverview');
    expect(out.balanceDue).toBe(0);
    expect(out.insuranceInfoCount).toBe(1);
    await harness.close();
  });

  // The overview goes out un-projected too, so it gets the same rung. The
  // balance is the whole point of the tool: this is the assertion that fails if
  // the strip is ever pointed at something it should not touch.
  it('strips media off the billing overview but never the balance', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith(
        [
          {
            id: '1',
            type: 'clientBillingOverviews',
            attributes: {
              balanceDue: 42.5,
              avatar: 'https://cdn.simplepractice.com/clinician.jpg',
            },
          },
        ],
        'clientBillingOverview',
        { id: '1', type: 'clientBillingOverviews' }
      ),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_get_billing_overview')
    );
    expect(out.avatar).toBeUndefined();
    expect(out.balanceDue).toBe(42.5);
    await harness.close();
  });

  it('explains an absent billing overview instead of returning nothing', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith([], 'clientBillingOverview', null),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_get_billing_overview')
    );
    expect(out.note).toMatch(/No billing overview/);
    await harness.close();
  });

  it('says so rather than guessing when no current client can be resolved', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      { body: { data: { id: 'production', type: 'environments' } } },
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_get_billing_overview')
    );
    expect(out.note).toMatch(/No billing overview/);
    await harness.close();
  });

  it('lists saved cards with brand and last four, and no full number', async () => {
    const { harness, calls } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith(
        [
          {
            id: '1',
            type: 'cards',
            attributes: {
              brand: 'Visa',
              last4: '4242',
              expMonth: 4,
              expYear: 2029,
              isDefault: 'true',
              customStripeCardId: 'card_x',
            },
          },
        ],
        'cards',
        [{ id: '1', type: 'cards' }]
      ),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_payment_methods')
    );
    expect(calls[1].url).toContain('include=cards');
    expect(out.count).toBe(1);
    expect(out.paymentMethods[0]).toEqual({
      id: '1',
      brand: 'Visa',
      last4: '4242',
      expiry: '4/2029',
      isDefault: true,
    });
    // Stripe's own identifiers are not projected out.
    expect(JSON.stringify(out)).not.toContain('card_x');
    await harness.close();
  });

  it('prefers the API-supplied expiry string when it sends one', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith(
        [{ id: '1', type: 'cards', attributes: { brand: 'Visa', last4: '1', expiry: '04/2029' } }],
        'cards',
        [{ id: '1', type: 'cards' }]
      ),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_payment_methods')
    );
    expect(out.paymentMethods[0].expiry).toBe('04/2029');
    await harness.close();
  });

  it('coerces the stringly-typed isDefault on cards', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith(
        [
          { id: '1', type: 'cards', attributes: { last4: '1', isDefault: 'false' } },
          { id: '2', type: 'cards', attributes: { last4: '2', isDefault: 'true' } },
        ],
        'cards',
        [{ id: '1', type: 'cards' }, { id: '2', type: 'cards' }]
      ),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_payment_methods')
    );
    // "false" is a truthy string; passing it through would mark every card
    // as the default one.
    expect(out.paymentMethods.map((c: any) => c.isDefault)).toEqual([false, true]);
    await harness.close();
  });

  it('treats a missing cards relationship as an empty list, not a crash', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      { body: { data: { id: '90000001', type: 'clients', attributes: {} } } },
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_payment_methods')
    );
    expect(out).toEqual({ count: 0, paymentMethods: [] });
    await harness.close();
  });

  it('reports no cards when the client has none', async () => {
    const { harness } = await harnessFor(registerBillingTools, [
      environmentResponse,
      clientWith([], 'cards', []),
    ]);
    const out = parseToolResult<any>(
      await harness.callTool('simplepractice_list_payment_methods')
    );
    expect(out).toEqual({ count: 0, paymentMethods: [] });
    await harness.close();
  });
});
