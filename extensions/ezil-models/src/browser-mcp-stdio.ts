import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

export type BrowserRequest = (url: string, options: RequestInit) => Promise<Response>;

const url = 'http://127.0.0.1:9223/internal/code/browser/open-url';
const supportedVersions = ['2024-11-05', '2025-03-26', '2025-06-18'];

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

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined;
}

export function hasBrowserCapability(env: NodeJS.ProcessEnv): boolean {
    return env.EZIL_CODE_BROWSER_MCP === 'on' && /^[A-Za-z0-9_-]{43}$/.test(env.EZIL_CODE_BROWSER_MCP_TOKEN ?? '');
}

/**
 * The MCP definition version for this boot. VS Code keys its cached tool list on it (`cacheNonce`), and under the
 * default `chat.mcp.autostart=newAndOutdated` only starts a server whose cache is missing or outdated before a chat
 * request. A constant version let a list cached on an earlier boot (possibly before the session tools were up) stand
 * forever. The boot capability is fresh per boot, so a domain-separated, truncated hash of it changes per boot and is
 * stable within one; the definition crosses to the workbench, so the capability itself never goes into it.
 */
export function browserDefinitionVersion(token: string): string {
    return createHash('sha256').update('ezil-browser-mcp-definition-version\0').update(token).digest('base64url').slice(0, 16);
}

function input(value: unknown): { url: string; timeoutMs: number } | undefined {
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

const failures = new Set([
    'invalid_request', 'invalid_url', 'destination_denied', 'browser_unauthorized',
    'computer_unavailable', 'browser_session_stale', 'browser_unavailable', 'cdp_attach_failed',
    'navigation_timeout', 'cancelled', 'connection_lost', 'target_closed',
    'request_conflict', 'request_pending', 'browser_busy',
]);
const stages = new Set(['request', 'authorization', 'placement', 'destination', 'runtime', 'attach', 'navigation', 'cleanup']);

function receipt(value: unknown, runId: string, requestedUrl: string) {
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
    if (reply.ok === false && typeof reply.error === 'string' && failures.has(reply.error)
        && typeof reply.stage === 'string' && stages.has(reply.stage) && typeof reply.retryable === 'boolean') {
        return { ok: false, runId, error: reply.error, stage: reply.stage, retryable: reply.retryable };
    }
}

async function openBrowser(args: { url: string; timeoutMs: number }, token: string, signal: AbortSignal, request: BrowserRequest) {
    const runId = randomUUID();
    const unavailable = { ok: false, runId, error: 'browser_unavailable', stage: 'runtime', retryable: false };
    try {
        const response = await request(url, {
            method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ requestId: runId, ...args }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(args.timeoutMs + 5000)]),
        });
        if (!response.ok) return unavailable;
        return receipt(await response.json(), runId, args.url) ?? unavailable;
    } catch { return unavailable; }
}

// ── The disposable Browser session (worker/sidecar/mcp-browser-session.mjs) ──────────────────────
// One fresh browser context on this computer, held between calls: launch on an approved project or test
// URL, read its controls, click one, navigate within the same origin, close. Same capability as above.

const sessionBase = 'http://127.0.0.1:9223/internal/code/browser/session/';
const opaque = /^[A-Za-z0-9_-]{22}$/;
const sessionIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$', description: 'The sessionId browser_launch returned.' };
const urlSchema = { type: 'string', maxLength: 2048, description: 'The HTTP or HTTPS test URL.' };
const timeoutSchema = { type: 'integer', minimum: 1000, maximum: 30000, default: 15000 };
const scope = 'Uses a fresh browser context on this EZiL computer with no cookies, sign-ins or tabs of the user\'s own Browser, limited to the approved test origin it was launched on.';

function sessionTool(name: string, description: string, properties: Record<string, object>, required: string[], annotations: object) {
    return {
        name, description: `${description} ${scope}`, annotations,
        inputSchema: { type: 'object', additionalProperties: false, required, properties },
    };
}

type SessionCall = { operation: string; body: Record<string, unknown>; timeoutMs: number; sessionId?: string; origin?: string };

function sessionArgs(value: unknown, names: string[]): Record<string, unknown> | undefined {
    const args = object(value);
    if (!args || Object.keys(args).some(key => !names.includes(key))) return;
    if (names.includes('sessionId') && (typeof args.sessionId !== 'string' || !opaque.test(args.sessionId))) return;
    if (names.includes('ref') && (typeof args.ref !== 'string' || !opaque.test(args.ref))) return;
    return args;
}

function urlCall(operation: string, value: unknown, names: string[]): SessionCall | undefined {
    const args = sessionArgs(value, names);
    const target = args && input({ url: args.url, ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }) });
    if (!args || !target) return;
    const sessionId = args.sessionId as string | undefined;
    return {
        operation, sessionId, origin: new URL(target.url).origin, timeoutMs: target.timeoutMs,
        body: { ...(sessionId ? { sessionId } : {}), url: target.url, timeoutMs: target.timeoutMs },
    };
}

function plainCall(operation: string, value: unknown, names: string[]): SessionCall | undefined {
    const args = sessionArgs(value, names);
    if (!args) return;
    const body: Record<string, unknown> = { sessionId: args.sessionId };
    if (names.includes('ref')) body.ref = args.ref;
    return { operation, sessionId: args.sessionId as string, body, timeoutMs: 15000 };
}

const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const browserSessionTools = [
    {
        tool: sessionTool('browser_launch', 'Launch a disposable browser session on an approved test or project preview URL. Returns a sessionId and the final location, title and document status.',
            { url: urlSchema, timeoutMs: timeoutSchema }, ['url'], writes),
        call: (value: unknown) => urlCall('launch', value, ['url', 'timeoutMs']),
    },
    {
        tool: sessionTool('browser_navigate', 'Navigate a browser session to another URL on the origin it was launched on.',
            { sessionId: sessionIdSchema, url: urlSchema, timeoutMs: timeoutSchema }, ['sessionId', 'url'], writes),
        call: (value: unknown) => urlCall('navigate', value, ['sessionId', 'url', 'timeoutMs']),
    },
    {
        tool: sessionTool('browser_snapshot', 'List the visible buttons, links and text fields of the session\'s page, each with a ref for browser_click. A new snapshot replaces earlier refs.',
            { sessionId: sessionIdSchema }, ['sessionId'],
            { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }),
        call: (value: unknown) => plainCall('snapshot', value, ['sessionId']),
    },
    {
        // A click can send or delete something, so it is not marked harmless.
        tool: sessionTool('browser_click', 'Click one button or link by its ref from the latest browser_snapshot. A ref is used once; take a new snapshot afterwards.',
            { sessionId: sessionIdSchema, ref: { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$', description: 'A ref from the latest browser_snapshot.' } },
            ['sessionId', 'ref'], { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
        call: (value: unknown) => plainCall('click', value, ['sessionId', 'ref']),
    },
    {
        tool: sessionTool('browser_close', 'Close a browser session and remove its browser context. The sessionId cannot be used again.',
            { sessionId: sessionIdSchema }, ['sessionId'],
            { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
        call: (value: unknown) => plainCall('close', value, ['sessionId']),
    },
];

function pageUrl(value: unknown, origin?: string): value is string {
    if (typeof value !== 'string' || value.length > 2048) return false;
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
            && (origin === undefined || url.origin === origin);
    } catch { return false; }
}

const elementKinds = new Set(['button', 'link', 'text_input']);
// Close has its own capacity, outside the ordinary request cap, so an owner can end a session while other calls are
// stuck: one sidecar request per session (the sidecar keeps two), and a bounded number of callers waiting on it.
const closeSessions = 2;
const closeWaiters = 8;

function sessionReceipt(value: unknown, runId: string, call: SessionCall) {
    const reply = object(value);
    if (reply?.runId !== runId) return;
    if (reply.ok === false) {
        return typeof reply.error === 'string' && failures.has(reply.error) && typeof reply.stage === 'string'
            && stages.has(reply.stage) && typeof reply.retryable === 'boolean'
            ? { ok: false, runId, error: reply.error, stage: reply.stage, retryable: reply.retryable } : undefined;
    }
    if (reply.ok !== true || typeof reply.sessionId !== 'string' || !opaque.test(reply.sessionId)
        || (call.sessionId !== undefined && reply.sessionId !== call.sessionId)) return;
    const base = { ok: true, runId, sessionId: reply.sessionId };
    if (call.operation === 'close') return reply.closed === true ? { ...base, closed: true } : undefined;
    if (typeof reply.title !== 'string' || reply.title.length > 512) return;
    if (call.operation === 'launch' || call.operation === 'navigate') {
        const opened = receipt(reply, runId, String(call.body.url));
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

async function callSession(call: SessionCall, token: string, signal: AbortSignal, request: BrowserRequest) {
    const runId = randomUUID();
    const unavailable = { ok: false, runId, error: 'browser_unavailable', stage: 'runtime', retryable: false };
    try {
        const response = await request(sessionBase + call.operation, {
            method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ requestId: runId, ...call.body }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(call.timeoutMs + 5000)]),
        });
        if (!response.ok) return unavailable;
        return sessionReceipt(await response.json(), runId, call) ?? unavailable;
    } catch { return unavailable; }
}

/**
 * Whether this desktop's sidecar serves the session tools (off unless the desktop was started with them on). A 404,
 * or an older sidecar without the route, is a definite "no"; a sidecar that isn't up yet is undefined and asked again.
 */
async function sessionsAvailable(token: string, request: BrowserRequest, timeoutMs: number, signal: AbortSignal): Promise<boolean | undefined> {
    try {
        const response = await request(sessionBase + 'status', {
            method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ requestId: randomUUID() }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (response.status === 404) return false;
        if (!response.ok) return;
        const reply = object(await response.json());
        return reply?.ok === true && reply.enabled === true;
    } catch { return; }
}

/**
 * How long `tools/list` waits for a definite sidecar status, and how long it keeps asking afterwards.
 *
 * The workbench (VS Code 1.141, `chatService.sendRequest`) holds the first Agent request until an auto-started server's
 * first `tools/list` answers, with no timeout of its own; after 2.5 s it shows the starting server with a Skip link.
 * So every millisecond waited here delays that first prompt when the sidecar is down. `replyWaitMs` covers a sidecar
 * that is still starting; past it the reply lists the URL tool only, the status keeps being asked in the background
 * for `backgroundMs` (more slowly), and `notifications/tools/list_changed` follows once the session tools turn out on.
 */
export type StatusTiming = { replyWaitMs: number; retryMs: number; backgroundMs: number };
export const statusTiming: StatusTiming = { replyWaitMs: 8000, retryMs: 500, backgroundMs: 300_000 };

export function serveBrowserMcp(
    stdin: Readable, stdout: Writable, token: string, request: BrowserRequest = fetch, timing: StatusTiming = statusTiming,
): void {
    const pending = new Map<string | number, AbortController>();
    // In-flight closes by session, and the callers waiting on them. A cancelled caller stops waiting; the close goes on.
    const closing = new Map<string, Promise<Record<string, unknown>>>();
    const closeCallers = new Map<string | number, AbortController>();
    // Whether the session tools are on: undefined until the sidecar answers definitely (then fixed for this connection).
    let sessions: boolean | undefined;
    // The one status loop every tools/list shares, and whether a reply went out before the status was known.
    let asking: Promise<void> | undefined;
    let owesListChanged = false;
    const closed = new AbortController();
    const lines = createInterface({ input: stdin, crlfDelay: Infinity });
    let initialized = false;
    function result(id: string | number, value: unknown): void {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\n');
    }
    function error(id: string | number | null, code: number, message: string): void {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
    }
    const pause = (ms: number, signal: AbortSignal) => sleep(Math.max(0, ms), undefined, { signal }).catch(() => {});
    /** Ask the sidecar until it answers definitely, the background window ends or the client goes away. */
    function askStatus(): Promise<void> {
        return asking ??= (async () => {
            const start = Date.now();
            const giveUpAt = start + timing.backgroundMs;
            while (!closed.signal.aborted && Date.now() < giveUpAt) {
                const enabled = await sessionsAvailable(token, request, Math.min(3000, giveUpAt - Date.now()), closed.signal);
                if (closed.signal.aborted) return;
                if (enabled !== undefined) {
                    sessions = enabled;
                    if (enabled && owesListChanged) stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
                    owesListChanged = false;
                    return;
                }
                const gap = Date.now() - start < timing.replyWaitMs ? timing.retryMs : timing.retryMs * 8;
                await pause(Math.min(gap, giveUpAt - Date.now()), closed.signal);
            }
        })().finally(() => { asking = undefined; });
    }
    lines.on('close', () => {
        closed.abort();
        for (const controller of pending.values()) controller.abort();
    });
    lines.on('line', line => {
        if (line.length > 16384) return error(null, -32600, 'Invalid request');
        let call: Record<string, unknown> | undefined;
        try { call = object(JSON.parse(line)); } catch { return error(null, -32700, 'Parse error'); }
        if (call?.jsonrpc !== '2.0' || typeof call.method !== 'string') return error(null, -32600, 'Invalid request');
        const { id, method } = call;
        const params = object(call.params);
        if (id === undefined) {
            if (method === 'notifications/cancelled' && params) {
                const requestId = params.requestId;
                if (typeof requestId === 'number' || typeof requestId === 'string') {
                    pending.get(requestId)?.abort();
                    closeCallers.get(requestId)?.abort();
                }
            }
            return;
        }
        if (typeof id !== 'number' && typeof id !== 'string') return error(null, -32600, 'Invalid request ID');
        if (method === 'initialize') {
            if (initialized || typeof params?.protocolVersion !== 'string') return error(id, -32602, 'Invalid initialization');
            const protocolVersion = supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : '2025-06-18';
            initialized = true;
            return result(id, { protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'ezil-browser', version: '1.0.0' } });
        }
        if (method === 'ping') return result(id, {});
        if (!initialized) return error(id, -32600, 'Initialize first');
        if (method === 'tools/list') {
            // Session tools only on a definite "enabled". Without a definite answer yet, the client is owed a list_changed.
            const reply = () => {
                if (closed.signal.aborted) return;
                if (sessions === undefined) owesListChanged = true;
                result(id, { tools: [browserOpenTool, ...(sessions ? browserSessionTools.map(entry => entry.tool) : [])] });
            };
            if (sessions !== undefined) return reply();
            const waited = new AbortController();
            void Promise.race([askStatus(), pause(timing.replyWaitMs, AbortSignal.any([closed.signal, waited.signal]))])
                .then(() => { waited.abort(); reply(); });
            return;
        }
        if (method !== 'tools/call') return error(id, -32601, 'Method not found');
        const args = params?.name === browserOpenTool.name ? input(params.arguments) : undefined;
        const sessionCall = browserSessionTools.find(entry => entry.tool.name === params?.name)?.call(params?.arguments);
        if (!args && !sessionCall) return error(id, -32602, 'Invalid browser tool arguments');
        if (pending.has(id) || closeCallers.has(id)) return error(id, -32600, 'Request unavailable');
        const reply = (value: Record<string, unknown>) => result(id, {
            content: [{ type: 'text', text: JSON.stringify(value) }],
            structuredContent: value,
            isError: !value.ok,
        });
        if (sessionCall?.operation === 'close') {
            const sessionId = sessionCall.sessionId!;
            let shared = closing.get(sessionId);
            if ((!shared && closing.size >= closeSessions) || closeCallers.size >= closeWaiters) return error(id, -32600, 'Request unavailable');
            if (!shared) {
                // Bounded by its own timeout; not tied to any one caller, so a cancelled caller can't strand the session.
                shared = callSession(sessionCall, token, new AbortController().signal, request).finally(() => closing.delete(sessionId));
                closing.set(sessionId, shared);
            }
            const caller = new AbortController();
            closeCallers.set(id, caller);
            void shared.then(value => { if (!caller.signal.aborted) reply(value); }).finally(() => closeCallers.delete(id));
            return;
        }
        if (pending.size >= 16) return error(id, -32600, 'Request unavailable');
        const controller = new AbortController();
        pending.set(id, controller);
        const operation = args
            ? openBrowser(args, token, controller.signal, request)
            : callSession(sessionCall!, token, controller.signal, request);
        void operation.then(value => {
            if (!controller.signal.aborted) reply(value);
        }).finally(() => pending.delete(id));
    });
}
