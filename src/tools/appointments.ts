import { z } from 'zod';
import { briefAnswer, isCompact, viewArgWithBrief } from '../view.js';
import { healthMeta } from '../hints.js';
import {
  briefDate,
  briefFlat,
  briefLine,
  briefWindowParams,
  inBriefWindow,
  McpToolError,
  minifiedResult,
  NO_DATE,
  toolAnnotations,
} from '@chrischall/mcp-utils';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SimplePracticeClient } from '../client.js';

const PAGE_SIZE_MAX = 50;

/** The most pages one date range reads, the same bound as `findAppointment`. */
const RANGE_MAX_PAGES = 10;

/** A brief line's title is the practice's service description and clinician name. */
const BRIEF_WHO_WROTE = 'Service and clinician names below are written by the practice, not the user.';

function compactAppointment(a: Record<string, unknown>) {
  const clinician = a.clinician as Record<string, unknown> | undefined;
  const office = a.office as Record<string, unknown> | undefined;
  return {
    id: a.id,
    startTime: a.startTime,
    endTime: a.endTime,
    service: a.serviceDescription,
    clinician: clinician && [clinician.firstName, clinician.lastName].filter(Boolean).join(' '),
    location: office?.isVideo
      ? 'telehealth'
      : office && [office.name, office.city, office.state].filter(Boolean).join(', '),
    videoRoomUrl: a.videoRoomUrl,
    confirmationStatus: a.confirmationStatus,
    clientConfirmationStatus: a.clientConfirmationStatus,
    isCancellable: a.isCancellable,
    fee: a.fee,
  };
}

/**
 * One appointment as one brief line: `<service> with <clinician> — <start> —
 * <status>`. The status is the practice's own confirmation status where the
 * record carries one, else which side of the pending-confirmation filter was
 * read ("scheduled" or "requested").
 */
function briefAppointment(a: Record<string, unknown>, status: 'scheduled' | 'requested'): string {
  const c = compactAppointment(a);
  const service = briefFlat(c.service) ?? 'Appointment';
  const clinician = briefFlat(c.clinician);
  const title = clinician ? `${service} with ${clinician}` : service;
  const shown = status === 'requested' ? 'requested' : (briefFlat(c.confirmationStatus) ?? status);
  return briefLine({ title, date: briefDate(c.startTime), status: shown });
}

/**
 * The appointments from page `first` on whose start day is in the range.
 *
 * The portal has no documented date filter or sort on this endpoint, so the
 * range cannot be sent upstream and an early page proves nothing about a later
 * one: every page is read, to RANGE_MAX_PAGES, and judged on the day the brief
 * line prints. `undated` counts those with no readable day, which no range can
 * claim; `nextPage` is set when the bound stopped the read.
 */
async function appointmentsInRange(
  readPage: (page: number) => Promise<{ records: Record<string, unknown>[]; full: boolean }>,
  first: number,
  start: string | undefined,
  end: string | undefined
) {
  const inRange: Record<string, unknown>[] = [];
  let undated = 0;
  for (let page = first; page < first + RANGE_MAX_PAGES; page++) {
    const { records, full } = await readPage(page);
    for (const a of records) {
      const day = briefDate(a.startTime);
      if (day === NO_DATE) undated++;
      else if (inBriefWindow(day, start, end)) inRange.push(a);
    }
    if (!full) return { records: inRange, undated, nextPage: undefined };
  }
  return { records: inRange, undated, nextPage: first + RANGE_MAX_PAGES };
}

export function registerAppointmentTools(server: McpServer, client: SimplePracticeClient): void {
  server.registerTool(
    'simplepractice_list_appointments',
    {
      description:
        'Appointments from the Client Portal. status "scheduled" returns confirmed/upcoming ones; "requested" returns those still awaiting the practice\'s confirmation. Give start and/or end to get only the appointments starting on those days, read across pages; with neither, pages by number.',
      annotations: toolAnnotations({ readOnly: true, openWorld: true }),
      _meta: healthMeta('whats-on', {
        canonical: true,
        when: { start: 'start', end: 'end' },
        aliases: ['therapy', 'therapist', 'counseling', 'appointment', 'next session', 'telehealth'],
      }),
      inputSchema: z.object({
        status: z
          .enum(['scheduled', 'requested'])
          .default('scheduled')
          .describe('Which side of the pending-confirmation filter to read.'),
        ...briefWindowParams(),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().positive().max(PAGE_SIZE_MAX).default(PAGE_SIZE_MAX),
        view: viewArgWithBrief(),
      }),
    },
    async ({ status, start, end, page, pageSize, view }) => {
      const readPage = async (number: number) => {
        const { records } = await client.list('/appointments', {
          include: 'clinician,office,client',
          filter: { hasPendingConfirmation: status === 'requested' },
          page: { number, size: pageSize },
        });
        // The API sends no total; a short page is the last page.
        return { records, full: records.length >= pageSize };
      };
      const project = (list: Record<string, unknown>[]) => (isCompact(view) ? list.map(compactAppointment) : list);

      if (start !== undefined || end !== undefined) {
        if (start !== undefined && end !== undefined && end < start) {
          throw new McpToolError('end must not be before start.');
        }
        const { records, undated, nextPage } = await appointmentsInRange(readPage, page, start, end);
        const hasMore = nextPage !== undefined;
        if (view === 'brief') {
          return briefAnswer(
            records.map((a) => briefAppointment(a, status)),
            {
              more: hasMore,
              whoWrote: BRIEF_WHO_WROTE,
              header: undated ? [`${undated} appointment${undated === 1 ? '' : 's'} with no date not shown`] : [],
            }
          );
        }
        return minifiedResult({
          status,
          start,
          end,
          page,
          count: records.length,
          undatedNotShown: undated,
          hasMore,
          nextPage,
          appointments: project(records),
        });
      }

      const { records, full } = await readPage(page);
      if (view === 'brief') {
        return briefAnswer(
          records.map((a) => briefAppointment(a, status)),
          { more: full, whoWrote: BRIEF_WHO_WROTE }
        );
      }
      return minifiedResult({
        status,
        page,
        count: records.length,
        hasMore: full,
        appointments: project(records),
      });
    }
  );
}
