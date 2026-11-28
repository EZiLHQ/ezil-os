// session-trace.js — EZiL-authored. Not Puter code.
//
// One trace id per signed-in account on this page (TRACE-PLAN Phase 0, shell item 3), sent as `x-ezil-trace` on
// every same-origin request this shell makes, so the server lines a feedback report needs can be joined by one id.
//
// ── The rules ──────────────────────────────────────────────────────────────────────────────────────────────────
//  - The id is a fresh RFC-4122 v4 UUID (`./trace.js` `newEventId`, the shell's one generator). The server keeps a
//    UUIDv4 and drops anything else, never repairing it. If the generator falls back to its fixed constant, no id is
//    sent: a value shared by every tab would join unrelated sessions.
//  - It is keyed to the account in the boot payload (`window.__EZIL_BOOT__.user.id`), read at every call. Another
//    account, or none, drops the id; the next account gets a new one. It is never stored and never leaves memory.
//  - `traceFetch` is the one wrapper. It adds the header only to a request for this page's own origin that sends
//    credentials. A cross-origin request never gets it: a custom header there forces a CORS preflight the other host
//    would refuse, and the id is not that host's business. The assignment recorder's presigned S3 PUT
//    (`./assignment-video/transport.js`) is cross-origin with `credentials: 'omit'`, so it is excluded twice over.
//  - The fetch is resolved at call time (`globalThis.fetch`), so a test's stub still sees the call.
//  - `navigator.sendBeacon` (`./telemetry.js`) cannot carry a header; telemetry's trace needs a body field the server
//    accepts first.
//
// A leaf: imports only `./trace.js`, which has no side effects.
import { newEventId } from './trace.js';

export const TRACE_HEADER = 'x-ezil-trace';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** `newEventId`'s catch-all fallback. Every tab would mint the same one. */
const SHARED_FALLBACK = '00000000-0000-4000-8000-000000000000';

/** `{account, trace}` for the account this page last asked for, or null. */
let held = null;

function account () {
    try {
        const id = globalThis.window?.__EZIL_BOOT__?.user?.id;
        return typeof id === 'string' && id !== '' ? id : null;
    } catch { return null; }
}

/** This page's trace for the signed-in account, or null when there is no account or no usable id. */
export function sessionTrace () {
    const who = account();
    if ( ! who ) { held = null; return null; }
    if ( held?.account !== who ) {
        const id = String(newEventId()).toLowerCase();
        held = UUID_V4.test(id) && id !== SHARED_FALLBACK ? { account: who, trace: id } : null;
    }
    return held?.trace ?? null;
}

/** Test seam: forget the held trace. */
export function resetSessionTrace () { held = null; }

function requestUrl (input) {
    if ( typeof input === 'string' ) return input;
    if ( typeof URL === 'function' && input instanceof URL ) return input.href;
    return typeof input?.url === 'string' ? input.url : null;
}

/** `headers` (an object, a `Headers`, a pair list or nothing) with the trace set, in the same shape it came in. */
function withHeader (headers, trace) {
    if ( typeof Headers === 'function' && headers instanceof Headers ) {
        const copy = new Headers(headers);
        copy.set(TRACE_HEADER, trace);
        return copy;
    }
    if ( Array.isArray(headers) ) {
        return [...headers.filter(pair => String(pair?.[0]).toLowerCase() !== TRACE_HEADER), [TRACE_HEADER, trace]];
    }
    const out = {};
    for ( const [name, value] of Object.entries(headers ?? {}) ) if ( name.toLowerCase() !== TRACE_HEADER ) out[name] = value;
    out[TRACE_HEADER] = trace;
    return out;
}

/**
 * The `init` to send `input` with: the caller's own, plus `x-ezil-trace` when the request is for this page's origin,
 * sends credentials and an account is signed in. Anything this cannot decide returns `init` unchanged.
 */
export function tracedInit (input, init) {
    try {
        const here = globalThis.location;
        if ( ! here || typeof here.href !== 'string' || typeof here.origin !== 'string' || here.origin === 'null' ) return init;
        const raw = requestUrl(input);
        if ( raw === null ) return init;
        if ( new URL(raw, here.href).origin !== here.origin ) return init;
        const credentials = init?.credentials ?? (typeof Request === 'function' && input instanceof Request ? input.credentials : undefined);
        if ( credentials === 'omit' ) return init;
        const trace = sessionTrace();
        if ( ! trace ) return init;
        // A `Request`'s own headers are kept: init headers replace them, as `fetch` itself does.
        const base = init?.headers ?? (typeof Request === 'function' && input instanceof Request ? input.headers : undefined);
        return { ...(init ?? {}), headers: withHeader(base, trace) };
    } catch {
        return init;
    }
}

/** `fetch`, with this page's trace on same-origin requests. The shell's one way to call its own server. */
export function traceFetch (input, init) {
    return globalThis.fetch(input, tracedInit(input, init));
}

export default { TRACE_HEADER, sessionTrace, tracedInit, traceFetch };
