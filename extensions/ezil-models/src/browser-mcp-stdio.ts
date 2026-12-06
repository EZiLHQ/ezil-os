import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
// The six tool definitions, the tool → operation dispatch and the receipt checks are the shared
// `ezil-browser-tools/1` contract, also served to the EZiL Browser app by `POST /api/shell/browser-tools`.
import {
    BROWSER_TOOL_FAILURES, BROWSER_TOOL_STAGES, browserOpenTool, browserSessionTools, browserToolCall, browserToolReceipt,
    browserTools, type BrowserToolCall,
} from '../../../app/src/server/browser-tools/contract.js';
// The official Playwright MCP tools EZiL Browser serves (`playwright-mcp/0.0.86+ezil.1`): upstream's own names and
// schemas, run by the pinned `@playwright/mcp` in this desktop's sidecar. This server lists them and relays calls.
import {
    PLAYWRIGHT_MCP_CONTRACT_VERSION, PLAYWRIGHT_MCP_OPT_IN, playwrightMcpCall, playwrightMcpTools,
} from '../../../app/src/server/browser-tools/playwright-mcp.js';

export { browserOpenTool, browserSessionTools };
export type BrowserRequest = (url: string, options: RequestInit) => Promise<Response>;

const openPath = 'http://127.0.0.1:9223/internal/code/browser/open-url';
const supportedVersions = ['2024-11-05', '2025-03-26', '2025-06-18'];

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

// ── Transport: this computer's sidecar, over the loopback boot capability ────────────────────────
// `browser_open_url` opens and closes one page; the session tools (worker/sidecar/mcp-browser-session.mjs) hold
// one fresh browser context between calls. The sidecar binds every call to this boot's capability.

const sessionBase = 'http://127.0.0.1:9223/internal/code/browser/session/';
// Close has its own capacity, outside the ordinary request cap, so an owner can end a session while other calls are
// stuck: one sidecar request per session (the sidecar keeps two), and a bounded number of callers waiting on it.
const closeSessions = 2;
const closeWaiters = 8;

async function callSidecar(call: BrowserToolCall, token: string, signal: AbortSignal, request: BrowserRequest) {
    const runId = randomUUID();
    const unavailable = { ok: false, runId, error: 'browser_unavailable', stage: 'runtime', retryable: false };
    try {
        const response = await request(call.operation === 'open_url' ? openPath : sessionBase + call.operation, {
            method: 'POST', redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ requestId: runId, ...call.body }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(call.timeoutMs + 5000)]),
        });
        if (!response.ok) return unavailable;
        return browserToolReceipt(await response.json(), runId, call) ?? unavailable;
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

// ── The Playwright MCP lane: the sidecar's pinned `@playwright/mcp`, one browser context per connection ──────
// Every call carries this connection's id (`connectionId`); the sidecar derives the owner binding itself, so none is
// ever sent. `browser_open_url` stays the one EZiL-only tool, on the relay above.

const playwrightBase = 'http://127.0.0.1:9223/internal/code/browser/mcp/';

/** A CallToolResult as upstream returns it: text and image parts, and `isError` only where upstream set it. */
export type PlaywrightToolResult = {
    content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
    isError?: boolean;
};

/**
 * `callTimeoutMs` bounds each relayed call from the moment it is sent (time spent queued behind another call does not
 * count); `releaseTimeoutMs` bounds the best-effort release when the client goes away.
 */
export type RelayTiming = { callTimeoutMs: number; releaseTimeoutMs: number };
export const relayTiming: RelayTiming = { callTimeoutMs: 25_000, releaseTimeoutMs: 2_000 };
// The largest reply is a screenshot: upstream's base64 image (the sidecar keeps it to about 4 MiB) and the page text.
const replyBytes = 8 * 1024 * 1024;
// Calls queued or running on one connection, the Playwright lane's and `browser_open_url`'s together.
const callLimit = 16;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Upstream's own error result (`### Error`), so a refusal here reads like one from Playwright MCP itself. */
function toolError(message: string): PlaywrightToolResult {
    return { content: [{ type: 'text', text: '### Error\n' + message }], isError: true };
}
const unavailable = () => toolError('EZiL Browser is unavailable.');
const closedFirst = () => toolError('browser_close ended this EZiL Browser session before the call ran.');

function post(request: BrowserRequest, url: string, token: string, body: object, signal: AbortSignal): Promise<Response> {
    return request(url, {
        method: 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal,
    });
}

/**
 * Whether this desktop's sidecar serves the Playwright MCP tools, and which of upstream's opt-in capabilities it has
 * on. A 404 (an older image, or sessions off) and every other definite answer that is not exactly this contract are
 * `null`: the `ezil-browser-tools/1` tools follow. A sidecar that isn't up yet is undefined and asked again.
 */
type PlaywrightLane = { capabilities: string[]; ordered: boolean };
async function playwrightLane(token: string, request: BrowserRequest, timeoutMs: number, signal: AbortSignal): Promise<PlaywrightLane | null | undefined> {
    try {
        const response = await post(request, playwrightBase + 'status', token, { requestId: randomUUID() },
            AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
        if (response.status === 404) return null;
        if (!response.ok) return;
        const reply = object(await response.json());
        const capabilities: unknown = reply?.capabilities;
        if (reply?.ok !== true || reply.enabled !== true || reply.contract !== PLAYWRIGHT_MCP_CONTRACT_VERSION
            || !Array.isArray(capabilities) || capabilities.length > 16
            || !capabilities.every((name): name is string => typeof name === 'string')) return null;
        // Upstream's own opt-in names only: a newer one is not listed, and no name reaches a lookup it could subvert.
        // `ordered`: the sidecar takes each call's `seq` and refuses one sent before a close it has already seen.
        return { capabilities: capabilities.filter(name => Object.hasOwn(PLAYWRIGHT_MCP_OPT_IN, name)), ordered: reply.ordered === true };
    } catch { return; }
}

/** A JSON body of at most `limit` bytes, read as it arrives; a longer one is cut off and refused. */
async function boundedJson(response: Response, limit: number): Promise<unknown> {
    if (Number(response.headers.get('content-length')) > limit || !response.body) return;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
        size += read.value.byteLength;
        if (size > limit) {
            void reader.cancel().catch(() => {});
            return;
        }
        chunks.push(read.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The sidecar's reply to one call under `runId`: upstream's result rebuilt from its closed fields (every field
 * upstream 0.0.86 sends, nothing else), a failure named by its code, or undefined.
 */
function playwrightReceipt(value: unknown, runId: string): PlaywrightToolResult | undefined {
    const reply = object(value);
    if (reply?.runId !== runId) return;
    if (reply.ok === false) {
        const { error, stage, retryable } = reply;
        return typeof error === 'string' && BROWSER_TOOL_FAILURES.has(error) && typeof stage === 'string'
            && BROWSER_TOOL_STAGES.has(stage) && typeof retryable === 'boolean'
            ? toolError(`EZiL Browser failed: ${error} (stage ${stage}${retryable ? ', retryable' : ''}).`) : undefined;
    }
    const result = reply.ok === true ? object(reply.result) : undefined;
    if (!result || !Array.isArray(result.content) || (result.isError !== undefined && typeof result.isError !== 'boolean')) return;
    const content: PlaywrightToolResult['content'] = [];
    for (const item of result.content) {
        const part = object(item);
        if (part?.type === 'text' && typeof part.text === 'string') {
            content.push({ type: 'text', text: part.text });
        } else if (part?.type === 'image' && typeof part.data === 'string' && part.data.length % 4 === 0 && base64.test(part.data)
            && typeof part.mimeType === 'string' && imageTypes.has(part.mimeType)) {
            content.push({ type: 'image', data: part.data, mimeType: part.mimeType });
        } else return;
    }
    return typeof result.isError === 'boolean' ? { content, isError: result.isError } : { content };
}

/**
 * How long `tools/list` waits for a definite sidecar status, and how long it keeps asking afterwards.
 *
 * The workbench (VS Code 1.141, `chatService.sendRequest`) holds the first Agent request until an auto-started server's
 * first `tools/list` answers, with no timeout of its own; after 2.5 s it shows the starting server with a Skip link.
 * So every millisecond waited here delays that first prompt when the sidecar is down. `replyWaitMs` covers a sidecar
 * that is still starting; past it the reply lists the URL tool only, the status keeps being asked in the background
 * for `backgroundMs` (more slowly), and `notifications/tools/list_changed` follows once the Playwright tools, or the
 * session tools of an older sidecar, turn out on. A call that needs to know which catalog this is waits as long.
 */
export type StatusTiming = { replyWaitMs: number; retryMs: number; backgroundMs: number };
export const statusTiming: StatusTiming = { replyWaitMs: 8000, retryMs: 500, backgroundMs: 300_000 };

type CallId = string | number;

export function serveBrowserMcp(
    stdin: Readable, stdout: Writable, token: string, request: BrowserRequest = fetch, timing: StatusTiming = statusTiming,
    relay: RelayTiming = relayTiming,
): void {
    const pending = new Map<CallId, AbortController>();
    // In-flight closes by session, and the callers waiting on them. A cancelled caller stops waiting; the close goes on.
    const closing = new Map<string, Promise<Record<string, unknown>>>();
    const closeCallers = new Map<CallId, AbortController>();
    // Which catalog this is, fixed for the connection once the sidecar answers definitely: the Playwright lane's
    // opt-in capabilities, or null for an older sidecar's `ezil-browser-tools/1` tools; undefined until then.
    let playwright: string[] | null | undefined;
    let laneKnown!: () => void;
    const lane = new Promise<void>(resolve => { laneKnown = resolve; });
    // Under the v1 tools, whether the session tools are on: asked only for a tools/list, since a call needs only the lane.
    let sessions: boolean | undefined;
    let wantSessions = false;
    // The one status loop every tools/list and call shares, and whether a reply went out before the status was known.
    let asking: Promise<void> | undefined;
    let owesListChanged = false;
    // The Playwright lane: this connection's id, its calls one at a time in arrival order, and its one shared close.
    const connectionId = randomBytes(16).toString('base64url');
    type Queued = { id: CallId; controller: AbortController; name: string; args: Record<string, unknown> };
    const queue: Queued[] = [];
    let running = false;
    let closingBrowser: Promise<PlaywrightToolResult> | undefined;
    // Each call's place in this connection's sending order, sent where the sidecar is `ordered`: a call sent before a
    // close and delivered after it (separate loopback requests can overtake) is refused there instead of reopening.
    let ordered = false;
    let sequence = 0;
    const closed = new AbortController();
    const lines = createInterface({ input: stdin, crlfDelay: Infinity });
    let initialized = false;
    // Nothing is written once the client has gone away: a reply that lands later has no reader.
    function result(id: CallId, value: unknown): void {
        if (!closed.signal.aborted) stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: value }) + '\n');
    }
    function error(id: CallId | null, code: number, message: string): void {
        if (!closed.signal.aborted) stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
    }
    const pause = (ms: number, signal: AbortSignal) => sleep(Math.max(0, ms), undefined, { signal }).catch(() => {});
    /**
     * Ask the sidecar until it answers definitely, the background window ends or the client goes away: the Playwright
     * lane first, then (only without it, and only for a tools/list) the older session tools.
     */
    function askStatus(): Promise<void> {
        return asking ??= (async () => {
            const start = Date.now();
            const giveUpAt = start + timing.backgroundMs;
            const bound = () => Math.max(0, Math.min(3000, giveUpAt - Date.now()));
            while (!closed.signal.aborted && Date.now() < giveUpAt) {
                if (playwright === undefined) {
                    const answer = await playwrightLane(token, request, bound(), closed.signal);
                    if (closed.signal.aborted) return;
                    if (answer !== undefined) {
                        playwright = answer && answer.capabilities;
                        ordered = answer?.ordered === true;
                        laneKnown();
                    }
                }
                if (playwright === null && sessions === undefined && wantSessions) {
                    sessions = await sessionsAvailable(token, request, bound(), closed.signal);
                    if (closed.signal.aborted) return;
                }
                if (playwright !== undefined && (playwright !== null || sessions !== undefined || !wantSessions)) {
                    // The list grows past the URL tool only with the Playwright tools or an older sidecar's session tools.
                    if ((playwright || sessions) && owesListChanged) stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
                    owesListChanged = false;
                    return;
                }
                const gap = Date.now() - start < timing.replyWaitMs ? timing.retryMs : timing.retryMs * 8;
                await pause(Math.min(gap, giveUpAt - Date.now()), closed.signal);
            }
        })().finally(() => { asking = undefined; });
    }
    /** The tools to list once the sidecar has answered definitely; undefined until then. */
    function listed(): readonly object[] | undefined {
        if (playwright) return [browserOpenTool, ...playwrightMcpTools(playwright)];
        if (playwright === null && sessions !== undefined) return sessions ? browserTools : [browserOpenTool];
    }
    /** A call under an older sidecar's `ezil-browser-tools/1` tools, and `browser_open_url` under either catalog. */
    function callV1(id: CallId, params: Record<string, unknown> | undefined): void {
        const toolCall = browserToolCall(params?.name, params?.arguments);
        if (!toolCall) return error(id, -32602, 'Invalid browser tool arguments');
        if (pending.has(id) || closeCallers.has(id)) return error(id, -32600, 'Request unavailable');
        const reply = (value: Record<string, unknown>) => result(id, {
            content: [{ type: 'text', text: JSON.stringify(value) }],
            structuredContent: value,
            isError: !value.ok,
        });
        if (toolCall.operation === 'close') {
            const sessionId = toolCall.sessionId!;
            let shared = closing.get(sessionId);
            if ((!shared && closing.size >= closeSessions) || closeCallers.size >= closeWaiters) return error(id, -32600, 'Request unavailable');
            if (!shared) {
                // Bounded by its own timeout; not tied to any one caller, so a cancelled caller can't strand the session.
                shared = callSidecar(toolCall, token, new AbortController().signal, request).finally(() => closing.delete(sessionId));
                closing.set(sessionId, shared);
            }
            const caller = new AbortController();
            closeCallers.set(id, caller);
            void shared.then(value => { if (!caller.signal.aborted) reply(value); }).finally(() => closeCallers.delete(id));
            return;
        }
        if (pending.size >= callLimit) return error(id, -32600, 'Request unavailable');
        const controller = new AbortController();
        pending.set(id, controller);
        void callSidecar(toolCall, token, controller.signal, request).then(value => {
            if (!controller.signal.aborted) reply(value);
        }).finally(() => pending.delete(id));
    }
    /** Relay one checked call; anything but a well-formed answer under its own request id reads "unavailable". */
    async function relayCall(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<PlaywrightToolResult> {
        const requestId = randomUUID();
        try {
            // The timeout starts here, when the call is sent.
            const order = ordered ? { seq: ++sequence } : {};
            const response = await post(request, playwrightBase + 'call', token, { requestId, connectionId, ...order, name, arguments: args },
                AbortSignal.any([signal, AbortSignal.timeout(relay.callTimeoutMs)]));
            if (!response.ok) return unavailable();
            return playwrightReceipt(await boundedJson(response, replyBytes), requestId) ?? unavailable();
        } catch { return unavailable(); }
    }
    /** Send the queued Playwright calls one at a time, in arrival order; none while a close is in flight. */
    function drain(): void {
        const next = running || closingBrowser ? undefined : queue.shift();
        if (!next) return;
        running = true;
        void relayCall(next.name, next.args, next.controller.signal).then(value => {
            if (!next.controller.signal.aborted) result(next.id, value);
        }).finally(() => {
            if (pending.get(next.id) === next.controller) pending.delete(next.id);
            running = false;
            drain();
        });
    }
    /** A call under the Playwright catalog. */
    function callPlaywright(id: CallId, params: Record<string, unknown> | undefined, capabilities: string[]): void {
        if (pending.has(id) || closeCallers.has(id)) return error(id, -32600, 'Request unavailable');
        const checked = playwrightMcpCall(params?.name, params?.arguments, capabilities);
        // An omitted tool or a stripped argument is refused here, before anything reaches the sidecar.
        if (checked.error !== undefined) return result(id, toolError(checked.error));
        if (checked.name === 'browser_close') {
            // Sent at once, past the queue: the sidecar closes the browser without waiting for a running call, so an
            // owner can end a stuck session. One close at a time, shared by its callers and tied to none of them.
            if (closeCallers.size >= closeWaiters) return error(id, -32600, 'Request unavailable');
            // A barrier: the calls still queued were made before this close, so none of them may run after it (a queued
            // navigate would open a new session). Each is answered now and never sent. Calls made after this close wait
            // in the queue until it settles.
            for (const dropped of queue.splice(0)) {
                pending.delete(dropped.id);
                result(dropped.id, closedFirst());
            }
            const shared = closingBrowser ??= relayCall(checked.name, checked.arguments, closed.signal)
                .finally(() => { closingBrowser = undefined; drain(); });
            const caller = new AbortController();
            closeCallers.set(id, caller);
            void shared.then(value => { if (!caller.signal.aborted) result(id, value); }).finally(() => closeCallers.delete(id));
            return;
        }
        if (pending.size >= callLimit) return error(id, -32600, 'Request unavailable');
        const controller = new AbortController();
        pending.set(id, controller);
        const queued: Queued = { id, controller, name: checked.name, args: checked.arguments };
        // A cancelled call that was not sent yet leaves the queue, and frees its place, at once.
        controller.signal.addEventListener('abort', () => {
            const at = queue.indexOf(queued);
            if (at < 0) return;
            queue.splice(at, 1);
            pending.delete(id);
        }, { once: true });
        queue.push(queued);
        drain();
    }
    lines.on('close', () => {
        closed.abort();
        for (const controller of pending.values()) controller.abort();
        // Once, best effort: the sidecar drops this connection's browser context, even with a call stuck in it.
        if (playwright) {
            void Promise.resolve().then(() => post(request, playwrightBase + 'release', token, { requestId: randomUUID(), connectionId },
                AbortSignal.timeout(relay.releaseTimeoutMs))).catch(() => {});
        }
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
            wantSessions = true;
            // The Playwright tools, or an older sidecar's session tools, only on a definite answer. Without one yet, the
            // client is owed a list_changed.
            const reply = () => {
                if (closed.signal.aborted) return;
                const tools = listed();
                if (!tools) owesListChanged = true;
                result(id, { tools: tools ?? [browserOpenTool] });
            };
            if (listed()) return reply();
            const waited = new AbortController();
            void Promise.race([askStatus(), pause(timing.replyWaitMs, AbortSignal.any([closed.signal, waited.signal]))])
                .then(() => { waited.abort(); reply(); });
            return;
        }
        if (method !== 'tools/call') return error(id, -32601, 'Method not found');
        // `browser_open_url` is the same relay under either catalog. Every other name means a different tool under
        // each, so a call made before the sidecar has said which waits for it, bounded as a tools/list is.
        if (params?.name === browserOpenTool.name || playwright === null) return callV1(id, params);
        if (playwright) return callPlaywright(id, params, playwright);
        if (pending.has(id) || closeCallers.has(id) || pending.size >= callLimit) return error(id, -32600, 'Request unavailable');
        const waiting = new AbortController();
        pending.set(id, waiting);
        const waited = new AbortController();
        void Promise.race([lane, pause(timing.replyWaitMs, AbortSignal.any([closed.signal, waiting.signal, waited.signal]))]).then(() => {
            waited.abort();
            if (pending.get(id) === waiting) pending.delete(id);
            if (waiting.signal.aborted) return;
            if (playwright === undefined) return result(id, unavailable());
            if (playwright === null) return callV1(id, params);
            callPlaywright(id, params, playwright);
        });
        void askStatus();
    });
}
