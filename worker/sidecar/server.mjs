#!/usr/bin/env node
/**
 * EZiL OS browser sidecar — the HTTP face of the desktop's real Chrome.
 *
 * ── What this is for ────────────────────────────────────────────────────────
 * The desktop browser had exactly one input path: XTEST / `xdotool`. That
 * genuinely works (docs/NEKO-GROUND-TRUTH.md §f proves it with a synthetic
 * click that opened a tab), but it is blind coordinate clicking against a
 * video stream — the caller has no idea what is under the cursor. This gives
 * the same browser an addressable surface instead.
 *
 * ── The bind, stated exactly ────────────────────────────────────────────────
 *   Chrome's CDP:  127.0.0.1:9222   loopback ONLY, never exposed, never proxied
 *   this server:   0.0.0.0:9223     reached by `sandbox.containerFetch` from
 *                                   the Worker, NOT through preview-bridge.ts
 *                                   (which accepts 3002 and 8443 by design and
 *                                   whose narrowness is load-bearing)
 *
 * 🔴 The asymmetry is the whole design. CDP is unauthenticated and total.
 * Anything that can reach 9222 can read every page, exfiltrate the profile's
 * cookies and run arbitrary JS in any origin the browser is logged into. So
 * 9222 stays on loopback (Chromium M113+ enforces that anyway, and we do not
 * fight it), and what leaves the container is this fixed verb set — no
 * `evaluate`, no `raw`, no "forward this CDP command". See `verbs.mjs`.
 *
 * ── THE REDACTION CHOKE POINT IS IN THIS FILE ───────────────────────────────
 * `respond()` serializes all responses. For legacy automation payloads,
 * `redactDeep` runs there, on success responses and error responses alike. The
 * verb handlers deliberately do NOT redact — they emit what they see, and this
 * is what stops it. One guard, one place, so that deleting it turns the test
 * red and a reviewer can see in one diff whether the property still holds.
 * `redaction.test.mjs` is that test; `README.md` has the mutation procedure.
 *
 * ── Status codes ────────────────────────────────────────────────────────────
 * A verb-level failure answers HTTP 200 with `{ok:false,error,detail}`. The
 * contract makes `ok` the channel, and mixing transport failure with verb
 * failure is how a caller ends up reporting "the sidecar is down" for a typo
 * in a ref. Genuinely non-contract conditions (unknown path, wrong method,
 * oversized body) answer 404/405/413 — also in the error shape, so a caller
 * that only ever reads the body still gets a usable answer.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { ERROR_CODES } from './contract.mjs';
import { VERBS } from './verbs.mjs';
import { redactDeep } from './redact.mjs';
import { createMcpObservation, observationPayload, OBSERVE_PATH, UNIVERSE_STAGING_ORIGIN } from './mcp-observation.mjs';
import { PUBLIC_WEB_ACTIONS, publicWebPayload } from './public-web-tab.mjs';
import { browserUiPayload } from './mcp-observation-payload.mjs';
import { BROWSER_OPEN_PATH, CODE_BROWSER_OPEN_PATH, browserOpenFailure, createMcpBrowserOpen } from './mcp-browser-open.mjs';
import { BROWSER_SESSION_OPERATIONS, CODE_BROWSER_SESSION_PATH, createMcpBrowserSession } from './mcp-browser-session.mjs';
import { CODE_BROWSER_MCP_PATH, PLAYWRIGHT_MCP_OPERATIONS, createMcpPlaywright } from './mcp-playwright.mjs';

const PORT = Number.parseInt(process.env.EZIL_SIDECAR_PORT ?? '9223', 10) || 9223;
const HOST = process.env.EZIL_SIDECAR_HOST ?? '0.0.0.0';
const CDP_PORT = Number.parseInt(process.env.EZIL_CDP_PORT ?? '9222', 10) || 9222;
const CDP_URL = process.env.EZIL_CDP_URL ?? `http://127.0.0.1:${CDP_PORT}`;

/** Request bodies are small by construction; anything larger is a mistake or
 *  an attempt to wedge the process. */
const MAX_BODY_BYTES = 256 * 1024;
const BROWSER_OPEN_BODY_BYTES = 4096;
// One official Playwright MCP tools/call (e.g. a browser_fill_form with its fields), with its request ID and connection.
const PLAYWRIGHT_MCP_BODY_BYTES = 16 * 1024;
const BOOT_CAPABILITY = /^[A-Za-z0-9_-]{43}$/;
const APP_BINDING = /^[0-9a-f]{64}$/;
const APP_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The app's lane of the one session service: its calls cross the Worker (8 s) and the AWS host edge (9 s), so each
// one is bounded inside them, and it holds at most one session and 64 request records beside Code's own.
const APP_TIMEOUT_MS = 6_000;
export const APP_BROWSER_LANE = Object.freeze({ maxSessions: 1, maxRecords: 64, opMs: 6_000, launchSlackMs: 1_500, navigateSlackMs: 1_500 });

function validBrowserOpenAuthorization (header, capability) {
    if (typeof capability !== 'string' || !BOOT_CAPABILITY.test(capability)
        || typeof header !== 'string' || header.length !== 50 || !header.startsWith('Bearer ')) return false;
    const value = header.slice(7);
    return BOOT_CAPABILITY.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(capability));
}

/** The complete set of routes. `VERBS` keys are `"<METHOD> <path>"`. */
export const ROUTES = Object.keys(VERBS);

/** Construct without binding or connecting, so the HTTP boundary can be tested offline. */
export function createSidecarServer (surface, {
    observe = createMcpObservation(surface, { allowedOrigins: process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS }),
    browserOpen = createMcpBrowserOpen(surface, { allowedOrigins: process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS }),
    // One session service for Code and the EZiL Browser app, each in its own lane.
    browserSession = createMcpBrowserSession(surface, {
        allowedOrigins: process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS, lanes: { app: APP_BROWSER_LANE },
        // Code's two-session cap counts its official Playwright MCP sessions too (and that lane counts these).
        shared: { code: () => playwrightMcp?.held?.() ?? 0 },
    }),
    // Code's official Playwright MCP lane: upstream's own tools on a guarded context of this desktop's Chrome. Served
    // under the same switch and gate as Code's session tools; `EZIL_CODE_BROWSER_MCP_CAPS` may turn on `vision`.
    playwrightMcp = createMcpPlaywright(surface, {
        allowedOrigins: process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS, capabilities: process.env.EZIL_CODE_BROWSER_MCP_CAPS,
        shared: () => (browserSession.active?.('code') ?? 0) + (browserSession.launching?.('code') ?? 0),
    }),
    // `false` turns the lane off where Code sessions are on (its routes answer 404, as on a sidecar without it), so Code
    // falls back to its session tools.
    codePlaywrightMcp = true,
    // Code's session tools are off unless this desktop was started with them on; `browser_open_url` is unaffected.
    codeBrowserSessions = process.env.EZIL_CODE_BROWSER_SESSIONS === 'on',
    workerBrowserOpenToken = process.env.EZIL_WORKER_BROWSER_MCP_TOKEN,
    workerBrowserControl = process.env.EZIL_WORKER_BROWSER_CONTROL === 'on',
    profileBuilderOpen = (process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS ?? '').split(/[\s,]+/u).includes(UNIVERSE_STAGING_ORIGIN),
    codeBrowserOpenToken = process.env.EZIL_CODE_BROWSER_MCP_TOKEN,
    // The EZiL Browser app's tools reach the same open and session services as Code, on the app lane. They are served
    // only where this desktop serves disposable sessions at all.
    appBrowserTools = process.env.EZIL_CODE_BROWSER_SESSIONS === 'on',
} = {}) {
    const codeBinding = typeof codeBrowserOpenToken === 'string' && BOOT_CAPABILITY.test(codeBrowserOpenToken)
        ? createHash('sha256').update('EZIL-CODE-BROWSER-OPEN/1\0').update(codeBrowserOpenToken).digest('hex')
        : null;
    /**
     * Serialise, REDACT, and write. Nothing else in this process writes a body.
     *
     * The secret set is gathered here rather than being passed in, because a
     * handler that threw halfway is exactly the case where the caller most needs
     * this to still happen — `surface.allSecrets()` falls back to the values this
     * process has typed when the page can no longer be read at all.
     */
    async function respond (res, status, payload, kind) {
        // The observer's closed metadata has no page content. It must never
        // inspect passwords to redact a response.
        let safe;
        if (kind === 'public-web' || kind === 'public-capture') safe = publicWebPayload(payload, { capture: kind === 'public-capture' });
        else if (kind === 'observation') safe = observationPayload(payload);
        else if (kind === 'browser-ui') safe = browserUiPayload(payload);
        // The open receipt is constructed from closed fields in the private
        // handler and must not inspect the desktop user's existing pages.
        else if (kind === 'browser-open') safe = payload;
        else {
            const secrets = await surface.allSecrets();
            safe = redactDeep(payload, secrets);
        }
        const body = Buffer.from(JSON.stringify(safe), 'utf8');
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(body.length),
            'cache-control': 'no-store',
        });
        res.end(body);
    }

    // Fixed text only: built from the constant route list, never from the request.
    const UNKNOWN_VERB_DETAIL = `Unknown verb. This surface is a fixed verb set (${ROUTES.join(', ')}) and has no CDP passthrough.`;

    function errorPayload (code, detail = 'Request failed.') {
        // Return a value from the fixed contract, never an exception's own string.
        const safeCode = ERROR_CODES.find((known) => known === code) ?? 'chrome_unreachable';
        return { ok: false, error: safeCode, detail };
    }

    function readBody (req, limit = MAX_BODY_BYTES) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > limit) {
                    reject(Object.assign(new Error('request body too large'), { httpStatus: 413, code: 'bad_request' }));
                    req.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => resolve(Buffer.concat(chunks)));
            req.on('error', reject);
        });
    }

    const server = createServer((req, res) => {
        void handle(req, res).catch(async (err) => {
            console.error('[ezil-sidecar] request failed:', err);
            try {
                await respond(res, 200, errorPayload('chrome_unreachable'));
            } catch { /* the socket is already gone */ }
        });
    });

    async function handle (req, res) {
        const method = (req.method || 'GET').toUpperCase();
        // Query strings and trailing slashes are normalised away so a caller
        // cannot reach a verb by a path the contract does not name.
        const path = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
        const key = `${method} ${path}`;
        // The private observation has a closed metadata response with no
        // page text. It deliberately does not inspect passwords to redact it.
        if (path === BROWSER_OPEN_PATH || path === CODE_BROWSER_OPEN_PATH) {
            return handleBrowserOpen(req, res, method, path);
        }
        if (path.startsWith(CODE_BROWSER_SESSION_PATH + '/')) {
            return handleBrowserSession(req, res, method, path);
        }
        if (path.startsWith(CODE_BROWSER_MCP_PATH + '/')) {
            return handlePlaywrightMcp(req, res, method, path);
        }
        if (req.url === OBSERVE_PATH && method === 'POST') {
            let outcome = { ok: false, error: 'browser_invalid_request' };
            let modern = false;
            let profile = false;
            let publicWeb = false;
            let capture = false;
            try {
                const raw = await readBody(req, 4096);
                const input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
                // Before every other kind: an app tool body never reaches the fixed read below, which has no capability check.
                if (input !== null && typeof input === 'object' && Object.hasOwn(input, 'browserTool')) {
                    return await handleAppBrowserTool(req, res, input);
                }
                modern = input !== null && typeof input === 'object' && Object.hasOwn(input, 'action');
                profile = modern && input.action?.kind === 'open_profile_builder';
                publicWeb = modern && PUBLIC_WEB_ACTIONS.includes(input.action?.kind);
                capture = publicWeb && input.action.kind === 'capture_public_page';
                if (modern && (!((profile || publicWeb) ? profileBuilderOpen : workerBrowserControl) || !validBrowserOpenAuthorization(req.headers.authorization, workerBrowserOpenToken))) {
                    return respond(res, 401, { ok: false, error: 'browser_unavailable' }, 'browser-ui');
                }
                if (modern || raw.byteLength <= 1024) {
                    const cancel = new AbortController();
                    const disconnect = () => cancel.abort();
                    res.once('close', disconnect);
                    try {
                        outcome = await observe(input, cancel.signal);
                    } finally {
                        res.off('close', disconnect);
                    }
                }
            } catch { /* The closed error contains no input or provider data. */ }
            if (publicWeb) return respond(res, 200, outcome, capture ? 'public-capture' : 'public-web');
            if (profile && outcome?.ok === false) return respond(res, 200, outcome, 'browser-ui');
            return respond(res, 200, outcome, modern && !profile ? 'browser-ui' : 'observation');
        }

        const handler = VERBS[key];
        if (!handler) {
            // A path that exists under another method is a 405, so a caller that
            // GETs a POST verb is told what is wrong rather than that it invented
            // the verb.
            const otherMethod = ROUTES.some((r) => r.endsWith(` ${path}`));
            return respond(
                res,
                otherMethod ? 405 : 404,
                errorPayload('bad_request', UNKNOWN_VERB_DETAIL),
            );
        }

        let body = {};
        if (method !== 'GET') {
            let raw;
            try {
                raw = await readBody(req);
            } catch (err) {
                console.error('[ezil-sidecar] body read failed:', err);
                return respond(res, err?.httpStatus === 413 ? 413 : 400, errorPayload('bad_request'));
            }
            if (raw.length > 0) {
                try {
                    body = JSON.parse(raw.toString('utf8'));
                } catch (err) {
                    console.error('[ezil-sidecar] invalid JSON:', err);
                    return respond(res, 200, errorPayload('bad_request'));
                }
            }
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
                return respond(res, 200, errorPayload('bad_request'));
            }
        }

        try {
            const payload = await handler(surface, body);
            return respond(res, 200, payload);
        } catch (err) {
            console.error('[ezil-sidecar] verb failed:', err);
            return respond(res, 200, errorPayload(err?.code));
        }
    }

    async function handleBrowserOpen (req, res, method, path) {
        const fail = (status, error, stage) => respond(res, status, browserOpenFailure(null, error, stage), 'browser-open');
        if (req.url !== path || method !== 'POST') return fail(404, 'browser_unavailable', 'authorization');

        const code = path === CODE_BROWSER_OPEN_PATH;
        const capability = code ? codeBrowserOpenToken : workerBrowserOpenToken;
        const loopback = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (req.headers.origin !== undefined || (code && !loopback)
            || !validBrowserOpenAuthorization(req.headers.authorization, capability)) {
            return fail(401, 'browser_unavailable', 'authorization');
        }

        const disconnect = new AbortController();
        const onDisconnect = () => disconnect.abort();
        res.once('close', onDisconnect);
        req.once('aborted', onDisconnect);
        try {
            const bytes = await readBody(req, BROWSER_OPEN_BODY_BYTES);
            let input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
            if (code) {
                if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3
                    || !Object.keys(input).every(key => ['requestId', 'url', 'timeoutMs'].includes(key))) {
                    return fail(400, 'destination_denied', 'request');
                }
                input = { ...input, binding: codeBinding };
            }
            const result = await browserOpen(input, disconnect.signal);
            if (!res.destroyed) return respond(res, 200, result, 'browser-open');
        } catch (error) {
            if (!res.destroyed) return fail(error?.httpStatus ?? 400, 'destination_denied', 'request');
        } finally {
            req.off('aborted', onDisconnect);
            res.off('close', onDisconnect);
        }
    }

    /**
     * The EZiL Browser app's tools (`ezil-browser-tools/1`), relayed on the observe channel by the Worker and the AWS
     * host edge: exactly `{binding, browserTool: {operation, requestId, ...fields}}`. The OS derives the binding from the
     * signed EZiL ID subject and login session, the owner, the computer and its live placement; this side requires the
     * Worker capability and never takes a binding from inside the tool. 200 and 401 are the only statuses, as the edge
     * relays no others.
     */
    async function handleAppBrowserTool (req, res, input) {
        const fail = (status, error, stage, runId = null) => respond(res, status, browserOpenFailure(runId, error, stage), 'browser-open');
        if (!appBrowserTools || !validBrowserOpenAuthorization(req.headers.authorization, workerBrowserOpenToken)) {
            return fail(401, 'browser_unavailable', 'authorization');
        }
        const keys = Object.keys(input);
        const tool = input.browserTool;
        // A refusal names a well-formed request ID, so the Worker relays it as this call's answer (not as unavailable).
        const runId = typeof tool?.requestId === 'string' && APP_REQUEST_ID.test(tool.requestId) ? tool.requestId : null;
        if (keys.length !== 2 || !keys.includes('binding') || typeof input.binding !== 'string' || !APP_BINDING.test(input.binding)
            || !tool || typeof tool !== 'object' || Array.isArray(tool) || Object.hasOwn(tool, 'binding')
            || (Object.hasOwn(tool, 'timeoutMs') && !(Number.isInteger(tool.timeoutMs) && tool.timeoutMs <= APP_TIMEOUT_MS))) {
            return fail(200, 'invalid_request', 'request', runId);
        }
        const { operation, ...fields } = tool;
        const value = { ...fields, binding: input.binding };
        const cancel = new AbortController();
        const disconnect = () => cancel.abort();
        res.once('close', disconnect);
        try {
            let result;
            if (operation === 'open_url') result = await browserOpen(value, cancel.signal);
            else if (BROWSER_SESSION_OPERATIONS.includes(operation)) result = await browserSession(operation, value, cancel.signal, 'app');
            else return fail(200, 'invalid_request', 'request', runId);
            if (!res.destroyed) return respond(res, 200, result, 'browser-open');
        } finally {
            res.off('close', disconnect);
        }
    }

    /** Code's disposable Browser session: the Code open-url gate, one fixed operation per path. */
    async function handleBrowserSession (req, res, method, path) {
        const fail = (status, error, stage) => respond(res, status, browserOpenFailure(null, error, stage), 'browser-open');
        const operation = path.slice(CODE_BROWSER_SESSION_PATH.length + 1);
        if (!codeBrowserSessions || req.url !== path || method !== 'POST'
            || !(BROWSER_SESSION_OPERATIONS.includes(operation) || operation === 'status')) {
            return fail(404, 'browser_unavailable', 'authorization');
        }
        const loopback = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (req.headers.origin !== undefined || !loopback || !codeBinding
            || !validBrowserOpenAuthorization(req.headers.authorization, codeBrowserOpenToken)) {
            return fail(401, 'browser_unavailable', 'authorization');
        }

        const disconnect = new AbortController();
        const onDisconnect = () => disconnect.abort();
        res.once('close', onDisconnect);
        req.once('aborted', onDisconnect);
        try {
            const bytes = await readBody(req, BROWSER_OPEN_BODY_BYTES);
            const input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
            if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'binding')) {
                return fail(400, 'invalid_request', 'request');
            }
            // Discovery: the Code adapter lists the session tools only when this answers.
            if (operation === 'status') return respond(res, 200, { ok: true, enabled: true }, 'browser-open');
            const result = await browserSession(operation, { ...input, binding: codeBinding }, disconnect.signal, 'code');
            if (!res.destroyed) return respond(res, 200, result, 'browser-open');
        } catch (error) {
            if (!res.destroyed) return fail(error?.httpStatus ?? 400, 'invalid_request', 'request');
        } finally {
            req.off('aborted', onDisconnect);
            res.off('close', onDisconnect);
        }
    }

    /**
     * Code's official Playwright MCP lane (`status`, `call`, `release`): exactly the gate of Code's session tools above.
     * Served only where this desktop serves Code sessions; loopback, no Origin, this boot's Code capability; the
     * binding is derived here from that capability and a body that names one is refused. The reply is the lane's own
     * bounded receipt (an upstream CallToolResult of at most 4 MiB), so it gets no page-secret pass over the desktop.
     */
    async function handlePlaywrightMcp (req, res, method, path) {
        const fail = (status, error, stage) => respond(res, status, browserOpenFailure(null, error, stage), 'browser-open');
        const operation = path.slice(CODE_BROWSER_MCP_PATH.length + 1);
        if (!codeBrowserSessions || codePlaywrightMcp !== true || typeof playwrightMcp !== 'function'
            || req.url !== path || method !== 'POST' || !PLAYWRIGHT_MCP_OPERATIONS.includes(operation)) {
            return fail(404, 'browser_unavailable', 'authorization');
        }
        const loopback = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (req.headers.origin !== undefined || !loopback || !codeBinding
            || !validBrowserOpenAuthorization(req.headers.authorization, codeBrowserOpenToken)) {
            return fail(401, 'browser_unavailable', 'authorization');
        }
        try {
            const bytes = await readBody(req, PLAYWRIGHT_MCP_BODY_BYTES);
            const input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
            if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'binding')) {
                return fail(400, 'invalid_request', 'request');
            }
            // A call runs to its own bound even when Code's request goes away, so its session stays consistent.
            const result = await playwrightMcp(operation, { ...input, binding: codeBinding });
            if (!res.destroyed) return respond(res, 200, result, 'browser-open');
        } catch (error) {
            if (!res.destroyed) return fail(error?.httpStatus ?? 400, 'invalid_request', 'request');
        }
    }

    /** At startup: the Playwright MCP lane's private scratch directory, with crashed sidecars' leftovers removed. */
    server.prepare = async () => (typeof playwrightMcp?.prepare === 'function' ? playwrightMcp.prepare() : null);
    /** On shutdown: the Playwright MCP lane's sessions end and their output goes with this process's scratch directory. */
    server.shutdown = async () => { if (typeof playwrightMcp?.shutdown === 'function') await playwrightMcp.shutdown(); };
    return server;
}

/**
 * The SIGTERM / SIGINT handler: stop taking connections, end the Playwright MCP lane's sessions (removing their output)
 * and exit once both are done, or after `graceMs` whatever is left. A second signal waits for the first shutdown.
 */
export function shutdownOnSignal (server, { exit = code => process.exit(code), graceMs = 5000, log = console.log } = {}) {
    let stopping = null;
    return signal => (stopping ??= (async () => {
        log(`[ezil-sidecar] ${signal} — closing`);
        const timer = setTimeout(() => exit(0), graceMs);
        timer.unref?.();
        const closed = new Promise(resolve => server.close(() => resolve()));
        server.closeIdleConnections?.();
        await Promise.allSettled([Promise.resolve().then(() => server.shutdown?.()), closed]);
        clearTimeout(timer);
        exit(0);
    })());
}

async function startServer () {
    const { BrowserSurface } = await import('./browser.mjs');
    const surface = new BrowserSurface(CDP_URL);
    const server = createSidecarServer(surface);
    // Before listening: a crashed or restarted sidecar's session output is removed (its own directories only).
    try {
        const prepared = await server.prepare();
        if (prepared?.removed?.length) console.log(`[ezil-sidecar] removed ${prepared.removed.length} stale Playwright MCP scratch directories`);
    } catch (err) {
        console.log(`[ezil-sidecar] Playwright MCP scratch not prepared: ${err.message}`);
    }
    server.listen(PORT, HOST, () => {
        console.log(`[ezil-sidecar] listening on ${HOST}:${PORT}, CDP ${CDP_URL}`);
        console.log(`[ezil-sidecar] verbs: ${ROUTES.join(', ')}`);
        console.log('[ezil-sidecar] no CDP passthrough verb exists; none may be added');
        // Warm the connection so `/health` answers truthfully on the first call
        // instead of reporting a disconnected browser that is in fact fine.
        surface.connect().then(
            () => console.log('[ezil-sidecar] connected to Chrome over CDP'),
            (err) => console.log(`[ezil-sidecar] Chrome not reachable yet: ${err.message}`),
        );
    });

    // A sidecar that cannot bind must not take the boot down with it — the
    // launcher in start-neko.sh already treats a missing listener as a skipped
    // phase. Log and exit, so the supervisor's picture is accurate.
    server.on('error', (err) => {
        console.error(`[ezil-sidecar] listen failed: ${err.message}`);
        process.exit(1);
    });

    const onSignal = shutdownOnSignal(server);
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void onSignal(signal); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await startServer();
}
