import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { claimBrowserContext, releaseBrowserContext } from './desktop-pages.mjs';
import { createBrowserOpenProxy } from './mcp-browser-open-proxy.mjs';
import { browserOpenFailure, browserOpenOrigins, destination } from './mcp-browser-open.mjs';

/**
 * EZiL Browser's official Playwright MCP lane: the pinned `@playwright/mcp` implementation itself, hosted in this
 * sidecar on a guarded context of the desktop's own Chrome. Code's `ezil-browser` stdio built-in relays MCP
 * `tools/call` here; every tool runs upstream's own code (`createConnection` with a context getter), and its
 * CallToolResult is returned verbatim.
 *
 * What EZiL adds is containment, not behaviour:
 *   - Before upstream: only served tools (the class sets below, a copy of `app/src/server/browser-tools/playwright-mcp.js`),
 *     never a stripped property (`filename`, `isolatedContext`) or `_meta`, a `browser_wait_for` of at most
 *     `MAX_WAIT_SECONDS`, and a `browser_navigate` / `browser_tabs` `new` URL only on an approved test origin
 *     (`destination()` and `EZIL_BROWSER_TEST_ALLOWED_ORIGINS`), then only on the session's own origin. A refusal is an
 *     upstream-style error result with fixed text.
 *   - The first approved navigate launches the session: a fresh context on this desktop's Chrome (the same CDP endpoint as
 *     `BrowserSurface`, through playwright-core's own `connectOverCDP`, never a Playwright-managed browser) with the
 *     context-local proxy that serves only that origin, a context route that aborts every other request, no downloads,
 *     no service workers and at most `maxPages` pages. Pages upstream opens (tabs, popups) are in that context and
 *     inherit all of it.
 *   - Upstream writes its automatic output (post-action snapshots, console logs, screenshots) only into a per-session
 *     0700 directory, removed on release; WebMCP page tools are off; there is no workspace-roots request; upstream's
 *     process-wide `unhandledRejection` listener is removed as soon as it exists (see `attribute`), so the process
 *     behaves exactly as without the lane and no result carries another part's rejection.
 *   - Each context's CDP id is named for the legacy surfaces (desktop-pages.mjs), which then leave its pages alone; a
 *     context that can't be named is not used. The lane's connection to Chrome is dropped when its last session ends;
 *     the next launch connects again.
 *   - One call at a time per session, each inside one hard bound (`CALL_MS`, a launch included): a call that outlives it
 *     ends its session and is answered at once, inside Code's own request timeout. Close never waits behind a busy call.
 *     Sessions share the Code lane's two-session capacity with `mcp-browser-session.mjs`, and end on close, release,
 *     idle (5 min) or lifetime (15 min) expiry, a closed context and a Chrome disconnect.
 *
 * Sessions are keyed by (binding, lane `code`, connectionId). Anything presented under another key is indistinguishable
 * from a connection that holds no session: `browser_navigate` launches that connection's own session, `browser_close`
 * answers upstream's close text, `browser_tabs` `list` answers upstream's empty tab list, and every other tool answers
 * upstream's "No open tabs" error. A connection keeps its key after `browser_close`; its next navigate launches afresh.
 *
 * This module imports no Playwright code: `@playwright/mcp` and the playwright-core it pins are resolved on first use,
 * so the sidecar (and its tests) load where those dependencies are not installed.
 */

export const CODE_BROWSER_MCP_PATH = '/internal/code/browser/mcp';
export const PLAYWRIGHT_MCP_OPERATIONS = Object.freeze(['status', 'call', 'release']);
export const PLAYWRIGHT_MCP_CONTRACT_VERSION = 'playwright-mcp/0.0.86+ezil.1';
/** The pinned upstream, as `app/src/server/browser-tools/playwright-mcp.js` names it. */
export const PLAYWRIGHT_MCP_PIN = Object.freeze({
    package: '@playwright/mcp', version: '0.0.86', core: 'playwright-core', coreVersion: '1.66.0-alpha-2026-11-18',
});

// ── The served/scoped/opt-in/omitted classes: the sidecar's own copy, asserted equal by mcp-playwright.test.mjs ──────
export const PLAYWRIGHT_MCP_MATCHED = Object.freeze([
    'browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_hover', 'browser_type', 'browser_press_key',
    'browser_select_option', 'browser_fill_form', 'browser_drag', 'browser_handle_dialog', 'browser_resize',
    'browser_emulate_media', 'browser_wait_for', 'browser_close',
]);
export const PLAYWRIGHT_MCP_SCOPED = Object.freeze([
    'browser_snapshot', 'browser_take_screenshot', 'browser_find', 'browser_console_messages',
    'browser_network_requests', 'browser_network_request', 'browser_tabs',
]);
export const PLAYWRIGHT_MCP_STRIPPED = Object.freeze({
    browser_snapshot: ['filename'],
    browser_take_screenshot: ['filename'],
    browser_find: ['filename'],
    browser_console_messages: ['filename'],
    browser_network_requests: ['filename'],
    browser_network_request: ['filename'],
    browser_tabs: ['isolatedContext'],
});
export const PLAYWRIGHT_MCP_OPT_IN = Object.freeze({
    vision: Object.freeze([
        'browser_mouse_move_xy', 'browser_mouse_click_xy', 'browser_mouse_drag_xy',
        'browser_mouse_down', 'browser_mouse_up', 'browser_mouse_wheel',
    ]),
});
export const PLAYWRIGHT_MCP_OMITTED = Object.freeze({
    browser_run_code_unsafe: 'Runs arbitrary Playwright code in the host (sidecar) process.',
    browser_evaluate: 'Runs caller JavaScript in the page; EZiL Browser sessions carry no script evaluation.',
    browser_file_upload: 'Reads files from the host disk into the page.',
    browser_drop: 'Reads host files (paths) into the page.',
    browser_pdf_save: 'Writes files on the host disk (upstream opt-in pdf).',
    browser_start_recording: 'Upstream opt-in devtools: records code on the host.',
    browser_stop_recording: 'Upstream opt-in devtools: records code on the host.',
    browser_start_tracing: 'Upstream opt-in devtools: writes trace files on the host disk.',
    browser_stop_tracing: 'Upstream opt-in devtools: writes trace files on the host disk.',
    browser_start_video: 'Upstream opt-in devtools: writes video files on the host disk.',
    browser_stop_video: 'Upstream opt-in devtools: writes video files on the host disk.',
    browser_video_chapter: 'Upstream opt-in devtools: video only.',
    browser_video_show_actions: 'Upstream opt-in devtools: video only.',
    browser_video_hide_actions: 'Upstream opt-in devtools: video only.',
    browser_highlight: 'Upstream opt-in devtools: debugging overlay.',
    browser_hide_highlight: 'Upstream opt-in devtools: debugging overlay.',
    browser_annotate: 'Upstream opt-in devtools: interactive annotation.',
    browser_resume: 'Upstream opt-in devtools: resumes a paused debugger.',
});

const CAPABILITIES = Object.freeze(['vision']);

/** The opt-in capabilities a desktop turned on (`EZIL_CODE_BROWSER_MCP_CAPS`): a subset of `vision`; any other entry turns all off. */
export function playwrightMcpCapabilities (value) {
    const entries = (Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[\s,]+/u)).filter(Boolean);
    if (entries.some(entry => !CAPABILITIES.includes(entry))) return [];
    return CAPABILITIES.filter(capability => entries.includes(capability));
}

/** The tool names served for a set of enabled opt-in capabilities; an inherited name (`constructor`) is no capability. */
export function playwrightMcpServed (capabilities = []) {
    const served = new Set([...PLAYWRIGHT_MCP_MATCHED, ...PLAYWRIGHT_MCP_SCOPED]);
    for (const capability of capabilities) {
        if (Object.hasOwn(PLAYWRIGHT_MCP_OPT_IN, capability)) for (const name of PLAYWRIGHT_MCP_OPT_IN[capability]) served.add(name);
    }
    return served;
}

/** The refusal check the app's `playwrightMcpCall` makes, with the same fixed texts: `{ name, arguments }` or `{ error }`. */
export function playwrightMcpCall (name, value, capabilities = []) {
    // Never converted: an object without a callable `toString` would throw, and an array would stand in for its tool.
    if (typeof name !== 'string') return { error: 'Tool name must be a string.' };
    if (!playwrightMcpServed(capabilities).has(name)) {
        return { error: Object.hasOwn(PLAYWRIGHT_MCP_OMITTED, name) ? `Tool "${name}" is not available in EZiL Browser.` : `Tool "${name}" not found.` };
    }
    const args = value === undefined ? {} : value;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return { error: 'Tool arguments must be an object.' };
    // Upstream reads `arguments._meta` (cwd, raw and json output) before its schema drops unknown keys.
    const refused = ['_meta', ...(PLAYWRIGHT_MCP_STRIPPED[name] ?? [])].find(key => Object.hasOwn(args, key));
    if (refused) return { error: `"${refused}" is not available in EZiL Browser.` };
    return { name, arguments: args };
}

// ── Limits ───────────────────────────────────────────────────────────────────────────────────────────────────────
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BINDING = /^[0-9a-f]{64}$/;
const CONNECTION = /^[A-Za-z0-9_-]{22}$/;
const LANE = 'code';
// The Code lane's capacity, counted together with mcp-browser-session.mjs's Code sessions.
const MAX_SESSIONS = 2;
const MAX_PAGES = 4;
const IDLE_MS = 5 * 60_000;
const LIFETIME_MS = 15 * 60_000;
const SWEEP_MS = 15_000;
// Every call, a launch included, is answered within CALL_MS: under Code's 25 s request timeout. Upstream's own timeouts
// fit inside it: an action ends within 5 s, a navigation within 12 s (then upstream waits at most 5 s for `load`), a
// click's navigation within its 10 s `load` wait, and a browser_wait_for of at most MAX_WAIT_SECONDS (upstream allows
// 30; a longer one is refused before upstream). A call that outlives the bound ends its session.
export const PLAYWRIGHT_MCP_CALL_MS = 22_000;
const ACTION_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 12_000;
export const PLAYWRIGHT_MCP_MAX_WAIT_SECONDS = 15;
const ATTACH_MS = 10_000;
const CLOSE_MS = 5_000;
const RELEASE_MS = 2_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_RECORDS = 1024;
const MAX_CLOSED = 1024;
const RECORD_MS = 120_000;
const TIMED_OUT = Symbol('timed out');
const ENDED = Symbol('ended');
const CANCELLED = Symbol('cancelled');

// ── Fixed texts ──────────────────────────────────────────────────────────────────────────────────────────────────
const NO_TABS = 'No open tabs. Navigate to a URL to create one.';
/** Upstream's own `browser_close` result, byte for byte (its empty tab list and its code line). */
export const PLAYWRIGHT_MCP_CLOSE_TEXT = '### Result\n' + NO_TABS + '\n### Ran Playwright code\n```js\nawait browser.close();\n```';
/** Upstream's `browser_tabs` listing of no tabs. */
export const PLAYWRIGHT_MCP_NO_TABS_TEXT = '### Result\n' + NO_TABS;
export const PLAYWRIGHT_MCP_REFUSALS = Object.freeze({
    meta: '"_meta" is not available in EZiL Browser.',
    url: 'This URL is not available in EZiL Browser: open an approved http(s) test origin, without credentials.',
    origin: 'This EZiL Browser session stays on the origin it opened. Call browser_close, then navigate to open another approved origin.',
    wait: `In EZiL Browser, browser_wait_for waits at most ${PLAYWRIGHT_MCP_MAX_WAIT_SECONDS} seconds.`,
    noTabs: NO_TABS,
    closed: 'browser_close ended this EZiL Browser session before the call ran.',
});

// ── The lane's private scratch root ──────────────────────────────────────────────────────────────────────────────
// `<tmpdir>/ezil-sidecar-playwright-mcp-<uid>` (0700, owned by this user) holds one directory per sidecar process,
// named by that process's identity (`<pid>-<start time>`); the session output directories live inside it.
const SCRATCH_ENTRY = /^\d{1,10}-\d{1,20}$/;
const MAX_STALE = 64;

/**
 * A process's identity, `<pid>-<start time>` from /proc, which a reused PID does not share. Null once the process is
 * gone; undefined where that can't be told (no /proc, another user's process).
 */
export async function processIdentity (pid) {
    try {
        const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
        const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        return /^\d{1,20}$/.test(start ?? '') ? `${pid}-${start}` : undefined;
    } catch {
        try { process.kill(pid, 0); return undefined; } catch (error) { return error?.code === 'ESRCH' ? null : undefined; }
    }
}

/**
 * Prepares this sidecar's private scratch directory and removes, at most `maxStale` at a time, the directories that
 * crashed or restarted sidecars left behind. Only entries named like an identity are considered, only a directory (never
 * a link) is removed, and only when its process is gone or its PID now belongs to another process. A live process's
 * directory, and anything that can't be told apart, stays. A root that is not this user's own directory fails closed.
 */
export async function preparePlaywrightMcpScratch ({
    base = tmpdir(), uid = process.getuid?.(), identify = processIdentity, maxStale = MAX_STALE,
} = {}) {
    const root = join(base, `ezil-sidecar-playwright-mcp-${uid ?? 'user'}`);
    await mkdir(root, { mode: 0o700 }).catch(error => { if (error?.code !== 'EEXIST') throw error; });
    const info = await lstat(root);
    if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw new Error('scratch root is not this user\'s directory');
    if ((info.mode & 0o777) !== 0o700) await chmod(root, 0o700);
    const own = (await identify(process.pid)) ?? `${process.pid}-0`;
    const removed = [];
    const candidates = (await readdir(root)).filter(name => name !== own && SCRATCH_ENTRY.test(name)).sort().slice(0, maxStale);
    for (const name of candidates) {
        const live = await identify(Number(name.slice(0, name.indexOf('-'))));
        if (live === undefined || live === name) continue;
        const entry = join(root, name);
        const stat = await lstat(entry).catch(() => null);
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        await rm(entry, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
        removed.push(name);
    }
    const dir = join(root, own);
    await mkdir(dir, { mode: 0o700 }).catch(error => { if (error?.code !== 'EEXIST') throw error; });
    const mine = await lstat(dir);
    if (mine.isSymbolicLink() || !mine.isDirectory() || (uid !== undefined && mine.uid !== uid)) throw new Error('scratch directory is not this user\'s');
    if ((mine.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
    return { root, dir, removed };
}

function within (promise, ms) {
    let timeout;
    return Promise.race([
        promise,
        new Promise(resolve => { timeout = setTimeout(resolve, ms); }),
    ]).finally(() => clearTimeout(timeout));
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const reply = (runId, result) => ({ ok: true, runId, result });
const errorResult = text => ({ content: [{ type: 'text', text: '### Error\n' + text }], isError: true });
const textResult = text => ({ content: [{ type: 'text', text }] });

/**
 * Upstream's own normalisation of a navigation URL (`Tab.checkUrlAndNavigate`): a value without a scheme is
 * `http://` for loopback hosts and `https://` otherwise. EZiL checks, and forwards, exactly the URL upstream would open.
 */
export function playwrightMcpUrl (value) {
    if (typeof value !== 'string') return null;
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) || /^(about|data|blob|javascript):/i.test(value);
    if (hasScheme) return value;
    return (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/.test(value) ? 'http://' : 'https://') + value;
}

/**
 * The pinned upstream, resolved from this directory on first use: `@playwright/mcp` and the playwright-core copy it
 * pins exactly (npm nests it under the package; the legacy verbs keep the top-level 1.62.1). The context EZiL hands to
 * upstream comes from that same copy's `chromium`, so upstream sees one of its own objects. Any other version fails closed.
 */
let pinnedUpstream = null;
export function loadPlaywrightMcp () {
    if (pinnedUpstream) return pinnedUpstream;
    const require = createRequire(import.meta.url);
    const manifest = require.resolve('@playwright/mcp/package.json');
    const pinned = createRequire(manifest);
    if (require(manifest).version !== PLAYWRIGHT_MCP_PIN.version
        || pinned('playwright-core/package.json').version !== PLAYWRIGHT_MCP_PIN.coreVersion) {
        throw new Error('unpinned @playwright/mcp');
    }
    const { createConnection } = require('@playwright/mcp');
    const { chromium } = pinned('playwright-core');
    if (typeof createConnection !== 'function' || typeof chromium?.connectOverCDP !== 'function') throw new Error('unexpected @playwright/mcp');
    pinnedUpstream = { createConnection, chromium };
    return pinnedUpstream;
}

/**
 * An in-memory MCP transport for upstream's `Server`: EZiL is the only client. A response settles its request; a
 * server notification (`tools/list_changed`), a server request and a response after close are dropped.
 */
function memoryTransport () {
    const pending = new Map();
    let next = 0;
    let closed = false;
    const transport = {
        async start () {},
        async send (message) {
            if (!plain(message) || Object.hasOwn(message, 'method')) return;
            const settle = pending.get(message.id);
            if (!settle) return;
            pending.delete(message.id);
            settle(message);
        },
        async close () {
            if (closed) return;
            closed = true;
            for (const settle of pending.values()) settle(null);
            pending.clear();
            transport.onclose?.();
        },
        request (method, params) {
            if (closed) return Promise.resolve(null);
            const id = ++next;
            return new Promise(resolve => {
                pending.set(id, resolve);
                transport.onmessage?.({ jsonrpc: '2.0', id, method, params });
            });
        },
    };
    return transport;
}

/**
 * Upstream's backend adds a process-wide `unhandledRejection` listener when it is created: every unhandled rejection
 * anywhere in this process (the verbs, the app lane, another session) would be appended, with its stack, to that
 * session's next result, marking it an error, and while any session lived the sidecar would no longer exit on one.
 * Upstream reads what it collects only there and in `browser_run_code_unsafe` (omitted). So the listener goes as soon
 * as the backend exists, and the process behaves exactly as without the lane. Backends are created one at a time
 * under this lock, so what each adds is known by identity and exactly that is removed: never by count.
 */
let creating = Promise.resolve();
function attribute (task, ms) {
    const run = creating.then(async () => {
        const before = process.listeners('unhandledRejection');
        let timer;
        try {
            await Promise.race([task(), new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]);
        } finally {
            clearTimeout(timer);
        }
        return process.listeners('unhandledRejection').filter(listener => !before.includes(listener));
    });
    creating = run.then(() => undefined, () => undefined);
    return run;
}

/** A browser context's CDP id, read through one of its pages on the lane's own connection. */
async function contextIdOf (context, page) {
    let session;
    try {
        session = await context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        return typeof targetInfo?.browserContextId === 'string' ? targetInfo.browserContextId : null;
    } catch {
        return null;
    } finally {
        void session?.detach().catch(() => undefined);
    }
}

function removeDirectory (directory) {
    const remove = () => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    // A response upstream was still serialising when the session ended can recreate the directory; take it again.
    setTimeout(remove, 1000).unref?.();
    return remove();
}

const NAVIGATING = new Set(['browser_navigate', 'browser_navigate_back']);
const navigates = (name, args) => NAVIGATING.has(name) || (name === 'browser_tabs' && args.url !== undefined);

export function createMcpPlaywright (surface, {
    allowedOrigins = '', capabilities = '', now = Date.now, idleMs = IDLE_MS, lifetimeMs = LIFETIME_MS,
    callMs = PLAYWRIGHT_MCP_CALL_MS, attachMs = ATTACH_MS, closeMs = CLOSE_MS, maxSessions = MAX_SESSIONS, maxPages = MAX_PAGES,
    maxResultBytes = MAX_RESULT_BYTES, shared = () => 0, upstream = loadPlaywrightMcp, outputRoot = null, scratch = {},
} = {}) {
    const origins = browserOpenOrigins(allowedOrigins ?? '');
    const caps = playwrightMcpCapabilities(capabilities);
    const cdpUrl = typeof surface === 'string' ? surface : surface?.cdpUrl;
    const sessions = new Map();
    const launching = new Map();
    const records = new Map();
    // Per connection key, the sequence number of its latest browser_close: a call the connection sent before that close
    // (a lower `seq`) that only arrives now is refused, so it can't reopen what the close ended.
    const closedAt = new Map();
    // Where session output goes: a given directory (tests), or this process's own private scratch directory, prepared
    // once (a failure is retried at the next launch).
    let scratching = null;
    const root = () => {
        if (typeof outputRoot === 'string' && outputRoot) return Promise.resolve(outputRoot);
        scratching ??= preparePlaywrightMcpScratch(scratch).catch(error => { scratching = null; throw error; });
        return scratching.then(prepared => prepared.dir);
    };
    let browser = null;
    let connecting = null;
    let sweeper = null;
    const tabsRefused = `EZiL Browser sessions hold at most ${maxPages} tabs. Close a tab first.`;
    const tooLarge = `The result is larger than EZiL Browser's ${Math.round(maxResultBytes / 1048576 * 10) / 10} MiB limit. Take a smaller screenshot (no fullPage, or jpeg).`;

    const approved = value => {
        const url = destination(value);
        return url && origins.has(url.origin) ? url : null;
    };
    const held = () => sessions.size + launching.size;
    const elsewhere = () => {
        try { return Number(shared()) || 0; } catch { return 0; }
    };
    const keyOf = input => input.binding + '\0' + LANE + '\0' + input.connectionId;

    /**
     * The lane's own connection to this desktop's Chrome over the pinned playwright-core, made when a session launches.
     * Like any connectOverCDP it attaches to every page of the desktop, so it is dropped when the last session ends.
     */
    async function connect (chromium) {
        if (browser?.isConnected()) return browser;
        if (typeof cdpUrl !== 'string' || !cdpUrl) throw new Error('no CDP endpoint');
        if (!connecting) {
            connecting = chromium.connectOverCDP(cdpUrl, { timeout: attachMs }).then(connection => {
                browser = connection;
                connection.on('disconnected', () => { if (browser === connection) browser = null; });
                return connection;
            }).finally(() => { connecting = null; });
        }
        return connecting;
    }

    /**
     * Drops the connection once nothing uses it (no session, no launch). Over CDP, `close()` only disconnects: Chrome,
     * its pages and every other client stay as they were. A launch that starts meanwhile makes a connection of its own.
     */
    async function letGo () {
        const connection = browser;
        if (!connection || sessions.size || launching.size || connecting) return;
        browser = null;
        await within(connection.close().catch(() => undefined), RELEASE_MS);
    }

    function forget () {
        const time = now();
        for (const [id, record] of records) if (record.expires <= time) records.delete(id);
    }

    /** Ends a session at once (it is gone from the registry and its calls answer); the cleanup it returns may take a moment. */
    function release (session, reason = 'target_closed') {
        if (session.released) return session.released;
        sessions.delete(session.key);
        session.reason = reason;
        session.end();
        if (sessions.size === 0 && sweeper) { clearInterval(sweeper); sweeper = null; }
        session.released = (async () => {
            try {
                session.browser.off('disconnected', session.onDisconnect);
                session.context.off('close', session.onClose);
                session.context.off('page', session.onPage);
            } catch { /* a listener that was never added */ }
            // The context first (upstream's backend sees it close and disposes), then upstream's server (aborting
            // any handler still running), the proxy, and last the output directory upstream may still be writing.
            await within(Promise.resolve().then(() => session.context.close()).catch(() => undefined), RELEASE_MS);
            releaseBrowserContext(session.contextId);
            await within(Promise.resolve().then(() => session.server.close()).catch(() => undefined), RELEASE_MS);
            try { session.proxy.close(); } catch { /* already closed */ }
            await removeDirectory(session.outputDir);
            await letGo();
            return true;
        })();
        return session.released;
    }

    function sweep () {
        const time = now();
        for (const session of [...sessions.values()]) {
            // Lifetime ends a session even mid-call; idle time counts only between calls.
            if (session.created + lifetimeMs <= time || (!session.busy && session.touched + idleMs <= time)) void release(session);
        }
    }

    /** The launch itself. Once `state.cancelled`, whatever it created is removed instead of kept. */
    async function start (input, target, state, limit) {
        const runId = input.requestId;
        const live = () => { if (state.cancelled) throw CANCELLED; };
        let connection;
        let proxy;
        let context;
        let contextId = null;
        let outputDir;
        let server;
        try {
            let modules;
            try { modules = upstream(); } catch { return { failure: browserOpenFailure(runId, 'browser_unavailable', 'attach') }; }
            connection = await connect(modules.chromium).catch(() => null);
            if (!connection) return { failure: browserOpenFailure(runId, 'browser_unavailable', 'attach', true) };
            live();
            proxy = await createBrowserOpenProxy(target);
            live();
            context = await connection.newContext({
                acceptDownloads: false,
                serviceWorkers: 'block',
                proxy: { server: proxy.url, bypass: '<-loopback>' },
            });
            live();
            // Every page of the context, including ones upstream or a page opens later, requests only the session's
            // origin. A redirect hop is not routed (Playwright continues it); the proxy refuses it instead.
            await context.route('**', async route => {
                try {
                    if (destination(route.request().url())?.origin === target.origin) await route.continue();
                    else await route.abort('blockedbyclient');
                } catch { /* the page or context is gone */ }
            });
            live();
            // The context's first tab, opened here (upstream takes an open page as its first tab): through it the
            // context's CDP id is read and named, so the legacy surfaces leave this context's pages alone (desktop-pages.mjs).
            // A context that can't be named is not used: the launch fails, and nothing of it stays.
            contextId = await contextIdOf(context, await context.newPage());
            if (!contextId) throw new Error('unnamed browser context');
            claimBrowserContext(contextId);
            live();
            outputDir = await mkdtemp(join(await root(), 'ezil-playwright-mcp-'));
            live();
            const pinnedContext = context;
            server = await modules.createConnection({
                browser: { isolated: false },
                capabilities: [...caps],
                webmcp: false,
                ignoreRoots: true,
                outputDir,
                timeouts: { action: ACTION_TIMEOUT_MS, navigation: NAVIGATION_TIMEOUT_MS },
            }, async () => pinnedContext);
            const transport = memoryTransport();
            await server.connect(transport);
            live();
            // Creates upstream's backend now (a call it refuses for its missing URL, before touching the browser), so
            // the process listener the backend adds is known by identity, and removes it at once (see `attribute`).
            const listeners = await attribute(() => transport.request('tools/call', { name: 'browser_navigate', arguments: {} }), limit);
            for (const listener of listeners) process.off('unhandledRejection', listener);
            live();
            const time = now();
            const session = {
                key: keyOf(input), origin: target.origin, browser: connection, proxy, context, contextId, server, transport, outputDir,
                created: time, touched: time, busy: true, released: null, reason: null,
            };
            session.ended = new Promise(resolve => { session.end = () => resolve(ENDED); });
            session.onPage = page => { if (context.pages().length > maxPages) void page.close().catch(() => undefined); };
            session.onClose = () => { void release(session); };
            session.onDisconnect = () => { void release(session, 'connection_lost'); };
            context.on('page', session.onPage);
            context.on('close', session.onClose);
            connection.on('disconnected', session.onDisconnect);
            sessions.set(session.key, session);
            if (!sweeper) { sweeper = setInterval(sweep, SWEEP_MS); sweeper.unref?.(); }
            return { session };
        } catch (error) {
            if (context) await within(context.close().catch(() => undefined), RELEASE_MS);
            releaseBrowserContext(contextId);
            if (server) await within(Promise.resolve().then(() => server.close()).catch(() => undefined), RELEASE_MS);
            proxy?.close();
            if (outputDir) await removeDirectory(outputDir);
            if (error === CANCELLED) return { failure: browserOpenFailure(runId, 'cancelled', 'attach') };
            return { failure: browserOpenFailure(runId, 'cdp_attach_failed', 'attach', true) };
        }
    }

    async function launch (input, target, deadline) {
        // Reserved before the first await and released on every path, so concurrent launches can't exceed capacity.
        if (held() + elsewhere() >= maxSessions) return { failure: browserOpenFailure(input.requestId, 'browser_busy', 'runtime', true) };
        const key = keyOf(input);
        const state = { cancelled: false };
        launching.set(key, state);
        const limit = Math.max(0, Math.min(attachMs, deadline - performance.now()));
        let timer;
        try {
            return await Promise.race([
                start(input, target, state, limit),
                new Promise(resolve => {
                    timer = setTimeout(() => {
                        state.cancelled = true;
                        resolve({ failure: browserOpenFailure(input.requestId, 'cdp_attach_failed', 'attach', true) });
                    }, limit);
                }),
            ]);
        } finally {
            clearTimeout(timer);
            launching.delete(key);
            void letGo();
        }
    }

    /** One upstream call on a session already marked busy, answered by the call's deadline. */
    async function invoke (session, runId, name, args, deadline) {
        let timer;
        try {
            const limit = deadline - performance.now();
            const outcome = limit <= 0 ? TIMED_OUT : await Promise.race([
                session.transport.request('tools/call', { name, arguments: args }),
                session.ended,
                new Promise(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), limit); }),
            ]);
            if (outcome === TIMED_OUT) {
                // A page that stops answering ends its session; the answer does not wait for its context to go.
                void release(session);
                return browserOpenFailure(runId, navigates(name, args) ? 'navigation_timeout' : 'connection_lost', 'runtime');
            }
            if (outcome === ENDED || outcome === null) return browserOpenFailure(runId, session.reason ?? 'target_closed', 'runtime');
            if (Object.hasOwn(outcome, 'error') || !plain(outcome.result) || !Array.isArray(outcome.result.content)) {
                return browserOpenFailure(runId, 'invalid_request', 'request');
            }
            let size;
            try { size = Buffer.byteLength(JSON.stringify(outcome.result)); } catch { size = Infinity; }
            if (size > maxResultBytes) return reply(runId, errorResult(tooLarge));
            return reply(runId, outcome.result);
        } finally {
            clearTimeout(timer);
            session.busy = false;
            session.touched = now();
        }
    }

    /** Upstream's close, then the session's release. A busy session is released at once: Close never waits. */
    async function close (session, runId) {
        let result = textResult(PLAYWRIGHT_MCP_CLOSE_TEXT);
        if (!session.busy) {
            session.busy = true;
            let timer;
            try {
                const outcome = await Promise.race([
                    session.transport.request('tools/call', { name: 'browser_close', arguments: {} }),
                    session.ended,
                    new Promise(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), closeMs); }),
                ]);
                if (plain(outcome) && plain(outcome.result) && Array.isArray(outcome.result.content)) result = outcome.result;
            } finally {
                clearTimeout(timer);
            }
        }
        await release(session);
        return reply(runId, result);
    }

    async function call (input) {
        const deadline = performance.now() + callMs;
        const runId = input.requestId;
        const checked = playwrightMcpCall(input.name, input.arguments, caps);
        if (checked.error) return reply(runId, errorResult(checked.error));
        const { name } = input;
        const args = checked.arguments;
        const key = keyOf(input);
        if (input.seq !== undefined) {
            const closed = closedAt.get(key);
            if (closed !== undefined && input.seq < closed) {
                // Sent before a close that has already arrived: it never runs. An earlier close has nothing left to do.
                return reply(runId, name === 'browser_close' ? textResult(PLAYWRIGHT_MCP_CLOSE_TEXT) : errorResult(PLAYWRIGHT_MCP_REFUSALS.closed));
            }
            if (name === 'browser_close') {
                closedAt.delete(key);
                closedAt.set(key, input.seq);
                if (closedAt.size > MAX_CLOSED) closedAt.delete(closedAt.keys().next().value);
            }
        }
        if (name === 'browser_wait_for' && Number(args.time) > PLAYWRIGHT_MCP_MAX_WAIT_SECONDS) {
            return reply(runId, errorResult(PLAYWRIGHT_MCP_REFUSALS.wait));
        }
        let forwarded = args;
        let target = null;
        if (name === 'browser_navigate' || (name === 'browser_tabs' && args.action === 'new' && args.url !== undefined)) {
            const url = playwrightMcpUrl(args.url);
            target = url && approved(url);
            if (!target) return reply(runId, errorResult(PLAYWRIGHT_MCP_REFUSALS.url));
            forwarded = { ...args, url };
        }
        sweep();
        const starting = launching.get(key);
        if (starting) {
            if (name !== 'browser_close') return browserOpenFailure(runId, 'browser_busy', 'runtime', true);
            starting.cancelled = true;
            return reply(runId, textResult(PLAYWRIGHT_MCP_CLOSE_TEXT));
        }
        const session = sessions.get(key);
        if (!session) {
            if (name === 'browser_close') return reply(runId, textResult(PLAYWRIGHT_MCP_CLOSE_TEXT));
            if (name === 'browser_tabs' && args.action === 'list') return reply(runId, textResult(PLAYWRIGHT_MCP_NO_TABS_TEXT));
            if (!target) return reply(runId, errorResult(NO_TABS));
            const launched = await launch(input, target, deadline);
            if (!launched.session) return launched.failure;
            return invoke(launched.session, runId, name, forwarded, deadline);
        }
        if (target && target.origin !== session.origin) return reply(runId, errorResult(PLAYWRIGHT_MCP_REFUSALS.origin));
        if (name === 'browser_close') return close(session, runId);
        if (session.busy) return browserOpenFailure(runId, 'browser_busy', 'runtime', true);
        if (name === 'browser_tabs' && args.action === 'new' && session.context.pages().length >= maxPages) {
            return reply(runId, errorResult(tabsRefused));
        }
        session.busy = true;
        return invoke(session, runId, name, forwarded, deadline);
    }

    function input (operation, value) {
        if (!plain(value)) return null;
        const names = operation === 'call' ? ['requestId', 'connectionId', 'seq', 'name', 'arguments'] : ['requestId', 'connectionId'];
        const keys = Object.keys(value);
        if (!keys.every(key => key === 'binding' || names.includes(key))
            || typeof value.binding !== 'string' || !BINDING.test(value.binding)
            || typeof value.requestId !== 'string' || !UUID.test(value.requestId)
            || typeof value.connectionId !== 'string' || !CONNECTION.test(value.connectionId)) return null;
        if (operation === 'call' && (typeof value.name !== 'string' || value.name.length > 128)) return null;
        // `seq`: the connection's own order of sending, from an adapter that read `ordered` in the status.
        if (operation === 'call' && value.seq !== undefined && !(Number.isSafeInteger(value.seq) && value.seq >= 0)) return null;
        return value;
    }

    async function playwrightMcp (operation, value) {
        if (operation === 'status') {
            try { upstream(); } catch { return browserOpenFailure(null, 'browser_unavailable', 'runtime', true); }
            return { ok: true, enabled: true, contract: PLAYWRIGHT_MCP_CONTRACT_VERSION, capabilities: [...caps], ordered: true };
        }
        const runId = typeof value?.requestId === 'string' && UUID.test(value.requestId) ? value.requestId : null;
        const checked = PLAYWRIGHT_MCP_OPERATIONS.includes(operation) ? input(operation, value) : null;
        if (!checked) return browserOpenFailure(runId, 'invalid_request', 'request');
        if (operation === 'release') {
            // Code's stdio connection ended: whatever that connection holds or is launching ends. Idempotent.
            const starting = launching.get(keyOf(checked));
            if (starting) starting.cancelled = true;
            closedAt.delete(keyOf(checked));
            const session = sessions.get(keyOf(checked));
            if (session) await release(session);
            return { ok: true, runId, released: true };
        }
        // A request ID is used once: never re-executed, and no result is kept to replay (a screenshot can be 4 MiB).
        forget();
        const fingerprint = createHash('sha256')
            .update(JSON.stringify([checked.binding, checked.connectionId, checked.name, checked.arguments ?? null])).digest('hex');
        const previous = records.get(runId);
        if (previous) {
            const pending = previous.fingerprint === fingerprint && !previous.done;
            return browserOpenFailure(runId, pending ? 'request_pending' : 'request_conflict', 'request', pending);
        }
        let record = null;
        if (records.size < MAX_RECORDS) {
            record = { fingerprint, done: false, expires: Infinity };
            records.set(runId, record);
        } else if (checked.name !== 'browser_close') {
            // Close is never refused for want of a request record: the owner can always end its session.
            return browserOpenFailure(runId, 'browser_unavailable', 'runtime', true);
        }
        try {
            return await call(checked);
        } catch {
            return browserOpenFailure(runId, 'connection_lost', 'runtime');
        } finally {
            if (record) { record.done = true; record.expires = now() + RECORD_MS; }
        }
    }

    playwrightMcp.held = held;
    playwrightMcp.active = () => sessions.size;
    playwrightMcp.launching = () => launching.size;
    playwrightMcp.capabilities = () => [...caps];
    playwrightMcp.connected = () => Boolean(browser?.isConnected());
    playwrightMcp.closeAll = async () => {
        for (const state of launching.values()) state.cancelled = true;
        await Promise.all([...sessions.values()].map(session => release(session)));
    };
    /** At startup: prepares the private scratch directory, removing what crashed or restarted sidecars left. */
    playwrightMcp.prepare = () => (typeof outputRoot === 'string' && outputRoot ? Promise.resolve({ dir: outputRoot, removed: [] }) : root().then(() => scratching));
    /** On shutdown: every session ends (its output goes), then this process's own scratch directory. */
    playwrightMcp.shutdown = async () => {
        await playwrightMcp.closeAll();
        const prepared = scratching && await scratching.catch(() => null);
        if (prepared) await rm(prepared.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    };
    return playwrightMcp;
}
