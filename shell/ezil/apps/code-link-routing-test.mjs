// code-link-routing-test.mjs — EZiL-authored. Node + jsdom: the shell's receiver for links clicked in Code, and the
// Preview target it builds. SYNTHETIC values only: no network, no bundle rebuild.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://os-staging.ezil.work/' });
globalThis.crypto ??= dom.window.crypto;
globalThis.btoa ??= dom.window.btoa;
const { classifyCodeLink, previewTargetUrl, LINK_NOTICE, LINK_REFUSALS } = await import('./preview-target.js');
const { link_notice, register_link_frame } = await import('./code-link-routing.js');
let checks = 0;
async function check (name, run) { await run(); checks++; console.log(`PASS ${name}`); }

await check('classifyCodeLink: the dev server keeps path, query and fragment; nothing else has a target', () => {
    for (const [url, path, hash] of [
        ['http://localhost:3002/users/7?tab=a#top', '/users/7?tab=a', '#top'],
        ['http://127.0.0.1:3002/', '/', ''],
        ['http://[::1]:3002/a?b', '/a?b', ''],
    ]) assert.deepEqual(classifyCodeLink(url), { ok: true, target: { path, hash } }, url);
    for (const [url, reason] of [
        ['http://localhost:5173/', 'port_not_previewable'], ['https://localhost:3002/', 'port_not_previewable'],
        ['http://localhost/', 'port_not_previewable'],
        ['http://localhost:9222/json', 'reserved_port'], ['http://127.0.0.1:8443/', 'reserved_port'], ['http://localhost:3000/', 'reserved_port'],
        ['https://example.com/docs', 'external_not_supported'], ['http://10.0.0.2:3002/', 'external_not_supported'],
        ['http://localhost.evil.com:3002/', 'external_not_supported'],
        ['javascript:alert(1)', 'malformed'], ['ftp://localhost:3002/', 'malformed'], ['http://u:p@localhost:3002/', 'malformed'],
        ['http://localhost:3002/a b', 'malformed'], ['http://localhost:3002//evil.com/x', 'malformed'], [42, 'malformed'],
        ['http://localhost:3002/' + 'a'.repeat(2048), 'malformed'],
    ]) assert.deepEqual(classifyCodeLink(url), { ok: false, reason }, String(url));
    for (const reason of LINK_REFUSALS) assert.ok(LINK_NOTICE[reason], reason);
});

await check('previewTargetUrl: only a fresh bootstrap mint, with the page as its `path` and the fragment kept', () => {
    const minted = 'https://3002-sbx-tok.preview-staging.ezil.work/preview-bootstrap?token=t%3D1%2Cv1%3Dabc';
    const url = new URL(previewTargetUrl(minted, { path: '/users/7?tab=a', hash: '#top' }));
    assert.equal(url.origin + url.pathname, 'https://3002-sbx-tok.preview-staging.ezil.work/preview-bootstrap');
    assert.equal(url.searchParams.get('token'), 't=1,v1=abc');
    assert.equal(url.searchParams.get('path'), '/users/7?tab=a');
    assert.equal(url.hash, '#top');
    assert.equal(previewTargetUrl(minted, { path: '/', hash: '' }), minted + '&path=%2F');
    for (const [mint, target] of [
        ['https://host/preview/users?token=x', { path: '/', hash: '' }], ['https://host/preview-bootstrap', { path: '/', hash: '' }],
        [minted + '#x', { path: '/', hash: '' }], ['not a url', { path: '/', hash: '' }],
        [minted, { path: '//evil.com', hash: '' }], [minted, { path: 'relative', hash: '' }], [minted, { path: '/', hash: 'top' }],
    ]) assert.equal(previewTargetUrl(mint, target), null, JSON.stringify([mint, target]));
});

const CODE = 'https://code-abc.preview-staging.ezil.work';
const COMPUTER = '6f1d3a52-9b0e-4c1d-8a7b-2e5f4d3c2b1a';
function frame () {
    const { window } = new JSDOM('<!doctype html><body><iframe></iframe></body>', { url: 'https://os-staging.ezil.work/' });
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
    const shown = [];
    const refused = [];
    const unregister = register_link_frame(iframe, {
        origin: CODE, computerId: COMPUTER, show: target => shown.push(target), refuse: reason => refused.push(reason), now: () => clock,
    });
    const nonce = posted.at(-1)?.message.nonce;
    const send = (data, over = {}) => {
        for (const fn of [...listeners]) fn({ source: contentWindow, origin: CODE, data, ...over });
    };
    const link = (url, extra = {}) => ({ type: 'ezil.code.link', v: 1, nonce, url, ...extra });
    return { window, iframe, posted, shown, refused, nonce, send, link, unregister, advance: ms => { clock += ms; } };
}

await check('register_link_frame: hello with a fresh nonce to the Code origin only', () => {
    const f = frame();
    assert.equal(f.posted.length, 1);
    assert.equal(f.posted[0].origin, CODE);
    assert.equal(f.posted[0].message.type, 'ezil.code.link.hello');
    assert.match(f.nonce, /^[A-Za-z0-9_-]{22}$/);
});

await check('register_link_frame: a dev-server link shows in Preview for this computer; others are refused, nothing opens', () => {
    const f = frame();
    f.send(f.link('http://localhost:3002/users/7?tab=a#top'));
    assert.deepEqual(f.shown, [{ computerId: COMPUTER, path: '/users/7?tab=a', hash: '#top' }]);
    for (const [url, reason] of [['https://example.com/', 'external_not_supported'], ['http://localhost:9222/', 'reserved_port'],
        ['http://localhost:5173/', 'port_not_previewable'], ['vscode://x', 'malformed']]) {
        f.advance(500); f.send(f.link(url));
        assert.equal(f.refused.at(-1), reason, url);
    }
    assert.equal(f.shown.length, 1);
});

await check('register_link_frame: an AWS refusal is a typed unsupported notice, never a target', () => {
    const f = frame();
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: f.nonce });
    assert.deepEqual([f.shown, f.refused], [[], ['unsupported_provider']]);
    f.advance(500);
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: f.nonce, url: 'http://localhost:3002/' });
    f.send({ type: 'ezil.code.link.unsupported', v: 1, nonce: 'B'.repeat(22) });
    assert.deepEqual(f.refused, ['unsupported_provider']);
});

await check('register_link_frame: ignores another source, origin, nonce, shape or a burst', () => {
    const f = frame();
    f.send(f.link('http://localhost:3002/'), { source: {} });
    f.send(f.link('http://localhost:3002/'), { origin: 'https://evil.example' });
    f.send({ ...f.link('http://localhost:3002/'), nonce: 'B'.repeat(22) });
    f.send(f.link('http://localhost:3002/', { extra: 1 }));
    f.send({ ...f.link('http://localhost:3002/'), v: 2 });
    f.send({ ...f.link('http://localhost:3002/'), type: 'ezil.code.billing.intent' });
    assert.deepEqual([f.shown, f.refused], [[], []]);
    f.send(f.link('http://localhost:3002/a'));
    f.send(f.link('http://localhost:3002/b'));
    assert.equal(f.shown.length, 1);
    f.advance(400);
    f.send(f.link('http://localhost:3002/c'));
    assert.equal(f.shown.length, 2);
    f.unregister();
    f.advance(400);
    f.send(f.link('http://localhost:3002/d'));
    assert.equal(f.shown.length, 2);
});

await check('register_link_frame: refuses to bind a non-origin, a missing computer or missing callbacks', () => {
    const { window } = new JSDOM('<!doctype html><iframe></iframe>');
    const iframe = window.document.querySelector('iframe');
    for (const options of [{ origin: CODE + '/x', computerId: COMPUTER }, { origin: 'null', computerId: COMPUTER }, { origin: CODE, computerId: '' },
        { origin: CODE, computerId: COMPUTER, show: null }]) {
        const unregister = register_link_frame(iframe, { show () {}, refuse () {}, ...options });
        assert.equal(typeof unregister, 'function');
    }
});

await check('link_notice: text only, one status element, a known reason only', () => {
    const { window } = new JSDOM('<!doctype html><div id="c"></div>');
    const container = window.document.getElementById('c');
    const notice = link_notice(container);
    notice('external_not_supported');
    notice('wrong_computer');
    notice('<img src=x onerror=1>');
    const els = container.querySelectorAll('.ezil-code-link-notice');
    assert.equal(els.length, 1);
    assert.equal(els[0].getAttribute('role'), 'status');
    assert.equal(els[0].textContent, LINK_NOTICE.wrong_computer);
    assert.equal(els[0].children.length, 0);
});

console.log(`code-link-routing-test: ${checks} checks passed`);
process.exit(0);
