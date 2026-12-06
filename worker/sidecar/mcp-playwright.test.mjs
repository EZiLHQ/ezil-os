// CI runs this through the worker's `bun test`, whose node:test shim breaks a file loaded after another node:test file
// ("test() inside another test()"), and installs no sidecar dependencies; the sidecar itself ships on node. The unit and
// HTTP tests below load no Playwright code. The real-Chrome tests run on node only, when EZIL_TEST_CHROMIUM names a
// Chrome binary or when this file is run directly with one: `node worker/sidecar/mcp-playwright.test.mjs /usr/bin/google-chrome`.
const NODE = typeof Bun === 'undefined';
const { test } = NODE ? await import('node:test') : await import('bun:test');
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as app from '../../app/src/server/browser-tools/playwright-mcp.js';
import { UPSTREAM_TOOLS } from '../../app/src/server/browser-tools/playwright-mcp-catalog.js';
import { CODE_BROWSER_SESSION_PATH, createMcpBrowserSession } from './mcp-browser-session.mjs';
import { createMcpObservation, OBSERVE_PATH } from './mcp-observation.mjs';
import { desktopTabs } from './desktop-pages.mjs';
import {
    CODE_BROWSER_MCP_PATH, PLAYWRIGHT_MCP_CALL_MS, PLAYWRIGHT_MCP_CLOSE_TEXT, PLAYWRIGHT_MCP_CONTRACT_VERSION, PLAYWRIGHT_MCP_MATCHED,
    PLAYWRIGHT_MCP_MAX_WAIT_SECONDS, PLAYWRIGHT_MCP_NO_TABS_TEXT, PLAYWRIGHT_MCP_OMITTED, PLAYWRIGHT_MCP_OPT_IN, PLAYWRIGHT_MCP_PIN, PLAYWRIGHT_MCP_REFUSALS,
    PLAYWRIGHT_MCP_SCOPED, PLAYWRIGHT_MCP_STRIPPED, createMcpPlaywright, loadPlaywrightMcp, playwrightMcpCall,
    playwrightMcpCapabilities, playwrightMcpServed, playwrightMcpUrl, preparePlaywrightMcpScratch, processIdentity,
} from './mcp-playwright.mjs';
import { createSidecarServer, shutdownOnSignal } from './server.mjs';

const binding = 'a'.repeat(64);
const connectionId = 'C'.repeat(22);
const codeToken = 'b'.repeat(43);
const workerToken = 'w'.repeat(43);
const codeBinding = createHash('sha256').update('EZIL-CODE-BROWSER-OPEN/1\0').update(codeToken).digest('hex');
const errorResult = text => ({ content: [{ type: 'text', text: '### Error\n' + text }], isError: true });
const NO_TABS_ERROR = errorResult(PLAYWRIGHT_MCP_REFUSALS.noTabs);
const URL_REFUSED = errorResult(PLAYWRIGHT_MCP_REFUSALS.url);

/** A caller bound to one owner: every reply names its own request ID. */
const caller = (service, owner = { binding, connectionId }) => async (name, args) => {
    const requestId = randomUUID();
    const reply = await service('call', { binding: owner.binding, connectionId: owner.connectionId, requestId, name,
        ...(args === undefined ? {} : { arguments: args }) });
    assert.equal(reply.runId, requestId, JSON.stringify(reply));
    return reply;
};
const textOf = reply => {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
};

test('the sidecar\'s Playwright MCP classes, pin and refusal check are the app\'s', () => {
    assert.equal(PLAYWRIGHT_MCP_CONTRACT_VERSION, app.PLAYWRIGHT_MCP_CONTRACT_VERSION);
    for (const key of ['package', 'version', 'core', 'coreVersion']) assert.equal(PLAYWRIGHT_MCP_PIN[key], app.PLAYWRIGHT_MCP_PIN[key], key);
    assert.deepEqual([...PLAYWRIGHT_MCP_MATCHED], [...app.PLAYWRIGHT_MCP_MATCHED]);
    assert.deepEqual([...PLAYWRIGHT_MCP_SCOPED], [...app.PLAYWRIGHT_MCP_SCOPED]);
    assert.deepEqual(JSON.parse(JSON.stringify(PLAYWRIGHT_MCP_STRIPPED)), JSON.parse(JSON.stringify(app.PLAYWRIGHT_MCP_STRIPPED)));
    assert.deepEqual(JSON.parse(JSON.stringify(PLAYWRIGHT_MCP_OPT_IN)), JSON.parse(JSON.stringify(app.PLAYWRIGHT_MCP_OPT_IN)));
    assert.deepEqual({ ...PLAYWRIGHT_MCP_OMITTED }, { ...app.PLAYWRIGHT_MCP_OMITTED });
    for (const capabilities of [[], ['vision']]) {
        assert.deepEqual([...playwrightMcpServed(capabilities)].sort(), app.playwrightMcpToolNames(capabilities).sort(), String(capabilities));
    }
    // Every upstream tool is in exactly one class.
    for (const { name } of UPSTREAM_TOOLS) {
        const classes = [PLAYWRIGHT_MCP_MATCHED.includes(name), PLAYWRIGHT_MCP_SCOPED.includes(name),
            PLAYWRIGHT_MCP_OPT_IN.vision.includes(name), Object.hasOwn(PLAYWRIGHT_MCP_OMITTED, name)];
        assert.equal(classes.filter(Boolean).length, 1, name);
    }
    const cases = [
        ['browser_click', { target: 'e1' }], ['browser_evaluate', { function: '() => 1' }], ['browser_get_config', {}], [42, {}],
        ['browser_snapshot', { filename: 'x.yml' }], ['browser_tabs', { action: 'new', isolatedContext: 'x' }],
        ['browser_take_screenshot', null], ['browser_take_screenshot', []], ['browser_take_screenshot', 'x'],
        ['browser_mouse_click_xy', { x: 1, y: 2 }], ['browser_snapshot', undefined], ['browser_network_request', { index: 1, filename: 'a' }],
        ['browser_run_code_unsafe', { code: 'x' }], ['webmcp_order', {}], ['__proto__', {}], ['browser_tabs', { action: 'list' }],
    ];
    for (const capabilities of [[], ['vision']]) {
        for (const [name, args] of cases) assert.deepEqual(playwrightMcpCall(name, args, capabilities), app.playwrightMcpCall(name, args, capabilities), JSON.stringify([name, args]));
    }
    // The shared codec refuses `_meta` (upstream reads it before its schema drops unknown keys) ahead of any stripped
    // property, in its own words (225ae83a8). The sidecar is held to that text; where the app copy has the refusal
    // too (it predates it on this branch's base, 49c40f856), the two are also compared.
    const META = { error: '"_meta" is not available in EZiL Browser.' };
    const sharedRefusesMeta = Boolean(app.playwrightMcpCall('browser_snapshot', { _meta: {} }).error);
    for (const [name, args] of [['browser_snapshot', { _meta: { json: true } }], ['browser_snapshot', { filename: 'x', _meta: {} }],
        ['browser_click', { target: 'e1', _meta: { cwd: '/' } }], ['browser_tabs', { action: 'list', _meta: { raw: true } }]]) {
        assert.deepEqual(playwrightMcpCall(name, args), META, JSON.stringify([name, args]));
        if (sharedRefusesMeta) assert.deepEqual(playwrightMcpCall(name, args), app.playwrightMcpCall(name, args), JSON.stringify([name, args]));
    }
    // An inherited property name is no capability (and no crash).
    const base = [...PLAYWRIGHT_MCP_MATCHED, ...PLAYWRIGHT_MCP_SCOPED].sort();
    assert.deepEqual([...playwrightMcpServed(['constructor', 'toString', '__proto__', 'hasOwnProperty'])].sort(), base);
    assert.equal(playwrightMcpCall('browser_mouse_click_xy', { x: 1, y: 1 }, ['constructor']).error, 'Tool "browser_mouse_click_xy" not found.');
    // A name that is not a string is refused with fixed text: never converted, so an object without a callable
    // `toString` can't throw and an array can't stand in for the tool it holds.
    for (const name of [{ toString: 1 }, { toString: 1, valueOf: 1 }, ['browser_evaluate'], ['browser_snapshot'], 1, null, undefined, true, {}]) {
        assert.deepEqual(playwrightMcpCall(name, {}), { error: 'Tool name must be a string.' }, JSON.stringify(name));
        assert.deepEqual(app.playwrightMcpCall(name, {}), { error: 'Tool name must be a string.' }, JSON.stringify(name));
    }
    for (const name of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
        assert.deepEqual(playwrightMcpCall(name, {}), { error: `Tool "${name}" not found.` }, name);
        assert.deepEqual(app.playwrightMcpCall(name, {}), { error: `Tool "${name}" not found.` }, name);
    }
});

test('every call is answered inside Code\'s 25 s request timeout, and the longest wait EZiL serves fits inside that bound', () => {
    assert.equal(PLAYWRIGHT_MCP_CALL_MS, 22_000);
    assert.ok(PLAYWRIGHT_MCP_CALL_MS < 25_000);
    assert.equal(PLAYWRIGHT_MCP_MAX_WAIT_SECONDS, 15);
    // The wait, then upstream's post-call snapshot, with seconds to spare.
    assert.ok(PLAYWRIGHT_MCP_MAX_WAIT_SECONDS * 1000 + 5_000 <= PLAYWRIGHT_MCP_CALL_MS);
});

test('only `vision` can be opted in, and a list naming anything else turns every opt-in off', () => {
    assert.deepEqual(playwrightMcpCapabilities(undefined), []);
    assert.deepEqual(playwrightMcpCapabilities(''), []);
    assert.deepEqual(playwrightMcpCapabilities('vision'), ['vision']);
    assert.deepEqual(playwrightMcpCapabilities(' vision, '), ['vision']);
    assert.deepEqual(playwrightMcpCapabilities(['vision']), ['vision']);
    for (const value of ['vision,pdf', 'devtools', 'core', 'vision testing', ['vision', 'pdf']]) assert.deepEqual(playwrightMcpCapabilities(value), [], String(value));
});

test('a navigation URL is normalised exactly as upstream\'s checkUrlAndNavigate does, before it is checked', () => {
    for (const [value, expected] of [
        ['example.com', 'https://example.com'], ['example.com/a?b=1', 'https://example.com/a?b=1'],
        ['127.0.0.1:47621/', 'http://127.0.0.1:47621/'], ['localhost:3000', 'http://localhost:3000'],
        ['0.0.0.0:8080/x', 'http://0.0.0.0:8080/x'], ['[::1]:9000/', 'http://[::1]:9000/'],
        ['http://127.0.0.1:47621/', 'http://127.0.0.1:47621/'], ['HTTPS://Example.com/', 'HTTPS://Example.com/'],
        ['about:blank', 'about:blank'], ['javascript:alert(1)', 'javascript:alert(1)'], ['data:text/html,x', 'data:text/html,x'],
        ['ftp://example.com/', 'ftp://example.com/'],
    ]) assert.equal(playwrightMcpUrl(value), expected, value);
    assert.equal(playwrightMcpUrl(7), null);
    assert.equal(playwrightMcpUrl(undefined), null);
});

/** A service whose upstream must never be reached: any load is counted and fails. */
function unreachable (options = {}) {
    const counts = { loads: 0 };
    const service = createMcpPlaywright('http://127.0.0.1:9', {
        allowedOrigins: 'http://127.0.0.1:47621', ...options, upstream: () => { counts.loads += 1; throw Error('unexpected upstream'); },
    });
    return { counts, service };
}

test('refuses before upstream: omitted, unknown and unopted tools, stripped properties, _meta, non-object arguments, unapproved URLs', async () => {
    const { counts, service } = unreachable();
    const call = caller(service);
    const refused = async (name, args, expected) => {
        const reply = await call(name, args);
        assert.deepEqual([reply.ok, reply.result], [true, expected], JSON.stringify([name, args, reply]));
    };
    for (const name of Object.keys(PLAYWRIGHT_MCP_OMITTED)) await refused(name, {}, errorResult(`Tool "${name}" is not available in EZiL Browser.`));
    await refused('browser_get_config', {}, errorResult('Tool "browser_get_config" not found.'));
    await refused('webmcp_order_pizza', {}, errorResult('Tool "webmcp_order_pizza" not found.'));
    await refused('browser_webmcp_call', { name: 'x' }, errorResult('Tool "browser_webmcp_call" not found.'));
    await refused('browser_mouse_click_xy', { x: 1, y: 1 }, errorResult('Tool "browser_mouse_click_xy" not found.'));
    for (const [name, key] of Object.entries(PLAYWRIGHT_MCP_STRIPPED).flatMap(([name, keys]) => keys.map(key => [name, key]))) {
        await refused(name, { [key]: 'x' }, errorResult(`"${key}" is not available in EZiL Browser.`));
    }
    await refused('browser_snapshot', { _meta: { json: true } }, errorResult(PLAYWRIGHT_MCP_REFUSALS.meta));
    await refused('browser_click', { target: 'e2', _meta: { cwd: '/' } }, errorResult(PLAYWRIGHT_MCP_REFUSALS.meta));
    await refused('browser_take_screenshot', { filename: 'x.png', _meta: {} }, errorResult(PLAYWRIGHT_MCP_REFUSALS.meta));
    for (const args of [null, [], 'x', 7]) await refused('browser_snapshot', args, errorResult('Tool arguments must be an object.'));
    // A wait longer than any call may take (upstream allows 30 s) is refused; one inside the bound is upstream's.
    for (const time of [15.001, 16, 30, 600, '20']) {
        await refused('browser_wait_for', { time }, errorResult(PLAYWRIGHT_MCP_REFUSALS.wait));
        await refused('browser_wait_for', { text: 'Ready', time }, errorResult(PLAYWRIGHT_MCP_REFUSALS.wait));
    }
    assert.equal(PLAYWRIGHT_MCP_REFUSALS.wait, 'In EZiL Browser, browser_wait_for waits at most 15 seconds.');
    for (const args of [{ time: 15 }, { time: 0.5 }, { text: 'Ready' }, { textGone: 'Busy', time: 15 }]) {
        assert.deepEqual((await call('browser_wait_for', args)).result, NO_TABS_ERROR, JSON.stringify(args));
    }
    for (const url of ['http://127.0.0.1:47622/', 'ftp://127.0.0.1:47621/', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd',
        'about:blank', 'chrome://settings', 'http://user:pw@127.0.0.1:47621/', 'http://localhost:47621/', 'localhost:47621/',
        'http://127.0.0.1:47621/a b', 'example.com', 'http://127.0.0.1:47631/', '127.0.0.1:9222/', 'https://127.0.0.1:47621/', 7, null]) {
        await refused('browser_navigate', { url }, URL_REFUSED);
        await refused('browser_tabs', { action: 'new', url }, URL_REFUSED);
    }
    await refused('browser_navigate', {}, URL_REFUSED);
    // With vision on, its tools are served (and, without a session, answer upstream's no-tabs error).
    const vision = unreachable({ capabilities: 'vision' });
    assert.deepEqual((await caller(vision.service)('browser_mouse_click_xy', { x: 1, y: 1 })).result, NO_TABS_ERROR);
    assert.equal(counts.loads + vision.counts.loads, 0);
});

test('a connection without a session gets upstream\'s own answers, and only an approved navigate launches one', async () => {
    const { counts, service } = unreachable();
    const call = caller(service);
    assert.deepEqual((await call('browser_close')).result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_CLOSE_TEXT }] });
    assert.deepEqual((await call('browser_tabs', { action: 'list' })).result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_NO_TABS_TEXT }] });
    for (const [name, args] of [['browser_snapshot', {}], ['browser_click', { target: 'e2' }], ['browser_tabs', { action: 'new' }],
        ['browser_tabs', { action: 'select', index: 0 }], ['browser_tabs', { action: 'close' }], ['browser_wait_for', { time: 1 }],
        ['browser_take_screenshot', {}], ['browser_navigate_back', {}], ['browser_console_messages', {}], ['browser_resize', { width: 1, height: 1 }]]) {
        assert.deepEqual((await call(name, args)).result, NO_TABS_ERROR, name);
    }
    assert.equal(counts.loads, 0);
    const requestId = randomUUID();
    assert.deepEqual(await service('release', { binding, requestId, connectionId }), { ok: true, runId: requestId, released: true });
    // An approved navigate launches; here upstream can't be loaded, which fails closed.
    const launched = await call('browser_navigate', { url: 'http://127.0.0.1:47621/' });
    assert.deepEqual([launched.ok, launched.error, launched.stage, launched.retryable], [false, 'browser_unavailable', 'attach', false]);
    const scheme = await call('browser_navigate', { url: '127.0.0.1:47621/' });
    assert.equal(scheme.error, 'browser_unavailable');
    assert.equal(counts.loads, 2);
    assert.deepEqual(await service('status', {}), { ok: false, runId: null, error: 'browser_unavailable', stage: 'runtime', retryable: true });
    assert.equal(service.active(), 0);
});

test('status names the contract and the opted-in capabilities', async () => {
    const upstream = () => ({ createConnection () { throw Error('unexpected'); }, chromium: {} });
    assert.deepEqual(await createMcpPlaywright('http://127.0.0.1:9', { upstream })('status', {}),
        { ok: true, enabled: true, contract: 'playwright-mcp/0.0.86+ezil.1', capabilities: [], ordered: true });
    assert.deepEqual(await createMcpPlaywright('http://127.0.0.1:9', { upstream, capabilities: 'vision' })('status', {}),
        { ok: true, enabled: true, contract: 'playwright-mcp/0.0.86+ezil.1', capabilities: ['vision'], ordered: true });
    assert.deepEqual((await createMcpPlaywright('http://127.0.0.1:9', { upstream, capabilities: 'vision,pdf' })('status', {})).capabilities, []);
});

test('a launch whose browser context cannot be named fails closed: no session, nothing kept, Chrome let go', async () => {
    const calls = { contexts: 0, closedContexts: 0, servers: 0, disconnects: 0 };
    const context = {
        route: async () => {}, newPage: async () => ({}), newCDPSession: async () => { throw Error('no CDP session'); },
        close: async () => { calls.closedContexts += 1; }, on () {}, off () {}, pages: () => [],
    };
    const browser = {
        isConnected: () => calls.disconnects === 0, on () {}, off () {},
        newContext: async () => { calls.contexts += 1; return context; },
        close: async () => { calls.disconnects += 1; },
    };
    const outputRoot = await mkdtemp(join(tmpdir(), 'ezil-mcp-out-'));
    try {
        const service = createMcpPlaywright('http://127.0.0.1:9', {
            allowedOrigins: 'http://127.0.0.1:47621', outputRoot,
            upstream: () => ({ chromium: { connectOverCDP: async () => browser }, createConnection () { calls.servers += 1; throw Error('unexpected'); } }),
        });
        const requestId = randomUUID();
        const reply = await service('call', { binding, connectionId, requestId, name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:47621/' } });
        assert.deepEqual(reply, { ok: false, runId: requestId, error: 'cdp_attach_failed', stage: 'attach', retryable: true });
        assert.deepEqual([service.active(), service.held(), service.connected()], [0, 0, false]);
        assert.deepEqual(calls, { contexts: 1, closedContexts: 1, servers: 0, disconnects: 1 });
        assert.deepEqual(await readdir(outputRoot), []);
        assert.deepEqual((await caller(service)('browser_snapshot')).result, NO_TABS_ERROR);
    } finally {
        await rm(outputRoot, { recursive: true, force: true });
    }
});

test('takes exactly its fields, and a request ID is used once: pending while it runs, a conflict after', async () => {
    const { service } = unreachable();
    const requestId = randomUUID();
    const invalid = async (operation, value, runId = requestId) => {
        assert.deepEqual(await service(operation, value), { ok: false, runId, error: 'invalid_request', stage: 'request', retryable: false },
            JSON.stringify([operation, value]));
    };
    const body = { binding, requestId, connectionId, name: 'browser_snapshot', arguments: {} };
    await invalid('call', { ...body, binding: undefined });
    await invalid('call', { ...body, binding: 'B'.repeat(64) });
    await invalid('call', { ...body, requestId: 'not-a-uuid' }, null);
    await invalid('call', { ...body, connectionId: 'C'.repeat(21) });
    await invalid('call', { ...body, connectionId: 'C'.repeat(21) + '+' });
    await invalid('call', { ...body, sessionId: 'S'.repeat(22) });
    await invalid('call', { ...body, name: 7 });
    await invalid('call', { ...body, name: 'b'.repeat(129) });
    await invalid('release', { binding, requestId, connectionId, name: 'browser_close' });
    await invalid('release', { binding, requestId });
    await invalid('launch', { binding, requestId, connectionId });
    await invalid('call', [body], null);

    const first = await service('call', body);
    assert.deepEqual(first.result, NO_TABS_ERROR);
    assert.deepEqual(await service('call', body), { ok: false, runId: requestId, error: 'request_conflict', stage: 'request', retryable: false });
    assert.equal((await service('call', { ...body, name: 'browser_close' })).error, 'request_conflict');
    assert.equal((await service('call', { ...body, binding: 'c'.repeat(64) })).error, 'request_conflict');

    // A launch that never attaches: its request ID is pending until the attach bound ends it.
    const hung = createMcpPlaywright('http://127.0.0.1:9', {
        allowedOrigins: 'http://127.0.0.1:47621', attachMs: 300,
        upstream: () => ({ createConnection () { throw Error('unexpected'); }, chromium: { connectOverCDP: () => new Promise(() => {}) } }),
    });
    const launch = { binding, requestId: randomUUID(), connectionId, name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:47621/' } };
    const running = hung('call', launch);
    await delay(50);
    assert.deepEqual(await hung('call', launch), { ok: false, runId: launch.requestId, error: 'request_pending', stage: 'request', retryable: true });
    assert.equal((await hung('call', { ...launch, requestId: randomUUID(), name: 'browser_snapshot', arguments: {} })).error, 'browser_busy');
    assert.equal(hung.held(), 1);
    assert.deepEqual(await running, { ok: false, runId: launch.requestId, error: 'cdp_attach_failed', stage: 'attach', retryable: true });
    assert.equal(hung.held(), 0);
});

test('the Code lane\'s two sessions are counted across both services before either connects; the app lane is not', async () => {
    let connects = 0;
    const surface = { connect: () => { connects += 1; throw Error('no Chrome here'); } };
    const url = 'http://127.0.0.1:47621/';
    const v1 = createMcpBrowserSession(surface, { allowedOrigins: 'http://127.0.0.1:47621', shared: { code: () => 2 }, lanes: { app: { maxSessions: 1 } } });
    assert.equal((await v1('launch', { binding, requestId: randomUUID(), url, timeoutMs: 1000 })).error, 'browser_busy');
    assert.equal(connects, 0);
    assert.equal((await v1('launch', { binding, requestId: randomUUID(), url, timeoutMs: 1000 }, undefined, 'app')).error, 'browser_unavailable');
    assert.equal(connects, 1);
    const roomy = createMcpBrowserSession(surface, { allowedOrigins: 'http://127.0.0.1:47621', shared: { code: () => 1 } });
    assert.equal((await roomy('launch', { binding, requestId: randomUUID(), url, timeoutMs: 1000 })).error, 'browser_unavailable');
    assert.equal(connects, 2);
    assert.deepEqual([roomy.launching(), roomy.launching('code'), roomy.active(), roomy.active('code')], [0, 0, 0, 0]);

    let loads = 0;
    const upstream = () => { loads += 1; throw Error('unexpected upstream'); };
    const full = createMcpPlaywright('http://127.0.0.1:9', { allowedOrigins: 'http://127.0.0.1:47621', shared: () => 2, upstream });
    assert.equal((await caller(full)('browser_navigate', { url })).error, 'browser_busy');
    assert.equal(loads, 0);
    const room = createMcpPlaywright('http://127.0.0.1:9', { allowedOrigins: 'http://127.0.0.1:47621', shared: () => 1, upstream });
    assert.equal((await caller(room)('browser_navigate', { url })).error, 'browser_unavailable');
    assert.equal(loads, 1);
});

/** One sidecar for a test: listening on loopback, closed with its connections. */
async function sidecar (surface, options) {
    const server = createSidecarServer(surface, options);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        server,
        endpoint: 'http://127.0.0.1:' + server.address().port,
        close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
    };
}

/**
 * Drive the real request handler without a socket: from a peer address no socket here can have, or with a body over
 * the limit (the shared body reader destroys the request, which over a real socket resets it before any reply).
 */
function emit (server, { url, headers, remoteAddress, body = '{}' }) {
    const req = new Readable({ read () {} });
    Object.assign(req, { method: 'POST', url, headers, socket: { remoteAddress } });
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('response timed out')), 2000);
        let status;
        server.emit('request', req, {
            destroyed: false,
            writeHead (value) { status = value; },
            end (bytes) { clearTimeout(timer); resolve({ status, body: JSON.parse(bytes) }); },
        });
        req.push(body);
        req.push(null);
    });
}

test('the HTTP gate: served only with Code sessions on, loopback, no Origin and this boot\'s Code capability; the binding is derived here', async () => {
    const seen = [];
    const options = {
        codeBrowserOpenToken: codeToken, workerBrowserOpenToken: workerToken, codeBrowserSessions: true,
        browserSession: () => { throw Error('unexpected session call'); },
        playwrightMcp: async (operation, input) => { seen.push([operation, input]); return { ok: true, runId: input.requestId ?? null, operation }; },
    };
    const on = await sidecar({ allSecrets: () => { throw Error('unexpected page inspection'); } }, options);
    const off = await sidecar({}, { ...options, codeBrowserSessions: false });
    const noCapability = await sidecar({}, { ...options, codeBrowserOpenToken: undefined });
    // The lane can be turned off where Code sessions stay on: its routes answer 404, as on a sidecar without it.
    const laneOff = await sidecar({}, { ...options, codePlaywrightMcp: false });
    const noService = await sidecar({}, { ...options, playwrightMcp: null });
    const send = (server, operation, body, headers = {}, token = codeToken) => fetch(server.endpoint + CODE_BROWSER_MCP_PATH + '/' + operation, {
        method: 'POST', headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    const requestId = randomUUID();
    const body = { requestId, connectionId, name: 'browser_snapshot', arguments: {} };
    try {
        const statuses = [];
        for (const [server, operation, payload, headers, token] of [
            [on, 'call', body, {}, null],
            [on, 'call', body, {}, workerToken],
            [on, 'call', body, {}, codeToken.slice(1) + 'c'],
            [on, 'call', body, { origin: 'http://localhost' }, codeToken],
            [on, 'status', {}, { origin: 'null' }, codeToken],
            [noCapability, 'call', body, {}, codeToken],
        ]) {
            const response = await send(server, operation, payload, headers, token);
            statuses.push([response.status, (await response.json()).error]);
        }
        assert.deepEqual(statuses, Array(6).fill([401, 'browser_unavailable']));
        const peer = await emit(on.server, { url: CODE_BROWSER_MCP_PATH + '/call', remoteAddress: '10.1.2.3',
            headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' } });
        assert.deepEqual([peer.status, peer.body.error, peer.body.stage], [401, 'browser_unavailable', 'authorization']);
        for (const server of [off, laneOff, noService]) {
            for (const operation of ['status', 'call', 'release']) {
                const response = await send(server, operation, body);
                assert.deepEqual([response.status, (await response.json()).error], [404, 'browser_unavailable'], operation);
            }
        }
        // With only the lane off, Code's session tools still answer (Code falls back to them).
        const fallback = await fetch(laneOff.endpoint + CODE_BROWSER_SESSION_PATH + '/status', {
            method: 'POST', headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' }, body: '{}' });
        assert.deepEqual([fallback.status, await fallback.json()], [200, { ok: true, enabled: true }]);
        for (const [operation, method] of [['launch', 'POST'], ['call?x=1', 'POST'], ['call/', 'POST'], ['call', 'GET'], ['status', 'PUT']]) {
            const response = await fetch(on.endpoint + CODE_BROWSER_MCP_PATH + '/' + operation, {
                method, headers: { authorization: 'Bearer ' + codeToken }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
            assert.equal(response.status, 404, operation + ' ' + method);
        }
        for (const payload of [{ ...body, binding }, [body], 'null', '{"requestId":', new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])]) {
            const response = await send(on, 'call', payload);
            assert.deepEqual([response.status, (await response.json()).error], [400, 'invalid_request'], JSON.stringify(payload));
        }
        const oversized = await emit(on.server, { url: CODE_BROWSER_MCP_PATH + '/call', remoteAddress: '127.0.0.1',
            headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, arguments: { text: 'x'.repeat(16 * 1024) } }) });
        assert.deepEqual([oversized.status, oversized.body.error, oversized.body.stage], [413, 'invalid_request', 'request']);
        const largest = await emit(on.server, { url: CODE_BROWSER_MCP_PATH + '/call', remoteAddress: '127.0.0.1',
            headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, arguments: { text: 'x'.repeat(16 * 1024 - 200) } }) });
        assert.equal(largest.status, 200, 'a body inside the limit is served');
        assert.equal(seen.length, 1);
        seen.length = 0;

        for (const [operation, payload] of [['status', {}], ['call', body], ['release', { requestId, connectionId }]]) {
            const response = await send(on, operation, payload);
            assert.deepEqual([response.status, await response.json()], [200, { ok: true, runId: operation === 'status' ? null : requestId, operation }]);
        }
        assert.deepEqual(seen.map(([operation]) => operation), ['status', 'call', 'release']);
        for (const [, input] of seen) assert.equal(input.binding, codeBinding);
        assert.deepEqual(seen[1][1], { ...body, binding: codeBinding });
        assert.deepEqual(seen[2][1], { requestId, connectionId, binding: codeBinding });
    } finally {
        for (const server of [on, off, noCapability, laneOff, noService]) await server.close();
    }
});

test('a call sent before a close that has already arrived never runs; calls sent after it run; release forgets the close', async () => {
    const { counts, service } = unreachable();
    const url = 'http://127.0.0.1:47621/';
    const send = (name, args, seq, owner = connectionId) => service('call', {
        binding, connectionId: owner, requestId: randomUUID(), name, arguments: args, ...(seq === undefined ? {} : { seq }) });
    const CLOSED = errorResult(PLAYWRIGHT_MCP_REFUSALS.closed);
    const CLOSE = { content: [{ type: 'text', text: PLAYWRIGHT_MCP_CLOSE_TEXT }] };
    assert.deepEqual((await send('browser_close', {}, 5)).result, CLOSE);
    // The navigate and snapshot this connection sent before that close arrive late: refused, nothing launched.
    assert.deepEqual((await send('browser_navigate', { url }, 3)).result, CLOSED);
    assert.deepEqual((await send('browser_snapshot', {}, 4)).result, CLOSED);
    assert.equal(counts.loads, 0);
    // An earlier close that arrives late has nothing left to do.
    assert.deepEqual((await send('browser_close', {}, 2)).result, CLOSE);
    // Calls sent after the close run: the approved navigate attempts its launch (upstream can't load here).
    assert.equal((await send('browser_navigate', { url }, 6)).error, 'browser_unavailable');
    assert.equal(counts.loads, 1);
    // Another connection, and a caller that sends no seq, are not held to this connection's close.
    assert.equal((await send('browser_navigate', { url }, 1, 'D'.repeat(22))).error, 'browser_unavailable');
    assert.equal((await send('browser_navigate', { url })).error, 'browser_unavailable');
    assert.equal(counts.loads, 3);
    // The connection ending (release) forgets its close.
    const requestId = randomUUID();
    assert.deepEqual(await service('release', { binding, requestId, connectionId }), { ok: true, runId: requestId, released: true });
    assert.equal((await send('browser_navigate', { url }, 1)).error, 'browser_unavailable');
    for (const seq of [-1, 1.5, '3', null, 2 ** 53]) {
        assert.equal((await send('browser_snapshot', {}, seq)).error, 'invalid_request', JSON.stringify(seq));
    }
});

test('the scratch root is this user\'s 0700 directory; only gone or replaced sidecars\' directories are removed, at most a bounded number', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ezil-scratch-test-'));
    try {
        const uid = process.getuid();
        const root = join(base, `ezil-sidecar-playwright-mcp-${uid}`);
        await mkdir(root, { mode: 0o755 });
        const outside = join(base, 'outside');
        await mkdir(outside);
        await writeFile(join(outside, 'keep.txt'), 'x');
        const residue = async name => {
            await mkdir(join(root, name, 'ezil-playwright-mcp-x'), { recursive: true });
            await writeFile(join(root, name, 'ezil-playwright-mcp-x', 'page.yml'), 'snapshot');
        };
        // Synthetic PIDs above Linux's PID_MAX_LIMIT (2^22), so none can be this test's own PID (a fresh container
        // runs it as a low PID such as 12). Same digit count per round, so the sorted order matches small PIDs'.
        const [gone, reused, unknown, running, link] = [5000011, 5000012, 5000013, 5000014, 5000015];
        assert.ok(![gone, reused, unknown, running, link].includes(process.pid));
        // gone: no process. reused: its PID now runs another process. unknown: can't be told. running: alive. link: a link.
        for (const name of [`${gone}-5`, `${reused}-5`, `${unknown}-5`, `${running}-7`]) await residue(name);
        await symlink(outside, join(root, `${link}-1`));
        await mkdir(join(root, 'notes'));
        const known = new Map([[process.pid, `${process.pid}-100`], [gone, null], [reused, `${reused}-999`], [unknown, undefined], [running, `${running}-7`], [link, null]]);
        const identify = async pid => (known.has(pid) ? known.get(pid) : null);
        const prepared = await preparePlaywrightMcpScratch({ base, uid, identify });
        assert.deepEqual(prepared.removed, [`${gone}-5`, `${reused}-5`]);
        assert.equal(prepared.dir, join(root, `${process.pid}-100`));
        assert.deepEqual((await readdir(root)).sort(), [`${process.pid}-100`, `${unknown}-5`, `${running}-7`, `${link}-1`, 'notes'].sort());
        assert.equal((await stat(root)).mode & 0o777, 0o700);
        assert.equal((await stat(prepared.dir)).mode & 0o777, 0o700);
        assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'x', 'a link is never followed');
        // Bounded: one start removes at most `maxStale`. These gone PIDs (also above 2^22) sort before the kept ones.
        for (let i = 4300100; i < 4300110; i++) await residue(`${i}-1`);
        assert.equal((await preparePlaywrightMcpScratch({ base, uid, identify, maxStale: 4 })).removed.length, 4);
        // Fails closed on a root that is a link or another user's.
        const linked = await mkdtemp(join(tmpdir(), 'ezil-scratch-link-'));
        await symlink(outside, join(linked, `ezil-sidecar-playwright-mcp-${uid}`));
        await assert.rejects(preparePlaywrightMcpScratch({ base: linked, uid, identify }));
        await rm(linked, { recursive: true, force: true });
        await assert.rejects(preparePlaywrightMcpScratch({ base, uid: uid + 1, identify: async () => null }), /not this user/);
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('a process identity is its PID and start time; an exited process has none', async () => {
    assert.match(await processIdentity(process.pid), new RegExp(`^${process.pid}-\\d+$`));
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(child, 'exit');
    await delay(50);
    assert.equal(await processIdentity(child.pid), null);
});

test('the lane prepares its scratch directory once and removes it on shutdown; SIGTERM/SIGINT handling ends the lane, then exits', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ezil-scratch-lane-'));
    try {
        const service = createMcpPlaywright('http://127.0.0.1:9', { scratch: { base } });
        const prepared = await service.prepare();
        assert.ok(existsSync(prepared.dir));
        assert.equal((await service.prepare()).dir, prepared.dir);
        await service.shutdown();
        assert.equal(existsSync(prepared.dir), false);
        assert.ok(existsSync(join(base, `ezil-sidecar-playwright-mcp-${process.getuid()}`)));

        // The handler: stops listening, ends the lane, exits 0 once; a second signal waits for the first.
        const order = [];
        const server = { close: done => { order.push('close'); done(); }, shutdown: async () => { await delay(30); order.push('shutdown'); } };
        const exits = [];
        const onSignal = shutdownOnSignal(server, { exit: code => exits.push(code), log: () => undefined });
        const first = onSignal('SIGTERM');
        assert.equal(onSignal('SIGINT'), first);
        await first;
        assert.deepEqual(order, ['close', 'shutdown']);
        assert.deepEqual(exits, [0]);
        // A shutdown that never ends is cut off by the grace bound.
        const stuck = shutdownOnSignal({ close: done => done(), shutdown: () => new Promise(() => {}) }, { exit: code => exits.push(code), graceMs: 100, log: () => undefined });
        void stuck('SIGINT');
        await delay(200);
        assert.deepEqual(exits, [0, 0]);
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

// The real sidecar process (needs its installed dependencies, so node only): stale residue goes at startup, its own
// scratch directory on SIGTERM and SIGINT, and a live process's directory stays.
const SIDECAR_DEPS = NODE && existsSync(new URL('./node_modules/playwright-core/package.json', import.meta.url));
(SIDECAR_DEPS ? test : test.skip)('the sidecar process removes crash residue at startup and its scratch directory on SIGTERM and SIGINT', { timeout: 60_000 }, async () => {
    const base = await mkdtemp(join(tmpdir(), 'ezil-scratch-proc-'));
    try {
        const root = join(base, `ezil-sidecar-playwright-mcp-${process.getuid()}`);
        const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
        await once(gone, 'exit');
        const stale = join(root, `${gone.pid}-1`, 'ezil-playwright-mcp-crashed');
        await mkdir(stale, { recursive: true });
        await writeFile(join(stale, 'page.yml'), 'left by a crash');
        const live = join(root, await processIdentity(process.pid));
        await mkdir(live, { recursive: true });
        for (const signal of ['SIGTERM', 'SIGINT']) {
            const port = await new Promise(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port: p } = probe.address(); probe.close(() => resolve(p)); }); });
            const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
                stdio: 'ignore',
                env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: base, EZIL_SIDECAR_HOST: '127.0.0.1', EZIL_SIDECAR_PORT: String(port), EZIL_CDP_URL: 'http://127.0.0.1:1' },
            });
            const exited = once(child, 'exit');
            let own = null;
            for (let i = 0; i < 100 && !(own && existsSync(join(root, own))); i++) { own = await processIdentity(child.pid); await delay(50); }
            assert.ok(own && existsSync(join(root, own)), 'the sidecar prepared its scratch directory');
            for (let i = 0; i < 50; i++) {
                try { await fetch(`http://127.0.0.1:${port}/health`); break; } catch { await delay(50); }
            }
            assert.equal(existsSync(join(root, `${gone.pid}-1`)), false, 'crash residue removed at startup');
            // An active session's output in its directory.
            await mkdir(join(root, own, 'ezil-playwright-mcp-active'));
            await writeFile(join(root, own, 'ezil-playwright-mcp-active', 'page.yml'), 'snapshot');
            child.kill(signal);
            const [code] = await Promise.race([exited, delay(10_000).then(() => [null])]);
            assert.equal(code, 0, signal);
            assert.equal(existsSync(join(root, own)), false, `${signal} removes the scratch directory`);
            assert.ok(existsSync(live), 'a live process\'s directory stays');
        }
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

// ── Real Chrome ──────────────────────────────────────────────────────────────────────────────────────────────────
const DIRECT = NODE && !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const CHROME = NODE ? (process.env.EZIL_TEST_CHROMIUM || (DIRECT && /^\//.test(process.argv[2] ?? '') ? process.argv[2] : '')) : '';
const chromeTest = (name, options, fn) => CHROME ? test(name, options, fn) : test.skip(name, fn);

/** Test teardown: each step is registered as soon as its resource exists and runs, last first, even when another throws. */
function teardown () {
    const steps = [];
    return {
        add (step) { steps.push(step); },
        async run () { for (const step of steps.splice(0).reverse()) await Promise.resolve().then(step).catch(() => undefined); },
    };
}

/** The test's own Chrome, as the desktop runs it: CDP on loopback, joined by the legacy surface's playwright-core 1.62.1. */
async function openChrome (cleanup) {
    const { BrowserSurface } = await import('./browser.mjs');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-mcp-chrome-'));
    cleanup.add(() => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    cleanup.add(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        if (await Promise.race([exited.then(() => true), delay(5000).then(() => false)])) return;
        child.kill('SIGKILL');
        await exited;
    });
    let port;
    for (let i = 0; i < 80 && !port; i++) {
        try { port = Number.parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 10); }
        catch { await delay(100); }
    }
    assert.ok(port);
    const surface = new BrowserSurface('http://127.0.0.1:' + port);
    return { surface, browser: await surface.connect(), port, child, exited };
}

/** A fixture server closes with its open connections, so a kept-alive socket can't hold the test process open. */
async function listen (handler, cleanup) {
    const server = createServer(handler);
    const sockets = new Set();
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    cleanup.add(() => new Promise(resolve => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

/** The fixture app: one page with a control for each tool, a fetch, a console line, a redirect and popups. */
function fixture (cleanup, { other = 'http://127.0.0.1:1' } = {}) {
    const seen = [];
    return listen((req, res) => {
        const url = new URL(req.url, 'http://fixture');
        seen.push({ path: url.pathname, cookie: req.headers.cookie ?? null });
        if (url.pathname === '/redirect') return res.writeHead(302, { location: other + '/landing' }).end();
        if (url.pathname === '/api/data') return res.writeHead(200, { 'content-type': 'text/plain' }).end('fresh');
        res.writeHead(200, { 'content-type': 'text/html' });
        if (url.pathname === '/next') return res.end('<title>Next</title><p>Second page</p>');
        if (url.pathname === '/popup') return res.end('<title>Popup</title><p>Same-origin popup</p>');
        if (url.pathname === '/stuck') return res.end('<title>Stuck</title><script>setTimeout(() => { for (;;) {} }, 1500)</script>');
        if (url.pathname === '/tall') return res.end('<title>Tall</title><div style="height:20000px;background:linear-gradient(red,blue)">tall</div>');
        res.end(`<!doctype html><title>Fixture</title>
<p id="cookie"></p><p id="storage"></p><p id="api"></p>
<script>
document.getElementById('cookie').textContent = document.cookie ? 'cookie seen' : 'no cookie';
document.getElementById('storage').textContent = 'storage:' + (localStorage.getItem('owner') ?? 'empty');
console.log('fixture ready');
fetch('/api/data').then(r => r.text()).then(t => { document.getElementById('api').textContent = 'api:' + t; });
</script>
<button type="button" onclick="document.title='Clicked'">Mark done</button>
<input aria-label="Name" oninput="document.getElementById('echo').textContent='typed:'+this.value"><p id="echo"></p>
<button type="button" onmouseover="this.textContent='hovered'">Hover target</button>
<select aria-label="Color" onchange="document.getElementById('color').textContent='color:'+this.value"><option value="red">Red</option><option value="blue">Blue</option></select><p id="color"></p>
<input aria-label="Keys" onkeydown="document.getElementById('key').textContent='key:'+event.key"><p id="key"></p>
<button type="button" onclick="document.getElementById('dialog').textContent = confirm('Proceed?') ? 'confirmed' : 'dismissed'">Ask</button><p id="dialog"></p>
<button type="button" onclick="setTimeout(() => { document.getElementById('late').textContent = 'Arrived late'; }, 300)">Later</button><p id="late"></p>
<p id="size"></p><script>const size = () => { document.getElementById('size').textContent = 'width:' + innerWidth; }; size(); addEventListener('resize', size);</script>
<a href="/next">Next page</a> <a href="/redirect">Leave</a>
<button type="button" onclick="window.open('/popup')">Same popup</button>
<button type="button" onclick="window.open('${other}/popup')">Other popup</button>`);
    }, cleanup).then(served => ({ ...served, seen }));
}

/** A ref from an inline snapshot: the line naming `label` (e.g. `button "Mark done"`). */
function ref (snapshot, label) {
    const line = snapshot.split('\n').find(entry => entry.includes(label) && /\[ref=[a-z0-9]+\]/.test(entry));
    assert.ok(line, `no ref for ${label} in:\n${snapshot}`);
    return line.match(/\[ref=([a-z0-9]+)\]/)[1];
}

/** Every browser process this test process started, by parent chain, and any of them run from Playwright's browser cache. */
function browserProcesses () {
    const parents = new Map();
    const lines = new Map();
    for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const status = readFileSync(`/proc/${entry}/stat`, 'utf8');
            parents.set(Number(entry), Number(status.slice(status.lastIndexOf(')') + 2).split(' ')[1]));
            lines.set(Number(entry), readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' '));
        } catch { /* exited */ }
    }
    const under = (pid, root) => { for (let p = pid; p > 1; p = parents.get(p) ?? 0) if (p === root) return true; return false; };
    const chain = pid => { const seen = []; for (let p = pid; p > 1 && seen.length < 16; p = parents.get(p) ?? 0) seen.push(p); return seen; };
    // Descendants only: run directly, this process's own command line names the Chrome binary.
    const ours = [...lines.keys()].filter(pid => pid !== process.pid && under(pid, process.pid) && /chrom|headless_shell/i.test(lines.get(pid)));
    const describe = pids => pids.map(pid => `${chain(pid).join('<')} ${lines.get(pid)?.slice(0, 160)}`).join('\n');
    // Run from Playwright's browser cache by this process: another user's Playwright on a shared host is not ours.
    const cached = [...lines.entries()].filter(([pid, line]) => line.includes('ms-playwright') && under(pid, process.pid)).map(([, line]) => line);
    return { ours, under, describe, cached };
}
const playwrightCache = () => {
    const path = join(homedir(), '.cache', 'ms-playwright');
    return existsSync(path) ? readdirSync(path).sort() : null;
};
const sessionDirectories = async root => (await readdir(root)).filter(name => name.startsWith('ezil-playwright-mcp-'));
/**
 * The browser contexts CDP clients created on this Chrome (the MCP lane's and the session tools'); the desktop's own
 * default context is not listed. The legacy connection never lists the MCP lane's contexts: it adopts their pages.
 */
async function createdContexts (browser) {
    const cdp = await browser.newBrowserCDPSession();
    try { return (await cdp.send('Target.getBrowserContexts')).browserContextIds; } finally { await cdp.detach().catch(() => undefined); }
}
/** A session ended by a bound, an expiry or a disconnect answers at once; its context goes a moment later. */
async function until (check, ms = 3000) {
    for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (await check()) return true;
    return check();
}

chromeTest('real Chrome: upstream\'s own tools run on a fresh context of this Chrome, write nothing outside a private directory, and close cleanly',
    { timeout: 180_000 }, async () => {
        const cleanup = teardown();
        const cwd = process.cwd();
        const workdir = await mkdtemp(join(tmpdir(), 'ezil-mcp-cwd-'));
        cleanup.add(() => rm(workdir, { recursive: true, force: true }));
        process.chdir(workdir);
        cleanup.add(() => process.chdir(cwd));
        const rejectionListeners = process.listenerCount('unhandledRejection');
        const processListeners = ['SIGINT', 'SIGTERM', 'exit', 'beforeExit'].map(event => process.listenerCount(event));
        const cacheBefore = playwrightCache();
        try {
            const site = await fixture(cleanup);
            const { browser, surface, port, child } = await openChrome(cleanup);
            const outputRoot = await mkdtemp(join(tmpdir(), 'ezil-mcp-out-'));
            cleanup.add(() => rm(outputRoot, { recursive: true, force: true }));
            const { chromium } = loadPlaywrightMcp();
            assert.equal(typeof chromium.connectOverCDP, 'function');
            const service = createMcpPlaywright(surface, { allowedOrigins: site.origin, outputRoot });
            cleanup.add(() => service.closeAll());
            const call = caller(service);
            const snapshot = async () => textOf(await call('browser_snapshot'));

            const navigated = textOf(await call('browser_navigate', { url: site.origin + '/fixture' }));
            assert.match(navigated, new RegExp(`- Page URL: ${site.origin}/fixture\\n- Page Title: Fixture`));
            assert.match(navigated, /### Snapshot\n- \[Snapshot\]\(.*ezil-playwright-mcp-[^/]+\/page-[^)]+\.yml\)/);
            assert.equal(service.active(), 1);
            // On this Chrome: its own DevTools endpoint lists the page, in a browser context that is not the default one.
            const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            assert.ok(targets.some(target => target.type === 'page' && target.url === site.origin + '/fixture'), JSON.stringify(targets));
            const cdp = await browser.newBrowserCDPSession();
            const { targetInfos } = await cdp.send('Target.getTargets');
            const [owner] = browser.contexts()[0].pages();
            const ownerTarget = targetInfos.find(info => info.type === 'page' && info.url === owner.url());
            const mcpTarget = targetInfos.find(info => info.type === 'page' && info.url === site.origin + '/fixture');
            assert.ok(ownerTarget && mcpTarget);
            assert.notEqual(mcpTarget.browserContextId, ownerTarget.browserContextId);
            await cdp.detach();
            assert.deepEqual(await createdContexts(browser), [mcpTarget.browserContextId]);
            // No second browser: every browser process this test started is the test Chrome or its child; nothing ran from Playwright's cache.
            const processes = browserProcesses();
            const strays = processes.ours.filter(pid => !processes.under(pid, child.pid));
            assert.ok(processes.ours.length > 0, 'the test Chrome is found');
            assert.deepEqual(strays, [], `test ${process.pid}, Chrome ${child.pid}:\n${processes.describe(strays)}`);
            assert.deepEqual(processes.cached, []);
            // Upstream's automatic output is in this session's private directory, nowhere else.
            const [directory] = await sessionDirectories(outputRoot);
            assert.ok(directory);
            assert.equal((await stat(join(outputRoot, directory))).mode & 0o777, 0o700);
            assert.ok((await readdir(join(outputRoot, directory))).some(name => /^page-.*\.yml$/.test(name)));

            let page = await snapshot();
            assert.match(page, /no cookie/);
            assert.match(page, /storage:empty/);
            assert.match(page, /api:fresh/);
            assert.match(textOf(await call('browser_click', { target: ref(page, 'button "Mark done"'), element: 'Mark done' })), /- Page Title: Clicked/);
            await call('browser_type', { target: ref(page, 'textbox "Name"'), element: 'Name', text: 'hello' });
            assert.match(await snapshot(), /typed:hello/);
            await call('browser_hover', { target: ref(page, 'button "Hover target"'), element: 'Hover target' });
            assert.match(await snapshot(), /button "hovered"/);
            await call('browser_select_option', { target: ref(page, 'combobox "Color"'), element: 'Color', values: ['blue'] });
            assert.match(await snapshot(), /color:blue/);
            await call('browser_click', { target: ref(page, 'textbox "Keys"'), element: 'Keys' });
            await call('browser_press_key', { key: 'q' });
            assert.match(await snapshot(), /key:q/);
            const asked = textOf(await call('browser_click', { target: ref(page, 'button "Ask"'), element: 'Ask' }));
            assert.match(asked, /### Modal state\n- \["confirm" dialog with message "Proceed\?"\]: can be handled by browser_handle_dialog/);
            assert.doesNotMatch(textOf(await call('browser_handle_dialog', { accept: true })), /### Error/);
            assert.match(await snapshot(), /confirmed/);
            assert.match(textOf(await call('browser_resize', { width: 640, height: 480 })), /await page\.setViewportSize\(\{ width: 640, height: 480 \}\);/);
            // The page hears its resize event on its next frame: wait for it with upstream's own wait.
            assert.match(textOf(await call('browser_wait_for', { text: 'width:640', time: 5 })), /Waited for width:640/);
            assert.match(await snapshot(), /width:640/);
            const shot = await call('browser_take_screenshot', { type: 'png' });
            const image = shot.result.content.find(part => part.type === 'image');
            assert.equal(image?.mimeType, 'image/png');
            assert.deepEqual([...Buffer.from(image.data, 'base64').subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            page = await snapshot();
            await call('browser_click', { target: ref(page, 'button "Later"'), element: 'Later' });
            assert.match(textOf(await call('browser_wait_for', { text: 'Arrived late' })), /Waited for Arrived late/);
            assert.match(textOf(await call('browser_network_requests', {})), new RegExp(`\\[GET\\] ${site.origin}/api/data => \\[200\\] OK`));
            assert.match(textOf(await call('browser_console_messages', { level: 'info' })), /\[LOG\] fixture ready/);

            assert.match(textOf(await call('browser_tabs', { action: 'list' })), new RegExp(`- 0: \\(current\\) \\[Clicked\\]\\(${site.origin}/fixture\\)`));
            assert.match(textOf(await call('browser_tabs', { action: 'new' })), /- 1: \(current\) \[\]\(about:blank\)/);
            assert.match(textOf(await call('browser_tabs', { action: 'new', url: site.origin + '/next' })), new RegExp(`- 2: \\(current\\) \\[Next\\]\\(${site.origin}/next\\)`));
            assert.match(textOf(await call('browser_tabs', { action: 'select', index: 0 })), /- 0: \(current\) \[Clicked\]/);
            const closedTab = textOf(await call('browser_tabs', { action: 'close', index: 2 }));
            assert.doesNotMatch(closedTab, /\/next\)/);
            assert.match(closedTab, /- 1: \[\]\(about:blank\)/);
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/next' })), /- Page Title: Next/);
            assert.match(textOf(await call('browser_navigate_back')), new RegExp(`- Page URL: ${site.origin}/fixture`));

            // Close: upstream's own result, then the context, the backend and the directory go; the process is as it was.
            const closed = await call('browser_close');
            assert.deepEqual(closed.result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_CLOSE_TEXT }] });
            assert.equal(service.active(), 0);
            assert.deepEqual(await createdContexts(browser), []);
            assert.deepEqual(await sessionDirectories(outputRoot), []);
            assert.equal(process.listenerCount('unhandledRejection'), rejectionListeners);
            assert.deepEqual((await call('browser_snapshot')).result, NO_TABS_ERROR);

            // The next navigate launches afresh.
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/fixture' })), /- Page Title: Fixture/);
            assert.equal((await sessionDirectories(outputRoot)).length, 1);
            assert.equal(process.listenerCount('unhandledRejection'), rejectionListeners, 'a live session holds no process listener');
            assert.equal((await call('browser_close')).ok, true);
            await delay(1300);
            assert.deepEqual(await sessionDirectories(outputRoot), [], 'the directory stays removed');
            assert.equal(process.listenerCount('unhandledRejection'), rejectionListeners);
            assert.deepEqual(['SIGINT', 'SIGTERM', 'exit', 'beforeExit'].map(event => process.listenerCount(event)), processListeners);
            assert.deepEqual(await readdir(workdir), [], 'nothing was written to the working directory');
            assert.deepEqual(playwrightCache(), cacheBefore);
            assert.ok(site.seen.length > 0 && site.seen.every(request => request.cookie === null));
        } finally {
            await cleanup.run();
        }
    });

chromeTest('real Chrome: other origins, redirects, popups and the tab cap stay contained; an oversized result is refused', { timeout: 120_000 }, async () => {
    const cleanup = teardown();
    try {
        const elsewhere = { hits: 0 };
        const outside = await listen((req, res) => { elsewhere.hits += 1; res.end('<title>Outside</title>'); }, cleanup);
        const second = await listen((req, res) => { elsewhere.hits += 1; res.end('<title>Second approved</title>'); }, cleanup);
        const site = await fixture(cleanup, { other: outside.origin });
        const { browser, surface } = await openChrome(cleanup);
        const service = createMcpPlaywright(surface, { allowedOrigins: site.origin + ' ' + second.origin, maxResultBytes: 200_000 });
        cleanup.add(() => service.closeAll());
        const call = caller(service);
        assert.match(textOf(await call('browser_navigate', { url: site.origin + '/fixture' })), /- Page Title: Fixture/);

        // Another approved origin is refused once the session is on this one; so are stripped properties, mid-session.
        assert.deepEqual((await call('browser_navigate', { url: second.origin + '/' })).result, errorResult(PLAYWRIGHT_MCP_REFUSALS.origin));
        assert.deepEqual((await call('browser_tabs', { action: 'new', url: second.origin + '/' })).result, errorResult(PLAYWRIGHT_MCP_REFUSALS.origin));
        assert.deepEqual((await call('browser_snapshot', { filename: '/tmp/x.yml' })).result, errorResult('"filename" is not available in EZiL Browser.'));
        assert.deepEqual((await call('browser_tabs', { action: 'new', isolatedContext: 'x' })).result, errorResult('"isolatedContext" is not available in EZiL Browser.'));
        assert.deepEqual((await call('browser_evaluate', { function: '() => document.cookie' })).result, errorResult('Tool "browser_evaluate" is not available in EZiL Browser.'));
        assert.equal((await createdContexts(browser)).length, 1, 'one context: the session\'s');

        // A same-origin URL that redirects elsewhere: the hop is refused by the context proxy; the other server is never reached.
        const redirected = await call('browser_navigate', { url: site.origin + '/redirect' });
        assert.equal(redirected.result.isError, true, JSON.stringify(redirected));
        assert.match(textOf(redirected), /### Error\n.*net::ERR_/);
        let tabs = textOf(await call('browser_tabs', { action: 'list' }));
        assert.doesNotMatch(tabs, new RegExp(outside.origin.replace(/[.]/g, '\\.')));
        assert.equal(elsewhere.hits, 0);

        // Popups are tabs of the same guarded context: same-origin ones load, others never reach their server.
        assert.match(textOf(await call('browser_navigate', { url: site.origin + '/fixture' })), /- Page Title: Fixture/);
        let page = textOf(await call('browser_snapshot'));
        assert.match(textOf(await call('browser_click', { target: ref(page, 'button "Other popup"'), element: 'Other popup' })), /### Open tabs/);
        // The context route stopped it before any request (the proxy would have answered 403 instead).
        await call('browser_tabs', { action: 'select', index: 1 });
        assert.match(textOf(await call('browser_network_requests', {})), new RegExp(`\\[GET\\] ${outside.origin}/popup => \\[FAILED\\] net::ERR_BLOCKED_BY_CLIENT`));
        await call('browser_tabs', { action: 'select', index: 0 });
        assert.match(textOf(await call('browser_click', { target: ref(page, 'button "Same popup"'), element: 'Same popup' })), new RegExp(`\\[Popup\\]\\(${site.origin}/popup\\)`));
        tabs = textOf(await call('browser_tabs', { action: 'list' }));
        assert.doesNotMatch(tabs, new RegExp(outside.origin.replace(/[.]/g, '\\.')));
        assert.equal(elsewhere.hits, 0);
        // The tab cap: a fourth tab opens, a fifth is refused by name, and a fifth popup is closed as it opens.
        assert.match(textOf(await call('browser_tabs', { action: 'new' })), /- 3: \(current\)/);
        assert.deepEqual((await call('browser_tabs', { action: 'new' })).result, errorResult('EZiL Browser sessions hold at most 4 tabs. Close a tab first.'));
        await call('browser_tabs', { action: 'select', index: 0 });
        page = textOf(await call('browser_snapshot'));
        await call('browser_click', { target: ref(page, 'button "Same popup"'), element: 'Same popup' });
        await delay(300);
        assert.equal((textOf(await call('browser_tabs', { action: 'list' })).match(/^- \d+:/gm) ?? []).length, 4);
        assert.equal(elsewhere.hits, 0);

        // A result over the size cap is refused with fixed text; the session stays usable.
        await call('browser_navigate', { url: site.origin + '/tall' });
        assert.deepEqual((await call('browser_take_screenshot', { fullPage: true, type: 'png' })).result,
            errorResult('The result is larger than EZiL Browser\'s 0.2 MiB limit. Take a smaller screenshot (no fullPage, or jpeg).'));
        assert.match(textOf(await call('browser_snapshot')), /- Page Title: Tall/);
        assert.equal((await call('browser_close')).ok, true);
        assert.equal(service.active(), 0);
    } finally {
        await cleanup.run();
    }
});

chromeTest('real Chrome: a session answers only its own binding and connection; the profile is never seen and stays as it was; the desktop\'s own dialogs are settled as before',
    { timeout: 120_000 }, async () => {
        const cleanup = teardown();
        try {
            const site = await fixture(cleanup);
            const { browser, surface, child } = await openChrome(cleanup);
            // The desktop user's own state, set first: a cookie and localStorage on the same origin, in an open tab.
            const [owned] = browser.contexts()[0].pages();
            await browser.contexts()[0].addCookies([{ name: 'sid', value: 'owner-secret', url: site.origin }]);
            await owned.goto(site.origin + '/next');
            await owned.evaluate(() => localStorage.setItem('owner', 'owner-storage'));
            // A dialog on the desktop's own page is still dismissed by the legacy connection, as Playwright always did.
            const ownerDialog = async label => {
                await owned.evaluate(() => { setTimeout(() => { document.title = confirm('Owner?') ? 'owner accepted' : 'owner dismissed'; }, 0); });
                assert.ok(await until(async () => (await owned.title().catch(() => '')) === 'owner dismissed'), label);
                await owned.evaluate(() => { document.title = 'Next'; });
            };
            await ownerDialog('dismissed with only the legacy connection attached');
            const service = createMcpPlaywright(surface, { allowedOrigins: site.origin });
            cleanup.add(() => service.closeAll());
            const own = caller(service);
            const otherConnection = caller(service, { binding, connectionId: 'D'.repeat(22) });
            const otherBinding = caller(service, { binding: 'f'.repeat(64), connectionId });

            const page = textOf(await own('browser_navigate', { url: site.origin + '/fixture' }));
            assert.match(page, /- Page Title: Fixture/);
            const inline = textOf(await own('browser_snapshot'));
            assert.match(inline, /no cookie/);
            assert.match(inline, /storage:empty/);
            assert.ok(site.seen.filter(request => request.path === '/fixture').every(request => request.cookie === null));
            await ownerDialog('dismissed with the MCP lane attached too');

            // Under any other key the session does not exist: no tabs, Close and release touch nothing.
            for (const other of [otherConnection, otherBinding]) {
                assert.deepEqual((await other('browser_snapshot')).result, NO_TABS_ERROR);
                assert.deepEqual((await other('browser_tabs', { action: 'list' })).result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_NO_TABS_TEXT }] });
                assert.deepEqual((await other('browser_close')).result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_CLOSE_TEXT }] });
            }
            for (const owner of [{ binding, connectionId: 'D'.repeat(22) }, { binding: 'f'.repeat(64), connectionId }]) {
                const requestId = randomUUID();
                assert.deepEqual(await service('release', { ...owner, requestId }), { ok: true, runId: requestId, released: true });
            }
            assert.equal(service.active(), 1);
            assert.match(textOf(await own('browser_snapshot')), /- Page Title: Fixture/);
            // A request ID the owner used is no way in for another binding either.
            const requestId = randomUUID();
            assert.equal((await service('call', { binding, connectionId, requestId, name: 'browser_snapshot' })).ok, true);
            assert.deepEqual(await service('call', { binding: 'f'.repeat(64), connectionId, requestId, name: 'browser_snapshot' }),
                { ok: false, runId: requestId, error: 'request_conflict', stage: 'request', retryable: false });

            // Another connection's navigate opens that connection's own session, on its own context.
            assert.match(textOf(await otherConnection('browser_navigate', { url: site.origin + '/next' })), /- Page Title: Next/);
            assert.equal(service.active(), 2);
            assert.match(textOf(await otherConnection('browser_snapshot')), /Second page/);
            assert.match(textOf(await own('browser_snapshot')), /- Page Title: Fixture/);
            assert.equal((await otherConnection('browser_close')).ok, true);
            assert.equal((await own('browser_close')).ok, true);

            // The user's state is as it was, the tab still open, and closing everything leaves this Chrome running.
            await service.closeAll();
            assert.equal(child.exitCode, null);
            assert.ok(browser.isConnected());
            assert.equal((await browser.contexts()[0].cookies(site.origin)).find(cookie => cookie.name === 'sid')?.value, 'owner-secret');
            assert.equal(await owned.evaluate(() => localStorage.getItem('owner')), 'owner-storage');
            assert.equal(owned.url(), site.origin + '/next');
            assert.deepEqual(await createdContexts(browser), []);
        } finally {
            await cleanup.run();
        }
    });

chromeTest('real Chrome: idle and lifetime expiry, a bounded stuck call, Close and release never wait, no process listener, Chrome going away',
    { timeout: 180_000 }, async () => {
        const cleanup = teardown();
        const baseline = process.listenerCount('unhandledRejection');
        try {
            const site = await fixture(cleanup);
            const { browser, surface, child, exited } = await openChrome(cleanup);
            const outputRoot = await mkdtemp(join(tmpdir(), 'ezil-mcp-out-'));
            cleanup.add(() => rm(outputRoot, { recursive: true, force: true }));
            let clock = Date.now();
            const service = createMcpPlaywright(surface, { allowedOrigins: site.origin, now: () => clock, callMs: 3000, outputRoot });
            cleanup.add(() => service.closeAll());
            const call = caller(service);
            const other = caller(service, { binding, connectionId: 'E'.repeat(22) });
            const url = site.origin + '/fixture';
            const failure = reply => [reply.ok, reply.error, reply.stage, reply.retryable];
            const gone = () => until(async () => service.active() === 0 && (await createdContexts(browser)).length === 0
                && process.listenerCount('unhandledRejection') === baseline);

            // Idle: five minutes without a call ends the session.
            assert.equal((await call('browser_navigate', { url })).ok, true);
            clock += 5 * 60_000;
            assert.deepEqual((await call('browser_snapshot')).result, NO_TABS_ERROR);
            assert.ok(await gone(), 'the idle session is gone');
            // Lifetime: fifteen minutes end it even while it is in use (each call inside the idle window).
            assert.equal((await call('browser_navigate', { url })).ok, true);
            for (let i = 0; i < 3; i++) {
                clock += 4 * 60_000;
                assert.equal((await call('browser_snapshot')).ok, true, 'minute ' + (4 * (i + 1)));
            }
            clock += 3 * 60_000 + 1;
            assert.deepEqual((await call('browser_snapshot')).result, NO_TABS_ERROR);
            assert.ok(await gone(), 'the expired session is gone');

            // A call on a page that stops answering ends at its bound, and ends its session.
            assert.equal((await call('browser_navigate', { url: site.origin + '/stuck' })).ok, true);
            await delay(1700);
            let started = Date.now();
            assert.deepEqual(failure(await call('browser_snapshot')), [false, 'connection_lost', 'runtime', false]);
            assert.ok(Date.now() - started < 3000 + 500, 'the call was answered at its bound');
            assert.equal(service.active(), 0);
            assert.ok(await gone(), 'the stuck session is gone');

            // Close never waits behind a busy call: the session goes at once, and the call ends as closed.
            assert.equal((await call('browser_navigate', { url: site.origin + '/stuck' })).ok, true);
            await delay(1700);
            let stuck = call('browser_snapshot');
            await delay(150);
            assert.deepEqual(failure(await call('browser_snapshot')), [false, 'browser_busy', 'runtime', true]);
            started = Date.now();
            assert.deepEqual((await call('browser_close')).result, { content: [{ type: 'text', text: PLAYWRIGHT_MCP_CLOSE_TEXT }] });
            assert.ok(Date.now() - started < 1500, 'Close did not wait for the call');
            assert.deepEqual(failure(await stuck), [false, 'target_closed', 'runtime', false]);
            assert.deepEqual([service.active(), await createdContexts(browser)], [0, []]);
            // Neither does Code's release when its connection ends.
            assert.equal((await call('browser_navigate', { url: site.origin + '/stuck' })).ok, true);
            await delay(1700);
            stuck = call('browser_snapshot');
            await delay(150);
            started = Date.now();
            const releaseId = randomUUID();
            assert.deepEqual(await service('release', { binding, connectionId, requestId: releaseId }), { ok: true, runId: releaseId, released: true });
            assert.ok(Date.now() - started < 1500, 'release did not wait for the call');
            assert.deepEqual(failure(await stuck), [false, 'target_closed', 'runtime', false]);
            assert.equal(service.active(), 0);
            assert.match(textOf(await call('browser_navigate', { url })), /- Page Title: Fixture/, 'the next navigate relaunches');

            // Two sessions: releasing one mid-way through the other's call leaves that call to finish; neither holds a process listener.
            assert.equal((await other('browser_navigate', { url })).ok, true);
            assert.equal(process.listenerCount('unhandledRejection'), baseline);
            const waiting = other('browser_wait_for', { time: 1 });
            await delay(100);
            assert.equal((await service('release', { binding, connectionId, requestId: randomUUID() })).released, true);
            assert.equal(process.listenerCount('unhandledRejection'), baseline);
            assert.match(textOf(await waiting), /Waited for 1 seconds/);
            assert.equal(service.active(), 1);

            // Chrome going away ends every session and removes what each held; a navigate then reports Chrome unavailable.
            assert.equal((await call('browser_navigate', { url })).ok, true);
            assert.equal((await sessionDirectories(outputRoot)).length, 2);
            child.kill('SIGKILL');
            await exited;
            for (let i = 0; i < 50 && (service.active() || process.listenerCount('unhandledRejection') !== baseline); i++) await delay(100);
            assert.deepEqual([service.active(), process.listenerCount('unhandledRejection')], [0, baseline]);
            await delay(200);
            assert.deepEqual(await sessionDirectories(outputRoot), []);
            assert.deepEqual(failure(await call('browser_navigate', { url })), [false, 'browser_unavailable', 'attach', true]);
        } finally {
            await cleanup.run();
        }
    });

chromeTest('real Chrome: Code\'s two sessions are shared between the official MCP lane and the disposable session tools', { timeout: 120_000 }, async () => {
    const cleanup = teardown();
    try {
        const site = await fixture(cleanup);
        const { browser, surface } = await openChrome(cleanup);
        let mcp = null;
        const v1 = createMcpBrowserSession(surface, {
            allowedOrigins: site.origin, shared: { code: () => mcp.held() },
            lanes: { app: { maxSessions: 1, maxRecords: 64, opMs: 6000, launchSlackMs: 1500, navigateSlackMs: 1500 } },
        });
        mcp = createMcpPlaywright(surface, { allowedOrigins: site.origin, shared: () => v1.active('code') + v1.launching('code') });
        cleanup.add(() => mcp.closeAll());
        cleanup.add(() => v1.closeAll());
        const url = site.origin + '/fixture';
        const launch = (lane = 'code') => v1('launch', { binding, requestId: randomUUID(), url, timeoutMs: 10_000 }, undefined, lane);
        const a = caller(mcp);
        const b = caller(mcp, { binding, connectionId: 'F'.repeat(22) });

        const first = await launch();
        assert.equal(first.ok, true, JSON.stringify(first));
        assert.equal((await a('browser_navigate', { url })).ok, true);
        // The lane is full: a third Code session is refused from either side; the app's lane is its own.
        assert.equal((await launch()).error, 'browser_busy');
        assert.equal((await b('browser_navigate', { url })).error, 'browser_busy');
        assert.equal((await launch('app')).ok, true);
        assert.deepEqual([v1.active('code'), v1.active('app'), mcp.active()], [1, 1, 1]);
        // A slot freed on either side is taken on the other.
        assert.equal((await a('browser_close')).ok, true);
        assert.equal((await b('browser_navigate', { url })).ok, true);
        assert.equal((await launch()).error, 'browser_busy');
        assert.equal((await v1('close', { binding, requestId: randomUUID(), sessionId: first.sessionId })).closed, true);
        assert.equal((await launch()).ok, true);
        assert.equal((await a('browser_navigate', { url })).error, 'browser_busy');
        // Two launches at once, one from each side, for the one free slot: exactly one wins.
        assert.equal((await b('browser_close')).ok, true);
        const raced = await Promise.all([launch(), a('browser_navigate', { url })]);
        assert.deepEqual(raced.map(reply => (reply.ok ? 'ok' : reply.error)).sort(), ['browser_busy', 'ok']);
        assert.equal(v1.active('code') + mcp.held(), 2);
        await mcp.closeAll();
        await v1.closeAll();
        assert.deepEqual(await createdContexts(browser), []);
    } finally {
        await cleanup.run();
    }
});

chromeTest('real Chrome: over HTTP, the default wiring serves status, call and release and shares Code\'s capacity with the session route',
    { timeout: 120_000 }, async () => {
        const cleanup = teardown();
        const saved = [process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS, process.env.EZIL_CODE_BROWSER_MCP_CAPS];
        cleanup.add(() => {
            for (const [name, value] of [['EZIL_BROWSER_TEST_ALLOWED_ORIGINS', saved[0]], ['EZIL_CODE_BROWSER_MCP_CAPS', saved[1]]]) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
        });
        try {
            const site = await fixture(cleanup);
            const { browser, surface } = await openChrome(cleanup);
            process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS = site.origin;
            process.env.EZIL_CODE_BROWSER_MCP_CAPS = 'vision';
            const server = await sidecar(surface, { codeBrowserOpenToken: codeToken, workerBrowserOpenToken: workerToken, codeBrowserSessions: true });
            cleanup.add(() => server.close());
            const post = async (path, body) => {
                const response = await fetch(server.endpoint + path, {
                    method: 'POST', headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' }, body: JSON.stringify(body) });
                return [response.status, await response.json()];
            };
            const mcp = (operation, body) => post(CODE_BROWSER_MCP_PATH + '/' + operation, body);
            const url = site.origin + '/fixture';

            assert.deepEqual(await mcp('status', {}), [200, { ok: true, enabled: true, contract: 'playwright-mcp/0.0.86+ezil.1', capabilities: ['vision'], ordered: true }]);
            const requestId = randomUUID();
            const [status, navigated] = await mcp('call', { requestId, connectionId, name: 'browser_navigate', arguments: { url } });
            assert.deepEqual([status, navigated.ok, navigated.runId], [200, true, requestId]);
            assert.match(navigated.result.content[0].text, /- Page Title: Fixture/);
            const [, clicked] = await mcp('call', { requestId: randomUUID(), connectionId, name: 'browser_mouse_click_xy', arguments: { x: 5, y: 5 } });
            assert.equal(clicked.ok, true, JSON.stringify(clicked));
            assert.notEqual(clicked.result.isError, true, JSON.stringify(clicked));
            const [, refused] = await mcp('call', { requestId: randomUUID(), connectionId, name: 'browser_evaluate', arguments: { function: '() => 1' } });
            assert.deepEqual(refused.result, errorResult('Tool "browser_evaluate" is not available in EZiL Browser.'));

            const launch = () => post(CODE_BROWSER_SESSION_PATH + '/launch', { requestId: randomUUID(), url, timeoutMs: 10_000 });
            const [, launched] = await launch();
            assert.equal(launched.ok, true, JSON.stringify(launched));
            const [, busy] = await mcp('call', { requestId: randomUUID(), connectionId: 'G'.repeat(22), name: 'browser_navigate', arguments: { url } });
            assert.equal(busy.error, 'browser_busy');
            assert.equal((await launch())[1].error, 'browser_busy');
            const releaseId = randomUUID();
            assert.deepEqual(await mcp('release', { requestId: releaseId, connectionId }), [200, { ok: true, runId: releaseId, released: true }]);
            const [, again] = await launch();
            assert.equal(again.ok, true, JSON.stringify(again));
            for (const sessionId of [launched.sessionId, again.sessionId]) {
                assert.equal((await post(CODE_BROWSER_SESSION_PATH + '/close', { requestId: randomUUID(), sessionId }))[1].closed, true);
            }
            assert.deepEqual(await createdContexts(browser), []);
        } finally {
            await cleanup.run();
        }
    });

/**
 * A child node process in Node's default mode (no test harness listening for unhandled rejections), on the test Chrome:
 * `nolane` rejects with no lane at all; `open` rejects with a lane session open; `held` does the same with the test's
 * own handler holding the rejection, then reads the session's next result.
 */
const REJECTION_CHILD = `
const [moduleUrl, cdpUrl, origin, outputRoot, mode, marker] = process.argv.slice(1);
const { randomUUID } = await import('node:crypto');
const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
const caught = [];
if (mode === 'held') process.on('unhandledRejection', reason => { caught.push(String(reason?.message ?? reason)); });
let service;
const call = (name, args) => service('call', { binding: 'a'.repeat(64), connectionId: 'M'.repeat(22), requestId: randomUUID(), name, arguments: args });
if (mode !== 'nolane') {
    const { createMcpPlaywright } = await import(moduleUrl);
    service = createMcpPlaywright(cdpUrl, { allowedOrigins: origin, outputRoot });
    const opened = await call('browser_navigate', { url: origin + '/fixture' });
    say({ step: 'opened', ok: opened.ok === true && opened.result?.isError !== true, listeners: process.listenerCount('unhandledRejection') });
}
void Promise.reject(new Error(marker));
await new Promise(resolve => setTimeout(resolve, 300));
if (!service) { say({ step: 'survived' }); process.exit(0); }
const next = await call('browser_snapshot', {});
say({ step: 'next', ok: next.ok, isError: next.result?.isError === true, marker: JSON.stringify(next).includes(marker), caught });
await service.closeAll();
process.exit(0);
`;

function rejectionChild (args) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', REJECTION_CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    return once(child, 'exit').then(([code]) => {
        clearTimeout(timer);
        return { code, stderr, lines: stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)) };
    });
}

chromeTest('real Chrome: a rejection elsewhere in the sidecar never reaches a result, and the process behaves exactly as without the lane',
    { timeout: 180_000 }, async () => {
        const cleanup = teardown();
        try {
            const site = await fixture(cleanup);
            const { surface } = await openChrome(cleanup);
            const outputRoot = await mkdtemp(join(tmpdir(), 'ezil-mcp-out-'));
            cleanup.add(() => rm(outputRoot, { recursive: true, force: true }));
            const moduleUrl = new URL('./mcp-playwright.mjs', import.meta.url).href;
            const run = async mode => {
                const marker = 'MARKER-' + randomUUID();
                return { marker, ...await rejectionChild([moduleUrl, surface.cdpUrl, site.origin, outputRoot, mode, marker]) };
            };
            // Without the lane, Node's default: the process exits on the stray rejection.
            const control = await run('nolane');
            assert.equal(control.code, 1, control.stderr);
            assert.ok(control.stderr.includes(control.marker));
            assert.deepEqual(control.lines, []);
            // With a session open: exactly the same, and the session added no process listener.
            const open = await run('open');
            assert.equal(open.code, 1, JSON.stringify(open.lines) + open.stderr);
            assert.ok(open.stderr.includes(open.marker));
            assert.deepEqual(open.lines, [{ step: 'opened', ok: true, listeners: 0 }]);
            // Kept alive by the test's own handler: the session's next result carries nothing of it.
            const held = await run('held');
            assert.equal(held.code, 0, held.stderr);
            assert.deepEqual(held.lines[0], { step: 'opened', ok: true, listeners: 1 });
            assert.deepEqual({ ...held.lines[1], caught: undefined }, { step: 'next', ok: true, isError: false, marker: false, caught: undefined });
            assert.deepEqual(held.lines[1].caught, [held.marker]);
        } finally {
            await cleanup.run();
        }
    });

chromeTest('real Chrome: the legacy verbs, the observation and tab-session reads and the dialog policy see only the desktop\'s own tabs; the lane lets go of Chrome when idle',
    { timeout: 180_000 }, async () => {
        const cleanup = teardown();
        try {
            const site = await listen((req, res) => {
                const url = new URL(req.url, 'http://fixture');
                res.writeHead(200, { 'content-type': 'text/html' });
                if (url.pathname === '/builder/profile-builder') return res.end('<main><h1>Profile Builder fixture</h1></main>');
                const who = url.pathname.slice(1).replace(/[^a-z]/g, '') || 'none';
                res.end(`<title>${who}</title><p>${who}-content</p><script>console.log('${who}-log')</script>`);
            }, cleanup);
            const { browser, surface } = await openChrome(cleanup);
            const [initial] = browser.contexts()[0].pages();
            const service = createMcpPlaywright(surface, { allowedOrigins: site.origin });
            cleanup.add(() => service.closeAll());
            const call = caller(service);
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/lane' })), /- Page Title: lane/);
            // The desktop user opens a tab after the lane's: it is listed after the lane's adopted page.
            const desktop = await browser.contexts()[0].newPage();
            await desktop.goto(site.origin + '/desktop');
            await initial.close();
            assert.deepEqual(browser.contexts()[0].pages().map(page => new URL(page.url()).pathname), ['/lane', '/desktop'],
                'the legacy connection lists the lane\'s page in its default context');
            assert.deepEqual((await desktopTabs(browser)).map(page => new URL(page.url()).pathname), ['/desktop']);

            const token = workerToken;
            const observation = createMcpObservation(surface, { origin: site.origin });
            const server = await sidecar(surface, {
                observe: observation, workerBrowserOpenToken: token, workerBrowserControl: true, playwrightMcp: service, codeBrowserSessions: false,
            });
            cleanup.add(() => server.close());
            const verb = async (path, body = {}) => (await fetch(server.endpoint + path, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
            // The verbs act on the desktop's tab, never the lane's.
            const snapshot = await verb('/snapshot');
            assert.deepEqual([snapshot.ok, snapshot.url, snapshot.title], [true, site.origin + '/desktop', 'desktop'], JSON.stringify(snapshot));
            const read = await verb('/get_text');
            assert.match(read.markdown, /desktop-content/);
            assert.doesNotMatch(read.markdown, /lane-content/);
            const moved = await verb('/navigate', { url: site.origin + '/desktopnext' });
            assert.deepEqual([moved.ok, moved.url], [true, site.origin + '/desktopnext']);
            assert.equal(desktop.url(), site.origin + '/desktopnext');
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/lane' })), new RegExp(`- Page URL: ${site.origin}/lane`));
            const logs = await verb('/console');
            assert.ok(logs.entries.some(entry => entry.text === 'desktopnext-log'), JSON.stringify(logs));
            assert.ok(logs.entries.every(entry => !/lane/.test(entry.text)), JSON.stringify(logs));
            const traffic = await verb('/network');
            assert.ok(traffic.requests.every(request => !request.url.includes('/lane')), JSON.stringify(traffic));

            // The observation read and the tab-session read find the one desktop tab, with the lane's on the same route.
            await desktop.goto(site.origin + '/builder/profile-builder');
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/builder/profile-builder' })), new RegExp(`- Page URL: ${site.origin}/builder/profile-builder`));
            const observe = async body => (await fetch(server.endpoint + OBSERVE_PATH, {
                method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) })).json();
            const observed = await observe({ binding });
            assert.deepEqual([observed.ok, observed.observed], [true, 'profile_builder'], JSON.stringify(observed));
            // The tab-session read, called directly: over HTTP its closed projection carries https page URLs only.
            const looked = await observation({ binding, action: { kind: 'read' } });
            assert.deepEqual([looked.ok, looked.observed, looked.pageUrl], [true, 'profile_builder', site.origin + '/builder/profile-builder'], JSON.stringify(looked));

            // The profile-builder tab cap (12) counts the user's tabs, not the lane's: eight lane tabs beside four of the user's.
            const second = caller(service, { binding, connectionId: 'P'.repeat(22) });
            assert.equal((await second('browser_navigate', { url: site.origin + '/lane' })).ok, true);
            for (const lane of [call, second]) {
                while ((textOf(await lane('browser_tabs', { action: 'list' })).match(/^- \d+:/gm) ?? []).length < 4) {
                    assert.equal((await lane('browser_tabs', { action: 'new' })).ok, true);
                }
            }
            for (let i = 0; i < 3; i++) await browser.contexts()[0].newPage();
            assert.deepEqual([browser.contexts()[0].pages().length, (await desktopTabs(browser)).length], [12, 4]);
            const builder = await observation({ binding, requestId: randomUUID(), action: { kind: 'open_profile_builder' } });
            assert.deepEqual([builder.ok, builder.observed], [true, 'profile_builder'], JSON.stringify(builder));
            assert.equal((await second('browser_close')).ok, true);

            // When its last session ends the lane drops its own connection to Chrome; the next navigate connects again.
            assert.equal(service.connected(), true);
            assert.equal((await call('browser_close')).ok, true);
            assert.equal(service.connected(), false);
            assert.match(textOf(await call('browser_navigate', { url: site.origin + '/lane' })), /- Page Title: lane/);
            assert.equal(service.connected(), true);
        } finally {
            await cleanup.run();
        }
    });

chromeTest('real Chrome: a navigate delivered after the close it preceded never reopens; a call after the close does; a signal ends sessions and their output',
    { timeout: 120_000 }, async () => {
        const cleanup = teardown();
        try {
            const site = await fixture(cleanup);
            const { browser, surface } = await openChrome(cleanup);
            const base = await mkdtemp(join(tmpdir(), 'ezil-mcp-scratch-'));
            cleanup.add(() => rm(base, { recursive: true, force: true }));
            const service = createMcpPlaywright(surface, { allowedOrigins: site.origin, scratch: { base } });
            cleanup.add(() => service.closeAll());
            const { dir } = await service.prepare();
            let seq = 0;
            const send = async (name, args, at = ++seq) => {
                const requestId = randomUUID();
                const reply = await service('call', { binding, connectionId, requestId, seq: at, name, arguments: args });
                assert.equal(reply.runId, requestId);
                return reply;
            };
            assert.match(textOf(await send('browser_navigate', { url: site.origin + '/fixture' })), /Page Title: Fixture/);
            assert.equal(service.active(), 1);
            assert.equal((await createdContexts(browser)).length, 1);
            assert.equal((await sessionDirectories(dir)).length, 1);
            // The connection sent a navigate (seq 2) and then a close (seq 3); the close's request arrives first.
            const late = ++seq;
            assert.equal((await send('browser_close', {})).ok, true);
            assert.equal(service.active(), 0);
            const refused = await send('browser_navigate', { url: site.origin + '/next?late=1' }, late);
            assert.deepEqual(refused.result, errorResult(PLAYWRIGHT_MCP_REFUSALS.closed));
            await delay(300);
            assert.equal(service.active(), 0);
            assert.deepEqual(await createdContexts(browser), [], 'the late navigate reopened a session');
            assert.ok(!site.seen.some(entry => entry.path === '/next'), 'the late navigate loaded its page');
            assert.deepEqual(await sessionDirectories(dir), []);
            // A call sent after the close opens a session as usual.
            assert.match(textOf(await send('browser_navigate', { url: site.origin + '/next' })), /Page Title: Next/);
            assert.equal(service.active(), 1);
            assert.equal((await sessionDirectories(dir)).length, 1);
            // SIGTERM/SIGINT: the handler ends the session (its context and output) and the scratch directory, then exits.
            const exits = [];
            const server = createSidecarServer(surface, { playwrightMcp: service });
            await shutdownOnSignal(server, { exit: code => exits.push(code), log: () => undefined })('SIGTERM');
            assert.deepEqual(exits, [0]);
            assert.equal(service.active(), 0);
            assert.ok(await until(async () => (await createdContexts(browser)).length === 0));
            assert.equal(existsSync(dir), false);
        } finally {
            await cleanup.run();
        }
    });
