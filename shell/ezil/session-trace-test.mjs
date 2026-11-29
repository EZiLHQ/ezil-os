// session-trace-test.mjs — EZiL-authored. `session-trace.js`: the account-keyed trace and the one same-origin fetch
// wrapper that sends it as `x-ezil-trace` (TRACE-PLAN Phase 0, shell item 3).
//
// Run:  node shell/ezil/session-trace-test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { TRACE_HEADER, resetSessionTrace, sessionTrace, traceFetch, tracedInit } from './session-trace.js';
import { createAssignmentVideoTransport } from './assignment-video/transport.js';
import trpc from './ui/Settings/trpc.js';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OS = 'https://os-staging.ezil.work';
const S3 = 'https://ezil-universe-staging-assignment-media-452630323510-aps1.s3.ap-south-1.amazonaws.com';
const signIn = id => { globalThis.window = { __EZIL_BOOT__: id ? { user: { id } } : {} }; };
const headerOf = init => {
    const h = init?.headers;
    if ( h instanceof Headers ) return h.get(TRACE_HEADER);
    if ( Array.isArray(h) ) return h.find(([name]) => name.toLowerCase() === TRACE_HEADER)?.[1] ?? null;
    const key = Object.keys(h ?? {}).find(name => name.toLowerCase() === TRACE_HEADER);
    return key === undefined ? null : h[key];
};

test.beforeEach(() => {
    resetSessionTrace();
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(OS + '/app/code') });
    signIn('user-a');
});

test('one UUIDv4 per account: stable while it is signed in, new for another account, none without one', () => {
    const first = sessionTrace();
    assert.match(first, V4);
    assert.equal(sessionTrace(), first, 'the same account keeps its trace');
    signIn('user-b');
    const second = sessionTrace();
    assert.match(second, V4);
    assert.notEqual(second, first, 'an account switch clears the trace');
    signIn(null);
    assert.equal(sessionTrace(), null, 'no account, no trace');
    signIn('user-a');
    const again = sessionTrace();
    assert.match(again, V4);
    assert.notEqual(again, first, 'coming back to an account starts a new trace, never the old one');
});

test('the shared fallback id is never sent', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => '00000000-0000-4000-8000-000000000000' });
    try {
        assert.equal(sessionTrace(), null);
        assert.equal(tracedInit('/api/shell/session', { method: 'GET' }).headers, undefined);
    } finally {
        if ( original ) Object.defineProperty(globalThis.crypto, 'randomUUID', original); else delete globalThis.crypto.randomUUID;
    }
    assert.match(sessionTrace(), V4, 'a real id is minted again once the generator works');
});

test('same-origin requests carry the header, in the shape the caller gave its headers', () => {
    const trace = sessionTrace();
    const plain = tracedInit('/api/shell/desktop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual(plain.headers, { 'content-type': 'application/json', [TRACE_HEADER]: trace });
    assert.equal(plain.method, 'POST');
    assert.equal(plain.body, '{}');
    assert.equal(headerOf(tracedInit(OS + '/api/trpc/computer.list', undefined)), trace, 'absolute same-origin, no init');
    assert.equal(headerOf(tracedInit(new URL('/api/x', OS), {})), trace, 'a URL object');
    const fromHeaders = tracedInit('/x', { headers: new Headers({ 'Content-Type': 'application/json' }) });
    assert.equal(fromHeaders.headers.get('content-type'), 'application/json');
    assert.equal(fromHeaders.headers.get(TRACE_HEADER), trace);
    assert.deepEqual(tracedInit('/x', { headers: [['accept', 'x']] }).headers, [['accept', 'x'], [TRACE_HEADER, trace]]);
    const request = new Request(OS + '/api/y', { headers: { accept: 'y' } });
    const fromRequest = tracedInit(request, undefined);
    assert.equal(fromRequest.headers.get('accept'), 'y');
    assert.equal(fromRequest.headers.get(TRACE_HEADER), trace);
});

test('a value the page put in the header is overwritten with the page trace, never forwarded', () => {
    const trace = sessionTrace();
    const injected = tracedInit('/api/shell/session', { headers: { 'X-EZiL-Trace': 'attacker-chosen', accept: 'a' } });
    assert.deepEqual(injected.headers, { accept: 'a', [TRACE_HEADER]: trace });
    assert.equal(tracedInit('/x', { headers: new Headers({ [TRACE_HEADER]: 'nope' }) }).headers.get(TRACE_HEADER), trace);
});

test('cross-origin requests, credential-less requests and pages without an origin are left exactly as written', () => {
    const init = { method: 'PUT', credentials: 'omit', headers: { 'content-type': 'video/webm' } };
    assert.equal(tracedInit(S3 + '/universe-staging/x.webm', init), init, 'the presigned media PUT');
    assert.equal(tracedInit('https://universe-staging.ezil.work/api', { headers: {} }).headers[TRACE_HEADER], undefined);
    assert.equal(tracedInit('/api/shell/x', { credentials: 'omit' }).headers, undefined, 'same origin but no credentials');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: undefined });
    const bare = { method: 'GET' };
    assert.equal(tracedInit('/api/shell/x', bare), bare);
});

test('traceFetch resolves fetch at call time, so a stub sees the traced request', async () => {
    const trace = sessionTrace();
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => { calls.push([input, init]); return Response.json({ result: { data: { json: { ok: 1 } } } }); };
    try {
        await traceFetch('/api/shell/session', { method: 'GET' });
        assert.equal(headerOf(calls[0][1]), trace);
        // trpc.js is one of the wrapped call sites.
        assert.deepEqual(await trpc.query('computer.list'), { ok: true, data: { ok: 1 } });
        assert.equal(calls[1][0], '/api/trpc/computer.list');
        assert.equal(headerOf(calls[1][1]), trace);
    } finally { globalThis.fetch = original; }
});

test('the assignment recorder sends the trace on its control calls and never on the presigned S3 PUT', async () => {
    const trace = sessionTrace();
    const attemptId = '00000000-0000-4000-8000-000000000001', recordingId = '00000000-0000-4000-8000-000000000002';
    const media = Buffer.from('synthetic bounded test segment');
    const sha = createHash('sha256').update(media).digest('hex');
    const putUrl = S3 + '/universe-staging/assignment-media/v1/owner/' + attemptId + '/' + recordingId + '/segments/0/' + sha + '.webm?sig';
    const normal = { recordingId, status: 'recording', startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60000).toISOString() };
    const calls = [];
    const original = globalThis.fetch;
    // No `fetcher` is passed: the transport's own default (the wrapper) is what is under test.
    globalThis.fetch = async (url, options) => {
        if ( options.method === 'PUT' ) { calls.push({ kind: 'put', url, options }); return new Response(null, { status: 200 }); }
        const body = JSON.parse(options.body);
        calls.push({ kind: body.action, url, options });
        const answers = { preflight: { status: 'eligible', attemptId, jobId: '9', expiresAt: normal.deadlineAt }, begin: normal, status: normal, prepare: { putUrl, headers: { 'content-type': 'video/webm' } },
            confirm: { confirmed: true, recordingId, sequence: 0 } };
        return Response.json(answers[body.action]);
    };
    const transport = createAssignmentVideoTransport({ attemptId, repoOpenProof: 'p'.repeat(100), consentVersion: 1, onStop () {} });
    try {
        await transport.begin();
        await transport.upload({ sequence: 0, startMs: 0, endMs: 1000, mimeType: 'video/webm', bytes: media });
        const put = calls.find(call => call.kind === 'put');
        assert.ok(put, 'the segment was PUT');
        assert.equal(new URL(put.url).origin, S3);
        assert.equal(headerOf(put.options), null, 'no trace on the S3 PUT');
        assert.deepEqual(Object.keys(put.options.headers), ['content-type'], 'the PUT carries exactly the signed headers');
        const control = calls.filter(call => call.kind !== 'put');
        assert.deepEqual(control.map(call => call.kind), ['preflight', 'begin', 'prepare', 'confirm']);
        for ( const call of control ) assert.equal(headerOf(call.options), trace, call.kind);
    } finally { transport.dispose(); globalThis.fetch = original; }
});

test('drift guard: every shell request goes through the one wrapper', () => {
    const root = new URL('./', import.meta.url);
    const offenders = [];
    const walk = dir => {
        for ( const name of readdirSync(dir) ) {
            const path = new URL(name, dir);
            if ( statSync(path).isDirectory() ) { if ( name !== 'node_modules' ) walk(new URL(name + '/', dir)); continue; }
            if ( ! name.endsWith('.js') || name === 'session-trace.js' ) continue;
            readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
                const code = line.replace(/\/\/.*$/, '');
                if ( /^\s*\*/.test(line) ) return;
                if ( /(^|[^.\w])fetch\s*\(|(globalThis|window|self)\.fetch\b/.test(code) ) offenders.push(`${path.pathname.slice(root.pathname.length)}:${i + 1}`);
            });
        }
    };
    walk(root);
    assert.deepEqual(offenders, [], 'call traceFetch (./session-trace.js) instead of fetch');
});
