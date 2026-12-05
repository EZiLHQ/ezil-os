import assert from 'node:assert/strict';
import { BROWSER_TOOLS_CONTRACT, browserToolsFailure, createBrowserTools } from './browser-tools.js';

const ENDPOINT = '/api/shell/browser-tools';
const calls = [];
let replies = [];
const respond = (status, body) => ({ ok: status >= 200 && status < 300, json: async () => body });
let ids = 0;
let waits = 0;
const tools = createBrowserTools({
    endpoint: ENDPOINT, computerId: 'computer-1', uuid: () => `request-${++ids}`, wait: async () => { waits += 1; },
    fetch: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return replies.shift()(url, init); },
    timeout: () => 0, clear: () => {},
});

// Listing: the browser sends only the computer and the method; only the shared contract's answer is accepted.
replies = [() => respond(200, { contract: BROWSER_TOOLS_CONTRACT, tools: [{ name: 'browser_open_url' }, { name: 'browser_launch' }, { bad: 1 }] })];
assert.deepEqual(await tools.list(), { ok: true, tools: ['browser_open_url', 'browser_launch'] });
assert.equal(calls[0].url, ENDPOINT);
assert.equal(calls[0].init.method, 'POST');
assert.equal(calls[0].init.credentials, 'same-origin');
assert.deepEqual(calls[0].body, { computerId: 'computer-1', method: 'tools/list' }, 'no principal, binding or session is sent');
replies = [() => respond(200, { contract: 'other/1', tools: [] })];
assert.equal((await tools.list()).ok, false);
replies = [() => respond(409, { error: { code: 'browser_tools_unavailable', message: 'SERVER' } })];
assert.deepEqual(await tools.list(), { ok: false, text: browserToolsFailure('browser_tools_unavailable') });

// One call: a fresh request ID, the tool and its arguments, nothing else.
calls.length = 0;
const launched = { ok: true, runId: 'request-1', sessionId: 'S'.repeat(22), finalUrl: 'https://universe-staging.ezil.work/ezil-browser-fixture/v2/a.html',
    title: 'WS2 fixture A', httpStatus: 200, elapsedMs: 10 };
replies = [() => respond(200, { result: launched })];
assert.deepEqual(await tools.call('browser_launch', { url: launched.finalUrl }), { ok: true, result: launched });
assert.deepEqual(calls[0].body, { computerId: 'computer-1', method: 'tools/call', requestId: 'request-1', name: 'browser_launch',
    arguments: { url: launched.finalUrl } });

// A call cut short in transit, or still pending, is asked again under the SAME request ID, at most three times.
calls.length = 0; waits = 0;
replies = [() => { throw new TypeError('offline'); },
    () => respond(200, { result: { ok: false, runId: 'request-2', error: 'request_pending', stage: 'request', retryable: true } }),
    () => respond(200, { result: { ok: true, runId: 'request-2', sessionId: 'S'.repeat(22), pageUrl: launched.finalUrl, title: 'WS2 fixture A done' } })];
assert.equal((await tools.call('browser_click', { sessionId: 'S'.repeat(22), ref: 'R'.repeat(22) })).result.title, 'WS2 fixture A done');
assert.deepEqual(calls.map((call) => call.body.requestId), ['request-2', 'request-2', 'request-2']);
assert.equal(waits, 2);
calls.length = 0;
replies = Array(3).fill(() => respond(200, { result: { ok: false, runId: 'request-3', error: 'browser_unavailable', stage: 'runtime', retryable: true } }));
assert.deepEqual(await tools.call('browser_snapshot', { sessionId: 'S'.repeat(22) }), {
    ok: false, result: { ok: false, runId: 'request-3', error: 'browser_unavailable', stage: 'runtime', retryable: true },
    text: browserToolsFailure('browser_unavailable') });
assert.equal(calls.length, 3, 'never more than three attempts');

// A definite refusal or failure is never retried, and server text is never shown.
for (const [reply, expected] of [
    [() => respond(409, { error: { code: 'IDENTITY_REFRESH_REQUIRED', message: 'SERVER' } }), /Sign in to EZiL again/],
    [() => respond(401, { error: { code: 'UNAUTHORIZED', message: 'SERVER' } }), /sign-in has expired/],
    [() => respond(200, { result: { ok: false, runId: 'x', error: 'browser_session_stale', stage: 'authorization', retryable: false } }), /session has ended/],
    [() => respond(200, { result: { ok: false, runId: 'x', error: 'destination_denied', stage: 'destination', retryable: false } }), /not an approved test address/],
    [() => respond(200, { result: { ok: false, runId: 'x', error: '<b>x</b>', stage: 'runtime', retryable: false } }), /didn't work/],
    [() => respond(200, { result: 'nope' }), /didn't work/],
]) {
    calls.length = 0;
    replies = [reply];
    const answer = await tools.call('browser_snapshot', { sessionId: 'S'.repeat(22) });
    assert.equal(answer.ok, false);
    assert.match(answer.text, expected);
    assert.doesNotMatch(answer.text, /SERVER/);
    assert.equal(calls.length, 1);
}

// A closed window cancels what is in flight and paints nothing afterwards.
calls.length = 0;
replies = [(url, init) => new Promise((_, fail) => { init.signal.addEventListener('abort', () => fail(new Error('aborted'))); })];
const pending = tools.call('browser_snapshot', { sessionId: 'S'.repeat(22) });
await new Promise((done) => setTimeout(done, 0));
const { signal } = calls[0].init;
tools.dispose();
assert.equal(await pending, null);
assert.equal(signal.aborted, true);
assert.equal(await tools.list(), null);
assert.equal(await tools.call('browser_close', { sessionId: 'S'.repeat(22) }), null);
console.log('Browser tools panel checks passed');
