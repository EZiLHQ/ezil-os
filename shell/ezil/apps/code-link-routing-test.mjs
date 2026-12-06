// code-link-routing-test.mjs — EZiL-authored. Node + jsdom: the shell's receiver for links clicked in Code, the
// hand-off of an accepted loopback link to this computer's Browser (focus, open the Browser, THEN minimise Code), and
// the focus request's wire shape. SYNTHETIC values only: no network (fetch is a stub), no bundle rebuild.
// Run: node --experimental-strip-types shell/ezil/apps/code-link-routing-test.mjs
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://shell.fixture.test/' });
globalThis.crypto ??= dom.window.crypto;
globalThis.btoa ??= dom.window.btoa;
globalThis.window = { __EZIL_BOOT__: { user: { id: 'u-1' }, computer: { id: 'computer-1' }, desktopState: {} } };
const { LINK_NOTICE } = await import('./loopback-link.js');
const routing = await import('./code-link-routing.js');
const { link_notice, register_link_frame, create_browser_handoff, browser_owner, LINK_FOCUS_TIMEOUT_MS } = routing;
const session = await import('../session.js');
let checks = 0;
async function check (name, run) { await run(); checks++; console.log(`PASS ${name}`); }

const CODE = 'https://code-abc.fixture.test';
const COMPUTER = '6f1d3a52-9b0e-4c1d-8a7b-2e5f4d3c2b1a';
const OTHER = '0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e';

/** One Code frame, with the receiver bound; `open` and `refuse` are recorded (or replaced by `over`). */
function frame (over = {}) {
    const { window } = new JSDOM('<!doctype html><body><iframe></iframe></body>', { url: 'https://shell.fixture.test/' });
    const iframe = window.document.querySelector('iframe');
    Object.defineProperty(iframe, 'src', { value: CODE + '/?folder=/w', configurable: true });
    const posted = [];
    const contentWindow = { postMessage: (message, origin) => posted.push({ message, origin }) };
    Object.defineProperty(iframe, 'contentWindow', { get: () => contentWindow });
    let clock = 1000;
    // The listener as the window holds it: the event's `source` is the frame's own window proxy, which a fake can't be.
    const listeners = new Set();
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    window.addEventListener = (type, fn, ...rest) => (type === 'message' ? listeners.add(fn) : add(type, fn, ...rest));
    window.removeEventListener = (type, fn, ...rest) => (type === 'message' ? listeners.delete(fn) : remove(type, fn, ...rest));
    const opened = [];
    const refused = [];
    const unregister = register_link_frame(iframe, {
        origin: CODE, computerId: COMPUTER, open: target => opened.push(target), refuse: reason => refused.push(reason),
        now: () => clock, ...over,
    });
    const nonce = posted.at(-1)?.message.nonce;
    const send = (data, extra = {}) => {
        for (const fn of [...listeners]) fn({ source: contentWindow, origin: CODE, data, ...extra });
    };
    const link = (url, extra = {}) => ({ type: 'ezil.code.link', v: 1, nonce, url, ...extra });
    return { window, iframe, posted, opened, refused, nonce, send, link, unregister, advance: ms => { clock += ms; } };
}

await check('register_link_frame: hello with a fresh nonce to the Code origin only', () => {
    const f = frame();
    assert.equal(f.posted.length, 1);
    assert.equal(f.posted[0].origin, CODE);
    assert.equal(f.posted[0].message.type, 'ezil.code.link.hello');
    assert.match(f.nonce, /^[A-Za-z0-9_-]{22}$/);
});

await check('register_link_frame: an accepted loopback link opens with the exact normalized URL; refusals open nothing', () => {
    const f = frame();
    f.send(f.link('http://localhost:3000/a?b=1#c'));
    assert.deepEqual(f.opened, [{ computerId: COMPUTER, url: 'http://localhost:3000/a?b=1#c', origin: CODE }]);
    // An ordinary dev-server port (Vite preview), raw, with no proxy config in the editor.
    f.advance(500); f.send(f.link('http://localhost:4173/'));
    assert.deepEqual(f.opened.at(-1), { computerId: COMPUTER, url: 'http://localhost:4173/', origin: CODE });
    for (const [url, reason] of [['https://example.com/', 'external_not_supported'], ['http://localhost:9222/', 'reserved_port'],
        ['http://u:p@localhost:3000/', 'malformed'], ['invalid:', 'malformed'], ['vscode://x', 'malformed']]) {
        f.advance(500); f.send(f.link(url));
        assert.equal(f.refused.at(-1), reason, url);
    }
    assert.equal(f.opened.length, 2, 'only the two accepted links opened');
});

await check('register_link_frame: an AWS refusal is a typed unsupported notice, never a target', () => {
    const f = frame();
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: f.nonce });
    assert.deepEqual([f.opened, f.refused], [[], ['unsupported_provider']]);
    f.advance(500);
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: f.nonce, url: 'http://localhost:3000/' });
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: 'B'.repeat(22) });
    assert.deepEqual(f.refused, ['unsupported_provider']);
});

await check('register_link_frame: ignores another source, origin, nonce, extra keys, version, type; one per rate gap', () => {
    const f = frame();
    f.send(f.link('http://localhost:3000/'), { source: {} });
    f.send(f.link('http://localhost:3000/'), { origin: 'https://evil.example' });
    f.send(f.link('http://localhost:3000/'), { origin: 'null' });
    f.send({ ...f.link('http://localhost:3000/'), nonce: 'B'.repeat(22) });
    f.send(f.link('http://localhost:3000/', { extra: 1 }));
    f.send({ ...f.link('http://localhost:3000/'), v: 2 });
    f.send({ ...f.link('http://localhost:3000/'), type: 'ezil.code.billing.intent' });
    f.send([f.link('http://localhost:3000/')]);
    assert.deepEqual([f.opened, f.refused], [[], []]);
    // Positive control: the same link, well formed, is accepted.
    f.send(f.link('http://localhost:3000/a'));
    f.send(f.link('http://localhost:3000/b'));
    assert.deepEqual(f.opened.map(o => o.url), ['http://localhost:3000/a'], 'the second inside 400ms is dropped');
    f.advance(399);
    f.send(f.link('http://localhost:3000/c'));
    assert.equal(f.opened.length, 1);
    f.advance(1);
    f.send(f.link('http://localhost:3000/d'));
    assert.equal(f.opened.length, 2);
    f.unregister();
    f.advance(400);
    f.send(f.link('http://localhost:3000/e'));
    assert.equal(f.opened.length, 2, 'nothing after unregister');
});

await check('register_link_frame: refuses to bind a non-origin, a missing computer or missing callbacks', () => {
    const { window } = new JSDOM('<!doctype html><iframe></iframe>');
    const iframe = window.document.querySelector('iframe');
    const posted = [];
    Object.defineProperty(iframe, 'contentWindow', { get: () => ({ postMessage: m => posted.push(m) }) });
    for (const options of [{ origin: CODE + '/x', computerId: COMPUTER }, { origin: 'null', computerId: COMPUTER }, { origin: CODE, computerId: '' },
        { origin: CODE, computerId: COMPUTER, open: null }, { origin: CODE, computerId: COMPUTER, refuse: undefined }]) {
        const unregister = register_link_frame(iframe, { open () {}, refuse () {}, ...options });
        assert.equal(typeof unregister, 'function');
    }
    assert.equal(posted.length, 0, 'no hello from a refused binding');
});

/** A Browser window element as registry.js `launch` leaves it: stamped with its computer (none for `stamp === null`). */
function browserWindow (stamp = COMPUTER, doc = new JSDOM('<!doctype html><body></body>').window.document) {
    const el = doc.createElement('div');
    el.className = 'window';
    el.setAttribute('data-app', 'desktop');
    if ( stamp !== null ) el.setAttribute('data-ezil-computer-id', stamp);
    doc.body.appendChild(el);
    return el;
}

/** A hand-off with every side effect recorded in one ordered log. */
function handoff ({ answers = [{ verdict: true, error: null }], owner = () => null, browser = () => browserWindow() } = {}) {
    const log = [];
    const focusCalls = [];
    const refused = [];
    let i = 0;
    const run = create_browser_handoff({
        computer: { id: COMPUTER, name: 'Fixture' },
        focus: async (...args) => {
            focusCalls.push(args); log.push('focus');
            const a = answers[Math.min(i++, answers.length - 1)];
            if ( a instanceof Error ) throw a;
            return typeof a === 'function' ? a(...args) : a;
        },
        browserOwner: () => { log.push('owner'); return owner(); },
        launchBrowser: async () => { log.push('launch'); return browser(); },
        minimiseCode: () => { log.push('minimise'); },
        refuse: reason => { log.push('refuse:' + reason); refused.push(reason); },
    });
    return { run, log, focusCalls, refused };
}
const URL_A = 'http://localhost:3000/a?b=1#c';
/** The server's whole budget for a focus call with a url (the app's 15 s; the Worker's 11 s + a <=3 s read inside it). */
const SERVER_BUDGET_MS = 15_000;

/**
 * A focus endpoint that takes `serverMs` to answer, seen through a client timeout: every call LANDS (the tab opens
 * on the computer whether or not the client is still waiting), and the client sees `undefined` when its timeout is
 * shorter than the server's time. `tabs` counts the pages the user's Browser really got.
 */
function slowServer (serverMs) {
    const server = { tabs: 0 };
    server.answer = (_computerId, _app, timeoutMs) => {
        server.tabs++;
        return timeoutMs >= serverMs ? { verdict: true, error: null } : { verdict: undefined, error: null };
    };
    return server;
}

await check('hand-off: focus {computerId, chromium, url} first, then open the Browser, THEN minimise Code', async () => {
    const h = handoff();
    assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(h.focusCalls, [[COMPUTER, 'chromium', LINK_FOCUS_TIMEOUT_MS, { url: URL_A }]]);
    assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'minimise']);
    assert.deepEqual(h.refused, []);
});

await check('hand-off: an open Browser for the SAME computer is fine; another computer\'s (or an unstamped one) is wrong_computer before any focus', async () => {
    const same = handoff({ owner: () => COMPUTER });
    assert.equal(await same.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(same.log, ['owner', 'focus', 'owner', 'launch', 'minimise']);
    for (const owner of [OTHER, '']) {
        const h = handoff({ owner: () => owner });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false);
        assert.deepEqual(h.log, ['owner', 'refuse:wrong_computer'], JSON.stringify(owner));
        assert.equal(h.focusCalls.length, 0);
    }
    // A Browser for another computer that opened while the focus call was in flight: still no retarget, no minimise.
    let n = 0;
    const late = handoff({ owner: () => (n++ === 0 ? null : OTHER) });
    assert.equal(await late.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(late.log, ['owner', 'focus', 'owner', 'refuse:wrong_computer']);
});

await check('hand-off: the server\'s refusal keeps Code in front with its notice (focus_unsupported, reserved_port, else open_failed)', async () => {
    for (const [error, notice] of [['focus_unsupported', 'unsupported_provider'], ['reserved_port', 'reserved_port'],
        ['invalid_url', 'open_failed'], ['browser_open_failed', 'open_failed'], ['NOT_FOUND', 'open_failed'], [null, 'open_failed'],
        ['__proto__', 'open_failed'], ['constructor', 'open_failed']]) {
        const h = handoff({ answers: [{ verdict: false, error }] });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false);
        assert.deepEqual(h.log, ['owner', 'focus', 'refuse:' + notice], String(error));
    }
});

await check('hand-off: focus_unsupported (app on v1, older host) opens Code\'s own /proxy/<port>/ tab instead of swallowing the link', async () => {
    const opened = [];
    const make = (fallback) => {
        const refused = [];
        const run = create_browser_handoff({
            computer: { id: COMPUTER }, focus: async () => ({ verdict: false, error: 'focus_unsupported' }),
            browserOwner: () => null, launchBrowser: async () => { throw new Error('never launched'); },
            minimiseCode: () => { throw new Error('never minimised'); }, refuse: r => refused.push(r), openFallback: fallback,
        });
        return { run, refused };
    };
    const win = { open: (url, target) => { opened.push([url, target]); return {}; } };
    const ok = make((url, origin) => { const href = routing.proxy_fallback_url(origin, url); return href !== null && routing.open_proxy_tab(win, href); });
    assert.equal(await ok.run({ computerId: COMPUTER, url: URL_A, origin: CODE }), false);
    assert.deepEqual(opened, [[CODE + '/proxy/3000/a?b=1#c', '_blank']]);
    assert.deepEqual(ok.refused, [], 'no notice when the ordinary tab opened');
    // A blocked popup, or no origin from the receiver, keeps today's notice.
    const blocked = make((url, origin) => routing.open_proxy_tab({ open: () => null }, routing.proxy_fallback_url(origin, url)));
    assert.equal(await blocked.run({ computerId: COMPUTER, url: URL_A, origin: CODE }), false);
    assert.deepEqual(blocked.refused, ['unsupported_provider']);
    const noOrigin = make(() => true);
    await noOrigin.run({ computerId: COMPUTER, url: URL_A });
    assert.deepEqual(noOrigin.refused, ['unsupported_provider']);
    // Only focus_unsupported falls back: any other refusal keeps its notice and opens nothing.
    const other = create_browser_handoff({
        computer: { id: COMPUTER }, focus: async () => ({ verdict: false, error: 'reserved_port' }), browserOwner: () => null,
        launchBrowser: async () => null, minimiseCode: () => {}, refuse: () => {}, openFallback: () => { throw new Error('no fallback'); },
    });
    assert.equal(await other.run({ computerId: COMPUTER, url: URL_A, origin: CODE }), false);
    // The proxy address: exact port/path/query/hash on the Code origin; nothing without an explicit port or non-loopback.
    assert.equal(routing.proxy_fallback_url(CODE, 'http://127.0.0.1:5173/x/y?z=1#h'), CODE + '/proxy/5173/x/y?z=1#h');
    assert.equal(routing.proxy_fallback_url(CODE, 'http://[::1]:8080/'), CODE + '/proxy/8080/');
    for (const bad of ['http://localhost/', 'https://localhost:3000/', 'http://example.com:3000/', 'invalid:']) {
        assert.equal(routing.proxy_fallback_url(CODE, bad), null, bad);
    }
    assert.equal(routing.proxy_fallback_url(CODE + '/path', URL_A), null, 'origin must be a bare origin');
});

await check('hand-off: the url call\'s timeout is >= 20 s, above the server\'s whole budget for it', async () => {
    assert.ok(LINK_FOCUS_TIMEOUT_MS >= 20_000, String(LINK_FOCUS_TIMEOUT_MS));
    assert.ok(LINK_FOCUS_TIMEOUT_MS > SERVER_BUDGET_MS);
    const h = handoff();
    await h.run({ computerId: COMPUTER, url: URL_A });
    assert.equal(h.focusCalls.length, 1);
    assert.ok(h.focusCalls[0][2] >= 20_000, `timeout passed: ${h.focusCalls[0][2]}`);
});

await check('hand-off: a url call is never retried: a transport failure is open_failed after exactly one focus call, Code stays in front', async () => {
    // A later answer that WOULD succeed is never asked for.
    const lost = handoff({ answers: [{ verdict: undefined, error: null }, { verdict: true, error: null }] });
    assert.equal(await lost.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(lost.log, ['owner', 'focus', 'refuse:open_failed']);
    assert.equal(lost.focusCalls.length, 1);
    assert.deepEqual(lost.refused, ['open_failed']);
    // Positive control: the same helper with a yes opens the Browser and minimises Code.
    const ok = handoff({ answers: [{ verdict: true, error: null }] });
    assert.equal(await ok.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(ok.log.slice(-2), ['launch', 'minimise']);
});

await check('hand-off: a slow success (the server answers after 9, 12, 14.9, 15 s) opens exactly one tab, the Browser opens, Code is minimised', async () => {
    for (const serverMs of [9_000, 12_000, 14_900, SERVER_BUDGET_MS]) {
        const server = slowServer(serverMs);
        const h = handoff({ answers: [server.answer] });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), true, `${serverMs} ms`);
        assert.equal(h.focusCalls.length, 1, `${serverMs} ms: one focus call`);
        assert.equal(server.tabs, 1, `${serverMs} ms: one tab in the user's Browser`);
        assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'minimise'], `${serverMs} ms`);
    }
    // A server that never answers inside the client's timeout: still one request (one tab at most), open_failed.
    const hung = slowServer(LINK_FOCUS_TIMEOUT_MS + 1);
    const h = handoff({ answers: [hung.answer] });
    assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.equal(hung.tabs, 1);
    assert.deepEqual(h.log, ['owner', 'focus', 'refuse:open_failed']);
});

await check('hand-off: a Browser that did not open (or a throw) is open_failed and Code is never minimised', async () => {
    const none = handoff({ browser: () => null });
    assert.equal(await none.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(none.log, ['owner', 'focus', 'owner', 'launch', 'owner', 'refuse:open_failed']);
    const threw = handoff({ answers: [new Error('boom')] });
    assert.equal(await threw.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(threw.log, ['owner', 'focus', 'refuse:open_failed']);
});

/**
 * The shell document the race checks read through the real `browser_owner`, and a registry stand-in shaped like
 * registry.js: `launch('desktop')` is single-instance (it restores and returns whatever Browser window is open, else
 * opens one stamped for the ctx's computer). `launches` records every call to it.
 */
function raceShell () {
    const doc = new JSDOM('<!doctype html><body></body>').window.document;
    const launches = [];
    const open = () => doc.querySelector('.window[data-app="desktop"]:not([data-closing="1"])');
    const registry = {
        launchContext: ctx => ({ ...ctx }), gestureContext: ctx => ({ ...ctx, historyMode: 'push' }),
        launch: async (id, ctx) => { launches.push([id, ctx.computer.id]); return open() ?? browserWindow(String(ctx.computer.id), doc); },
    };
    return { doc, launches, registry, open, owner: () => browser_owner(doc), other: () => browserWindow(OTHER, doc) };
}
const desktops = doc => [...doc.querySelectorAll('.window[data-app="desktop"]')].map(el => el.getAttribute('data-ezil-computer-id'));

await check('hand-off race (a): another computer\'s Browser opens between the server\'s yes and launch, which reuses it -> wrong_computer, Code not minimised, one focus', async () => {
    for (const stamp of [OTHER, null]) {
        const shell = raceShell();
        // Both owner checks see no Browser; it appears right after the second one, and the single-instance launch
        // hands back that window.
        const h = handoff({ owner: shell.owner, browser: () => { browserWindow(stamp, shell.doc); return shell.registry.launch('desktop', { computer: { id: COMPUTER } }); } });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false, String(stamp));
        assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'refuse:wrong_computer'], String(stamp));
        assert.equal(h.focusCalls.length, 1);
        assert.deepEqual(h.refused, ['wrong_computer']);
        assert.deepEqual(desktops(shell.doc), [stamp], 'the other computer\'s Browser keeps its stamp; no second Browser');
    }
});

await check('hand-off race (b): another computer\'s Browser opens while the registry loads -> never launched or restored, wrong_computer, Code not minimised, one focus', async () => {
    const shell = raceShell();
    const load = async () => { await new Promise(r => setTimeout(r, 0)); shell.other(); return shell.registry; };
    const h = handoff({ owner: shell.owner, browser: () => routing.launch_browser({ payload: {} }, { id: COMPUTER }, { load, doc: shell.doc }) });
    assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'refuse:wrong_computer']);
    assert.equal(h.focusCalls.length, 1);
    assert.deepEqual(shell.launches, [], 'launch never ran: the other computer\'s Browser was not restored or raised');
    assert.deepEqual(desktops(shell.doc), [OTHER]);
    // Positive control: the same path with nothing appearing launches THIS computer's Browser and minimises Code.
    const calm = raceShell();
    const ok = handoff({ owner: calm.owner, browser: () => routing.launch_browser({ payload: {} }, { id: COMPUTER }, { load: async () => calm.registry, doc: calm.doc }) });
    assert.equal(await ok.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(ok.log, ['owner', 'focus', 'owner', 'launch', 'minimise']);
    assert.deepEqual(calm.launches, [['desktop', COMPUTER]]);
    assert.deepEqual(desktops(calm.doc), [COMPUTER]);
});

await check('hand-off race (c): launch returns this computer\'s own Browser (new or reused) -> Code minimised as before', async () => {
    for (const preopen of [false, true]) {
        const shell = raceShell();
        if ( preopen ) browserWindow(COMPUTER, shell.doc);
        const h = handoff({ owner: shell.owner, browser: () => routing.launch_browser({ payload: {} }, { id: COMPUTER }, { load: async () => shell.registry, doc: shell.doc }) });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), true, `preopen=${preopen}`);
        assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'minimise']);
        assert.equal(h.focusCalls.length, 1);
        assert.deepEqual(shell.launches, [['desktop', COMPUTER]]);
        assert.deepEqual(desktops(shell.doc), [COMPUTER], 'one Browser, this computer\'s');
    }
});

await check('hand-off race (d): launch returns null, throws, or the registry fails to load -> open_failed, Code stays, one focus', async () => {
    const shell = raceShell();
    const cases = {
        null: () => null,
        notElement: () => ({}),
        throws: () => { throw new Error('launch threw'); },
        rejects: () => Promise.reject(new Error('launch rejected')),
        load: () => routing.launch_browser({}, { id: COMPUTER }, { load: () => Promise.reject(new Error('chunk')), doc: shell.doc }),
    };
    for (const [name, browser] of Object.entries(cases)) {
        const h = handoff({ owner: shell.owner, browser });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false, name);
        // A returned nothing-usable re-reads the open Browser; a throw goes straight to open_failed.
        const reread = ['null', 'notElement'].includes(name) ? ['owner'] : [];
        assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', ...reread, 'refuse:open_failed'], name);
        assert.equal(h.focusCalls.length, 1, name);
    }
    assert.deepEqual(desktops(shell.doc), [], 'no Browser window was made');
    // Nothing usable back, but another computer's Browser opened after the second owner check: wrong_computer,
    // Code stays, that Browser untouched.
    for (const returned of [null, {}]) {
        const race = raceShell();
        const h = handoff({ owner: race.owner, browser: () => { race.other(); return returned; } });
        assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), false, JSON.stringify(returned));
        assert.deepEqual(h.log, ['owner', 'focus', 'owner', 'launch', 'owner', 'refuse:wrong_computer'], JSON.stringify(returned));
        assert.equal(h.focusCalls.length, 1);
        assert.deepEqual(desktops(race.doc), [OTHER]);
    }
});

await check('window_owner: the stamp, else \'\' (unstamped, null, not an element)', () => {
    assert.equal(routing.window_owner(browserWindow(COMPUTER)), COMPUTER);
    assert.equal(routing.window_owner(browserWindow(null)), '');
    for (const v of [null, undefined, {}, { getAttribute: 1 }, 'x']) assert.equal(routing.window_owner(v), '');
});

await check('hand-off: one at a time, and only for this Code window\'s own computer', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const h = handoff({ answers: [() => gate.then(() => ({ verdict: true, error: null }))] });
    const first = h.run({ computerId: COMPUTER, url: URL_A });
    assert.equal(await h.run({ computerId: COMPUTER, url: 'http://localhost:3000/again' }), false, 'dropped while one is in flight');
    release();
    assert.equal(await first, true);
    assert.equal(h.focusCalls.length, 1);
    assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), true, 'the next one after it settles runs');
    // The guard is held for the whole (long) url call and released when it fails too, not only on success.
    let fail;
    const failGate = new Promise(r => { fail = r; });
    const slow = handoff({ answers: [() => failGate.then(() => ({ verdict: undefined, error: null })), { verdict: true, error: null }] });
    const pendingRun = slow.run({ computerId: COMPUTER, url: URL_A });
    await new Promise(r => setTimeout(r, 0));
    assert.equal(await slow.run({ computerId: COMPUTER, url: 'http://localhost:3000/again' }), false, 'dropped while the slow one is in flight');
    assert.equal(slow.focusCalls.length, 1);
    fail();
    assert.equal(await pendingRun, false);
    assert.deepEqual(slow.refused, ['open_failed']);
    assert.equal(await slow.run({ computerId: COMPUTER, url: URL_A }), true, 'the next click after the timed-out one runs');
    assert.equal(slow.focusCalls.length, 2);
    const foreign = handoff();
    assert.equal(await foreign.run({ computerId: OTHER, url: URL_A }), false);
    assert.deepEqual(foreign.log, []);
});

await check('receiver + hand-off: external, reserved and malformed links never reach focus; a loopback one does', async () => {
    const h = handoff();
    const notices = [];
    const f = frame({ open: h.run, refuse: reason => notices.push(reason) });
    for (const url of ['https://example.com/x', 'http://other.example/proxy/3000/', 'http://localhost:8443/', 'http://localhost:9222/json',
        'invalid:', 'http://user:pw@localhost:3000/']) {
        f.send(f.link(url)); f.advance(500);
    }
    await new Promise(r => setTimeout(r, 0));
    assert.equal(h.focusCalls.length, 0);
    assert.deepEqual(notices, ['external_not_supported', 'external_not_supported', 'reserved_port', 'reserved_port', 'malformed', 'malformed']);
    f.send(f.link(URL_A));
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(h.focusCalls, [[COMPUTER, 'chromium', LINK_FOCUS_TIMEOUT_MS, { url: URL_A }]]);
    f.advance(500);
    f.send(f.link('http://localhost:4173/'));
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(h.focusCalls.at(-1), [COMPUTER, 'chromium', LINK_FOCUS_TIMEOUT_MS, { url: 'http://localhost:4173/' }]);
    assert.equal(h.focusCalls.length, 2);
});

await check('browser_owner: the open Browser window\'s stamped computer, null with none, ignoring a closing one', () => {
    const { window } = new JSDOM('<!doctype html><body></body>');
    const doc = window.document;
    assert.equal(browser_owner(doc), null);
    doc.body.innerHTML = '<div class="window" data-app="code" data-ezil-computer-id="x"></div>'
        + `<div class="window" data-app="desktop" data-closing="1" data-ezil-computer-id="${OTHER}"></div>`;
    assert.equal(browser_owner(doc), null);
    doc.body.insertAdjacentHTML('beforeend', `<div class="window" data-app="desktop" data-ezil-computer-id="${COMPUTER}"></div>`);
    assert.equal(browser_owner(doc), COMPUTER);
    doc.body.innerHTML = '<div class="window" data-app="desktop"></div>';
    assert.equal(browser_owner(doc), '');
});

await check('session.focusApp / focusAppAnswer: body {computerId, app} unchanged without url, + url with it; the server\'s refusal kept', async () => {
    const calls = [];
    let reply = { status: 200, body: { ok: true, app: 'chromium', correlationId: 'c' } };
    globalThis.fetch = async (url, opts = {}) => {
        calls.push({ url: String(url), method: opts.method, body: JSON.parse(opts.body) });
        if ( reply === 'network' ) throw new TypeError('fetch failed');
        return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
    };
    assert.equal(await session.focusApp(COMPUTER, 'chromium', 1000), true);
    assert.deepEqual(calls.at(-1), { url: '/api/shell/focus', method: 'POST', body: { computerId: COMPUTER, app: 'chromium' } });
    assert.deepEqual(Object.keys(calls.at(-1).body), ['computerId', 'app']);
    assert.equal(await session.focusApp(COMPUTER, 'chromium', 1000, { url: URL_A }), true);
    assert.deepEqual(calls.at(-1).body, { computerId: COMPUTER, app: 'chromium', url: URL_A });
    assert.deepEqual(await session.focusAppAnswer(COMPUTER, 'chromium', 1000, { url: URL_A }), { verdict: true, error: null });
    reply = { status: 200, body: { ok: false, app: 'chromium', error: 'focus_unsupported', correlationId: 'c' } };
    assert.deepEqual(await session.focusAppAnswer(COMPUTER, 'chromium', 1000, { url: URL_A }), { verdict: false, error: 'focus_unsupported' });
    assert.equal(await session.focusApp(COMPUTER, 'chromium', 1000, { url: URL_A }), false);
    reply = { status: 200, body: { ok: false, error: '<b>not a token</b>' } };
    assert.deepEqual(await session.focusAppAnswer(COMPUTER, 'chromium', 1000, { url: URL_A }), { verdict: false, error: null });
    reply = { status: 400, body: { error: { code: 'reserved_port', message: 'x' } } };
    assert.deepEqual(await session.focusAppAnswer(COMPUTER, 'chromium', 1000, { url: URL_A }), { verdict: false, error: 'reserved_port' });
    reply = 'network';
    assert.deepEqual(await session.focusAppAnswer(COMPUTER, 'chromium', 1000, { url: URL_A }), { verdict: undefined, error: null });
    assert.equal(await session.focusApp(COMPUTER, 'chromium', 1000), undefined);
    const before = calls.length;
    assert.equal(await session.focusApp('', 'chromium'), false);
    assert.equal(calls.length, before, 'no request without a computer');
});

await check('hand-off over the real session.focusAppAnswer: a 12 s server answer -> one request with a >= 20 s timeout, Browser opens, Code minimised; the no-url path keeps its timeout', async () => {
    const realTimeout = AbortSignal.timeout;
    const realFetch = globalThis.fetch;
    const timeouts = [];
    const requests = [];
    let serverMs = 12_000;
    let tabs = 0;
    AbortSignal.timeout = ms => { timeouts.push(ms); return new AbortController().signal; };
    globalThis.fetch = async (url, opts = {}) => {
        const body = JSON.parse(opts.body);
        requests.push(body);
        if ( body.url !== undefined ) tabs++; // the request lands and the page opens, whatever the client does next
        if ( timeouts.at(-1) < serverMs ) throw new DOMException('The operation timed out.', 'TimeoutError');
        return { ok: true, status: 200, json: async () => ({ ok: true, app: 'chromium', correlationId: 'c' }) };
    };
    try {
        const log = [];
        const make = () => create_browser_handoff({
            computer: { id: COMPUTER, name: 'Fixture' }, focus: session.focusAppAnswer,
            browserOwner: () => null,
            launchBrowser: async () => { log.push('launch'); return browserWindow(); },
            minimiseCode: () => { log.push('minimise'); },
            refuse: reason => { log.push('refuse:' + reason); },
        });
        assert.equal(await make()({ computerId: COMPUTER, url: URL_A }), true);
        assert.deepEqual(requests, [{ computerId: COMPUTER, app: 'chromium', url: URL_A }], 'exactly one request');
        assert.equal(tabs, 1);
        assert.equal(timeouts.length, 1);
        assert.ok(timeouts[0] >= 20_000, `timeout on the wire: ${timeouts[0]}`);
        assert.deepEqual(log, ['launch', 'minimise']);
        // Past the client's timeout: one request, open_failed, Code stays in front.
        serverMs = timeouts[0] + 1;
        requests.length = 0; tabs = 0; log.length = 0;
        assert.equal(await make()({ computerId: COMPUTER, url: URL_A }), false);
        assert.equal(requests.length, 1, 'never re-sent');
        assert.equal(tabs, 1);
        assert.deepEqual(log, ['refuse:open_failed']);
        // The no-url path (the desktop window's focus button) is untouched: its own 8 s, and the 12 s default.
        serverMs = 0;
        timeouts.length = 0; requests.length = 0;
        assert.equal(await session.focusApp(COMPUTER, 'chromium', 8_000), true);
        assert.equal(await session.focusApp(COMPUTER, 'chromium'), true);
        assert.deepEqual(timeouts, [8_000, 12_000]);
        assert.deepEqual(requests, [{ computerId: COMPUTER, app: 'chromium' }, { computerId: COMPUTER, app: 'chromium' }]);
    } finally {
        AbortSignal.timeout = realTimeout;
        globalThis.fetch = realFetch;
    }
});

await check('link_notice: one role="status" element, class-styled (no inline style), text only, known reasons only; hides after its time', () => {
    const { window } = new JSDOM('<!doctype html><div id="c"></div>');
    const container = window.document.getElementById('c');
    const timers = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    try {
        const notice = link_notice(container);
        notice('external_not_supported');
        notice('wrong_computer');
        notice('<img src=x onerror=1>');
        notice('constructor');
        const els = container.querySelectorAll('.ezil-code-link-notice');
        assert.equal(els.length, 1);
        assert.equal(els[0].getAttribute('role'), 'status');
        assert.equal(els[0].getAttribute('style'), null);
        assert.equal(els[0].textContent, LINK_NOTICE.wrong_computer);
        assert.equal(els[0].children.length, 0);
        assert.equal(els[0].hidden, false);
        assert.deepEqual(timers.map(t => t.ms), [6000, 6000]);
        timers.at(-1).fn();
        assert.equal(els[0].hidden, true);
        for (const reason of ['unsupported_provider', 'open_failed', 'reserved_port', 'malformed']) {
            notice(reason);
            assert.equal(els[0].textContent, LINK_NOTICE[reason], reason);
        }
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
});

console.log(`code-link-routing-test: ${checks} checks passed`);
process.exit(0);
