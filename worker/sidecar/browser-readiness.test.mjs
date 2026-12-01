import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OBSERVE_PATH } from './mcp-observation.mjs';
import { createSidecarServer } from './server.mjs';
import { isReadinessProbe, probeBrowserReadiness, READINESS_KIND } from './browser-readiness.mjs';

const token = 'A'.repeat(43);
const binding = 'b'.repeat(64);
const probe = { binding, action: { kind: READINESS_KIND } };

async function listen (server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port + OBSERVE_PATH;
}

/** A surface whose only callable parts are the CDP link: any page read or secret scan fails the test. */
function surface (connect) {
    let connected = false;
    const calls = { connect: 0 };
    return {
        calls,
        isConnected: () => connected,
        connect: async () => { calls.connect++; await connect(); connected = true; },
        allSecrets: async () => { throw new Error('a readiness reply never collects secrets'); },
        activePage: async () => { throw new Error('a readiness probe never reads a page'); },
    };
}

const neverObserve = async () => { throw new Error('a readiness probe never reaches the observer'); };

async function post (url, body, auth = token) {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(auth && { authorization: 'Bearer ' + auth }) } });
    return { status: response.status, body: await response.json() };
}

test('answers browser_ready only after a live CDP connect, with nothing but closed fields', async () => {
    const fake = surface(async () => {});
    const server = createSidecarServer(fake, { observe: neverObserve, workerBrowserOpenToken: token, workerBrowserControl: false,
        profileBuilderOpen: true });
    try {
        assert.deepEqual(await post(await listen(server), probe), { status: 200, body: { ok: true, observed: 'browser_ready' } });
        assert.equal(fake.calls.connect, 1);
    } finally { server.close(); }
});

test('a Chrome that is not reachable yet reads browser_not_ready, and a later probe sees it come up', async () => {
    let up = false;
    const fake = surface(async () => { if (!up) throw new Error('ECONNREFUSED 127.0.0.1:9222 private detail'); });
    const server = createSidecarServer(fake, { observe: neverObserve, workerBrowserOpenToken: token, profileBuilderOpen: true });
    try {
        const url = await listen(server);
        const first = await post(url, probe);
        assert.deepEqual(first, { status: 200, body: { ok: false, error: 'browser_not_ready' } });
        up = true;
        assert.deepEqual((await post(url, probe)).body, { ok: true, observed: 'browser_ready' });
    } finally { server.close(); }
});

test('a hung connect is bounded and never reported as ready', async () => {
    const fake = surface(() => new Promise(() => {}));
    const started = Date.now();
    assert.deepEqual(await probeBrowserReadiness(fake, 50), { ok: false, error: 'browser_not_ready' });
    assert.ok(Date.now() - started < 1_000);
});

test('requires the Profile Builder switch and the boot capability; the generic control switch is not enough', async () => {
    const cases = [
        [{ profileBuilderOpen: false, workerBrowserControl: true }, token],
        [{ profileBuilderOpen: true }, null],
        [{ profileBuilderOpen: true }, 'B'.repeat(43)],
        [{ profileBuilderOpen: true, workerBrowserOpenToken: undefined }, token],
    ];
    for (const [options, auth] of cases) {
        const fake = surface(async () => {});
        const server = createSidecarServer(fake, { observe: neverObserve, workerBrowserOpenToken: token, ...options });
        try {
            assert.deepEqual(await post(await listen(server), probe, auth), { status: 401, body: { ok: false, error: 'browser_unavailable' } });
            assert.equal(fake.calls.connect, 0);
        } finally { server.close(); }
    }
});

const CHROME = process.env.EZIL_TEST_CHROMIUM;
test('real CDP: not ready before Chrome listens, ready once it does, no tab opened, not ready after it exits', { skip: !CHROME }, async () => {
    const { BrowserSurface } = await import('./browser.mjs');
    const free = createServer();
    free.listen(0, '127.0.0.1');
    await once(free, 'listening');
    const port = free.address().port;
    await new Promise(resolve => free.close(resolve));
    const real = new BrowserSurface('http://127.0.0.1:' + port);
    const server = createSidecarServer(real, { observe: neverObserve, workerBrowserOpenToken: token, profileBuilderOpen: true });
    const profile = await mkdtemp(join(tmpdir(), 'ezil-browser-ready-'));
    let chrome;
    try {
        const url = await listen(server);
        assert.deepEqual((await post(url, probe)).body, { ok: false, error: 'browser_not_ready' });
        chrome = spawn(CHROME, [
            '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
            '--disable-component-update', '--disable-sync', '--no-first-run',
            '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port,
            '--user-data-dir=' + profile, 'about:blank',
        ], { stdio: 'ignore' });
        let ready;
        for (let attempt = 0; attempt < 40 && ready?.ok !== true; ++attempt) {
            ready = (await post(url, probe)).body;
            if (ready.ok !== true) await delay(250);
        }
        assert.deepEqual(ready, { ok: true, observed: 'browser_ready' });
        const pages = () => real.browser.contexts().reduce((count, context) => count + context.pages().length, 0);
        const before = pages();
        assert.deepEqual((await post(url, probe)).body, { ok: true, observed: 'browser_ready' });
        assert.equal(pages(), before);
        chrome.kill('SIGKILL');
        await once(chrome, 'exit');
        chrome = undefined;
        let gone;
        for (let attempt = 0; attempt < 20 && gone?.ok !== false; ++attempt) {
            gone = (await post(url, probe)).body;
            if (gone.ok !== false) await delay(100);
        }
        assert.deepEqual(gone, { ok: false, error: 'browser_not_ready' });
    } finally {
        chrome?.kill('SIGKILL');
        server.close();
        await rm(profile, { recursive: true, force: true });
    }
});

test('only the fixed body is a probe: extra fields, URLs or sessions are refused before any connect', async () => {
    const bodies = [
        { action: { kind: READINESS_KIND } },
        { binding: 'B'.repeat(64), action: { kind: READINESS_KIND } },
        { binding, action: { kind: READINESS_KIND, url: 'https://example.org/' } },
        { binding, action: { kind: READINESS_KIND }, browserSessionId: 'a'.repeat(43) },
        { binding, action: { kind: READINESS_KIND }, requestId: '33333333-3333-4333-8333-333333333333' },
    ];
    for (const body of bodies) assert.equal(isReadinessProbe(body), false);
    assert.equal(isReadinessProbe(probe), true);
    const fake = surface(async () => {});
    const server = createSidecarServer(fake, { observe: neverObserve, workerBrowserOpenToken: token, profileBuilderOpen: true });
    try {
        const url = await listen(server);
        for (const body of bodies) {
            assert.deepEqual(await post(url, body), { status: 200, body: { ok: false, error: 'browser_invalid_request' } });
        }
        assert.equal(fake.calls.connect, 0);
    } finally { server.close(); }
});
