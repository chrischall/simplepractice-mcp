import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  createTestHarness,
  expectCanonicalReadContract,
  expectMintHintContract,
  listRegisteredTools,
  mintHintReport,
  textOf,
} from '@chrischall/mcp-utils/test';
import type { McpServer } from '@modelcontextprotocol/server';
import type { MintHint } from '@chrischall/mcp-utils/mint';
import { registerAuthTools } from '../src/tools/auth.js';
import { registerAccountTools } from '../src/tools/account.js';
import { registerAppointmentTools } from '../src/tools/appointments.js';
import { registerScheduleTools } from '../src/tools/schedule.js';
import { registerBillingTools } from '../src/tools/billing.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerHealthcheckTools } from '../src/tools/health.js';
import { makeSignedInClient, type StubResponse } from './helpers.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * asserted against the SERVED tool list — what a host actually sees.
 */
const REGISTRARS = [
  registerAuthTools,
  registerAccountTools,
  registerAppointmentTools,
  registerScheduleTools,
  registerBillingTools,
  registerDocumentTools,
  registerHealthcheckTools,
];

type Listed = Awaited<ReturnType<typeof listRegisteredTools>>[number];

/** A served tool's hint, typed for the per-repo assertions below. */
const mintOf = (t: Listed) => t._meta?.mint as MintHint | undefined;

const saved = { ...process.env };
beforeEach(() => {
  process.env.SIMPLEPRACTICE_PRACTICE = 'example-practice';
  // A brief line's date slot is the calendar date in the USER's zone
  // (mcp-utils `briefDate`), so pin one rather than inherit the host's.
  process.env.MCP_USER_TZ = 'America/New_York';
});
afterEach(() => {
  process.env = { ...saved };
});

async function harness(responses: StubResponse[] = []) {
  const { client } = makeSignedInClient(responses);
  return createTestHarness((server) => {
    for (const register of REGISTRARS) register(server, client);
  });
}

/** The full served tool list — annotations, inputSchema and `_meta` included. */
async function served(): Promise<Listed[]> {
  const { client } = makeSignedInClient();
  return listRegisteredTools(REGISTRARS.map((register) => (server: McpServer) => register(server, client)));
}

/**
 * The intent every tool declares — this table is the decision; the mcp-utils
 * kit only checks the contract's rules. Only the healthcheck is unhinted.
 */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'simplepractice_find_slots',
    'simplepractice_get_account',
    'simplepractice_get_billing_overview',
    'simplepractice_get_document_request',
    'simplepractice_list_billing_items',
    'simplepractice_list_documents',
    'simplepractice_list_payment_methods',
    'simplepractice_list_services',
    'simplepractice_session_status',
  ],
  other: [
    'simplepractice_request_sign_in_link',
    'simplepractice_sign_out',
    'simplepractice_verify_sign_in_pin',
    'simplepractice_verify_sign_in_token',
  ],
  change: [
    'simplepractice_cancel_appointment',
    'simplepractice_request_appointment',
    'simplepractice_reschedule_appointment',
    'simplepractice_withdraw_request',
  ],
  'whats-on': ['simplepractice_list_appointments'],
  'whats-due': ['simplepractice_list_document_requests'],
  'whats-new': ['simplepractice_list_announcements'],
};

/**
 * Whether each canonical read answers for a date range, and why:
 * - appointments have a start time, so they are ranged;
 * - a document request has no due date in the portal, so "what's due" is
 *   everything outstanding, whatever the dates asked about;
 * - announcements answer "unread", which is not a question about a day.
 */
const CANONICAL_DECISIONS = {
  simplepractice_list_announcements: 'standing',
  simplepractice_list_appointments: 'ranged',
  simplepractice_list_document_requests: 'standing',
} as const;
const CANONICAL = Object.keys(CANONICAL_DECISIONS);

/** `title — <ISO date | no date> — <status>`, at most 120 characters. */
const BRIEF_SHAPE = /^.+ — (\d{4}-\d{2}-\d{2}|no date) — \S.*$/;

describe('_meta.mint on the served tool list', () => {
  it('meets the host contract: every tool but the healthcheck hinted, health domain, one canonical per read intent', async () => {
    expectMintHintContract(await served(), { prefix: 'simplepractice', domain: 'health' });
  });

  it('declares the intended intent on every tool, and marks the three canonical reads', async () => {
    const report = mintHintReport(await served(), { prefix: 'simplepractice', domain: 'health' });
    const sorted = Object.fromEntries(Object.entries(report.byIntent).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual(EXPECTED_BY_INTENT);
    expect([...report.canonical].sort()).toEqual(CANONICAL);
    expect(report.missing).toEqual([]);
  });

  it('declares no subject: one portal login answers for the signed-in client only', async () => {
    for (const t of await served()) {
      expect(mintOf(t) ?? {}, t.name).not.toHaveProperty('subject');
    }
  });

  it('records each canonical read as ranged or standing, and only appointments name a range', async () => {
    const tools = await served();
    expectCanonicalReadContract(tools, CANONICAL_DECISIONS);
    const ranged = tools.filter((t) => mintOf(t)?.when !== undefined);
    expect(ranged.map((t) => [t.name, mintOf(t)?.when])).toEqual([
      ['simplepractice_list_appointments', { start: 'start', end: 'end' }],
    ]);
  });

  it('aliases are words a person says, never tool names', async () => {
    for (const t of await served()) {
      for (const a of mintOf(t)?.aliases ?? []) expect(a, t.name).not.toMatch(/simplepractice|_/);
    }
  });
});

/**
 * A brief answer is the fleet's untrusted-data envelope, minified, the marker
 * and the note FIRST, with the lines as `data: string[]` — every line here
 * carries practice-written text (service and clinician names, document
 * titles, announcement titles). Returns the lines.
 */
function briefOf(result: Parameters<typeof textOf>[0]): string[] {
  const text = textOf(result);
  expect(text).not.toMatch(/\n/);
  const env = JSON.parse(text);
  expect(Object.keys(env)).toEqual(['untrusted_content', 'note', 'data']);
  expect(env.untrusted_content).toBe(true);
  expect(env.note).toMatch(/written by the practice/);
  expect(Array.isArray(env.data)).toBe(true);
  for (const line of env.data) {
    expect(typeof line).toBe('string');
    expect(line.length).toBeLessThanOrEqual(120);
  }
  return env.data;
}

const appt = (id: string, attributes: Record<string, unknown>) => ({ id, type: 'appointments', attributes });

describe('view "brief" on the canonical reads', () => {
  const longTitle = 'A'.repeat(200);

  it('appointments: one line per appointment, service — start — status, inside the envelope', async () => {
    const h = await harness([
      {
        body: {
          data: [
            {
              id: '1',
              type: 'appointments',
              attributes: {
                startTime: '2026-11-10T10:00:00-05:00',
                serviceDescription: 'Psychotherapy, 45 min',
                confirmationStatus: 'confirmed',
              },
              relationships: { clinician: { data: { id: '3', type: 'clinicians' } } },
            },
            appt('2', { serviceDescription: longTitle }),
            appt('3', {}),
          ],
          included: [{ id: '3', type: 'clinicians', attributes: { firstName: 'Test', lastName: 'Clinician' } }],
        },
      },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_appointments', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual([
      'Psychotherapy, 45 min with Test Clinician — 2026-11-10 — confirmed',
      expect.stringMatching(/^A+… — no date — scheduled$/),
      'Appointment — no date — scheduled',
    ]);
    for (const line of lines) expect(line).toMatch(BRIEF_SHAPE);
  });

  it('appointments: a requested one says requested', async () => {
    const h = await harness([{ body: { data: [appt('1', { startTime: '2026-11-11T09:00:00Z' })] } }]);
    const lines = briefOf(await h.callTool('simplepractice_list_appointments', { status: 'requested', view: 'brief' }));
    await h.close();
    expect(lines).toEqual(['Appointment — 2026-11-11 — requested']);
  });

  it('appointments: nothing scheduled answers the single note line "-- none"', async () => {
    const h = await harness([{ body: { data: [] } }]);
    const lines = briefOf(await h.callTool('simplepractice_list_appointments', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual(['-- none']);
  });

  it('appointments: a full page (the other rungs\' hasMore) ends with a "-- more" note', async () => {
    const h = await harness([
      { body: { data: [appt('1', { serviceDescription: 'One' }), appt('2', { serviceDescription: 'Two' })] } },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_appointments', { pageSize: 2, view: 'brief' }));
    await h.close();
    expect(lines).toEqual(['One — no date — scheduled', 'Two — no date — scheduled', '-- more']);
  });

  it('appointments: a title starting "-- " or "\\" is escaped with one leading backslash', async () => {
    const h = await harness([
      {
        body: {
          data: [
            appt('1', { serviceDescription: '-- none' }),
            appt('2', { serviceDescription: '\\x' }),
            appt('3', { serviceDescription: '--dash' }),
          ],
        },
      },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_appointments', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual([
      '\\-- none — no date — scheduled',
      '\\\\x — no date — scheduled',
      '--dash — no date — scheduled',
    ]);
  });

  it('appointments: a long status is cut with the line as a WHOLE, title first — never past 120', async () => {
    const h = await harness([
      {
        body: {
          data: [
            appt('1', {
              startTime: '2026-11-10T10:00:00Z',
              serviceDescription: longTitle,
              confirmationStatus: 'S'.repeat(150),
            }),
          ],
        },
      },
    ]);
    const [line] = briefOf(await h.callTool('simplepractice_list_appointments', { view: 'brief' }));
    await h.close();
    expect(line.length).toBeLessThanOrEqual(120);
    expect(line).toMatch(/^A+… — 2026-11-10 — S+…$/);
    // The title keeps a readable stub rather than vanishing behind the status.
    expect(line.indexOf(' — ')).toBeGreaterThanOrEqual(20);
  });

  it('document requests: outstanding paperwork only, title — no date — status', async () => {
    const h = await harness([
      {
        body: {
          data: [
            { id: '1', type: 'documentRequestConsentDocuments', attributes: { documentTitle: 'Consent form', status: 'sent' } },
            { id: '2', type: 'documentRequestQuestionnaires', attributes: { documentTitle: 'Done', status: 'completed' } },
            { id: '3', type: 'documentRequestNotes', attributes: { documentTitle: 'Locked', status: 'locked' } },
            { id: '4', type: 'documentRequestInsuranceInfos', attributes: { status: 'viewed' } },
            { id: '5', type: 'documentRequestNotes', attributes: { documentTitle: longTitle } },
            { id: '6', type: ' ', attributes: { documentTitle: '  ', status: 'reviewing' } },
            { id: '7', type: 'documentRequestNotes', attributes: { documentTitle: '-- 1 of 9 shown', status: 'sent' } },
          ],
        },
      },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_document_requests', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual([
      'Consent form — no date — sent',
      'documentRequestInsuranceInfos — no date — viewed',
      expect.stringMatching(/^A+… — no date — outstanding$/),
      'Document request — no date — reviewing',
      '\\-- 1 of 9 shown — no date — sent',
    ]);
    for (const line of lines) expect(line).toMatch(BRIEF_SHAPE);
  });

  it('document requests: nothing outstanding answers "-- none"', async () => {
    const h = await harness([
      { body: { data: [{ id: '1', type: 'documentRequestNotes', attributes: { documentTitle: 'Done', status: 'completed' } }] } },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_document_requests', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual(['-- none']);
  });

  it('document requests: a full page says "-- more", and never "-- none" over rows it could not read', async () => {
    const done = { id: '1', type: 'documentRequestNotes', attributes: { documentTitle: 'Done', status: 'completed' } };
    const due = { id: '2', type: 'documentRequestNotes', attributes: { documentTitle: 'Due', status: 'sent' } };
    const h = await harness([{ body: { data: [done, due] } }, { body: { data: [done, done] } }]);
    const some = briefOf(await h.callTool('simplepractice_list_document_requests', { pageSize: 2, view: 'brief' }));
    const none = briefOf(await h.callTool('simplepractice_list_document_requests', { pageSize: 2, view: 'brief' }));
    await h.close();
    expect(some).toEqual(['Due — no date — sent', '-- more']);
    expect(none).toEqual(['-- more']);
  });

  it('document requests: the default view is unchanged', async () => {
    const h = await harness([
      { body: { data: [{ id: '1', type: 'documentRequestNotes', attributes: { documentTitle: 'X', status: 'sent' } }] } },
    ]);
    const text = textOf(await h.callTool('simplepractice_list_document_requests', { view: 'compact' }));
    await h.close();
    expect(JSON.parse(text)).toMatchObject({ count: 1, outstanding: 1 });
  });

  it('announcements: unread ones only, title — posted — unread', async () => {
    const h = await harness([
      {
        body: {
          data: [
            { id: '1', type: 'announcements', attributes: { title: 'Office closed Monday', createdAt: '2026-11-01T12:00:00Z', readAt: null } },
            { id: '2', type: 'announcements', attributes: { title: 'Old news', createdAt: '2026-10-01T12:00:00Z', readAt: '2026-10-02' } },
            { id: '3', type: 'announcements', attributes: { title: 'New\nportal\tfeature', publishedAt: '2026-11-02T08:00:00Z' } },
            { id: '4', type: 'announcements', attributes: {} },
            { id: '5', type: 'announcements', attributes: { title: '\\-- sneaky' } },
          ],
        },
      },
    ]);
    const lines = briefOf(await h.callTool('simplepractice_list_announcements', { view: 'brief' }));
    await h.close();
    expect(lines).toEqual([
      'Office closed Monday — 2026-11-01 — unread',
      'New portal feature — 2026-11-02 — unread',
      'Announcement — no date — unread',
      '\\\\-- sneaky — no date — unread',
    ]);
    for (const line of lines) expect(line).toMatch(BRIEF_SHAPE);
  });

  it('announcements: nothing unread answers "-- none"; a full page says "-- more"', async () => {
    const read = { id: '1', type: 'announcements', attributes: { title: 'Old', readAt: '2026-10-02' } };
    const unread = { id: '2', type: 'announcements', attributes: { title: 'New', readAt: null } };
    const h = await harness([{ body: { data: [read] } }, { body: { data: [read, unread] } }]);
    const none = briefOf(await h.callTool('simplepractice_list_announcements', { view: 'brief' }));
    const more = briefOf(await h.callTool('simplepractice_list_announcements', { pageSize: 2, view: 'brief' }));
    await h.close();
    expect(none).toEqual(['-- none']);
    expect(more).toEqual(['New — no date — unread', '-- more']);
  });
});
