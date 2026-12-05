import { createRelayRenewal } from './relay-renewal.js';
import { isNative } from '../native-runtime.js';
import { bindNativeBrowser } from './native.js';
// desktop-window.js — EZiL-authored. Not Puter code.
//
// The one window Wave 1 opens: the user's real Linux container, full-bleed,
// with honest boot progress in front of it until it exists.
//
// ── 🔴 The URL comes from the server procedure, never from us ───────────────
// The iframe's src is obtained ONLY through `session.openDesktop()` ->
// `POST /api/shell/desktop` -> `cloudflareGuacamole.previewUrl`. That procedure
// runs `enableImplicitHosting` SERVER-SIDE and must finish BEFORE the iframe
// exists, because the desktop client reads that flag once, at websocket init.
// A shell that composed its own preview URL — or created the iframe first and
// pointed it at the URL later on a race — produces a desktop that renders
// perfectly, animates, and silently ignores every click. There is no error
// anywhere; it just does not respond. So the iframe here starts on
// `about:blank` and is navigated exactly once, after the procedure has
// RESOLVED.
//
// ── Why about:blank and not a late-built iframe ─────────────────────────────
// `UIWindow` builds the iframe itself, with its sandbox/allow policy, its
// `data-app`, and the `.window-body-app` class the fullpage height rules key
// off. Handing it `iframe_url: 'about:blank'` keeps ALL of that in one place
// and leaves this file with a single `src` assignment. Building our own iframe
// later would fork the sandbox policy into a second location, which is exactly
// the sort of divergence that is invisible until it is a security bug.
//
// ── 🔴 Full-bleed is EARNED, not assumed ────────────────────────────────────
// This window used to be created with `is_fullpage: true`, which makes
// `UIWindow` (UIWindow.js:2861) call `window.enter_fullpage_mode` on a 50ms
// timer — and that does `$('.taskbar').hide()`. So the dock the shell had just
// painted was gone from effectively the first frame, and for the whole ~26s
// container boot the user had a full-bleed BOOT PANEL and a 54x15px drawer
// tongue. The taskbar only ever appeared if they found the tongue and
// minimised. That is not "a usable OS while your machine boots".
//
// So the window opens WINDOWED now — over the wallpaper and a real taskbar —
// and takes the viewport only once there is a desktop in it to take it with
// (`go_fullbleed`, called from `settle_frame` once the server has CONFIRMED
// the frame is a desktop — see that function). Three things follow:
//   - a boot that FAILS or is unconfigured never hides the taskbar: the
//     failure panel and its Retry sit in an ordinary window, on an OS the
//     user can still use;
//   - during boot the way out is the window's own head — an ordinary titlebar
//     with minimise and close — so the drawer is attached up front but stays
//     hidden (CSS, keyed off `.ezil-fullbleed`) until it is the only chrome;
//   - if the drawer could not attach we simply never go full-bleed, rather
//     than going full-bleed and backing out of it.
//
// ── 🔴 `load` is NOT proof that a desktop arrived ───────────────────────────
// An iframe fires `load` for an HTTP 500 error page exactly as it does for a
// working desktop, and cross-origin script cannot read its status code or its
// document. Observed 2026-07-31: the preview host returned 500 "Proxy routing
// error", `load` fired, and this window reported `ready` and hid its boot panel
// over it. The Worker could not have caught it either — its `guacamoleRunning`
// comes out of Durable Object storage and never crosses the edge, so it said
// `true` the whole time.
//
// The browser has no honest signal here. The SERVER does: it can make a plain
// HTTP request to the desktop origin and read the status line. So `load` is now
// the TRIGGER to ask (`session.confirmFrame`), never the answer. See
// `settle_frame`.
//
// ── 🔴 NOR IS A CONFIRMED ORIGIN PROOF THAT PIXELS ARRIVED ──────────────────
// The paragraph above closed one gap and stopped one layer short of the floor.
// A Neko origin serves its SPA shell with a 200 whether or not WebRTC will ever
// connect, so `confirmFrame` saying yes is entirely compatible with a blank
// screen. Measured under WebKit: this window declared ready in **4.6s** while
// the video element had `videoWidth: 0`, `paused: true`, `srcObject: false` —
// and because the panel had already come down, what the user actually saw was
// a bare third-party n.eko logo and spinner. No EZiL copy, no retry, no way to
// tell whose product had failed. Half the harm was the vendor-branding leak.
//
// Reading `videoWidth` from here is not an option and never was: the iframe is
// `8181-<sandbox>-nekodesktop.<zone>` inside this app's origin, so the document
// is cross-origin and the video element is unreachable BY CONSTRUCTION. A
// "check the video element" fix would throw or silently return nothing while
// looking exactly like a check, which is worse than the bug.
//
// Neko itself knows, and the server can ask it — it flips a per-session
// `is_watching` flag from its WebRTC peer's `connected` state change. So the
// panel now comes down on THAT (`session.confirmDisplay` -> `start_display_gate`),
// and `confirmFrame` joins `load` as a trigger rather than an answer.
//
// ── 🔴 The taskbar is hidden; the drawer is the only way out ────────────────
// Once full-bleed, `enter_fullpage_mode` has hidden the taskbar AND the window
// head, and `style.css:246` hides `.window-minimize-btn` in fullpage mode. So
// there is NO chrome on screen except the control drawer. Minimise therefore
// cannot just call `hideWindow()`: it has to bring the taskbar back first, or
// the window animates into a dock that is not there and the user is left with
// a desktop they cannot leave. See `minimise_to_taskbar` below.

import session, { DESKTOP_BOOT_TIMEOUT_MS } from '../session.js';
import { claim as claimWarm } from '../warm.js';
import telemetry from '../telemetry.js';
import { FRAME_CONFIRM_DEADLINE_MS, applyDisplayEvidence, computeBootUiState } from '../boot-phases.js';
import { HEARTBEAT_INTERVAL_MS, isPresent, shouldHeartbeat } from '../activity-heartbeat.js';
import { watchRuntimeOnReturn } from '../runtime-recheck.js';
import { DisplayNotice, awsBootTimeoutVerdict, awsBootWaitVerdict } from '../ui/boot-progress.js';
import AppSpinner from '../ui/app-spinner.js';
import { TRANSITION_EVENT, watchComputerTransition } from '../ui/computer-progress.js';
import attach_app_drawer from '../ui/app-drawer.js';
import { createFullView, is_minimized } from '../ui/full-view.js';
import {
    computeFitBox,
    createScreenController,
    isScreenContractViolation,
    keyboardInsetPx,
    measureDesktopBox,
    readAppliedScreen,
} from './desktop-screen.js';
import UIWindow from '../../src/UI/UIWindow.js';
import { isCurrentViewerMessage, viewerFramesAdvance } from './viewer-evidence.js';
import { BROWSER_TOOLS_LABEL, BROWSER_TOOLS_SVG, createBrowserTools, mountBrowserToolsPanel } from './browser-tools.js';

const PHASE = 'ezil-os:desktop';

/** How often the UI re-derives its phase from elapsed time. */
const TICK_MS = 250;
/** How often the cheap status probe runs. It does NOT wake a container. */
const POLL_MS = 2_000;

/**
 * Round 5 (D5): ONE opening surface. The window opens showing `AppSpinner`
 * and keeps showing it until the desktop is revealed or the open fails: the
 * round-3 swap to the `BootProgress` phase panel at 4 s is retired, so the
 * status copy and the bar never change type mid-open.
 */

/**
 * The post-handoff frame confirmation (`settle_frame`). These three govern
 * asking the question, never answering it — no elapsed time here can produce a
 * "ready", only another attempt to obtain a real answer.
 *
 * FALLBACK: when to ask if the iframe never fires `load` at all. Same 4s the
 * old blind reveal used, so a frame that silently never loads is settled on the
 * same schedule it used to be revealed on — the difference is that it is now
 * settled by an ANSWER rather than by the timer itself.
 *
 * RETRY/RETRY_MAX: the re-ask schedule, a bounded backoff (1.5 s, 3 s, 6 s,
 * then every 8 s), never past the attempt's `boot_deadline`. An unanswered
 * check (OUR request never landed: offline, a 502 from our host, the 12 s
 * status timeout) is not an observation of the desktop, and neither is a
 * negative while the computer is not known to be down; both are re-asked.
 *
 * 🔴 G12 (2026-10-30, PROD-COMPUTERS-PLAN §6.3): this used to be "three tries
 * 1.5 s apart, then give up", counted across every ask of the attempt, so a
 * single unanswered check after two negatives was final, and a negative whose
 * `desktopRunning` read timed out (`undefined`) was final too. On AWS a
 * desktop that the host is still (re)starting answers late, and those were
 * the `desktop_unreachable` failures of the warm tail. The deadline, not an
 * ask count, now bounds the wait.
 */
const FRAME_CONFIRM_FALLBACK_MS = 4_000;
const FRAME_CONFIRM_RETRY_MS = 1_500;
const FRAME_CONFIRM_RETRY_MAX_MS = 8_000;
/**
 * Frame-check negatives that are OUR refusals, not observations of the desktop:
 * our own route's 401/403 (`session.observeFrame`'s `route_refused`) and the
 * server's refusals. Asking again gets the same answer, so they stay terminal
 * (the same rule Code applies, r5 F9).
 */
const FRAME_REFUSALS = new Set(['route_refused', 'not_own_origin', 'provider_not_configured', 'bad_url']);
/** The least origin-probe grace a desktop URL gets, measured from its handover. */
const FRAME_ORIGIN_GRACE_MS = 60_000;

/**
 * The display gate (`start_display_gate`) — the answer to "did any pixel
 * actually arrive", which `confirmFrame` above structurally cannot give.
 *
 * 🔴 NONE OF THESE PRODUCES A VERDICT. The deadlines govern how long we keep
 * ASKING; they never manufacture an answer, in either direction. A boot that
 * reaches one without having obtained a well-formed observation is `unknown`,
 * not `blank` — see `start_display_gate`.
 *
 * POLL: how often to re-ask, and how much slower to re-ask once the fast path
 * has clearly been missed. The first ask goes out at NAVIGATION, not after the
 * frame check, so a desktop whose WebRTC peer connects promptly usually costs
 * the boot nothing at all: the answer is already in hand when the frame check
 * lands. (Measured: this is the whole of the +1.5s the gate used to add.)
 *
 * The 45-second display budget starts after origin confirmation. A TURN
 * connection needs room for ICE negotiation and DTLS retransmissions. The
 * current iframe must report received bytes AND decoded-frame progress before
 * this gate declares ready. Server session health is diagnostic only.
 */
const DISPLAY_POLL_MS = 1_000;
const DISPLAY_POLL_SLOW_MS = 2_000;
const DISPLAY_POLL_SLOW_AFTER_MS = 10_000;
const DISPLAY_BLANK_DEADLINE_MS = 45_000;
const DISPLAY_BLANK_FRESHNESS_MS = 5_000;

const MINIMISE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"'
    + ' stroke-linecap="round" aria-hidden="true"><line x1="5" y1="17" x2="19" y2="17"/></svg>';

// ── App focus (in-stream) ───────────────────────────────────────────────────
// `POST /api/shell/focus { computerId, app }` raises an app's window inside the
// container's X session, which changes what the WebRTC stream shows. The
// transport is `session.focusApp` — a real, same-origin Route Handler as of
// the wave-a seam pass; before that this file (and `preview.js`) POSTed to a
// URL feature-detected from `desktopState.endpoints.focus`, which did not
// exist, so nothing was ever drawn.
//
// 🔴 Still feature-detected, and that is not vestigial: a deployment whose
// server does not publish `endpoints.focus` must get no button rather than a
// button wired to a path this file assumed.
//
// 🔴 ONE ENTRY, ON PURPOSE. This list used to offer "VS Code" as well. The
// container image no longer HAS an Electron VS Code — it was replaced with
// code-server, an HTTP server on 127.0.0.1:8443 that is not an X client, so
// `neko-switch-app.sh vscode` can never resolve a window and exits 1
// (`worker/scripts/start-neko.sh`'s own heredoc says so, and
// `validate-neko-focus.sh` asserts it). That button would have failed 100% of
// the time. The server-side enum `FOCUSABLE_APPS`
// (`app/src/server/lib/cloudflare-guacamole-provider.ts`) is the authority and
// rejects anything else as a 400; `focus-app-enum.test.ts` keeps it honest by
// reading the image's own `EZIL_DESKTOP_APPS` declaration. Adding an entry
// here without adding it there gets a 400, not a silent no-op.
//
// So this is a "bring the browser back to the front" control, not a switcher —
// it is worth having because a stray click in the X session can leave the
// stream showing a bare desktop with no obvious way back.
const FOCUS_TIMEOUT_MS = 8_000;
/** PLATFORM-NOTES §7: 15fps + `keyframe-max-dist=25`, encoder-bound. An ESTIMATE, not a promise. */
const FOCUS_LEGIBLE_ESTIMATE_MS = 1_700;
const FOCUS_APPS = [
    {
        id: 'chromium',
        label: 'Show the browser',
        svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
            + ' aria-hidden="true"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.2"/></svg>',
    },
];

// The class that says "this window currently owns the viewport" is
// `ezil-fullbleed` (`FULL_VIEW_CLASS`). It is EZiL's own, deliberately NOT
// `data-is_fullpage`: upstream's `exit_fullpage_mode` REMOVES that attribute,
// so it cannot answer "is this window full-bleed right now" across a minimise.
// `ezil-shell.css` keys the control drawer's visibility off it. MODIFIED
// 2026-10-30 (app-code lane A2): the mechanism that writes it — and
// `is_minimized` — moved to `../ui/full-view.js`, shared with the Code window;
// this window's `go_fullbleed` / `minimise_to_taskbar` are still the only two
// callers here.

// ═══════════════════════════════════════════════════════════════════════════
// THE STREAM'S SHAPE, AND WHAT THIS FILE CAN AND CANNOT DO ABOUT IT
// ═══════════════════════════════════════════════════════════════════════════
// ADDED BY EZIL 2026-08-08. REWRITTEN 2026-08-19 — the pin is gone.
//
// ── What used to be true, and no longer is ─────────────────────────────────
// The remote desktop WAS hard-pinned to 1920x1080 with no client -> server
// sizing path at all (`start-neko.sh:138`'s `NEKO_SCREEN=${NEKO_SCREEN:-…}`
// was never set by anything). So the stream was 16:9 always, this window was a
// box of whatever shape the user or the viewport made it, and the mismatch had
// nowhere to go but bars. On a 390x844 phone that meant a 390x219 strip — a
// quarter of the screen at a 4.9x downscale.
//
// The desktop now BOOTS at a shape this shell chooses. `desktop-screen.js`
// measures the box the stream will occupy, `session.openDesktop` carries it,
// the server snaps it to a closed table of modes the container's X server
// actually advertises, and the answer says which mode was applied and why.
//
// ── What is STILL true, and must not be forgotten ──────────────────────────
//   - This file cannot touch the video. The desktop is a cross-origin neko SPA
//     in an iframe (`8181-<sandbox>-nekodesktop.<zone>`), so its `<video>`
//     element is unreachable BY CONSTRUCTION — `object-fit` on it is not
//     something this side of the origin boundary can set, and neither is
//     anything else. It follows that this file cannot MEASURE the stream
//     either: it knows the desktop's real size only because it asked for one
//     and the server said what it applied. `stream` below is that answer, and
//     1920x1080 until there is one.
//   - A resolution change is still expensive — a capture-pipeline restart plus
//     a full software-vp8 re-init — and still must never fire from a raw
//     resize tick. `createScreenController` is what makes the live path safe:
//     200ms trailing debounce, never a duplicate of the last applied size, so
//     a window drag costs zero requests while it happens and at most one when
//     it stops.
//
// 🔴 `fit_stream` below is now a function of the ACTUAL stream size, not of a
// hardcoded 16:9. That is the half of the fix that survives when live resizing
// does not: when the desktop really is portrait, the box is portrait too. If
// the box stayed 16:9 while the desktop went 9:16, the result would be a
// portrait picture letterboxed inside a landscape box — worse than before.
//
// The remaining margin is still drawn by the WINDOW, in `--color-charcoal`,
// next to the rest of the OS chrome — instead of by a third-party page in
// whatever black its stylesheet happens to use.
//
// 🔴 Sizing the IFRAME is still not "resizing on window.resize" in the
// forbidden sense. It reaches nothing, renegotiates nothing, and the iframe's
// box ALREADY changed on every window drag (`width: 100%; height: 100%` in
// `style.css`).
const STREAM_W = 1920;
const STREAM_H = 1080;
/**
 * 1.777…, i.e. 16:9 — the DEFAULT stream aspect, used for the window's own
 * opening geometry (which is chosen before any desktop exists and therefore
 * before its real shape is knowable). `fit_stream` does NOT use this: it reads
 * the per-window `stream` object, which the server's answer updates.
 */
const STREAM_ASPECT = STREAM_W / STREAM_H;
/**
 * The default window. Content box exactly 16:9 (960x540), plus the 30px head
 * — `style.css`'s `.window-body-app { height: calc(100% - 30px) }`, which is
 * the one number this has to agree with.
 *
 * Bigger than the 560x400 it replaces, and deliberately: that box was sized
 * for the boot panel alone ("an app starting", not "the OS is this window"),
 * from before this window had a real desktop to show at a real aspect. 960x540
 * is a half-scale 1920x1080 — the exact pixel-doubled shape of the thing being
 * streamed — and still leaves the taskbar and the desktop visible around it on
 * any laptop screen.
 */
const WINDOW_HEAD_H = 30;
const WINDOW_W = 960;
const WINDOW_H = Math.round(WINDOW_W / STREAM_ASPECT) + WINDOW_HEAD_H;

/**
 * Size and centre the stream iframe to the largest rectangle of the STREAM'S
 * OWN aspect that fits `el_body`, and report what it did.
 *
 * 🔴 `stream` is a parameter, not a constant, and that is the whole of §4.3 of
 * the fix contract. It is the size the SERVER said it applied — this side
 * cannot measure it (the iframe is cross-origin and its `<video>` is
 * unreachable), so the only honest source is the answer to the request that
 * asked for it. Defaults to 1920x1080, which is what the container boots at
 * when nothing asked, so a server too old to answer produces byte-for-byte the
 * previous behaviour.
 *
 * Written in whole pixels: a half-pixel box on a scaled video is a visibly
 * soft picture, and the centring offsets have to add up to the body's own
 * integer size or the bars come out uneven. The arithmetic itself lives in
 * `computeFitBox` (`./desktop-screen.js`) so it can be tested without a
 * browser; this function is only the measurement and the write.
 *
 * @param {HTMLElement} el_body   The window body — the box to fit inside.
 * @param {HTMLElement} el_iframe The stream iframe.
 * @param {{w:number,h:number}} [stream] The desktop's ACTUAL size.
 * @returns {{w: number, h: number}|null} null if the body has no layout yet
 *   (a minimised or not-yet-shown window), in which case nothing is written.
 */
function fit_stream (el_body, el_iframe, stream) {
    if ( ! el_body || ! el_iframe ) return null;
    const sw = stream && stream.w > 0 ? stream.w : STREAM_W;
    const sh = stream && stream.h > 0 ? stream.h : STREAM_H;
    // A hidden or minimised window measures 0, and writing `0px` through
    // would collapse the iframe and leave it collapsed after a restore,
    // because the restore does not necessarily change the body's size again.
    //
    // 🔴 CORRECTION 2026-08-22 — the previous note here said this precondition
    // could never be reached because "`hideWindow` ends in `display: none` and
    // the callback simply does not fire". That is NOT what the shipping shell
    // does. On the taskbar path `$.fn.hideWindow` (UIWindow.js) animates the
    // window to `width: 0; height: 0` and never sets `display` at all, so the
    // element keeps a box, ResizeObserver keeps delivering, and this function
    // keeps being called all the way down. Measured on the built bundle: one
    // minimise+restore cycle produced 11 style writes on the stream iframe,
    // four of them DURING the minimise, at boxes of 53x30 and 91x51 — live
    // geometry being written onto a cross-origin WebRTC iframe at sizes no
    // one can see. The precondition is therefore load-bearing, not decorative;
    // it is what stops the very last frame of that animation writing a zero.
    const box = computeFitBox(el_body.clientWidth, el_body.clientHeight, sw, sh);
    if ( ! box ) return null;

    const w = `${box.w}px`;
    const h = `${box.h}px`;
    const left = `${box.left}px`;
    const top = `${box.top}px`;
    // Nothing to write. Reading back the INLINE style is a cheap string
    // compare — it does not flush layout the way a computed-style read would —
    // and skipping the assignment keeps a redundant tick from invalidating
    // layout on a live WebRTC iframe. Of the 11 writes measured above only
    // THREE distinct boxes were ever involved; the rest were the same values
    // written again.
    if ( el_iframe.style.width === w && el_iframe.style.height === h
        && el_iframe.style.left === left && el_iframe.style.top === top ) {
        return { w: box.w, h: box.h };
    }

    el_iframe.style.width = w;
    el_iframe.style.height = h;
    el_iframe.style.left = left;
    el_iframe.style.top = top;
    return { w: box.w, h: box.h };
}

/**
 * Run `tick` on `ms`, but only while the document is visible (container
 * billing fix — a backgrounded tab must not keep generating network traffic).
 *
 * 🔴 TORN DOWN on hidden and REBUILT on visible, not merely skipped inside the
 * callback: a `setInterval` that keeps ticking every `ms` while hidden and
 * just no-ops its body is still a running timer, and the point here is zero
 * polling while backgrounded, not merely zero VISIBLE effect from it. Started
 * immediately unless the document is ALREADY hidden at construction time (an
 * edge case no test in this file exercises today — `document.visibilityState`
 * is always `'visible'` under jsdom — but the guard costs nothing and keeps
 * this helper correct if that ever changes).
 *
 * Used by the status poll (`POLL_MS`) in `start_boot` below. The display
 * gate's own periodic re-ask (`DISPLAY_POLL_MS`/`DISPLAY_POLL_SLOW_MS`) is
 * NOT built on this — it self-reschedules via `setTimeout` rather than
 * `setInterval`, so `start_display_gate` pauses it with its own, smaller
 * `schedule_next_ask` instead. Either way, only the TICKING pauses: neither
 * this helper nor `schedule_next_ask` touches a single deadline
 * (`DISPLAY_BLANK_DEADLINE_MS`), which stay
 * wall-clock and keep counting whichever way the tab is showing.
 *
 * @param {() => void} tick
 * @param {number} ms
 * @returns {{ stop: () => void }} tears the whole thing down, in any visibility state.
 */
function visibilityGatedInterval (tick, ms) {
    let id = null;
    let stopped = false;

    const pause = () => {
        if ( id !== null ) { clearInterval(id); id = null; }
    };
    const resume = () => {
        if ( stopped || id !== null ) return;
        if ( document.visibilityState === 'hidden' ) return;
        id = setInterval(tick, ms);
    };
    const on_visibility = () => {
        if ( document.visibilityState === 'hidden' ) pause();
        else resume();
    };

    document.addEventListener('visibilitychange', on_visibility);
    resume();

    return {
        stop () {
            stopped = true;
            pause();
            document.removeEventListener('visibilitychange', on_visibility);
        },
    };
}

/**
 * Open the desktop window.
 *
 * @param {object} ctx
 * @param {object} ctx.payload      `window.__EZIL_BOOT__`
 * @param {object} ctx.computer     `payload.computer`
 * @param {object} ctx.desktopState `payload.desktopState`
 * @param {string} [ctx.icon]       The launching descriptor's icon, so the
 *   window head, the taskbar item and the control tray all show the same
 *   image as the dock the user clicked. `registry.launch` supplies it.
 * @param {string} [ctx.appName]    The launching descriptor's `name` — this
 *   window's TITLE, for the same reason and from the same place as `ctx.icon`.
 *   See the `title` assignment in the body.
 * @returns {Promise<HTMLElement|null>}
 */
export async function openDesktopWindow (ctx = {}) {
    // `registry.js#launch` hands this in when it opened the trace for THIS
    // app-open (`owns_boot_trace: true` on the `desktop` descriptor) — see
    // that file's own doc on the flag. Defaulted to a no-op pair so this
    // function stays callable directly (a future test, a REPL) without
    // throwing on a missing `ctx.trace`. `.end()` is idempotent even on the
    // REAL trace, so calling it more than once from below (e.g. `dispose()`
    // racing a terminal `settle()`) is always safe.
    const trace = ctx.trace ?? { step () {}, end () {} };
    const computer = ctx.computer ?? ctx.payload?.computer ?? null;
    const desktop_state = ctx.desktopState ?? ctx.payload?.desktopState ?? {};
    // MODIFIED BY EZIL 2026-08-08: the APP's name, not the machine's.
    //
    // This was `computer?.name || 'Browser'`. The owner's computer is called
    // "Computer", so the Browser window's titlebar read "Computer" — OBSERVED,
    // and it is what a titlebar is least allowed to be: ambiguous about which
    // program you are looking at. Every desktop OS titles a window after the
    // application (macOS especially: the titlebar names the app/document, never
    // the host machine), and `code.js`/`preview.js` had the mirror-image bug
    // ("Computer — Code"). All three are fixed the same way, together, because
    // a titling convention that holds for two windows out of three is not a
    // convention.
    //
    // `ctx.appName` is the registry descriptor's own `name`, passed by
    // `registry.js`'s `launch()` alongside `ctx.icon` and for the same stated
    // reason: the window head, the taskbar item and the dock tile must not
    // disagree about what this app is called. The literal is the fallback for
    // a direct `openDesktopWindow()` call that bypasses the registry.
    //
    // 🔴 The machine identity is NOT lost. It was never carried by this string
    // alone: `registry.js` stamps `data-ezil-computer-id` on the window (which
    // is what Settings actually reads), and the head's `title=` tooltip below
    // names the computer in full for a user with two of them.
    const title = ctx.appName || 'Browser';
    const title_tooltip = computer?.name ? `${title} — ${computer.name}` : title;

    if ( ! computer?.id ) {
        // Nothing to connect to. `/os` already refuses to render the shell in
        // this case, so reaching here means a rehydrated payload lost its
        // computer — say so instead of opening an empty window.
        console.error(`[${PHASE}] refusing to open: the boot payload carries no computer`);
        telemetry.capture({
            eventClass: 'contract_violation', site: 'ezil-os:apps/desktop#open', code: 'no_computer_in_payload',
        });
        return null;
    }

    const t_open = performance.now();

    const el_window = await UIWindow({
        title,
        // The machine, on hover. See the `title` assignment above.
        title_tooltip,
        app: 'desktop',
        icon: ctx.icon,
        // 🔴 Navigated exactly once, after previewUrl resolves. See header.
        iframe_url: 'about:blank',
        // 🔴 NOT `is_fullpage: true`. That is what hid the taskbar from the
        // first frame; full-bleed is entered by `go_fullbleed` below, once
        // there is a desktop to be full-bleed WITH. See the header.
        is_fullpage: false,
        // MODIFIED BY EZIL 2026-08-08: derived from the stream's own shape,
        // was a flat 560x400. See `WINDOW_W` / `WINDOW_H` above — the content
        // box is now exactly 16:9, so a freshly opened Browser window shows
        // the desktop with no bars at all.
        width: WINDOW_W,
        height: WINDOW_H,
        // 🔴 Resizable — and NOT because anyone needs to resize a boot panel.
        // `UIWindow.js:346` renders the head's MINIMISE button only when
        // `is_resizable && show_minimize_button && !is_embedded`. OBSERVED in
        // Chromium with `is_resizable: false`: the head came out with a close
        // button and nothing else, which would leave "get this out of my way
        // while my computer boots" as a thing the user can only do by closing
        // the window. `ezil-shell.css` hides the resize handles once the window
        // is full-bleed, so a stray drag still cannot shrink the live desktop.
        is_resizable: true,
        // MODIFIED BY EZIL 2026-08-08: true, was false.
        //
        // It was false because "The maximize button would fight `go_fullbleed`
        // for the same geometry and leave `data-is_maximized` set behind a
        // full-bleed window" — a correct diagnosis of `window.scale_window`,
        // and the price was that the Browser was the ONE window in this OS
        // with no expand control, in a titlebar that shows the other two. An
        // OS whose main window is missing a standard control does not read as
        // an OS.
        //
        // The fight is now settled rather than avoided: `UIWindow.js`'s
        // `scale_window` checks for an `_ezil_maximise` hook FIRST and returns
        // if it finds one, so on this window it never runs, never writes
        // `data-is_maximized`, and has no geometry to disagree about. The hook
        // (installed below, right after `go_fullbleed` is in scope) routes the
        // button to `go_fullbleed`, which is what "expand" means here.
        show_maximize_button: true,
        // 🔴 NOT `stay_on_top: true`. Full-bleed is a LAYOUT mode
        // (`go_fullbleed` below sets `width/height: 100%` via
        // `enter_fullpage_mode` — pure geometry, in `UIDesktopFullpage.js`,
        // which never touches z-index). `stay_on_top` is a STACKING mode:
        // `UIWindow.js:215` puts the window in a `99999999+` z band at
        // creation, and `window_zindex_base` (`UIWindow.js:4066`) keeps it
        // there forever, while `focusWindow` (`UIWindow.js:4089`) explicitly
        // SKIPS re-raising a `stay_on_top` window on focus. The two properties
        // were never coupled by anything this window needs — this file set
        // `stay_on_top: true` on its own initiative, not because
        // `UIWindow.js:122`'s `window.is_embedded || window.is_fullpage_mode`
        // auto-promotion applies (neither global is ever set anywhere in this
        // codebase; grepped clean). The result: a normal window (Settings,
        // Preview — both explicitly `stay_on_top: false`) is structurally
        // incapable of ever rising above this one, in ANY of its states,
        // including windowed-and-booting. OBSERVED in real Chrome: Settings at
        // z=4 under a full-bleed desktop at z=100000002,
        // `document.elementFromPoint()` at the Settings titlebar returning the
        // desktop's iframe — reproduced byte-for-byte by
        // `../ui/Settings/stacking-browser-test.mjs` before this line changed.
        // Dropping `stay_on_top` puts the desktop in the same z band as every
        // other window: it wins when it is the most-recently-focused window
        // (ordinary `focusWindow` behaviour, unaffected by this change) and
        // loses to whatever the user opens or clicks next — exactly what
        // guarantee #1 (Settings -> Computers -> Delete reachable from a
        // stuck full-bleed desktop) requires.
        stay_on_top: false,
        single_instance: true,
        show_in_taskbar: true,
        is_droppable: false,
        window_class: 'ezil-desktop-window',
        selectable_body: false,
    });

    if ( ! el_window ) {
        console.error(`[${PHASE}] UIWindow returned nothing`);
        telemetry.capture({
            eventClass: 'window_error', site: 'ezil-os:apps/desktop#open', code: 'uiwindow_returned_nothing',
        });
        return null;
    }

    if (isNative(ctx)) return bindNativeBrowser(el_window, ctx);

    const el_body = el_window.querySelector('.window-body');
    let relay_renewal = null;
    const on_relay_return = () => { if (document.visibilityState === 'visible') relay_renewal?.resume(); };
    const on_relay_online = () => relay_renewal?.reconnect();
    document.addEventListener('visibilitychange',on_relay_return);
    window.addEventListener('online',on_relay_online);
    const el_iframe = el_window.querySelector('.window-app-iframe');
    // Scope delegation to this desktop's src origin. The app response also
    // delegates these features; neither layer bypasses browser permission.
    el_iframe.setAttribute('allow', 'autoplay; fullscreen; clipboard-read; clipboard-write');
    el_iframe.setAttribute('tabindex', '0');
    // Cross-origin autofocus is browser-restricted; there is no iframe
    // allow-autofocus token. The Neko overlay takes focus on a pointer click.
    el_iframe.removeAttribute('autofocus');

    // ── the desktop's ACTUAL size, and the live-resize path ────────────────
    // ADDED BY EZIL 2026-08-19. See `./desktop-screen.js` and the header block
    // above. Three things live here and they are deliberately separable:
    //
    //   `stream`     — what the server said the desktop IS. 1920x1080 until it
    //                  says otherwise, which is what the container boots at
    //                  when nothing asked, so an older server changes nothing.
    //   `refit()`    — the letterbox, now against `stream` rather than 16:9.
    //                  Works whether or not anything else here does.
    //   `screen_ctl` — the live-resize path. FEATURE-DETECTED off
    //                  `endpoints.screen`, and it disarms itself permanently on
    //                  `UNSUPPORTED` — a container whose X framebuffer cannot
    //                  contain the requested mode, which is a fixed property of
    //                  that container and not something a retry can change.
    //                  When it is dark or disarmed, `refit()` alone is the
    //                  whole behaviour: the desktop stays the size it booted at
    //                  and the window letterboxes it, exactly as before. That
    //                  is the degradation path, and it is a working desktop.
    const stream = { w: STREAM_W, h: STREAM_H };
    const refit = () => fit_stream(el_body, el_iframe, stream);
    /** What this window most recently ASKED for, so a bogus `requested` can be spotted. */
    let screen_requested = null;
    let neko_reachable = false;

    const screen_ctl = createScreenController({
        endpoint: session.screenEndpoint(),
        send: async (width, height) => {
            // A window that is going away must not talk to the server. There
            // is no hook into `dispose()` from here (it belongs to the close
            // path, not to sizing), so the guard lives on the one edge that
            // matters: a debounce timer armed just before the close fires at
            // most once, finds `disposed`, and shuts the controller down.
            if ( disposed ) { screen_ctl.dispose(); return { ok: false, code: 'NOT_FOUND' }; }
            screen_requested = { width, height };
            return session.setScreen(computer.id, width, height);
        },
        onApplied: ({ width, height, source }) => {
            if ( disposed ) return;
            if ( isScreenContractViolation(screen_requested, { width, height, source }) ) {
                console.error(`[${PHASE}] server applied ${width}x${height} but called it 'requested'`);
                telemetry.capture({
                    eventClass: 'contract_violation',
                    site: 'ezil-os:apps/desktop#screen',
                    code: 'screen_unrequested_size',
                });
            }
            stream.w = width;
            stream.h = height;
            refit();
        },
        onFailure: ({ code, message }) => {
            if ( disposed ) return;
            // Never fatal, and never retried here: the desktop keeps working at
            // the size it already has and the window letterboxes it. The code
            // is recorded so "resizing silently does nothing" is answerable
            // from telemetry rather than by guessing.
            //
            // 🔴 `detail` IS THE WHOLE POINT, and omitting it made the sentence
            // above false for the first day this shipped. `code` is the closed
            // five-member set (`UPSTREAM` and four others), so every distinct
            // upstream failure — a 500 from neko, a 500 from the sandbox proxy,
            // a refused login, a container that went away — arrives in the
            // table as the identical row `screen_upstream`, `detail: NULL`.
            //
            // Observed 2026-08-19, the day of the deploy: 19 events, one user,
            // zero successes, and the status was *unrecoverable from the data*.
            // It had to be read off `wrangler tail` instead — which is exactly
            // the guessing this call site claims to have removed. The Worker
            // already builds `screen_upstream_<status>` and the app carries it
            // verbatim as `message` (`classifyScreenFailure`'s caller sets
            // `message: workerError`), so the granularity existed the whole way
            // down and was discarded one line before it was recorded.
            //
            // `detail` is capped at 200 chars and passes through
            // `sanitizeErrorMessage` server-side, so this cannot widen what is
            // collected — see `docs/telemetry.md`.
            console.warn(`[${PHASE}] screen resize refused: ${code}${message ? ` (${message})` : ''}`);
            telemetry.capture({
                eventClass: 'api_failure',
                site: 'ezil-os:apps/desktop#screen',
                code: code === 'UNSUPPORTED' ? 'screen_unsupported' : `screen_${String(code).toLowerCase()}`,
                detail: message ? String(message) : undefined,
            });
        },
    });

    /** The box the stream will occupy, in device pixels — or null if nothing is measurable. */
    const measure_screen = () => {
        const view = typeof window !== 'undefined' ? window : null;
        // Full-bleed reserves a strip for the OS controls below the stream.
        // The screen request must describe the stream's actual box, not the
        // larger browser viewport, or the remote desktop is letterboxed by
        // the height of that strip even after its live-resize request settles.
        // Before full-bleed, retain the viewport projection used for boot.
        if ( view && el_window.classList.contains('ezil-fullbleed')
            && el_body.clientWidth > 0 && el_body.clientHeight > 0 ) {
            return measureDesktopBox({
                body: el_body,
                view: {
                    innerWidth: el_body.clientWidth,
                    innerHeight: el_body.clientHeight,
                    devicePixelRatio: view.devicePixelRatio,
                },
            });
        }
        return measureDesktopBox({ body: el_body, view });
    };

    /**
     * Ask the server what the desktop's screen ACTUALLY is, and fold the answer
     * back into both the fit and the controller's dedup.
     *
     * Never throws, never awaits on a caller's behalf, and never reports a
     * failure to the user: every caller is on a path (a restore) where the
     * right behaviour on "could not check" is to carry on with the belief
     * already held. See `screen_ctl.reconcile` for why holding a belief that
     * cannot be contradicted is the defect this closes.
     */
    let reconcile_in_flight = false;
    function reconcile_screen (why) {
        if ( disposed || ! neko_reachable || reconcile_in_flight ) return;
        if ( typeof session.getScreen !== 'function' ) return;   // older server bundle
        reconcile_in_flight = true;
        Promise.resolve(session.getScreen(computer.id))
            .then((res) => {
                if ( disposed || ! res || res.ok !== true ) return;
                const { changed } = screen_ctl.reconcile(res.width, res.height);
                if ( ! changed ) return;
                // The desktop is a different shape than this side believed, so
                // the letterbox it is currently drawing is wrong. Fix the fit
                // immediately — this costs nothing and is the visible half.
                console.info(`[${PHASE}] screen reconciled to ${res.width}x${res.height} (${why})`);
                stream.w = res.width;
                stream.h = res.height;
                refit();
                // 🔴 AND ASK AGAIN, HERE. Clearing the dedup is not enough on
                // its own, and believing it was cost a production run.
                //
                // `reconcile` only makes the next measurement ELIGIBLE to be
                // sent; something still has to send one, and the only thing
                // that does is a `ResizeObserver` tick. A restore that comes
                // back to the SAME box produces no tick — the window is
                // full-bleed at the size it already was — so nothing was ever
                // re-asked and the desktop stayed at whatever the restart left
                // it. Measured against production after a real container
                // restart: the read happened (one GET), the belief was
                // corrected, and the phone still showed a 1920x1080 stream
                // letterboxed to 390x219 with 74% of the window wasted.
                //
                // So the reconcile finishes the job itself. `request` is the
                // same debounced, deduplicated path every other caller uses,
                // and `reconcile` has just cleared the entry that would have
                // suppressed it.
                const want = measure_screen();
                if ( want ) screen_ctl.request(want.width, want.height);
            })
            .catch(() => {})
            .finally(() => { reconcile_in_flight = false; });
    }

    // ── keep the stream's box at the stream's aspect ───────────────────────
    // ADDED BY EZIL 2026-08-08. See the `fit_stream` block at the top of this
    // file for what this does and, more importantly, for the one thing it
    // deliberately does NOT do (touch the video — impossible, cross-origin).
    //
    // A `ResizeObserver` on the BODY, not a `window.resize` listener: the body
    // changes size for reasons the viewport does not (full-bleed in and out, a
    // drag on a resize handle, a restore from the taskbar), and it is the box
    // the fit is actually against. It fires once on observe, which is what
    // sizes the iframe initially.
    //
    // 🔴 The tick REFITS SYNCHRONOUSLY and only ASKS asynchronously. The fit is
    // free and must track every frame of a drag; the resize is a
    // capture-pipeline restart and must fire only once the drag has stopped
    // (200ms trailing, in `createScreenController`). Conflating the two is how
    // a resize handler ends up restarting the encoder dozens of times per
    // gesture, which is exactly what this file's header used to forbid
    // outright — the debounce is what makes it safe rather than the ban.
    //
    // 🔴 Guarded, and the guard is not theoretical. The first version of this
    // was a bare `new ResizeObserver(...)`, and `boot-test.mjs` went from 110
    // checks to a hard crash: jsdom has no `ResizeObserver`, the constructor
    // threw INSIDE `openDesktopWindow`, `registry.launch` caught it — and the
    // user's entire desktop window failed to open. That is the right lesson
    // regardless of jsdom. Fitting the stream to its aspect is an improvement
    // on a window; it is not the window, and it must never be able to take
    // the window down with it. Every browser this ships to has
    // `ResizeObserver` (Chrome 64+, Safari 13.1+), so the fallback is not
    // expected to run — but "not expected to run" is exactly what the bare
    // constructor assumed.
    //
    // The fallback still fits once, so even without an observer the window
    // opens at the right shape and only stops TRACKING later resizes.
    let fit_observer = null;
    if ( typeof ResizeObserver === 'function' ) {
        fit_observer = new ResizeObserver(() => {
            // 🔴 …unless the window is minimised. `hideWindow` sets
            // `data-is_minimized` BEFORE it starts animating the window down
            // to 0x0, so this is the one flag that is already true for every
            // frame of that animation. Without it the observer spends the
            // whole minimise fitting the stream to boxes of 53x30 and 91x51
            // (measured) — writes onto a live cross-origin WebRTC iframe, at
            // sizes that are on their way off screen and will never be seen.
            // The restore writes the correct box on its own way back up, so
            // nothing is lost by not tracking the way down.
            if ( is_minimized(el_window) ) return;
            // Otherwise ALWAYS refit. The box really did change, whatever
            // caused it, and the fit must track every frame of a drag.
            refit();
            // 🔴 BUT NOT ALWAYS RESIZE. A raised on-screen keyboard shrinks
            // this window by hundreds of pixels for a few hundred milliseconds
            // and then gives them back (measured: 844 -> 508 -> 844 at 390x844
            // with a 336px keyboard). The window's GEOMETRY changed; the
            // desktop's RESOLUTION did not, and turning every tap on a text
            // field into a capture-pipeline restart would be the worst thing
            // this feature could do to a phone user.
            //
            // 🔴 AND THE DEBOUNCE TWEAK THIS ANTICIPATED HAS NOW HAPPENED.
            // This used to read "the 500ms debounce would probably swallow the
            // open/close pair on its own", and said "probably" is exactly why
            // the rule is explicit — a keyboard-driven height change is
            // FIT-ONLY by decision, not by a timing coincidence a future
            // debounce tweak could quietly undo. The debounce is now 200ms
            // (`RESIZE_DEBOUNCE_MS`, shortened on measurement), which would no
            // longer reliably swallow a keyboard that stays up for a few
            // hundred milliseconds. The explicit rule below is what keeps this
            // correct, exactly as it was written to. `cancel()` also drops anything already armed, so a
            // keyboard opening mid-drag cannot fire the drag's request at the
            // keyboard-shrunk size.
            if ( keyboardInsetPx(typeof document !== 'undefined' ? document : null) > 0 ) {
                screen_ctl.cancel();
                return;
            }
            const want = measure_screen();
            if ( want && neko_reachable ) screen_ctl.request(want.width, want.height);
        });
        fit_observer.observe(el_body);
    } else {
        console.warn(`[${PHASE}] no ResizeObserver; the stream will be fitted once and not tracked`);
        refit();
    }

    // ── boot state ─────────────────────────────────────────────────────────
    let tick_timer = null;
    /** The status-poll's `visibilityGatedInterval` handle, or null between attempts. */
    let poll_gate = null;
    let attempt = 0;          // guards a stale request finishing after a retry
    let viewer_attempt = null;
    let viewer_origin = null;
    let viewer_previous = null;
    let active_display_gate = null;
    let boot_work = null;
    let stale_recoveries = 0;
    let running_signal;       // undefined until a poll lands; never coerced to false
    /**
     * The last `computer.progress` observation the spinner's observer produced
     * (the same poller; no second one). Kept across a null caused by a hidden tab
     * or a failed poll, because neither is evidence the AWS computer stopped
     * opening. Never set for Cloudflare/native: their observation is always null.
     */
    let aws_observation = null;
    /**
     * While a desktop request is in flight: ends the wait early. `clock` is set
     * only during a reopen (the ten-minute stop applies); on the first request
     * only the observed stage can end it. See `check_aws_wait`.
     */
    let aws_stop_wait = null;
    /** Whether THIS attempt has watched the AWS computer actively opening. */
    let aws_seen_active = false;
    /**
     * Phase B (reverse move contract §6.4): this attempt's open handed back a MOVE still in flight (the move's own
     * watch ran out). The window keeps showing the move, and asks again once a `computer.progress` read says it
     * committed: the open then opens the Free computer. A failed outcome never asks again (the user chooses).
     */
    let move_wait = false;
    /**
     * Cancels this window's own in-flight `session.openDesktop` (a reopen or a
     * Try again). One controller per request; aborting a finished one is a no-op.
     */
    let own_open = null;
    let disposed = false;
    /**
     * The shared full-view mechanism (`../ui/full-view.js`). Two of its fields
     * are the two flags this window used to keep itself:
     *
     *   `full_view.wants` — set once the desktop has actually been shown. It is
     *     the DESIRE, not the state — a minimise clears the full-bleed geometry
     *     but not this, which is how a restore knows to go back to full-bleed
     *     instead of a 560x400 box.
     *   `full_view.allowed` — cleared (`forbid()`) if the control drawer fails
     *     to attach. Full-bleed hides the taskbar and the window head, so
     *     without the drawer there would be no way out of the window at all —
     *     better to stay windowed forever.
     */
    const full_view = createFullView(el_window);
    /**
     * Repaints the panel from the CURRENT attempt's clock and observations.
     * Assigned by `start_boot`, which owns both; held out here so the display
     * gate can put the panel back on live progress after the frame check has
     * written something else into it. A no-op before the first attempt.
     */
    let paint = () => {};

    const stop_timers = () => {
        clearInterval(tick_timer); tick_timer = null;
        poll_gate?.stop(); poll_gate = null;
    };

    // ── activity heartbeat (container-billing fix) ──────────────────────────
    // Tells the server a human is present, every `HEARTBEAT_INTERVAL_MS`,
    // for as long as THIS window is open — see `../activity-heartbeat.js` for
    // the (independently, instantly unit-tested) eligibility rule and why it
    // is a separate pure module rather than inline here.
    //
    // 🔴 SPANS THE WHOLE WINDOW, NOT ONE BOOT ATTEMPT. Unlike `tick_timer`/
    // `poll_gate` above, this does not stop when a boot attempt settles —
    // the whole point is a heartbeat for as long as the desktop is open and
    // watched, whether it is still booting or long since revealed. It starts
    // once, here, and only `dispose()` below ever ends it.
    //
    // 🔴 PRESENCE, NOT OBSERVED INPUT. This used to listen for `pointerdown`/
    // `pointermove`/`keydown` on the document and call that "activity". It is
    // not: the iframe is a cross-origin Neko session (see this file's own
    // header on why its pixels are unreachable), so key and pointer events
    // aimed at the desktop land INSIDE it and never reach this document at
    // all. "Time since observed input" therefore froze the moment somebody
    // started working, and the server would have idle-stopped the container
    // out from under them at 10 minutes. See `../activity-heartbeat.js`'s
    // header for the full account.
    //
    // `document.hasFocus()` crosses that boundary: it stays true while a
    // descendant cross-origin iframe holds focus, and goes false when the
    // user switches window or tab. `isPresent()` pairs it with
    // `visibilityState`.
    const present_now = () => isPresent({
        visibilityState: document.visibilityState,
        // Read the capability at CALL time, not once at construction: a
        // runtime without it degrades to visibility-only inside `isPresent`.
        hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : undefined,
    });
    /**
     * `performance.now()` at the last instant presence was OBSERVED true —
     * `null` until it has actually been observed once. Deliberately NOT
     * seeded from window-open time and never touched by the act of sending a
     * heartbeat: either would make this signal self-sustaining, which is the
     * immortality bug the whole billing fix exists to kill. While it is
     * `null` the reported age is `NaN` and `shouldHeartbeat` refuses.
     */
    let last_present_at = null;
    /** Presence as of the previous sample, so an ENDING can be stamped. */
    let was_present = false;
    /**
     * Sample presence and stamp the clock. Stamps when presence is true now,
     * and ALSO on the tick where it just became false — that tick is the last
     * instant presence held, so stamping it is what makes the reported age
     * "how long since they left" rather than "how long since I last looked".
     */
    const sample_presence = () => {
        const present = present_now();
        if ( present || was_present ) last_present_at = performance.now();
        was_present = present;
    };
    // Focus/blur and visibility are the events presence actually changes on.
    // 🔴 `blur` must RE-READ `hasFocus()` rather than assume absence: clicking
    // into the cross-origin iframe blurs this window while `document.
    // hasFocus()` stays true, and treating that as "the user left" would
    // rebuild the exact defect this replaces.
    window.addEventListener('focus', sample_presence);
    window.addEventListener('blur', sample_presence);
    document.addEventListener('visibilitychange', sample_presence);
    sample_presence();

    let heartbeat_timer = null;
    const heartbeat_tick = () => {
        if ( disposed ) return;
        // Sampled on every tick as well as on the events above, so a presence
        // change the events happen to miss (focus can move out of an already-
        // blurred parent without a second `blur`) is still noticed within one
        // interval — and noticed LATE rather than early, which delays a stop
        // by at most `HEARTBEAT_INTERVAL_MS` instead of causing a wrong one.
        sample_presence();
        const lastPresenceAgoMs = last_present_at === null ? NaN : performance.now() - last_present_at;
        if ( ! shouldHeartbeat({ visible: document.visibilityState === 'visible', lastPresenceAgoMs }) ) return;
        // Best-effort and silently swallowed — see `session.js#reportActivity`'s
        // own doc comment. A missed beat costs nothing; the next one is only
        // `HEARTBEAT_INTERVAL_MS` away, and there is nothing useful to retry.
        //
        // The wire field is still `lastInputAgoMs`: the Worker only ever
        // treats it as "how long ago the user was last there" (`now - ago`),
        // which is exactly what this now measures, so the endpoint and its
        // tests are unchanged.
        void session.reportActivity(computer.id, Math.round(lastPresenceAgoMs));
    };
    const start_heartbeat = () => {
        if ( disposed || heartbeat_timer !== null ) return;
        if ( document.visibilityState !== 'visible' ) return;
        heartbeat_timer = setInterval(heartbeat_tick, HEARTBEAT_INTERVAL_MS);
    };
    const stop_heartbeat = () => {
        clearInterval(heartbeat_timer); heartbeat_timer = null;
    };
    // 🔴 A hidden tab STOPS heartbeating, not merely skips a tick — the whole
    // point is that the container then has nothing telling it a human is
    // present, so it can cool down server-side. Torn down/rebuilt exactly
    // like `visibilityGatedInterval` above (a bespoke pair rather than reusing
    // that helper directly, since a heartbeat tick takes no elapsed-time
    // argument and needs no per-attempt lifetime — it is simpler to read as
    // its own four lines than as a generic helper bent to fit).
    const on_heartbeat_visibility = () => {
        if ( document.visibilityState === 'visible' ) start_heartbeat();
        else stop_heartbeat();
    };
    document.addEventListener('visibilitychange', on_heartbeat_visibility);
    start_heartbeat();

    // Back after an absence long enough for the computer to have idle-stopped:
    // its runtime may be gone and this frame's URL with it (410 STALE_PREVIEW_URL).
    // Ask the never-waking status probe; boot again only on an explicit "not
    // running". See `../runtime-recheck.js`.
    // 🔴 The frame itself says its runtime is gone. When the computer's
    // container is replaced under an open window (an image rollout, a crash,
    // an idle-stop the user comes back to), the Worker answers the frame's
    // next navigation with a small "Reconnecting…" page that posts
    // `ezil:preview-runtime-stale` (worker `recoverableStalePreview`) instead
    // of the SDK's raw 410 JSON (founder screenshots, 2026-10-04). Mint a
    // fresh URL against the ACTIVE runtime through the normal bounded boot —
    // never re-navigate the dead URL — and at most once per
    // `STALE_RECOVERY_MIN_GAP_MS`, so a URL that keeps coming back stale ends
    // in the boot path's own failure state rather than a loop.
    const STALE_RECOVERY_MIN_GAP_MS = 20_000;
    let last_stale_recovery = 0;
    const on_frame_message = (event) => {
        if ( disposed || ! isCurrentViewerMessage(event, el_iframe.contentWindow, viewer_origin, viewer_attempt) ) return;
        if (event.data?.source === 'ezil-mobile' && event.data?.type === 'peer_state' && ['failed','disconnected'].includes(event.data.state)) relay_renewal?.reconnect();
        if ( event.data?.source === 'ezil-mobile' && event.data?.type === 'stream_vitals' ) {
            const current = event.data.vitals;
            if ( viewerFramesAdvance(viewer_previous, current) ) {
                stale_recoveries = 0;
                relay_renewal?.viewerLive();
                active_display_gate?.viewerLive();
            }
            viewer_previous = current;
            return;
        }
        // A viewer that reports accepted input gives the exact first-input stamp.
        if ( event.data?.source === 'ezil-mobile' && event.data?.type === 'input_accepted' ) { stamp_milestone('first_input'); return; }
        if ( event.data?.type !== 'ezil:preview-runtime-stale' ) return;
        const now = Date.now();
        if ( boot_work ) return;
        if ( stale_recoveries >= 2 || last_stale_recovery !== 0 && now - last_stale_recovery < STALE_RECOVERY_MIN_GAP_MS ) {
            ++attempt;
            active_display_gate?.stop();
            stop_timers();
            render_both({ kind: 'failed', reason: 'desktop_unreachable' });
            show_panel();
            return;
        }
        last_stale_recovery = now;
        stale_recoveries++;
        console.info(`[${PHASE}] the frame's runtime is gone; minting against the active one`);
        telemetry.capture({ eventClass: 'display_failure', site: 'ezil-os:apps/desktop#staleRuntime', code: 'preview_runtime_stale' });
        void start_boot(true);
    };
    window.addEventListener('message', on_frame_message);

    // ── client milestones and time to interactive (round 3) ────────────────
    // `url_received` (the open answered with a URL), `first_frame` (the display
    // gate saw decoded frames: ready) and `first_input` (the first pointer or key
    // the stream accepted). The frame is cross-origin, so the parent sees input
    // only as focus moving into it (window `blur` with the iframe active), unless
    // the viewer posts `input_accepted`. Times run from this window's open.
    let tti = { url: null, frame: null, input: null };
    // Round 6 (CR-3, live 10-30 06:37Z: first_frame_cloudflare on an AWS computer). An AWS
    // observation carries no `path` once the computer is RUNNING (nothing is opening any more),
    // so the last path this attempt saw is kept; an AWS answer that never saw one opened a
    // computer that was already running. `desktop_state.provider` is 'cloudflare-guacamole'
    // for every computer, so it names the path only when the answer was not AWS.
    let tti_path = null;
    let tti_aws = false;
    const opening_path = () => tti_path ?? aws_observation?.path ?? spinner.computerProgress()?.path
        ?? (tti_aws ? 'running' : desktop_state.provider === 'cloudflare-guacamole' ? 'cloudflare' : 'unknown');
    function stamp_milestone (key) {
        if ( disposed ) return;
        const slot = { url_received: 'url', first_frame: 'frame', first_input: 'input' }[key];
        if ( ! slot || tti[slot] !== null || (slot === 'input' && tti.frame === null) ) return;
        const ms = Math.round(performance.now() - t_open);
        tti[slot] = ms;
        if ( key !== 'first_input' ) spinner.stamp(key);
        const path = opening_path();
        if ( key === 'first_frame' ) console.info(`[desktop] tti=${ms} path=${path}`);
        else console.info(`[desktop] ${key}=${ms} path=${path}`);
        // Boot events share a 12-per-page cap with boot_summary, whose trace already
        // records the mint (`mint_ok`): only the two milestones it lacks are sent.
        if ( key !== 'url_received' ) telemetry.capture({ eventClass: 'boot_phase', site: 'ezil-os:apps/desktop#tti', code: `${key}_${path}`, durationMs: ms });
    }
    const on_first_input_blur = () => {
        if ( document.activeElement === el_iframe && el_iframe.getAttribute('src') ) stamp_milestone('first_input');
    };
    window.addEventListener('blur', on_first_input_blur);

    // ── reconnect after a restart or a switch (round 3) ────────────────────
    // A restart gives the desktop a new runtime; the open window must re-open
    // against it (same window, same computer) instead of counting relay failures
    // into "Your desktop isn't answering". Bounded: a second runtime change within
    // `STALE_RECOVERY_MIN_GAP_MS` ends in the ordinary failure + Try again (explicit
    // restart and switch events are user actions and are never throttled).
    let last_runtime_reopen = 0;
    function reopen_on_new_runtime (why) {
        if ( disposed ) return;
        relay_renewal?.stop();
        if ( boot_work ) return; // already re-opening; that open waits for the new runtime
        if ( why === 'relay_runtime_changed' ) {
            const now = Date.now();
            if ( last_runtime_reopen !== 0 && now - last_runtime_reopen < STALE_RECOVERY_MIN_GAP_MS ) {
                ++attempt;
                active_display_gate?.stop();
                stop_timers();
                render_both({ kind: 'failed', reason: 'desktop_unreachable' });
                show_panel();
                return;
            }
            last_runtime_reopen = now;
        }
        console.info(`[${PHASE}] the desktop has a new runtime (${why}); re-opening`);
        telemetry.capture({ eventClass: 'display_failure', site: 'ezil-os:apps/desktop#reconnect', code: why });
        void start_boot();
    }
    // A completed desktop restart is announced with `ezil:desktop-restarted`.
    // Settings → Troubleshoot → Restart desktop, its only sender, was removed
    // on 2026-10-30 (app-code lane A2); the listener stays for any caller of
    // the kept `session.restartDesktop`.
    const on_desktop_restarted = (e) => {
        if ( disposed || e?.detail?.computerId !== computer.id ) return;
        reopen_on_new_runtime('desktop_restarted');
    };
    window.addEventListener('ezil:desktop-restarted', on_desktop_restarted);
    // A switch or a computer restart replaces the machine: watch the server's
    // transition and re-open once it settles (done, or failed back to the old size).
    let transition_watch = null;
    /** The transition whose failure was already turned into a re-open (once each). */
    let reopened_for = null;
    function watch_transition (transitionId) {
        if ( disposed || transition_watch?.active() ) return;
        transition_watch = watchComputerTransition({
            computerId: computer.id, element: el_window, transitionId: transitionId ?? null,
            onSettled: (t) => {
                transition_watch = null;
                if ( disposed ) return;
                console.info(`[${PHASE}] ${t.kind} ${t.phase}; re-opening the desktop`);
                reopen_on_new_runtime(t.kind === 'restart' ? 'restart_settled' : 'switch_settled');
            },
        });
    }
    const on_transition = (e) => {
        if ( disposed || e?.detail?.computerId !== computer.id ) return;
        watch_transition(typeof e.detail.transitionId === 'string' ? e.detail.transitionId : null);
    };
    window.addEventListener(TRANSITION_EVENT, on_transition);

    const stop_runtime_recheck = watchRuntimeOnReturn({
        computerId: computer.id,
        isLive: () => !! el_iframe.getAttribute('src'),
        reboot: () => { void start_boot(); },
        desktopRunning: (id) => session.desktopRunning(id),
    });

    /** RETRY-118: the failure on screen, so an explicit Retry can reset an expired capacity attempt. */
    let last_failure = null;
    /** The user's own "Try again" (never the automatic paths above): see `session.userRetry`. */
    const reopen_after_retry = () => { if ( ! disposed ) void start_boot(); }; // stable: identifies this window to userRetry
    const user_retry = (action) => {
        // 🔴 PHASE B (§6.4): [Open my AWS computer] on a move's failed outcome is the user's choice, and it must never
        // be lost. The surface reads the outcome on its own 5 s poll, up to one 30 s move pause before this window's
        // open loop does, so the loop may still be waiting on the move: `start_boot` would hand that back and the
        // click would do nothing. So the click ends the wait (this attempt ends without painting) and asks afresh,
        // an ordinary open (the D16 hold), once it has stopped.
        if ( action?.openAws === true && boot_work ) {
            const settling = boot_work;
            attempt++;
            own_open?.abort();
            void settling.catch(() => {}).then(() => { if ( ! disposed ) void start_boot(); });
            return;
        }
        void session.userRetry(computer.id, last_failure, reopen_after_retry);
    };
    // ── the ONE opening surface (round 5, D5) ────────────────────────────────
    // `AppSpinner` is the only loading/failure surface in this window. It also
    // carries the legacy `.ezil-boot` hook class, so diagnostics and tests that
    // read the boot panel read this surface; there is no second panel to swap to.
    const spinner = AppSpinner({
        className: 'ezil-boot',
        computerId: computer.id,
        onProgressChange: () => {
            const seen = spinner.computerProgress();
            if ( seen ) aws_observation = seen;
            // Phase B: a read that says the move ended retires the kept moving view, even when it has no view of its
            // own (a commit's Cloudflare placement): a later timeout of the Free computer's open is that open's.
            else if ( aws_observation?.moving === true && spinner.computerMove()?.outcome ) aws_observation = null;
            if ( seen?.path ) tti_path = seen.path;
            if ( seen?.activeAws === true ) aws_seen_active = true;
            // A switch or restart is in flight: re-open again once it settles, and a
            // failure it caused (the old machine stopped under a live desktop) becomes
            // the opening surface, once per transition.
            if ( seen?.transition && ['requested', 'stopping', 'waking'].includes(seen.transition.phase) ) {
                watch_transition(seen.transition.transitionId);
                if ( last_kind === 'failed' && ! boot_work && reopened_for !== seen.transition.transitionId ) {
                    reopened_for = seen.transition.transitionId;
                    reopen_on_new_runtime('transition_in_flight');
                }
            }
            check_aws_wait();
            // Phase B: a move this window stopped waiting on committed after all: open the Free computer now.
            if ( move_wait && ! boot_work && ! disposed && spinner.computerMove()?.outcome === 'committed' ) {
                move_wait = false;
                console.info(`[${PHASE}] the move committed; opening the Free computer`);
                void start_boot();
            }
            if (last_kind === 'progress') show_panel();
        },
        label: `Opening ${ctx.appName || title}…`,
        appName: ctx.appName || title,
        icon: ctx.icon,
        isMigrating: () => session.isComputeMigrating(computer.id),
        isLaunching: () => session.isComputeLaunching(computer.id),
        // Phase B: this window's own open only (its signal), never another surface's loop for the same computer.
        isMoving: () => !! own_open && session.isComputeMoving(computer.id, own_open.signal),
        onRetry: user_retry,
    });
    el_body.appendChild(spinner.el);

    /** The most recent state the surface was given ("still pending" vs "concluded"). */
    let last_kind = null;

    /**
     * While a desktop request is in flight, stop waiting the moment the
     * observation says the computer stopped opening (needs_operator, stopped,
     * paused, ...) or, during a reopen, ten minutes (either clock) have passed.
     * A no-op when no observation exists, i.e. on every non-AWS boot.
     *
     * 🔴 STOPPING THE WAIT STOPS THE ASKING. The abandoned `openDesktop` loop is
     * cancelled, never orphaned: each of its asks runs the server's ensure, which
     * on an UNCONFIRMED + ENROLLMENT_FAILED placement launches a replacement host
     * while this window says it stopped.
     */
    function check_aws_wait () {
        if ( ! aws_stop_wait ) return;
        const { t0, resolve, clock } = aws_stop_wait;
        const verdict = awsBootWaitVerdict({ observation: aws_observation, bootElapsedMs: performance.now() - t0, clock });
        if ( verdict === 'wait' ) return;
        // On the first request only a change this attempt WATCHED happen counts:
        // a computer that already needed attention when the window opened is being
        // recovered by this very open, and cancelling it would strand the user.
        if ( ! clock && ! aws_seen_active ) return;
        aws_stop_wait = null;
        own_open?.abort();
        // The server says stop for this computer: also stop an open this window did
        // not start itself (the paint-time warm the first attempt joined).
        if ( verdict === 'fail' ) session.cancelOpenDesktop(computer.id);
        console.info(`[${PHASE}] stopped waiting for the AWS computer: ${verdict}`
            + ` (stage ${aws_observation?.stage ?? 'unobserved'}, +${Math.round(performance.now() - t0)}ms)`);
        resolve({ ok: false, errorCode: 'timeout', message: `Stopped waiting for the AWS computer (${verdict}).` });
    }

    /** The one place the boot surface is told what to render. */
    function render_both (state, elapsedMs) {
        last_kind = state.kind;
        // During a reopen with no live observation the surface keeps the last
        // observed stage (or says only "still starting"); it never swaps.
        const extra = { reopening: state.kind === 'progress' && !! aws_stop_wait?.clock };
        if ( Number.isFinite(elapsedMs) ) extra.elapsedMs = elapsedMs;
        spinner.render(state, extra);
        if (state.kind === 'progress') show_panel();
    }

    // The `ready_unverified` strip. Attached up front, hidden, for the same
    // reason the drawer is: whether it CAN be shown must be settled before
    // anything could need to show it. It is a sibling of the boot panel, not a
    // child, because it outlives the panel — it is the one thing on screen
    // once the desktop has been revealed without having been checked.
    const notice = DisplayNotice({ onRetry: () => { void start_boot(); } });
    el_body.appendChild(notice.el);

    /** Put the one opening surface on screen (fresh attempts, failures). */
    const show_panel = () => {
        spinner.el.hidden = false;
        // The unverified strip belongs to a revealed desktop; it never sits over the opening surface.
        notice.hide();
    };

    /**
     * Hand the viewport to the desktop.
     *
     * 🔴 The ONLY caller that matters is `reveal()` — i.e. this happens when
     * the desktop frame is on screen, not when a request came back. It is the
     * moment the promise "your computer takes over" is actually true; before
     * it, taking the viewport would mean a boot panel eating the OS.
     *
     * Deliberately does nothing while the window is minimised: the user went
     * somewhere else and must not have the viewport yanked out from under
     * them. `full_view.wants` remembers, and the restore observer below
     * finishes the job when they come back.
     *
     * The DOM work is `full_view.enter()` (`../ui/full-view.js`): the class,
     * `enter_fullpage_mode`, `data-is_fullpage="1"` (which `$.fn.close` reads
     * to decide whether it owes the user a taskbar back), `focusWindow()` (🔴
     * `style.css` gives `.window-app-iframe` `pointer-events: none` until the
     * window is active — a user who clicked the wallpaper during the boot would
     * otherwise get a desktop that renders perfectly and ignores every click),
     * and the drawer's intro flash, since the drawer is now the only chrome on
     * screen. Same writes, same order, as when they lived here.
     */
    function go_fullbleed (why) {
        if ( disposed ) return;
        if ( ! full_view.enter() ) return;
        console.info(`[${PHASE}] full-bleed (${why})`);
    }

    function start_boot (recovery = false) {
        if ( boot_work ) return boot_work;
        if ( ! recovery ) { stale_recoveries = 0; last_stale_recovery = 0; }
        boot_work = perform_boot().finally(() => { boot_work = null; });
        return boot_work;
    }

    async function perform_boot () {
        if ( disposed ) return;
        const my_attempt = ++attempt;
        last_failure = null;
        neko_reachable = false;
        screen_ctl.cancel();
        active_display_gate?.stop();
        active_display_gate = null;
        viewer_attempt = null;
        viewer_origin = null;
        viewer_previous = null;
        stop_timers();
        // A fresh attempt starts on the opening surface, whatever the previous
        // attempt had revealed.
        show_panel();
        // A fresh attempt has established nothing yet, so last attempt's "we
        // could not check" must not linger over it.
        notice.hide();
        running_signal = undefined;
        move_wait = false;
        aws_observation = spinner.computerProgress();
        aws_seen_active = aws_observation?.activeAws === true;
        spinner.stamp(null);
        tti = { url: null, frame: null, input: null };
        tti_path = aws_observation?.path ?? null;
        tti_aws = false;


        if ( desktop_state.configured !== true ) {
            // No provider at all. Do not send a request whose answer is
            // already known, and do not offer a Retry that cannot succeed —
            // both boot surfaces hide the button for this state on purpose.
            console.warn(`[${PHASE}] no desktop provider is configured`);
            render_both(computeBootUiState({ requestStatus: 'not_configured', elapsedMs: 0 }));
            // Terminal: there is no provider to ever mint from, so nothing
            // further will happen on this attempt. `'skipped'`, not
            // `'error'` — this is an honest, known deployment state, not a
            // failure the boot attempted and lost.
            trace.step('not_configured');
            trace.end('skipped');
            return;
        }

        const t0 = performance.now();
        paint = () => {
            if ( disposed || my_attempt !== attempt ) return;
            check_aws_wait();
            render_both(computeBootUiState({
                requestStatus: 'pending',
                elapsedMs: performance.now() - t0,
                confirmedGuacamoleRunning: running_signal,
            }), performance.now() - t0);
        };
        paint();
        tick_timer = setInterval(paint, TICK_MS);

        // The ONE genuine mid-boot signal the browser has. Safe to run while
        // the long request is in flight: the container is already being woken
        // by that request, and this probe never wakes one itself.
        //
        // 🔴 VISIBILITY-GATED (container-billing fix). A backgrounded tab must
        // not keep generating this traffic — `visibilityGatedInterval` tears
        // the interval down while hidden and rebuilds it on visible, rather
        // than merely skipping the body, so a hidden tab produces ZERO polls.
        poll_gate = visibilityGatedInterval(async () => {
            if ( disposed || my_attempt !== attempt ) return;
            const running = await session.desktopRunning(computer.id);
            if ( disposed || my_attempt !== attempt ) return;
            if ( running === true ) {
                running_signal = true;
                poll_gate?.stop(); poll_gate = null;
                console.info(`[${PHASE}] desktop process is up (+${Math.round(performance.now() - t0)}ms)`);
                paint();
            }
            // `undefined` means the probe did not answer. It is NOT recorded
            // as `false`: that would be a negative signal we do not have.
        }, POLL_MS);

        console.info(`[${PHASE}] booting computer ${computer.id} (budget ${DESKTOP_BOOT_TIMEOUT_MS}ms)`);
        // 🔴 ONLY the window's FIRST attempt claims the silent warm `boot.js`
        // fired after paint (see `warm.js`) — an explicit Retry always asks
        // fresh. "Try again" has to mean the network is actually asked again,
        // never a possibly-stale warm result silently replayed; see
        // `warm.js`'s own header for why that split lives there and not here.
        //
        // 🔴 THE SCREEN SIZE TRAVELS ON THIS REQUEST, on both branches. On the
        // warm branch `warm.js` measures it (there is no window yet, so it
        // measures the viewport — the box a full-bleed desktop ends up in); on
        // the retry branch this window measures its own body against the
        // viewport. Both are optional: an unmeasurable environment sends
        // nothing and the container boots at the default it always did.
        //
        // 🔴 On the WARM branch the measurement was taken by `warm.js`, before
        // this window existed, so this side does not know it. `measure_screen()`
        // is the closest thing available and is what the observer will report
        // next; seeding it is what stops the first tick from re-asking. If the
        // two genuinely differ (the viewport changed between the warm and the
        // open), the first settle corrects it — which is exactly what the live
        // path is for.
        const boot_screen_ask = measure_screen();
        const ask_fresh = (movingAnswer) => {
            own_open = new AbortController();
            return session.openDesktop(computer.id, boot_screen_ask, { signal: own_open.signal, ...(movingAnswer ? { movingAnswer } : {}) });
        };
        // The first request ends early only on an observed stage change (see
        // `check_aws_wait`); its own wake loop still owns the clock.
        const first_stop = new Promise(resolve => { aws_stop_wait = { t0, resolve, clock: false }; });
        let res = await Promise.race([my_attempt === 1 ? claimWarm(computer.id) : ask_fresh(), first_stop]);
        // 🔴 PHASE B: the warm (`warm.js`; no window can cancel it) never waits on a move: it hands the moving answer
        // straight back. This window's own open takes the wait over from that answer (a read first, never a second
        // ask back to back), on its own signal, so closing the window ends it. Still the first request's stop.
        if ( my_attempt === 1 && res?.ok !== true && res?.computeMoving === true && ! disposed && my_attempt === attempt ) {
            res = await Promise.race([ask_fresh(res), first_stop]);
        }
        aws_stop_wait = null;

        // 🔴 A TIMEOUT IS NOT A FAILURE WHILE AWS SAYS IT IS STILL OPENING. A cold
        // AWS replace measures 210-250 s against a 215 s budget. While the
        // spinner's `computer.progress` observation reports `activeAws`, ask
        // again — `openDesktop` with the same screen ask, never a warm replay —
        // and keep the panel on progress (the clock and the status poll keep
        // running). Ten minutes (either clock), `needs_operator`, or the reopen
        // cap end it with the existing failure + Try again. With no observation
        // (Cloudflare, native) the verdict is always 'fail': unchanged.
        let aws_reopens = 0;
        let reopen_started_at = null;
        let aws_budget_spent = false;
        // Phase B: 'moving' or 'needs_attention' when this open met a move (read BEFORE `classifyFailure` decides).
        let move_answer = null;
        while ( ! disposed && my_attempt === attempt && ! res.ok ) {
            const reason = computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: res.errorCode }).reason;
            const verdict = awsBootTimeoutVerdict({
                reason, observation: aws_observation, bootElapsedMs: performance.now() - t0, reopens: aws_reopens,
                // The wake loop gave up on its own ten-minute launch/migration clock.
                sessionClockSpent: res.computeLaunching === true || res.computeMigrating === true,
                moving: res.computeMoving === true || res.computeMoveNeedsAttention === true,
            });
            if ( verdict === 'move' ) {
                move_answer = res.computeMoveNeedsAttention === true ? 'needs_attention' : 'moving';
                break;
            }
            if ( verdict === 'budget_spent' ) {
                aws_budget_spent = true;
                console.info(`[${PHASE}] AWS boot budget spent at +${Math.round(performance.now() - t0)}ms`
                    + ` after ${aws_reopens} reopen(s) (stage ${aws_observation?.stage}); showing Try again`);
            }
            if ( verdict !== 'reopen' ) break;
            aws_reopens++;
            reopen_started_at = performance.now();
            console.info(`[${PHASE}] ${res.errorCode} at +${Math.round(reopen_started_at - t0)}ms while the AWS computer`
                + ` is still opening (stage ${aws_observation.stage}, ${aws_observation.countdown || 'no estimate'}); re-opening (#${aws_reopens})`);
            const stopped = new Promise(resolve => { aws_stop_wait = { t0, resolve, clock: true }; });
            paint();
            res = await Promise.race([ask_fresh(), stopped]);
            aws_stop_wait = null;
            own_open?.abort(); // a no-op when the reopen itself answered
        }

        if ( disposed || my_attempt !== attempt ) return;
        stop_timers();

        // 🔴 What the server says the desktop ACTUALLY is. Read BEFORE the
        // `res.ok` branch below returns, and read STRICTLY: an older server
        // omits the field, `readAppliedScreen` answers null, and `stream`
        // keeps its 1920x1080 default — i.e. exactly the behaviour that
        // shipped before any of this existed.
        //
        // This is the ONLY way this side can know the stream's shape. The
        // iframe is cross-origin; its `<video>` cannot be read. Believing the
        // answer is the design, not a shortcut.
        const applied = readAppliedScreen(res.screen);
        if ( applied ) {
            stream.w = applied.width;
            stream.h = applied.height;
            // Seeded with BOTH what the desktop is and what was asked to get
            // it. The second half matters: the server SNAPS, so the box the
            // observer is about to report is not the mode that came back, and
            // without the ask recorded the very first tick after the window
            // opens would re-send the boot measurement and restart the capture
            // pipeline for nothing.
            screen_ctl.seed(applied.width, applied.height, boot_screen_ask);
            refit();
        }

        if ( ! res.ok && move_answer ) {
            // 🔴 PHASE B (§6.4): A MOVE IS NOT A FAILED BOOT. The open was answered by the move: its outcome (the
            // open's loop read it and stopped asking), "still working on it" (its watch ran out), or the open-blocked
            // card (`computeMoveNeedsAttention`, deterministic). The surface shows which, from the move itself; this
            // window never re-opens the AWS computer on its own (under the Free hold that boot uses Free hours).
            last_failure = res;
            move_wait = move_answer === 'moving';
            console.info(`[${PHASE}] the open met a move (${move_answer}) after ${Math.round(performance.now() - t0)}ms; showing the move`);
            telemetry.capture({
                eventClass: 'boot_phase', site: 'ezil-os:apps/desktop#mint',
                code: move_answer === 'needs_attention' ? 'computer_move_needs_attention' : 'computer_moving', durationMs: performance.now() - t0,
            });
            render_both({ ...computeBootUiState({ requestStatus: 'error', elapsedMs: performance.now() - t0, errorCode: res.errorCode }), move: move_answer });
            // Terminal for this attempt: the move, not this window, decides what happens next.
            trace.step('mint_moving');
            trace.end('skipped');
            return;
        }

        if ( ! res.ok ) {
            last_failure = res;
            console.error(`[${PHASE}] boot failed after ${Math.round(performance.now() - t0)}ms: ${res.errorCode}`
                + `${res.message ? ` (${res.message})` : ''}`);
            telemetry.capture({
                eventClass: 'api_failure', site: 'ezil-os:apps/desktop#mint', code: res.errorCode,
                durationMs: performance.now() - t0,
                // 🔴 The SERVER's own words, not just our classification of
                // them. `desktop_unreachable` is one code covering
                // `desktop_frame_http_error_404`, `_410`, `_500` and
                // `desktop_frame_unreachable`, and without this every one of
                // them was recorded identically — which is exactly why ten
                // production failures could not be told apart. `detail` is
                // redacted and capped at 200 chars by `telemetry.js`.
                detail: res.message,
                // FEEDBACK-DIAG: the server's bounded cause and its log line's id,
                // into the local mirror only, so a feedback report carries them.
                reason: res.reason, serverCorrelationId: res.correlationId,
            });
            const failed = computeBootUiState({
                requestStatus: 'error',
                elapsedMs: performance.now() - t0,
                errorCode: res.errorCode,
            });
            // The spinner keeps an active AWS timeout on progress; tell it the
            // window's budget is spent so it shows Try again.
            render_both(aws_budget_spent ? { ...failed, observedBudgetSpent: true } : failed);
            // Terminal: the mint itself failed, so there is no URL to
            // navigate to and nothing further will run on this attempt.
            trace.step('mint_error');
            trace.end('error');
            return;
        }

        tti_aws = res.computeProvider === 'aws-ec2';
        stamp_milestone('url_received');
        console.info(`[${PHASE}] desktop URL in ${Math.round(performance.now() - t0)}ms`
            + ` (${Math.round(performance.now() - t_open)}ms since the window opened;`
            + ` frame confirmed server-side: ${res.frameConfirmed === true})`);
        // Not terminal — the frame check and the display gate below still
        // have to run before this open has a verdict — but a real breadcrumb
        // for how long the mint itself took, which is exactly the "real
        // stage timing" `attrs.phases` was missing entirely before this fix.
        trace.step('mint_ok');

        if ( res.frameConfirmed === true ) {
            // 🔴 NOT `ready`, and this is the change the whole task turns on.
            // The server has confirmed the desktop ORIGIN answers; nothing has
            // yet seen a pixel, and until `start_display_gate` below obtains that,
            // the true statement is the one the panel is already making —
            // "Connecting the display". Rendering `ready` here would put
            // `data-kind="ready"` on the panel while the screen may be blank,
            // which is the claim being deferred.
            //
            // So the clock keeps running (the phase list stays live, and a slow
            // boot still gets its "still working" copy) while the status poll
            // is left stopped — `guacamoleRunning` has nothing further to say
            // once the preview request itself has resolved.
            tick_timer = setInterval(paint, TICK_MS);
            paint();
        } else {
            // 🔴 THE SERVER DID NOT REPORT A CONFIRMED ORIGIN — WHICH IS NOT
            // THE SAME AS THE ORIGIN REFUSING. This branch used to render
            // `frameConfirmed: false` and paint the terminal "Your desktop
            // isn't answering" panel here, and then the very next line
            // navigated the iframe and `settle_frame` asked the question
            // properly, usually getting a yes about six seconds later. The old
            // comment even admitted it ("`settle_frame` re-asks and can still
            // overturn this") — a failure panel you expect to be overturned is
            // not a failure panel, it is a flicker with alarming copy.
            //
            // `openDesktop` flattens "the server checked and said no" and "the
            // server did not check" into one `false` (`data.frame?.confirmed
            // === true`), so this branch genuinely does not know which it has.
            // The honest rendering of not knowing is the `connecting` phase.
            // `settle_frame` below is the only thing that may conclude
            // `desktop_unreachable`.
            //
            // 🔴 G12: and THIS TICK NEVER CONCLUDES IT. It used to pass the raw
            // time since handoff, so at `FRAME_CONFIRM_DEADLINE_MS` (45 s) it
            // painted the terminal "isn't answering" while `settle_frame` was
            // still legitimately asking (its `boot_deadline` is at least 60 s
            // after handover), and a confirm a moment later then revealed the
            // desktop over a failure. Both gates on this navigation reach their
            // own verdicts on their own clocks (`settle_frame`: `boot_deadline`;
            // the display gate: `DISPLAY_BLANK_DEADLINE_MS`), so the tick only
            // paints progress, with the long-boot copy once it is running long.
            //
            // 🔴 MERGE NOTE (A × W3): renders through `render_both`, not
            // `progress.render`. W3 added the `AppSpinner` surface after this
            // branch was written; feeding only the phase panel would leave the
            // spinner showing a state the panel had already moved past, which
            // is exactly the disagreement `render_both` exists to prevent.
            const t_handoff = performance.now();
            paint = () => {
                if ( disposed || my_attempt !== attempt ) return;
                render_both(computeBootUiState({
                    requestStatus: 'success',
                    elapsedMs: Math.min(performance.now() - t_handoff, FRAME_CONFIRM_DEADLINE_MS - 1),
                }));
            };
            tick_timer = setInterval(paint, TICK_MS);
            paint();
        }

        // 🔴 The single navigation. Everything above had to have finished.
        neko_reachable = true;
        relay_renewal?.stop();
        const relay_endpoint = desktop_state.endpoints?.relayRefresh;
        relay_renewal = res.relay && relay_endpoint ? createRelayRenewal({
            state: res.relay,
            refresh: async runtimeId => {
                const response = await fetch(relay_endpoint, { method:'POST', credentials:'same-origin',
                    headers:{'Content-Type':'application/json'},body:JSON.stringify({computerId:computer.id,runtimeId}),
                    signal:AbortSignal.timeout(30000) });
                // The refusal code is in the body (a 200 `{ok:false,error}`, or a 409 from an older route).
                const data = await response.json().catch(() => null);
                return response.ok && data ? data : { ok: false, error: data?.error };
            },
            onRuntimeChanged: () => { if ( ! disposed && my_attempt === attempt ) reopen_on_new_runtime('relay_runtime_changed'); },
            onState: state => {
                if (disposed || my_attempt !== attempt) return;
                el_window.dataset.relayState = state;
                if (state === 'confirming') viewer_previous = null;
                if (state === 'error' && transition_watch?.active()) {
                    // The old machine is going away for a switch or restart: wait in the opening surface.
                    reopen_on_new_runtime('transition_in_flight');
                    return;
                }
                if (state === 'error') {
                    render_both({kind:'failed', reason:'desktop_unreachable'});
                    show_panel();
                    telemetry.capture({eventClass:'api_failure',site:'ezil-os:apps/desktop#relay',code:'relay_refresh_failed'});
                }
            },
        }) : null;
        const viewer_url = new URL(res.url);
        if (viewer_url.origin === 'null' || !['https:', 'http:'].includes(viewer_url.protocol)) {
            render_both({ kind: 'failed', reason: 'desktop_unreachable' });
            show_panel();
            stop_timers();
            trace.end('error');
            return;
        }
        viewer_attempt = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${my_attempt}-${Date.now()}-${Math.random()}`;
        viewer_origin = viewer_url.origin;
        viewer_url.searchParams.set('ezilAttempt', viewer_attempt);
        // AWS bootstrap redirects to `path`, discarding its outer query. The
        // viewer reads its navigation ID from the final document URL; without
        // it every frame report (including renewal confirmation) is rejected.
        if (viewer_url.pathname === '/preview-bootstrap') {
            const destination = new URL(viewer_url.searchParams.get('path') || '/', viewer_url);
            if (destination.origin === viewer_url.origin) {
                destination.searchParams.set('ezilAttempt', viewer_attempt);
                viewer_url.searchParams.set('path', destination.pathname + destination.search + destination.hash);
            }
        }
        el_iframe.src = viewer_url.href;
        // 🔴 THE GATE STARTS HERE, NOT AFTER THE FRAME CHECK. Asking Neko
        // whether a peer is connected is independent of everything
        // `settle_frame` does — it goes to Neko's own API, not to the iframe —
        // so running it second was pure serial cost on every healthy boot. It
        // still cannot RELEASE the desktop until the frame check has confirmed
        // (`gate.frameConfirmed`), so the two gates compose exactly as before;
        // only the waiting overlaps.
        const gate = start_display_gate(my_attempt, res.url);
        active_display_gate = gate;
        el_iframe.addEventListener('load', () => {
            if ( disposed || my_attempt !== attempt ) return;
            if (viewer_origin && viewer_origin !== 'null') el_iframe.contentWindow?.postMessage({ source: 'ezil-shell', type: 'viewer_probe', attempt: viewer_attempt }, viewer_origin);
        }, { once: true });
        // The origin-probe grace never ends before the URL is handed over. A cold
        // AWS host routinely answers past t0 + 215 s, with or without a reopen
        // (the wake loop absorbs a launch for up to ten minutes); a fast mint
        // keeps the original t0 + 215 s.
        settle_frame(my_attempt, res.url, gate, Math.max(
            (reopen_started_at ?? t0) + DESKTOP_BOOT_TIMEOUT_MS, performance.now() + FRAME_ORIGIN_GRACE_MS));
    }

    // ── the handoff ────────────────────────────────────────────────────────
    /**
     * 🔴 THE PANEL COMES DOWN — AND THE VIEWPORT IS TAKEN — ON AN OBSERVATION,
     * NEVER ON AN EVENT OR A TIMER.
     *
     * This replaced the one hole in the whole honesty contract:
     *
     *     el_iframe.addEventListener('load', () => reveal(...), { once: true });
     *     setTimeout(() => reveal(...), 4_000);
     *
     * An iframe fires `load` for an HTTP 500 error page exactly as it does for
     * a working desktop, and cross-origin script cannot read the status code or
     * the document — so `load` only ever proved that the browser finished
     * fetching *something*. The 4s timer proved nothing at all. On 2026-07-31
     * the preview host returned 500 "Proxy routing error" and this window hid
     * its boot panel over the error page and reported ready; with `reveal` now
     * also calling `go_fullbleed`, it would hand the whole viewport to it too.
     *
     * `load` is KEPT — it is the earliest moment worth asking the question. It
     * is no longer the answer. The answer comes from the server, which can make
     * a plain HTTP request to the desktop origin and read its status line
     * (`session.confirmFrame`). Same demotion for the timer: a frame that never
     * fires `load` still gets asked about on a schedule; it never gets believed
     * on one.
     *
     * Three outcomes, all of them honest:
     *   confirmed — panel down, viewport handed over, exactly as before.
     *   refuted   — panel STAYS, failure copy + Retry, window stays windowed on
     *               a usable OS. The user is told their display is not
     *               answering rather than handed an error page full-screen.
     *   no answer — re-asked (bounded backoff) until `boot_deadline`, then
     *               treated as refuted. "We could not confirm your desktop" is
     *               a true statement; an indefinite spinner is not more honest,
     *               and Retry re-runs the whole boot.
     *
     * 🔴 G12: the re-ask rule is the DEADLINE, not an ask count. Until
     * `boot_deadline` an unanswered check is asked again, and so is a negative
     * unless `desktopRunning` says the computer is NOT running (`false`); an
     * unknown status (`undefined`, e.g. its own 12 s timeout) does not refute
     * the desktop. Our own refusals (`FRAME_REFUSALS`) and a computer known to
     * be down still fail at once. While this asks, the opening surface keeps
     * painting progress (see the unconfirmed-handoff `paint`); only this
     * function's terminal branch below may render `desktop_unreachable`.
     */
    function settle_frame (my_attempt, url, gate, boot_deadline) {
        let settled = false;
        let asks = 0;
        let asking = false;
        let retries = 0;
        let retry_timer = null;
        /** The last `desktopRunning` read ('unasked' until a negative asked it), for telemetry. */
        let running = 'unasked';
        const t_start = performance.now();
        const stale = () => settled || disposed || my_attempt !== attempt;

        /** One re-ask, on a bounded backoff, never scheduled past the deadline (the ask AT it is the last). */
        const again = () => {
            const delay = Math.min(FRAME_CONFIRM_RETRY_MS * 2 ** retries, FRAME_CONFIRM_RETRY_MAX_MS);
            retries++;
            retry_timer = setTimeout(() => { retry_timer = null; void ask(); },
                Math.max(0, Math.min(delay, boot_deadline - performance.now())));
        };

        const ask = async () => {
            if ( asking || stale() ) return;
            // A `load` arriving while a re-ask is scheduled asks now instead
            // (the frame just loaded): one chain of asks, never two.
            clearTimeout(retry_timer); retry_timer = null;
            asking = true;
            try {
                asks++;
                const observation = await Promise.resolve(session.observeFrame(computer.id, url))
                    .catch(() => ({ confirmed: undefined }));
                const seen = observation?.confirmed;
                if ( stale() ) return;

                if ( seen !== true ) {
                    const refused = FRAME_REFUSALS.has(observation?.reason);
                    if ( ! refused && performance.now() < boot_deadline ) {
                        if ( seen === undefined ) {
                            // OUR request never landed. That is not an observation
                            // of the desktop, so it decides nothing — ask again.
                            again();
                            return;
                        }
                        // A negative origin probe during startup is not a display
                        // verdict unless the computer is known not to be running.
                        const status = await Promise.resolve(session.desktopRunning(computer.id)).catch(() => undefined);
                        running = String(status);
                        if ( stale() ) return;
                        if ( status !== false && performance.now() < boot_deadline ) {
                            again();
                            return;
                        }
                    }
                    if ( ! refused && running !== 'false' ) {
                        console.warn(`[${PHASE}] gave up confirming the frame after ${asks} asks`
                            + ` (${Math.round(performance.now() - t_start)}ms, boot deadline reached)`);
                    }
                }
                settled = true;

                if ( seen === true ) {
                    // 🔴 NO LONGER THE PATH TO THE VIEWPORT. It used to be, and
                    // that was the remaining hole: a confirmed ORIGIN is not a
                    // confirmed PICTURE. Measured under WebKit, this branch fired
                    // at 4.6s over `videoWidth: 0, paused: true, srcObject: false`
                    // and handed the user a third-party spinner full-screen.
                    //
                    // It is now the RELEASE for the second gate, which is the one
                    // that can actually end the boot and which has been asking
                    // since the navigation. See `start_display_gate`.
                    //
                    // Not terminal on its own — the display gate below is what
                    // actually ends this trace, once IT reaches a verdict.
                    trace.step('confirm_ok');
                    gate.frameConfirmed();
                    return;
                }

                console.error(`[${PHASE}] the frame is not a desktop (confirmFrame -> ${String(seen)})`);
                // G12 instrumentation: the last observation's hop (reason, ORIGIN status), how
                // many asks this took, the last `desktopRunning` read and the time since handover.
                const reason = typeof observation?.reason === 'string' ? observation.reason : undefined;
                const status = Number.isInteger(observation?.status) ? observation.status : undefined;
                telemetry.capture({
                    eventClass: 'display_failure', site: 'ezil-os:apps/desktop#confirmFrame', code: 'frame_not_answering',
                    attrs: { seen: String(seen), ...(reason ? { reason } : {}), ...(status !== undefined ? { status } : {}),
                        asks, running, elapsed_ms: Math.round(performance.now() - t_start) },
                });
                gate.stop();
                stop_timers();
                show_panel();
                render_both(computeBootUiState({
                    requestStatus: 'success',
                    elapsedMs: 0,
                    frameConfirmed: false,
                }));
                // Terminal: the origin never confirmed as a desktop, `gate.stop()`
                // just retired the display gate too, and nothing further will run
                // on this attempt.
                trace.step('confirm_error');
                trace.end('error');
            } finally { asking = false; }
        };

        el_iframe.addEventListener('load', () => { void ask(); }, { once: true });
        // The fallback is for a frame that never fires `load`; once asking has begun
        // the backoff above owns the schedule.
        setTimeout(() => { if ( asks === 0 ) void ask(); }, FRAME_CONFIRM_FALLBACK_MS);
    }

    // ── the display gate ───────────────────────────────────────────────────
    /**
     * 🔴 READY REQUIRES EVIDENCE THAT PIXELS ARRIVED.
     *
     * Everything the boot contract knew before this function existed was about
     * REACHABILITY: the Worker registered a port, the container reports the
     * desktop process up, the desktop origin answers HTTP without an error
     * status. All three can be true of a completely blank screen, and measured
     * under WebKit all three WERE true while the video element had
     * `videoWidth: 0`, `paused: true` and no `srcObject` at all.
     *
     * The browser cannot close that gap. The desktop iframe is cross-origin, so
     * `el_iframe.contentDocument` is null and `video.videoWidth` is not merely
     * hard to reach but forbidden — an attempt throws or silently returns
     * nothing, which is worse than not checking, because it LOOKS like a check.
     *
     * The iframe reports scoped connection and frame counters. Only increasing
     * received bytes and decoded frames from this navigation establish live.
     * Server sessions are diagnostic: another viewer cannot establish readiness
     * here. Missing local progress keeps Opening visible and ends in Retry at
     * the 45-second budget after the origin has confirmed.
     *
     * @returns {{frameConfirmed: () => void, viewerLive: () => void, stop: () => void}}
     */
    function start_display_gate (my_attempt, url) {
        let t_display = performance.now();
        let asks = 0;
        /** Has `computeBootUiState` produced a `ready` for us to spend yet? */
        let frame_ok = false;
        /** A terminal verdict has been rendered; nothing further may act. */
        let done = false;
        /** The desktop is on screen. Once true it is never taken back. */
        let revealed = false;
        /** A `live` observed before the frame check landed, held to be spent. */
        let pending_live = false;
        /** `performance.now()` of the most recent WELL-FORMED `blank`. 0 = never. */
        let last_blank_at = 0;
        /** Have we EVER understood an answer? Only this suppresses `unverified`. */
        let ever_wellformed = false;
        let blank_timer = null;
        /** The armed "ask again" timer, or null while paused/between-schedule. See `schedule_next_ask`. */
        let ask_timer = null;
        /** True once hidden has cancelled or refused a scheduling, so the next visible edge knows to resume. */
        let ask_paused_pending = false;

        // The first gate's verdict, run for real rather than assumed — the two
        // gates compose, and `applyDisplayEvidence` can only ever take this
        // `ready` away, never manufacture one.
        const frame_state = computeBootUiState({
            requestStatus: 'success',
            elapsedMs: 0,
            frameConfirmed: true,
        });

        const alive = () => ! disposed && my_attempt === attempt;
        const age = () => performance.now() - t_display;

        const stop = () => {
            done = true;
            clearTimeout(blank_timer); blank_timer = null;
            clearTimeout(ask_timer); ask_timer = null;
            document.removeEventListener('visibilitychange', on_gate_visibility);
        };

        /**
         * The one place this gate acts, for all three verdicts. Routing every
         * outcome through `applyDisplayEvidence` rather than branching on the
         * evidence directly is deliberate: the mapping from what was observed
         * to what the user is shown lives in one pure, swept-over function, and
         * this function cannot disagree with it.
         *
         * 🔴 IT NEVER RETRACTS. A `failed` verdict arriving after the desktop
         * has been revealed is logged and dropped, not rendered. Pulling a
         * full-bleed desktop out from under someone 40 seconds after handing it
         * to them is a worse outcome than the strip they are already reading,
         * which says we could not check and offers the retry. The path is
         * narrow by construction: revealing early requires that NOTHING was
         * ever understood, so a later `blank` means our plumbing broke, then
         * healed, and only then found a dark screen.
         */
        const settle = (evidence, terminal) => {
            if ( ! alive() || done ) return;
            const state = applyDisplayEvidence(frame_state, evidence);

            if ( state.kind === 'failed' ) {
                if ( revealed ) {
                    console.warn(`[${PHASE}] the display went to "${evidence}" ${Math.round(age())}ms in,`
                        + ' after the desktop was already revealed — leaving it up, with its notice');
                    stop();
                    return;
                }
                stop();
                stop_timers();
                render_both(state);
                // The blank frame is never revealed. The panel stays, over an
                // ordinary window, on an OS with its taskbar still on it.
                show_panel();
                // Terminal: this is the FIRST time this open reached a
                // verdict (the `revealed` branch above already returned for
                // a late failure arriving after a real reveal), and that
                // verdict is "no pixels reached the browser" — a real boot
                // failure, not a partial success.
                trace.step('display_failed');
                trace.end('error');
                return;
            }

            // `ready` or `ready_unverified`: the desktop is shown either way.
            // The difference the user sees is the strip, and only the strip.
            //
            // 🔴 THE CLOCK STOPS HERE, EVEN WHEN THE ASKING DOES NOT. `paint`
            // renders `requestStatus: 'pending'`, so a tick surviving the
            // reveal writes `data-kind="progress"` back over the panel — a
            // hidden panel claiming a boot still in progress under a desktop
            // that is on screen. Caught by boot-test, intermittently, which is
            // the worst way to find out.
            stop_timers();
            render_both(state);
            // 🔴 Hidden synchronously: the iframe is about to take the viewport,
            // and the surface must never paint over a desktop that is now live.
            spinner.el.hidden = true;
            if ( state.kind === 'ready_unverified' ) notice.show();
            else notice.hide();
            go_fullbleed(state.kind === 'ready'
                ? 'the display was observed streaming'
                : 'the display could not be verified');
            revealed = true;
            // Terminal, for the TRACE specifically, the first time this
            // fires — this is the moment the desktop actually became visible
            // to the user, `ready` or `ready_unverified` alike. A LATER call
            // that upgrades `ready_unverified` to `ready` (the poll kept
            // asking after a diagnostic unverified reveal —
            // see `ask()`'s `pending_live`/`frame_ok` handling) re-runs this
            // whole branch, but `trace.step`/`trace.end` are both no-ops
            // once `.end()` has already fired once, so the boot_summary this
            // open produces is the one from the FIRST reveal, not a second
            // row and not a row overwritten out from under it.
            trace.step(state.kind === 'ready' ? 'display_live' : 'display_unverified');
            trace.end('ok');
            if ( state.kind === 'ready' ) stamp_milestone('first_frame');
            if ( state.kind === 'ready' || terminal ) stop();
        };

        /**
         * The blank deadline. The last moment at which this gate is allowed to
         * hold the boot, and the only place `blank` can be reached.
         *
         * 🔴 FRESHNESS, NOT STICKINESS. The predecessor latched a boolean the
         * first time it understood an answer, so one `blank` at t=1s followed
         * by forty-four seconds of unanswerable probe still hid the desktop —
         * on evidence a minute old, which is not an observation, it is a
         * memory. `blank` now needs a well-formed blank from within the last
         * `DISPLAY_BLANK_FRESHNESS_MS`. Missing local frame evidence also
         * ends with Retry; it cannot establish readiness.
         */
        const conclude = () => {
            if ( ! alive() || done ) return;
            const fresh = last_blank_at !== 0
                && performance.now() - last_blank_at <= DISPLAY_BLANK_FRESHNESS_MS;
            if ( fresh ) {
                console.error(`[${PHASE}] nothing is watching this desktop after`
                    + ` ${Math.round(age())}ms (${asks} asks) — no pixels reached the browser`);
                telemetry.capture({
                    eventClass: 'display_failure', site: 'ezil-os:apps/desktop#watch', code: 'no_watcher',
                    durationMs: age(), attrs: { seen: 'blank' },
                });
                settle('blank', true);
                return;
            }
            console.warn(`[${PHASE}] no decoded-frame progress from this viewer after ${Math.round(age())}ms`);
            telemetry.capture({ eventClass: 'display_failure', site: 'ezil-os:apps/desktop#watch',
                code: 'viewer_frames_missing', durationMs: age() });
            settle('blank', true);
        };

        /**
         * 🔴 VISIBILITY-GATED (container-billing fix), same rule as the
         * status poll in `start_boot` above — a backgrounded tab must not
         * keep asking Neko whether anyone is watching. Deliberately NOT built
         * on `visibilityGatedInterval`: this is a self-rescheduling
         * `setTimeout` chain with a variable delay (`DISPLAY_POLL_MS` vs
         * `DISPLAY_POLL_SLOW_MS`), not a fixed-period `setInterval`.
         *
         * 🔴 REFUSING TO ARM A NEW TIMER WHILE HIDDEN IS NOT ENOUGH ON ITS
         * OWN. A timer armed WHILE VISIBLE, due to fire a moment later, does
         * not know the tab has since backgrounded — nothing here can reach
         * into a `setTimeout` already in flight. `on_gate_visibility` below
         * is what closes that gap: it CANCELS an armed `ask_timer` the
         * instant `visibilitychange` fires, rather than letting one more ask
         * through before the pause takes effect. An `ask()` whose FETCH is
         * already in flight when the tab backgrounds is not touched by
         * either path — that request already left the browser, and nothing
         * here can un-send it; its own completion runs `schedule_next_ask`
         * again, which by then correctly sees `hidden` and pauses.
         *
         * 🔴 DOES NOT TOUCH THE DEADLINES. `blank_timer`
         * below are unconditional `setTimeout`s already running on their own
         * wall-clock schedule; this (and `on_gate_visibility`) only ever
         * gate the PERIODIC re-ask — exactly the "only whether it is ticking
         * while hidden" boundary the whole visibility-pause requirement draws.
         */
        const schedule_next_ask = (delay) => {
            if ( document.visibilityState === 'hidden' ) {
                ask_paused_pending = true;
                return;
            }
            ask_timer = setTimeout(() => { ask_timer = null; void ask(); }, delay);
        };

        /**
         * Registered ONCE for the whole life of the gate (not per scheduled
         * ask). Two jobs, symmetric with each other:
         *   - going HIDDEN cancels an already-armed `ask_timer` immediately;
         *   - going VISIBLE again resumes immediately if anything was left
         *     pending, rather than waiting out a delay that measured nothing
         *     real while the tab was backgrounded.
         */
        const on_gate_visibility = () => {
            if ( document.visibilityState === 'hidden' ) {
                if ( ask_timer !== null ) {
                    clearTimeout(ask_timer); ask_timer = null;
                    ask_paused_pending = true;
                }
                return;
            }
            if ( ask_paused_pending && ask_timer === null ) {
                ask_paused_pending = false;
                if ( ! alive() || done ) return;
                void ask();
            }
        };
        document.addEventListener('visibilitychange', on_gate_visibility);

        const ask = async () => {
            if ( ! alive() || done ) return;
            asks++;
            const seen = await session.confirmDisplay(computer.id, url);
            if ( ! alive() || done ) return;

            if ( seen === 'blank' ) { ever_wellformed = true; last_blank_at = performance.now(); }

            // Server sessions only establish service health. This document's
            // decoded-frame telemetry is the sole source of a live verdict.
            if (viewer_origin && viewer_origin !== 'null') el_iframe.contentWindow?.postMessage({ source: 'ezil-shell', type: 'viewer_probe', attempt: viewer_attempt }, viewer_origin);
            // 'blank' is a real answer and 'unknown' is not — but neither ends
            // the wait on its own. A desktop that has only just been navigated
            // to has not had time to negotiate WebRTC, so an early `blank` is
            // expected and means nothing yet.

            if ( frame_ok && age() >= DISPLAY_BLANK_DEADLINE_MS ) { conclude(); return; }

            // The unverified reveal is timer-driven rather than checked here on
            // purpose: an ask that hangs burns `session.js`'s 12s budget, and a
            // deadline only tested when an ask RETURNS is a deadline a hung
            // probe can walk straight through. (It did: settle went to 29.7s.)

            schedule_next_ask(age() < DISPLAY_POLL_SLOW_AFTER_MS ? DISPLAY_POLL_MS : DISPLAY_POLL_SLOW_MS);
        };

        // 🔴 BOTH DEADLINES ARE TIMERS, for the same reason. Checking one only
        // when an ask RETURNS makes it a deadline the transport can walk
        // through: an ask that hangs holds the boot open past it, and the one
        // case that reaches here with `ever_wellformed` already true — a blank
        // observed early, then a probe that goes silent — has no unverified
        // escape hatch by design (the user is waiting on their desktop, not on
        // us). Without this timer that boot would wait forever.


        void ask();

        return {
            viewerLive () {
                if ( ! alive() || done ) return;
                ever_wellformed = true;
                if ( frame_ok ) settle('live', true);
                else pending_live = true;
            },
            /**
             * `settle_frame` has obtained the FIRST gate's `ready`. Only now may
             * anything this gate observed be turned into UI.
             */
            frameConfirmed () {
                if ( ! alive() || done || frame_ok ) return;
                frame_ok = true;
                t_display = performance.now();
                blank_timer = setTimeout(() => { blank_timer = null; conclude(); }, DISPLAY_BLANK_DEADLINE_MS);
                // 🔴 Whatever the frame check left on the panel, the true
                // statement until this gate settles is "Connecting the
                // display" — so put the live progress painting back. This
                // matters on one real race: the server's own probe can refute a
                // frame that the browser's re-ask then confirms a moment later,
                // and without this the user would sit under "Your desktop isn't
                // answering" for the whole display wait and then be handed a
                // working desktop.
                show_panel();
                stop_timers();
                tick_timer = setInterval(paint, TICK_MS);
                paint();

                if ( pending_live ) { settle('live', true); return; }
                },
            stop,
        };
    }

    // ── minimise ───────────────────────────────────────────────────────────
    /**
     * 🔴 Order matters. The fullpage exit un-hides the taskbar (creating it if
     * it is somehow gone) and restores the window head; only THEN does
     * `hideWindow` have a taskbar item to animate into and the user a way
     * back. Reversed, the window shrinks toward a hidden dock and the OS looks
     * empty.
     *
     * 🔴 CHROME ONLY — `exit_fullpage_chrome`, never `exit_fullpage_mode`.
     * This is the one line that caused the restore flicker the owner reported,
     * and `UIDesktopFullpage.js` has prescribed the chrome-only call in prose
     * since the two halves were split (W2 item 4) — the prescription was never
     * followed, and `exit_fullpage_chrome` had ZERO production callers.
     *
     * The mechanism, measured on the built bundle in a real Chromium at a
     * 1280x860 viewport (`shell/seam-minimise-browser-test.mjs` GROUP 5 now
     * holds these numbers):
     *
     *   `exit_fullpage_mode` also runs `reset_window_size_and_position`, so the
     *   window was reset to its stashed pre-full-bleed box BEFORE `hideWindow`
     *   ran. `hideWindow` snapshots `data-orig-width/height` from the window's
     *   CURRENT on-screen size at the instant it is called, so it recorded
     *   960x570 instead of the real 1280x860. On restore `showWindow` animated
     *   0x0 -> 960x570 over its own 0.2s transition — a full, smooth animation
     *   to the WRONG size — the window sat there ~40ms, and then SNAPPED to
     *   1280x860 in a single frame:
     *
     *       t=202ms   960x570   inline=960px/570px   fullbleed=false
     *       t=243ms   960x570   inline=100%/100%     fullbleed=true   <- go_fullbleed
     *       t=263ms  1280x860   inline=100%/100%     transition=none  <- SNAP
     *
     *   The snap is instant rather than animated because `showWindow` tears the
     *   transition down at 250ms (UIWindow.js) — 7ms after `go_fullbleed`'s
     *   220ms timer writes `100%`. Grow-to-small-box, pause, jump-to-full is
     *   exactly the reported flicker.
     *
     * Calling the chrome half instead means geometry never leaves full-bleed
     * while the window is hidden, so `data-orig-*` records the real full-bleed
     * size and the restore animates straight to it. `go_fullbleed`'s write at
     * 220ms then resolves to the same box it is already animating toward, so
     * there is nothing left to snap. It also leaves the `ezilPrevFp*` stash
     * intact (`reset_window_size_and_position` consumes it), so a later close
     * still restores the pre-full-bleed geometry correctly.
     */
    function minimise_to_taskbar () {
        // `full_view.minimise()` (`../ui/full-view.js`) is the body this
        // function used to have: guarded, because this handler is reachable
        // from a window that never went full-bleed (the drawer exists from the
        // moment the window does), so a windowed window only hides; a
        // full-bleed one drops the class (so the restore observer's
        // `go_fullbleed` is not turned away by its own already-full-bleed early
        // return) and calls `exit_fullpage_chrome` before `hideWindow`.
        full_view.minimise();
    }

    // ── the two window-control hooks ───────────────────────────────────────
    // This window's minimise and expand are not `hideWindow()` and
    // `scale_window()`; they are the two functions in this file, which know
    // about full-bleed. Without these hooks only the control DRAWER reached
    // them, so the very same window behaved one way from its tray and another
    // way from its titlebar and titlebar context menu:
    //
    //   minimise — the head button and the context menu both call
    //     `minimize_window` -> `hideWindow()`, which hides a FULL-BLEED window
    //     without first restoring the taskbar it is covering. The window
    //     shrinks toward a dock that is not on screen and the OS looks empty.
    //     `minimise_to_taskbar` above has the ordering and the reasoning.
    //
    //   expand — there was no head button at all (see `show_maximize_button`
    //     in the `UIWindow` options above), because upstream's `scale_window`
    //     would have written a competing geometry.
    //
    // 🔴 The hooks are read by `UIWindow.js` (`minimize_window` and
    // `scale_window`), which is Puter-derived and must not learn what
    // `ezil-fullbleed` is. This is the seam that keeps that true: the generic
    // file asks "does this window minimise/expand itself?", and only this
    // file, which owns full-bleed, answers yes. Every other window in the OS
    // is unaffected and keeps upstream's behaviour exactly.
    //
    // 🔴 MERGE NOTE — `_ezil_minimise` MUST RETURN TRUTHY. The two branches
    // that arrived at this seam disagreed about its shape. `minimize_window`
    // (W2, on `main`) consults the RETURN VALUE and falls through to
    // `hideWindow()` when it is falsy, so the `() => { minimise_to_taskbar(…); }`
    // form — which returns `undefined` — would minimise here and then be
    // minimised AGAIN generically, on every head-button and context-menu
    // press. The contract is: no arguments, return truthy the moment, and only
    // the moment, this file has actually handled the minimise.
    //
    // `scale_window` uses the plain `typeof` test instead (it has no
    // fall-through to guard), so `_ezil_maximise` needs no return value.
    el_window._ezil_minimise = () => {
        minimise_to_taskbar(el_window);
        return true;
    };
    el_window._ezil_maximise = () => { go_fullbleed('expand button'); };

    // Coming back from the taskbar must return to full-bleed, or a desktop
    // that WAS full-bleed reopens as a 680x380 box (that is what
    // `exit_fullpage_mode` left it at). `showWindow` has no hook of its own,
    // so watch the attribute it writes — which keeps this entirely inside EZiL
    // code and leaves the whole-file UIWindow.js port untouched.
    //
    // 🔴 Gated on `full_view.wants`. A window minimised WHILE IT IS STILL
    // BOOTING was never full-bleed, and restoring it must not hide the taskbar
    // to show a progress panel.
    const observer = full_view.watch_restore(() => {
        if ( full_view.wants ) {
            // After showWindow's 0.2s geometry transition, so the window
            // grows back to full-bleed instead of jumping. `go_fullbleed`
            // re-checks `disposed` and the minimised state itself, and
            // restores `data-is_fullpage` (which exit_fullpage_mode removed)
            // so a later close() still knows to bring the taskbar back.
            setTimeout(() => go_fullbleed('restored from the taskbar'), 220);
            // 🔴 And RECONCILE. A restore is the one moment this side knows it
            // may have been away while something else changed the desktop
            // underneath it — a troubleshoot restart resets the container to
            // 1920x1080 and sets no `NEKO_SCREEN`, and a warm container can be
            // handed to a window that never sized it. Before this the shell had
            // no way to find out: `stream` is written only by the boot
            // read-back and by a successful resize, and the controller's dedup
            // is seeded with the boot ASK, so every later measurement was
            // dropped as settled against a belief that had stopped being true
            // and the picture stayed letterboxed to an aspect the stream did
            // not have.
            //
            // Deliberately a READ (`getScreen`), not a re-ask. A set restarts
            // the capture pipeline; an observation costs two loopback calls
            // inside a container that is already running, which is what makes
            // it affordable on a path a user can trigger repeatedly.
            //
            // Fire-and-forget and completely silent on failure: a restore must
            // never wait on the network, and a reconcile that did not answer
            // leaves the previous belief in place — stale, but strictly better
            // than a guess.
            reconcile_screen('restored from the taskbar');
        }
    });

    // ── app switching wiring ─────────────────────────────────────────────────
    // See the constants block above for the feature-detection rule. Only
    // computed once, up front, so the drawer either offers real buttons or
    // none — never buttons that are wired up after the fact.
    const focus_endpoint = session.payload()?.desktopState?.endpoints?.focus;
    let switch_in_flight = false;

    /**
     * Two-phase honest status, surfaced in the drawer's own title slot while
     * it is expanded (the drawer has no separate status area — see
     * `attach_app_drawer`'s markup, which is upstream-derived and not this
     * task's to restructure). Restores the real title when done; the
     * collapse timers already hide it the rest of the time.
     */
    async function switchApp (app, label, el) {
        if ( switch_in_flight || disposed || ! focus_endpoint ) return;
        switch_in_flight = true;
        const el_title = el.querySelector('.dashboard-app-drawer-title');
        const restore_title = () => { if ( el_title ) el_title.textContent = title; };
        if ( el_title ) el_title.textContent = `${label}…`;

        const t0 = performance.now();
        const ok = await session.focusApp(computer.id, app, FOCUS_TIMEOUT_MS);
        if ( disposed ) { switch_in_flight = false; return; }

        if ( ok !== true ) {
            if ( el_title ) {
                el_title.textContent = ok === undefined ? "Couldn't reach your computer" : 'Your computer refused that';
                setTimeout(restore_title, 2_500);
            }
            switch_in_flight = false;
            return;
        }

        // Real signal (round trip) done; the encoder is not. Wait out the
        // rest of the measured floor before saying anything is visible.
        const remaining = Math.max(0, FOCUS_LEGIBLE_ESTIMATE_MS - (performance.now() - t0));
        await new Promise((r) => setTimeout(r, remaining));
        if ( disposed ) { switch_in_flight = false; return; }
        // This is a live WebRTC/Neko stream, not a static iframe: the encoder
        // catching up is what makes the switch visible, and there is nothing
        // here to reload. Only the label is honest progress — "should be", not
        // "is": nothing here can observe the pixel.
        if ( el_title ) {
            el_title.textContent = 'It should be in front now';
            setTimeout(restore_title, 2_500);
        }
        switch_in_flight = false;
    }

    // ── the control tray ───────────────────────────────────────────────────
    // Attached AFTER the window exists and BEFORE the boot starts, so that
    // whether there IS a way out of full-bleed is known before we could ever
    // enter it — and so `go_fullbleed` has a drawer to flash the moment it
    // fires.
    //
    // 🔴 `flash_on_attach: false`. While the window is windowed its own head
    // is the chrome and the drawer is hidden by CSS; playing the intro here
    // would animate an invisible element and spend the one gesture that
    // teaches where the controls live on a moment the user has no use for it.
    // `go_fullbleed` plays it instead, when the drawer becomes the only way
    // out.
    const drawer_actions = [
        {
            id: 'minimize',
            label: 'Minimise',
            svg: MINIMISE_SVG,
            onClick: minimise_to_taskbar,
        },
        // Settings drops in here in a later wave — the drawer renders
        // whatever this array contains, in order, before Close.
    ];
    if ( focus_endpoint ) {
        for ( const app of FOCUS_APPS ) {
            drawer_actions.push({
                id: `focus-${app.id}`,
                label: app.label,
                svg: app.svg,
                onClick: (el) => { void switchApp(app.id, app.label, el); },
            });
        }
    }
    // Browser tools (`./browser-tools.js`): the shared Browser tools on this computer, drawn only while the server
    // publishes their route. The head carries the button while windowed; the drawer's tray carries it in full view.
    const browser_tools_endpoint = session.payload()?.desktopState?.endpoints?.browserTools;
    let browser_tools = typeof browser_tools_endpoint === 'string' && browser_tools_endpoint.startsWith('/api/shell/') && computer?.id
        ? mountBrowserToolsPanel(el_body, createBrowserTools({ endpoint: browser_tools_endpoint, computerId: computer.id }))
        : null;
    if ( browser_tools ) {
        drawer_actions.push({ id: 'browser-tools', label: BROWSER_TOOLS_LABEL, svg: BROWSER_TOOLS_SVG, onClick: () => browser_tools?.toggle() });
        const el_window_head = el_window.querySelector(':scope > .window-head');
        if ( el_window_head ) {
            const el_tools_btn = document.createElement('button');
            el_tools_btn.type = 'button';
            el_tools_btn.className = 'ezil-browser-tools-btn';
            el_tools_btn.textContent = BROWSER_TOOLS_LABEL;
            // A double-click on the head toggles the window's size; on this button it is two clicks, nothing else.
            el_tools_btn.addEventListener('dblclick', (e) => { e.stopPropagation(); });
            el_tools_btn.addEventListener('click', (e) => { e.stopPropagation(); browser_tools?.toggle(); });
            el_window_head.appendChild(el_tools_btn);
        }
    }
    const drawer = attach_app_drawer(el_window, {
        title,
        icon: ctx.icon,
        flash_on_attach: false,
        actions: drawer_actions,
    });
    if ( ! drawer ) {
        // The drawer failing to attach means a full-bleed window with no exit.
        // Staying windowed is worse-looking and strictly better than trapping
        // the user inside their container. Now that full-bleed is something
        // this file opts INTO, refusing is a flag rather than a reversal —
        // there is no window of time in which the taskbar is already gone.
        console.error(`[${PHASE}] control drawer did not attach — this window will stay windowed, over the taskbar`);
        telemetry.capture({
            eventClass: 'window_error', site: 'ezil-os:apps/desktop#drawer', code: 'drawer_attach_failed',
        });
        full_view.forbid();
    }

    /**
     * 🔴 THE CLOSE RELEASES THE CONTAINER. Best-effort, fire-and-forget.
     *
     * Before this, closing a desktop window released NOTHING: `dispose()`
     * below stopped the heartbeat and that was the entire server-side
     * consequence of a close. The container then sat for `IDLE_STOP_MS`
     * (10 minutes, worker/src/index.ts) plus an alarm tick before anything
     * noticed the beats had stopped — a user who closed their desktop was
     * billed for ten more minutes of a machine nobody was looking at. This
     * says "the user has gone" out loud instead of letting a ten-minute
     * silence say it, which takes the same close down to at most one flush
     * alarm (<=60s).
     *
     * ── It cannot hang or fail the close ────────────────────────────────────
     * Three independent reasons, because "must never block the close" is a
     * contract and not a hope:
     *
     *   1. NOT AWAITED. `void` on a call whose promise nobody holds. The
     *      `on_before_exit` hook below awaits `dispose()` only, so `$.fn.close`
     *      dismantles the window on its own schedule regardless of what this
     *      request is doing — a dead network cannot leave a window on screen.
     *   2. BOUNDED ANYWAY. `session.releaseDesktop` -> `reportActivity` ->
     *      `request()` carries `STATUS_TIMEOUT_MS` as an `AbortSignal.timeout`,
     *      so even the promise nobody awaits cannot outlive it.
     *   3. CANNOT THROW AT ALL. `session.js#request` converts every transport
     *      failure into a value and never rejects; the `try`/`.catch` here are
     *      belt-and-braces for a future edit of that file, not for a failure
     *      mode that exists today. `dispose()` must be reachable even if this
     *      line blows up.
     *
     * ── What it is NOT ──────────────────────────────────────────────────────
     * NOT a destroy/terminate verb. See `session.js#releaseDesktop`: this is
     * the ordinary activity transport reporting that presence ended, and the
     * Worker's own idle-stop path (with its `/proc/loadavg` busy probe and its
     * mandatory successful final workspace flush) still decides entirely on
     * its own whether that means stop. The shell has never been able to
     * destroy a container and still cannot.
     *
     * NOT wired to minimise. `minimise_to_taskbar` above does not call this or
     * `dispose`, and the heartbeat keeps running: a minimised desktop is still
     * open and the user is coming back to it.
     *
     * NOT wired to `ezil:teardown`. That event means the shell is REBUILDING
     * the desktop around a window it orphaned (`../boot.js#ensure_intact`),
     * and a rebuilt window is about to want the very same container — see the
     * `ezil:teardown` listener at the bottom of this function. Only a genuine
     * close releases.
     */
    const release_container = () => {
        if ( ! computer?.id ) return;
        // 🔴 The computer, not this window, is what a release would stop. Another
        // window still showing it (the Code editor, a second Browser, an app
        // preview) means presence has NOT ended. Production 2026-10-04: a close
        // released the computer in the same second two windows were opened on
        // it, and the stop that followed left them on 410 STALE_PREVIEW_URL.
        // Only a window that shows the computer in a frame counts. Settings and
        // the App Store are stamped with the current computer too, but use
        // nothing in it, and must not keep it running after a Switch (the same
        // rule `ui/Settings/tabs/computers.js` uses for its sandbox windows).
        // Code and Preview create their frame at open, before the mint.
        const others = [...document.querySelectorAll('.window[data-ezil-computer-id]')]
            .filter(w => w !== el_window && w.getAttribute('data-ezil-computer-id') === String(computer.id)
                && w.querySelector('.window-app-iframe') !== null);
        if ( others.length > 0 ) {
            console.info(`[${PHASE}] close: ${others.length} other window(s) still use this computer — not releasing it`);
            return;
        }
        // Feature-detected FIRST, exactly like the heartbeat: a deployment
        // without `endpoints.activity` gets no request and no telemetry — an
        // older server is not a failure, it is an older server.
        if ( ! session.activityEndpoint() ) {
            console.info(`[${PHASE}] close: this deployment publishes no activity endpoint — nothing to release to`);
            return;
        }
        try {
            void session.releaseDesktop(computer.id).then((released) => {
                if ( released === true ) {
                    console.info(`[${PHASE}] close: released the container (presence reported ended)`);
                    return;
                }
                // `false` (the server answered and refused) and `undefined`
                // (our request never landed) are the same thing from here:
                // the release was not recorded, the window is closed anyway,
                // and the 10-minute idle path is still there as the backstop.
                console.warn(`[${PHASE}] close: release was not recorded — the container will idle-stop on its own instead`);
                telemetry.capture({
                    eventClass: 'window_error', site: 'ezil-os:apps/desktop#close', code: 'release_failed',
                });
            }).catch(() => {
                telemetry.capture({
                    eventClass: 'window_error', site: 'ezil-os:apps/desktop#close', code: 'release_failed',
                });
            });
        } catch {
            telemetry.capture({
                eventClass: 'window_error', site: 'ezil-os:apps/desktop#close', code: 'release_failed',
            });
        }
    };

    // ── teardown ───────────────────────────────────────────────────────────
    /** Everything that must stop, whichever way this window ends. */
    const dispose = () => {
        spinner.dispose();
        disposed = true;
        // Ends a Browser tools session the panel still holds, with its own handle, in the background.
        void browser_tools?.dispose();
        browser_tools = null;
        transition_watch?.stop();
        window.removeEventListener('ezil:desktop-restarted', on_desktop_restarted);
        window.removeEventListener(TRANSITION_EVENT, on_transition);
        window.removeEventListener('blur', on_first_input_blur);
        // A closed window stops its own in-flight open (a reopen or a Try again).
        own_open?.abort();
        relay_renewal?.stop();
        document.removeEventListener('visibilitychange',on_relay_return);
        window.removeEventListener('online',on_relay_online);
        stop_timers();
        // Activity heartbeat (container-billing fix) — this window is the
        // only thing keeping it alive. Stopping the beats is what lets the
        // container cool down on the 10-minute idle path; `release_container`
        // above is what makes a real CLOSE not have to wait for it. Teardown
        // paths that are not a close (`ezil:teardown`) reach only this line,
        // which is the pre-existing, correct behaviour for them.
        stop_heartbeat();
        stop_runtime_recheck();
        window.removeEventListener('message', on_frame_message);
        window.removeEventListener('focus', sample_presence);
        window.removeEventListener('blur', sample_presence);
        document.removeEventListener('visibilitychange', sample_presence);
        document.removeEventListener('visibilitychange', on_heartbeat_visibility);
        observer.disconnect();
        // The aspect-fit observer holds a reference to the window body; a
        // window that is going away must not leave one behind. Null when the
        // environment has no ResizeObserver — see where it is created.
        fit_observer?.disconnect();
        window.removeEventListener('ezil:teardown', dispose);
        // The window can close (or be torn down) mid-boot, before ANY of the
        // terminal points above ever fires — a user closing the boot panel,
        // `../boot.js`'s `ensure_intact` rebuilding the desktop out from
        // under an orphan. Without this the trace would sit open until
        // `registry.js`'s bounded fallback finally closes it as `'unknown'`,
        // minutes later. `'skipped'`: the boot was abandoned, not failed and
        // not completed. No-op if a terminal point already ended it —
        // `trace.step`/`trace.end` are both idempotent after `.end()`.
        trace.step('disposed');
        trace.end('skipped');
    };

    // `$.fn.close` awaits this before it dismantles anything, so it is the one
    // place guaranteed to run exactly once per close.
    el_window.on_before_exit = async () => {
        // Closing while ANOTHER window (Code, since 2026-10-30) is in full
        // view must not give the taskbar back over it. A no-op whenever this
        // is the only full window, i.e. in every state that existed before.
        full_view.prepare_close();
        // Release BEFORE tearing down, so the request is issued while
        // everything it needs still exists — and NOT awaited, so a slow or
        // dead network cannot delay the close by one frame. See
        // `release_container`'s own comment for the full contract.
        release_container();
        dispose();
        return true;
    };

    // The other way a window ends: something removed it from the document
    // without closing it, and the shell is rebuilding the desktop (see
    // `ensure_intact` in ../boot.js). `$.fn.close` never runs in that case, so
    // without this the orphan keeps polling and its in-flight boot keeps
    // racing the rebuilt window for the same container.
    window.addEventListener('ezil:teardown', dispose);

    void start_boot();
    return el_window;
}

export default openDesktopWindow;
