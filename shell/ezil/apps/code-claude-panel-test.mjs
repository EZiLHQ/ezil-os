import assert from 'node:assert/strict';
import { CLAUDE_PANEL_HINT, CLAUDE_PANEL_LABEL, CLAUDE_PANEL_SHORT, claudePanelMessage, createClaudePanelAction }
    from './code-claude-panel.js';

const ENDPOINT = '/api/shell/claude-panel-intent';
const calls = [];
const notices = [];
const busy = [];
let reply = async () => ({ ok: true, json: async () => ({ ok: true, operationId: 'op-1', notAfter: 1_800_000_000_000 }) });
let timers = 0;
const action = createClaudePanelAction({ endpoint: ENDPOINT, computerId: 'computer-1', formatTime: () => '14:32',
    notice: (m) => notices.push(m), busy: (b) => busy.push(b),
    fetch: async (url, init) => { calls.push({ url, init }); return reply(url, init); },
    timeout: () => ++timers, clear: () => {} });

// The label names the action; the visible text is inside it (label in name).
assert.ok(CLAUDE_PANEL_LABEL.includes(CLAUDE_PANEL_SHORT));
assert.match(CLAUDE_PANEL_HINT, /own Claude sign-in is not used or changed/);

// Nothing happens until the owner clicks: no timer, no request.
assert.equal(calls.length, 0);
assert.equal(timers, 0);

await action.open();
assert.equal(calls.length, 1);
assert.equal(calls[0].url, ENDPOINT);
assert.equal(calls[0].init.method, 'POST');
assert.equal(calls[0].init.credentials, 'same-origin');
assert.deepEqual(JSON.parse(calls[0].init.body), { computerId: 'computer-1' }, 'the browser sends only the computer');
assert.deepEqual(busy, [true, false]);
assert.equal(notices.at(-1).tone, 'on');
assert.match(notices.at(-1).text, /on until 14:32/);
assert.match(notices.at(-1).text, new RegExp(`choose ${CLAUDE_PANEL_LABEL} again`));

// Overlapping clicks send one request.
let resolve;
reply = () => new Promise((done) => { resolve = done; });
const pending = action.open();
await action.open();
assert.equal(calls.length, 2, 'a second click while one is pending sends nothing');
resolve({ ok: false, json: async () => ({ error: { code: 'claude_panel_computer_changed', message: 'ignored server text' } }) });
await pending;
assert.equal(notices.at(-1).tone, 'error');
assert.match(notices.at(-1).text, /computer changed/);

// Each refusal has its own sentence; unknown codes and transport failures get the generic one. Server text is never shown.
for (const [code, pattern] of [['UNAUTHORIZED', /sign-in has expired/], ['NOT_FOUND', /not found/],
    ['claude_panel_unsupported', /not available on this computer/], ['claude_panel_not_enabled', /not turned on yet/],
    ['claude_panel_model_not_offered', /models are not offered/], ['claude_panel_unavailable', /could not start/],
    ['toString', /could not start/], ['<b>x</b>', /could not start/]]) {
    assert.match(claudePanelMessage(false, { error: { code, message: 'SERVER' } }).text, pattern, code);
    assert.doesNotMatch(claudePanelMessage(false, { error: { code, message: 'SERVER' } }).text, /SERVER/);
}
assert.equal(claudePanelMessage(true, { ok: true, notAfter: 1.5 }).tone, 'error', 'a malformed success is not "on"');
assert.equal(claudePanelMessage(true, null).tone, 'error');
reply = async () => { throw new TypeError('offline'); };
await action.open();
assert.match(notices.at(-1).text, /could not start/);
assert.equal(calls.length, 3, 'a failure is never retried by itself');

// A closed window cancels the pending request and paints nothing afterwards.
let pendingSignal;
reply = (url, init) => new Promise((_, fail) => { init.signal.addEventListener('abort', () => fail(new Error('aborted'))); });
const closing = (async () => {
    const original = calls.length;
    const p = action.open();
    pendingSignal = calls[original]?.init.signal;
    return p;
})();
const before = notices.length;
action.dispose();
await closing;
assert.equal(pendingSignal.aborted, true);
assert.equal(notices.length, before, 'a closed window paints nothing');
await action.open();
assert.equal(calls.length, 4, 'a closed window never sends');
console.log('Code Claude panel action checks passed');
