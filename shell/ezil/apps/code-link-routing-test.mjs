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
const { link_notice, register_link_frame, create_browser_handoff, browser_owner, FOCUS_TIMEOUT_MS, FOCUS_RETRY_MS } = routing;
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
    assert.deepEqual(f.opened, [{ computerId: COMPUTER, url: 'http://localhost:3000/a?b=1#c' }]);
    for (const [url, reason] of [['https://example.com/', 'external_not_supported'], ['http://localhost:9222/', 'reserved_port'],
        ['http://u:p@localhost:3000/', 'malformed'], ['invalid:', 'malformed'], ['vscode://x', 'malformed']]) {
        f.advance(500); f.send(f.link(url));
        assert.equal(f.refused.at(-1), reason, url);
    }
    assert.equal(f.opened.length, 1, 'only the accepted link opened');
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

/** A hand-off with every side effect recorded in one ordered log. */
function handoff ({ answers = [{ verdict: true, error: null }], owner = () => null, browser = () => ({ id: 'browser' }) } = {}) {
    const log = [];
    const focusCalls = [];
    const waits = [];
    const refused = [];
    let i = 0;
    const run = create_browser_handoff({
        computer: { id: COMPUTER, name: 'Fixture' },
        focus: async (...args) => {
            focusCalls.push(args); log.push('focus');
            const a = answers[Math.min(i++, answers.length - 1)];
            if ( a instanceof Error ) throw a;
            return typeof a === 'function' ? a() : a;
        },
        browserOwner: () => { log.push('owner'); return owner(); },
        launchBrowser: async () => { log.push('launch'); return browser(); },
        minimiseCode: () => { log.push('minimise'); },
        refuse: reason => { log.push('refuse:' + reason); refused.push(reason); },
        wait: async ms => { log.push('wait'); waits.push(ms); },
    });
    return { run, log, focusCalls, waits, refused };
}
const URL_A = 'http://localhost:3000/a?b=1#c';

await check('hand-off: focus {computerId, chromium, url} first, then open the Browser, THEN minimise Code', async () => {
    const h = handoff();
    assert.equal(await h.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(h.focusCalls, [[COMPUTER, 'chromium', FOCUS_TIMEOUT_MS, { url: URL_A }]]);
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

await check('hand-off: a transport failure retries once after ~1s; a second one is open_failed', async () => {
    const recovered = handoff({ answers: [{ verdict: undefined, error: null }, { verdict: true, error: null }] });
    assert.equal(await recovered.run({ computerId: COMPUTER, url: URL_A }), true);
    assert.deepEqual(recovered.log, ['owner', 'focus', 'wait', 'focus', 'owner', 'launch', 'minimise']);
    assert.deepEqual(recovered.waits, [FOCUS_RETRY_MS]);
    assert.equal(FOCUS_RETRY_MS, 1000);
    assert.deepEqual(recovered.focusCalls[1], [COMPUTER, 'chromium', FOCUS_TIMEOUT_MS, { url: URL_A }]);
    const lost = handoff({ answers: [{ verdict: undefined, error: null }] });
    assert.equal(await lost.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(lost.log, ['owner', 'focus', 'wait', 'focus', 'refuse:open_failed']);
    // A refusal on the retry is read like any refusal.
    const refusedLater = handoff({ answers: [{ verdict: undefined, error: null }, { verdict: false, error: 'focus_unsupported' }] });
    await refusedLater.run({ computerId: COMPUTER, url: URL_A });
    assert.deepEqual(refusedLater.refused, ['unsupported_provider']);
});

await check('hand-off: a Browser that did not open (or a throw) is open_failed and Code is never minimised', async () => {
    const none = handoff({ browser: () => null });
    assert.equal(await none.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(none.log, ['owner', 'focus', 'owner', 'launch', 'refuse:open_failed']);
    const threw = handoff({ answers: [new Error('boom')] });
    assert.equal(await threw.run({ computerId: COMPUTER, url: URL_A }), false);
    assert.deepEqual(threw.log, ['owner', 'focus', 'refuse:open_failed']);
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
    assert.deepEqual(h.focusCalls, [[COMPUTER, 'chromium', FOCUS_TIMEOUT_MS, { url: URL_A }]]);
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
