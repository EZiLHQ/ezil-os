import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { publicWebAddress, publicWebUrl, publicWebPeer, createPublicWebProxy } from './public-web-egress.mjs';
import { createPublicWebTabs, publicWebPayload } from './public-web-tab.mjs';

test('all DNS answers must be public and the actual selected peer is the checked numeric address', async () => {
    for (const ip of ['0.1.1.1', '10.0.1.2', '100.64.0.3', '127.0.0.1', '169.254.169.254', '172.31.9.1', '192.168.0.9',
        '198.18.0.1', '192.0.0.170', '224.0.0.251', '255.255.255.255', '::1', 'fc00::1', 'fe80::1',
        '::ffff:127.0.0.1', '64:ff9b::c0a8:1', '2002:c0a8:0001::', '2001:db8::1']) assert.equal(publicWebAddress(ip), false, ip);
    for (const ip of ['93.184.216.34', '2606:4700:4700::1111']) assert.equal(publicWebAddress(ip), true);
    await assert.rejects(publicWebPeer('example.org', async () => [{ address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }]));
    const calls = [];
    assert.equal(await publicWebPeer('example.org', async host => {
        calls.push(host); return [{ address: '93.184.216.34', family: 4 }];
    }), '93.184.216.34');
    assert.deepEqual(calls, ['example.org']);
    for (const url of ['http://0x7f000001', 'http://127.1/', 'http://[::ffff:7f00:1]', 'http://169.254.169.254/',
        'file:///etc/hosts', 'https://localhost', 'http://foo.localhost', 'http://stage.ezil.work',
        'https://account@example.com', 'https://@example.com', 'https://example.org:444', 'http://metadata.google.internal']) assert.equal(publicWebUrl(url), null, url);
    assert.equal(publicWebUrl('http://www.example.org:80/search?q=docs').hostname, 'www.example.org');
    assert.equal(publicWebUrl('https://www.example.org/docs#links').protocol, 'https:');
});

test('a private DNS destination is refused by the actual browser egress listener', async () => {
    const proxy = await createPublicWebProxy(host => publicWebPeer(host, async () => [{ address: '127.0.0.1', family: 4 }]));
    try {
        const { request } = await import('node:http');
        for (const [method, path] of [['GET', 'http://public.example.org/private'], ['CONNECT', 'public.example.org:443']]) {
            const status = await new Promise((resolve, reject) => {
                const req = request(proxy.url, { method, path });
                req.on('response', res => { res.resume(); resolve(res.statusCode); });
                req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
                req.on('error', reject); req.end();
            });
            assert.equal(status, 403);
        }
    } finally { proxy.close(); }
});

test('public projection rejects private URL/overlong content and strips unknown fields', () => {
    const sample = { ok: true, url: 'https://example.org/', observed: 'public_page', browserSessionId: 'A'.repeat(43),
        expiresAt: new Date().toISOString(), title: 'Example', text: 'Visible text' };
    assert.deepEqual(publicWebPayload({ ...sample, headers: ['secret'] }), sample);
    for (const changed of [{ url: 'https://example.org/path?key=secret' }, { text: 't'.repeat(601) },
        { observed: 'profile_builder' }, { url: 'http://localhost/' }]) assert.equal(publicWebPayload({ ...sample, ...changed }).ok, false);
});

const CHROME = process.env.EZIL_TEST_CHROMIUM;
async function openChrome (testFlags = []) {
    const { BrowserSurface } = await import('./browser.mjs');
    const profile = await mkdtemp(join(tmpdir(), 'ezil-public-web-'));
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, ...testFlags, 'about:blank'], { stdio: 'ignore' });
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

test('real Chromium retains an isolated public tab, follows redirects and reads only that tab across URLs', { skip: !CHROME }, async () => {
    // Chrome's HTTPS-first mode blocks cleartext navigations to these synthetic origins. Only
    // this test's local HTTP responder serves them. The live public egress test uses stock Chrome.
    const { browser, surface, close } = await openChrome([
        '--unsafely-treat-insecure-origin-as-secure=http://first.example.org,http://second.example.org',
    ]);
    // Only the disposable fixture's HTTP responses are synthesized; navigation, isolation and observations run in Chromium.
    const proxy = createServer((req, res) => {
        const url = new URL(req.url);
        if (!publicWebUrl(url.href)) return res.writeHead(403).end();
        if (url.pathname === '/go') return res.writeHead(302, { location: 'http://second.example.org/docs?q=secret#frag' }).end();
        if (url.pathname === '/blocked') return res.writeHead(302, { location: 'http://127.0.0.1/internal' }).end();
        const title = url.host === 'second.example.org' ? 'Second' : 'First';
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>' + title + '</title><h1>Visible ' + title + '</h1><form><input value="private"><textarea>sensitive</textarea></form><div hidden>hidden value</div><script>document.title="ran page script"</script>');
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    try {
        const [owned] = browser.contexts()[0].pages();
        await owned.setContent('<title>Other owner tab</title>');
        let clock = Date.now();
        const open = createPublicWebTabs(surface, {
            now: () => clock,
            makeProxy: async () => ({ url: 'http://127.0.0.1:' + proxy.address().port, close () {} }),
        });
        const binding = 'a'.repeat(64);
        const navigate = (url, handle, requestId = randomUUID()) => ({ binding, requestId,
            ...(handle && { browserSessionId: handle }), action: { kind: 'open_public_url', url } });
        const run = input => open(input, Date.now() + 6500);
        const firstInput = navigate('http://first.example.org/first');
        const first = await run(firstInput);
        assert.equal(first.ok, true, JSON.stringify(first)); assert.equal(first.title, 'First');
        assert.equal(first.text, 'Visible First'); assert.equal(first.url, 'http://first.example.org/first');
        assert.deepEqual(await run(firstInput), first);
        assert.equal(browser.contexts().length, 2);
        const second = await run(navigate('http://first.example.org/go', first.browserSessionId));
        assert.equal(second.ok, true, JSON.stringify(second)); assert.equal(second.title, 'Second');
        assert.equal(second.url, 'http://second.example.org/docs'); assert.equal(second.text, 'Visible Second');
        assert.equal(browser.contexts().length, 2); assert.equal(await owned.title(), 'Other owner tab');
        const read = id => ({ binding, browserSessionId: id, action: { kind: 'read_public_page' } });
        assert.deepEqual(await run(read(second.browserSessionId)), second);
        assert.equal((await run(read(first.browserSessionId))).error, 'browser_session_stale');
        assert.equal((await run({ ...read(second.browserSessionId), binding: 'b'.repeat(64) })).error, 'browser_session_stale');
        assert.equal((await run(navigate('http://first.example.org/blocked', second.browserSessionId))).ok, false);
        assert.equal((await run(read(second.browserSessionId))).ok, false);
        assert.equal(await owned.title(), 'Other owner tab');
        // Successful requests without a prior handle allocate separate leases. After expiry
        // those contexts must free up the four available slots even if nobody reads them again.
        const leases = [];
        for (let i = 0; i < 4; i++) {
            const lease = await run(navigate('http://first.example.org/fresh'));
            assert.equal(lease.ok, true);
            leases.push(lease.browserSessionId);
        }
        assert.equal(browser.contexts().length, 5);
        assert.equal((await run(navigate('http://first.example.org/at-capacity'))).ok, false);
        clock += 120_001;
        assert.equal((await run(navigate('http://first.example.org/new'))).ok, true);
        assert.equal(browser.contexts().length, 2);
        for (const lease of leases) assert.equal((await run(read(lease))).error, 'browser_session_stale');
        assert.equal(await owned.title(), 'Other owner tab');
    } finally { await close(); proxy.closeAllConnections(); proxy.close(); }
});

test('live public websites open in Chromium through pinned public egress and share the requested owner tab', {
    skip: !CHROME || process.env.EZIL_TEST_PUBLIC_WEB !== '1',
}, async () => {
    const { browser, surface, close } = await openChrome();
    try {
        const run = createPublicWebTabs(surface);
        const binding = 'd'.repeat(64);
        const first = await run({ binding, requestId: randomUUID(), action: {
            kind: 'open_public_url', url: 'https://example.com/',
        } }, Date.now() + 8000);
        assert.equal(first.ok, true, JSON.stringify(first));
        assert.match(first.title, /Example Domain/i);
        assert.match(first.text, /example|documentation/i);
        const second = await run({ binding, browserSessionId: first.browserSessionId, requestId: randomUUID(), action: {
            kind: 'open_public_url', url: 'https://www.iana.org/domains/reserved',
        } }, Date.now() + 8000);
        assert.equal(second.ok, true, JSON.stringify(second));
        assert.match(second.title + ' ' + second.text, /IANA|IANA-managed Reserved Domains|example domains|reserved domains/i);
        assert.equal(browser.contexts().length, 2); assert.equal(browser.contexts()[1].pages().length, 1);
        assert.deepEqual(await run({ binding, browserSessionId: second.browserSessionId,
            action: { kind: 'read_public_page' } }, Date.now() + 8000), second);
    } finally { await close(); }
});
