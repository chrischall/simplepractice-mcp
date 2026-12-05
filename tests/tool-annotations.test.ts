import { beforeAll, describe, expect, it } from 'vitest';
import { annotationProblems, listRegisteredTools } from '@chrischall/mcp-utils/test';
import type { McpServer } from '@modelcontextprotocol/server';
import { registerAuthTools } from '../src/tools/auth.js';
import { registerAccountTools } from '../src/tools/account.js';
import { registerAppointmentTools } from '../src/tools/appointments.js';
import { registerScheduleTools } from '../src/tools/schedule.js';
import { registerBillingTools } from '../src/tools/billing.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerHealthcheckTools } from '../src/tools/health.js';
import { makeClient } from './helpers.js';

type Listed = Awaited<ReturnType<typeof listRegisteredTools>>[number];

let tools: Listed[];
beforeAll(async () => {
  const { client } = makeClient();
  tools = await listRegisteredTools(
    [
      registerAuthTools,
      registerAccountTools,
      registerAppointmentTools,
      registerScheduleTools,
      registerBillingTools,
      registerDocumentTools,
      registerHealthcheckTools,
    ].map((register) => (server: McpServer) => register(server, client))
  );
});

const named = (pred: (a: NonNullable<Listed['annotations']>) => boolean) =>
  tools
    .filter((t) => pred(t.annotations ?? {}))
    .map((t) => t.name)
    .sort();

describe('every tool declares its annotations truthfully', () => {
  it('registers the full surface (guards against a registrar being dropped here)', () => {
    expect(tools).toHaveLength(21);
  });

  it('meets the fleet annotation rules (mcp-utils annotationProblems)', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  it('marks only the local-state tools as closed-world', () => {
    // session_status and sign_out each say "makes no network call" in their
    // own description; everything else talks to clientsecure.me.
    expect(named((a) => a.openWorldHint === false)).toEqual([
      'simplepractice_session_status',
      'simplepractice_sign_out',
    ]);
  });

  it('marks the email send, the single-use exchanges and the schedule removals destructive', () => {
    // request_sign_in_link reaches a person's inbox; the token and PIN are
    // spent on use; a cancel, withdrawal or reschedule gives up a booked time
    // that may not come back — none has an inverse in this tool set.
    expect(named((a) => a.readOnlyHint === false && a.destructiveHint === true)).toEqual([
      'simplepractice_cancel_appointment',
      'simplepractice_request_sign_in_link',
      'simplepractice_reschedule_appointment',
      'simplepractice_verify_sign_in_pin',
      'simplepractice_verify_sign_in_token',
      'simplepractice_withdraw_request',
    ]);
  });

  it('marks a new appointment request as a non-destructive write', () => {
    // It can be undone with simplepractice_withdraw_request.
    expect(tools.find((t) => t.name === 'simplepractice_request_appointment')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });
});
