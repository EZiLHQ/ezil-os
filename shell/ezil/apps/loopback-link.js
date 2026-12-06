// loopback-link.js — EZiL-authored. Which links clicked in Code may open in the computer's EZiL Browser.
//
// The Code link bridge (worker/src/code-link-bridge.ts) hands the shell a loopback address: a direct
// `http(s)://localhost|127.0.0.1|[::1]:<port>/…` link, or code-server's own `/proxy/<port>/…` link already rewritten
// to the address it stands for. Browser runs inside the same computer, so it opens that address as-is. Only
// loopback is accepted; ports below 1024 and the computer's own control ports are refused, so a click in Code can
// never point Browser at EZiL's own services. Everything else gets a typed reason and opens nowhere.

const MAX_LENGTH = 2048;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// This computer's own control and service ports. 3000 and 3002 are not here: 3000 is the user's dev server on AWS
// (the Worker keeps 3000 off the Cloudflare link path itself) and 3002 is the app preview port.
export const RESERVED_LINK_PORTS = Object.freeze([4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631]);
const RESERVED = new Set(RESERVED_LINK_PORTS);

/**
 * Classify one link from Code: `{ ok: true, target: { url } }` with the normalized loopback address (scheme, host,
 * explicit port, path, query and fragment kept), else `{ ok: false, reason }` with `malformed`, `reserved_port` or
 * `external_not_supported`.
 */
export function classifyCodeLink (value) {
    if ( typeof value !== 'string' || value.length > MAX_LENGTH || ! /^https?:\/\//i.test(value)
        || /[\s\u0000-\u001f\u007f-\u009f\\]/u.test(value) ) return { ok: false, reason: 'malformed' };
    let url;
    try { url = new URL(value); } catch { return { ok: false, reason: 'malformed' }; }
    if ( url.protocol !== 'http:' && url.protocol !== 'https:' ) return { ok: false, reason: 'malformed' };
    if ( url.username || url.password ) return { ok: false, reason: 'malformed' };
    if ( ! LOOPBACK.has(url.hostname) ) return { ok: false, reason: 'external_not_supported' };
    if ( url.pathname.startsWith('//') ) return { ok: false, reason: 'malformed' };
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if ( port < 1024 || RESERVED.has(port) ) return { ok: false, reason: 'reserved_port' };
    // Normalizing can lengthen the address (percent-encoding); the bound holds for what Browser is given.
    if ( url.href.length > MAX_LENGTH ) return { ok: false, reason: 'malformed' };
    return { ok: true, target: { url: url.href } };
}

export const LINK_NOTICE = Object.freeze({
    malformed: "This link can't be opened.",
    reserved_port: 'EZiL uses this port on your computer. Run your app on another port, such as 5173 or 8000.',
    external_not_supported: "Links to other sites don't open from Code yet. Copy the address to open it yourself.",
    wrong_computer: 'Browser is open for another computer. Close it, then open the link again.',
    unsupported_provider: "Opening links in Browser isn't available on this computer yet.",
    open_failed: "Browser couldn't open the link. Try again.",
});
