import {
  EdgeBlockedError,
  McpToolError,
  currentCallSignal,
  detectEdgeBlock,
  messageOf,
  truncateErrorMessage,
  withAmbientCancellation,
} from '@chrischall/mcp-utils';
import { SessionStore } from '@chrischall/mcp-utils/session';
import {
  API_NAMESPACE,
  API_VERSION,
  APPLICATION_BUILD_VERSION,
  APPLICATION_PLATFORM,
  readPortalHost,
  resolvePortalHost,
  sessionFilePath,
} from './config.js';
import {
  flattenDocument,
  formatJsonApiErrors,
  type JsonApiDocument,
} from './jsonapi.js';

export interface PortalSession extends Record<string, unknown> {
  host: string;
  cookie: string;
  createdAt: string;
}

const JSON_API_MEDIA_TYPE = 'application/vnd.api+json';

/**
 * How long one portal request may take, end to end, before it is abandoned.
 * The portal sits behind a WAF and an SPA catch-all, so a stall is a real
 * failure mode — without a deadline the tool call hangs until the host gives
 * up (fleet-audit#707).
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Which query strings the portal builds as nested `filter[a][b]=` pairs. */
export type QueryValue =
  | string
  | number
  | boolean
  | undefined
  | Record<string, string | number | boolean>;

export function buildQuery(params: Record<string, QueryValue>): string {
  const pairs: string[] = [];
  const push = (key: string, value: string | number | boolean) =>
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (value !== null && typeof value === 'object') {
      for (const [sub, subValue] of Object.entries(value)) push(`${key}[${sub}]`, subValue);
    } else {
      push(key, value);
    }
  }
  return pairs.join('&');
}

export interface RequestOptions {
  method?: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Auth calls are the only ones allowed to run without a stored session. */
  anonymous?: boolean;
  /**
   * Send to this (already validated) practice host rather than the one in
   * play — how a sign-in exchange targets the practice in its link without
   * moving the whole server there while it is in flight.
   */
  host?: string;
  /**
   * A multipart form body, keyed the way `ember-cli-form-data` flattens a
   * JSON:API document (`data[attributes][visitReason]`). The portal's
   * appointment adapter sends every POST this way; fetch sets the boundary.
   */
  form?: Record<string, string>;
  /**
   * This call changes something. Once it may have left this process, a
   * transport failure, a timeout, a cancellation, a 5xx or an HTML answer
   * cannot tell us whether the portal applied it, so they become
   * {@link OutcomeUnknownError} rather than an error that reads as "nothing
   * happened" and invites a retry.
   */
  write?: boolean;
}

/**
 * A write whose outcome this server cannot know: it may or may not have been
 * applied. Never retried here — the caller has to look before acting again.
 */
export class OutcomeUnknownError extends McpToolError {
  constructor(method: string, path: string, detail: string, status?: number) {
    super(`SimplePractice did not confirm whether ${method} ${path} was applied: ${detail}`, {
      hint: 'Do not retry. It may have gone through. List appointments (both scheduled and requested) to see what actually happened before doing anything else.',
      ...(status === undefined ? {} : { status }),
    });
    this.name = 'OutcomeUnknownError';
  }
}

/** Where the practice host in play was learned from. */
export type PracticeSource = 'link' | 'environment' | 'session';

/**
 * The sign-in link lifetime SimplePractice has always reported (a link sent
 * from the portal, and every 202 from POST /sign-in-tokens observed live). Used
 * only until the API reports one of its own.
 */
export const DEFAULT_SIGN_IN_LINK_LIFETIME = '24 hours';

export class SimplePracticeClient {
  /**
   * The session store, as it is on disk NOW.
   *
   * Another server process (Claude Desktop beside Claude Code) shares the
   * session file. A default `SessionStore` reads it only in its constructor,
   * then rewrites the whole file from its in-memory snapshot on every
   * add/remove — writing a session another process signed out of straight back
   * to disk, or dropping one it just created. `fresh: true` re-reads before
   * every access and does each add/remove as a locked read-modify-write
   * (fleet-audit#1116). An injected store (tests) is used as given.
   */
  private readonly store: SessionStore<PortalSession>;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  /** A practice learned at runtime — from a sign-in link, or named on a tool call. */
  private adoptedHost: string | null = null;
  /**
   * How long a sign-in link lasts, as SimplePractice last said in answer to a
   * link request (fleet-audit#895). Hints quote this rather than a constant, so
   * if the portal ever changes the lifetime they change with it.
   */
  signInLinkLifetime: string = DEFAULT_SIGN_IN_LINK_LIFETIME;

  constructor(
    opts: {
      fetchImpl?: typeof fetch;
      store?: SessionStore<PortalSession>;
      requestTimeoutMs?: number;
    } = {}
  ) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.store =
      opts.store ??
      new SessionStore<PortalSession>({
        filePath: sessionFilePath(),
        keyOf: (session) => session.host,
        normalizeKey: (key) => key.toLowerCase(),
        fresh: true,
      });
  }

  /**
   * Which practice this server is talking to, and how it found out.
   *
   * Resolved per call rather than fixed at construction, because the practice
   * is usually not known when the process starts: it arrives with the sign-in
   * link. In order:
   *
   *  1. **link** — adopted at runtime from the emailed link (or named on the
   *     tool call). The most recent explicit statement of intent, and the only
   *     one that can be right when a token is minted for a different practice
   *     than the environment names.
   *  2. **environment** — `SIMPLEPRACTICE_PRACTICE`, an explicit pin for
   *     someone who wants this server bound to one practice.
   *  3. **session** — the practice of the most recent sign-in. This is what
   *     makes the link route survive a restart: sign in once, and every later
   *     process knows the practice with no configuration at all.
   */
  private resolveHost(): { host: string; source: PracticeSource } | null {
    if (this.adoptedHost) return { host: this.adoptedHost, source: 'link' };
    const configured = readPortalHost();
    if (configured) return { host: configured, source: 'environment' };
    const remembered = this.mostRecentSessionHost();
    return remembered ? { host: remembered, source: 'session' } : null;
  }

  /**
   * The practice signed into most recently, by our own `createdAt` rather than
   * `SessionStore`'s active pointer.
   *
   * The two agree right up until a practice is signed into twice, and then
   * they disagree across a restart: `add()` on an existing key leaves the Map
   * entry in its ORIGINAL insertion position, so the in-memory pointer names
   * the practice just added, while a fresh process restores the pointer as the
   * LAST key on disk. Signing in to A, then B, then A again would leave the
   * next process quietly talking to B.
   *
   * `createdAt` is the fact this fallback actually means, and unlike the
   * pointer it survives the restart.
   */
  private mostRecentSessionHost(): string | null {
    let newest: PortalSession | null = null;
    for (const session of this.store.list()) {
      if (!newest || session.createdAt > newest.createdAt) newest = session;
    }
    return newest?.host ?? null;
  }

  /** The practice host, or `null` when none is known yet. Never throws. */
  knownPortalHost(): string | null {
    return this.resolveHost()?.host ?? null;
  }

  /** How the practice was determined, or `null` when it has not been. */
  practiceSource(): PracticeSource | null {
    return this.resolveHost()?.source ?? null;
  }

  /**
   * The host a practice address names, WITHOUT adopting it.
   *
   * Validated through the same `resolvePortalHost` the environment goes
   * through, so a link outside `*.clientsecure.me` cannot redirect a token.
   *
   * Separate from {@link adoptPracticeHost} so a caller that only wants to
   * *name* the practice — a preview reporting what it would do — can do that
   * without the side effect. Answering a question should not move the server.
   */
  validatePracticeHost(raw: string): string {
    const host = resolvePortalHost(raw);
    if (!host) {
      // Echo only what precedes any "#": the emailed apex-variant link
      // (clientsecure.me/…/sign-in/token#<TOKEN>) names no practice, and its
      // fragment is a live, unredeemed sign-in token that must never reach a
      // transcript or host log (fleet-audit#711).
      const shown = raw.split('#')[0];
      throw new McpToolError(`"${shown}" is not a SimplePractice Client Portal address.`, {
        hint: 'A portal address is a single practice under clientsecure.me — the slug ("achievebalancetherapy") or the whole host ("achievebalancetherapy.clientsecure.me").',
      });
    }
    return host;
  }

  /**
   * Point this server at a practice for the rest of the process — what the
   * sign-in link's own host feeds.
   */
  adoptPracticeHost(raw: string): string {
    this.adoptedHost = this.validatePracticeHost(raw);
    return this.adoptedHost;
  }

  /**
   * Run `fn` against `raw`'s practice, and adopt that practice only once `fn`
   * succeeds.
   *
   * Sign-in links are single-use, so a failed exchange is the ordinary case,
   * not the exception. Letting a failed attempt stick would leave someone who
   * pasted a stale link for practice B pointed at B for the life of the
   * process — and their intact session for practice A would report "Not signed
   * in" until a restart. A link only earns the practice by working.
   *
   * The host is handed to `fn` rather than adopted up front: tool calls run
   * concurrently, so adopting before the await would point every other call
   * at B while B's exchange is still in flight, and restoring on failure
   * could wipe an adoption a concurrent call had just earned
   * (fleet-audit#709). It is committed afterwards only if nothing else
   * adopted a practice in the meantime — the most recent switch stands.
   */
  async withPracticeHost<T>(raw: string, fn: (host: string) => Promise<T>): Promise<T> {
    const host = this.validatePracticeHost(raw);
    const before = this.adoptedHost;
    const result = await fn(host);
    if (this.adoptedHost === before) this.adoptedHost = host;
    return result;
  }

  /**
   * The practice host, or the deferred error explaining that none is known.
   *
   * Deferred rather than thrown at construction: the server must still boot
   * (and answer the host's install-time tools/list probe) knowing no practice,
   * which is now the ordinary first-run state rather than a misconfiguration.
   */
  private requireConfig(): string {
    const host = this.knownPortalHost();
    if (!host) {
      throw new McpToolError('I do not know which practice portal to talk to yet.', {
        hint: 'Paste the sign-in link your provider emailed into simplepractice_verify_sign_in_token — its address names the practice, and this server remembers it. To ask for that link first, pass `practice` to simplepractice_request_sign_in_link, or set SIMPLEPRACTICE_PRACTICE to pin this server to one practice.',
      });
    }
    return host;
  }

  portalHost(): string {
    return this.requireConfig();
  }

  getSession(host: string | null = this.knownPortalHost()): PortalSession | null {
    return host ? this.store.get(host) : null;
  }

  /** Store a session for `host`, or for the practice in play when omitted. */
  saveSession(cookie: string, host: string = this.requireConfig()): PortalSession {
    const session: PortalSession = { host, cookie, createdAt: new Date().toISOString() };
    this.store.add(session);
    return session;
  }

  clearSession(): boolean {
    const host = this.knownPortalHost();
    // Not knowing the practice is the same outcome as having no session for
    // it: nothing to sign out of. Throwing would make sign-out the one tool
    // that fails when it has nothing to do.
    return host ? this.store.remove(host) : false;
  }

  private requireSession(host: string): PortalSession {
    const session = this.getSession(host);
    if (!session) {
      // McpToolError rather than SessionNotAuthenticatedError: that subclass's
      // constructor is (service, signInHost) and composes its own message, and
      // the two-step remediation below is worth more here than the class name —
      // nothing in this server discriminates on the type.
      throw new McpToolError('Not signed in to the SimplePractice Client Portal.', {
        hint: 'Pass the sign-in link SimplePractice emailed to simplepractice_verify_sign_in_token — the whole link, which names the practice as well as carrying the token. Run simplepractice_request_sign_in_link first if you do not have one.',
      });
    }
    return session;
  }

  private headers(session: PortalSession | null, hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Api-Version': API_VERSION,
      // Omitting this is a hard 400 from the API, not a soft default.
      'Application-Build-Version': APPLICATION_BUILD_VERSION,
      'Application-Platform': APPLICATION_PLATFORM,
      Accept: JSON_API_MEDIA_TYPE,
    };
    if (hasBody) headers['Content-Type'] = JSON_API_MEDIA_TYPE;
    if (session) headers.Cookie = session.cookie;
    return headers;
  }

  /** One central place every request goes through. Returns the raw document. */
  async request(path: string, options: RequestOptions = {}): Promise<{
    document: JsonApiDocument;
    setCookie: string[];
  }> {
    const host = options.host ?? this.requireConfig();
    const session = options.anonymous ? null : this.requireSession(host);
    const query = options.query ? buildQuery(options.query) : '';
    const url = `https://${host}/${API_NAMESPACE}${path}${query ? `?${query}` : ''}`;

    // A deadline of our own, joined to the tool call's cancellation: whichever
    // fires first aborts the request, including a body still streaming in.
    const signal = withAmbientCancellation(AbortSignal.timeout(this.requestTimeoutMs));
    const method = options.method ?? 'GET';
    let response: Response;
    let raw: string;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: this.headers(session, options.body !== undefined),
        body: options.form
          ? toFormData(options.form)
          : options.body === undefined
            ? undefined
            : JSON.stringify(options.body),
        redirect: 'manual',
        signal,
      });
      // Inside the try: a connection reset mid-body is a transport failure
      // like any other, not a raw TypeError.
      raw = await response.text();
    } catch (err) {
      // A write that may have left: whatever stopped us, the portal may still
      // have applied it, and "could not reach" would read as "safe to retry".
      if (options.write) {
        throw new OutcomeUnknownError(method, path, truncateErrorMessage(messageOf(err)));
      }
      // The caller went away: hand back its own reason rather than dressing a
      // cancellation up as an unreachable portal.
      const cancelled = currentCallSignal();
      if (cancelled?.aborted) throw cancelled.reason;
      throw new McpToolError(
        `Could not reach ${host}: ${truncateErrorMessage(messageOf(err))}`,
        {
          hint: `Check your network connection, and that ${host} is really your practice's portal — simplepractice_session_status reports where that address came from.`,
        }
      );
    }

    let document: JsonApiDocument | null = null;
    try {
      document = raw ? (JSON.parse(raw) as JsonApiDocument) : {};
    } catch {
      document = null;
    }

    if (!response.ok) {
      // A CDN/WAF refusal page answers 403 like an expired session does, but
      // the portal never saw the cookie: re-signing in will not help. Named
      // before throwForStatus, whose 401/403 copy says exactly that
      // (chrischall/mcp-host#1015).
      const edge = detectEdgeBlock({ body: raw, headers: response.headers, status: response.status });
      if (edge) {
        throw new EdgeBlockedError(response.status, edge.vendor, {
          service: host,
          method,
          path,
        });
      }
      if (options.write && response.status >= 500) {
        throw new OutcomeUnknownError(method, path, `HTTP ${response.status}`, response.status);
      }
      this.throwForStatus(response.status, document, path);
    }
    if (document === null) {
      if (options.write) {
        throw new OutcomeUnknownError(method, path, 'the portal answered HTML rather than JSON');
      }
      // The portal's SPA catch-all answers 200 text/html for ANY path the API
      // does not define, so this is as often a wrong path as a dead session —
      // saying only "sign in again" sent a real investigation down the wrong
      // road once already.
      throw new McpToolError(
        `SimplePractice returned HTML rather than JSON for ${path}.`,
        {
          hint: 'Either the session expired (sign in again), or that path is not an API endpoint — the portal serves its app shell with HTTP 200 for unknown paths.',
        }
      );
    }

    return { document, setCookie: readSetCookie(response) };
  }

  /**
   * The id of the client whose data the portal is currently showing. Needed
   * because billing overview and saved cards are relationships ON the client
   * record, not collections of their own — `/client-billing-overviews` and
   * `/cards` are not API paths at all (they fall through to the SPA shell).
   */
  async currentClientId(): Promise<string | null> {
    const { records } = await this.list('/environment', { include: 'currentClient' });
    const current = records[0]?.currentClient as { id?: string } | undefined;
    return current?.id ?? null;
  }

  /** GET returning flattened records plus the document `meta`. */
  async list(path: string, query?: Record<string, QueryValue>) {
    const { document } = await this.request(path, { query });
    return flattenDocument(document);
  }

  private throwForStatus(
    status: number,
    document: JsonApiDocument | null,
    path: string
  ): never {
    const message = formatJsonApiErrors(document, status);
    // A 401 on the sign-in endpoints means the TOKEN was bad — most often
    // already used, since they are single-use. Telling the caller their
    // session expired there is simply the wrong diagnosis: they have no
    // session yet, which is why they are signing in.
    const isSignIn = path.startsWith('/sessions/') || path.startsWith('/sign-in-tokens');
    if (status === 401 || status === 403) {
      throw new McpToolError(message, {
        hint: isSignIn
          ? `Sign-in links and PINs are single-use and last ${this.signInLinkLifetime}. Request a fresh one with simplepractice_request_sign_in_link.`
          : 'The portal session has expired — there is no refresh token, so sign in again with simplepractice_request_sign_in_link.',
      });
    }
    if (status === 429) {
      // The two titles are distinct limits and both are punishing; a retry loop
      // here would lock the account out of the only auth path it has.
      throw new McpToolError(message, {
        hint: 'SimplePractice rate-limits sign-in requests per email and per IP. Do not retry — wait before asking for another link.',
      });
    }
    throw new McpToolError(message);
  }
}

function toFormData(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

/** `getSetCookie()` where available, falling back to the joined header. */
export function readSetCookie(response: Pick<Response, 'headers'>): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const joined = headers.get('set-cookie');
  return joined ? [joined] : [];
}
