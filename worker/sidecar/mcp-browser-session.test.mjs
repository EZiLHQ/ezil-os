// CI runs this through the worker's `bun test`, whose node:test shim breaks a file loaded after another node:test file
// ("test() inside another test()"), and installs no sidecar dependencies; the sidecar itself ships on node.
const NODE = typeof Bun === 'undefined';
const { test } = NODE ? await import('node:test') : await import('bun:test');
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserSessionInput, CODE_BROWSER_SESSION_PATH, createMcpBrowserSession } from './mcp-browser-session.mjs';
import { createSidecarServer } from './server.mjs';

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
async function openChrome () {
    const { BrowserSurface } = await import('./browser.mjs');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-code-session-'));
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    async function close () {
        if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
        await rm(profile, { recursive: true, force: true });
    }
    try {
        let port;
        for (let i = 0; i < 80 && !port; i++) {
            try { port = Number.parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 10); }
            catch { await delay(100); }
        }
        assert.ok(port);
        const surface = new BrowserSurface('http://127.0.0.1:' + port);
        return { surface, browser: await surface.connect(), close };
    } catch (error) { await close(); throw error; }
}

async function listen (handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

chromeTest('real Chromium: launch an isolated session, snapshot, click, refuse redirects and other owners, close with cleanup', { timeout: 60_000 }, async () => {
    const elsewhere = { hits: 0 };
    const other = await listen((req, res) => { elsewhere.hits += 1; res.end('<title>Other</title>'); });
    const fixture = await listen((req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/redirect') return res.writeHead(302, { location: other.origin + '/landing' }).end();
        res.writeHead(200, { 'content-type': 'text/html' });
        if (url.pathname === '/next') return res.end('<title>Next</title><p>Second page</p>');
        res.end('<title>Fixture</title><p id="state">' + (req.headers.cookie ? 'cookie seen' : 'no cookie') + '</p>'
            + '<button type="button" onclick="document.title=\'Clicked\'">Mark done</button>'
            + '<a href="/next?q=private#frag">Next page</a>');
    });
    const { browser, surface, close } = await openChrome();
    let clock = Date.now();
    const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin, now: () => clock });
    const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });
    try {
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
        await session.closeAll();
        await close();
        fixture.server.close();
        other.server.close();
    }
});

chromeTest('real Chromium: a stuck operation is bounded, Close never waits, the record cap never blocks Close, launches reserve capacity',
    { timeout: 90_000 }, async () => {
        const fixture = await listen((req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            // A page whose script never yields: anything evaluated in it waits forever.
            if (req.url.startsWith('/stuck')) return res.end('<title>Stuck</title><script>setTimeout(() => { for (;;) {} }, 50)</script>');
            res.end('<title>Fine</title><button type="button">Go</button>');
        });
        const { browser, surface, close } = await openChrome();
        const session = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin, opMs: 1500 });
        const call = (operation, fields) => session(operation, { binding, requestId: randomUUID(), ...fields });
        try {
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
            await session.closeAll();
            await close();
            fixture.server.close();
        }
    });
