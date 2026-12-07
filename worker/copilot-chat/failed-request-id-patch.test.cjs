// COPILOT_TEST_ROOT is read-only. Every mutation below is on a disposable copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { runInNewContext } = require('node:vm');
const { randomUUID } = require('node:crypto');
const source = process.env.COPILOT_TEST_ROOT;
const script = path.join(__dirname, 'patch-copilot-chat.sh');
const ext = 'extensions/copilot/dist/extension.js';
const files = [ext, 'extensions/copilot/package.json', 'extensions/copilot/package.nls.json',
    'extensions/copilot/LICENSE.txt', 'product.json', 'out/nls.messages.js', 'out/nls.messages.json', 'out/vs/code/browser/workbench/workbench.js',
    'out/vs/code/browser/workbench/workbench.css', 'out/server-main.js'];
const shell = fs.readFileSync(script, 'utf8');
const literal = name => shell.match(new RegExp(`^${name}='([^']+)'$`, 'm'))[1];
const anchor = literal('A_FAILED_REQUEST_ID'), replacement = literal('R_FAILED_REQUEST_ID');
const count = (s, needle) => s.split(needle).length - 1;
const run = (...args) => spawnSync('bash', [script, ...args], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('the replacement changes only the failed result\'s requestId, and only for the ezil vendor', () => {
    assert.equal(replacement, anchor.replace('requestId:vt()', 'requestId:this.languageModel.vendor==="ezil"?g:vt()'));
    assert.equal(count(anchor, 'requestId:vt()'), 1);
});

/** The extension-contributed endpoint's makeChatRequest2, run as written with the minifier's helpers stubbed. */
function endpoint(code, vendor, reply) {
    const start = code.indexOf('async makeChatRequest2({debugName:e,messages:n,ignoreStatefulMarker:r');
    const end = code.indexOf('finally{x9(g)}}', start) + 'finally{x9(g)}}'.length;
    assert.ok(start > 0 && end > start);
    const parts = { LanguageModelTextPart: class { constructor(value) { this.value = value; } },
        LanguageModelToolCallPart: class {}, LanguageModelDataPart: class {}, LanguageModelThinkingPart: class {} };
    const Endpoint = runInNewContext(`(class { ${code.slice(start, end)} })`, {
        Sgn: messages => messages, u5e: () => false, vt: randomUUID, O7a: () => undefined, bBn: () => {}, x9: () => {},
        Dre: class { constructor(callback) { this.callback = callback; } }, dm: parts, rs: {}, F5e: () => ({}), Ixe: () => false,
        _m: error => String(error?.message ?? error), TextDecoder,
    });
    const sent = [];
    const instance = Object.assign(new Endpoint(), {
        _otelService: { getActiveTraceContext: () => undefined },
        languageModel: { vendor, id: `${vendor}-model`, async sendRequest(_messages, options) {
            sent.push(options.modelOptions._capturingTokenCorrelationId); return reply(parts);
        } },
    });
    const call = () => instance.makeChatRequest2({ debugName: 'test', messages: [], requestOptions: {}, location: 6 }, {});
    return { call, sent };
}
const throws = () => { throw new Error('provider threw before sending'); };
const answers = parts => ({ stream: (async function* () { yield new parts.LanguageModelTextPart('ok'); })() });

test('failed-request-id: pinned anchor, apply, verify, idempotence, and the failed id the workbench shows',
    { skip: !source && 'set COPILOT_TEST_ROOT to local pristine bundle' }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ezil-failed-request-id-'));
    try {
        for (const file of files) {
            const dest = path.join(root, file); fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(path.join(source, file), dest);
        }
        const pristine = fs.readFileSync(path.join(root, ext), 'utf8');
        assert.equal(count(pristine, anchor), 1);
        assert.equal(count(pristine, replacement), 0);
        for (const args of [[root], ['--verify', root]]) {
            const result = run(...args); assert.equal(result.status, 0, result.stdout + result.stderr);
            assert.ok(result.stdout.includes('gate ok [failed-request-id] extension.js x0'));
            assert.ok(result.stdout.includes('gate ok [failed-request-id] extension.js x1'));
        }
        const patched = fs.readFileSync(path.join(root, ext), 'utf8');
        const again = run(root); assert.equal(again.status, 0, again.stdout + again.stderr);
        assert.equal(fs.readFileSync(path.join(root, ext), 'utf8'), patched, 'a re-run only verifies');
        assert.equal(count(patched, anchor), 0);
        assert.equal(count(patched, replacement), 1);

        await t.test('before: a failed request shows an id that matches nothing, for every vendor', async () => {
            for (const vendor of ['ezil', 'other']) {
                const { call, sent } = endpoint(pristine, vendor, throws);
                const result = await call();
                assert.equal(result.type, 'failed'); assert.match(sent[0], UUID); assert.match(result.requestId, UUID);
                assert.notEqual(result.requestId, sent[0], vendor);
            }
        });
        await t.test('after: the EZiL failure shows the id its provider received; another vendor still gets a fresh one', async () => {
            const ezil = endpoint(patched, 'ezil', throws);
            const failed = await ezil.call();
            assert.deepEqual({ ...failed, requestId: 'id' }, { type: 'failed', reason: 'provider threw before sending', requestId: 'id', serverRequestId: undefined });
            assert.match(ezil.sent[0], UUID);
            assert.equal(failed.requestId, ezil.sent[0]);
            const other = endpoint(patched, 'other', throws);
            const control = await other.call();
            assert.equal(control.type, 'failed'); assert.match(control.requestId, UUID);
            assert.notEqual(control.requestId, other.sent[0]);
        });
        await t.test('a successful request is unchanged: it already names the id its provider received', async () => {
            for (const [code, vendor] of [[pristine, 'ezil'], [patched, 'ezil'], [patched, 'other']]) {
                const { call, sent } = endpoint(code, vendor, answers);
                const result = await call();
                assert.equal(result.type, 'success'); assert.equal(result.value, 'ok'); assert.equal(result.requestId, sent[0]);
            }
        });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
