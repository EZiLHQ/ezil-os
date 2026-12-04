// CI runs this through the worker's `bun test`, whose node:test shim breaks a file loaded after another node:test file
// ("test() inside another test()"), and installs no sidecar dependencies; the sidecar itself ships on node.
const NODE = typeof Bun === 'undefined';
const { test } = NODE ? await import('node:test') : await import('bun:test');
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpObservation, OBSERVE_PATH } from './mcp-observation.mjs';
import { createSidecarServer } from './server.mjs';

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
}

/** Real Chromium on node only: the image runs the sidecar with node, and Playwright's connectOverCDP never completes under Bun. */
const CHROME = NODE && process.env.EZIL_TEST_CHROMIUM;
const chromeTest = (name, options, fn) => CHROME ? test(name, options, fn) : test.skip(name, fn);
chromeTest('real CDP observes one owned fixture page without exposing form values or acting on it', {}, async () => {
    const { BrowserSurface } = await import('./browser.mjs');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-browser-observe-'));
    const chrome = spawn(CHROME, [
        '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--no-first-run',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: 'ignore' });
    let writes = 0;
    const target = createServer((request, response) => {
        if (request.method === 'POST') writes += 1;
        response.setHeader('content-type', 'text/html');
        response.end('<main><h1>Profile Builder fixture</h1><form method="POST"><input aria-label="Profile name" name="name"><input type="password" name="password" value="secret-fixture-only"><button>Save sample</button></form></main>');
    });
    let sidecar;
    try {
        let port;
        for (let attempt = 0; attempt < 60 && !port; ++attempt) {
            try { port = parseInt(await readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 10); }
            catch { await delay(100); }
        }
        assert.ok(port, 'disposable local Chrome announced a debugging port');
        const surface = new BrowserSurface('http://127.0.0.1:' + port);
        const browser = await surface.connect();
        const [page] = browser.contexts()[0].pages();
        const origin = await listen(target);
        await page.goto(origin + '/builder/profile-builder');
        const observe = createMcpObservation(surface, { origin });
        sidecar = createSidecarServer(surface, { observe });
        const url = await listen(sidecar) + OBSERVE_PATH;
        const binding = 'a'.repeat(64);
        const send = async body => (await fetch(url, {
            method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
        })).json();
        const first = await send({ binding });
        assert.deepEqual(Object.keys(first).sort(), [
            'browserSessionId', 'expiresAt', 'observed', 'ok', 'profileHeadingVisible', 'universeIdentity',
        ]);
        assert.equal(first.observed, 'profile_builder');
        assert.equal(first.profileHeadingVisible, true);
        assert.equal(first.universeIdentity, 'unverified');
        assert.doesNotMatch(JSON.stringify(first), /secret-fixture-only|127\.0\.0\.1|Profile Builder fixture/);
        const resume = { binding, browserSessionId: first.browserSessionId };
        assert.deepEqual(await send(resume), first);
        assert.deepEqual(await send({ ...resume, binding: 'b'.repeat(64) }), { ok: false, error: 'browser_session_stale' });
        assert.deepEqual(await send({ ...resume, selector: 'input' }), { ok: false, error: 'browser_invalid_request' });
        assert.equal(writes, 0, 'observation does not submit');
        // Fixture creation uses the local browser directly, never the observation API.
        await page.getByLabel('Profile name').fill('Local synthetic builder');
        await page.getByRole('button', { name: 'Save sample' }).click();
        await page.waitForLoadState('domcontentloaded');
        assert.equal(writes, 1);
        assert.deepEqual(await send(resume), { ok: false, error: 'browser_session_stale' });
        await page.goto(origin + '/auth/ezil-id/login?secret=synthetic-boundary-value');
        const handoff = await send({ binding });
        assert.equal(handoff.observed, 'interactive_sign_in_required');
        assert.equal(handoff.profileHeadingVisible, false);
        assert.doesNotMatch(JSON.stringify(handoff), /synthetic-boundary-value|secret-fixture-only/);
        await page.goto(origin + '/?role=builder&redirect=http%3A%2F%2Fexample.invalid%2Fignored');
        const builderHandoff = await send({ binding });
        assert.equal(builderHandoff.observed, 'interactive_sign_in_required');
        assert.doesNotMatch(JSON.stringify(builderHandoff), /example.invalid|redirect/);
        await page.goto(origin + '/?role=builder&role=client');
        assert.deepEqual(await send({ binding }), { ok: false, error: 'browser_page_unavailable' });
        await page.goto('about:blank');
        assert.deepEqual(await send({ binding }), { ok: false, error: 'browser_page_unavailable' });
        assert.equal(writes, 1);
    } finally {
        sidecar?.close();
        target.close();
        if (chrome.exitCode === null) {
            const exited = once(chrome, 'exit');
            chrome.kill('SIGTERM');
            await exited;
        }
        await rm(profile, { recursive: true, force: true });
    }
});

chromeTest('a worker-authorized fixed opener delivers and retains only its own visible Profile Builder or sign-in tab', {}, async () => {
    const { chromium } = await import('playwright-core');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-profile-tab-'));
    const context = await chromium.launchPersistentContext(profile, {
        executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    let mode = 'profile';
    let visits = 0;
    let externalVisits = 0;
    const external = createServer((_request, response) => { externalVisits++; response.end('external'); });
    const elsewhere = await listen(external);
    const target = createServer((request, response) => {
        if (request.url === '/builder/profile-builder') {
            visits++;
            if (mode === 'signin' || mode === 'external') {
                response.writeHead(302, { location: mode === 'signin' ? '/?role=builder&redirect=synthetic-private' : elsewhere });
                return response.end();
            }
        }
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<div class="dashboard-header__left"><h6 class="title">Profile Builder</h6></div><div id="profileBuilderLayout"><form id="builderForm"><input value="synthetic-private"></form></div>');
    });
    const origin = await listen(target);
    const surface = { connect: async () => ({ contexts: () => [context] }) };
    let time = Date.now();
    const observe = createMcpObservation(surface, { origin, now: () => time });
    const token = 't'.repeat(43);
    const sidecar = createSidecarServer(surface, { observe, workerBrowserOpenToken: token, workerBrowserControl: false, profileBuilderOpen: true });
    const endpoint = await listen(sidecar) + OBSERVE_PATH;
    const binding = 'a'.repeat(64);
    const otherBinding = 'b'.repeat(64);
    const open = (requestId = crypto.randomUUID()) => ({ binding, requestId, action: { kind: 'open_profile_builder' } });
    const send = (input, auth = token) => fetch(endpoint, { method: 'POST', headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + auth,
    }, body: JSON.stringify(input) }).then(response => response.json());
    try {
        const original = context.pages()[0];
        await original.goto(origin + '/unrelated');
        const request = open();
        assert.equal((await send(request, 'wrong')).ok, false);
        assert.equal((await send({ ...request, action: { ...request.action, url: elsewhere } })).ok, false);
        const [first, overlapping] = await Promise.all([send(request), send(request)]);
        const result = first.ok ? first : overlapping;
        assert.ok(result.ok, JSON.stringify([first, overlapping]));
        assert.ok([first, overlapping].every(out => out.ok || out.error === 'browser_action_pending'));
        assert.equal(context.pages().length, 2);
        assert.equal(original.url(), origin + '/unrelated');
        assert.equal(result.observed, 'profile_builder');
        assert.equal(result.profileHeadingVisible, true);
        assert.doesNotMatch(JSON.stringify(result), /synthetic-private|127\.0\.0\.1/);
        assert.deepEqual(await send(request), result);
        assert.deepEqual(await send({ ...request, binding: otherBinding }), { ok: false, error: 'browser_session_stale' });
        assert.equal((await send(open())).browserSessionId, result.browserSessionId);
        assert.equal(visits, 1);
        const bound = { binding, browserSessionId: result.browserSessionId };
        assert.deepEqual(await send(bound), result);
        assert.deepEqual(await send({ ...bound, binding: otherBinding }), { ok: false, error: 'browser_session_stale' });
        time += 120_001;
        assert.deepEqual(await send(bound), { ok: false, error: 'browser_session_stale' });
        const fresh = await send(open());
        assert.notEqual(fresh.browserSessionId, result.browserSessionId);
        assert.equal(context.pages().length, 2);
        assert.equal(visits, 1);
        const firstTab = context.pages().find(page => page !== original);
        // The owner navigated away. Never replace or navigate that other page.
        await firstTab.goto(origin + '/owner-work');
        assert.equal((await send({ binding, browserSessionId: fresh.browserSessionId })).error, 'browser_session_stale');
        mode = 'signin';
        const signin = await send(open());
        assert.equal(signin.observed, 'interactive_sign_in_required');
        assert.equal(signin.profileHeadingVisible, false);
        assert.doesNotMatch(JSON.stringify(signin), /redirect|synthetic-private/);
        assert.equal(firstTab.url(), origin + '/owner-work');
        assert.equal(original.url(), origin + '/unrelated');
        assert.equal(context.pages().length, 3);
        await context.pages().find(page => page !== firstTab && page !== original).close();
        mode = 'external';
        assert.equal((await send(open())).ok, false);
        assert.equal(externalVisits, 0);
    } finally {
        sidecar.close(); target.close(); external.close();
        await context.close();
        await rm(profile, { recursive: true, force: true });
    }
});

test('public click, type and capture need the worker capability and leave the sidecar only in their closed shapes', async () => {
    const token = 'k'.repeat(43);
    const calls = [];
    let answer = () => ({ ok: false, error: 'browser_unavailable' });
    const observe = async input => { calls.push(input); return answer(input); };
    const options = { observe, browserOpen: async () => ({ ok: false }), workerBrowserOpenToken: token, workerBrowserControl: false };
    const sidecar = createSidecarServer({ allSecrets: async () => { throw new Error('public replies never collect secrets'); } },
        { ...options, profileBuilderOpen: true });
    const closed = createSidecarServer({}, { ...options, profileBuilderOpen: false });
    const endpoint = await listen(sidecar) + OBSERVE_PATH;
    const closedEndpoint = await listen(closed) + OBSERVE_PATH;
    const binding = 'a'.repeat(64);
    const browserSessionId = 'S'.repeat(43);
    const click = { binding, browserSessionId, requestId: crypto.randomUUID(), action: { kind: 'click_public_element', ref: 'e1' } };
    const type = { ...click, action: { kind: 'type_public_element', ref: 'e2', text: 'docs search' } };
    const capture = { binding, browserSessionId, action: { kind: 'capture_public_page' } };
    const send = async (input, auth = token, url = endpoint) => {
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
            ...(auth && { authorization: 'Bearer ' + auth }) }, body: JSON.stringify(input) });
        return { status: response.status, body: await response.json() };
    };
    const page = { ok: true, observed: 'public_page', browserSessionId: 'R'.repeat(43), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        url: 'https://example.org/docs', title: 'Docs', text: 'Visible docs' };
    const elements = [{ ref: 'e1', kind: 'link', label: 'Guide' }, { ref: 'e2', kind: 'text_input', label: 'Search docs' }];
    const image = { mime: 'image/jpeg', data: '/9j/2Q==' };
    try {
        for (const input of [click, type, capture]) {
            assert.deepEqual(await send(input, null), { status: 401, body: { ok: false, error: 'browser_unavailable' } });
            assert.deepEqual(await send(input, 'x'.repeat(43)), { status: 401, body: { ok: false, error: 'browser_unavailable' } });
            assert.deepEqual(await send(input, token, closedEndpoint), { status: 401, body: { ok: false, error: 'browser_unavailable' } });
        }
        assert.equal(calls.length, 0);
        answer = () => ({ ...page, elements: elements.map(item => ({ ...item, href: 'https://example.org/guide' })), image, query: 'q=docs' });
        for (const input of [click, type]) {
            assert.deepEqual(await send(input), { status: 200, body: { ...page, elements } });
            assert.deepEqual(calls.at(-1), input);
        }
        answer = () => ({ ...page, browserSessionId, image, text: 'Visible docs', elements });
        const { text: _text, ...shot } = { ...page, browserSessionId, image };
        assert.deepEqual(await send(capture), { status: 200, body: shot });
        assert.deepEqual(calls.at(-1), capture);
        answer = () => ({ ...page, elements });
        assert.deepEqual((await send(capture)).body, { ok: false, error: 'browser_unavailable' });
        answer = () => ({ ...page, image });
        assert.deepEqual((await send(click)).body, { ok: false, error: 'browser_unavailable' });
        for (const error of ['browser_element_unavailable', 'browser_action_unavailable', 'browser_session_stale']) {
            answer = () => ({ ok: false, error, detail: '/private/path' });
            assert.deepEqual((await send(type)).body, { ok: false, error });
        }
        answer = () => ({ ok: false, error: 'private_failure' });
        assert.deepEqual((await send(capture)).body, { ok: false, error: 'browser_unavailable' });
    } finally { sidecar.close(); closed.close(); }
});

test('the observer routes the public element actions to the isolated public tab, never the desktop tab', async () => {
    let connects = 0;
    const observe = createMcpObservation({ connect: async () => { connects++; throw new Error('offline'); } });
    const binding = 'b'.repeat(64);
    const browserSessionId = 'Q'.repeat(43);
    const requestId = crypto.randomUUID();
    for (const action of [{ kind: 'click_public_element', ref: 'e3' }, { kind: 'type_public_element', ref: 'e3', text: 'query' }]) {
        // An unknown public handle is stale before any browser work; the desktop tab session would refuse the shape instead.
        assert.deepEqual(await observe({ binding, browserSessionId, requestId, action }), { ok: false, error: 'browser_session_stale' });
    }
    assert.deepEqual(await observe({ binding, browserSessionId, action: { kind: 'capture_public_page' } }), { ok: false, error: 'browser_session_stale' });
    assert.deepEqual(await observe({ binding, browserSessionId, requestId, action: { kind: 'capture_public_page' } }),
        { ok: false, error: 'browser_invalid_request' });
    assert.equal(connects, 0);
});
