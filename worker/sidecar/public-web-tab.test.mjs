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
        expiresAt: new Date().toISOString(), title: 'Example', text: 'Visible text', elements: [] };
    assert.deepEqual(publicWebPayload({ ...sample, headers: ['secret'] }), sample);
    for (const changed of [{ url: 'https://example.org/path?key=secret' }, { text: 't'.repeat(601) },
        { observed: 'profile_builder' }, { url: 'http://localhost/' }]) assert.equal(publicWebPayload({ ...sample, ...changed }).ok, false);
});

test('public projection lists at most 16 labelled elements and carries an image only on a capture', () => {
    const sample = { ok: true, url: 'https://example.org/docs', observed: 'public_page', browserSessionId: 'A'.repeat(43),
        expiresAt: new Date().toISOString(), title: 'Example', text: 'Visible text' };
    const elements = Array.from({ length: 16 }, (_, i) => ({ ref: 'e' + (i + 1), kind: i % 2 ? 'text_input' : 'link', label: 'Label ' + i }));
    assert.deepEqual(publicWebPayload({ ...sample, elements: elements.map(item => ({ ...item, href: 'https://example.org/x', fields: [] })),
        image: { mime: 'image/jpeg', data: '/9j/2Q==' } }), { ...sample, elements });
    for (const list of [undefined, null, {}, [...elements, { ref: 'e16', kind: 'link', label: 'Again' }],
        [{ ref: 'e0', kind: 'link', label: 'Zero' }], [{ ref: 'e17', kind: 'link', label: 'Over' }], [{ ref: 'e01', kind: 'link', label: 'Pad' }],
        [{ ref: 'abcdefghijklmnopqrstuv', kind: 'link', label: 'Old ref' }], [{ ref: 'e1', kind: 'button', label: 'Button' }],
        [{ ref: 'e1', kind: 'link', label: '' }], [{ ref: 'e1', kind: 'link', label: 'x'.repeat(81) }],
        [{ ref: 'e1', kind: 'link', label: ' padded' }], [{ ref: 'e1', kind: 'link', label: 'two  spaces' }],
        [{ ref: 'e1', kind: 'link', label: 'line\nbreak' }], [{ ref: 'e1', kind: 'link', label: 'bidi‮' }],
        [{ ref: 'e1', kind: 'link', label: 'A' }, { ref: 'e1', kind: 'link', label: 'B' }]]) {
        assert.deepEqual(publicWebPayload({ ...sample, elements: list }), { ok: false, error: 'browser_unavailable' }, JSON.stringify(list));
    }
    const image = { mime: 'image/jpeg', data: Buffer.alloc(60_000, 7).toString('base64') };
    const shot = { ...sample, image };
    assert.deepEqual(publicWebPayload({ ...shot, text: 'never', elements, extra: 1 }, { capture: true }),
        { ok: true, observed: 'public_page', browserSessionId: sample.browserSessionId, expiresAt: sample.expiresAt,
            url: sample.url, title: sample.title, image });
    for (const changed of [{ mime: 'image/png' }, { data: Buffer.alloc(60_001).toString('base64') }, { data: 'not base64!' },
        { data: '' }, { data: undefined }]) {
        assert.deepEqual(publicWebPayload({ ...shot, image: { ...image, ...changed } }, { capture: true }), { ok: false, error: 'browser_unavailable' });
    }
    assert.equal(publicWebPayload({ ...sample, elements: [] }, { capture: true }).ok, false);
    assert.equal(publicWebPayload(shot).ok, false, 'a page reply without page text and elements is refused');
    for (const error of ['browser_element_unavailable', 'browser_action_unavailable', 'browser_session_stale', 'browser_page_unavailable']) {
        assert.deepEqual(publicWebPayload({ ok: false, error, detail: 'private' }), { ok: false, error });
    }
    assert.deepEqual(publicWebPayload({ ok: false, error: 'private_code' }), { ok: false, error: 'browser_unavailable' });
    // The largest page reply stays within the 16 KiB relay cap, even after Python's ASCII-escaped re-encoding on AWS.
    const widest = publicWebPayload({ ...sample, url: 'https://' + 'a'.repeat(60) + '.example.org/' + 'p'.repeat(1900),
        title: '頁'.repeat(120), text: '頁'.repeat(600),
        elements: elements.map(item => ({ ...item, kind: 'text_input', label: '頁'.repeat(80) })) });
    assert.equal(widest.ok, true);
    const ascii = JSON.stringify(widest, null, 1).replace(/[\u007f-￿]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    assert.ok(Buffer.byteLength(ascii) < 16_384, String(Buffer.byteLength(ascii)));
});

/** A minimal stand-in for Playwright with JavaScript off, for the sidecar's own handle and ref bookkeeping. */
const SLOT = '\u0000slot';
function fakeSurface (site) {
    const visits = [];
    const shots = [];
    const contexts = [];
    let screenshot = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const browser = {
        async newContext (options) {
            const closers = [];
            let closed = false;
            let href = 'about:blank';
            const page = {
                url: () => href,
                isClosed: () => closed,
                async goto (url) {
                    visits.push(url);
                    const answer = site(url);
                    href = answer.final ?? url;
                    return { ok: () => (answer.status ?? 200) === 200 };
                },
                async evaluate (_describe, arg) {
                    if (arg.expected !== href) return null;
                    const answer = site(href);
                    return { title: answer.title, text: answer.text, ...(arg.collect && { elements: answer.elements.map(item => (item.fields
                        ? { ...item, fields: item.fields.map(([name, value]) => [name, value === SLOT ? arg.sentinel : value]) } : item)) }) };
                },
                async bringToFront () {},
                async screenshot (options) { shots.push(options); return screenshot; },
                locator: selector => ({ selector }),
                once () {},
            };
            const context = {
                options, page, closed: () => closed,
                async route () {}, on () {}, once (event, fn) { if (event === 'close') closers.push(fn); },
                async newPage () { return page; },
                async close () { if (!closed) { closed = true; for (const fn of closers) fn(); } },
            };
            contexts.push(context);
            return context;
        },
    };
    return { surface: { connect: async () => browser }, visits, shots, contexts, setShot (value) { screenshot = value; } };
}

test('a malformed click, type or capture is refused before any browser work', async () => {
    let connects = 0;
    const run = createPublicWebTabs({ connect: async () => { connects++; throw new Error('unused'); } });
    const binding = 'c'.repeat(64);
    const handle = 'H'.repeat(43);
    const requestId = randomUUID();
    const click = { binding, browserSessionId: handle, requestId, action: { kind: 'click_public_element', ref: 'e1' } };
    const type = { ...click, action: { kind: 'type_public_element', ref: 'e2', text: 'docs search' } };
    const capture = { binding, browserSessionId: handle, action: { kind: 'capture_public_page' } };
    for (const input of [
        { ...click, requestId: undefined }, { binding, requestId, action: click.action }, { ...click, extra: true },
        { ...click, requestId: 'not-a-uuid' }, { ...click, browserSessionId: 'short' },
        ...['e0', 'e17', 'e01', 'E1', 'e1 ', '', 'abcdefghijklmnopqrstuv', 1].map(ref => ({ ...click, action: { ...click.action, ref } })),
        { ...click, action: { ...click.action, url: 'https://example.org/' } }, { ...click, action: { ...click.action, text: 'x' } },
        { ...type, action: { ...type.action, text: '' } }, { ...type, action: { ...type.action, text: 'x'.repeat(81) } },
        { ...type, action: { ...type.action, text: 'line\nbreak' } }, { ...type, action: { ...type.action, text: '<b>' } },
        { ...type, action: { ...type.action, text: 'a/b' } }, { ...type, action: { kind: 'type_public_element', ref: 'e2' } },
        { ...capture, requestId }, { ...capture, browserSessionId: undefined }, { ...capture, action: { ...capture.action, full: true } },
        { binding, browserSessionId: handle, requestId, action: { kind: 'click', ref: 'e1' } },
    ]) assert.deepEqual(await run(input, Date.now() + 1000), { ok: false, error: 'browser_invalid_request' }, JSON.stringify(input));
    for (const input of [click, type, capture]) {
        assert.deepEqual(await run(input, Date.now() + 1000), { ok: false, error: 'browser_session_stale' });
    }
    assert.equal(connects, 0);
});

test('refs belong to one handle; a click or GET submit navigates through the same policy and capture keeps the handle', async () => {
    const page = (title, extra = []) => ({ title, text: 'Visible ' + title, elements: [
        { kind: 'link', label: 'Guide', href: 'https://docs.example.org/guide' },
        { kind: 'text_input', label: 'Search docs', action: 'https://docs.example.org/search', fields: [['q', SLOT], ['src', 'home']], slot: 0, maxLength: 20 },
        { kind: 'link', label: 'Elsewhere', href: 'https://other.example.org/' },
        { kind: 'link', label: 'Missing', href: 'https://docs.example.org/missing' },
        { kind: 'link', label: ' not  clean', href: 'https://docs.example.org/x' },
        ...extra,
    ] });
    const { surface, visits, shots, contexts, setShot } = fakeSurface(url => {
        const { pathname } = new URL(url);
        if (pathname === '/missing') return { status: 404 };
        return page(pathname.slice(1));
    });
    let clock = Date.now();
    const run = createPublicWebTabs(surface, { now: () => clock, makeProxy: async () => ({ url: 'http://127.0.0.1:9', close () {} }) });
    const send = input => run(input, Date.now() + 2000);
    const binding = 'f'.repeat(64);
    const mutate = (browserSessionId, action, requestId = randomUUID()) => ({ binding, browserSessionId, requestId, action });
    const read = browserSessionId => send({ binding, browserSessionId, action: { kind: 'read_public_page' } });
    const home = await send({ binding, requestId: randomUUID(), action: { kind: 'open_public_url', url: 'https://docs.example.org/home?x=1' } });
    assert.equal(home.ok, true, JSON.stringify(home));
    assert.equal(home.url, 'https://docs.example.org/home');
    assert.deepEqual(home.elements, [{ ref: 'e1', kind: 'link', label: 'Guide' }, { ref: 'e2', kind: 'text_input', label: 'Search docs' },
        { ref: 'e3', kind: 'link', label: 'Elsewhere' }, { ref: 'e4', kind: 'link', label: 'Missing' }]);
    assert.doesNotMatch(JSON.stringify(home), /guide|search|src|other\.example/);
    const handle = home.browserSessionId;
    // Unknown refs, wrong element kinds, an over-long value and a foreign origin are refused without touching the tab.
    for (const [action, error] of [
        [{ kind: 'click_public_element', ref: 'e9' }, 'browser_element_unavailable'],
        [{ kind: 'type_public_element', ref: 'e16', text: 'x' }, 'browser_element_unavailable'],
        [{ kind: 'type_public_element', ref: 'e1', text: 'x' }, 'browser_action_unavailable'],
        [{ kind: 'click_public_element', ref: 'e2' }, 'browser_action_unavailable'],
        [{ kind: 'type_public_element', ref: 'e2', text: 'x'.repeat(21) }, 'browser_action_unavailable'],
        [{ kind: 'click_public_element', ref: 'e3' }, 'browser_action_unavailable'],
    ]) assert.deepEqual(await send(mutate(handle, action)), { ok: false, error }, JSON.stringify(action));
    assert.equal(visits.length, 1);
    assert.deepEqual(await read(handle), home);
    const clicked = await send(mutate(handle, { kind: 'click_public_element', ref: 'e1' }));
    assert.equal(clicked.ok, true, 'the tab survived the refusals');
    assert.equal(visits.at(-1), 'https://docs.example.org/guide');
    assert.equal(clicked.url, 'https://docs.example.org/guide');
    assert.notEqual(clicked.browserSessionId, handle);
    assert.equal(contexts.length, 1);
    assert.deepEqual(await read(handle), { ok: false, error: 'browser_session_stale' });

    // Type into the GET field: the typed value goes only into the navigated query string.
    const docs = await send({ binding, requestId: randomUUID(), action: { kind: 'open_public_url', url: 'https://docs.example.org/home' } });
    const submit = mutate(docs.browserSessionId, { kind: 'type_public_element', ref: 'e2', text: 'docs search' });
    const results = await send(submit);
    assert.equal(results.ok, true, JSON.stringify(results));
    assert.equal(visits.at(-1), 'https://docs.example.org/search?q=docs+search&src=home');
    assert.equal(results.url, 'https://docs.example.org/search');
    assert.notEqual(results.browserSessionId, docs.browserSessionId);
    assert.doesNotMatch(JSON.stringify(results), /docs search|docs\+search|src=home/);
    assert.deepEqual(await read(docs.browserSessionId), { ok: false, error: 'browser_session_stale' });
    assert.deepEqual(await send(mutate(docs.browserSessionId, { kind: 'click_public_element', ref: 'e1' })), { ok: false, error: 'browser_session_stale' });
    // The same request replays its result; the same request id with any other action conflicts.
    const count = visits.length;
    assert.deepEqual(await send(submit), results);
    assert.equal(visits.length, count);
    for (const action of [{ ...submit.action, text: 'other' }, { ...submit.action, ref: 'e1' }, { kind: 'click_public_element', ref: 'e2' }]) {
        assert.deepEqual(await send({ ...submit, action }), { ok: false, error: 'browser_action_conflict' });
    }

    // A capture is a read: same handle, same refs, no navigation.
    const shot = await send({ binding, browserSessionId: results.browserSessionId, action: { kind: 'capture_public_page' } });
    assert.deepEqual(Object.keys(shot).sort(), ['browserSessionId', 'expiresAt', 'image', 'observed', 'ok', 'title', 'url']);
    assert.deepEqual(shot.image, { mime: 'image/jpeg', data: '/9j/2Q==' });
    assert.equal(shot.browserSessionId, results.browserSessionId);
    assert.equal(shot.url, 'https://docs.example.org/search');
    assert.equal(visits.length, count);
    assert.equal(shots.length, 1);
    assert.equal(shots[0].type, 'jpeg'); assert.equal(shots[0].quality, 36); assert.equal(shots[0].fullPage, undefined);
    assert.match(shots[0].mask[0].selector, /input.*textarea.*iframe/);
    assert.deepEqual(await read(results.browserSessionId), results);
    setShot(Buffer.alloc(60_001));
    assert.deepEqual(await send({ binding, browserSessionId: results.browserSessionId, action: { kind: 'capture_public_page' } }),
        { ok: false, error: 'browser_unavailable' });
    assert.deepEqual(await read(results.browserSessionId), results);
    const guidePage = await send(mutate(results.browserSessionId, { kind: 'click_public_element', ref: 'e1' }));
    assert.equal(guidePage.ok, true);
    assert.equal(visits.at(-1), 'https://docs.example.org/guide');
    // A failed element navigation retires the tab, as a failed open does.
    const live = contexts.filter(context => !context.closed()).length;
    assert.deepEqual(await send(mutate(guidePage.browserSessionId, { kind: 'click_public_element', ref: 'e4' })),
        { ok: false, error: 'browser_page_unavailable' });
    assert.equal(contexts.filter(context => !context.closed()).length, live - 1);
    assert.deepEqual(await read(guidePage.browserSessionId), { ok: false, error: 'browser_session_stale' });
    clock += 120_001;
    assert.deepEqual(await read(results.browserSessionId), { ok: false, error: 'browser_session_stale' });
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

const FIXTURE_HOME = `<title>Home</title><h1>Visible Home</h1>
<a href="/docs">Docs</a> <a href="/docs">Docs</a> <a href="/docs"> Read   the
  docs </a> <a href="/aria" aria-label="Labelled link">&rarr;</a>
<a href="http://second.example.org/">Second</a> <a href="javascript:void(0)">Script</a> <a href="#top">Top</a>
<a href="/home#part">Part</a> <a href="/hidden" hidden>Hidden</a> <a href="/blank"></a> <a href="/file.txt" download>Download</a>
<form action="/search"><label for="q">Search docs</label>
  <input id="q" name="q" value="private-default" style="width:320px;height:80px;background:#ff0000;color:#ff0000">
  <input type="hidden" name="src" value="home"><button>Go</button></form>
<form method="post" action="/post"><input name="note" placeholder="Post note"></form>
<form action="/subscribe"><input name="user_email" placeholder="Your newsletter"></form>
<form action="/verify"><input name="otpCode" placeholder="Code"></form>
<form action="/contact"><input name="contact" placeholder="Phone number"></form>
<form action="/session"><input name="handle" placeholder="Handle"><input type="password" name="pw"></form>
<form action="http://second.example.org/find"><input name="q" placeholder="Find elsewhere"></form>
<form action="/find"><input placeholder="Unnamed field"></form>
<input name="loose" placeholder="Loose field">
<form action="/notes"><textarea name="body" aria-label="Notes"></textarea></form>`;

test('real Chromium lists only same-origin links and GET fields, then clicks, submits and captures in the isolated tab', { skip: !CHROME }, async () => {
    const { browser, surface, close } = await openChrome([
        '--unsafely-treat-insecure-origin-as-secure=http://first.example.org,http://second.example.org',
    ]);
    const seen = [];
    const proxy = createServer((req, res) => {
        const url = new URL(req.url);
        if (!publicWebUrl(url.href) || req.method !== 'GET') return res.writeHead(403).end();
        seen.push(url.href);
        res.writeHead(200, { 'content-type': 'text/html' });
        if (url.pathname === '/home') return res.end(FIXTURE_HOME);
        if (url.pathname === '/noise') {
            return res.end('<title>Noise</title><svg width="1280" height="720"><filter id="n"><feTurbulence baseFrequency="0.9" numOctaves="4"/></filter>'
                + '<rect width="1280" height="720" filter="url(#n)"/></svg>');
        }
        res.end('<title>Page ' + url.pathname + '</title><h1>Visible ' + url.pathname + (url.search ? ' with query' : '') + '</h1><a href="/home">Back home</a>');
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    try {
        const [owned] = browser.contexts()[0].pages();
        await owned.setContent('<title>Other owner tab</title>');
        const run = createPublicWebTabs(surface, { makeProxy: async () => ({ url: 'http://127.0.0.1:' + proxy.address().port, close () {} }) });
        const send = input => run(input, Date.now() + 6500);
        const binding = 'e'.repeat(64);
        const act = (browserSessionId, action, requestId = randomUUID()) => ({ binding, browserSessionId, requestId, action });
        const home = await send({ binding, requestId: randomUUID(), action: { kind: 'open_public_url', url: 'http://first.example.org/home' } });
        assert.equal(home.ok, true, JSON.stringify(home));
        assert.deepEqual(home.elements, [
            { ref: 'e1', kind: 'link', label: 'Docs' }, { ref: 'e2', kind: 'link', label: 'Read the docs' },
            { ref: 'e3', kind: 'link', label: 'Labelled link' }, { ref: 'e4', kind: 'text_input', label: 'Search docs' },
            { ref: 'e5', kind: 'text_input', label: 'Notes' },
        ]);
        assert.doesNotMatch(JSON.stringify(home), /private-default|src|\/docs|second\.example/);
        assert.deepEqual(await send({ binding, browserSessionId: home.browserSessionId, action: { kind: 'read_public_page' } }), home);
        for (const [action, error] of [
            [{ kind: 'click_public_element', ref: 'e16' }, 'browser_element_unavailable'],
            [{ kind: 'click_public_element', ref: 'e4' }, 'browser_action_unavailable'],
            [{ kind: 'type_public_element', ref: 'e1', text: 'docs' }, 'browser_action_unavailable'],
        ]) assert.deepEqual(await send(act(home.browserSessionId, action)), { ok: false, error });

        const typing = act(home.browserSessionId, { kind: 'type_public_element', ref: 'e4', text: 'docs search' });
        const results = await send(typing);
        assert.equal(results.ok, true, JSON.stringify(results));
        assert.equal(seen.at(-1), 'http://first.example.org/search?q=docs+search&src=home');
        assert.equal(results.url, 'http://first.example.org/search');
        assert.equal(results.text, 'Visible /search with query Back home');
        assert.deepEqual(results.elements, [{ ref: 'e1', kind: 'link', label: 'Back home' }]);
        assert.notEqual(results.browserSessionId, home.browserSessionId);
        assert.doesNotMatch(JSON.stringify(results), /docs search|docs\+search|private-default/);
        const visits = seen.length;
        assert.deepEqual(await send(typing), results);
        assert.equal(seen.length, visits);
        assert.deepEqual(await send({ binding, browserSessionId: home.browserSessionId, action: { kind: 'read_public_page' } }),
            { ok: false, error: 'browser_session_stale' });

        const back = await send(act(results.browserSessionId, { kind: 'click_public_element', ref: 'e1' }));
        assert.equal(back.ok, true, JSON.stringify(back));
        assert.equal(seen.at(-1), 'http://first.example.org/home');
        assert.deepEqual(back.elements, home.elements);
        const shot = await send({ binding, browserSessionId: back.browserSessionId, action: { kind: 'capture_public_page' } });
        assert.equal(shot.ok, true, JSON.stringify(shot).slice(0, 200));
        assert.equal(shot.browserSessionId, back.browserSessionId);
        assert.equal(shot.title, 'Home');
        const jpeg = Buffer.from(shot.image.data, 'base64');
        assert.ok(jpeg.length <= 60_000 && jpeg[0] === 0xff && jpeg[1] === 0xd8, String(jpeg.length));
        // Decode in the owner's ordinary page: the red, filled search field is under the mask color, not its own pixels.
        const [publicPage] = browser.contexts()[1].pages();
        const box = await publicPage.locator('#q').boundingBox();
        const pixel = await owned.evaluate(async ({ data, x, y }) => {
            const img = new Image();
            img.src = 'data:image/jpeg;base64,' + data;
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = img.width; canvas.height = img.height;
            const context = canvas.getContext('2d');
            context.drawImage(img, 0, 0);
            return [img.width, img.height, ...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
        }, { data: shot.image.data, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) });
        assert.deepEqual(pixel.slice(0, 2), [1280, 720]);
        for (const [actual, expected] of [[pixel[2], 0x64], [pixel[3], 0x74], [pixel[4], 0x8b]]) assert.ok(Math.abs(actual - expected) <= 16, String(pixel));
        // The capture neither navigated nor spent the refs of its handle.
        assert.equal(seen.at(-1), 'http://first.example.org/home');
        const docs = await send(act(back.browserSessionId, { kind: 'click_public_element', ref: 'e2' }));
        assert.equal(docs.ok, true);
        assert.equal(seen.at(-1), 'http://first.example.org/docs');

        const noise = await send(act(docs.browserSessionId, { kind: 'open_public_url', url: 'http://first.example.org/noise' }));
        assert.equal(noise.ok, true);
        assert.deepEqual(await send({ binding, browserSessionId: noise.browserSessionId, action: { kind: 'capture_public_page' } }),
            { ok: false, error: 'browser_unavailable' });
        assert.equal((await send({ binding, browserSessionId: noise.browserSessionId, action: { kind: 'read_public_page' } })).ok, true);
        assert.equal(browser.contexts().length, 2);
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
        const shot = await run({ binding, browserSessionId: second.browserSessionId, action: { kind: 'capture_public_page' } }, Date.now() + 8000);
        assert.equal(shot.ok, true, JSON.stringify(shot).slice(0, 200));
        assert.equal(shot.browserSessionId, second.browserSessionId);
        assert.ok(Buffer.from(shot.image.data, 'base64').length <= 60_000);
        const link = second.elements.find(item => item.kind === 'link');
        assert.ok(link, JSON.stringify(second.elements));
        const third = await run({ binding, browserSessionId: second.browserSessionId, requestId: randomUUID(),
            action: { kind: 'click_public_element', ref: link.ref } }, Date.now() + 8000);
        assert.equal(third.ok, true, JSON.stringify(third));
        assert.equal(new URL(third.url).origin, new URL(second.url).origin);
        assert.notEqual(third.browserSessionId, second.browserSessionId);
    } finally { await close(); }
});
