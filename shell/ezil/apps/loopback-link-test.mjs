// loopback-link-test.mjs — EZiL-authored. Plain Node: which links clicked in Code may open in the computer's Browser
// (`./loopback-link.js`). SYNTHETIC values only: no network, no DOM, no node_modules.
import assert from 'node:assert/strict';

const mod = await import('./loopback-link.js');
const { classifyCodeLink, LINK_NOTICE, RESERVED_LINK_PORTS } = mod;
let checks = 0;
function check (name, run) { run(); checks++; console.log(`PASS ${name}`); }
const ok = url => ({ ok: true, target: { url } });
const no = reason => ({ ok: false, reason });

check('exports exactly classifyCodeLink, LINK_NOTICE and RESERVED_LINK_PORTS', () => {
    assert.deepEqual(Object.keys(mod).sort(), ['LINK_NOTICE', 'RESERVED_LINK_PORTS', 'classifyCodeLink']);
    assert.equal(typeof classifyCodeLink, 'function');
});

check('loopback http(s) links keep scheme, host, explicit port, path, query and fragment', () => {
    for (const url of [
        'http://localhost:3000/a?b=1#c', 'http://localhost:5173/absproxy/5173/x', 'http://127.0.0.1:8000/p?q#h',
        'https://localhost:8444/s/t?u=1&v=2#w', 'http://[::1]:4000/', 'http://localhost:3002/users/7?tab=a#top',
        'http://localhost:1024/', 'http://localhost:65535/', 'https://127.0.0.1:5000/a/b/c.html#x:y',
    ]) assert.deepEqual(classifyCodeLink(url), ok(url), url);
});

check('the target is the WHATWG-normalized href', () => {
    for (const [value, url] of [
        ['http://localhost:3000', 'http://localhost:3000/'],
        ['HTTP://LOCALHOST:3000/A?B#C', 'http://localhost:3000/A?B#C'],
        ['http://127.1:4000/', 'http://127.0.0.1:4000/'],
        ['http://[0:0:0:0:0:0:0:1]:4000/x', 'http://[::1]:4000/x'],
        ['http://localhost:3000/a/../b/./c', 'http://localhost:3000/b/c'],
        ['http://localhost:3000/é?q=ü#ß', 'http://localhost:3000/%C3%A9?q=%C3%BC#%C3%9F'],
        ['http://localhost:03000/', 'http://localhost:3000/'],
    ]) assert.deepEqual(classifyCodeLink(value), ok(url), value);
});

check('ports below 1024 (including a missing port, which is the scheme default) are reserved_port', () => {
    for (const url of ['http://localhost/', 'https://localhost/', 'http://localhost:80/', 'https://localhost:443/x',
        'http://127.0.0.1:22/', 'http://[::1]:1023/', 'http://localhost:0/', 'https://localhost:80/']) {
        assert.deepEqual(classifyCodeLink(url), no('reserved_port'), url);
    }
});

check('the computer\'s own control ports are reserved_port, on every loopback host and scheme', () => {
    assert.deepEqual([...RESERVED_LINK_PORTS], [4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631]);
    assert.ok(Object.isFrozen(RESERVED_LINK_PORTS));
    for (const port of RESERVED_LINK_PORTS) {
        for (const host of ['localhost', '127.0.0.1', '[::1]']) {
            for (const scheme of ['http', 'https']) {
                const url = `${scheme}://${host}:${port}/x`;
                assert.deepEqual(classifyCodeLink(url), no('reserved_port'), url);
            }
        }
    }
    for (const port of [3000, 3002]) assert.equal(classifyCodeLink(`http://localhost:${port}/`).ok, true, String(port));
});

check('anything but loopback is external_not_supported', () => {
    for (const url of ['https://example.com/docs', 'http://10.0.0.2:3000/', 'http://0.0.0.0:3000/', 'http://localhost.evil.com:3000/',
        'http://localhost.:3000/', 'http://127.0.0.2:3000/', 'http://[::2]:3000/', 'http://[::ffff:127.0.0.1]:3000/',
        'https://code-abc.preview-staging.ezil.work/proxy/3000/', 'http://evil.com:3000/#@localhost']) {
        assert.deepEqual(classifyCodeLink(url), no('external_not_supported'), url);
    }
});

check('everything else is malformed', () => {
    for (const value of [
        42, null, undefined, {}, new URL('http://localhost:3000/'), '', 'localhost:3000', '//localhost:3000/', '/proxy/3000/',
        'javascript:alert(1)', 'ftp://localhost:3000/', 'ws://localhost:3000/', 'file:///etc/passwd', 'data:text/html,x', 'invalid:',
        'http://u:p@localhost:3000/', 'http://u@localhost:3000/', 'http://:p@127.0.0.1:3000/',
        'http://localhost:3000/a b', 'http://localhost:3000/a\tb', 'http://localhost:3000/a\nb', ' http://localhost:3000/',
        'http://localhost:3000/\u0000', 'http://localhost:3000/\u007f', 'http://localhost:3000/\u0085', 'http://localhost:3000/ ',
        'http://localhost:3000/ ', 'http://localhost:3000\\@evil.com/', 'http://localhost:3000/a\\b',
        'http://localhost:3000//evil.com/x', 'http://localhost:70000/', 'http://localhost:x/', 'http://[::1/',
    ])assert.deepEqual(classifyCodeLink(value), no('malformed'), String(value));
});

check('the 2048-character bound holds for the input and for the normalized address', () => {
    const head = 'http://localhost:3000/';
    const exact = head + 'a'.repeat(2048 - head.length);
    assert.equal(exact.length, 2048);
    assert.deepEqual(classifyCodeLink(exact), ok(exact));
    assert.deepEqual(classifyCodeLink(exact + 'a'), no('malformed'));
    // 522 characters in, 3022 after percent-encoding.
    const grows = head + 'é'.repeat(500);
    assert.equal(grows.length, 522);
    assert.deepEqual(classifyCodeLink(grows), no('malformed'));
});

check('LINK_NOTICE: short sentence-case copy for exactly the six reasons, no apologies', () => {
    assert.deepEqual(Object.keys(LINK_NOTICE).sort(),
        ['external_not_supported', 'malformed', 'open_failed', 'reserved_port', 'unsupported_provider', 'wrong_computer']);
    assert.ok(Object.isFrozen(LINK_NOTICE));
    for (const [reason, text] of Object.entries(LINK_NOTICE)) {
        assert.equal(typeof text, 'string', reason);
        assert.match(text, /^[A-Z][^]*[.]$/, reason);
        assert.ok(text.length <= 100, reason);
        assert.doesNotMatch(text, /sorry|apolog|unfortunately|oops/i, reason);
    }
    assert.ok(LINK_NOTICE.wrong_computer.startsWith('Browser is open for another computer'));
    assert.match(LINK_NOTICE.unsupported_provider, /Browser isn't available on this computer yet/);
    assert.match(LINK_NOTICE.open_failed, /^Browser couldn't open the link[.] Try again[.]$/);
    for (const reason of ['malformed', 'reserved_port', 'external_not_supported']) {
        const value = { malformed: 'ftp://x/', reserved_port: 'http://localhost:80/', external_not_supported: 'https://example.com/' }[reason];
        assert.equal(classifyCodeLink(value).reason, reason);
    }
});

console.log(`${checks} checks passed`);
