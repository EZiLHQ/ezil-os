import {openWithAssignmentConsent, confirmAssignmentFolder, embeddedAssignmentWindow, assignedProject} from '../assignment-video/shell.js';
import { warm as warmComputer } from '../warm.js';
import { ai_trace_collector } from '../ui/ai-traces.js';
import { attachCodeAuthRecovery, resetOriginRecovery } from './code-auth-recovery.js';
import { createGitAccessRenewal } from './code-git-access.js';
import { CLAUDE_PANEL_HINT, CLAUDE_PANEL_LABEL, CLAUDE_PANEL_SHORT, CLAUDE_PANEL_SVG, createClaudePanelAction } from './code-claude-panel.js';
import { selectRuntimeAdapter, watchNativeSurface, editorFailureCopy } from '../native-runtime.js';
// code.js — EZiL-authored. Not Puter code.
//
// The Code window: code-server (VS Code Web), over plain HTTP, in an iframe.
// Sibling of `preview.js` — same sandbox, same bridge MECHANISM (a reverse
// proxy into one container port, gated by a short-lived bootstrap token), a
// different port and a different reason to exist.
//
// ── Why this is its own window, not a mode of the streamed desktop ─────────
// Wave A's container task replaced Electron VS Code (an X11 app inside the
// Neko/WebRTC desktop) with **code-server**, which is an HTTP server on
// `127.0.0.1:8443` — not an X client. `worker/src/sandbox-control.ts`'s
// `neko-switch-app.sh` can only ever raise a WINDOW, and code-server has none
// to raise (`wmctrl -x -l` never lists it); `validate-neko-focus.sh` asserts
// the resulting non-zero exit as CORRECT behaviour, and
// `cloudflare-guacamole-provider.ts`'s `FOCUSABLE_APPS` was narrowed to
// `['chromium']` for exactly this reason (see its doc comment). So "focus
// code inside the stream" is not a smaller version of this feature — it is a
// different, impossible feature. The actual upgrade code-server buys (crisp
// text at any size, real browser text selection/find, no TURN relay, no video
// encode of a terminal) only exists on the OTHER side of that fact: a plain
// HTTP window, exactly like this one, never inside the WebRTC canvas.
//
// ── Where the URL comes from ────────────────────────────────────────────────
// `POST /api/shell/code-preview-url` -> `cloudflareGuacamole.codePreviewUrl`,
// which reuses the SAME `/sandbox/preview` Worker call `previewUrl` and
// `appPreviewUrl` make (idempotent, warm-fast, but able to cold-boot the
// container on the very first call of a session) and reads the Worker's own
// `codePreviewUrl` field — composed, ready to embed — falling back to
// composing one locally only against a Worker deployed before that field
// existed. See `cloudflare-guacamole-provider.ts`'s `codePreviewUrl` doc
// comment for the full three-state contract.
//
// 🔴 Deliberately NOT routed through `shell/ezil/session.js`. That file is
// owned by a sibling task this wave, and adding a `codePreviewUrl` export to
// it would risk exactly the merge collision file ownership exists to
// prevent. This module makes its own POST, mirroring `session.js`'s
// `previewUrl()` shape byte-for-byte (same timeout budget, same error-code
// taxonomy), and reuses `session.confirmFrame` / `session.desktopRunning` /
// `session.payload` UNMODIFIED — those are already-exported, already-generic
// functions; nothing about them is app-preview-specific. See
// `app/src/server/lib/app-preview-frame-honesty.test.ts`'s
// `isOwnDesktopOrigin` suite, which proves the server-side pin those
// functions ultimately rely on already accepts the code-server origin
// (`<CODE_PREVIEW_PORT>-<sandbox>-code.<zone>`) — this file does not need to,
// and must not, reimplement that proof.
//
// ── 🔴 Mint the token per window-open — NEVER reuse an earlier one ─────────
// Identical rule to `preview.js`, for the identical reason: the code-preview
// URL carries a bootstrap token good for FIVE MINUTES
// (`APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS`, reused verbatim for the
// code-server bridge — see `cloudflare-guacamole-provider.ts`). A URL held
// across window-opens, or read from the boot payload, is routinely already
// dead by the time it is used. The protection is the same three structural
// properties `preview.js` documents:
//
//   1. this file never stores a URL in module state;
//   2. it never reads one from `session.payload()` (the server puts none
//      there, deliberately — see `boot-payload.ts`);
//   3. `el_iframe.src` is assigned EXACTLY ONCE per `start_boot()`.
//
// ── 🔴 Frame honesty, inherited — not reinvented ────────────────────────────
// Same contract as `preview.js` and `desktop-window.js`: an iframe `load`
// event fires identically for an HTTP error page and a real one, so this
// window never trusts it. `settle_frame` below is byte-for-byte
// `preview.js`'s `settle_frame`, targeted at the code-preview URL instead of
// the app-preview one. See that file's header for the full account of why
// the gate is the server's and this window only asks — and see
// `app-preview-frame-honesty.test.ts` for BOTH directions proven against a
// real HTTP bridge (a healthy frame confirms; a 500 does not).
//
// ── 🔴 RUNTIME_SHIM must never reach code-server ────────────────────────────
// `worker/src/preview-bridge.ts`'s `handlePreviewProxy` monkey-patches
// `window.WebSocket` (via `RUNTIME_SHIM`) to rewrite Next.js/Vite HMR paths —
// necessary for the app-preview window, instantly fatal to code-server's
// extension host, which uses WebSockets for something that is not HMR at
// all. This file has NOTHING to do to keep that true: the exclusion is
// `target === 'code'`-gated entirely server-side
// (`const injected = target === 'code' ? bodyText : injectRuntimeShim(bodyText);`),
// and this window reaches that target purely by virtue of which bridge host
// `codePreviewUrl` points at. VERIFIED, not assumed: read the source above,
// and ran `worker`'s own suite —
// `preview-bridge.test.ts`'s "NEVER injects RUNTIME_SHIM into an HTML
// response — code-server WebSocket traffic is not HMR" and
// `route-auth.test.ts`'s equivalent both pass. See the wave-b-t7 report for
// the exact commands run.
//
// ── Full view, its strip, and the stopped/reconnecting state ────────────────
// ADDED 2026-10-30 (app-code lane A2). See `docs/APP-CODE-FULL-VIEW.md`.
//   - Full view is the Browser's full-bleed, shared through
//     `../ui/full-view.js`: no taskbar, no head, the window at the viewport.
//     The green button, a title double-click and the head's context menu
//     toggle it (`_ezil_maximise`); "restore" goes back to the bounds the
//     window had. A launch with `ctx.view === 'full'` (the `/app/code` route)
//     opens in it; a launch with no view opens windowed 980x680 unless the
//     user's last explicit choice in this tab was full (`VIEW_STORAGE_KEY`).
//     Never the browser Fullscreen API.
//   - In full view a compact dark strip replaces the head. It holds two
//     things: the control drawer's grab notch, centred, and the small
//     Feedback icon in its top-right corner. The title, Show desktop,
//     Restore window and Close live in the notch's expanded tray (gate G3,
//     2026-10-31; until then a top bar carried its own title and buttons).
//   - The shell never calls a history API from here. Each change of view is
//     announced as `ezil:app-view-changed` for the router to record, and the
//     folder the editor shows as `ezil:app-params-changed` (folder-url-sync:
//     `/app/code?folder=`, a push for each switch made in Code; see the
//     "Folder URL sync" block in `openCodeWindow` and docs/APP-ROUTES.md §5).
//   - When the shell sees the computer go away (a restart/switch transition,
//     or the return-from-away check finding it stopped) the frame is covered
//     by an OS state — "Reconnecting…" or "Computer stopped" — instead of
//     leaving code-server's own reconnect dialog, which this cross-origin
//     shell cannot see, on screen. Coming back re-mints through
//     `start_boot()`, the same path as every other open.
//
// ── A project's repository (lane O2, 2026-10-31) ─────────────────────────────
// A launch with `ctx.project` (`/app/code?project=<uuid>&repo=<uuid>`, parsed
// by `../app-link.js`) asks the SAME mint for that repository:
// `{computerId, intent:'open', project:{projectId, repoId}}`. The server asks
// Universe 2.0 for a Git token, has the Worker clone or fetch the repository into
// the computer, and answers a URL whose `folder=` ends `/projects/<repoId>`; a URL
// without it is refused here rather than shown, because it would open the
// person's own files as if they were the project. `path` is not sent (deferred).
// The window's title becomes the repository's name when the answer carries one
// (`repository.name`, `<namespace>/<name>`); the server never sends the
// Cloudflare Artifacts remote, which names its account, and an Artifacts URL is
// never shown here even if one arrived.
// A relaunch naming a DIFFERENT project re-mints; the same project, or none,
// changes nothing. Refusals get their own copy and are never retried silently
// (`session.js` TERMINAL_ERROR_CODES): `project_not_authorized`,
// `repo_open_unsupported_provider`, and `IDENTITY_REFRESH_REQUIRED` — the
// server holds no EZiL ID token for this session — which sends the tab ONCE
// per project to `/auth/auth0/login?prompt=none&returnUrl=<this project's
// /app/code URL>` (the silent sign-in; Auth0 falls back to an interactive one
// itself). A sessionStorage guard (`IDENTITY_REFRESH_KEY`) makes a second
// refusal show "Sign in again" instead of leaving again, so it cannot loop;
// that panel's Try again clears it. With no project, nothing here changes.

import session, { DESKTOP_BOOT_TIMEOUT_MS } from '../session.js';
import telemetry from '../telemetry.js';
import { failureFields } from '../failure-diagnostics.js';
import { HEARTBEAT_INTERVAL_MS, isPresent, shouldHeartbeat } from '../activity-heartbeat.js';
import { watchRuntimeOnReturn } from '../runtime-recheck.js';
import { watchCodeLifecycle } from './code-lifecycle.js';
import { attachFolderBridge, createFolderNotice, detachFolderBridge, editorDocumentUrl, folderAskFor, forgetFolder, tagFolderMint } from './code-folder.js';
import { register_app_frame } from '../ui/feedback/app-failures.js';
import { register_billing_frame } from '../ui/Settings/billing-recovery.js';
import { browser_owner, create_browser_handoff, launch_browser, link_notice, open_proxy_tab, proxy_fallback_url, register_link_frame } from './code-link-routing.js';
import { computeBootUiState, FRAME_CONFIRM_DEADLINE_MS } from '../boot-phases.js';
import AppSpinner, { computerUpdateMilestone } from '../ui/app-spinner.js';
import { legacyWorkLink } from './legacy-work-link.js';
import { COMPUTER_UPDATE_LABEL, offersComputerSettings, openComputerSettings } from './computer-update-link.js';
import { TRANSITION_EVENT, watchComputerTransition } from '../ui/computer-progress.js';
import attach_app_drawer from '../ui/app-drawer.js';
import { createFullView, is_minimized } from '../ui/full-view.js';
import { appUrl } from '../app-history.js';
import UIWindow from '../../src/UI/UIWindow.js';

const PHASE = 'ezil-os:code';
/**
 * Folder URL sync: how long a Back/Forward waits for the browser to start restoring the editor's own document
 * (the editor says `ezil.code.leaving` at once when it does) before the window moves the editor itself, and how
 * long it then waits for the editor to arrive before the address follows the editor instead.
 */
export const ROUTE_SETTLE_MS = 800;
export const ROUTE_WATCHDOG_MS = 8_000;
/**
 * How long after the editor says it is leaving (its beforeunload) a new document may take to report before the
 * window takes the leave as refused: the person answered "Stay" to the editor's unsaved-work veto. Chromium then
 * keeps the editor but still moves the address (measured), so the address follows the editor back. A document
 * that was only slow reports later and moves the address again.
 */
export const LEAVING_SETTLE_MS = 3_000;

/** A project link's ids, as `../app-link.js` accepts them: lowercase canonical UUIDs. */
const PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * sessionStorage: the silent EZiL ID refresh this tab last made for a project,
 * `{projectId, repoId, at}`, or for an EZiL Git repository opened from its
 * address, `{repoUrl, at}`. Present (and younger than the TTL) for the same
 * project or repository means the refresh already happened and did not help.
 */
export const IDENTITY_REFRESH_KEY = 'ezil-os:code.identity-refresh';
const IDENTITY_REFRESH_TTL_MS = 10 * 60_000;
/** EZiL's own Git gateway: the only repository address whose access the EZiL ID grants. */
const EZIL_GIT_ORIGIN = 'https://github.ezil.work/';
/** Where the silent sign-in starts (`app/src/app/auth/auth0/login/route.ts`). */
const LOGIN_PATH = '/auth/auth0/login';
/** The server's refusals of a project open, as it may spell them, to this window's error codes. */
const PROJECT_REFUSALS = {
    project_not_authorized: 'project_not_authorized',
    IDENTITY_REFRESH_REQUIRED: 'identity_refresh_required',
    repo_open_unsupported_provider: 'repo_open_unsupported_provider',
    // A repository opened from its address (`/app/code?repo=<https URL>`, founder 547ed35a).
    repo_not_found: 'repo_not_found',
    repo_url_invalid: 'repo_url_invalid',
    repo_url_unsupported: 'repo_url_unsupported',
    repo_url_not_enabled: 'repo_url_not_enabled',
    repo_url_moved: 'repo_url_moved',
    repo_url_empty: 'repo_url_empty',
    repo_url_unavailable: 'repo_url_unavailable',
    // A reserved assignment on an AWS computer Universe has not bound to this attempt (`../assignment-video/shell.js`).
    assignment_aws_unverified: 'assignment_aws_unverified',
};
const PROJECT_FAILURE_COPY = {
    project_not_authorized: {
        title: "You don't have access to this project",
        body: "Code can't open this repository because your EZiL ID isn't on this project. If you should have access, ask the project's owner to add you.",
    },
    identity_refresh_required: {
        title: 'Sign in again to open this project',
        body: "Code needs to confirm your EZiL ID before it can open this repository, and that check didn't finish. Choose Try again to sign in.",
    },
    repo_open_unsupported_provider: {
        title: "Projects can't open on this computer yet",
        body: "Opening a project's repository isn't available on this kind of computer yet. Code still opens your own files from the dock.",
    },
    repo_open_failed: {
        title: "Couldn't open this project's repository",
        body: 'Something went wrong while getting the repository onto your computer. Try again in a moment.',
    },
    // The founder's exact words for a repository that is not there (a private one reads the same: nothing is revealed).
    repo_not_found: {
        title: "This repository doesn't exist.",
        body: 'Check the address. A repository opened from a link must be public on GitHub.',
    },
    repo_url_invalid: {
        title: "This isn't a repository address Code can open",
        body: 'Use a GitHub repository address, like https://github.com/owner/name.',
    },
    repo_url_unsupported: {
        title: 'Open this repository from its project',
        body: 'EZiL Git repositories open from their project in Universe for now.',
    },
    repo_url_not_enabled: {
        title: "Code can't open repository addresses here yet",
        body: 'Opening a repository from its address is on EZiL OS staging only for now. Code still opens your own files from the dock.',
    },
    repo_url_moved: {
        title: 'This repository has moved',
        body: 'Open it from its new address.',
    },
    repo_url_empty: {
        title: 'This repository has no files yet',
        body: 'Add a first commit, then open it again.',
    },
    repo_url_unavailable: {
        title: "Couldn't reach this repository",
        body: 'Something went wrong while checking the repository. Try again in a moment.',
    },
    assignment_aws_unverified: {
        title: "Couldn't verify this AWS computer for the assignment",
        body: 'Universe has no matching record of this assignment on this computer. Reopen it from Universe on the computer you started with, or select a Cloudflare computer you own.',
    },
};
/** A repository address as `../app-link.js` accepts it: https only; the server decides what it may name. */
const REPO_URL = /^https:\/\/[^\s?#@\\%]{1,500}$/;

/**
 * `ctx.project` as Code uses it, or null for anything a project link could not have produced: a project's two ids, or
 * (founder 547ed35a) `{repoUrl}`, a repository opened from its address.
 */
function projectOf (value) {
    if ( ! value || typeof value !== 'object' ) return null;
    if ( Object.hasOwn(value, 'repoUrl') ) {
        return typeof value.repoUrl === 'string' && REPO_URL.test(value.repoUrl) && ! Object.hasOwn(value, 'projectId') ? { repoUrl: value.repoUrl } : null;
    }
    const { projectId, repoId, path } = value;
    if ( typeof projectId !== 'string' || ! PROJECT_UUID.test(projectId) ) return null;
    if ( typeof repoId !== 'string' || ! PROJECT_UUID.test(repoId) ) return null;
    return typeof path === 'string' && path !== '' ? { projectId, repoId, path } : { projectId, repoId };
}

/**
 * The project refusal in a mint answer, wherever the server put it: a route
 * error's `error.code` or `error.message` (a tRPC FORBIDDEN/CONFLICT carries
 * the code as its message), or an `{ok:false, errorCode}` answer. Any other
 * `repo_open_*` / `project_repo_*` code is a failed open. Null otherwise.
 */
function projectRefusalOf (data) {
    for ( const value of [data?.error?.code, data?.error?.message, data?.errorCode, data?.error] ) {
        if ( typeof value !== 'string' ) continue;
        if ( Object.hasOwn(PROJECT_REFUSALS, value) ) return PROJECT_REFUSALS[value];
        if ( /^(repo_open|project_repo)_[a-z_]+$/.test(value) ) return 'repo_open_failed';
    }
    return null;
}

/** The repository's display name from a successful project mint, or null. Never the URL itself. */
function repositoryNameOf (data) {
    const repo = data?.repository;
    const name = typeof repo?.name === 'string' ? repo.name.trim() : '';
    if ( name ) return name.slice(0, 200);
    const url = typeof repo?.canonicalURL === 'string' ? repo.canonicalURL : '';
    const m = /^https:\/\/github\.ezil\.work\/([a-z0-9-]+)\/([a-z0-9._-]+)\.git$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Whether a minted Code URL opens THIS repository's folder: exactly one
 * `folder=`, ending `/projects/<repoId>`. One, because the bridge forwards only
 * the first (`worker/src/preview-bridge.ts`), so a second could not be the one
 * code-server opens.
 */
function opensRepository (url, project, data) {
    // A repository opened from its address has no id in the link: the server names it (`repository.id`, a UUID).
    const id = project.repoUrl ? data?.repository?.id : project.repoId;
    if ( typeof id !== 'string' || ! PROJECT_UUID.test(id) ) return false;
    try {
        const folders = new URL(url).searchParams.getAll('folder');
        if (folders.length !== 1) return false;
        if (folders[0].endsWith(`/projects/${id}`)) return true;
        const workspace = data?.repository?.workspaceFolder, checkout = data?.repository?.checkoutFolder;
        const name = project.repoUrl?.split('/').at(-1)?.replace(/\.git$/, '');
        return typeof workspace === 'string' && workspace.endsWith(`/projects/${id}`) && name
            && checkout === workspace+'/'+name && folders[0] === checkout;
    } catch {
        return false;
    }
}

/** This project's `/app/code` URL, plus the page's `computer` (`../app-history.js` PAGE_KEYS) when it has one. */
function projectReturnUrl (project) {
    const params = project.repoUrl ? [['repo', project.repoUrl]] : [['project', project.projectId], ['repo', project.repoId]];
    if ( project.path ) params.push(['path', project.path]);
    try {
        const query = new URLSearchParams(window.location.search);
        const assignment = query.get('assignment');
        if (assignment && query.get('repo') === project.repoUrl && project.repoUrl?.endsWith('-a-'+assignment+'.git')
            && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(assignment))
            params.push(['assignment',assignment]);
        const computers = query.getAll('computer');
        if ( computers.length === 1 ) params.push(['computer', computers[0]]);
    } catch { /* no page computer */ }
    return appUrl('code', params);
}

/**
 * The silent EZiL ID refresh, at most once per project per tab. True when the
 * tab is leaving for it. False when the guard says it already ran for this
 * project, or when sessionStorage is unusable: without a guard there is no
 * proof the next answer would not send the tab away again.
 *
 * A real top-level navigation (Auth0 needs one), made the way `../auth.js`
 * signs out: a hidden same-origin form, here a GET carrying `prompt=none` and
 * the relative `returnUrl` the login route accepts.
 */
function refreshIdentityOnce (project) {
    // A repository opened from its address asks for no EZiL ID (nothing is granted for it): never leave the tab for one.
    // The one exception is EZiL's own Git gateway, whose access is granted by the EZiL ID: once per repository, as a project.
    const gatewayRepo = typeof project.repoUrl === 'string' && project.repoUrl.startsWith(EZIL_GIT_ORIGIN);
    if ( project.repoUrl && ! gatewayRepo ) return false;
    try {
        const seen = JSON.parse(sessionStorage.getItem(IDENTITY_REFRESH_KEY) ?? 'null');
        if ( seen && (gatewayRepo ? seen.repoUrl === project.repoUrl : seen.projectId === project.projectId && seen.repoId === project.repoId)
             && Date.now() - seen.at < IDENTITY_REFRESH_TTL_MS ) return false;
    } catch ( err ) {
        if ( ! (err instanceof SyntaxError) ) return false;
    }
    try {
        sessionStorage.setItem(IDENTITY_REFRESH_KEY, JSON.stringify(gatewayRepo
            ? { repoUrl: project.repoUrl, at: Date.now() }
            : { projectId: project.projectId, repoId: project.repoId, at: Date.now() }));
    } catch {
        return false;
    }
    telemetry.flushNow();
    const form = document.createElement('form');
    form.method = 'GET';
    form.action = LOGIN_PATH;
    form.style.display = 'none';
    for ( const [name, value] of [['prompt', 'none'], ['returnUrl', projectReturnUrl(project)]] ) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
    return true;
}

function forgetIdentityRefresh () {
    try { sessionStorage.removeItem(IDENTITY_REFRESH_KEY); } catch { /* nothing to forget */ }
}

/**
 * sessionStorage: the user's last EXPLICIT view choice for Code in this tab
 * (`'full'` | `'window'`) — written only by a gesture (green button, title
 * double-click, context menu, the drawer's restore, a double-click on the
 * strip), never by a route-driven launch or relaunch. Read only when a launch
 * names no view.
 */
export const VIEW_STORAGE_KEY = 'ezil-os:view.code';
/** Window event announcing a change of view; the router records it (contract item 5). */
export const VIEW_EVENT = 'ezil:app-view-changed';
/** Window event announcing the folder the editor shows, as Code parameters (folder-url-sync); the router writes it. */
export const PARAMS_EVENT = 'ezil:app-params-changed';
/** Window event asking the router to undo the Back/Forward the editor refused to follow (folder-url-sync). */
export const UNDO_EVENT = 'ezil:app-history-undo';
/** How often the "Computer stopped" state asks the cheap status probe whether the computer is back. */
const STOPPED_POLL_MS = 10_000;
/** How often "Reconnecting…" checks that its transition watch has not given up (the watch polls every 5s). */
const TRANSITION_GUARD_MS = 5_000;

function remembered_view () {
    try { return sessionStorage.getItem(VIEW_STORAGE_KEY) === 'full' ? 'full' : 'window'; } catch { return 'window'; }
}
function remember_view (view) {
    try { sessionStorage.setItem(VIEW_STORAGE_KEY, view); } catch { /* the choice still applies to this window */ }
}

const MINIMISE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"'
    + ' stroke-linecap="round" aria-hidden="true"><line x1="6" y1="12" x2="18" y2="12"/></svg>';
const RESTORE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linejoin="round" aria-hidden="true"><rect x="5" y="8" width="11" height="11" rx="1.5"/>'
    + '<path d="M9 8V5.5A.5.5 0 0 1 9.5 5H18.5a.5.5 0 0 1 .5.5V14.5a.5.5 0 0 1-.5.5H16"/></svg>';

/** How often the UI re-derives its phase from elapsed time. */
const TICK_MS = 250;
/** How often the cheap status probe runs. It does NOT wake a container. */
const POLL_MS = 2_000;

/**
 * Probe early without depending on iframe load. With immediate unknown replies,
 * asks fall at 300, 900, 2100, 4000, 5500 and 7000 ms: retain the old late
 * retry window while adding three early opportunities. Requests are serial;
 * the existing handoff deadline also caps slow/in-flight replies.
 * Transport-unknown replies retain the Preview window's schedule. An observed
 * transient backend failure gets a longer recovery budget, under the same deadline.
 */
const FRAME_CONFIRM_DELAYS_MS = [300, 600, 1_200, 1_900, 1_500, 1_500];
const FRAME_CONFIRM_ATTEMPTS = FRAME_CONFIRM_DELAYS_MS.length;
const FRAME_RECOVERY_ATTEMPTS = 12;

/**
 * Round 6 (R3-1/R3-2, live 10-30 05:42-05:44Z): the mint gave up (its existing wake deadline) while the
 * computer was observed RUNNING with nothing opening. The generic `timeout` copy ("Starting your computer is
 * taking longer than it should") is false there: the computer is up and Code did not answer. Same Try again.
 */
const CODE_UNREACHABLE_COPY = {
    title: "Code isn't reachable right now",
    body: "Your computer is running, but Code didn't answer in time. It may still be starting up — try again.",
};

/**
 * Mint a fresh code-server window URL. Mirrors `session.js`'s `previewUrl()`
 * exactly (same request shape, same error-code taxonomy) against
 * `/api/shell/code-preview-url` instead of `/api/shell/preview-url` — see
 * this file's header for why it is not itself a `session.js` export.
 *
 * @param {string} computerId
 * @param {AbortSignal} [signal]
 * @param {{projectId: string, repoId: string}|null} [project] Asked for in the
 *   body when given (lane O2); without it the body is unchanged.
 * @param {string|null} [folder] The folder the address bar names (folder-url-sync): an own-files mint asks for it
 *   instead of the tab's record. Never with a project (whose folder the server fixes).
 * @returns {Promise<{ok: true, url: string, expiresAt?: number, repository?: string|null, repositoryFolder?: string|null}
 *                  | {ok: false, errorCode: string, message?: string}>}
 */
async function mintCodePreviewUrl (computerId, signal, project = null, folder = null, onUpdate, assignment) {
    if ( ! computerId ) {
        return { ok: false, errorCode: 'bad_request', message: 'No computer to preview.' };
    }
    // 🔴 THE WAKE LOOP AND THE ONE RETRY ARE SESSION.JS'S, NOT A COPY. This
    // window's own timeline is the one the regression was measured on
    // (`POST /api/shell/code-preview-url` at 12:40:57, dead at 12:44:05 after
    // 187505ms with `errorCode: unknown`; retry two seconds later resolved in
    // 5460ms). Re-implementing the loop here is how the two surfaces would
    // stop waiting for the same length of time — see `withWakeAndOneRetry`.
    //
    // 🔴 HOTFIX r5 (ACCEPT-11865d06 B6): and it is CANCELLABLE. Every ask runs the
    // server's ensure(), which starts a STOPPED computer; this loop used to keep
    // asking after its window closed (Stop closes it first) and re-provisioned the
    // computer 0.23 s after the stop. `signal` is the window's, aborted on close;
    // Stop also reaches it through `session.cancelComputerOpens`.
    return session.cancellableWake(computerId, 'codePreviewUrl', async (s) => {
        const result = await mintCodePreviewUrlOnce(computerId, s, project, folder, assignment);
        if (!s.aborted && result.computeUpdating === true) onUpdate?.(result.updateMilestone);
        return result;
    }, { signal });
}

/** The request's signal: its timeout and, when given, the loop's cancel. */
function mintSignal (cancel) {
    const timeout = AbortSignal.timeout(DESKTOP_BOOT_TIMEOUT_MS);
    if ( ! cancel ) return timeout;
    return typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, cancel]) : timeout;
}

/** One `POST /api/shell/code-preview-url`. The loop that may call it more than once is above. */
async function mintCodePreviewUrlOnce (computerId, cancel, project, folder = null, assignment) {
    const started = await session.ensureLocalDesktop(computerId);
    if ( ! started.ok ) return started;
    const endpoint = session.payload()?.desktopState?.endpoints?.codePreviewUrl
        ?? '/api/shell/code-preview-url';
    // Per-tab folder continuity: an own-files tab asks for the folder the address bar names (folder-url-sync),
    // else the one its editor last reported (`./code-folder.js`). Either way the server walks it before it opens.
    // A project tab never asks (r32: the server fixes its root), so the project body below is unchanged.
    const folder_ask = ! project && typeof folder === 'string' && folder !== '' ? { v: 1, path: folder }
        : folderAskFor({ userId: session.payload()?.user?.id, computerId, project });

    let res;
    try {
        res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            // Phase B r9 (REVERSE-MOVE-CONTRACT §5.9, opt-in trigger): opening Code is a real open of the computer, and
            // only an ask that says so may start moving a held computer's files. An older server ignores the field.
            // Lane O2: the project rides along only when there is one, as its two ids and nothing else.
            // A repository address rides as `{url}` and nothing else; the server decides what it names.
            body: JSON.stringify(project?.repoUrl ? { computerId, intent: 'open', repository: { url: project.repoUrl }, ...(assignment ? {assignment} : {}) }
                : project ? { computerId, intent: 'open', project: { projectId: project.projectId, repoId: project.repoId } }
                    : { computerId, intent: 'open', ...(folder_ask ? { codeFolder: folder_ask } : {}) }),
            signal: mintSignal(cancel),
        });
    } catch ( err ) {
        // Same distinction session.js's `request()` makes: our own timeout
        // vs. a genuine transport failure vs. the caller's cancel.
        const timed_out = err && err.name === 'TimeoutError';
        if ( ! timed_out && cancel?.aborted ) return { ok: false, errorCode: 'cancelled', message: 'The request was cancelled.' };
        return {
            ok: false,
            errorCode: timed_out ? 'timeout' : 'fetch_failed',
            message: timed_out ? 'The request took too long.' : 'Could not reach the server.',
        };
    }

    let data = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }

    // Lane O2: a refused project open, as an HTTP error or an `ok:false` answer. Read first, so a 403/409 refusal is
    // never flattened into `unknown`.
    const refusal = project ? projectRefusalOf(data) : null;
    if ( refusal ) return { ok: false, errorCode: refusal,
        ...failureFields({ reason: data?.refusalReason, correlationId: data?.correlationId }) };

    if ( ! res.ok ) {
        const code = data?.error?.code;
        // FEEDBACK-DIAG: keep the server's validated `reason`/`correlationId` on every branch.
        const diagnostics = failureFields(data?.error);
        if ( code === 'UNAUTHORIZED' ) return { ok: false, errorCode: 'unauthorized', message: data?.error?.message, ...diagnostics };
        // 🔴 A 502/504 IS A CLASSIFIED FAILURE, NOT AN UNKNOWN ONE. Identical
        // defect, identical treatment, to the one fixed in
        // `session.js#openDesktopOnce` — see the long note there. This route
        // handler is the same `shellErrorResponse` shape, so tRPC's own
        // `BAD_GATEWAY` / `GATEWAY_TIMEOUT` arrives here verbatim in
        // `data.error.code` and used to be flattened to `unknown`, which
        // `classifyFailure` renders with the generic "if it keeps happening,
        // let us know" copy. `fetch_failed` is the `BootErrorCode` that maps to
        // `worker_unreachable` — what actually happened, and something the user
        // can act on. The HTTP status is checked as well as the body code
        // because a gateway can answer 502 with no JSON body at all, in which
        // case `data` is `null` and the body code is the thing that is missing.
        if ( code === 'BAD_GATEWAY' || code === 'GATEWAY_TIMEOUT'
             || res.status === 502 || res.status === 504 ) {
            return { ok: false, errorCode: 'fetch_failed', message: data?.error?.message, ...diagnostics };
        }
        return { ok: false, errorCode: 'unknown', message: data?.error?.message ?? 'Something went wrong.', ...diagnostics };
    }

    if ( data?.ok !== true ) {
        const pending = session.pendingOrRefused(data);
        return pending.errorCode === 'sandbox_starting' && pending.computeProvider === 'aws-ec2' && data?.computeUpdating === true
            ? { ...pending, computeUpdating: true,
                updateMilestone: computerUpdateMilestone(data.computeUpdateStage, data.computeUpdatePercent) } : pending;
    }
    if (assignment?.phase === 'prepare') {
        if (data.codePreviewUrl || data.url || !data.assignmentOpen || !data.repository)
            return {ok:false,errorCode:'assigned_checkout_unverified'};
        return {ok:true,assignmentOpen:data.assignmentOpen,repository:data.repository};
    }
    if ( typeof data.codePreviewUrl !== 'string' || data.codePreviewUrl === '' ) {
        // Reported success with nothing to show. Loud, not silent — same rule
        // `session.js`'s `previewUrl()` follows for `appPreviewUrl`.
        console.error(`[${PHASE}] codePreviewUrl returned ok with no URL`);
        telemetry.capture({
            eventClass: 'contract_violation', site: 'ezil-os:apps/code#mint', code: 'code_preview_url_missing',
        });
        return { ok: false, errorCode: 'unknown' };
    }
    if ( project && ! opensRepository(data.codePreviewUrl, project, data) ) {
        // A server that ignored the project (or answered for another one) would open the person's own files under the
        // project's name. Refused, never shown.
        console.error(`[${PHASE}] the project mint returned a URL that does not open the repository`);
        telemetry.capture({
            eventClass: 'contract_violation', site: 'ezil-os:apps/code#mint', code: 'project_folder_missing',
        });
        return { ok: false, errorCode: 'repo_open_failed' };
    }
    // The iframe gets the minted URL plus `ezil_mint=<id>`: it rides into this mint's FIRST editor document only, which
    // is how the window tells this mint's editor from one the person navigated to (`./code-folder.js`).
    // A project's folder as the server fixed it (opensRepository checked it): the window keeps it out of the address
    // bar, which names a folder only when it is not the one the project link opens anyway.
    const repositoryFolder = project ? new URL(data.codePreviewUrl).searchParams.get('folder') : null;
    const repository = project ? repositoryNameOf(data) : null;
    // Standalone EZiL Git clones have a child named after the repo. Keep the verified parent as the workbench folder.
    const repositoryFocus = project?.repoUrl?.startsWith('https://github.ezil.work/') && repository && repositoryFolder
        ? { name: repository, folder: repositoryFolder } : undefined;
    // A verified assignment preview alone names the server's folder pair to the bridge, and only when this mint opens
    // one of the two (`opensRepository` checked the folder; `./code-folder.js` "Managed checkout").
    const pair = assignment && project?.repoUrl ? data.repository : null;
    const checkout = typeof pair?.workspaceFolder === 'string' && pair.workspaceFolder.endsWith(`/projects/${pair.id}`)
        && pair.checkoutFolder === `${pair.workspaceFolder}/${project.repoUrl.split('/').at(-1).replace(/\.git$/, '')}`
        && [pair.workspaceFolder, pair.checkoutFolder].includes(repositoryFolder)
        ? { workspaceFolder: pair.workspaceFolder, checkoutFolder: pair.checkoutFolder } : undefined;
    const url = tagFolderMint(data.codePreviewUrl, { asked: folder_ask, answer: data.codeFolder, repositoryFocus, checkout });
    return { ok: true, url, expiresAt: data.expiresAt, assignmentOpen: data.assignmentOpen, ...(project ? { repository, repositoryFolder } : {}) };
}

/**
 * Open the Code window.
 *
 * @param {object} ctx
 * @param {object} ctx.payload      `window.__EZIL_BOOT__`
 * @param {object} ctx.computer     `payload.computer`
 * @param {object} ctx.desktopState `payload.desktopState`
 * @param {string} [ctx.icon]       The launching descriptor's icon.
 * @param {string} [ctx.appName]    The launching descriptor's `name` — this
 *   window's TITLE. See the `title` assignment in the body.
 * @param {'full'|'window'} [ctx.view] How to open (the `/app/code` route passes
 *   `'full'`). Absent or anything else: windowed, unless the user's last
 *   explicit choice in this tab was full (`VIEW_STORAGE_KEY`).
 * @param {{projectId: string, repoId: string, path?: string}} [ctx.project]
 *   A project's repository to open (lane O2; see the header). Anything that is
 *   not two lowercase UUIDs is ignored and Code opens as without one.
 * @returns {Promise<HTMLElement|null>}
 */
export async function openCodeWindow (ctx = {}) {
    // `registry.js#launch` hands this in when it opened the trace for THIS
    // app-open (`owns_boot_trace: true` on the `code` descriptor) — see that
    // file's own doc on the flag, and `preview.js`'s identical seam.
    // Defaulted so this function stays callable without a registry launch.
    // `.end()` is idempotent, so calling it from more than one terminal
    // point is safe.
    const trace = ctx.trace ?? { step () {}, end () {} };
    const computer = ctx.computer ?? ctx.payload?.computer ?? null;
    const desktop_state = ctx.desktopState ?? ctx.payload?.desktopState ?? {};
    const nativeSurface = selectRuntimeAdapter(ctx)?.surface('code');
    // MODIFIED BY EZIL 2026-08-08: the APP's name, not the machine's. This was
    // `computer?.name ? \`${computer.name} — Code\` : 'Code'`, which titled the
    // window "Computer — Code" for a computer named "Computer". See
    // `desktop-window.js`'s matching block for the full reasoning — all three
    // app windows are titled the same way, from `ctx.appName`, and carry the
    // machine in the head's tooltip instead.
    const title = ctx.appName || 'Code';
    const title_tooltip = computer?.name ? `${title} — ${computer.name}` : title;
    /**
     * Lane O2: the project this window opens, read by every mint (`start_boot`), replaced only by a relaunch that
     * names a different one. A local editor has no computer to put a repository in, so it never takes one.
     */
    let project = nativeSurface ? null : projectOf(ctx.project);

    if ( ! computer?.id ) {
        console.error(`[${PHASE}] refusing to open: the boot payload carries no computer`);
        telemetry.capture({
            eventClass: 'contract_violation', site: 'ezil-os:apps/code#open', code: 'no_computer_in_payload',
        });
        return null;
    }

    /**
     * A launch that names no project and no folder (the dock, the launcher), in a document that still holds the
     * assignment its Universe work page framed here because that assignment's Code window was closed: this window
     * opens the same assigned repository again (`../assignment-video/shell.js` `assignedProject`). Every other
     * document, and every launch that names its own project or folder, is untouched.
     */
    if ( ! nativeSurface && ! project && ctx.project == null && typeof ctx.folder !== 'string' && ! ctx.folderRejected )
        project = projectOf(assignedProject({ computerId: computer.id, actor: () => session.payload()?.user?.id }));

    /**
     * An assignment framed by its own Universe work page (`../assignment-video/shell.js`): a working desktop inside
     * that page. Its Code window opens as an ordinary window and keeps minimise; expand and restore stay the person's.
     */
    const embedded_assignment = embeddedAssignmentWindow(project);
    // The frame is whatever size Universe gives it: the window opens inside it, above the dock, never cut off by either.
    const framed_box = (() => {
        if ( ! embedded_assignment ) return null;
        const desk_w = window.innerWidth, desk_h = window.innerHeight - (window.toolbar_height || 0) - (window.taskbar_height || 0);
        const width = Math.max(320, Math.min(980, desk_w - 24)), height = Math.max(240, Math.min(680, desk_h - 24));
        return { width, height, left: `${Math.max(0, Math.round((desk_w - width) / 2))}px`,
            top: `${(window.toolbar_height || 0) + Math.max(0, Math.round((desk_h - height) / 2))}px` };
    })();
    const el_window = await UIWindow({
        title,
        // The machine, on hover. See the `title` assignment above.
        title_tooltip,
        app: 'code',
        icon: ctx.icon,
        // 🔴 Same reasoning as `preview.js`: navigated exactly once, after a
        // freshly minted URL is confirmed. See the header.
        iframe_url: 'about:blank',
        is_fullpage: false,
        // An editor wants more room than the app-preview default — this is
        // the one number in this file with no contract behind it, unlike the
        // timeouts/tokens above; resize freely if it reads wrong on screen.
        // It is also the WINDOWED size: full view (below) is entered after
        // creation, so leaving it restores this box (or wherever the user
        // moved it), never a guess.
        width: 980,
        height: 680,
        ...(framed_box ?? {}),
        is_resizable: true,
        show_maximize_button: true,
        stay_on_top: false,
        single_instance: true,
        show_in_taskbar: true,
        is_droppable: false,
        window_class: 'ezil-code-window',
        selectable_body: false,
        // A framed shell drops minimise (`UIWindow.js`); this one window asks for it by name.
        minimize_when_embedded: embedded_assignment,
    });

    if ( ! el_window ) {
        console.error(`[${PHASE}] UIWindow returned nothing`);
        telemetry.capture({
            eventClass: 'window_error', site: 'ezil-os:apps/code#open', code: 'uiwindow_returned_nothing',
        });
        return null;
    }

    const el_body = el_window.querySelector('.window-body');
    const el_iframe = el_window.querySelector('.window-app-iframe');
    // Trusted shell-only context for a future app Report problem entry; never read from a message.
    const appContext = Object.freeze({ computerId: computer.id, appSession: crypto.randomUUID(), traceId: trace.id });
    el_window.ezilFeedbackAppContext = appContext;
    let unregister_app_failures = () => {};
    let trace_registration = { dispose() {}, bindNonce() {} };
    let unregister_billing = () => {};
    let unregister_links = () => {};
    let unregister_auth_recovery = () => {};
    if ( getComputedStyle(el_body).position === 'static' ) el_body.style.position = 'relative';
    const show_link_notice = link_notice(el_body);
    // A clicked localhost link opens in THIS computer's Browser; Code is then minimised as Show desktop does
    // (`full_view` is read at click time), never closed and its frame never re-pointed.
    const hand_off_link = create_browser_handoff({
        computer, focus: session.focusAppAnswer, refuse: show_link_notice,
        browserOwner: () => browser_owner(document),
        launchBrowser: () => launch_browser(ctx, computer),
        minimiseCode: () => {
            if ( disposed ) return;
            el_window._ezil_preserve_frame_viewport?.();
            full_view.minimise();
        },
        // No native hand-off for this computer (focus_unsupported): Code's own /proxy/<port>/ tab, as before the bridge.
        openFallback: (url, origin) => {
            const href = proxy_fallback_url(origin, url);
            return href !== null && open_proxy_tab(window, href);
        },
    });

    let tick_timer = null;
    let poll_timer = null;
    let attempt = 0;
    let running_signal;
    let disposed = false;
    let assignmentGate;
    let assignmentGeneration=0;
    /** An embedded assignment is preparing: this window's own loader is the one surface until its gate releases the editor. */
    let gate_loading = false;
    /** The confirmed frame's reveal, held while that gate still parks the editor (`park(false)` runs it). */
    let gate_reveal = null;
    const lifecycleOwner = session.payload()?.user?.id;
    const lifecycle = nativeSurface ? null : watchCodeLifecycle({
        scope: { userId: lifecycleOwner, computerId: computer.id }, iframe: el_iframe,
        current: () => !disposed && session.payload()?.user?.id === lifecycleOwner,
    });
    let git_access = null;
    let git_access_notice = null;
    /** The current attempt's mint loop: aborted by the next attempt and by close (hotfix r5). */
    let mint_ctl = null;
    /** RETRY-118: the failure on screen, for an explicit user Retry only (`session.userRetry`). */
    let last_failure = null;
    /** Stable per window, so `session.userRetry` reopens THIS window exactly once. */
    const reopen_after_retry = () => { if ( ! disposed ) void start_boot(); };
    let stop_monitor = () => {};
    let stop_confirmation = () => {};
    /** Per-tab folder continuity: this window's notice band (`./code-folder.js`), replaced at each bind. */
    let folder_notice = null;

    // ── Folder URL sync (folder-url-sync, 2026-11-05; docs/APP-ROUTES.md §5 "Code's folder") ──────────────
    // The address bar names the folder the editor shows (`/app/code?folder=<path>`), each folder switch made in
    // Code gets its own history entry, and Back/Forward bring the folder back with the address. A folder named
    // by an address is only ever opened through a mint (the server walks it); the window navigates its editor
    // directly only to a folder that editor has already shown.
    /** The folder this window wants: an own-files link's, then whatever its editor shows. A mint asks for it. */
    let wanted_folder = nativeSurface || typeof ctx.folder !== 'string' ? null : ctx.folder;
    /** A link `folder` the address-bar parser refused (`../app-link.js` parseFolder), said once at the first bind. */
    let link_folder_problem = nativeSurface || ! ctx.folderRejected ? null
        : ctx.folderRejected === 'with_repository' ? 'with_repository' : 'link_invalid';
    /** The folder the server opened this window's project at (its mint URL's `folder`), never named in the address. */
    let repository_folder = null;
    let assignment_open;
    /** What the editor shows, from its last report: `{kind: 'folder', path, base?}`, `{kind: 'empty'}`, `{kind: 'unsupported'}`. */
    let editor_root = null;
    /** Every folder this window's editor has shown (walked by a mint, or opened by the person in Code). */
    const opened_roots = new Set();
    /** A navigation of the editor is under way (its own switch, or the browser restoring it): start none. */
    let editor_moving = false;
    let route_timer = null;
    let leaving_timer = null;
    const inside = (path, root) => typeof root === 'string' && (path === root || path.startsWith(`${root}/`));
    /**
     * The Code parameters for what the editor shows. Own files: `folder`. A project's folder, or any folder inside
     * its checkout: the project's own keys alone, exactly what `../app-link.js` reads back (a folder beside a
     * project is refused there until the server can confine it to the checkout, so it is never written either).
     * Outside the checkout the person is in their own files: `folder` alone.
     */
    const params_for = (root) => {
        const own = project?.repoUrl ? { repo: project.repoUrl }
            : project ? { project: project.projectId, repo: project.repoId, ...(project.path ? { path: project.path } : {}) } : {};
        if ( root?.kind !== 'folder' ) return own;
        if ( ! project ) return { folder: root.path };
        return repository_folder && ! inside(root.path, repository_folder) ? { folder: root.path } : own;
    };
    /** Say what the editor shows to the address bar (`../app-history.js` owns it): 'push' adds an entry, 'replace' rewrites this one. */
    const announce_root = (mode, root) => {
        if ( disposed || nativeSurface ) return;
        window.dispatchEvent(new CustomEvent(PARAMS_EVENT, { detail: { appId: 'code', params: params_for(root), mode } }));
    };
    const on_root = (root, { fallback }) => {
        editor_root = root;
        editor_moving = false;
        clearTimeout(leaving_timer); leaving_timer = null;
        if ( root.kind === 'folder' ) opened_roots.add(root.path);
        // A mint that asked for a folder and opened another: the notice says so, and the address keeps the asked
        // folder, so a reload or Try again asks the server for it again.
        if ( fallback ) return;
        if ( ! project ) wanted_folder = root.kind === 'folder' ? root.path : null;
        announce_root('replace', root);
    };
    // The editor is about to switch folder itself: its entry first, then the editor replaces its document in it.
    const on_open = (next) => {
        editor_moving = true;
        clearTimeout(route_timer); route_timer = null;
        if ( ! project ) wanted_folder = next.kind === 'folder' ? next.path : null;
        announce_root('push', next);
    };
    const on_leaving = () => {
        lifecycle?.record('frame_leaving');
        editor_moving = true;
        clearTimeout(route_timer); route_timer = null;
        clearTimeout(leaving_timer);
        // No new document reported in time: the leave was refused ("Stay" on the unsaved-work veto), so the editor
        // still shows what it showed. A Back/Forward that asked for it is undone (`../app-history.js`); anything
        // else, the address goes back to saying what the editor shows.
        leaving_timer = setTimeout(() => {
            leaving_timer = null;
            if ( disposed || ! editor_moving ) return;
            editor_moving = false;
            const detail = { appId: 'code', handled: false };
            window.dispatchEvent(new CustomEvent(UNDO_EVENT, { detail }));
            if ( ! detail.handled && editor_root ) announce_root('replace', editor_root);
        }, LEAVING_SETTLE_MS);
    };
    /**
     * A Back/Forward landed on an entry naming `folder`. The browser restores the editor's own document for every
     * entry a switch in Code was filed under (`on_open`), so first give it a moment to start (`ezil.code.leaving`).
     * Only if the editor does not move, and only to a folder it has already shown, navigate it there in place, so
     * its own beforeunload (code-server's unsaved-work veto) still runs. Anything else is never opened from an
     * address: the address follows the editor instead.
     */
    const follow_route = (folder) => {
        clearTimeout(route_timer); route_timer = null;
        if ( disposed || nativeSurface || typeof folder !== 'string' ) return;
        if ( editor_root?.kind === 'folder' && editor_root.path === folder ) return;
        route_timer = setTimeout(() => {
            route_timer = null;
            if ( disposed || editor_moving || (editor_root?.kind === 'folder' && editor_root.path === folder) ) return;
            const target = opened_roots.has(folder) && editor_root?.base
                ? editorDocumentUrl(el_iframe.src, { kind: 'folder', path: folder, base: editor_root.base }) : null;
            if ( target ) {
                editor_moving = true;
                try {
                    el_iframe.contentWindow.location.replace(target);
                    // A veto the person answered "Stay" to leaves the editor where it was: the address follows it.
                    route_timer = setTimeout(() => {
                        route_timer = null;
                        if ( disposed || ! editor_moving ) return;
                        editor_moving = false;
                        if ( editor_root ) announce_root('replace', editor_root);
                    }, ROUTE_WATCHDOG_MS);
                    return;
                } catch {
                    editor_moving = false;
                }
            }
            if ( editor_root ) announce_root('replace', editor_root);
        }, ROUTE_SETTLE_MS);
    };
    /**
     * Round 6 (R3-1/R3-2): this attempt's last computer.progress answer. A hidden tab or a failed poll
     * clears the spinner's live answer, so the mint's give-up decides from this one, never from that alone.
     */
    let last_progress = null;
    /** The mint's timeout give-up while it is on screen with the generic copy (no running answer yet). */
    let generic_timeout = null;
    /** A timeout give-up over a computer last seen running with nothing opening is Code's, not the computer's. */
    const code_timeout = failed => last_progress?.connect === true ? { ...failed, copy: CODE_UNREACHABLE_COPY } : failed;

    const stop_timers = () => {
        stop_confirmation(); stop_confirmation = () => {};
        stop_monitor(); stop_monitor = () => {};
        clearInterval(tick_timer); tick_timer = null;
        clearInterval(poll_timer); poll_timer = null;
    };

    let updating = false;
    let updateMilestone = null;
    const nativeFailureCopy = nativeSurface ? editorFailureCopy() : undefined;
    const progress = AppSpinner({ computerId: nativeSurface ? undefined : computer.id, label: 'Opening Code…', icon: ctx.icon, isMigrating: () => session.isComputeMigrating(computer.id),
        isLaunching: () => session.isComputeLaunching(computer.id),
        isUpdating: () => updating, getUpdateMilestone: () => updateMilestone,
        // Round 6 (seam C): the first Code open after the computer starts waits for its config to apply.
        isPreparing: () => session.isComputePreparing(computer.id),
        onRetry: () => {
            // "Sign in again": the person's own click may make one more silent refresh (lane O2).
            if ( last_failure?.errorCode === 'identity_refresh_required' ) forgetIdentityRefresh();
            void session.userRetry(computer.id, last_failure, reopen_after_retry);
        }, failureCopy: nativeFailureCopy,
        // "View computer status" (and [Open Settings → Computer] on an update refusal): Settings → Computer in this
        // desktop, while this window's computer is the current one.
        onViewStatus: nativeSurface ? undefined : () => { void openComputerSettings(ctx, computer).catch(() => {}); },
        onProgressChange: () => {
            const seen = progress.computerProgress();
            if ( ! seen ) return;
            last_progress = seen;
            // A give-up painted before any running answer (tab hidden, polls failing) takes Code's words once one arrives.
            if ( generic_timeout && seen.connect === true ) { progress.render(code_timeout(generic_timeout)); generic_timeout = null; }
        } });
    el_body.appendChild(progress.el);

    // ── the "editor is not reachable" panel ──────────────────────────────
    //
    // 🔴 REWRITTEN 2026-08-22, and the old copy was WRONG IN THE FIELD. It
    // read "This computer's code editor hasn't been turned on for this
    // deployment", with no Retry, on the reasoning that "the next attempt
    // fails identically until the deployment changes".
    //
    // That reasoning does not hold, because `code_preview_unavailable` is not
    // a statement about configuration. All three of its producers
    // (`cloudflare-guacamole.ts`) are RUNTIME conditions: the code-preview
    // port could not be exposed, the Worker reports it is not exposed, or the
    // origin could not be derived. Every one of them is true of a container
    // whose code-server has just crashed or is still coming up, and every one
    // of them can stop being true a second later.
    //
    // A user hit exactly this: they installed an extension, the editor died,
    // and on refresh the OS told them the editor had never been turned on for
    // their deployment. That is a false statement about their account
    // presented as a settled fact, and it sent them looking for a
    // configuration problem that did not exist.
    //
    // So the copy now says only what is actually known — the editor is not
    // reachable right now — and there IS a Retry, because the most common
    // cause is transient.
    const el_unavailable = document.createElement('div');
    // Styles live in `ezil-shell.css`, NOT inline: an inline `display` beats
    // the UA's `[hidden] { display: none }`, so `hidden = true` below would
    // hide nothing and this panel would paint over a working iframe forever.
    el_unavailable.className = 'ezil-code-unavailable';
    el_unavailable.hidden = true;
    el_unavailable.innerHTML = `
        <div style="font-size:15px;font-weight:600;">Code isn't reachable right now</div>
        <div style="font-size:13px;max-width:34em;opacity:0.75;">
            The code editor on this computer isn't answering. It may still be
            starting up, or it may have stopped — installing an extension can
            restart it. The full desktop keeps running in its own window.
        </div>`;
    // A real Retry. `start_boot` re-mints from scratch and is already
    // re-entrant (`my_attempt !== attempt` guards every await in it), which is
    // the same contract `AppSpinner`'s own onRetry relies on.
    const el_retry = document.createElement('button');
    el_retry.type = 'button';
    el_retry.className = 'ezil-code-unavailable-retry';
    el_retry.textContent = 'Try again';
    el_retry.addEventListener('click', () => { void start_boot(); });
    el_unavailable.appendChild(el_retry);
    el_body.appendChild(el_unavailable);

    // ── the "Reconnecting…" / "Computer stopped" state (lane A2) ─────────
    // An OS-level cover over the frame for the moments the shell KNOWS the
    // computer needs checking or is not there: a restart/switch transition, or the
    // return-from-away check finding it stopped. Without it the frame keeps
    // code-server's own "Attempting to reconnect" dialog, which lives inside
    // the cross-origin iframe where this shell can neither see nor replace it.
    // Retired by `show_panel()`, i.e. by every `start_boot()`. Styled in
    // `ezil-shell.css` and hidden with `hidden` — no inline `display`, for the
    // reason documented on `el_unavailable` above.
    //
    // "Start computer" is `start_boot()` on an explicit click: the same mint
    // (`mintCodePreviewUrl` -> `session.cancellableWake`, which the server's
    // ensure() uses to start a stopped computer, and which Stop can cancel via
    // `session.cancelComputerOpens`) that "Try again" already runs. Nothing
    // here starts a computer on its own.
    const el_state = document.createElement('div');
    el_state.className = 'ezil-code-state';
    el_state.hidden = true;
    el_state.setAttribute('role', 'status');
    el_state.setAttribute('aria-live', 'polite');
    const el_state_title = document.createElement('div');
    el_state_title.className = 'ezil-code-state-title';
    const el_state_body = document.createElement('div');
    el_state_body.className = 'ezil-code-state-body';
    const el_state_start = document.createElement('button');
    el_state_start.type = 'button';
    el_state_start.className = 'ezil-code-state-start';
    el_state_start.textContent = 'Start computer';
    let return_probe_retry = null;
    el_state_start.addEventListener('click', () => {
        if (el_state.dataset.state === 'unknown') return_probe_retry?.();
        else if (el_state.dataset.state === 'stopped') void start_boot();
    });
    el_state.append(el_state_title, el_state_body, el_state_start);
    el_body.appendChild(el_state);

    const STATE_COPY = {
        checking: ['Checking computer…', 'Checking whether your computer is still running.'],
        unknown: ['Could not check computer', 'Try checking again. Your files are safe.'],
        reconnecting: ['Reconnecting…', 'Your computer is restarting or switching configuration. Code reopens here when it is back. Your files are safe.'],
        stopped: ['Computer stopped', "Your computer isn't running, so Code can't reach it. Your files are safe."],
    };
    /** The cheap status probe while "Computer stopped" is up: never wakes anything. */
    let stopped_timer = null;
    let stopped_asking = false;
    const hide_state = () => {
        clearInterval(stopped_timer); stopped_timer = null;
        el_state.hidden = true;
        delete el_state.dataset.state;
        return_probe_retry = null;
        el_iframe.inert = assignmentGate?.locked() === true;
        if (!el_iframe.inert) el_iframe.removeAttribute('aria-hidden');
    };
    const show_state = (kind) => {
        if ( disposed ) return;
        hide_state();
        [el_state_title.textContent, el_state_body.textContent] = STATE_COPY[kind];
        el_state.dataset.state = kind;
        el_state_start.hidden = kind !== 'stopped' && kind !== 'unknown';
        el_state_start.textContent = kind === 'unknown' ? 'Retry' : 'Start computer';
        el_state.hidden = false;
        el_iframe.inert = true;
        el_iframe.setAttribute('aria-hidden', 'true');
        if ( kind !== 'stopped' ) return;
        // Back to running by any other route (the Browser opened it, another
        // tab started it): re-mint the same Code URL through `start_boot()`.
        // Only the cheap probe, only while the tab is visible.
        stopped_timer = setInterval(async () => {
            if ( disposed || stopped_asking || document.visibilityState !== 'visible' ) return;
            stopped_asking = true;
            try {
                const running = await session.desktopRunning(computer.id);
                if ( ! disposed && el_state.dataset.state === 'stopped' && running === true ) void start_boot();
            } finally {
                stopped_asking = false;
            }
        }, STOPPED_POLL_MS);
    };

    const show_panel = () => { hide_state(); progress.el.hidden = false; el_unavailable.hidden = true; };
    const show_unavailable = () => { hide_state(); progress.el.hidden = true; el_unavailable.hidden = false; };

    async function start_boot () {
        const assignment = assignmentGate?.access();
        if (assignmentGate && !assignment) return;
        gate_reveal = null;
        last_failure = null;
        last_progress = null; generic_timeout = null;
        if ( disposed ) return;
        git_access?.reset();
        repository_folder = null;
        assignment_open = undefined;
        const my_attempt = ++attempt;
        stop_timers();
        show_panel();
        running_signal = undefined;
        updating = false;
        updateMilestone = null;

        if ( desktop_state.configured !== true ) {
            console.warn(`[${PHASE}] no desktop provider is configured`);
            progress.render(computeBootUiState({ requestStatus: 'not_configured', elapsedMs: 0 }));
            // Terminal: no provider means no mint will ever be attempted.
            // `'skipped'`, not `'error'` — an honest, known deployment
            // state, not a failure this boot attempted and lost.
            trace.step('not_configured');
            trace.end('skipped');
            return;
        }

        const t0 = performance.now();
        const paint = () => {
            if ( disposed || my_attempt !== attempt ) return;
            progress.render(computeBootUiState({
                requestStatus: 'pending',
                elapsedMs: performance.now() - t0,
                confirmedGuacamoleRunning: running_signal,
            }));
        };
        paint();
        tick_timer = setInterval(paint, TICK_MS);

        if (!nativeSurface) poll_timer = setInterval(async () => {
            if ( disposed || my_attempt !== attempt ) return;
            const running = await session.desktopRunning(computer.id);
            if ( disposed || my_attempt !== attempt ) return;
            if ( running === true ) {
                running_signal = true;
                clearInterval(poll_timer); poll_timer = null;
                paint();
            }
        }, POLL_MS);

        // 🔴 THE MINT. Exactly once per genuine window-open — see the file
        // header for the three structural properties this depends on.
        console.info(`[${PHASE}] minting a code-preview URL for computer ${computer.id} (budget ${DESKTOP_BOOT_TIMEOUT_MS}ms)`);
        mint_ctl?.abort();
        mint_ctl = new AbortController();
        const asked = project;
        const res = await (nativeSurface ? nativeSurface.open(ctx.previewPort)
            : mintCodePreviewUrl(computer.id, mint_ctl.signal, asked, wanted_folder, milestone => {
                if (my_attempt !== attempt) return;
                updating = true;
                // A transient wake response or an older milestone must not reset this open's progress.
                if (milestone && (!updateMilestone || milestone.percent > updateMilestone.percent)) updateMilestone = milestone;
            }, assignment));

        if ( disposed || my_attempt !== attempt ) return;
        updating = false;
        updateMilestone = null;
        stop_timers();

        if ( ! res.ok ) {
            last_failure = res;
            if (nativeFailureCopy) Object.assign(nativeFailureCopy, editorFailureCopy(res.errorCode));
            // `code_preview_unavailable` is the one code that means "this
            // deployment/container cannot serve code-server at all" — the
            // honest "not available" panel, not a failure to retry. Mirrors
            // `preview.js`'s `app_preview_unavailable` handling exactly.
            if ( res.errorCode === 'code_preview_unavailable' ) {
                console.warn(`[${PHASE}] this computer cannot serve code-server: ${res.errorCode}`);
                // FEEDBACK-DIAG: the server's reason and log-line id, for a feedback report.
                session.captureUnavailable('ezil-os:apps/code#mint', res);
                show_unavailable();
                // Terminal: an honest, known "this deployment does not
                // support it" state, not a failure this boot attempted and
                // lost.
                trace.step('mint_unavailable');
                trace.end('skipped');
                return;
            }
            if ( asked && Object.hasOwn(PROJECT_FAILURE_COPY, res.errorCode) ) {
                // Lane O2: the project could not be opened. Its own words, never the root folder in its place.
                if ( res.errorCode === 'identity_refresh_required' && refreshIdentityOnce(asked) ) {
                    // The tab is leaving for the silent sign-in; the opening panel stays up until it does.
                    console.info(`[${PHASE}] the server holds no EZiL ID for this project open; refreshing it once`);
                    trace.step('identity_refresh');
                    trace.end('skipped');
                    return;
                }
                console.warn(`[${PHASE}] the project could not be opened: ${res.errorCode}`);
                telemetry.capture({ eventClass: 'api_failure', site: 'ezil-os:apps/code#project', code: res.errorCode,
                    reason: res.reason, serverCorrelationId: res.correlationId });
                progress.render({
                    ...computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: res.errorCode }),
                    copy: PROJECT_FAILURE_COPY[res.errorCode],
                    // Staging AWS refusing a legacy two-id bookmark: also offer Universe's page for that link.
                    link: legacyWorkLink({ origin: globalThis.location?.origin, errorCode: res.errorCode, project: asked }),
                });
                trace.step('project_refused');
                trace.end(res.errorCode === 'repo_open_failed' ? 'error' : 'skipped');
                return;
            }
            console.error(`[${PHASE}] code-preview mint failed after ${Math.round(performance.now() - t0)}ms: ${res.errorCode}`);
            telemetry.capture({
                eventClass: 'api_failure', site: 'ezil-os:apps/code#mint', code: res.errorCode,
                durationMs: performance.now() - t0,
                // FEEDBACK-DIAG: into the local mirror only (`diagnostics.js`).
                reason: res.reason, serverCorrelationId: res.correlationId,
            });
            const failed = computeBootUiState({
                requestStatus: 'error',
                elapsedMs: performance.now() - t0,
                errorCode: res.errorCode,
            });
            // A give-up over a computer last seen running (and opening nothing) is Code's, not the computer's.
            const timed_out = failed.kind === 'failed' && failed.reason === 'timeout';
            const shown = timed_out ? code_timeout(failed) : failed;
            generic_timeout = timed_out && ! shown.copy ? failed : null;
            // A computer that needs an update: Settings → Computer, in this desktop, says whether that update can run now.
            const update_view = ! nativeSurface && offersComputerSettings(shown.reason) && session.currentComputer()?.id === computer.id;
            progress.render(update_view ? { ...shown, view: true, viewLabel: COMPUTER_UPDATE_LABEL } : shown);
            // Terminal: the mint failed for real.
            trace.step('mint_error');
            trace.end('error');
            return;
        }

        // 🔴 DEGRADE HONESTLY, still — belt-and-braces over `mintCodePreviewUrl`
        // already refusing to report `ok` without a URL.
        const code_preview_url = res.url;
        if ( typeof code_preview_url !== 'string' || code_preview_url === '' ) {
            console.warn(`[${PHASE}] code-preview-url returned ok with no URL; code-server is not available`);
            show_unavailable();
            // Terminal, and `'error'` rather than `'skipped'`:
            // `mintCodePreviewUrl` violating its own "never `ok` without a
            // URL" contract, not an honest "not configured" answer.
            trace.step('mint_url_missing');
            trace.end('error');
            return;
        }

        console.info(`[${PHASE}] mint resolved in ${Math.round(performance.now() - t0)}ms`);
        trace.step('mint_ok');
        repository_folder = asked ? (res.repositoryFolder ?? null) : null;
        assignment_open = res.assignmentOpen;
        if ( asked ) {
            // Lane O2: the repository is open, so a later refresh may happen again; the window is named after it.
            forgetIdentityRefresh();
            set_title(res.repository || title);
        }

        // 🔴 THE HANDOFF IS NOT A VERDICT. This used to pass
        // `frameConfirmed: false`, which `computeBootUiState` read as "asked
        // and refuted" and rendered as the terminal "Your desktop isn't
        // answering" panel — over a window that was working. Nobody had asked
        // anything yet: `settle_frame` below is what asks, and measured, it
        // answers about six seconds later. The flag is now OMITTED, which is
        // the input that means "no observation exists", and the panel shows
        // the `connecting` phase until there is one. The boot still ends on
        // its own: `FRAME_CONFIRM_DEADLINE_MS` is measured from `t_handoff`.
        // The open answered with a URL: a real signal, so the one bar takes the
        // opening-app floor (never 100 before the frame is confirmed).
        progress.stamp('url_received');
        const t_handoff = performance.now();
        const paint_handoff = () => {
            if ( disposed || my_attempt !== attempt ) return;
            progress.render(computeBootUiState({
                requestStatus: 'success',
                elapsedMs: performance.now() - t_handoff,
            }));
        };
        paint_handoff();
        tick_timer = setInterval(paint_handoff, TICK_MS);

        unregister_app_failures();
        trace_registration.dispose();
        unregister_billing();
        unregister_links();
        unregister_auth_recovery();
        if (!nativeSurface) unregister_auth_recovery = attachCodeAuthRecovery({
            iframe: el_iframe, frameUrl: code_preview_url,
            current: () => !disposed && my_attempt === attempt,
            desktopRunning: () => session.desktopRunning(computer.id),
            onStopped: () => show_state('stopped'),
            onUnknown: (retry) => { show_state('unknown'); return_probe_retry = retry; },
            onAction: lifecycle?.record,
            // S13: the editor document says the computer's origin is not up (the Worker's 502 recovery page,
            // never raw JSON). A running computer gets ONE automatic reopen through the mint, whose own wake
            // clock waits for the origin truthfully; a second such document inside the guard window becomes
            // "Code isn't reachable right now", whose Try again is this same reopen.
            reopen: () => { void start_boot(); },
            // Terminal for this attempt: a confirmation still in flight must not hide the panel again.
            onUnreachable: () => { stop_timers(); show_unavailable(); },
        });
        lifecycle?.record('frame_navigation');
        el_iframe.src = code_preview_url;
        // Bind at mint handoff, before confirmation, so startup failures can answer the hello too.
        // The folder bridge below binds the same frame after the server confirms it.
        if (!nativeSurface) trace_registration = ai_trace_collector.register(el_iframe, { origin: new URL(code_preview_url).origin });
        if (!nativeSurface) unregister_app_failures = register_app_frame(el_iframe, {
            origin: new URL(code_preview_url).origin, ...appContext, app: 'code',
            onDiagnosticNonce: nonce => trace_registration.bindNonce(nonce),
            onTerminalFailure: event => telemetry.capture(event),
        });
        // Code asks this desktop for its billing dialogs (a credit refusal, a plan-locked model): Settings → Billing.
        if (!nativeSurface) unregister_billing = register_billing_frame(el_iframe, {
            origin: new URL(code_preview_url).origin, open: ctx.openBilling,
        });
        // A clicked localhost link opens in this computer's Browser; others get a notice, no tab.
        if (!nativeSurface) unregister_links = register_link_frame(el_iframe, {
            origin: new URL(code_preview_url).origin, computerId: computer.id, refuse: show_link_notice, open: hand_off_link,
        });
        trace.step('frame_nav');
        settle_frame(my_attempt);
    }

    /** Confirm Code's HTTP route, recovering transient startup failures before the deadline. */
    function settle_frame (my_attempt) {
        let settled = false;
        let in_flight = false;
        let asks = 0;
        let recovering = false;
        let needs_reload = false;
        let awaiting_reload = false;
        let probe_timer = null;
        let deadline_timer = null;
        // The last answer, so a failure (including the deadline) names the hop that answered.
        let last_observation = null;
        const frame_url = el_iframe.src;
        const stale = () => settled || disposed || my_attempt !== attempt;
        stop_confirmation = () => {
            settled = true;
            clearTimeout(probe_timer);
            clearTimeout(deadline_timer);
            el_iframe.removeEventListener('load', on_load);
        };

        const finish = (seen) => {
            if ( stale() ) return;
            settled = true;
            // Either way the handoff clock has done its job — stop repainting
            // it before writing a settled state, or the next tick overwrites
            // the answer with the progress panel again.
            stop_timers();

            if ( seen === true ) {
                lifecycle?.record('frame_confirmed');
                // The real ready signal concludes this open on the one surface (bar to 100), so a
                // later start_boot (restart, switch, reboot) is a fresh open with its own clock.
                const reveal = () => {
                    progress.render(computeBootUiState({ requestStatus: 'success', elapsedMs: 0, frameConfirmed: true }));
                    progress.el.hidden = true;
                    el_unavailable.hidden = true;
                };
                // An embedded assignment's editor is still parked by its gate (the verified folder, then Universe's
                // answer): the loader stays as it is until that gate releases the editor, so nothing blank is shown.
                if ( gate_loading ) gate_reveal = reveal; else reveal();
                stop_monitor = watchNativeSurface(nativeSurface, reason => {
                    if (disposed || my_attempt !== attempt) return;
                    if (nativeFailureCopy) Object.assign(nativeFailureCopy, editorFailureCopy(reason || 'editor_connection_lost'));
                    show_panel();
                    progress.render(computeBootUiState({ requestStatus: 'success', elapsedMs: 0, frameConfirmed: false }));
                });
                // Per-tab folder continuity: bind THIS frame's editor (origin + source + per-hello nonce + mint id).
                if ( ! nativeSurface ) {
                    const bind = { userId: session.payload()?.user?.id, computerId: computer.id, project };
                    folder_notice?.close();
                    folder_notice = createFolderNotice(el_body, {
                        retry: () => { void start_boot(); },
                        forget: (refused_path) => {
                            forgetFolder(bind);
                            // Project tabs retain their repository binding; own-files tabs forget the refused ask.
                            if ( ! project ) {
                                const displayed = editor_root?.kind === 'folder' && editor_root.path !== refused_path
                                    ? editor_root : null;
                                wanted_folder = displayed?.path ?? null;
                                announce_root('replace', displayed);
                            }
                        },
                    });
                    // The signed assignment preparation alone asks the editor for its mounted workbench: there the
                    // folder echo below (the document's address) names the verified document but proves no editor,
                    // and the gate goes on to `editor-ready` only on `onWorkbench`. Every other window asks nothing.
                    const prep_gate = assignmentGate?.requiresWorkbench?.() === true ? assignmentGate : null;
                    attachFolderBridge({
                        iframe: el_iframe, frameUrl: frame_url, bind, notice: folder_notice,
                        workbench: prep_gate !== null,
                        onWorkbench: (root) => {
                            if ( prep_gate !== assignmentGate ) return;
                            confirmAssignmentFolder(project, assignment_open, el_iframe, frame_url, root.path, true);
                        },
                        // S13: only a GENUINE workbench document ends the unavailable-origin episode (one automatic
                        // reopen per episode): the bridge hears a root only from this frame's window, at the minted
                        // origin, answering this binding's hello nonce with this mint's id. The server's HTTP
                        // confirmation above is not that (the 502 recovery page installs no bridge), so a probe that
                        // answers while the frame still shows that page cannot re-arm the automatic reopen.
                        onRoot: (root, how) => {
                            resetOriginRecovery();
                            if (how.mintDriven && !how.fallback && root.kind === 'folder' && (root.path === repository_folder || assignmentGate)) {
                                confirmAssignmentFolder(project, assignment_open, el_iframe, frame_url, root.path);
                                assignment_open = undefined;
                            }
                            on_root(root, how);
                        },
                        onOpen: on_open, onLeaving: on_leaving,
                    });
                    if ( link_folder_problem ) { folder_notice.fallback(link_folder_problem, null); link_folder_problem = null; }
                }
                console.info(`[${PHASE}] code frame confirmed by the server`);
                // Terminal: a confirmed frame IS the whole verdict for this
                // window — there is no separate display gate here.
                trace.step('confirm_ok');
                trace.end('ok');
                return;
            }

            const reason = last_observation?.reason;
            const status = last_observation?.status;
            // The console line keeps its exact text (browser suites allow-list it); the
            // reason and origin status travel in the telemetry attrs below.
            console.error(`[${PHASE}] the code frame is not answering (confirmFrame -> ${String(seen)})`);
            // `status` is only ever the ORIGIN's (the probe's `data.status`); our own route's
            // refusal is `reason: 'route_refused'` with no status.
            telemetry.capture({
                eventClass: 'display_failure', site: 'ezil-os:apps/code#confirmFrame', code: 'frame_not_answering',
                attrs: { seen: String(seen), ...(reason ? { reason } : {}), ...(Number.isInteger(status) ? { status } : {}) },
            });
            show_panel();
            // A terminal refusal or an exhausted confirmation/recovery budget.
            progress.render(computeBootUiState({
                requestStatus: 'success',
                elapsedMs: 0,
                frameConfirmed: false,
            }));
            // Terminal: the frame never confirmed.
            trace.step('confirm_error');
            trace.end('error');
        };

        const ask = async () => {
            if ( stale() || in_flight || awaiting_reload ) return;
            clearTimeout(probe_timer);
            in_flight = true;
            asks++;
            // Keep the exported trace short enough to retain confirm_ok.
            if ( asks === 1 ) trace.step('confirm_ask');
            // Keep the authenticated server/native gate. A load event cannot
            // prove readiness, and HTTP confirmation is not an editor-ready
            // message: the hosted frame exposes no such signal to this shell.
            const observation = nativeSurface
                ? { confirmed: await nativeSurface.confirm(), retryable: false }
                : await session.observeFrame(computer.id, frame_url, 'code');
            const seen = observation.confirmed;
            in_flight = false;
            if ( stale() ) return;
            last_observation = observation;
            // Never apply a positive verdict to a replaced frame URL.
            if ( el_iframe.src !== frame_url ) { last_observation = { reason: 'frame_replaced' }; finish(false); return; }
            if ( observation.retryable ) {
                recovering = true;
                needs_reload = true;
            }
            const max_asks = recovering ? FRAME_RECOVERY_ATTEMPTS : FRAME_CONFIRM_ATTEMPTS;
            if ( seen === true && needs_reload ) {
                // The iframe may still contain the earlier 502 document. Replace
                // it only after the backend answers, then wait for that navigation
                // and a fresh authenticated probe. Neither load nor health alone
                // can reveal the old error page. Reloads share the fixed ask cap.
                if ( asks >= max_asks ) { finish(undefined); return; }
                needs_reload = false;
                awaiting_reload = true;
                lifecycle?.record('frame_recovery');
                el_iframe.src = frame_url;
                trace.step('frame_recover');
                return;
            }
            if ( (seen === undefined || observation.retryable) && asks < max_asks ) {
                const delay = recovering ? Math.min(500 * 2 ** (asks - 1), 5_000) : FRAME_CONFIRM_DELAYS_MS[asks];
                probe_timer = setTimeout(() => { void ask(); }, delay);
                return;
            }
            if ( seen === undefined ) console.warn(`[${PHASE}] gave up confirming the code frame after ${asks} tries`);
            finish(seen);
        };
        const on_load = () => {
            trace.step('frame_load');
            // Load can accelerate the first probe, but must not race an
            // in-flight request or defeat the retry spacing/count bound.
            if ( awaiting_reload ) {
                awaiting_reload = false;
                void ask();
            } else if ( asks === 0 ) void ask();
        };
        el_iframe.addEventListener('load', on_load);
        probe_timer = setTimeout(() => { void ask(); }, FRAME_CONFIRM_DELAYS_MS[0]);
        deadline_timer = setTimeout(() => {
            trace.step('confirm_timeout');
            finish(undefined);
        }, FRAME_CONFIRM_DEADLINE_MS);
    }

    // ── Presence heartbeat: activity belongs to the COMPUTER ─────────────────
    // Until 2026-10-04 only the desktop window reported presence, so someone
    // working only in Code was idle-stopped after `IDLE_STOP_MS` and the editor
    // fell onto 410 STALE_PREVIEW_URL. Same rule as `desktop-window.js`
    // (`activity-heartbeat.js`): beat while visible and present, stop when the
    // tab is hidden or nobody is there; never seeded from open time, so it can
    // never keep an abandoned computer alive. Hosted only: a local editor has
    // no container to keep warm.
    let last_present_at = null;
    let was_present = false;
    const sample_presence = () => {
        const present = isPresent({
            visibilityState: document.visibilityState,
            hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : undefined,
        });
        if ( present || was_present ) last_present_at = performance.now();
        was_present = present;
        if ( present ) void git_access?.tick();
    };
    const heartbeat_tick = () => {
        if ( disposed ) return;
        sample_presence();
        const lastPresenceAgoMs = last_present_at === null ? NaN : performance.now() - last_present_at;
        if ( ! shouldHeartbeat({ visible: document.visibilityState === 'visible', lastPresenceAgoMs }) ) return;
        void session.reportActivity(computer.id, Math.round(lastPresenceAgoMs));
    };
    const heartbeat_timer = nativeSurface || ! computer?.id ? null : setInterval(heartbeat_tick, HEARTBEAT_INTERVAL_MS);
    if ( heartbeat_timer !== null ) {
        window.addEventListener('focus', sample_presence);
        window.addEventListener('blur', sample_presence);
        document.addEventListener('visibilitychange', sample_presence);
        sample_presence();
    }
    // Git's short-lived capability is renewed only while this repository's editor is active.
    // The authenticated endpoint refuses a stopped computer or an absent checkout; it cannot wake or clone one.
    git_access = nativeSurface ? null : createGitAccessRenewal({
        target: () => repository_folder && project?.repoUrl?.startsWith(EZIL_GIT_ORIGIN)
            ? { computerId: computer.id, repoUrl: project.repoUrl } : null,
        eligible: () => ! disposed && el_state.hidden && progress.el.hidden && shouldHeartbeat({
            visible: document.visibilityState === 'visible',
            lastPresenceAgoMs: last_present_at === null ? NaN : performance.now() - last_present_at,
        }),
        notice: text => {
            git_access_notice?.remove(); git_access_notice = null;
            if ( ! text || disposed ) return;
            const notice = document.createElement('div');
            notice.className = 'ezil-code-git-access-notice';
            notice.setAttribute('role', 'status');
            notice.setAttribute('aria-live', 'polite');
            notice.textContent = text;
            el_body.appendChild(notice);
            git_access_notice = notice;
        },
    });
    // "Open Claude Code with EZiL" (`./code-claude-panel.js`): the owner's deliberate start or renewal of the managed
    // Claude Code panel, drawn only while the server publishes its route and only for a computer's editor. The head
    // carries it while windowed; the drawer's tray carries it in full view (the head is hidden there).
    const claude_panel_endpoint = nativeSurface ? null : desktop_state.endpoints?.claudePanelIntent;
    let claude_panel_notice = null;
    let claude_panel_notice_timer = null;
    let el_claude_panel_btn = null;
    const show_claude_panel_notice = (message) => {
        clearTimeout(claude_panel_notice_timer);
        claude_panel_notice?.remove(); claude_panel_notice = null;
        if ( ! message || disposed ) return;
        const notice = document.createElement('div');
        notice.className = 'ezil-code-claude-panel-notice';
        notice.dataset.tone = message.tone;
        notice.setAttribute('role', message.tone === 'error' ? 'alert' : 'status');
        const text = document.createElement('span');
        text.className = 'ezil-code-claude-panel-notice-text';
        text.textContent = message.text;
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'ezil-code-claude-panel-notice-dismiss';
        dismiss.textContent = 'Dismiss';
        dismiss.addEventListener('click', () => show_claude_panel_notice(null));
        notice.append(text, dismiss);
        el_body.appendChild(notice);
        claude_panel_notice = notice;
        if ( message.tone === 'on' ) claude_panel_notice_timer = setTimeout(() => show_claude_panel_notice(null), 30_000);
    };
    const claude_panel = typeof claude_panel_endpoint === 'string' && claude_panel_endpoint.startsWith('/api/shell/')
        ? createClaudePanelAction({
            endpoint: claude_panel_endpoint, computerId: computer.id, notice: show_claude_panel_notice,
            report: event => telemetry.capture(event),
            busy: (on) => {
                if ( ! el_claude_panel_btn ) return;
                el_claude_panel_btn.disabled = on;
                el_claude_panel_btn.setAttribute('aria-busy', String(on));
                el_claude_panel_btn.textContent = on ? 'Starting…' : CLAUDE_PANEL_SHORT;
            },
        })
        : null;
    const el_window_head = claude_panel ? el_window.querySelector(':scope > .window-head') : null;
    if ( el_window_head ) {
        el_claude_panel_btn = document.createElement('button');
        el_claude_panel_btn.type = 'button';
        el_claude_panel_btn.className = 'ezil-code-claude-panel-btn';
        el_claude_panel_btn.textContent = CLAUDE_PANEL_SHORT;
        el_claude_panel_btn.setAttribute('aria-label', CLAUDE_PANEL_LABEL);
        el_claude_panel_btn.title = `${CLAUDE_PANEL_LABEL}. ${CLAUDE_PANEL_HINT}`;
        // A double-click on the head toggles the window's size; on this button it is two clicks, nothing else.
        el_claude_panel_btn.addEventListener('dblclick', (e) => { e.stopPropagation(); });
        el_claude_panel_btn.addEventListener('click', (e) => { e.stopPropagation(); void claude_panel.open(); });
        el_window_head.appendChild(el_claude_panel_btn);
    }
    // Back after an absence long enough for an idle-stop: re-check before the
    // stale frame is used (`../runtime-recheck.js`).
    //
    // MODIFIED 2026-10-30 (lane A2): a computer found STOPPED is no longer
    // started again by THIS window just because the tab regained focus. It
    // used to `start_boot()` here, and that mint's ensure() starts a stopped
    // computer — including one its owner stopped from another tab or device.
    // Now the frame is covered by "Computer stopped" with an explicit Start,
    // and the state re-mints on its own as soon as the computer is running
    // again (see `show_state`). This is Code's rule only: the Browser window's
    // own return check (`desktop-window.js`, unchanged) still `start_boot()`s,
    // so with the Browser open the computer still starts on return and this
    // cover then re-mints by itself. Pending owner sign-off
    // (docs/APP-CODE-FULL-VIEW.md §4); the revert is `void start_boot()` here.
    const stop_runtime_recheck = heartbeat_timer === null ? null : watchRuntimeOnReturn({
        computerId: computer.id,
        isLive: () => !! el_iframe.getAttribute('src'),
        reboot: () => { lifecycle?.record('runtime_stopped'); show_state('stopped'); },
        desktopRunning: (id) => session.desktopRunning(id),
        retryUnknownMs: 1000,
        generation: () => `${session.payload()?.user?.id ?? ''}:${attempt}`,
        onCheckState: (state, retry) => {
            if (disposed) return;
            if (state === 'running') {
                // Status alone does not verify the existing frame URL or its runtime generation.
                if (['checking', 'unknown'].includes(el_state.dataset.state)) hide_state();
            } else if (el_state.dataset.state !== 'reconnecting') {
                // A return check cannot retire an in-progress restart/switch cover.
                lifecycle?.record(state === 'checking' ? 'runtime_return_check' : 'runtime_unknown');
                show_state(state);
                return_probe_retry = retry;
            }
        },
    });

    // A completed desktop restart restarts code-server too on an AWS host, and
    // the open frame then shows "Cannot reconnect". Re-mint for the same
    // computer (live 2026-10-22). Its Settings → Troubleshoot sender was
    // removed on 2026-10-30 (lane A2); the listener stays for any caller of the
    // kept `session.restartDesktop`.
    const on_restarted = (e) => { if ( ! disposed && e?.detail?.computerId === computer.id ) void start_boot(); };
    // A switch or a computer restart replaces the machine; re-mint once the server settles it (round 3).
    // While it is in flight the frame is covered by "Reconnecting…" (lane A2).
    let transition_watch = null;
    /**
     * 🔴 The watch can also end WITHOUT settling: `watchComputerTransition`
     * gives up after its poll budget (~16 min) and never calls `onSettled`.
     * Without this the opaque "Reconnecting…" cover would then stay up for
     * good with nothing to press. So once the watch is no longer active and
     * nothing re-minted, the cover becomes "Computer stopped": its Start, and
     * its own probe that re-mints as soon as the computer is running.
     */
    let transition_guard = null;
    const on_transition = (e) => {
        if ( disposed || nativeSurface || e?.detail?.computerId !== computer.id || transition_watch?.active() ) return;
        transition_watch = watchComputerTransition({
            computerId: computer.id, element: el_window,
            transitionId: typeof e.detail.transitionId === 'string' ? e.detail.transitionId : null,
            onSettled: () => {
                transition_watch = null;
                clearInterval(transition_guard); transition_guard = null;
                if ( ! disposed ) void start_boot();
            },
        });
        show_state('reconnecting');
        clearInterval(transition_guard);
        transition_guard = setInterval(() => {
            if ( disposed || transition_watch?.active() ) return;
            clearInterval(transition_guard); transition_guard = null;
            transition_watch = null;
            if ( el_state.dataset.state === 'reconnecting' ) show_state('stopped');
        }, TRANSITION_GUARD_MS);
    };

    // ── full view and its strip (lane A2; gate G3) ───────────────────────
    // The mechanism is `../ui/full-view.js`, shared with the Browser. What is
    // Code's own: the view is a TOGGLE (the Browser's expand only enters), it
    // is chosen at launch (`ctx.view`, else the remembered choice), and the
    // chrome full view hides is replaced by a compact strip whose only
    // controls are the drawer's centred grab notch and the Feedback icon.
    // Visual values are provisional — see `docs/APP-CODE-FULL-VIEW.md` §3.
    const full_view = createFullView(el_window);

    // Dock transitions resize the outer window, but those intermediate sizes must
    // never reach the editor's pane layout. Freeze the frame's real layout box,
    // including during the full-view chrome change, and release it on restore.
    let frame_box = null;
    let restore_timer = null;
    function preserve_frame_viewport () {
        clearTimeout(restore_timer);
        if ( frame_box || ! el_iframe.clientWidth || ! el_iframe.clientHeight ) return;
        const measured = getComputedStyle(el_iframe);
        const { width, height } = measured;
        frame_box = { width: el_iframe.style.width, height: el_iframe.style.height };
        Object.assign(el_iframe.style, { width, height });
    }
    if ( ! nativeSurface ) el_window._ezil_preserve_frame_viewport = preserve_frame_viewport;

    // The control drawer: the Browser's tray, centred in the strip as the
    // Browser's is. Its expanded tray carries the title and every window
    // action. "Show desktop" is the one minimise: until G3 the top bar also
    // had a "Minimise" that called the same `full_view.minimise()`.
    // Hidden while windowed (`.ezil-full-view-host:not(.ezil-fullbleed)`).
    const drawer = attach_app_drawer(el_window, {
        title,
        icon: ctx.icon,
        flash_on_attach: false,
        actions: [
            { id: 'minimize', label: 'Show desktop', svg: MINIMISE_SVG, onClick: () => {
                el_window._ezil_preserve_frame_viewport?.();
                full_view.minimise();
            } },
            { id: 'restore', label: 'Restore window', svg: RESTORE_SVG, onClick: () => { set_view('window', { remember: true }); } },
            ...(claude_panel ? [{ id: 'claude-panel', label: CLAUDE_PANEL_LABEL, svg: CLAUDE_PANEL_SVG,
                onClick: () => { void claude_panel.open(); } }] : []),
        ],
    });

    // The strip itself: an empty, presentational band (the window's own dark
    // background shows through it) that keeps the head's two mouse gestures.
    // Nothing in it is focusable or announced; the notch is the controls.
    const el_bar = document.createElement('div');
    el_bar.className = 'ezil-full-view-bar';
    el_bar.setAttribute('aria-hidden', 'true');
    // Double-clicking the strip is the head's double-click: back to a window.
    el_bar.addEventListener('dblclick', () => { set_view('window', { remember: true }); });
    // Pressing the strip activates the window, as pressing a head would (the
    // iframe only takes pointer events in an active window). Same latch as the
    // drawer's: `pointerdown` then its synthesized `mousedown` focus once.
    let bar_press_pending = false;
    el_bar.addEventListener('pointerdown', () => { bar_press_pending = true; setTimeout(() => $(el_window).focusWindow(), 0); });
    el_bar.addEventListener('mousedown', () => {
        if ( bar_press_pending ) { bar_press_pending = false; return; }
        setTimeout(() => $(el_window).focusWindow(), 0);
    });
    // DOM order is tab order: the drawer (its toggle, then the tray's
    // buttons), then the editor. The strip has nothing to focus.
    el_window.insertBefore(el_bar, el_body);
    if ( drawer ) el_window.insertBefore(drawer, el_bar);
    if ( ! drawer ) {
        // 🔴 Full view hides the taskbar and the head: no drawer, no entry.
        // The window keeps upstream's maximise (no hook is installed below).
        console.error(`[${PHASE}] control drawer did not attach — Code will stay windowed`);
        telemetry.capture({ eventClass: 'window_error', site: 'ezil-os:apps/code#drawer', code: 'drawer_attach_failed' });
        full_view.forbid();
    }

    /**
     * The window's title everywhere it is shown — the head and the drawer's
     * tray — as TEXT (`textContent`), never markup. A project open names its
     * repository here (lane O2). Empty input falls back to the app's name.
     */
    const set_title = (text) => {
        const t = String(text ?? '').trim() || title;
        const el_head_title = el_window.querySelector(':scope > .window-head .window-head-title');
        if ( el_head_title ) el_head_title.textContent = t;
        const el_drawer_title = drawer?.querySelector('.dashboard-app-drawer-title');
        if ( el_drawer_title ) el_drawer_title.textContent = t;
    };
    set_title(title);
    el_window._ezil_set_title = set_title;

    /** The view the router was last told about. The open itself is not announced. */
    let view_now = 'window';
    const current_view = () => (full_view.allowed && full_view.wants ? 'full' : 'window');
    // Read by the router (`../app-history.js`) each time it writes an entry
    // for this window: the view NOW, from the full-view state, not the last
    // one announced. 'full' while minimised from full view (it still wants it).
    el_window._ezil_view = current_view;
    /**
     * Apply a view. `remember` only for a user's gesture. Announces
     * `ezil:app-view-changed` when the view actually changes — never at open:
     * the router launches, THEN pushes its entry, and an event fired inside
     * the launch would be recorded on the entry being left.
     */
    function set_view (view, { remember = false } = {}) {
        if ( disposed ) return;
        if ( view === 'full' ) full_view.enter(); else full_view.exit();
        // The framed assignment's view is its own: the choice remembered for standalone Code is never written from it.
        if ( remember && ! embedded_assignment ) remember_view(view);
        const next = current_view();
        if ( next === view_now ) return;
        view_now = next;
        window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: { appId: 'code', view: next } }));
    }

    if ( full_view.allowed ) {
        // The green button, a head double-click and the head's context-menu
        // Maximize all reach `scale_window`, which hands the whole job to this.
        el_window._ezil_maximise = () => {
            set_view(full_view.is_full() ? 'window' : 'full', { remember: true });
        };
    }
    // Deliberately NO `_ezil_minimise` hook (the Browser has one). Its only
    // callers, the head's minimise button and the head's context menu
    // (`minimize_window`, UIWindow.js), are hidden whenever this window is in
    // full view, so they can only ever minimise a WINDOWED Code — which
    // upstream's `hideWindow()` already does exactly. In full view the
    // drawer's Show desktop calls `full_view.minimise()` itself.
    // `seam-minimise-browser-test.mjs` pins one provider of that hook.
    /**
     * Single-instance relaunch (contract item 4): the registry calls this on the
     * existing window, after `showWindow()`, with the launch's ctx. `ctx.view`
     * is read, only `'full'` / `'window'`, and not remembered. `ctx.project`
     * (lane O2): a valid project with other ids than this window's re-mints
     * for it, under the app's name until its repository answers; the same
     * project (a new `path` is kept, not re-minted) or none changes nothing.
     * `ctx.folder` (folder-url-sync): a route naming a folder the editor does not
     * show is followed (`follow_route`). Every other key and value is ignored.
     */
    el_window._ezil_relaunch = (relaunch_ctx) => {
        const view = relaunch_ctx?.view;
        if ( view === 'full' || view === 'window' ) set_view(view);
        const next = nativeSurface ? null : projectOf(relaunch_ctx?.project);
        if ( ! next ) {
            if ( relaunch_ctx && typeof relaunch_ctx.folder === 'string' ) follow_route(relaunch_ctx.folder);
            return;
        }
        const same = project && (project.repoUrl || next.repoUrl ? project.repoUrl === next.repoUrl
            : project.projectId === next.projectId && project.repoId === next.repoId);
        project = next;
        if ( same ) return;
        set_title(title);
        launchWithConsent();
    };
    // Back from the taskbar: full view again if still wanted, else the
    // windowed bounds a minimise-from-full left stashed. After `showWindow`'s
    // 0.2s geometry transition, as the Browser does, and re-checked then.
    function restore_frame_viewport () {
        clearTimeout(restore_timer);
        restore_timer = setTimeout(() => {
            if ( disposed || is_minimized(el_window) ) return;
            if ( full_view.wants ) full_view.enter(); else full_view.settle();
            if ( frame_box ) {
                Object.assign(el_iframe.style, frame_box);
                frame_box = null;
            }
        }, 220);
    }
    // Hosted restores come from showWindow so even an immediate hide/show pair
    // releases the frame. Native Code keeps its existing minimized-state observer.
    if ( ! nativeSurface ) el_window._ezil_restore_frame_viewport = restore_frame_viewport;
    const restore_observer = nativeSurface ? full_view.watch_restore(restore_frame_viewport) : null;

    // The framed assignment opens windowed (head, minimise, dock) whatever the route's default or the remembered choice.
    const launch_view = embedded_assignment ? 'window' : ctx.view === 'full' || ctx.view === 'window' ? ctx.view : remembered_view();
    if ( launch_view === 'full' ) full_view.enter();
    view_now = current_view();

    /**
     * `window_closed` (only the window's own close, `on_before_exit`): an assignment framed by its Universe work page
     * belongs to the document, so its gate only lets go of THIS window's hooks (`detach`) and the capture, its receipt
     * and its clocks go on; the next Code window takes it back. Every other gate, and every other way here (the shell
     * rebuilding), closes as before.
     */
    const dispose = (window_closed) => {
        progress.dispose();
        if (disposed) return;
        lifecycle?.stop();
        disposed = true;
        if ( window_closed === true && assignmentGate?.detach ) assignmentGate.detach();
        else void assignmentGate?.close();
        git_access?.dispose();
        git_access_notice?.remove(); git_access_notice = null;
        claude_panel?.dispose();
        clearTimeout(claude_panel_notice_timer);
        claude_panel_notice?.remove(); claude_panel_notice = null;
        hide_state();
        restore_observer?.disconnect();
        clearTimeout(restore_timer);
        // A closed window stops asking: no ask after close can reach ensure() (hotfix r5).
        mint_ctl?.abort();
        window.removeEventListener('ezil:desktop-restarted', on_restarted);
        window.removeEventListener(TRANSITION_EVENT, on_transition);
        transition_watch?.stop();
        clearInterval(transition_guard);
        nativeSurface?.dispose();
        stop_timers();
        clearTimeout(route_timer); route_timer = null;
        clearTimeout(leaving_timer); leaving_timer = null;
        detachFolderBridge(el_iframe);
        unregister_auth_recovery();
        unregister_app_failures();
        trace_registration.dispose();
        unregister_billing();
        unregister_links();
        folder_notice?.close();
        stop_runtime_recheck?.();
        if ( heartbeat_timer !== null ) {
            clearInterval(heartbeat_timer);
            window.removeEventListener('focus', sample_presence);
            window.removeEventListener('blur', sample_presence);
            document.removeEventListener('visibilitychange', sample_presence);
        }
        window.removeEventListener('ezil:teardown', dispose);
        // The window can close mid-boot before any terminal point above ever
        // fires. Without this the trace would sit open until `registry.js`'s
        // bounded fallback finally closes it as `'unknown'`. `'skipped'`:
        // abandoned, not failed and not completed. No-op if a terminal point
        // already ended it (`trace.step`/`trace.end` are idempotent).
        trace.step('disposed');
        trace.end('skipped');
    };

    el_window.on_before_exit = async () => {
        // Closing from full view while the Browser is still full-bleed must
        // not put the taskbar over it (`full-view.js#prepare_close`).
        full_view.prepare_close();
        dispose(true);
        return true;
    };
    window.addEventListener('ezil:teardown', dispose);
    window.addEventListener('ezil:desktop-restarted', on_restarted);
    window.addEventListener(TRANSITION_EVENT, on_transition);

    function launchWithConsent() {
        const generation=++assignmentGeneration;
        const requestedProject=project;
        const stillHere=()=>!disposed && generation===assignmentGeneration;
        void assignmentGate?.close();
        assignmentGate = null;
        assignmentGate = openWithAssignmentConsent({project:requestedProject, computerId:computer.id, actor:()=>session.payload()?.user?.id,
            body:el_body,
            // `loading` (the embedded gate only): the workspace is preparing, and this window's own loader is what shows.
            park(locked, loading) {
                if(!stillHere())return;
                el_body.classList.toggle('ezil-assignment-work-locked',locked);
                el_iframe.inert = locked;
                if (locked) {
                    if (document.activeElement === el_iframe) el_iframe.blur();
                    el_iframe.setAttribute('aria-hidden','true');
                } else el_iframe.removeAttribute('aria-hidden');
                gate_loading = locked && loading === true;
                // The embedded gate's state, for a verification lane: preparing (this window's loader), held (the
                // gate's own message) or open (the editor). The standalone gate passes no `loading` and sets nothing.
                if (loading !== undefined) el_body.dataset.ezilAssignmentWork = ! locked ? 'open' : gate_loading ? 'preparing' : 'held';
                const reveal = gate_reveal; gate_reveal = null;
                if (!locked) { reveal?.(); return; }
                // No open in flight and no computer state to say: the neutral loader, never a concluded, failed or
                // hidden one. An open in flight keeps painting its own progress on the same surface.
                if (gate_loading && tick_timer === null && el_state.hidden) {
                    progress.el.hidden = false; el_unavailable.hidden = true;
                    progress.waiting();
                }
            },
            // The ordinary warm of this window's own computer, under the Browser icon's own rules (`../boot.js`
            // `maybe_warm_desktop`, `../warm.js`: one per computer, never one its owner stopped, and the server boots
            // no held computer for a warm). It opens no editor and no checkout, and its answer is not used here.
            wake() {
                if (!stillHere() || nativeSurface || desktop_state.provider === 'native-macos' || desktop_state.configured !== true
                    || !session.payload()?.apps?.some?.(app => app?.id === 'desktop')) return;
                warmComputer(computer.id);
            },
            async computerProvider() {
                const path = desktop_state.endpoints?.system;
                if (path !== '/api/shell/system') return null;
                const response = await fetch(path + '?' + new URLSearchParams({computerId:computer.id}), {
                    cache:'no-store', credentials:'same-origin', redirect:'error', signal:AbortSignal.timeout(7000),
                });
                if (!response.ok) return null;
                const result = await response.json();
                return result?.ok === true ? result.info?.provider : null;
            },
            async prepare(attemptId, {signal}={}) {
                if (!stillHere()) throw Object.assign(new Error('closed'),{code:'workspace_disconnected'});
                // A share that already ended never starts (or aborts) a mint: the next share may own `mint_ctl` by now.
                if (signal?.aborted) throw Object.assign(new Error('cancelled'),{code:'cancelled'});
                mint_ctl?.abort();
                const ctl = mint_ctl = new AbortController();
                // The gate's stop reaches this call's mint only, never a later share's.
                const cancel = () => ctl.abort();
                signal?.addEventListener('abort',cancel,{once:true});
                let result;
                try { result = await mintCodePreviewUrl(computer.id,ctl.signal,requestedProject,null,null,{attemptId,phase:'prepare'}); }
                finally { signal?.removeEventListener('abort',cancel); if (mint_ctl === ctl) mint_ctl = null; }
                if(!stillHere())throw Object.assign(new Error('closed'),{code:'workspace_disconnected'});
                if (!result.ok) throw Object.assign(new Error('prepare_failed'),{code:result.errorCode});
                return result;
            },
            // The document's own Code launch, for a gate left without a window when its share asks for the editor.
            summon: typeof ctx.reopenCode === 'function' ? () => { ctx.reopenCode(); } : undefined,
            open:()=>{if (stillHere()) void start_boot();}});
        if (!assignmentGate) {
            el_body.classList.remove('ezil-assignment-work-locked');
            delete el_body.dataset.ezilAssignmentWork;
            gate_loading = false; gate_reveal = null;
            el_iframe.inert=false; el_iframe.removeAttribute('aria-hidden');
        }
    }
    launchWithConsent();
    return el_window;
}

export default openCodeWindow;
