// code-link-routing.js — EZiL-authored. A localhost link the user clicks in Code opens in this computer's Browser.
//
// Code's workbench document carries the link bridge (worker/src/code-link-bridge.ts; refusal-only on AWS):
// after a nonce handshake with this shell, a user-activated `window.open` of an http(s) link is handed here as
// `{ type: 'ezil.code.link', v: 1, nonce, url }` instead of opening a browser tab. code-server's `/proxy/<port>/`
// links arrive already turned back into the `localhost:<port>` address they stand for.
//
// An accepted loopback link (`./loopback-link.js`) is handed to the Browser app of the Code window's OWN computer:
// `POST /api/shell/focus { computerId, app: 'chromium', url }` opens it in that computer's Chromium and raises it,
// then the Browser window opens (or comes forward) and Code is minimised, never closed and never re-pointed, so the
// editor keeps running and keeps its unsaved buffers. Every refusal is a short typed notice over Code; nothing here
// ever opens a new tab, a popup or an external window.

import { classifyCodeLink, LINK_NOTICE } from './loopback-link.js';

const LINK_GAP_MS = 400;
const NOTICE_MS = 6000;
/**
 * The shell's timeout for the focus call that carries a url. It must outlast the server's whole budget for that call
 * (the app allows 15 s; inside it the Worker's AWS delivery 11 s and a <=3 s capability read): a shorter one aborts a
 * slow open that still lands, and the user sees a failure for a tab that did open. Never retried: a request that may
 * have landed must not be sent again, or the Browser gets the page twice. The desktop window's own focus button (no
 * url) keeps its own timeout in desktop-window.js.
 */
export const LINK_FOCUS_TIMEOUT_MS = 20_000;
/** The server's focus refusal -> the notice shown for it. Anything else is `open_failed`. */
const FOCUS_REFUSAL_NOTICE = { focus_unsupported: 'unsupported_provider', reserved_port: 'reserved_port' };

function token () {
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    return btoa(String.fromCharCode(...random)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Listen to one Code frame (`origin` is its own origin). An accepted loopback link calls
 * `open({ computerId, url })`; anything else calls `refuse(reason)`. Returns the unregister function.
 */
export function register_link_frame (iframe, { origin, computerId, open, refuse, now = () => Date.now() } = {}) {
    try {
        const parsed = new URL(origin);
        if ( ! ['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== origin ) return () => {};
    } catch { return () => {}; }
    if ( typeof open !== 'function' || typeof refuse !== 'function' || typeof computerId !== 'string' || ! computerId ) return () => {};
    const host = iframe.ownerDocument.defaultView;
    const frameUrl = iframe.src;
    let nonce = null;
    let detached = false;
    let lastAt = -Infinity;
    const live = () => ! detached && iframe.isConnected && iframe.src === frameUrl;
    function unregister () {
        detached = true;
        nonce = null;
        host.removeEventListener('message', onMessage);
        iframe.removeEventListener('load', hello);
    }
    function hello () {
        if ( ! live() ) { unregister(); return; }
        nonce = token();
        try { iframe.contentWindow?.postMessage({ type: 'ezil.code.link.hello', v: 1, nonce }, origin); } catch { /* gone */ }
    }
    function onMessage (event) {
        if ( event.source !== iframe.contentWindow || event.origin === 'null' || event.origin !== origin ) return;
        if ( ! live() ) { unregister(); return; }
        const data = event.data;
        if ( ! data || typeof data !== 'object' || Array.isArray(data) || data.v !== 1 || ! nonce || data.nonce !== nonce ) return;
        // An AWS workbench (refusal-only bridge) consumed the click itself and sends no URL.
        const unsupported = data.type === 'ezil.code.link.unsupported' && Reflect.ownKeys(data).length === 3;
        if ( ! unsupported && (data.type !== 'ezil.code.link' || Reflect.ownKeys(data).length !== 4 || typeof data.url !== 'string') ) return;
        const at = now();
        if ( at - lastAt < LINK_GAP_MS ) return;
        lastAt = at;
        const link = unsupported ? { ok: false, reason: 'unsupported_provider' } : classifyCodeLink(data.url);
        try {
            if ( link.ok ) void Promise.resolve(open({ computerId, url: link.target.url })).catch(() => {});
            else refuse(link.reason);
        } catch { /* the window's own fault, never the bridge's */ }
    }
    host.addEventListener('message', onMessage);
    iframe.addEventListener('load', hello);
    hello();
    return unregister;
}

/**
 * The open Browser window's computer id: `null` when no Browser window is open, `''` when one is open without the
 * registry's stamp (treated as another computer's: never retargeted on a guess).
 */
export function browser_owner (doc) {
    const el = doc.querySelector('.window[data-app="desktop"]:not([data-closing="1"])');
    return el ? (el.getAttribute('data-ezil-computer-id') ?? '') : null;
}

/**
 * Open the Browser app for `computer`, or bring its window forward: a click's launch, not a route's (Code's routing
 * keys don't ride along), for THIS computer even after a Settings switch. The registry is loaded on use: it imports
 * the Code window's module.
 */
export async function launch_browser (ctx, computer) {
    const { launch, launchContext, gestureContext } = await import('./registry.js');
    return launch('desktop', { ...gestureContext(launchContext(ctx)), computer });
}

/**
 * The hand-off for one Code window. Every side effect is passed in:
 *   focus(computerId, 'chromium', timeoutMs, { url }) -> { verdict: true|false|undefined, error }  (session.focusAppAnswer)
 *   browserOwner() -> the open Browser window's computer id, or null (`browser_owner`)
 *   launchBrowser() -> the Browser window, or null (`launch_browser`)
 *   minimiseCode()  -> minimise the Code window (never close it, never touch its frame)
 *   refuse(reason)  -> the notice over Code
 * Order: refuse when the open Browser is another computer's; focus ONCE with `LINK_FOCUS_TIMEOUT_MS` (a transport
 * failure — timeout or network — is `open_failed`, never retried: the first request may have opened the tab);
 * on the server's yes, check the owner again, open the Browser, THEN minimise Code. One hand-off at a time: clicks
 * while one is in flight are dropped until it settles (at the latest when the focus call times out).
 */
export function create_browser_handoff ({ computer, focus, browserOwner, launchBrowser, minimiseCode, refuse }) {
    let pending = false;
    const foreign = () => {
        const owner = browserOwner();
        return owner !== null && owner !== String(computer.id);
    };
    return async function hand_off ({ computerId, url }) {
        if ( pending || computerId !== computer?.id ) return false;
        pending = true;
        try {
            if ( foreign() ) { refuse('wrong_computer'); return false; }
            const answer = await focus(computer.id, 'chromium', LINK_FOCUS_TIMEOUT_MS, { url });
            if ( answer?.verdict !== true ) {
                const known = answer?.verdict === false && Object.hasOwn(FOCUS_REFUSAL_NOTICE, answer.error ?? '');
                refuse(known ? FOCUS_REFUSAL_NOTICE[answer.error] : 'open_failed');
                return false;
            }
            if ( foreign() ) { refuse('wrong_computer'); return false; }
            const el_browser = await launchBrowser();
            if ( ! el_browser ) { refuse('open_failed'); return false; }
            minimiseCode();
            return true;
        } catch {
            refuse('open_failed');
            return false;
        } finally {
            pending = false;
        }
    };
}

/** A short, text-only status notice over the Code window. Returns the function that shows one. */
export function link_notice (container) {
    let el = null;
    let timer = null;
    return reason => {
        const text = Object.hasOwn(LINK_NOTICE, reason) ? LINK_NOTICE[reason] : null;
        if ( typeof text !== 'string' || ! container?.isConnected ) return;
        if ( ! el ) {
            el = container.ownerDocument.createElement('div');
            el.className = 'ezil-code-link-notice';
            el.setAttribute('role', 'status');
            container.appendChild(el);
        }
        el.textContent = text;
        el.hidden = false;
        clearTimeout(timer);
        timer = setTimeout(() => { if ( el ) el.hidden = true; }, NOTICE_MS);
    };
}
