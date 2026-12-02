// preview-target.js — EZiL-authored. Where a link clicked in Code may show: the Preview window.
//
// The Preview window (`preview.js`) is the shell's embedded, owner-bound view of this computer's dev server: each
// open mints a fresh five-minute `/preview-bootstrap` URL for the app-preview bridge, which reaches exactly one
// container port, `APP_PREVIEW_PORT` (worker/src/desktop-mode.ts). The bootstrap takes the page to show as `path`
// (with its query; the Worker refuses a `path` that escapes `/preview`), and a fragment survives its 302 because
// the redirect names none. So a link to the dev server shows there with its port, path, query and fragment kept.
//
// Nothing else has an embedded surface: another localhost port, a control port, any other site. Those are refused
// with a typed reason, and never handed to an external or new tab.

export const APP_PREVIEW_PORT = 3002;
// This computer's own control and service ports (worker/sidecar/mcp-browser-open.mjs keeps the same list).
const RESERVED_PORTS = new Set([3000, 4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223]);
export const LINK_REFUSALS = ['malformed', 'reserved_port', 'port_not_previewable', 'external_not_supported'];

function loopback (host) {
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Classify one link from Code: `{ ok: true, target: { path, hash } }` for the dev server, else
 * `{ ok: false, reason }` with a reason from `LINK_REFUSALS`.
 */
export function classifyCodeLink (value) {
    if ( typeof value !== 'string' || value.length > 2048 || ! /^https?:\/\//i.test(value)
        || /[\s\u0000-\u001f\u007f\\]/u.test(value) ) return { ok: false, reason: 'malformed' };
    let url;
    try { url = new URL(value); } catch { return { ok: false, reason: 'malformed' }; }
    if ( url.username || url.password ) return { ok: false, reason: 'malformed' };
    if ( ! loopback(url.hostname) ) return { ok: false, reason: 'external_not_supported' };
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if ( RESERVED_PORTS.has(port) ) return { ok: false, reason: 'reserved_port' };
    if ( url.protocol !== 'http:' || port !== APP_PREVIEW_PORT ) return { ok: false, reason: 'port_not_previewable' };
    if ( url.pathname.startsWith('//') ) return { ok: false, reason: 'malformed' };
    return { ok: true, target: { path: url.pathname + url.search, hash: url.hash } };
}

/** A freshly minted Preview URL pointed at `target`, or null when the mint isn't a bootstrap URL. */
export function previewTargetUrl (minted, target) {
    let url;
    try { url = new URL(minted); } catch { return null; }
    if ( url.pathname !== '/preview-bootstrap' || ! url.searchParams.has('token') || url.hash ) return null;
    if ( typeof target?.path !== 'string' || ! target.path.startsWith('/') || target.path.startsWith('//')
        || target.path.length > 2048 || typeof target.hash !== 'string' || (target.hash && ! target.hash.startsWith('#')) ) return null;
    url.searchParams.set('path', target.path);
    url.hash = target.hash;
    return url.href;
}

export const LINK_NOTICE = {
    malformed: "This link can't be opened.",
    reserved_port: 'This address belongs to EZiL on your computer, so it opens nowhere.',
    port_not_previewable: `Preview shows your app on port ${APP_PREVIEW_PORT}. Start your dev server on that port to open this link here.`,
    external_not_supported: "Links to other sites don't open from Code yet. Copy the address to open it yourself.",
    wrong_computer: 'Preview is open for another computer. Close it, then open the link again.',
    unsupported_provider: "Preview isn't available on this computer yet.",
};
