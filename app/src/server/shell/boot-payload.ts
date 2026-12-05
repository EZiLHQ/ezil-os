/**
 * The EZiL OS shell's boot payload — `window.__EZIL_BOOT__`.
 *
 * ONE definition, TWO transports:
 *   - `/os` (src/app/os/page.tsx) inlines it in the HTML, so the shell has
 *     everything it needs in its first paint and makes zero requests to find
 *     out who it is or which computer it owns;
 *   - `/api/shell/session` returns the identical object as JSON, for the
 *     rehydrate path (a shell that started without the inline copy, or one
 *     re-checking after a long idle).
 *
 * Both go through this module, so the two can never disagree about the shape.
 *
 * ── Why it is plain JSON, not superjson ─────────────────────────────────────
 * The shell is jQuery. Bundling `@trpc/client` + `superjson` into it to talk
 * to our own server would be a second authorization implementation and a
 * second serialization format, for no gain. So every date crosses as an ISO
 * 8601 string and every field is JSON-native. The AUTHORIZATION stays single:
 * both transports call the same tRPC procedures through
 * `appRouter.createCaller`, so `protectedProcedure` and the ownership-scoped
 * row filters are the only gate in either direction.
 *
 * ── What is deliberately NOT in here ────────────────────────────────────────
 * Per-user desktop preferences — window positions, icon layout, wallpaper
 * choice. Upstream Puter reads those from its cloud key-value store
 * (`puter.kv`); this fork has no such backend, and preferences are
 * browser-local through `shell/ezil/session.js` (localStorage). The server
 * genuinely does not know them, so the payload does not pretend to.
 *
 * No secret is representable here: no Worker URL, no HMAC secret, no preview
 * URL. `desktopState` carries booleans the browser can already obtain from
 * `cloudflareGuacamole.isConfigured`, and nothing else. `SHELL_API_ROUTES`
 * below is a ROUTE PATH, same-origin and relative — never a preview URL
 * itself. `previewUrl` in particular is deliberately absent from every
 * payload this module builds: an app-preview bootstrap token has a
 * 5-minute TTL (`APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS`,
 * `cloudflare-guacamole-provider.ts`), so baking one in here — built once,
 * possibly minutes before a window is actually opened — would hand the
 * shell a token that is dead on arrival. The shell calls the route fresh,
 * per window-open, instead.
 */

import { readBillingConfig, stripeMode, type BillingConfig } from '@/server/billing/config';
import { claudePanelModels, type ClaudePanelEnv } from '@/server/lib/compute/claude-panel-models';
import { shellBrowserToolsEnabled } from '@/server/browser-tools/gate';
import type { NativeRuntime } from '../../../../native/src/contract';
import { NO_SHELL_FEATURES, type ShellFeatures } from './features';
import { FEEDBACK_LIMITS } from '@/server/feedback/types';

/** Structural input keeps this shared transport independent of database packages. */
interface ShellComputerRecord {
    id: string;
    name: string;
    slot: number;
    createdAt: Date;
    lastOpenedAt: Date | null;
}

/** The HTTP surface the shell talks to. Declared once; the Route Handlers live at these paths. */
export const SHELL_API_ROUTES = {
    relayRefresh: '/api/shell/relay-refresh',
    /** GET = read the current session (never writes). POST = get-or-create the default computer. */
    session: '/api/shell/session',
    /** GET = cheap status poll. POST = start/attach the desktop (a COLD BOOT, ~22s). */
    desktop: '/api/shell/desktop',
    /**
     * POST = mint a fresh app-preview window URL (a 5-minute-TTL bootstrap
     * token). Call PER WINDOW-OPEN, and refetch roughly every 50s while the
     * window stays open — see `cloudflareGuacamole.appPreviewUrl`'s doc
     * comment for why this must never be cached across a long idle.
     */
    previewUrl: '/api/shell/preview-url',
    /**
     * POST = mint a fresh code-server window URL (a 5-minute-TTL bootstrap
     * token). Same call-per-window-open, refetch-while-open rules as
     * `previewUrl` above — see `cloudflareGuacamole.codePreviewUrl`'s doc
     * comment. MODIFIED BY EZIL 2026-08-01 (T7).
     */
    codePreviewUrl: '/api/shell/code-preview-url',
    /**
     * POST = foreground an app inside the container's X session
     * (`{ computerId, app }`). The shell's in-stream switcher FEATURE-DETECTS
     * this key: `shell/ezil/apps/desktop-window.js` reads
     * `desktopState.endpoints.focus` and draws no switcher at all when it is
     * absent, rather than POST to a URL it invented. So this entry is not
     * documentation — it is the switch that turns the control on, and it must
     * only be present while `src/app/api/shell/focus/route.ts` exists.
     */
    focus: '/api/shell/focus',
    /**
     * GET = what Settings → System may say about the machine behind a computer
     * (`?computerId=`): recorded provider, configured size, lifecycle state. Read
     * only. Feature-detected: `shell/ezil/ui/Settings/tabs/system.js` shows the
     * machine as unknown when this key is absent, rather than calling a URL it
     * invented. Present only while `src/app/api/shell/system/route.ts` exists.
     */
    system: '/api/shell/system',
    /**
     * POST = a batch of crash/error telemetry events (see
     * `docs/telemetry-design.md`). Same feature-detection contract as
     * `focus`: `shell/ezil/telemetry.js` reads `desktopState.endpoints.telemetry`
     * and stays permanently dark — no buffering, no beacon, no timer — if the
     * key is absent, rather than POSTing to a URL an older/newer bundle
     * invented. This is what makes the route and the shell module independently
     * mergeable (`docs/telemetry-design.md` §9's suggested landing order).
     * Always responds 202 regardless of outcome — see the route's own doc
     * comment for why the response is never meaningfully read.
     */
    telemetry: '/api/shell/telemetry',
    /**
     * POST = restart the desktop stack inside a computer's LIVE container
     * (`{ computerId }`), without destroying the container, the computer row
     * or the workspace. Third instance of the same feature-detection contract
     * as `focus` and `telemetry`: `shell/ezil/session.js`'s `restartEndpoint()`
     * reads `desktopState.endpoints.restart` fresh on every call and
     * `ui/Settings/tabs/troubleshoot.js` renders a DISABLED button saying so
     * when it is absent, rather than POSTing to a URL it invented. So this
     * entry is the switch that turns the Troubleshoot restart control on, and
     * it must only be present while `src/app/api/shell/restart/route.ts`
     * exists — which in turn only works while the Worker serves
     * `POST /sandbox/:name/restart`.
     */
    restart: '/api/shell/restart',
    /**
     * POST = submit an in-product feedback report; GET = list the caller's own
     * reports; DELETE ?id= = delete one. Same feature-detection contract as
     * `focus`: present in a payload ONLY when `shellFeaturesFor()` turns
     * Feedback on for this user, so the shell draws no Feedback entry point at
     * all otherwise. See `docs/FEEDBACK-CONTROLS-CONTRACT.md`.
     */
    feedback: '/api/shell/feedback',
    /**
     * POST = record that a human is present at a computer's desktop
     * (`{ computerId, lastInputAgoMs }`), so the Worker's container-idle
     * reaper does not cool it down while someone is actually watching.
     * Fourth instance of the `focus`/`telemetry`/`restart` feature-detection
     * contract: `shell/ezil/session.js`'s `activityEndpoint()` reads
     * `desktopState.endpoints.activity` fresh on every call and
     * `shell/ezil/apps/desktop-window.js`'s heartbeat simply never fires a
     * request when it is absent, rather than POSTing to a URL it invented —
     * an older server build degrades to no heartbeat, not a console full of
     * 404s. This entry is the switch that turns the heartbeat's NETWORK CALL
     * on; the client-side timer and presence tracking run either way.
     *
     * `lastInputAgoMs` is milliseconds since the user was last PRESENT
     * (`visibilityState === 'visible' && document.hasFocus()`), not since a
     * key was pressed — the desktop is a cross-origin iframe and this
     * document cannot see input aimed at it. See
     * `shell/ezil/activity-heartbeat.js`. The field name is unchanged because
     * the Worker only ever reads it as `now - ago`.
     */
    activity: '/api/shell/activity',
    /**
     * POST = change the X screen mode of a computer's LIVE desktop
     * (`{ computerId, width, height }`), so a window that has been dragged,
     * rotated or full-bleeded streams the shape it is actually shown in rather
     * than a letterboxed 16:9 strip. Fifth instance of the
     * `focus`/`telemetry`/`restart`/`activity` feature-detection contract:
     * `shell/ezil/apps/desktop-screen.js` reads
     * `desktopState.endpoints.screen` and stays permanently dark — no
     * observer, no debounce timer, no request — when it is absent, rather than
     * POSTing to a URL it invented. An older server build degrades to
     * boot-time sizing plus letterboxing, which is a working desktop.
     *
     * 🔴 BOOT-TIME sizing does NOT depend on this key. That travels on the
     * existing `desktop` call as an optional `screen` field and needs no new
     * route, so a deployment that carries this entry and one that does not
     * both size the desktop correctly at open; only LIVE resizing differs.
     *
     * This entry must only be present while `src/app/api/shell/screen/route.ts`
     * exists — which in turn only works while the Worker serves
     * `POST /sandbox/:name/screen`, and only produces a visible change while
     * the container's X server can actually change mode (Xorg+dummy; never
     * Xvfb, whose framebuffer is fixed at process start).
     */
    screen: '/api/shell/screen',
    /**
     * POST = the owner's explicit "Try again" after `capacity_attempt_expired`
     * (`{ computerId, attemptId }`): resets ONLY that expired capacity attempt
     * (RETRY-118), then the client reopens through the normal boot. Same
     * feature-detection contract as `restart`: `shell/ezil/session.js`'s
     * `resetCapacityAttempt()` reads `desktopState.endpoints.capacityRetry`
     * fresh and, when absent, the Retry simply reopens (the old behaviour).
     * Present only while `src/app/api/shell/capacity-retry/route.ts` exists.
     */
    capacityRetry: '/api/shell/capacity-retry',
    /**
     * POST = change the ONE computer's configuration (`{ computerId, size,
     * requestId }`, round 3): a RUNNING computer stops and restarts on the new
     * size (same data disk), a STOPPED one records it for the next start. Same
     * feature-detection contract as `restart`: the Settings computer page reads
     * `desktopState.endpoints.switch` fresh and draws plain "next start"
     * copy when it is absent. Present only while
     * `src/app/api/shell/switch/route.ts` exists. Contract:
     * `docs/aws-computers/SWITCH-CONTRACT.md`.
     */
    switch: '/api/shell/switch',
    /**
     * GET `?computerId=` = the computer's image update status (read only); POST `{ computerId }` = request the
     * guarded automatic update of a STOPPED AWS computer on an older lower. Same feature-detection contract as
     * `switch`: present only while `src/app/api/shell/computer-update/route.ts` exists. Answer shape:
     * `ComputerUpdateStatus` (`server/lib/compute/owner-image-update.ts`).
     */
    computerUpdate: '/api/shell/computer-update',
    /**
     * POST `{ computerId }` = "Open Claude Code with EZiL": one owner-attested start or renewal of the managed Claude
     * Code panel on an AWS computer (`{ ok, operationId, notAfter }`). Same feature-detection contract as `restart`,
     * and gated like `feedback`: published only while the panel models are configured (`claudePanelModels`), so the
     * Code window draws no action at all otherwise. Present only while
     * `src/app/api/shell/claude-panel-intent/route.ts` exists.
     */
    claudePanelIntent: '/api/shell/claude-panel-intent',
    /**
     * POST `{ computerId, method: 'tools/list' }` or `{ computerId, method: 'tools/call', requestId, name, arguments }`:
     * the shared `ezil-browser-tools/1` Browser tools on the owner's running AWS computer (`{ contract, tools }` or
     * `{ result }`). Gated like `claudePanelIntent`: published only while `shellBrowserToolsEnabled`, so the Browser window
     * draws no tools control otherwise. Present only while `src/app/api/shell/browser-tools/route.ts` exists.
     */
    browserTools: '/api/shell/browser-tools',
} as const;

export interface ShellBootUser {
    id: string;
    /** Supabase can return a user with no email (other identity providers). Never faked. */
    email: string | null;
    /**
     * Display name from the identity provider (`full_name`, then `name`, from
     * Google), trimmed and capped. `null` when the provider gave none — the
     * Account tab then falls back to the email, never to an invented name.
     */
    name: string | null;
    /** How the account signs in (`google`, `email`, …), from Supabase's `app_metadata.provider`. */
    provider: string | null;
    /** ISO 8601 account creation time, or `null` if Supabase did not report one. */
    createdAt: string | null;
}

/** The subset of a Supabase `User` the payload reads. Everything optional: other callers pass less. */
export interface ShellBootUserInput {
    id: string;
    email?: string | null;
    created_at?: string | null;
    user_metadata?: Record<string, unknown> | null;
    app_metadata?: Record<string, unknown> | null;
}

const MAX_NAME_LENGTH = 120;

/** A short, printable string or `null`. Control characters never reach the shell. */
function cleanText(value: unknown, max: number): string | null {
    if (typeof value !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return text ? text.slice(0, max) : null;
}

function isoOrNull(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function toShellBootUser(user: ShellBootUserInput): ShellBootUser {
    const meta = user.user_metadata ?? {};
    return {
        id: user.id,
        email: user.email ?? null,
        name: cleanText(meta.full_name, MAX_NAME_LENGTH) ?? cleanText(meta.name, MAX_NAME_LENGTH),
        provider: cleanText(user.app_metadata?.provider, 32)?.toLowerCase() ?? null,
        createdAt: isoOrNull(user.created_at),
    };
}

export interface ShellBootComputer {
    id: string;
    name: string;
    slot: number;
    /** ISO 8601. */
    createdAt: string;
    /** ISO 8601, or null if never opened. */
    lastOpenedAt: string | null;
    /**
     * True only when THIS boot created the row — i.e. the user's very first
     * computer, one second old. The shell can use it to decide whether an
     * empty workspace is expected (a new computer boots empty — see
     * docs/RUNBOOK.md A2) rather than a sign something was lost.
     */
    isNew: boolean;
}

/**
 * An app the shell may show. This is the SERVER's registry: an entry exists
 * only if the host can actually launch it today. Right now that is exactly
 * one thing — the streamed Linux desktop — and listing anything else would be
 * an icon that does nothing.
 */
export interface ShellBootApp {
    id: string;
    name: string;
    /** Icon key the shell resolves against `/os/icons.js`. */
    icon: string;
    kind: 'desktop';
}

export const SHELL_APPS: readonly ShellBootApp[] = [
    // MODIFIED BY EZIL 2026-08-03: renamed from 'Linux Desktop' to match
    // `shell/ezil/apps/registry.js`'s own entry, which is what the Start menu,
    // taskbar tooltip and app drawer actually render. `registry.resolve()`
    // reads only `served[].id` from this list, never `.name`, so this string
    // reaches no user today — it is corrected because it is the SERVER's
    // declaration of what the app is called, and leaving the two names
    // disagreeing in a public repo is how the next person picks the wrong one.
    { id: 'desktop', name: 'Browser', icon: 'desktop', kind: 'desktop' },
];

export interface ShellDesktopState {
    /** Runtime identity. Hosted payloads remain unchanged; local clients can report their real boundary. */
    provider: 'cloudflare-guacamole' | 'local-vm' | 'native-macos';
    /** Whether the desktop Worker is configured at all. From `cloudflareGuacamole.isConfigured`. */
    configured: boolean;
    /** Whether a signing secret is present. A configured Worker without one will reject every call. */
    hasHmacSecret: boolean;
    /**
     * ALWAYS 'idle' at boot. The page never asks the container anything — see
     * `src/app/os/page.tsx` — so at this instant the server has no observation
     * of whether the desktop is up, and refuses to imply one. The shell moves
     * this along only from real answers to `SHELL_API_ROUTES.desktop`.
     */
    status: 'idle';
    endpoints: Partial<typeof SHELL_API_ROUTES>;
    /** UI switches (`docs/FEEDBACK-CONTROLS-CONTRACT.md` §1). Absent = all off. */
    /**
     * FEEDBACK-DIAG: this server's feedback schema accepts
     * `diagnostics.recentEvents[].reason`/`.correlationId` (and the report bundle and app failures). The shell
     * sends those keys ONLY when it reads the matching capability `true`, because an older server parses
     * `recentEvents` strictly and 400s the whole report on an unexpected key. All three are gated on the
     * feedback feature where this object is built, so they are absent unless feedback is enabled.
     */
    ui?: { floatingControls: boolean; feedbackScreenshots: boolean; feedbackEventDiagnostics?: boolean; feedbackReportBundle?: boolean; feedbackAppFailures?: boolean;
        /** Images one report may carry; absent = one (a server without `screenshots`). Present only with screenshots on. */
        feedbackScreenshotsMax?: number;
        /** Upload-first: on Send the shell PUTs each image, then posts the report with `screenshotRefs`. Present only with screenshots on. */
        feedbackStagedUploads?: boolean };
    /** Present only for the trusted native Mac runtime. No credentials. */
    runtime?: NativeRuntime;
}

export interface ShellBootPayload {
    user: ShellBootUser;
    computer: ShellBootComputer;
    apps: readonly ShellBootApp[];
    desktopState: ShellDesktopState;
    /**
     * Opt-in shell features. ABSENT unless one is on, so a deploy with every
     * feature off serves exactly the payload it did before billing
     * existed (docs/billing/CONTRACT.md §6).
     */
    features?: ShellBootFeatures;
}

export interface ShellBootFeatures {
    /** Settings → Billing tab (`BILLING_TAB_ENABLED=1`). */
    billing?: true;
    /** Progress diagnostics, only in Stripe test mode. */
    devDetails?: true;
}

/** `features` for the current environment, or undefined when none is on. */
export function shellBootFeatures(config: BillingConfig = readBillingConfig()): ShellBootFeatures | undefined {
    const features: ShellBootFeatures = {};
    if (config.tabEnabled) features.billing = true;
    if (stripeMode(config).mode === 'test') features.devDetails = true;
    return Object.keys(features).length ? features : undefined;
}

/** The same payload with no computer — the read-only `GET /api/shell/session` answer. */
export type ShellSessionPayload = Omit<ShellBootPayload, 'computer'> & {
    computer: ShellBootComputer | null;
};

export interface DesktopProviderInfo {
    isConfigured: boolean;
    hasHmacSecret: boolean;
}

export function toShellBootComputer(computer: ShellComputerRecord, isNew: boolean): ShellBootComputer {
    return {
        id: computer.id,
        name: computer.name,
        slot: computer.slot,
        createdAt: computer.createdAt.toISOString(),
        lastOpenedAt: computer.lastOpenedAt?.toISOString() ?? null,
        isNew,
    };
}

export function toShellDesktopState(
    provider: DesktopProviderInfo | null,
    features: ShellFeatures = NO_SHELL_FEATURES,
    panelEnv: ClaudePanelEnv = process.env,
): ShellDesktopState {
    // `feedback` is the one route gated per user: absent unless switched on. `claudePanelIntent` is absent unless the
    // panel models are configured, and `browserTools` unless the staging Browser tools are switched on.
    const panel = claudePanelModels(panelEnv) !== null;
    const tools = shellBrowserToolsEnabled(panelEnv);
    const endpoints = Object.fromEntries(Object.entries(SHELL_API_ROUTES)
        .filter(([key]) => (features.feedback || key !== 'feedback') && (panel || key !== 'claudePanelIntent')
            && (tools || key !== 'browserTools'))) as Partial<typeof SHELL_API_ROUTES>;
    return {
        provider: 'cloudflare-guacamole',
        // A provider lookup that FAILED is reported as not configured, never
        // as configured-and-fine. The shell's honest "not configured" panel is
        // a better answer than a desktop that silently never arrives.
        configured: provider?.isConfigured === true,
        hasHmacSecret: provider?.hasHmacSecret === true,
        status: 'idle',
        endpoints,
        ui: { floatingControls: features.floatingControls, feedbackScreenshots: features.feedbackScreenshots,
            ...(features.feedback ? { feedbackEventDiagnostics: true, feedbackReportBundle: true, feedbackAppFailures: true } : {}),
            ...(features.feedbackScreenshots ? { feedbackScreenshotsMax: FEEDBACK_LIMITS.imagesMax, feedbackStagedUploads: true } : {}) },
    };
}

export function buildShellBootPayload(input: {
    user: ShellBootUserInput;
    computer: ShellComputerRecord;
    isNew: boolean;
    provider: DesktopProviderInfo | null;
    /** Per-user UI switches (`shellFeaturesFor`); distinct from the billing `features` field below. */
    shellFeatures?: ShellFeatures;
}): ShellBootPayload {
    const features = shellBootFeatures();
    return {
        user: toShellBootUser(input.user),
        computer: toShellBootComputer(input.computer, input.isNew),
        apps: SHELL_APPS,
        desktopState: toShellDesktopState(input.provider, input.shellFeatures),
        ...(features ? { features } : {}),
    };
}

/**
 * Serialize the payload for inlining inside a `<script>` element.
 *
 * Escaping `<` is the whole job and it is not optional. An unescaped `<` lets
 * any string that reaches this payload close the script element (`</script>`)
 * or open an HTML comment (`<!--`) and take over the document. The only
 * user-controlled strings here are the computer name and the email address —
 * both of which a user can set — so this is a live injection surface, not a
 * theoretical one. `<` is valid inside a JSON string and parses back to
 * `<`, so the shell sees the original text unchanged.
 *
 * U+2028/U+2029 are legal inside JS string literals since ES2019 and legal
 * JSON either way, but they are escaped too: this string is also embedded in
 * HTML, and cheap belt-and-braces beats a subtle parse failure on an old
 * engine.
 */
export function serializeBootPayload(payload: ShellBootPayload | ShellSessionPayload): string {
    return JSON.stringify(payload)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/** The exact inline script body `/os` emits. Kept here so the escaping above cannot be bypassed. */
export function bootPayloadScript(payload: ShellBootPayload): string {
    return `window.__EZIL_BOOT__=${serializeBootPayload(payload)};`;
}
