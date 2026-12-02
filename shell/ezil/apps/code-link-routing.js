// code-link-routing.js — EZiL-authored. Links the user clicks in Code show in this desktop's Preview window.
//
// Code's workbench document carries the link bridge (worker/src/code-link-bridge.ts; refusal-only on AWS):
// after a nonce handshake with this shell, a user-activated `window.open` of an http(s) link is handed here as
// `{ type: 'ezil.code.link', v: 1, nonce, url }` instead of opening a browser tab. code-server's `/proxy/<port>/`
// links arrive already turned back into the `localhost:<port>` address they stand for.
//
// A link to this computer's dev server is shown in the existing Preview window, for the Code window's own
// computer, with its path, query and fragment (`./preview-target.js`). Every other link gets a short typed
// notice and opens nowhere: no external tab, no new tab, and no tab of the desktop Browser is touched.

import { classifyCodeLink, LINK_NOTICE } from './preview-target.js';

const LINK_GAP_MS = 400;
const NOTICE_MS = 6000;

function token () {
    const random = new Uint8Array(16);
    crypto.getRandomValues(random);
    return btoa(String.fromCharCode(...random)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Listen to one Code frame (`origin` is its own origin). An accepted dev-server link calls
 * `show({ computerId, path, hash })`; anything else calls `refuse(reason)`. Returns the unregister function.
 */
export function register_link_frame (iframe, { origin, computerId, show, refuse, now = () => Date.now() } = {}) {
    try {
        const parsed = new URL(origin);
        if ( ! ['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== origin ) return () => {};
    } catch { return () => {}; }
    if ( typeof show !== 'function' || typeof refuse !== 'function' || typeof computerId !== 'string' || ! computerId ) return () => {};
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
            if ( link.ok ) void Promise.resolve(show({ computerId, ...link.target })).catch(() => {});
            else refuse(link.reason);
        } catch { /* the window's own fault, never the bridge's */ }
    }
    host.addEventListener('message', onMessage);
    iframe.addEventListener('load', hello);
    hello();
    return unregister;
}

/**
 * Show `target` in the Preview window for the Code window's own `computer`: open it, or point the open one there
 * (its `_ezil_relaunch`). Preview mints a fresh owner-checked URL for it; a Preview window of another computer
 * refuses with `wrong_computer`. The registry is loaded on use: it imports this window's module.
 */
export async function openPreviewLink (ctx, computer, target, refuse) {
    const { launch, launchContext } = await import('./registry.js');
    // A click's launch, not a route's: Code's routing keys don't ride along (registry.js `gestureContext`).
    const { historyMode: _mode, view: _view, project: _project, initialTab: _tab, folder: _folder, folderRejected: _rejected,
        ...rest } = launchContext(ctx);
    return launch('preview', { ...rest, computer, previewTarget: target, onPreviewRefused: refuse });
}

/** A short, text-only notice over the Code window for a refused link. Returns the function that shows one. */
export function link_notice (container) {
    let el = null;
    let timer = null;
    return reason => {
        const text = LINK_NOTICE[reason];
        if ( ! text || ! container?.isConnected ) return;
        if ( ! el ) {
            el = container.ownerDocument.createElement('div');
            el.className = 'ezil-code-link-notice';
            el.setAttribute('role', 'status');
            el.style.cssText = 'position:absolute;left:50%;bottom:16px;transform:translateX(-50%);max-width:min(32em,90%);'
                + 'padding:8px 12px;border-radius:8px;background:rgba(15,23,42,.92);color:#fff;font-size:13px;z-index:5;';
            container.appendChild(el);
        }
        el.textContent = text;
        el.hidden = false;
        clearTimeout(timer);
        timer = setTimeout(() => { if ( el ) el.hidden = true; }, NOTICE_MS);
    };
}
