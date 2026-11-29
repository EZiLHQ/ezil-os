/**
 * The single shared telemetry contract — shell, worker (via R2 spool) and
 * app-server producers all target this shape. See
 * `docs/telemetry-design.md` §1.2 for the full design; this file is
 * the "wire type" it specifies, landed first per §9's suggested order.
 *
 * Nothing here is trusted as-is: every field is re-validated by the zod
 * schema in `./schema.ts` before it reaches `ingestBatch`. This file only
 * fixes the shape and the closed enums so shell/worker producers and the app
 * ingest path cannot drift on what a valid event even looks like.
 */

/** Bumped when the wire shape changes in a non-additive way. Mirrors
 * `LOG_SCHEMA_VERSION`'s discipline in `worker/src/observability.ts`. */
export const TELEMETRY_SCHEMA_VERSION = 1;

/** Closed set. Adding a class requires updating `./schema.ts`'s per-class
 * `attrs` allow-list (§8.2) at the same time — never left implicit. */
export const EVENT_CLASSES = [
    'boot_phase',
    'boot_summary',
    'boot_stall',
    'crash',
    'window_error',
    'api_failure',
    'display_failure',
    'worker_exception',
    'contract_violation',
    /**
     * Founder decision D1 (incident da062ae8): the action trail is always on, not only inside a consented feedback
     * report. One event per user action or app-open step (`code` is the closed snake_case action name, `site` the
     * logical origin). Accepted here BEFORE any producer sends it, because the strict wire schema drops an unknown
     * class whole. Privacy floor: never keystrokes, repository contents, tokens or screen content. `detail` is never
     * stored for this class (`ingest.ts`), and attrs are limited to `ATTRS_ALLOW_LIST.action`.
     */
    'action',
] as const;
export type EventClass = (typeof EVENT_CLASSES)[number];

export const SOURCES = ['shell', 'app', 'worker', 'container'] as const;
export type Source = (typeof SOURCES)[number];

/** Reuses `worker/src/observability.ts`'s `Outcome` vocabulary verbatim. */
export const OUTCOMES = ['ok', 'error', 'skipped'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Per-class `attrs` allow-list. Anything else is STRIPPED (not rejected —
 * an unknown attrs key must never fail the whole event, only be dropped) by
 * the zod schema. Keys not listed for a class carry no attrs at all. */
export const ATTRS_ALLOW_LIST: Record<EventClass, readonly string[]> = {
    crash: ['stack_head'],
    window_error: ['app_id'],
    api_failure: ['status', 'retryable'],
    // `reason`/`status`: the frame probe's reason and the ORIGIN's HTTP status, so a
    // `frame_not_answering` names the hop that answered (follow-up r5, ACCEPT-9a755827 A3).
    // `asks`/`running`/`elapsed_ms`: the desktop frame check's ask count, its last
    // `desktopRunning` read and the time since handover (G12, PROD-COMPUTERS-PLAN §6.3).
    display_failure: ['seen', 'reason', 'status', 'asks', 'running', 'elapsed_ms'],
    boot_summary: ['phases', 'total_ms'],
    boot_phase: [],
    boot_stall: [],
    worker_exception: [],
    contract_violation: [],
    // D1: which app the action belongs to, and nothing else. No free text, no ids.
    action: ['app_id'],
};

/**
 * What a client PUTS ON THE WIRE. Note what is absent: no userId, no
 * fingerprint, no URL, no email, no stack beyond `attrs.stack_head`.
 */
export interface TelemetryEventInput {
    /** Client-generated UUIDv4. The idempotency key — a re-sent batch is a no-op. */
    eventId: string;
    schemaVersion: number;
    eventClass: EventClass;
    source: Source;
    /** Client's clock, ISO-8601. Advisory only; the server also stamps its own. */
    occurredAt: string;
    /** LOGICAL origin, never a file:line. Closed-ish set, low cardinality by
     * construction. Max 96 chars. */
    site: string;
    /** Typed low-cardinality code. Max 64 chars, `[a-z0-9_]+`. */
    code: string;
    outcome: Outcome;
    /** Already run through `sanitizeErrorMessage()` BY THE PRODUCER. Max 200. */
    detail?: string;
    durationMs?: number;
    /** Groups every event of one page-load / one Worker request. */
    correlationId?: string;
    /** Non-sensitive opaque id (an `ezil_computers.id`). */
    computerId?: string;
    /** Bounded allow-listed extras. Schema per class, `ATTRS_ALLOW_LIST`. */
    attrs?: Record<string, string | number | boolean>;
}

export interface TelemetryBatch {
    schemaVersion: number;
    /** Max 50. Longer batches are truncated server-side, not rejected. */
    events: TelemetryEventInput[];
}

/**
 * The `userHash` a drained worker/container event is stored under.
 * `ezil_error_events.userHash` is `NOT NULL` and a worker/container event has
 * no user at all — there is no session, no cookie, nothing to hash. This is
 * the ONE reserved value in that column that is not a real
 * `safeUserHash()` output (a real hash is 8 hex digits derived from a FNV-1a
 * fold; this is deliberately all zeros, unattainable by that function for any
 * input), so it can never collide with an actual user.
 *
 * 🔴 MUST be excluded from every "distinct users" count that a worker/container
 * fingerprint could otherwise inflate to a false "1 distinct user" —
 * `queries.ts`'s `fingerprintLeaderboard` and `fingerprintLeaderboardFromRollup`
 * both do this via a `FILTER (WHERE user_hash <> ...)` on the `count(DISTINCT
 * ...)` aggregate, not a `WHERE` clause, so a worker-only fingerprint still
 * shows up in the leaderboard (with its real event count) instead of vanishing
 * from it entirely. See `app/src/server/telemetry/spool-drain.ts`'s doc
 * comment for where this is actually inserted.
 */
export const WORKER_SENTINEL_USER_HASH = 'u_00000000';

/** Server-side limits enforced at every layer that can enforce them
 * (zod schema, route handler, `ingestBatch`). Kept in one place so the
 * numbers cited in comments elsewhere cannot drift from what actually runs. */
export const TELEMETRY_LIMITS = {
    /** Hard cap on events accepted from a single request body. */
    MAX_EVENTS_PER_BATCH: 50,
    /** Hard cap on the raw request body Next.js is asked to parse as JSON. */
    MAX_BODY_BYTES: 64 * 1024,
    MAX_SITE_LEN: 96,
    MAX_CODE_LEN: 64,
    MAX_DETAIL_LEN: 200,
    MAX_CORRELATION_ID_LEN: 64,
    /** attrs.stack_head and other free-ish string attrs. */
    MAX_ATTR_STRING_LEN: 160,
} as const;

/**
 * The `code` charset every producer must satisfy, restated here next to the
 * limits so it is discoverable from the contract file rather than only from
 * `./schema.ts`'s zod chain.
 *
 * 🔴 `-` IS NOT IN IT, and a code containing one is not "cleaned up" — it is
 * DROPPED. `parseTelemetryBatch` discards a failing event WHOLE, so a producer
 * writing `screen-unsupported` would emit telemetry that validated nowhere and
 * vanished with no error visible to its author.
 *
 * `docs/BROWSER-FIX-CONTRACT.md` §8 originally specified codes as
 * "hyphenated"; that was caught during this change set and the contract was
 * corrected to the underscored spellings (`screen_unsupported`,
 * `screen_upstream`, `decor_still_present`, `xtest_dead`). The contract bent
 * to this regex, not the other way round — do NOT widen it, because widening
 * would change the stored spelling of codes already in flight and split every
 * existing fingerprint.
 *
 * Belt and braces, so a hyphen at a call site can never silently cost a row:
 * every producer normalises `[^a-z0-9_]+ -> _` before emitting.
 *   - shell:            `normalizeCode` in `shell/ezil/telemetry.js`
 *   - worker/container: `normalizeTelemetryCode` in `worker/src/telemetry.ts`
 * One event therefore has one spelling regardless of which producer sent it.
 */
export const TELEMETRY_CODE_PATTERN = /^[a-z0-9_]+$/;

/**
 * The `site` values `docs/BROWSER-FIX-CONTRACT.md` §8 assigns to the
 * twelve-agent browser fix, with the `eventClass` each must be emitted under.
 *
 * `site` is NOT a closed enum on the wire (it is bounded at
 * `MAX_SITE_LEN` and nothing else), so this constant does not gate anything —
 * it exists so the agents that emit these events import one spelling instead
 * of retyping the strings in several files, which is how
 * `ezil-os:apps/desktop#screen` and `ezil-os:apps/desktop#Screen` become two
 * different rows in a dashboard.
 *
 * Emitters are NOT this module's owner: W2 emits `#screen`, W4 `#close` and
 * `container:neko#app_exit`, W3 `container:neko#decor`. `#keyboard` is the odd
 * one — see its own note below.
 *
 * `container:neko#xserver` was in §8 and has been REMOVED: it existed to
 * record which X server started during the Xvfb→Xorg migration, and that
 * migration was cancelled. There is one X server, so the site is moot. Do not
 * re-add it.
 */
export const BROWSER_FIX_SITES = {
    /** A screen-size request failed (`api_failure`), or the server applied a
     * size the client neither asked for nor was offered as a snap
     * (`contract_violation`). */
    DESKTOP_SCREEN: 'ezil-os:apps/desktop#screen',
    /** A release-on-close attempt failed. `window_error`. */
    DESKTOP_CLOSE: 'ezil-os:apps/desktop#close',
    /**
     * The keyboard affordance could not arm. `window_error`.
     *
     * 🔴 The code that DETECTS this condition cannot emit it. It runs inside
     * the neko document (`worker/assets/neko-branding/www/ezil-mobile.js`),
     * a different origin with no route to the telemetry endpoint and no
     * access to `shell/ezil/telemetry.js`. It instead `postMessage`s
     * `{source:'ezil-mobile', type:'window_error', site, code}` to the parent,
     * and the shell-side listener in `shell/ezil/telemetry.js`
     * (`installMobileBridge`) is what turns that into a real event — after
     * verifying the message came from the desktop iframe this shell itself
     * embedded. See that function for the trust argument.
     */
    DESKTOP_KEYBOARD: 'ezil-os:apps/desktop#keyboard',
    /** The browser window was still decorated after enforcement.
     * `contract_violation`. */
    NEKO_DECOR: 'container:neko#decor',
} as const;

export type BrowserFixSite = (typeof BROWSER_FIX_SITES)[keyof typeof BROWSER_FIX_SITES];

/** Metadata-only Code terminal projection; mirror asserted by shell tests. */
export const TERMINAL_AI_CODES = [
    'ai_provider_error', 'ai_provider_overloaded', 'ai_model_unavailable', 'ai_stream_interrupted', 'ai_first_token_timeout', 'ai_request_timeout', 'ai_app_start_failed', 'ai_app_start_timeout', 'ai_chat_unavailable',
] as const;
