/**
 * The EZiL Browser tools, version `ezil-browser-tools/1`: one schema and one dispatch for both callers.
 *
 *   - Code's `ezil-browser` stdio built-in (`extensions/ezil-models/src/browser-mcp-stdio.ts`) reaches this desktop's
 *     sidecar over the loopback boot capability.
 *   - The EZiL Browser app (`/app/browser`) calls `POST /api/shell/browser-tools`, which derives the binding on the
 *     server and forwards through the Worker and the AWS host edge.
 *
 * Both end at the one session service, `worker/sidecar/mcp-browser-session.mjs` (and `mcp-browser-open.mjs` for
 * `browser_open_url`): a disposable context on the desktop's managed Chrome. This module is plain ESM with no imports,
 * so the app, the shell bundle, the Worker and the extension bundle all import it directly. The sidecar keeps its own
 * field sets; `worker/sidecar/mcp-browser-session.test.mjs` asserts they equal `BROWSER_SESSION_FIELDS`.
 */

export const BROWSER_TOOLS_CONTRACT_VERSION = 'ezil-browser-tools/1';

export const browserOpenTool = {
    name: 'browser_open_url',
    description: 'Open an approved test or project preview URL in the browser on this EZiL computer. Returns the final location, title and document status.',
    inputSchema: {
        type: 'object', additionalProperties: false, required: ['url'],
        properties: {
            url: { type: 'string', maxLength: 2048, description: 'The HTTP or HTTPS test URL.' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, default: 15000 },
        },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

/** `browser_open_url` arguments: an HTTP(S) URL without credentials and a bounded timeout, or undefined. */
export function browserOpenInput(value) {
    const args = object(value);
    if (!args || Object.keys(args).some(key => key !== 'url' && key !== 'timeoutMs')
        || typeof args.url !== 'string' || args.url.length > 2048 || !/^https?:\/\//i.test(args.url)
        || /[\s\\\u0000-\u001f\u007f]/u.test(args.url)) return;
    const timeoutMs = args.timeoutMs === undefined ? 15000 : args.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) return;
    try {
        const parsed = new URL(args.url);
        if (parsed.username || parsed.password) return;
    } catch { return; }
    return { url: args.url, timeoutMs };
}

export const BROWSER_TOOL_FAILURES = new Set([
    'invalid_request', 'invalid_url', 'destination_denied', 'browser_unauthorized',
    'computer_unavailable', 'browser_session_stale', 'browser_unavailable', 'cdp_attach_failed',
    'navigation_timeout', 'cancelled', 'connection_lost', 'target_closed',
    'request_conflict', 'request_pending', 'browser_busy',
]);
export const BROWSER_TOOL_STAGES = new Set(['request', 'authorization', 'placement', 'destination', 'runtime', 'attach', 'navigation', 'cleanup']);

function openReceipt(value, runId, requestedUrl) {
    const reply = object(value);
    if (reply?.runId !== runId) return;
    if (reply.ok === true && typeof reply.finalUrl === 'string' && reply.finalUrl.length <= 2048
        && typeof reply.title === 'string' && reply.title.length <= 512
        && (reply.httpStatus === null || (Number.isInteger(reply.httpStatus)
            && Number(reply.httpStatus) >= 100 && Number(reply.httpStatus) <= 599))
        && typeof reply.elapsedMs === 'number' && Number.isInteger(reply.elapsedMs) && reply.elapsedMs >= 0 && reply.elapsedMs <= 40000) {
        try {
            const finalUrl = new URL(reply.finalUrl);
            if (!['http:', 'https:'].includes(finalUrl.protocol) || finalUrl.username || finalUrl.password
                || finalUrl.search || finalUrl.hash || finalUrl.origin !== new URL(requestedUrl).origin) return;
        } catch { return; }
        return { ok: true, runId, finalUrl: reply.finalUrl, title: reply.title, httpStatus: reply.httpStatus, elapsedMs: reply.elapsedMs };
    }
    if (reply.ok === false && typeof reply.error === 'string' && BROWSER_TOOL_FAILURES.has(reply.error)
        && typeof reply.stage === 'string' && BROWSER_TOOL_STAGES.has(reply.stage) && typeof reply.retryable === 'boolean') {
        return { ok: false, runId, error: reply.error, stage: reply.stage, retryable: reply.retryable };
    }
}

// ── The disposable Browser session (worker/sidecar/mcp-browser-session.mjs) ──────────────────────
// One fresh browser context on the computer, held between calls: launch on an approved project or test
// URL, read its controls, click one, navigate within the same origin, close.

const opaque = /^[A-Za-z0-9_-]{22}$/;
const sessionIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$', description: 'The sessionId browser_launch returned.' };
const urlSchema = { type: 'string', maxLength: 2048, description: 'The HTTP or HTTPS test URL.' };
const timeoutSchema = { type: 'integer', minimum: 1000, maximum: 30000, default: 15000 };
const scope = 'Uses a fresh browser context on this EZiL computer with no cookies, sign-ins or tabs of the user\'s own Browser, limited to the approved test origin it was launched on.';

/** The body fields of each session operation, before the transport adds `requestId` and the sidecar `binding`. */
export const BROWSER_SESSION_FIELDS = {
    launch: ['url', 'timeoutMs'],
    navigate: ['sessionId', 'url', 'timeoutMs'],
    snapshot: ['sessionId'],
    click: ['sessionId', 'ref'],
    close: ['sessionId'],
};

function sessionTool(name, description, properties, required, annotations) {
    return {
        name, description: `${description} ${scope}`, annotations,
        inputSchema: { type: 'object', additionalProperties: false, required, properties },
    };
}

function sessionArgs(value, names) {
    const args = object(value);
    if (!args || Object.keys(args).some(key => !names.includes(key))) return;
    if (names.includes('sessionId') && (typeof args.sessionId !== 'string' || !opaque.test(args.sessionId))) return;
    if (names.includes('ref') && (typeof args.ref !== 'string' || !opaque.test(args.ref))) return;
    return args;
}

function urlCall(operation, value, names) {
    const args = sessionArgs(value, names);
    const target = args && browserOpenInput({ url: args.url, ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }) });
    if (!args || !target) return;
    const sessionId = args.sessionId;
    return {
        operation, sessionId, origin: new URL(target.url).origin, timeoutMs: target.timeoutMs,
        body: { ...(sessionId ? { sessionId } : {}), url: target.url, timeoutMs: target.timeoutMs },
    };
}

function plainCall(operation, value, names) {
    const args = sessionArgs(value, names);
    if (!args) return;
    const body = { sessionId: args.sessionId };
    if (names.includes('ref')) body.ref = args.ref;
    return { operation, sessionId: args.sessionId, body, timeoutMs: 15000 };
}

const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const browserSessionTools = [
    {
        tool: sessionTool('browser_launch', 'Launch a disposable browser session on an approved test or project preview URL. Returns a sessionId and the final location, title and document status.',
            { url: urlSchema, timeoutMs: timeoutSchema }, ['url'], writes),
        call: value => urlCall('launch', value, ['url', 'timeoutMs']),
    },
    {
        tool: sessionTool('browser_navigate', 'Navigate a browser session to another URL on the origin it was launched on.',
            { sessionId: sessionIdSchema, url: urlSchema, timeoutMs: timeoutSchema }, ['sessionId', 'url'], writes),
        call: value => urlCall('navigate', value, ['sessionId', 'url', 'timeoutMs']),
    },
    {
        tool: sessionTool('browser_snapshot', 'List the visible buttons, links and text fields of the session\'s page, each with a ref for browser_click. A new snapshot replaces earlier refs.',
            { sessionId: sessionIdSchema }, ['sessionId'],
            { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }),
        call: value => plainCall('snapshot', value, ['sessionId']),
    },
    {
        // A click can send or delete something, so it is not marked harmless.
        tool: sessionTool('browser_click', 'Click one button or link by its ref from the latest browser_snapshot. A ref is used once; take a new snapshot afterwards.',
            { sessionId: sessionIdSchema, ref: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$', description: 'A ref from the latest browser_snapshot.' } },
            ['sessionId', 'ref'], { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
        call: value => plainCall('click', value, ['sessionId', 'ref']),
    },
    {
        tool: sessionTool('browser_close', 'Close a browser session and remove its browser context. The sessionId cannot be used again.',
            { sessionId: sessionIdSchema }, ['sessionId'],
            { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
        call: value => plainCall('close', value, ['sessionId']),
    },
];

/** The six tools in the order Code lists them. */
export const browserTools = [browserOpenTool, ...browserSessionTools.map(entry => entry.tool)];

/** The one dispatch: a tool name and its arguments to the sidecar operation and body, or undefined. */
export function browserToolCall(name, value) {
    if (name === browserOpenTool.name) {
        const args = browserOpenInput(value);
        return args && { operation: 'open_url', origin: new URL(args.url).origin, timeoutMs: args.timeoutMs, body: args };
    }
    return browserSessionTools.find(entry => entry.tool.name === name)?.call(value);
}

function pageUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return false;
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
}

const elementKinds = new Set(['button', 'link', 'text_input']);

function sessionReceipt(value, runId, call) {
    const reply = object(value);
    if (reply?.runId !== runId) return;
    if (reply.ok === false) {
        return typeof reply.error === 'string' && BROWSER_TOOL_FAILURES.has(reply.error) && typeof reply.stage === 'string'
            && BROWSER_TOOL_STAGES.has(reply.stage) && typeof reply.retryable === 'boolean'
            ? { ok: false, runId, error: reply.error, stage: reply.stage, retryable: reply.retryable } : undefined;
    }
    if (reply.ok !== true || typeof reply.sessionId !== 'string' || !opaque.test(reply.sessionId)
        || (call.sessionId !== undefined && reply.sessionId !== call.sessionId)) return;
    const base = { ok: true, runId, sessionId: reply.sessionId };
    if (call.operation === 'close') return reply.closed === true ? { ...base, closed: true } : undefined;
    if (typeof reply.title !== 'string' || reply.title.length > 512) return;
    if (call.operation === 'launch' || call.operation === 'navigate') {
        const opened = openReceipt(reply, runId, String(call.body.url));
        return opened ? { ...base, finalUrl: opened.finalUrl, title: opened.title, httpStatus: opened.httpStatus, elapsedMs: opened.elapsedMs } : undefined;
    }
    if (!pageUrl(reply.pageUrl)) return;
    if (call.operation === 'click') return { ...base, pageUrl: reply.pageUrl, title: reply.title };
    if (!Array.isArray(reply.elements) || reply.elements.length > 16) return;
    const elements = [];
    for (const item of reply.elements) {
        const element = object(item);
        if (!element || typeof element.ref !== 'string' || !opaque.test(element.ref) || typeof element.kind !== 'string'
            || !elementKinds.has(element.kind) || typeof element.label !== 'string' || element.label.length > 80) return;
        elements.push({ ref: element.ref, kind: element.kind, label: element.label });
    }
    return { ...base, pageUrl: reply.pageUrl, title: reply.title, elements };
}

/** The one receipt check: the sidecar's reply to `call` under `runId`, rebuilt from closed fields, or undefined. */
export function browserToolReceipt(value, runId, call) {
    return call.operation === 'open_url' ? openReceipt(value, runId, String(call.body.url)) : sessionReceipt(value, runId, call);
}
