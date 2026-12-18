import {
  BRIEF_MORE,
  briefNote,
  briefResult,
  briefViewParam,
  minifiedResult,
  UNTRUSTED_CONTENT_RULE,
  untrustedResult,
  resolveView,
  stripMediaUrls,
  untrustedEnvelope,
  viewParam,
  type View,
} from '@chrischall/mcp-utils';

/**
 * The rungs this server honours (`@chrischall/mcp-utils`' `view` vocabulary;
 * `chrischall/workflows` `docs/fleet-conventions.md`, "Response shape").
 *
 * A GROUNDED repo: it already had a field projection, and it was opt-in —
 * `compact: false`, so the caller had to know the slim rung existed and ask
 * for it. An efficiency that has to be requested is one that usually is not,
 * and the caller paying for it is the one least able to know.
 *
 * `compact` is the default now. SimplePractice payloads that have no projection get
 * media stripping instead, which needs no knowledge of the shape.
 *
 * A hand-written projection is NOT then media-stripped. Its field choices were
 * made WITH knowledge of the API; running a blind subtractive rule over its
 * output would let an un-grounded rule overrule a grounded one — which bit
 * viator-mcp, where the projection deliberately keeps a cover image.
 *
 * No `raw` rung: `full` already returns the untouched upstream payload.
 */
export const SP_VIEWS = ['compact', 'full'] as const;

const NOTE =
  'compact returns the slim projection where one exists and strips image URLs elsewhere; ' +
  '"full" returns SimplePractice\'s whole records.';

/** The `view` parameter every read tool in this server takes. */
export const viewArg = (): ReturnType<typeof viewParam> => viewParam(SP_VIEWS, { note: NOTE });

/** Is this call asking for the slim rung? Replaces the old `compact` boolean. */
export function isCompact(view: string | undefined): boolean {
  const rung: View = resolveView(view, SP_VIEWS);
  return rung === 'compact';
}

/**
 * Answer a payload that has NO hand-written projection: compact strips media,
 * full passes through.
 *
 * Pass `untrustedNote` when the payload carries text a third party wrote: the
 * result is then wrapped in mcp-utils' untrusted envelope, markers first,
 * AFTER the rung is applied — so the fence is never itself compacted away.
 */
export function viewResponse(
  view: string | undefined,
  data: unknown,
  untrustedNote?: string
): ReturnType<typeof minifiedResult> {
  const shaped = isCompact(view) ? stripMediaUrls(data) : data;
  return minifiedResult(untrustedNote ? untrustedEnvelope(shaped, { note: untrustedNote }) : shaped);
}

/**
 * {@link viewArg}'s rungs plus `brief` (mcp-utils' context-groups rung), for
 * this server's canonical reads (src/hints.ts) that otherwise take
 * {@link viewArg}.
 */
export const viewArgWithBrief = () => briefViewParam(SP_VIEWS, NOTE);

/**
 * A `view: "brief"` answer: mcp-utils' {@link briefResult} over `lines`, with
 * `-- more` when the page came back full.
 *
 * One deliberate difference: a full page with NO line to show answers
 * `-- more` alone, never `-- none` then `-- more` (mcp-utils' `briefNotes`
 * adds `-- none` whenever there are no item lines). These reads filter the
 * page — outstanding paperwork, unread announcements — so the rows a full page
 * could not read may hold exactly the item asked about, and "none" would be a
 * claim this server cannot make.
 *
 * `header` notes (what a date range left out) lead the answer either way.
 */
export function briefAnswer(
  lines: readonly string[],
  opts: { more: boolean; whoWrote: string; header?: readonly string[] }
): ReturnType<typeof briefResult> {
  if (lines.length === 0 && opts.more) {
    return untrustedResult([...(opts.header ?? []).map((h) => briefNote(h)), BRIEF_MORE], {
      note: `${opts.whoWrote} ${UNTRUSTED_CONTENT_RULE}`,
    });
  }
  return briefResult(lines, opts);
}
