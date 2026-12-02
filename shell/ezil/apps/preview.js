import { selectRuntimeAdapter, watchNativeSurface } from '../native-runtime.js';
// preview.js — EZiL-authored. Not Puter code.
//
// The Preview window: the user's own app, over plain HTTP, in an iframe.
// Companion to `desktop-window.js` (the full streamed Linux desktop) — same
// sandbox, a different transport. docs/PLATFORM-NOTES.md §6: there is no UDP
// path to a Cloudflare Container, so the WebRTC desktop is relayed through
// TURN no matter what, while anything renderable as a web page reaches this
// window as a plain reverse-proxied HTTP response. **That makes this window
// the lower-latency way to look at the user's own app whenever the app is a
// web page** — it is easy to under-rate because it is "just an iframe".
//
// ── Where the URL comes from ────────────────────────────────────────────────
// `session.previewUrl(computerId)` -> `POST /api/shell/preview-url` ->
// `cloudflareGuacamole.appPreviewUrl`, which checks ownership, ensures the
// container's port 3002 is exposed, and mints a `/preview-bootstrap?token=…`
// URL for the app-preview bridge host.
//
// 🔴 This file was originally written against a DIFFERENT guess: that
// `session.openDesktop()` would grow an `appPreviewUrl` field. It never did —
// the URL landed behind its own route instead — so every open of this window
// fell through to `show_unavailable()` and the Preview window silently never
// worked. The seam is closed; the note survives because "the field my sibling
// task will add" is exactly the kind of assumption that fails quietly.
//
// ── 🔴 Mint the token per window-open — NEVER reuse an earlier one ─────────
// The app-preview URL carries a bootstrap token good for FIVE MINUTES
// (`APP_PREVIEW_BOOTSTRAP_TOKEN_MAX_AGE_MS`, enforced by the Worker's
// `verifyPreviewBootstrapToken`; the same reason the removed
// `/computer/[id]` canvas refetched the full desktop's URL on a
// timer). A page can sit open for a long time between load and the user
// actually clicking the Preview icon, so a URL captured at boot-payload time —
// or cached from a PRIOR window-open — is routinely already dead by the time a
// window would use it. The symptom is a blank window and
// `preview_bootstrap_token_expired`, with nothing in the UI able to explain it.
//
// The protection is STRUCTURAL, not a TTL check. Three properties, and all
// three have to hold:
//
//   1. this file never stores a URL in module state;
//   2. it never reads one from `session.payload()` (the server deliberately
//      puts none there — see `boot-payload.ts`);
//   3. `el_iframe.src` is assigned EXACTLY ONCE per `start_boot()`, and
//      nothing ever re-navigates it. An earlier draft had an app-switcher
//      here that re-assigned `el_iframe.src` to force a repaint — which would
//      have re-requested `/preview-bootstrap` with a token minted minutes ago.
//      That switcher is gone (see the note below), and this is the reason it
//      must not come back in this form.
//
// Re-opening a closed instance re-runs `start_boot()` (registry's
// single-instance restore only re-focuses a window that is still open), so
// every genuine open mints fresh.
//
// ── Why there is no app switcher in THIS window ─────────────────────────────
// There was one, mirroring the desktop window's. It does not belong here, for
// a reason that is easy to miss: this iframe shows the user's DEV SERVER over
// HTTP (container port 3002), not the X session. Raising Chromium's window
// inside the container changes what the WebRTC DESKTOP stream shows and has no
// effect whatsoever on what this iframe renders. A control that reports
// success and visibly changes nothing is worse than no control. The switcher
// lives in `desktop-window.js`, where the thing it moves is the thing on
// screen.
//
// ── 🔴 Frame honesty, inherited — not reinvented ────────────────────────────
// `desktop-window.js` was fixed after an iframe reported `ready` over an HTTP
// 500 "Proxy routing error" — `load` fires identically for an error page and
// a real one, and cross-origin script can read neither the status nor the
// document. The fix there is "ask the server, never trust `load`"
// (`session.confirmFrame`, gated through `computeBootUiState`'s
// `frameConfirmed` branch). This file reuses BOTH exactly, unmodified,
// against the app-preview URL instead of the desktop URL — not a parallel
// re-implementation. See `settle_frame` below, which is `desktop-window.js`'s
// `settle_frame` with the desktop-specific full-bleed handoff removed and
// nothing about the honesty gate touched.
//
// 🔴 An earlier version of this comment warned that `confirmFrame`'s
// `isOwnDesktopOrigin` pin was scoped to the desktop origin and would refuse a
// healthy preview forever. That turned out to be WRONG about the cause and
// RIGHT about the risk. The pin is deliberately port- and token-agnostic and
// always accepted this host. The false negative was one function further on:
// `probeDesktopFrame` stripped the query string before probing — correct for
// the desktop, whose query is a credential; fatal here, where the query IS the
// key to the document, so the Worker answered 401 to every probe of a
// perfectly healthy preview. Fixed, with both directions proven, in
// `app/src/server/lib/app-preview-frame-honesty.test.ts`. Nothing in this file
// needed to change — which is the point: the gate is the server's, and this
// window just asks.

import session, { DESKTOP_BOOT_TIMEOUT_MS } from '../session.js';
import telemetry from '../telemetry.js';
import { computeBootUiState, FRAME_CONFIRM_DEADLINE_MS } from '../boot-phases.js';
import AppSpinner from '../ui/app-spinner.js';
import UIWindow from '../../src/UI/UIWindow.js';
import { previewTargetUrl } from './preview-target.js';

const PHASE = 'ezil-os:preview';

/** How often the UI re-derives its phase from elapsed time. */
const TICK_MS = 250;
/** How often the cheap status probe runs. It does NOT wake a container. */
const POLL_MS = 2_000;

/**
 * Probe early without depending on iframe load. With immediate unknown replies,
 * asks fall at 300, 900, 2100, 4000, 5500 and 7000 ms: retain the old late
 * retry window while adding three early opportunities. Requests are serial;
 * the existing handoff deadline also caps slow/in-flight replies.
 * Keep this schedule in step with the other Code/Preview window.
 */
const FRAME_CONFIRM_DELAYS_MS = [300, 600, 1_200, 1_900, 1_500, 1_500];
const FRAME_CONFIRM_ATTEMPTS = FRAME_CONFIRM_DELAYS_MS.length;

/**
 * Open the Preview window.
 *
 * @param {object} ctx
 * @param {object} ctx.payload      `window.__EZIL_BOOT__`
 * @param {object} ctx.computer     `payload.computer`
 * @param {object} ctx.desktopState `payload.desktopState`
 * @param {string} [ctx.icon]       The launching descriptor's icon.
 * @param {string} [ctx.appName]    The launching descriptor's `name` — this
 *   window's TITLE. See the `title` assignment in the body.
 * @returns {Promise<HTMLElement|null>}
 */
export async function openPreviewWindow (ctx = {}) {
    // `registry.js#launch` hands this in when it opened the trace for THIS
    // app-open (`owns_boot_trace: true` on the `preview` descriptor) — see
    // that file's own doc on the flag, and `desktop-window.js`'s identical
    // seam. Defaulted so this function stays callable without a registry
    // launch. `.end()` is idempotent, so calling it from more than one
    // terminal point (a `settle_frame` failure racing `dispose()`) is safe.
    const trace = ctx.trace ?? { step () {}, end () {} };
    const computer = ctx.computer ?? ctx.payload?.computer ?? null;
    const desktop_state = ctx.desktopState ?? ctx.payload?.desktopState ?? {};
    const nativeSurface = selectRuntimeAdapter(ctx)?.surface('preview');
    // MODIFIED BY EZIL 2026-08-08: the APP's name, not the machine's — same
    // change, same reasoning, as `code.js` and `desktop-window.js`. See the
    // block in `desktop-window.js` for the full account.
    const title = ctx.appName || 'Preview';
    const title_tooltip = computer?.name ? `${title} — ${computer.name}` : title;

    if ( ! computer?.id ) {
        console.error(`[${PHASE}] refusing to open: the boot payload carries no computer`);
        telemetry.capture({
            eventClass: 'contract_violation', site: 'ezil-os:apps/preview#open', code: 'no_computer_in_payload',
        });
        return null;
    }

    const el_window = await UIWindow({
        title,
        // The machine, on hover. See the `title` assignment above.
        title_tooltip,
        app: 'preview',
        icon: ctx.icon,
        // 🔴 Same reasoning as `desktop-window.js`: navigated exactly once,
        // after a freshly minted URL is confirmed. See the header.
        iframe_url: 'about:blank',
        is_fullpage: false,
        width: 720,
        height: 480,
        is_resizable: true,
        // Unlike the desktop window this is a secondary utility surface, not
        // the thing that eats the viewport — a normal maximize is fine here.
        show_maximize_button: true,
        stay_on_top: false,
        single_instance: true,
        show_in_taskbar: true,
        is_droppable: false,
        window_class: 'ezil-preview-window',
        selectable_body: false,
    });

    if ( ! el_window ) {
        console.error(`[${PHASE}] UIWindow returned nothing`);
        telemetry.capture({
            eventClass: 'window_error', site: 'ezil-os:apps/preview#open', code: 'uiwindow_returned_nothing',
        });
        return null;
    }

    const el_body = el_window.querySelector('.window-body');
    const el_iframe = el_window.querySelector('.window-app-iframe');
    // A positioning context for the switcher toolbar below, without touching
    // any stylesheet this task does not own. Safe on an element that already
    // fills its window: it only affects where ABSOLUTELY positioned children
    // anchor, not this element's own layout.
    if ( getComputedStyle(el_body).position === 'static' ) el_body.style.position = 'relative';

    let tick_timer = null;
    let poll_timer = null;
    let attempt = 0;
    let running_signal;
    let disposed = false;
    /** The current attempt's mint loop: aborted by the next attempt and by close (hotfix r5). */
    let mint_ctl = null;
    /** RETRY-118: the failure on screen, for an explicit user Retry only (`session.userRetry`). */
    let last_failure = null;
    /** Stable per window, so `session.userRetry` reopens THIS window exactly once. */
    const reopen_after_retry = () => { if ( ! disposed ) void start_boot(); };
    let stop_monitor = () => {};
    let stop_confirmation = () => {};
    /**
     * A link clicked in Code (`code-link-routing.js`): the dev-server page the next mint shows, for THIS window's
     * computer only. Applied to the freshly minted bootstrap URL, never stored as a URL of its own.
     */
    let link_target = null;
    const accept_target = (next) => {
        const target = next?.previewTarget;
        if ( ! target ) return false;
        if ( nativeSurface ) { next.onPreviewRefused?.('unsupported_provider'); return false; }
        if ( target.computerId !== computer.id ) { next.onPreviewRefused?.('wrong_computer'); return false; }
        link_target = { path: target.path, hash: target.hash };
        return true;
    };
    accept_target(ctx);

    const stop_timers = () => {
        stop_confirmation(); stop_confirmation = () => {};
        stop_monitor(); stop_monitor = () => {};
        clearInterval(tick_timer); tick_timer = null;
        clearInterval(poll_timer); poll_timer = null;
    };

    const progress = AppSpinner({ computerId: nativeSurface ? undefined : computer.id, label: 'Opening Preview…', icon: ctx.icon, isMigrating: () => session.isComputeMigrating(computer.id),
        isLaunching: () => session.isComputeLaunching(computer.id), isPreparing: () => session.isComputePreparing(computer.id), onRetry: () => { void session.userRetry(computer.id, last_failure, reopen_after_retry); },
        failureCopy: nativeSurface ? { title: 'Preview is unavailable', body: 'Start your development server in Code, register its port in Settings, then try again.' } : undefined });
    el_body.appendChild(progress.el);

    // ── the "no field yet" panel — a DIFFERENT message from any BootProgress
    // state, because "the deployment does not support this" is not the same
    // honest claim as "not configured" or "failed to confirm", and blurring
    // them would tell the user something that is not true. No Retry: the
    // next attempt would fail identically until the deployment changes, and
    // offering one anyway would be exactly the "spinner that lies" this
    // whole feature is warned against building.
    const el_unavailable = document.createElement('div');
    // Styles live in `ezil-shell.css`, NOT inline: an inline `display` beats
    // the UA's `[hidden] { display: none }`, so `hidden = true` below would
    // hide nothing and this panel would paint over a working iframe forever.
    el_unavailable.className = 'ezil-preview-unavailable';
    el_unavailable.hidden = true;
    el_unavailable.innerHTML = `
        <div style="font-size:15px;font-weight:600;">Preview isn't available yet</div>
        <div style="font-size:13px;max-width:32em;opacity:0.75;">
            This computer's app preview hasn't been turned on for this deployment.
            The full desktop still works from its own window.
        </div>`;
    if (nativeSurface) {
        el_unavailable.innerHTML = '<div style="font-size:15px;font-weight:600;">Start a project preview</div>'
            + '<div style="font-size:13px;max-width:32em;opacity:0.75;">Start your development server in Code, then register its port in Settings → System.</div>';
        const retry = document.createElement('button'); retry.type = 'button';
        retry.className = 'ezil-preview-unavailable-retry'; retry.textContent = 'Try again';
        retry.addEventListener('click', () => { void start_boot(); }); el_unavailable.appendChild(retry);
    }
    el_body.appendChild(el_unavailable);

    const show_panel = () => { progress.el.hidden = false; el_unavailable.hidden = true; };
    const show_unavailable = () => { progress.el.hidden = true; el_unavailable.hidden = false; };

    async function start_boot () {
        last_failure = null;
        if ( disposed ) return;
        const my_attempt = ++attempt;
        stop_timers();
        show_panel();
        running_signal = undefined;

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

        // 🔴 THE MINT — and the whole of Seam 4's answer.
        //
        // This call happens exactly once per genuine window-open, right here,
        // right now. Not read from the boot payload (the server puts nothing
        // there, deliberately), not carried over from a previous open (no
        // module state holds a URL), and not derived from anything cached. The
        // five-minute token starts its life a few hundred milliseconds before
        // the single `el_iframe.src =` below consumes it. See the file header.
        console.info(`[${PHASE}] minting a preview URL for computer ${computer.id} (budget ${DESKTOP_BOOT_TIMEOUT_MS}ms)`);
        let selectedPort = ctx.previewPort;
        if (nativeSurface && selectedPort === undefined) {
            const savedPort = Number(localStorage.getItem(`ezil:preview-port:${computer.id}`));
            if (Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535) selectedPort = savedPort;
        }
        mint_ctl?.abort();
        mint_ctl = new AbortController();
        const res = await (nativeSurface ? nativeSurface.open(selectedPort) : session.previewUrl(computer.id, { signal: mint_ctl.signal }));

        if ( disposed || my_attempt !== attempt ) return;
        stop_timers();

        if ( ! res.ok ) {
            last_failure = res;
            // `app_preview_unavailable` is the one code that means "this
            // deployment/container cannot serve a preview at all" rather than
            // "something went wrong": the port could not be exposed, or the
            // origin could not be derived. That is not a failure to retry, it
            // is the honest "not available" panel — the same distinction the
            // panel's own copy makes.
            if ( res.errorCode === 'app_preview_unavailable' ) {
                console.warn(`[${PHASE}] this computer cannot serve an app preview: ${res.errorCode}`);
                // FEEDBACK-DIAG: the server's reason and log-line id, for a feedback report.
                session.captureUnavailable('ezil-os:apps/preview#mint', res);
                show_unavailable();
                // Terminal: an honest, known "this deployment does not
                // support it" state — the same reasoning as `not_configured`
                // above, not a failure this boot attempted and lost.
                trace.step('mint_unavailable');
                trace.end('skipped');
                return;
            }
            console.error(`[${PHASE}] preview mint failed after ${Math.round(performance.now() - t0)}ms: ${res.errorCode}`);
            telemetry.capture({
                eventClass: 'api_failure', site: 'ezil-os:apps/preview#mint', code: res.errorCode,
                durationMs: performance.now() - t0,
                // FEEDBACK-DIAG: into the local mirror only (`diagnostics.js`).
                reason: res.reason, serverCorrelationId: res.correlationId,
            });
            progress.render(computeBootUiState({
                requestStatus: 'error',
                elapsedMs: performance.now() - t0,
                errorCode: res.errorCode,
            }));
            // Terminal: the mint failed for real, so there is no URL to
            // navigate to.
            trace.step('mint_error');
            trace.end('error');
            return;
        }

        // 🔴 DEGRADE HONESTLY, still. `session.previewUrl` already refuses to
        // report `ok` without a URL, so this is belt-and-braces rather than
        // the primary guard — but this window must never invent a URL to fill
        // a gap, and the cheapest way to guarantee that is to have no code
        // path that could.
        let preview_url = res.url;
        if ( link_target && typeof preview_url === 'string' && preview_url !== '' ) {
            // The link's page on this fresh mint; a mint this can't point at shows the app's own start page.
            preview_url = previewTargetUrl(preview_url, link_target) ?? preview_url;
        }
        if ( typeof preview_url !== 'string' || preview_url === '' ) {
            console.warn(`[${PHASE}] preview-url returned ok with no URL; app preview is not available`);
            show_unavailable();
            // Terminal, and `'error'` rather than `'skipped'`: this is
            // `session.previewUrl` violating its own "never `ok` without a
            // URL" contract, not an honest "not configured for this
            // deployment" answer — worth standing out from the
            // `mint_unavailable` case above in telemetry.
            trace.step('mint_url_missing');
            trace.end('error');
            return;
        }

        console.info(`[${PHASE}] mint resolved in ${Math.round(performance.now() - t0)}ms`);
        trace.step('mint_ok');

        // 🔴 THE HANDOFF IS NOT A VERDICT. Same rule as `desktop-window.js`:
        // only the SERVER's confirmation may reveal the frame, and `render()`
        // still gates on `frameConfirmed`. What changed is that this used to
        // pass `frameConfirmed: false` — an assertion that the origin had been
        // asked and had refused — in the instant before anybody asked it. The
        // flag is now OMITTED, which is the input meaning "no observation
        // exists", and the panel shows `connecting` until `settle_frame` below
        // produces one. Still bounded: `FRAME_CONFIRM_DEADLINE_MS` runs from
        // `t_handoff`.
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

        el_iframe.src = preview_url;
        trace.step('frame_nav');
        settle_frame(my_attempt);
    }

    /**
     * The post-handoff frame confirmation. This IS `desktop-window.js`'s
     * `settle_frame`, targeted at the app-preview URL instead of the desktop
     * URL, with the full-bleed handoff removed (this window is never
     * full-bleed) — see the file header for why the honesty gate itself is
     * unchanged rather than reimplemented.
     */
    function settle_frame (my_attempt) {
        let settled = false;
        let in_flight = false;
        let asks = 0;
        let probe_timer = null;
        let deadline_timer = null;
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
            // The handoff clock has done its job — stop repainting it before
            // writing a settled state, or the next tick overwrites the answer.
            stop_timers();

            if ( seen === true ) {
                // The real ready signal concludes this open on the one surface (bar to 100), so a
                // later start_boot (restart, switch, reboot) is a fresh open with its own clock.
                progress.render(computeBootUiState({ requestStatus: 'success', elapsedMs: 0, frameConfirmed: true }));
                progress.el.hidden = true;
                el_unavailable.hidden = true;
                stop_monitor = watchNativeSurface(nativeSurface, () => {
                    if (disposed || my_attempt !== attempt) return;
                    show_panel();
                    progress.render(computeBootUiState({ requestStatus: 'success', elapsedMs: 0, frameConfirmed: false }));
                });
                console.info(`[${PHASE}] preview frame confirmed by the server`);
                // Terminal: unlike `desktop-window.js` there is no separate
                // display gate here — a confirmed frame IS the whole
                // verdict for this window.
                trace.step('confirm_ok');
                trace.end('ok');
                return;
            }

            console.error(`[${PHASE}] the preview frame is not answering (confirmFrame -> ${String(seen)})`);
            telemetry.capture({
                eventClass: 'display_failure', site: 'ezil-os:apps/preview#confirmFrame', code: 'frame_not_answering',
                attrs: { seen: String(seen) },
            });
            show_panel();
            // 🔴 `false`, explicitly, and the only place this window says it:
            // we asked, and the answer was no (or we could not reach our own
            // server `FRAME_CONFIRM_ATTEMPTS` times running).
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
            if ( stale() || in_flight || asks >= FRAME_CONFIRM_ATTEMPTS ) return;
            clearTimeout(probe_timer);
            in_flight = true;
            asks++;
            // Keep the exported trace short enough to retain confirm_ok.
            if ( asks === 1 ) trace.step('confirm_ask');
            // Keep the authenticated server/native gate. A load event cannot
            // prove readiness, and HTTP confirmation is not an editor-ready
            // message: the hosted frame exposes no such signal to this shell.
            const seen = await (nativeSurface ? nativeSurface.confirm() : session.confirmFrame(computer.id, frame_url, 'preview'));
            in_flight = false;
            if ( stale() ) return;
            // Never apply a positive verdict to a replaced frame URL.
            if ( el_iframe.src !== frame_url ) { finish(false); return; }
            if ( seen === undefined && asks < FRAME_CONFIRM_ATTEMPTS ) {
                probe_timer = setTimeout(() => { void ask(); }, FRAME_CONFIRM_DELAYS_MS[asks]);
                return;
            }
            if ( seen === undefined ) console.warn(`[${PHASE}] gave up confirming the preview frame after ${asks} tries`);
            finish(seen);
        };
        const on_load = () => {
            trace.step('frame_load');
            // Load can accelerate the first probe, but must not race an
            // in-flight request or defeat the retry spacing/count bound.
            if ( asks === 0 ) void ask();
        };
        el_iframe.addEventListener('load', on_load, { once: true });
        probe_timer = setTimeout(() => { void ask(); }, FRAME_CONFIRM_DELAYS_MS[0]);
        deadline_timer = setTimeout(() => {
            trace.step('confirm_timeout');
            finish(undefined);
        }, FRAME_CONFIRM_DEADLINE_MS);
    }

    const dispose = () => {
        progress.dispose();
        if (disposed) return;
        disposed = true;
        // A closed window stops asking: no ask after close can reach ensure() (hotfix r5).
        mint_ctl?.abort();
        nativeSurface?.dispose();
        stop_timers();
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
        dispose();
        return true;
    };
    // A later Code link while this window is open: a fresh mint for that page (the file header's rule is one
    // `src` per `start_boot`, never a reused token). A plain relaunch only restores the window, as before.
    el_window._ezil_relaunch = (next) => { if ( ! disposed && accept_target(next) ) void start_boot(); };
    window.addEventListener('ezil:teardown', dispose);

    void start_boot();
    return el_window;
}

export default openPreviewWindow;
