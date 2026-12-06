import { createHash, randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { createBrowserOpenProxy } from './mcp-browser-open-proxy.mjs';
import { browserOpenFailure, browserOpenOrigins, destination } from './mcp-browser-open.mjs';
import { applyPublicAction, discardRefs, readPublicTab } from './mcp-tab-actions.mjs';

/**
 * Code's Browser session: launch, navigate, snapshot, click and close one
 * disposable browser context on this desktop's own Chrome.
 *
 * It is `browser_open_url` held open between calls, under the same rules: a
 * fresh context that inherits no profile, cookies or tabs, a context-local
 * proxy that serves only the one configured origin the session was launched
 * on, a CDP request guard that refuses any other document (a redirect
 * included) before it is requested, and receipts built from closed fields.
 * There is no attach to an existing tab, no CDP passthrough, no script
 * evaluation and no typing. A session ends on close, on idle or lifetime
 * expiry, when its window is closed, when an operation outlives its bound, and when Chrome disconnects; the sidecar
 * process (and so every session) ends with the desktop boot.
 */

export const CODE_BROWSER_SESSION_PATH = '/internal/code/browser/session';
export const BROWSER_SESSION_OPERATIONS = ['launch', 'navigate', 'snapshot', 'click', 'close'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BINDING = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const FIELDS = {
    launch: ['requestId', 'url', 'timeoutMs'],
    navigate: ['requestId', 'sessionId', 'url', 'timeoutMs'],
    snapshot: ['requestId', 'sessionId'],
    click: ['requestId', 'sessionId', 'ref'],
    close: ['requestId', 'sessionId'],
};
const MAX_SESSIONS = 2;
const IDLE_MS = 5 * 60_000;
const LIFETIME_MS = 15 * 60_000;
const SWEEP_MS = 15_000;
const MAX_RECORDS = 128;
const RECORD_MS = 120_000;
const RELEASE_MS = 2_000;
// Every operation ends: snapshot and click within OP_MS, navigate within its own timeout plus slack, launch within
// its timeout plus LAUNCH_SLACK_MS. A page that outlives the bound ends its session, so Close and expiry never wait.
const OP_MS = 20_000;
const NAVIGATE_SLACK_MS = 5_000;
const LAUNCH_SLACK_MS = 10_000;
const DOCUMENT_POLICY = { name: 'Content-Security-Policy', value: 'sandbox allow-scripts allow-same-origin allow-forms' };

/** The exact fields of one operation's body (the sidecar adds `binding`), or null. */
export function browserSessionInput (operation, value) {
    const names = FIELDS[operation];
    if (!names || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== names.length + 1 || !keys.every(key => key === 'binding' || names.includes(key))
        || typeof value.binding !== 'string' || !BINDING.test(value.binding)
        || typeof value.requestId !== 'string' || !UUID.test(value.requestId)) return null;
    if (names.includes('sessionId') && (typeof value.sessionId !== 'string' || !TOKEN.test(value.sessionId))) return null;
    if (names.includes('ref') && (typeof value.ref !== 'string' || !TOKEN.test(value.ref))) return null;
    if (names.includes('timeoutMs')
        && (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 30_000)) return null;
    return value;
}

function within (promise, ms) {
    let timeout;
    return Promise.race([
        promise,
        new Promise(resolve => { timeout = setTimeout(resolve, ms); }),
    ]).finally(() => clearTimeout(timeout));
}

const cleanTitle = value => String(value ?? '').slice(0, 256).replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '');

/** The exact fields of each operation, `binding` excepted: the shared contract's body fields plus `requestId`. */
export const BROWSER_SESSION_FIELDS = FIELDS;

/**
 * One session registry serves every entry point. Each entry is a lane (`code`: Code's loopback route; others as
 * configured, e.g. the EZiL Browser app's observe channel) with its own session and request-record caps and its own
 * operation bounds, so one entry can't take the other's capacity, and a lane only ever reaches sessions it launched.
 * `shared` names, per lane, a count of that lane's sessions held by another service (Code's official Playwright MCP
 * sessions, `mcp-playwright.mjs`), so the lane's session cap covers both; that service counts this one's the same way.
 */
export function createMcpBrowserSession (surface, {
    allowedOrigins = '', now = Date.now, idleMs = IDLE_MS, lifetimeMs = LIFETIME_MS, opMs = OP_MS,
    maxSessions = MAX_SESSIONS, launchSlackMs = LAUNCH_SLACK_MS, navigateSlackMs = NAVIGATE_SLACK_MS, lanes: extraLanes = {},
    shared = {},
} = {}) {
    const origins = browserOpenOrigins(allowedOrigins);
    const sessions = new Map();
    const runs = new Map();
    const lanes = new Map([['code', { maxSessions, opMs, launchSlackMs, navigateSlackMs, maxRecords: MAX_RECORDS }]]);
    for (const [name, limits] of Object.entries(extraLanes)) lanes.set(name, { ...lanes.get('code'), ...limits });
    const launching = new Map();
    let sweeper = null;
    const held = (lane, map) => [...map.values()].filter(entry => entry.lane === lane).length;
    const elsewhere = lane => {
        try { return Number(shared[lane]?.()) || 0; } catch { return 0; }
    };

    const approved = value => {
        const url = destination(value);
        return url && origins.has(url.origin) ? url : null;
    };

    function forget () {
        const time = now();
        for (const [id, run] of runs) if (run.expires <= time) runs.delete(id);
    }

    async function release (session) {
        if (session.released) return session.released;
        sessions.delete(session.id);
        if (sessions.size === 0 && sweeper) { clearInterval(sweeper); sweeper = null; }
        session.released = (async () => {
            session.browser.off('disconnected', session.onDisconnect);
            session.context.off('page', session.onPage);
            await discardRefs(session.refs);
            session.refs = null;
            session.proxy.close();
            await within(session.context.close().catch(() => undefined), RELEASE_MS);
            return session.page.isClosed() && !session.browser.contexts().includes(session.context);
        })();
        return session.released;
    }

    async function sweep () {
        const time = now();
        for (const session of [...sessions.values()]) {
            // Lifetime and a closed window end a session even mid-operation; idle time counts only between operations.
            if (session.created + lifetimeMs <= time || session.page.isClosed()
                || (!session.busy && session.touched + idleMs <= time)) await release(session);
        }
    }

    /** One guarded navigation of the session's own page, modelled on `browser_open_url`. */
    async function navigate (session, target, runId, timeoutMs, signal) {
        const start = now();
        const { page } = session;
        await discardRefs(session.refs);
        session.refs = null;
        let denied = false;
        const cdp = await session.context.newCDPSession(page);
        try {
            const { frameTree } = await cdp.send('Page.getFrameTree');
            const frameId = frameTree.frame.id;
            cdp.on('Fetch.requestPaused', event => {
                const url = destination(event.request.url);
                if (url?.origin === session.origin && !denied) {
                    // HTTP/2 (any real https origin) has no reason phrase, and Chrome refuses an empty one. A request
                    // Chrome won't continue is failed, so its navigation ends as connection_lost instead of waiting out its timeout.
                    void (event.responseStatusCode === undefined
                        ? cdp.send('Fetch.continueRequest', {
                            requestId: event.requestId, interceptResponse: event.resourceType === 'Document',
                        })
                        : cdp.send('Fetch.continueResponse', {
                            requestId: event.requestId, responseCode: event.responseStatusCode,
                            responsePhrase: event.responseStatusText || STATUS_CODES[event.responseStatusCode] || 'Unknown Status',
                            responseHeaders: [...(event.responseHeaders ?? []), DOCUMENT_POLICY],
                        })).catch(() => cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' })
                        .catch(() => undefined));
                } else {
                    // Every HTTP hop, a redirect included, pauses here before it is requested.
                    if (event.resourceType === 'Document' && event.frameId === frameId) denied = true;
                    void cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
                        .catch(() => undefined);
                }
            });
            await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
            let response;
            let stopped = null;
            const onAbort = () => { stopped = 'cancelled'; };
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                if (signal?.aborted) onAbort();
                if (!stopped) {
                    const going = page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
                    going.catch(() => undefined);
                    const cancelled = new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
                    response = await Promise.race([going, cancelled]);
                }
            } catch (error) {
                if (denied) return browserOpenFailure(runId, 'destination_denied', 'navigation');
                if (page.isClosed()) return browserOpenFailure(runId, 'target_closed', 'navigation');
                const timedOut = error?.name === 'TimeoutError';
                return browserOpenFailure(runId, timedOut ? 'navigation_timeout' : 'connection_lost', 'navigation');
            } finally {
                signal?.removeEventListener('abort', onAbort);
            }
            if (stopped) return browserOpenFailure(runId, stopped, 'navigation');
            const finalUrl = approved(page.url());
            if (denied || finalUrl?.origin !== session.origin || page.url() !== finalUrl.href) {
                return browserOpenFailure(runId, 'destination_denied', 'navigation');
            }
            const title = cleanTitle(await page.title());
            return {
                ok: true, runId, sessionId: session.id,
                finalUrl: finalUrl.origin + finalUrl.pathname,
                title, httpStatus: response?.status() ?? null, elapsedMs: Math.max(0, now() - start),
            };
        } finally {
            await cdp.send('Fetch.disable').catch(() => undefined);
            await cdp.detach().catch(() => undefined);
        }
    }

    async function launch (input, signal, lane) {
        const target = approved(input.url);
        if (!target) return browserOpenFailure(input.requestId, 'destination_denied', 'destination');
        const limits = lanes.get(lane);
        // Reserved before the first await and released on every path, so concurrent launches can't exceed capacity.
        if (held(lane, sessions) + (launching.get(lane) ?? 0) + elsewhere(lane) >= limits.maxSessions) {
            return browserOpenFailure(input.requestId, 'browser_busy', 'runtime', true);
        }
        launching.set(lane, (launching.get(lane) ?? 0) + 1);
        const state = { abandoned: false };
        let timer;
        try {
            return await Promise.race([
                start(input, target, signal, state, lane),
                new Promise(resolve => {
                    timer = setTimeout(() => {
                        state.abandoned = true;
                        resolve(browserOpenFailure(input.requestId, 'navigation_timeout', 'attach', true));
                    }, input.timeoutMs + limits.launchSlackMs);
                }),
            ]);
        } finally {
            clearTimeout(timer);
            launching.set(lane, launching.get(lane) - 1);
        }
    }

    /** The launch itself. Once `state.abandoned`, whatever it created is removed instead of kept. */
    async function start (input, target, signal, state, lane) {
        const live = () => { if (state.abandoned) throw new Error('abandoned'); };
        let browser;
        let proxy;
        let context;
        try {
            browser = await surface.connect();
            live();
            proxy = await createBrowserOpenProxy(target);
            live();
            context = await browser.newContext({
                acceptDownloads: false,
                serviceWorkers: 'block',
                proxy: { server: proxy.url, bypass: '<-loopback>' },
            });
            const page = await context.newPage();
            live();
            const time = now();
            const session = {
                id: randomBytes(16).toString('base64url'), binding: input.binding, lane, origin: target.origin,
                browser, proxy, context, page, refs: null, created: time, touched: time, busy: true, released: null,
            };
            // A page can't open an unmanaged window; the session's own window closing ends the session.
            session.onPage = other => { if (other !== page) void other.close().catch(() => undefined); };
            session.onDisconnect = () => { void release(session); };
            context.on('page', session.onPage);
            browser.on('disconnected', session.onDisconnect);
            page.once('close', () => { void release(session); });
            sessions.set(session.id, session);
            if (!sweeper) { sweeper = setInterval(() => { void sweep(); }, SWEEP_MS); sweeper.unref?.(); }
            proxy = null;
            context = null;
            try {
                const result = await navigate(session, target, input.requestId, input.timeoutMs, signal)
                    .catch(() => browserOpenFailure(input.requestId, 'connection_lost', 'navigation'));
                if (!result.ok || state.abandoned) await release(session);
                return result;
            } finally {
                session.busy = false;
                session.touched = now();
            }
        } catch {
            proxy?.close();
            if (context) await within(context.close().catch(() => undefined), RELEASE_MS);
            return browserOpenFailure(input.requestId, browser ? 'cdp_attach_failed' : 'browser_unavailable', 'attach', true);
        }
    }

    async function act (operation, input, session, signal) {
        const runId = input.requestId;
        if (operation === 'close') {
            const clean = await release(session);
            return clean
                ? { ok: true, runId, sessionId: session.id, closed: true }
                : browserOpenFailure(runId, 'connection_lost', 'cleanup');
        }
        if (operation === 'navigate') {
            const target = approved(input.url);
            if (target?.origin !== session.origin) return browserOpenFailure(runId, 'destination_denied', 'destination');
            return navigate(session, target, runId, input.timeoutMs, signal);
        }
        const { page } = session;
        const permitted = value => {
            const url = approved(value);
            return url?.origin === session.origin ? url : null;
        };
        if (operation === 'snapshot') {
            await discardRefs(session.refs);
            session.refs = null;
            const view = await readPublicTab(page, permitted).catch(() => null);
            if (!view) return browserOpenFailure(runId, 'browser_session_stale', 'runtime', true);
            session.refs = view.refs;
            return { ok: true, runId, sessionId: session.id, pageUrl: view.pageUrl, title: view.pageTitle, elements: view.elements };
        }
        // click: a ref from this session's latest snapshot, re-read on the live page before the event.
        if (!session.refs?.has(input.ref)) return browserOpenFailure(runId, 'browser_session_stale', 'runtime');
        let dispatched = false;
        let clicked = false;
        try {
            clicked = await applyPublicAction(page, { kind: 'click', ref: input.ref }, session.refs, permitted,
                () => { dispatched = true; }, async () => sessions.get(session.id) === session && !page.isClosed());
        } catch { /* below: an event may have been delivered */ }
        await discardRefs(session.refs);
        session.refs = null;
        if (!clicked) {
            // Once the click may have been delivered, the outcome is recorded under this
            // request ID and never retried for the caller: the next step is a fresh snapshot.
            return dispatched
                ? browserOpenFailure(runId, 'connection_lost', 'runtime')
                : browserOpenFailure(runId, 'browser_session_stale', 'runtime');
        }
        const final = permitted(page.url());
        if (!final) return browserOpenFailure(runId, 'destination_denied', 'navigation');
        return { ok: true, runId, sessionId: session.id, pageUrl: final.origin + final.pathname, title: cleanTitle(await page.title()) };
    }

    async function perform (operation, input, signal, lane) {
        if (operation === 'launch') return launch(input, signal, lane);
        await sweep();
        const session = sessions.get(input.sessionId);
        // Another binding's or another lane's session is indistinguishable from an ended or unknown one.
        if (!session || session.binding !== input.binding || session.lane !== lane) {
            return browserOpenFailure(input.requestId, 'browser_session_stale', 'authorization');
        }
        const failed = () => browserOpenFailure(input.requestId, session.page.isClosed() ? 'target_closed' : 'connection_lost', 'runtime');
        // The owner's Close never waits: it removes the context, which ends any operation still running on it.
        if (operation === 'close') return act(operation, input, session, signal).catch(failed);
        if (session.busy) return browserOpenFailure(input.requestId, 'browser_busy', 'runtime', true);
        session.busy = true;
        let timer;
        try {
            const limits = lanes.get(lane);
            const bound = operation === 'navigate' ? input.timeoutMs + limits.navigateSlackMs : limits.opMs;
            const result = await Promise.race([
                act(operation, input, session, signal).catch(failed),
                new Promise(resolve => { timer = setTimeout(() => resolve(null), bound); }),
            ]);
            if (result) return result;
            // A page that stops answering ends its session; its context is removed.
            await release(session);
            return browserOpenFailure(input.requestId, operation === 'navigate' ? 'navigation_timeout' : 'connection_lost', 'runtime');
        } finally {
            clearTimeout(timer);
            session.busy = false;
            session.touched = now();
        }
    }

    /**
     * A recorded result is replayed only while the session it names is still live for the same binding: page data from
     * an expired, closed, window-closed or released session is never handed out again. A recorded Close stays
     * idempotent, and a recorded failure carries no page data.
     */
    async function replay (operation, input, result, lane) {
        if (result.ok !== true || operation === 'close') return result;
        await sweep();
        const session = sessions.get(result.sessionId);
        return session && session.binding === input.binding && session.lane === lane
            ? result : browserOpenFailure(input.requestId, 'browser_session_stale', 'authorization');
    }

    async function browserSession (operation, value, signal, lane = 'code') {
        const input = browserSessionInput(operation, value);
        const runId = typeof value?.requestId === 'string' && UUID.test(value.requestId) ? value.requestId : null;
        const limits = lanes.get(lane);
        if (!input || !limits) return browserOpenFailure(runId, 'invalid_request', 'request');
        forget();
        const fingerprint = createHash('sha256').update(JSON.stringify([operation, ...Object.entries(input).sort()])).digest('hex');
        const previous = runs.get(runId);
        if (previous) {
            if (previous.fingerprint !== fingerprint || previous.lane !== lane) return browserOpenFailure(runId, 'request_conflict', 'request');
            if (!previous.result) return browserOpenFailure(runId, 'request_pending', 'request', true);
            return replay(operation, input, previous.result, lane);
        }
        if (held(lane, runs) >= limits.maxRecords) {
            // Close is never refused for want of a request record: the owner can always end its session.
            if (operation === 'close') return perform(operation, input, signal, lane);
            return browserOpenFailure(runId, 'browser_unavailable', 'runtime', true);
        }
        const run = { fingerprint, lane, expires: Infinity, result: null };
        runs.set(runId, run);
        try {
            run.result = await perform(operation, input, signal, lane);
            return run.result;
        } finally {
            run.expires = now() + RECORD_MS;
        }
    }

    browserSession.active = lane => (lane === undefined ? sessions.size : held(lane, sessions));
    browserSession.launching = lane => (lane === undefined
        ? [...launching.values()].reduce((sum, count) => sum + count, 0) : launching.get(lane) ?? 0);
    browserSession.closeAll = () => Promise.all([...sessions.values()].map(release));
    return browserSession;
}
