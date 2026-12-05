import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
// The six tool definitions, the tool → operation dispatch and the receipt checks are the shared
// `ezil-browser-tools/1` contract, also served to the EZiL Browser app by `POST /api/shell/browser-tools`.
import {
    browserOpenTool, browserSessionTools, browserToolCall, browserToolReceipt, browserTools, type BrowserToolCall,
} from '../../../app/src/server/browser-tools/contract.js';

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
                result(id, { tools: sessions ? browserTools : [browserOpenTool] });
            };
            if (sessions !== undefined) return reply();
            const waited = new AbortController();
            void Promise.race([askStatus(), pause(timing.replyWaitMs, AbortSignal.any([closed.signal, waited.signal]))])
                .then(() => { waited.abort(); reply(); });
            return;
        }
        if (method !== 'tools/call') return error(id, -32601, 'Method not found');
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
        if (pending.size >= 16) return error(id, -32600, 'Request unavailable');
        const controller = new AbortController();
        pending.set(id, controller);
        void callSidecar(toolCall, token, controller.signal, request).then(value => {
            if (!controller.signal.aborted) reply(value);
        }).finally(() => pending.delete(id));
    });
}
