// CI runs this through the worker's `bun test`, whose node:test shim breaks a file loaded after another node:test file
// ("test() inside another test()"), and installs no sidecar dependencies; the sidecar itself ships on node.
const NODE = typeof Bun === 'undefined';
const { test } = NODE ? await import('node:test') : await import('bun:test');
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpBrowserOpen } from './mcp-browser-open.mjs';
import { BROWSER_SESSION_FIELDS, browserSessionInput, CODE_BROWSER_SESSION_PATH, createMcpBrowserSession } from './mcp-browser-session.mjs';
import { OBSERVE_PATH } from './mcp-observation.mjs';
import { APP_BROWSER_LANE, createSidecarServer } from './server.mjs';
import { BROWSER_SESSION_FIELDS as CONTRACT_FIELDS, BROWSER_TOOLS_CONTRACT_VERSION } from '../../app/src/server/browser-tools/contract.js';

const binding = 'a'.repeat(64);
const sessionId = 'A'.repeat(22);

test('accepts only the exact fields of each operation', () => {
    const requestId = randomUUID();
    assert.ok(browserSessionInput('launch', { binding, requestId, url: 'http://127.0.0.1:47621/', timeoutMs: 1000 }));
    assert.ok(browserSessionInput('click', { binding, requestId, sessionId, ref: 'B'.repeat(22) }));
    assert.ok(browserSessionInput('close', { binding, requestId, sessionId }));
    for (const [operation, value] of [
        ['launch', { binding, requestId, url: 'http://127.0.0.1:47621/' }],
        ['launch', { binding, requestId, url: 'http://127.0.0.1:47621/', timeoutMs: 999 }],
        ['launch', { binding, requestId, url: 'http://127.0.0.1:47621/', timeoutMs: 1000, computerId: 'x' }],
        ['launch', { requestId, url: 'http://127.0.0.1:47621/', timeoutMs: 1000 }],
        ['snapshot', { binding, requestId, sessionId: 'short' }],
        ['click', { binding, requestId, sessionId, ref: 'e1' }],
        ['close', { binding, requestId: 'not-a-uuid', sessionId }],
        ['attach', { binding, requestId, sessionId }],
    ]) assert.equal(browserSessionInput(operation, value), null, JSON.stringify([operation, value]));
});

test('refuses invalid input, unconfigured and malformed destinations before connecting to Chrome', async () => {
    let connected = 0;
    const session = createMcpBrowserSession({ connect: () => { connected += 1; throw Error('unexpected'); } }, {
        allowedOrigins: 'http://127.0.0.1:47621',
    });
    const launch = url => session('launch', { binding, requestId: randomUUID(), url, timeoutMs: 1000 });
    for (const url of ['http://127.0.0.1:47622/', 'ftp://127.0.0.1:47621/', 'javascript:alert(1)', 'http://user:pw@127.0.0.1:47621/',
        'http://localhost:47621/', 'http://127.0.0.1:47621/a b', 'file:///etc/passwd', 'chrome://settings']) {
        assert.equal((await launch(url)).error, 'destination_denied', url);
    }
    assert.equal((await session('launch', { binding, requestId: randomUUID(), url: 'http://127.0.0.1:47621/' })).error, 'invalid_request');
    assert.equal((await session('snapshot', { binding, requestId: randomUUID(), sessionId })).error, 'browser_session_stale');
    assert.equal(connected, 0);
});

test('never launches to the desktop\'s native OpenCode relay port, and a list naming it fails closed', async () => {
    let connected = 0;
    for (const allowedOrigins of ['http://127.0.0.1:47631', 'http://127.0.0.1:47621 http://127.0.0.1:47631', 'http://127.0.0.1:47621']) {
        const session = createMcpBrowserSession({ connect: () => { connected += 1; throw Error('unexpected'); } }, { allowedOrigins });
        const urls = ['http://127.0.0.1:47631/', 'http://127.0.0.1:47631/path?q=1'];
        if (allowedOrigins.includes(':47631')) urls.push('http://127.0.0.1:47621/');
        for (const url of urls) {
            const result = await session('launch', { binding, requestId: randomUUID(), url, timeoutMs: 1000 });
            assert.deepEqual([result.error, result.stage], ['destination_denied', 'destination'], JSON.stringify([allowedOrigins, url]));
        }
    }
    assert.equal(connected, 0);
});

test('the sidecar\'s operation fields are the shared ezil-browser-tools/1 contract\'s, plus requestId', () => {
    assert.equal(BROWSER_TOOLS_CONTRACT_VERSION, 'ezil-browser-tools/1');
    assert.deepEqual(Object.keys(BROWSER_SESSION_FIELDS).sort(), Object.keys(CONTRACT_FIELDS).sort());
    for (const [operation, fields] of Object.entries(CONTRACT_FIELDS)) {
        assert.deepEqual([...BROWSER_SESSION_FIELDS[operation]].sort(), ['requestId', ...fields].sort(), operation);
    }
});

/** One sidecar for a test: listening on loopback, closed with its connections. */
async function sidecar (surface, options) {
    const server = createSidecarServer(surface, options);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        endpoint: 'http://127.0.0.1:' + server.address().port,
        close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
    };
}

const workerToken = 'a'.repeat(43);
const codeToken = 'b'.repeat(43);
/** What the AWS host edge sends: the relayed body on the observe path with this boot's Worker capability. */
const appTool = (endpoint, body, token = workerToken) => fetch(endpoint + OBSERVE_PATH, {
    method: 'POST', headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
});

test('the app\'s browser tools reach Code\'s own session service on the observe channel, only with the Worker capability and exact keys', async () => {
    const seen = [];
    const options = {
        workerBrowserOpenToken: workerToken, codeBrowserOpenToken: codeToken, codeBrowserSessions: true, appBrowserTools: true,
        observe: () => { throw Error('unexpected fixed read or action'); },
        browserOpen: async input => { seen.push(['open_url', input]); return { ok: true, runId: input.requestId }; },
        browserSession: async (operation, input, signal, lane) => { seen.push([operation, input, lane]); return { ok: true, runId: input.requestId }; },
    };
    const on = await sidecar({}, options);
    const off = await sidecar({}, { ...options, appBrowserTools: false });
    const requestId = randomUUID();
    const launch = { operation: 'launch', requestId, url: 'http://127.0.0.1:47621/a.html', timeoutMs: 6000 };
    try {
        const refused = [];
        for (const [server, body, token] of [
            [on, { binding, browserTool: launch }, null],
            [on, { binding, browserTool: { operation: 'snapshot', requestId, sessionId } }, null],
            [on, { binding, browserTool: launch }, codeToken],
            [off, { binding, browserTool: launch }, workerToken],
        ]) {
            const response = await appTool(server.endpoint, body, token);
            refused.push([response.status, (await response.json()).error]);
        }
        assert.deepEqual(refused, Array(4).fill([401, 'browser_unavailable']));
        for (const body of [
            { binding, browserTool: launch, action: { kind: 'read_public_page' } },
            { binding, browserTool: launch, extra: 1 },
            { browserTool: launch },
            { binding: 'A'.repeat(64), browserTool: launch },
            { binding, browserTool: { ...launch, binding } },
            { binding, browserTool: { ...launch, timeoutMs: 6001 } },
            { binding, browserTool: { ...launch, operation: 'attach' } },
            { binding, browserTool: [launch] },
        ]) {
            const response = await appTool(on.endpoint, body);
            const answer = await response.json();
            assert.deepEqual([response.status, answer.error], [200, 'invalid_request'], JSON.stringify(body));
            // A well-formed request ID is named, so the Worker relays the refusal as this call's answer.
            assert.equal(answer.runId, Array.isArray(body.browserTool) ? null : requestId, JSON.stringify(body));
        }
        assert.equal(seen.length, 0);

        const launched = await appTool(on.endpoint, { binding, browserTool: launch });
        assert.deepEqual([launched.status, await launched.json()], [200, { ok: true, runId: requestId }]);
        const opened = await appTool(on.endpoint, { binding, browserTool: { operation: 'open_url', requestId, url: launch.url, timeoutMs: 3000 } });
        assert.equal(opened.status, 200);
        // Code's loopback route reaches the same service, on its own lane with its boot-derived binding.
        const code = await fetch(on.endpoint + CODE_BROWSER_SESSION_PATH + '/snapshot', { method: 'POST',
            headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' }, body: JSON.stringify({ requestId, sessionId }) });
        assert.equal(code.status, 200);
        assert.deepEqual(seen.slice(0, 2), [
            ['launch', { requestId, url: launch.url, timeoutMs: 6000, binding }, 'app'],
            ['open_url', { requestId, url: launch.url, timeoutMs: 3000, binding }],
        ]);
        assert.deepEqual([seen[2][0], seen[2][2]], ['snapshot', 'code']);
        assert.match(seen[2][1].binding, /^[0-9a-f]{64}$/);
        assert.notEqual(seen[2][1].binding, binding);
    } finally {
        await on.close();
        await off.close();
    }
});

/** A stand-in Chrome for the request-record guard, which reads no page content: launch and navigate reach a fake page. */
function fakeSurface () {
    const contexts = [];
    const browser = {
        on () {}, off () {}, contexts: () => contexts,
        async newContext () {
            let url = 'about:blank';
            let closed = false;
            const page = {
                isClosed: () => closed, once () {}, url: () => url, title: async () => 'Fixture',
                async goto (href) { url = href; return { status: () => 200 }; },
            };
            const context = {
                on () {}, off () {}, newPage: async () => page,
                newCDPSession: async () => ({
                    on () {}, detach: async () => undefined,
                    send: async method => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main' } } } : {}),
                }),
                async close () { closed = true; contexts.splice(contexts.indexOf(context), 1); },
            };
            contexts.push(context);
            return context;
        },
    };
    return { surface: { connect: async () => browser }, browser };
}

test('a recorded result is replayed only while its session is live for the same binding; a recorded Close stays idempotent', async () => {
    let clock = Date.now();
    const { surface, browser } = fakeSurface();
    // Records are kept 120 s; idle and lifetime here are shorter, so a replay lands after expiry with its record still held.
    const session = createMcpBrowserSession(surface, {
        allowedOrigins: 'http://127.0.0.1:47621', now: () => clock, idleMs: 60_000, lifetimeMs: 100_000,
    });
    const stale = result => [result.ok, result.error, result.stage, 'finalUrl' in result || 'title' in result];
    const STALE = [false, 'browser_session_stale', 'authorization', false];
    try {
        const launchInput = { binding, requestId: randomUUID(), url: 'http://127.0.0.1:47621/a.html', timeoutMs: 1000 };
        const launched = await session('launch', launchInput);
        assert.equal(launched.ok, true, JSON.stringify(launched));
        const navigateInput = { binding, requestId: randomUUID(), sessionId: launched.sessionId, url: 'http://127.0.0.1:47621/b.html', timeoutMs: 1000 };
        const navigated = await session('navigate', navigateInput);
        assert.equal(navigated.ok, true, JSON.stringify(navigated));
        // Live, same binding: the record is replayed as is. Another binding reusing the request ID is a conflict.
        assert.deepEqual(await session('launch', launchInput), launched);
        assert.deepEqual(await session('navigate', navigateInput), navigated);
        assert.equal((await session('navigate', { ...navigateInput, binding: 'b'.repeat(64) })).error, 'request_conflict');

        // Idle expiry: neither record hands out the expired session's page data.
        clock += 60_001;
        assert.deepEqual(stale(await session('navigate', navigateInput)), STALE);
        assert.deepEqual(stale(await session('launch', launchInput)), STALE);
        assert.equal(session.active(), 0);
        assert.equal(browser.contexts().length, 0);

        // Lifetime expiry of a session kept busy (never idle).
        const kept = await session('launch', { ...launchInput, requestId: randomUUID() });
        const keptInput = { ...navigateInput, requestId: randomUUID(), sessionId: kept.sessionId };
        assert.equal((await session('navigate', keptInput)).ok, true);
        clock += 50_000;
        assert.equal((await session('navigate', { ...keptInput, requestId: randomUUID() })).ok, true);
        clock += 50_001;
        assert.deepEqual(stale(await session('navigate', keptInput)), STALE);
        assert.equal(session.active(), 0);

        // A recorded Close is replayed unchanged, before and after its record's session would have expired.
        const ended = await session('launch', { ...launchInput, requestId: randomUUID() });
        const closeInput = { binding, requestId: randomUUID(), sessionId: ended.sessionId };
        const closed = await session('close', closeInput);
        assert.deepEqual(closed, { ok: true, runId: closeInput.requestId, sessionId: ended.sessionId, closed: true });
        assert.deepEqual(await session('close', closeInput), closed);
        clock += 60_001;
        assert.deepEqual(await session('close', closeInput), closed);
        assert.equal((await session('close', { ...closeInput, requestId: randomUUID() })).error, 'browser_session_stale');
        assert.equal(browser.contexts().length, 0);
    } finally {
        await session.closeAll();
    }
});

test('the sidecar gates every session operation on the Code capability, loopback and no Origin', async () => {
    const seen = [];
    const codeBrowserOpenToken = 'b'.repeat(43);
    const server = createSidecarServer({ allSecrets: () => { throw Error('unexpected existing browser inspection'); } }, {
        workerBrowserOpenToken: 'a'.repeat(43), codeBrowserOpenToken,
        browserSession: async (operation, input) => { seen.push([operation, input]); return { ok: true, runId: input.requestId }; },
        codeBrowserSessions: true,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const send = (path, token, body, headers = {}) => fetch(endpoint + path, { method: 'POST', headers: {
        authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers,
    }, body: JSON.stringify(body) });
    const body = { requestId: randomUUID(), sessionId };
    try {
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/close', 'a'.repeat(43), body)).status, 401);
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/close', codeBrowserOpenToken, body, { origin: 'http://localhost' })).status, 401);
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/attach', codeBrowserOpenToken, body)).status, 404);
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/close?x', codeBrowserOpenToken, body)).status, 404);
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/close', codeBrowserOpenToken, { ...body, binding })).status, 400);
        assert.equal(seen.length, 0);
        assert.equal((await send(CODE_BROWSER_SESSION_PATH + '/close', codeBrowserOpenToken, body)).status, 200);
        assert.equal(seen[0][0], 'close');
        assert.match(seen[0][1].binding, /^[a-f0-9]{64}$/);
        assert.deepEqual({ ...seen[0][1], binding: undefined }, { ...body, binding: undefined });
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    // Off by default: with the capability but without the session switch, every session route, status included, is 404.
    const off = createSidecarServer({}, { codeBrowserOpenToken, browserSession: () => { throw Error('unexpected'); } });
    off.listen(0, '127.0.0.1');
    await once(off, 'listening');
    try {
        for (const operation of ['status', 'launch', 'close']) {
            const response = await fetch('http://127.0.0.1:' + off.address().port + CODE_BROWSER_SESSION_PATH + '/' + operation, {
                method: 'POST', headers: { authorization: 'Bearer ' + codeBrowserOpenToken }, body: JSON.stringify(body) });
            assert.equal(response.status, 404, operation);
        }
    } finally {
        off.closeAllConnections();
        await new Promise(resolve => off.close(resolve));
    }
    const noCapability = createSidecarServer({}, { codeBrowserOpenToken: undefined, codeBrowserSessions: true, browserSession: () => { throw Error('unexpected'); } });
    noCapability.listen(0, '127.0.0.1');
    await once(noCapability, 'listening');
    try {
        const response = await fetch('http://127.0.0.1:' + noCapability.address().port + CODE_BROWSER_SESSION_PATH + '/close', {
            method: 'POST', headers: { authorization: 'Bearer ' + 'b'.repeat(43) }, body: JSON.stringify(body) });
        assert.equal(response.status, 401);
    } finally {
        noCapability.closeAllConnections();
        await new Promise(resolve => noCapability.close(resolve));
    }
});

/** Real Chromium on node only: the image runs the sidecar with node, and Playwright's connectOverCDP never completes under Bun. */
const CHROME = NODE && process.env.EZIL_TEST_CHROMIUM;
const chromeTest = (name, options, fn) => CHROME ? test(name, options, fn) : test.skip(name, fn);

/** Test teardown: each step is registered as soon as its resource exists and runs, last first, even when another throws. */
function teardown () {
    const steps = [];
    return {
        add (step) { steps.push(step); },
        async run () { for (const step of steps.splice(0).reverse()) await Promise.resolve().then(step).catch(() => undefined); },
    };
}

/** The test's own Chrome: SIGTERM, then SIGKILL if it hasn't exited within 5 s; its profile is removed with retries. */
async function openChrome (cleanup, flags = []) {
    const { BrowserSurface } = await import('./browser.mjs');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-code-session-'));
    cleanup.add(() => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, ...flags, 'about:blank'], { stdio: 'ignore' });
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
    return { surface, browser: await surface.connect() };
}

/** A fixture server closes with its open connections, so a kept-alive socket can't hold the test process open. */
function serve (server, cleanup) {
    const sockets = new Set();
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    cleanup.add(() => new Promise(resolve => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
    }));
}

async function listen (handler, cleanup) {
    const server = createServer(handler);
    serve(server, cleanup);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

/**
 * An https origin as staging serves one: TLS with HTTP/2 (no reason phrase) at a DNS name, reached only through the
 * session's CONNECT tunnel. The name resolves to loopback in this process alone (the proxy runs here), and the test
 * Chrome trusts exactly this throwaway key (its SPKI pin), nothing else: the product's certificate checks are unchanged.
 */
async function httpsOrigin (name, handler, cleanup) {
    const dir = await mkdtemp(join(tmpdir(), 'ezil-code-tls-'));
    cleanup.add(() => rm(dir, { recursive: true, force: true }));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
        '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name],
    { stdio: 'ignore' });
    const cert = await readFile(join(dir, 'cert.pem'));
    const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    const server = createSecureServer({ key: await readFile(join(dir, 'key.pem')), cert }, handler);
    serve(server, cleanup);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const original = dns.lookup;
    dns.lookup = (host, options, callback) => {
        if (typeof options === 'function') { callback = options; options = {}; }
        if (host !== name) return original(host, options, callback);
        return options?.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
    };
    cleanup.add(() => { dns.lookup = original; });
    return { origin: 'https://' + name + ':' + server.address().port, spki };
}
const trustOnly = (...origins) => ['--ignore-certificate-errors-spki-list=' + origins.map(origin => origin.spki).join(',')];
const OPENSSL = CHROME && spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const httpsFixtureTest = (name, options, fn) => OPENSSL ? test(name, options, fn) : test.skip(name, fn);

chromeTest('real Chromium: launch an isolated session, snapshot, click, refuse redirects and other owners, close with cleanup', { timeout: 60_000 }, async () => {
    const elsewhere = { hits: 0 };
    const cleanup = teardown();
    try {
        const other = await listen((req, res) => { elsewhere.hits += 1; res.end('<title>Other</title>'); }, cleanup);
        const fixture = await listen((req, res) => {
            const url = new URL(req.url, 'http://fixture');
            if (url.pathname === '/redirect') return res.writeHead(302, { location: other.origin + '/landing' }).end();
            res.writeHead(200, { 'content-type': 'text/html' });
            if (url.pathname === '/next') return res.end('<title>Next</title><p>Second page</p>');
            res.end('<title>Fixture</title><p id="state">' + (req.headers.cookie ? 'cookie seen' : 'no cookie') + '</p>'
                + '<button type="button" onclick="document.title=\'Clicked\'">Mark done</button>'
                + '<a href="/next?q=private#frag">Next page</a>');
        }, cleanup);
        const { browser, surface } = await openChrome(cleanup);
        let clock = Date.now();
        const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin, now: () => clock });
        cleanup.add(() => session.closeAll());
        const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });
        // The user's own browser state: a signed-in-looking cookie and an open tab in the default context.
        const [owned] = browser.contexts()[0].pages();
        await browser.contexts()[0].addCookies([{ name: 'sid', value: 'owner-secret', url: fixture.origin }]);
        await owned.setContent('<title>Owner tab</title>');

        const launchInput = { binding, requestId: randomUUID(), url: fixture.origin + '/fixture?debug=1#top', timeoutMs: 10_000 };
        const launched = await session('launch', launchInput);
        assert.equal(launched.ok, true, JSON.stringify(launched));
        assert.match(launched.sessionId, /^[A-Za-z0-9_-]{22}$/);
        assert.equal(launched.finalUrl, fixture.origin + '/fixture');
        assert.equal(launched.title, 'Fixture');
        assert.equal(launched.httpStatus, 200);
        assert.equal(browser.contexts().length, 2);
        assert.deepEqual(await session('launch', launchInput), launched);
        assert.equal((await session('launch', { ...launchInput, url: fixture.origin + '/next' })).error, 'request_conflict');
        const isolated = browser.contexts().find(context => context !== browser.contexts()[0]);
        assert.equal(await isolated.pages()[0].textContent('#state'), 'no cookie');
        assert.deepEqual(await isolated.cookies(), []);

        const snapshot = await call('snapshot', { sessionId: launched.sessionId });
        assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
        assert.equal(snapshot.pageUrl, fixture.origin + '/fixture');
        assert.deepEqual(snapshot.elements.map(({ kind, label }) => [kind, label]), [['button', 'Mark done'], ['link', 'Next page']]);
        assert.equal((await call('snapshot', { sessionId: launched.sessionId, binding: 'b'.repeat(64) })).error, 'browser_session_stale');

        const clicked = await call('click', { sessionId: launched.sessionId, ref: snapshot.elements[0].ref });
        assert.deepEqual(clicked, { ok: true, runId: clicked.runId, sessionId: launched.sessionId, pageUrl: fixture.origin + '/fixture', title: 'Clicked' });
        assert.equal((await call('click', { sessionId: launched.sessionId, ref: snapshot.elements[1].ref })).error, 'browser_session_stale');
        const fresh = await call('snapshot', { sessionId: launched.sessionId });
        const followed = await call('click', { sessionId: launched.sessionId, ref: fresh.elements.find(e => e.kind === 'link').ref });
        assert.equal(followed.ok, true, JSON.stringify(followed));
        assert.equal(followed.pageUrl, fixture.origin + '/next');
        assert.equal(followed.title, 'Next');

        const redirected = await call('navigate', { sessionId: launched.sessionId, url: fixture.origin + '/redirect', timeoutMs: 10_000 });
        assert.equal(redirected.error, 'destination_denied', JSON.stringify(redirected));
        assert.equal((await call('navigate', { sessionId: launched.sessionId, url: other.origin + '/', timeoutMs: 10_000 })).error, 'destination_denied');
        assert.equal(elsewhere.hits, 0);
        const back = await call('navigate', { sessionId: launched.sessionId, url: fixture.origin + '/fixture', timeoutMs: 10_000 });
        assert.equal(back.ok, true, JSON.stringify(back));

        assert.equal(await owned.title(), 'Owner tab');
        assert.equal((await call('close', { sessionId: launched.sessionId, binding: 'b'.repeat(64) })).error, 'browser_session_stale');
        const closed = await call('close', { sessionId: launched.sessionId });
        assert.deepEqual(closed, { ok: true, runId: closed.runId, sessionId: launched.sessionId, closed: true });
        assert.equal(browser.contexts().length, 1);
        assert.equal(session.active(), 0);
        assert.equal((await call('snapshot', { sessionId: launched.sessionId })).error, 'browser_session_stale');
        assert.equal((await call('close', { sessionId: launched.sessionId })).error, 'browser_session_stale');
        assert.equal((await browser.contexts()[0].cookies(fixture.origin))[0]?.value, 'owner-secret');

        // An idle session expires; a session whose window is closed ends.
        const idle = await call('launch', { url: fixture.origin + '/fixture', timeoutMs: 10_000 });
        clock += 5 * 60_000;
        assert.equal((await call('snapshot', { sessionId: idle.sessionId })).error, 'browser_session_stale');
        assert.equal(browser.contexts().length, 1);
        const shut = await call('launch', { url: fixture.origin + '/fixture', timeoutMs: 10_000 });
        await browser.contexts().find(context => context !== browser.contexts()[0]).pages()[0].close();
        await delay(100);
        assert.equal(session.active(), 0);
        assert.equal((await call('snapshot', { sessionId: shut.sessionId })).error, 'browser_session_stale');
        assert.equal(browser.contexts().length, 1);

        // A launch whose first document redirects elsewhere leaves nothing behind.
        const refused = await call('launch', { url: fixture.origin + '/redirect', timeoutMs: 10_000 });
        assert.equal(refused.error, 'destination_denied', JSON.stringify(refused));
        assert.equal(browser.contexts().length, 1);
        assert.equal(elsewhere.hits, 0);
    } finally {
        await cleanup.run();
    }
});

chromeTest('real Chromium: a recorded snapshot or click is never replayed from an expired session or to another binding', { timeout: 60_000 }, async () => {
    const cleanup = teardown();
    try {
        const fixture = await listen((req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<title>WS2 fixture A</title><button type="button" onclick="document.title=\'WS2 fixture A done\'">Mark done</button>');
        }, cleanup);
        const { browser, surface } = await openChrome(cleanup);
        let clock = Date.now();
        const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin, now: () => clock, idleMs: 60_000 });
        cleanup.add(() => session.closeAll());
        const launched = await session('launch', { binding, requestId: randomUUID(), url: fixture.origin + '/a.html', timeoutMs: 10_000 });
        assert.equal(launched.ok, true, JSON.stringify(launched));
        const snapshotInput = { binding, requestId: randomUUID(), sessionId: launched.sessionId };
        const snapshot = await session('snapshot', snapshotInput);
        assert.deepEqual(snapshot.elements.map(({ kind, label }) => [kind, label]), [['button', 'Mark done']]);
        const clickInput = { binding, requestId: randomUUID(), sessionId: launched.sessionId, ref: snapshot.elements[0].ref };
        const clicked = await session('click', clickInput);
        assert.equal(clicked.title, 'WS2 fixture A done', JSON.stringify(clicked));
        assert.deepEqual(await session('snapshot', snapshotInput), snapshot);
        assert.deepEqual(await session('click', clickInput), clicked);
        assert.equal((await session('snapshot', { ...snapshotInput, binding: 'b'.repeat(64) })).error, 'request_conflict');

        clock += 60_001;
        for (const [operation, input] of [['snapshot', snapshotInput], ['click', clickInput]]) {
            const replayed = await session(operation, input);
            assert.deepEqual([replayed.ok, replayed.error, replayed.stage], [false, 'browser_session_stale', 'authorization'], operation);
            assert.equal(replayed.elements ?? replayed.title ?? replayed.pageUrl, undefined, operation);
        }
        assert.equal(session.active(), 0);
        assert.equal(browser.contexts().length, 1);
    } finally {
        await cleanup.run();
    }
});

chromeTest('real Chromium: Code and the app share one session service, each reaching only its own sessions', { timeout: 90_000 }, async () => {
    const cleanup = teardown();
    try {
        const fixture = await listen((req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<title>WS2 fixture A</title><button type="button" onclick="document.title=\'WS2 fixture A done\'">Mark done</button>');
        }, cleanup);
        const { browser, surface } = await openChrome(cleanup);
        let clock = Date.now();
        const service = createMcpBrowserSession(surface, {
            allowedOrigins: fixture.origin, now: () => clock, idleMs: 60_000,
            lanes: { app: APP_BROWSER_LANE },
        });
        cleanup.add(() => service.closeAll());
        const server = await sidecar(surface, {
            workerBrowserOpenToken: workerToken, codeBrowserOpenToken: codeToken, codeBrowserSessions: true, appBrowserTools: true,
            browserSession: service, browserOpen: createMcpBrowserOpen(surface, { allowedOrigins: fixture.origin }),
        });
        cleanup.add(() => server.close());
        const code = async (operation, fields, requestId = randomUUID()) => (await fetch(server.endpoint + CODE_BROWSER_SESSION_PATH + '/' + operation, {
            method: 'POST', headers: { authorization: 'Bearer ' + codeToken, 'content-type': 'application/json' },
            body: JSON.stringify({ requestId, ...fields }) })).json();
        const app = async (operation, fields, appBinding = binding, requestId = randomUUID()) =>
            (await appTool(server.endpoint, { binding: appBinding, browserTool: { operation, requestId, ...fields } })).json();
        const url = fixture.origin + '/a.html';

        // Code holds its two sessions; the app's lane still launches on the same service and Chrome.
        const codeA = await code('launch', { url, timeoutMs: 10_000 });
        const codeB = await code('launch', { url, timeoutMs: 10_000 });
        assert.equal(codeA.ok && codeB.ok, true, JSON.stringify([codeA, codeB]));
        const launchId = randomUUID();
        const launched = await app('launch', { url, timeoutMs: 6000 }, binding, launchId);
        assert.equal(launched.ok, true, JSON.stringify(launched));
        assert.deepEqual([service.active(), service.active('code'), service.active('app'), browser.contexts().length], [3, 2, 1, 4]);
        const snapshotId = randomUUID();
        const snapshot = await app('snapshot', { sessionId: launched.sessionId }, binding, snapshotId);
        assert.deepEqual(snapshot.elements.map(({ kind, label }) => [kind, label]), [['button', 'Mark done']]);
        const clicked = await app('click', { sessionId: launched.sessionId, ref: snapshot.elements[0].ref });
        assert.deepEqual([clicked.ok, clicked.title], [true, 'WS2 fixture A done'], JSON.stringify(clicked));
        assert.equal((await app('snapshot', { sessionId: launched.sessionId })).title, 'WS2 fixture A done');

        // Each entry reaches only its own targets, whatever binding it presents.
        const codeBinding = createHash('sha256').update('EZIL-CODE-BROWSER-OPEN/1\0').update(codeToken).digest('hex');
        const stale = result => [result.ok, result.error, result.stage];
        assert.deepEqual(stale(await code('snapshot', { sessionId: launched.sessionId })), [false, 'browser_session_stale', 'authorization']);
        assert.deepEqual(stale(await app('snapshot', { sessionId: codeA.sessionId }, codeBinding)), [false, 'browser_session_stale', 'authorization']);
        assert.deepEqual(stale(await app('snapshot', { sessionId: launched.sessionId }, 'c'.repeat(64))), [false, 'browser_session_stale', 'authorization']);
        assert.deepEqual(stale(await app('close', { sessionId: codeA.sessionId }, codeBinding)), [false, 'browser_session_stale', 'authorization']);
        // Lane caps: neither entry can take the other's capacity.
        assert.equal((await app('launch', { url, timeoutMs: 6000 })).error, 'browser_busy');
        assert.equal((await code('launch', { url, timeoutMs: 10_000 })).error, 'browser_busy');
        assert.deepEqual(await app('snapshot', { sessionId: launched.sessionId }, binding, snapshotId), snapshot);
        assert.equal((await app('snapshot', { sessionId: launched.sessionId }, 'c'.repeat(64), snapshotId)).error, 'request_conflict');

        // Expiry: a recorded result is never replayed from an expired session, on either entry.
        assert.deepEqual(await app('launch', { url, timeoutMs: 6000 }, binding, launchId), launched);
        clock += 60_001;
        assert.deepEqual(stale(await app('launch', { url, timeoutMs: 6000 }, binding, launchId)), [false, 'browser_session_stale', 'authorization']);
        assert.deepEqual([service.active(), browser.contexts().length], [0, 1]);

        // A recorded Close stays idempotent.
        const again = await app('launch', { url, timeoutMs: 6000 });
        const closeId = randomUUID();
        const closed = await app('close', { sessionId: again.sessionId }, binding, closeId);
        assert.deepEqual(closed, { ok: true, runId: closeId, sessionId: again.sessionId, closed: true });
        assert.deepEqual(await app('close', { sessionId: again.sessionId }, binding, closeId), closed);
        assert.equal(browser.contexts().length, 1);
    } finally {
        await cleanup.run();
    }
});

// Staging, 2026-12-04: an https origin answers over HTTP/2, which has no reason phrase, and the guard handed that empty
// phrase back to Fetch.continueResponse, which Chrome refuses. The document stayed paused: launch read navigation_timeout
// and open_url connection_lost. Here the whole real path runs: CONNECT tunnel, TLS, HTTP/2, and the guard.
httpsFixtureTest('real Chromium: an https HTTP/2 origin through the CONNECT tunnel launches, snapshots, clicks, navigates, opens and closes',
    { timeout: 60_000 }, async () => {
        const seen = [];
        const cleanup = teardown();
        try {
            const other = await httpsOrigin('ws2-other.test', (req, res) => { seen.push('other ' + req.url); res.end('<title>Other</title>'); }, cleanup);
            const fixture = await httpsOrigin('ws2-fixture.test', (req, res) => {
                seen.push(req.httpVersion + ' ' + req.url);
                res.writeHead(200, { 'content-type': 'text/html' });
                res.end(req.url === '/next' ? '<title>Next</title>'
                    : '<title>Secure</title><button type="button" onclick="document.title=\'Clicked\'">Mark done</button><a href="/next">Next page</a>');
            }, cleanup);
            const { browser, surface } = await openChrome(cleanup, trustOnly(fixture, other));
            const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin });
            cleanup.add(() => session.closeAll());
            const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });

            const started = Date.now();
            const launched = await call('launch', { url: fixture.origin + '/', timeoutMs: 10_000 });
            assert.equal(launched.ok, true, JSON.stringify(launched));
            assert.deepEqual([launched.finalUrl, launched.title, launched.httpStatus], [fixture.origin + '/', 'Secure', 200]);
            assert.ok(Date.now() - started < 5000, 'launch did not wait out its timeout');
            assert.equal(seen[0], '2.0 /', 'the document arrived over HTTP/2 through the tunnel');
            assert.ok(seen.every(line => line.startsWith('2.0 /')), JSON.stringify(seen));
            const snapshot = await call('snapshot', { sessionId: launched.sessionId });
            assert.deepEqual(snapshot.elements.map(({ kind, label }) => [kind, label]), [['button', 'Mark done'], ['link', 'Next page']]);
            const clicked = await call('click', { sessionId: launched.sessionId, ref: snapshot.elements[0].ref });
            assert.equal(clicked.title, 'Clicked', JSON.stringify(clicked));
            const next = await call('navigate', { sessionId: launched.sessionId, url: fixture.origin + '/next', timeoutMs: 10_000 });
            assert.equal(next.title, 'Next', JSON.stringify(next));
            assert.equal((await call('navigate', { sessionId: launched.sessionId, url: other.origin + '/', timeoutMs: 10_000 })).error, 'destination_denied');
            assert.equal((await call('close', { sessionId: launched.sessionId })).closed, true);

            const open = createMcpBrowserOpen(surface, { allowedOrigins: fixture.origin });
            const opened = await open({ binding, requestId: randomUUID(), url: fixture.origin + '/next', timeoutMs: 10_000 });
            assert.equal(opened.ok, true, JSON.stringify(opened));
            assert.equal(opened.title, 'Next');
            assert.equal((await open({ binding, requestId: randomUUID(), url: other.origin + '/', timeoutMs: 10_000 })).error, 'destination_denied');
            assert.ok(seen.every(line => !line.startsWith('other ')), 'the other origin was never reached');
            assert.equal(browser.contexts().length, 1);
        } finally {
            await cleanup.run();
        }
    });

// Opt-in, live network: a real public https origin through the CONNECT tunnel (e.g. EZIL_TEST_HTTPS_ORIGIN=https://example.com).
const HTTPS_ORIGIN = CHROME && process.env.EZIL_TEST_HTTPS_ORIGIN;
const liveHttpsTest = (name, options, fn) => HTTPS_ORIGIN ? test(name, options, fn) : test.skip(name, fn);
liveHttpsTest('real Chromium: a live https origin through the CONNECT tunnel launches, snapshots and closes', { timeout: 60_000 }, async () => {
    const cleanup = teardown();
    try {
        const { browser, surface } = await openChrome(cleanup);
        const session = createMcpBrowserSession(surface, { allowedOrigins: HTTPS_ORIGIN });
        cleanup.add(() => session.closeAll());
        const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });
        const launched = await call('launch', { url: HTTPS_ORIGIN + '/', timeoutMs: 15_000 });
        assert.equal(launched.ok, true, JSON.stringify(launched));
        assert.equal(launched.finalUrl, HTTPS_ORIGIN + '/');
        assert.equal((await call('snapshot', { sessionId: launched.sessionId })).ok, true);
        assert.equal((await call('close', { sessionId: launched.sessionId })).closed, true);
        const open = createMcpBrowserOpen(surface, { allowedOrigins: HTTPS_ORIGIN });
        assert.equal((await open({ binding, requestId: randomUUID(), url: HTTPS_ORIGIN + '/', timeoutMs: 15_000 })).ok, true);
        assert.equal(browser.contexts().length, 1);
    } finally {
        await cleanup.run();
    }
});

chromeTest('real Chromium: a stuck operation is bounded, Close never waits, the record cap never blocks Close, launches reserve capacity',
    { timeout: 90_000 }, async () => {
        const cleanup = teardown();
        try {
            const fixture = await listen((req, res) => {
                res.writeHead(200, { 'content-type': 'text/html' });
                // A page whose script never yields: anything evaluated in it waits forever.
                if (req.url.startsWith('/stuck')) return res.end('<title>Stuck</title><script>setTimeout(() => { for (;;) {} }, 50)</script>');
                res.end('<title>Fine</title><button type="button">Go</button>');
            }, cleanup);
            const { browser, surface } = await openChrome(cleanup);
            const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin, opMs: 1500 });
            cleanup.add(() => session.closeAll());
            const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });
            // Three launches at once against a capacity of two: exactly two sessions, one busy refusal.
            const launches = await Promise.all([1, 2, 3].map(() => call('launch', { url: fixture.origin + '/fine', timeoutMs: 10_000 })));
            assert.deepEqual(launches.map(l => l.ok ? 'ok' : l.error).sort(), ['browser_busy', 'ok', 'ok']);
            assert.equal(session.active(), 2);
            assert.equal(session.launching(), 0);
            assert.equal(browser.contexts().length, 3);
            const [a, b] = launches.filter(l => l.ok);

            // A snapshot on a page that never yields: Close is immediate, the snapshot ends, the context is gone.
            assert.equal((await call('navigate', { sessionId: a.sessionId, url: fixture.origin + '/stuck', timeoutMs: 5000 })).ok, true);
            await delay(200);
            const started = Date.now();
            const stuck = call('snapshot', { sessionId: a.sessionId });
            await delay(100);
            assert.equal((await call('snapshot', { sessionId: a.sessionId })).error, 'browser_busy');
            const closed = await call('close', { sessionId: a.sessionId });
            assert.equal(closed.closed, true, JSON.stringify(closed));
            assert.ok(Date.now() - started < 1500, 'Close did not wait for the operation');
            assert.equal((await stuck).ok, false);
            assert.equal(browser.contexts().length, 2);

            // Without a Close, the same stuck operation is bounded and ends its session.
            assert.equal((await call('navigate', { sessionId: b.sessionId, url: fixture.origin + '/stuck', timeoutMs: 5000 })).ok, true);
            await delay(200);
            const bounded = await call('snapshot', { sessionId: b.sessionId });
            assert.equal(bounded.error, 'connection_lost');
            assert.equal(session.active(), 0);
            assert.equal(browser.contexts().length, 1);

            // With every request record in use, the owner's Close still runs.
            const c = await call('launch', { url: fixture.origin + '/fine', timeoutMs: 10_000 });
            for (let i = 0; i < 130; i++) await call('snapshot', { sessionId: 'Z'.repeat(22) });
            assert.equal((await call('snapshot', { sessionId: c.sessionId })).error, 'browser_unavailable');
            assert.equal((await call('close', { sessionId: c.sessionId })).closed, true);
            assert.equal(browser.contexts().length, 1);
        } finally {
            await cleanup.run();
        }
    });
