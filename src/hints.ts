/**
 * Context-group hints, published on each tool as `_meta.mint` (mcp-host's
 * context-groups contract, held in `@chrischall/mcp-utils/mint`). Inert data:
 * a host that does not read them sees an extra `_meta` key and nothing else.
 *
 * No `subject` anywhere: one portal login is one client access, and every read
 * answers for the signed-in client — no tool takes an argument naming whose
 * record to read, so there is nothing a host could fill one with. No `when`
 * either: none of the canonical reads takes a date range.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for a SimplePractice tool: every tool here is in the `health` domain. */
export const healthMeta = mintMeta('health');
