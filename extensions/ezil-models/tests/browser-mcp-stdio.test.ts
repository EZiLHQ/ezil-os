import { describe, expect, test } from 'bun:test';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { browserDefinitionVersion, hasBrowserCapability, serveBrowserMcp, statusTiming, type BrowserRequest, type StatusTiming } from '../src/browser-mcp-stdio';

const cap = 'a'.repeat(43);
const allSix = ['browser_open_url', 'browser_launch', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_close'];

/**
 * An older desktop image: its sidecar has no Playwright lane, so the Playwright status route answers 404 and the
 * `ezil-browser-tools/1` tools follow. That request is answered here, before the stub sees it, so it is neither counted
 * nor recorded; browser-mcp-playwright.test.ts covers the Playwright lane.
 */
function olderSidecar(stub: BrowserRequest): BrowserRequest {
    return async (url, init) => String(url) === 'http://127.0.0.1:9223/internal/code/browser/mcp/status'
        ? new Response(null, { status: 404 }) : stub(url, init);
}

function session(request: BrowserRequest, timing?: StatusTiming) {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const responses = lines[Symbol.asyncIterator]();
    serveBrowserMcp(input, output, cap, request, timing);
    const send = (message: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return {
        send,
        receive: async () => JSON.parse((await responses.next()).value),
        close: () => { input.end(); lines.close(); output.end(); },
    };
}

async function initialize(mcp: ReturnType<typeof session>) {
    mcp.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const { result } = await mcp.receive();
    expect(result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'ezil-browser' } });
    // The client must know the list can change, so a late sidecar's session tools are fetched without a restart.
    expect(result.capabilities).toEqual({ tools: { listChanged: true } });
    mcp.send({ method: 'notifications/initialized' });
}

async function listNames(mcp: ReturnType<typeof session>, id: number): Promise<string[]> {
    mcp.send({ id, method: 'tools/list' });
    const reply = await mcp.receive();
    expect(reply.id).toBe(id);
    return reply.result.tools.map((tool: { name: string }) => tool.name);
}

/** Proves nothing else (e.g. a list_changed) was written before this point: the very next line is the ping's reply. */
async function nothingPending(mcp: ReturnType<typeof session>, id: number) {
    mcp.send({ id, method: 'ping' });
    expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: {} });
}

/** A sidecar that refuses connections until `upAt`, then answers `status` with `answer`. */
function lateSidecar(upAt: number, answer: () => Response) {
    const seen = { asked: 0 };
    const request: BrowserRequest = olderSidecar(async url => {
        expect(String(url)).toBe('http://127.0.0.1:9223/internal/code/browser/session/status');
        seen.asked++;
        if (Date.now() < upAt) throw new TypeError('connection refused');
        return answer();
    });
    return { seen, request };
}

const fast: StatusTiming = { replyWaitMs: 300, retryMs: 20, backgroundMs: 3000 };

function open(mcp: ReturnType<typeof session>, args: object, id = 3) {
    mcp.send({ id, method: 'tools/call', params: { name: 'browser_open_url', arguments: args } });
}

describe('Code Browser MCP', () => {
    test('requires the trusted launch gate and capability', () => {
        expect(hasBrowserCapability({})).toBe(false);
        expect(hasBrowserCapability({ EZIL_CODE_BROWSER_MCP_TOKEN: cap })).toBe(false);
        expect(hasBrowserCapability({ EZIL_CODE_BROWSER_MCP: 'on', EZIL_CODE_BROWSER_MCP_TOKEN: cap + '\n' })).toBe(false);
        expect(hasBrowserCapability({ EZIL_CODE_BROWSER_MCP: 'on', EZIL_CODE_BROWSER_MCP_TOKEN: cap })).toBe(true);
    });

    test('lists a URL-only tool and calls the fixed localhost operation with the boot token', async () => {
        let requestId: string | undefined;
        const mcp = session(olderSidecar(async (url, init) => {
            // The session tools are off on this desktop: the sidecar has no status route for them.
            if (String(url).endsWith('/session/status')) return new Response(null, { status: 404 });
            expect(url).toBe('http://127.0.0.1:9223/internal/code/browser/open-url');
            expect(init?.redirect).toBe('error');
            expect(init?.method).toBe('POST');
            expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + cap);
            expect(new Headers(init?.headers).has('origin')).toBe(false);
            const body = JSON.parse(String(init?.body));
            requestId = body.requestId;
            expect(Object.keys(body).sort()).toEqual(['requestId', 'timeoutMs', 'url']);
            expect(body.url).toBe('http://127.0.0.1:3032/fixture');
            expect(body.timeoutMs).toBe(15000);
            return Response.json({
                ok: true, runId: requestId, finalUrl: body.url, title: 'Project Fixture', httpStatus: 404, elapsedMs: 4,
                debug: cap,
            });
        }));
        try {
            await initialize(mcp);
            mcp.send({ id: 2, method: 'tools/list' });
            const list = await mcp.receive();
            expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['browser_open_url']);
            expect(Object.keys(list.result.tools[0].inputSchema.properties).sort()).toEqual(['timeoutMs', 'url']);
            open(mcp, { url: 'http://127.0.0.1:3032/fixture' });
            const { result } = await mcp.receive();
            expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
            expect(result.isError).toBe(false);
            expect(result.structuredContent).toEqual({
                ok: true, runId: requestId, finalUrl: 'http://127.0.0.1:3032/fixture',
                title: 'Project Fixture', httpStatus: 404, elapsedMs: 4,
            });
            expect(JSON.stringify(result)).not.toContain(cap);
        } finally { mcp.close(); }
    });

    test('refuses a computer selector, an invalid scheme and out-of-range timeout before dispatch', async () => {
        let calls = 0;
        const mcp = session((async () => { calls++; return Response.error(); }));
        try {
            await initialize(mcp);
            for (const args of [
                { url: 'https://example.test/', computerId: 'other-computer' },
                { url: 'file:///etc/hosts' },
                { url: 'https://user:pass@example.test' },
                { url: 'https://example.test/', timeoutMs: 30001 },
            ]) {
                open(mcp, args);
                expect((await mcp.receive()).error.code).toBe(-32602);
            }
            expect(calls).toBe(0);
        } finally { mcp.close(); }
    });

    test('preserves a scoped failure receipt and withholds unexpected data on transport failure', async () => {
        let calls = 0;
        const mcp = session((async (_url, init) => {
            if (++calls === 2) return Response.json({ message: cap }, { status: 401 });
            return Response.json({
                ok: false, runId: JSON.parse(String(init?.body)).requestId,
                error: 'destination_denied', stage: 'destination', retryable: false,
            });
        }));
        try {
            await initialize(mcp);
            open(mcp, { url: 'https://example.test/' });
            const failure = (await mcp.receive()).result;
            expect(failure.isError).toBe(true);
            expect(failure.structuredContent).toMatchObject({ error: 'destination_denied', stage: 'destination' });
            open(mcp, { url: 'https://example.test/' }, 4);
            const transport = (await mcp.receive()).result;
            expect(transport.structuredContent).toMatchObject({ error: 'browser_unavailable', retryable: false });
            expect(JSON.stringify(transport)).not.toContain(cap);
        } finally { mcp.close(); }
    });

    test('withholds a cross-origin receipt and preserves a canonical busy failure', async () => {
        let calls = 0;
        const mcp = session(async (_url, init) => {
            const runId = JSON.parse(String(init.body)).requestId;
            if (++calls === 1) return Response.json({
                ok: true, runId, finalUrl: 'https://other.test/fixture', title: 'Other',
                httpStatus: 200, elapsedMs: 12,
            });
            return Response.json({ ok: false, runId, error: 'browser_busy', stage: 'runtime', retryable: true });
        });
        try {
            await initialize(mcp);
            open(mcp, { url: 'https://example.test/' });
            const denied = (await mcp.receive()).result;
            expect(denied.structuredContent.error).toBe('browser_unavailable');
            expect(JSON.stringify(denied)).not.toContain('other.test');
            open(mcp, { url: 'https://example.test/' }, 4);
            expect((await mcp.receive()).result.structuredContent)
                .toMatchObject({ error: 'browser_busy', stage: 'runtime', retryable: true });
        } finally { mcp.close(); }
    });

    test('the definition version is a per-boot hash of the capability, never the capability', () => {
        const other = 'b'.repeat(43);
        const version = browserDefinitionVersion(cap);
        expect(version).toMatch(/^[A-Za-z0-9_-]{16}$/);
        expect(browserDefinitionVersion(cap)).toBe(version); // stable within a boot: VS Code restarts a server whose definition changes
        expect(browserDefinitionVersion(other)).not.toBe(version);
        for (const token of [cap, other]) {
            const derived = browserDefinitionVersion(token);
            expect(token).not.toContain(derived);
            expect(derived).not.toContain(token.slice(0, 8));
        }
        // Domain-separated: not a prefix of the bare hash of the capability.
        expect(new Bun.CryptoHasher('sha256').update(cap).digest('base64url')).not.toStartWith(version);
    });

    test('the production status wait stays a few seconds; the background window outlasts a late sidecar', () => {
        // The workbench holds the first Agent request on this reply with no timeout, showing Skip after 2.5 s.
        expect(statusTiming.replyWaitMs).toBeGreaterThanOrEqual(2500);
        expect(statusTiming.replyWaitMs).toBeLessThanOrEqual(10_000);
        expect(statusTiming.backgroundMs).toBeGreaterThanOrEqual(60_000);
    });

    test('lists the session tools only when the sidecar says they are on, with the boot capability', async () => {
        const seen: { auth?: string | null } = {};
        const mcp = session(olderSidecar(async (url, init) => {
            expect(String(url)).toBe('http://127.0.0.1:9223/internal/code/browser/session/status');
            seen.auth = new Headers(init?.headers).get('authorization');
            return Response.json({ ok: true, enabled: true });
        }));
        try {
            await initialize(mcp);
            expect(await listNames(mcp, 2)).toEqual(allSix);
            expect(seen.auth).toBe('Bearer ' + cap);
            await nothingPending(mcp, 3);
        } finally { mcp.close(); }
    });

    test('a slow sidecar inside the bound: the first tools/list already has all six tools and no list_changed follows', async () => {
        // Refused for 150 ms, then each status answer itself takes 100 ms; the bound is 1 s.
        let asked = 0;
        const upAt = Date.now() + 150;
        const mcp = session((async () => {
            asked++;
            if (Date.now() < upAt) throw new TypeError('connection refused');
            await Bun.sleep(100);
            return Response.json({ ok: true, enabled: true });
        }), { ...fast, replyWaitMs: 1000 });
        try {
            await initialize(mcp);
            const started = Date.now();
            mcp.send({ id: 2, method: 'tools/list' });
            mcp.send({ id: 3, method: 'tools/list' }); // a concurrent list shares the one status loop
            const replies = [await mcp.receive(), await mcp.receive()];
            expect(replies.map(r => r.id).sort()).toEqual([2, 3]);
            for (const reply of replies) expect(reply.result.tools.map((t: { name: string }) => t.name)).toEqual(allSix);
            expect(Date.now() - started).toBeLessThan(1000);
            expect(asked).toBeGreaterThan(1);
            const before = asked;
            await Bun.sleep(100);
            await nothingPending(mcp, 4);
            expect(await listNames(mcp, 5)).toEqual(allSix);
            expect(asked).toBe(before); // a definite answer is kept; nobody asks again
        } finally { mcp.close(); }
    });

    test('a sidecar up after the bound: one tool now, then exactly one list_changed, then all six', async () => {
        const { seen, request } = lateSidecar(Date.now() + 600, () => Response.json({ ok: true, enabled: true }));
        const mcp = session(request, fast);
        try {
            await initialize(mcp);
            const started = Date.now();
            expect(await listNames(mcp, 2)).toEqual(['browser_open_url']);
            expect(Date.now() - started).toBeGreaterThanOrEqual(fast.replyWaitMs - 20);
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
            expect(Date.now() - started).toBeGreaterThanOrEqual(550);
            expect(await listNames(mcp, 3)).toEqual(allSix);
            const asked = seen.asked;
            await Bun.sleep(200);
            await nothingPending(mcp, 4);
            expect(seen.asked).toBe(asked);
        } finally { mcp.close(); }
    });

    test('a sidecar without session tools (404, or enabled false) never lists them and never notifies', async () => {
        for (const answer of [() => new Response(null, { status: 404 }), () => Response.json({ ok: true, enabled: false })]) {
            // Late as well, so the reply goes out before the definite "no": still no notification afterwards.
            const { seen, request } = lateSidecar(Date.now() + 400, answer);
            const mcp = session(request, fast);
            try {
                await initialize(mcp);
                expect(await listNames(mcp, 2)).toEqual(['browser_open_url']);
                await Bun.sleep(800); // past the sidecar's start (400 ms) plus one background retry gap (160 ms)
                await nothingPending(mcp, 3);
                const asked = seen.asked;
                expect(await listNames(mcp, 4)).toEqual(['browser_open_url']);
                await Bun.sleep(100);
                await nothingPending(mcp, 5);
                expect(seen.asked).toBe(asked); // the definite "no" is kept
            } finally { mcp.close(); }
        }
        const immediate = lateSidecar(0, () => new Response(null, { status: 404 }));
        const mcp = session(immediate.request, fast);
        try {
            await initialize(mcp);
            const started = Date.now();
            expect(await listNames(mcp, 2)).toEqual(['browser_open_url']);
            expect(Date.now() - started).toBeLessThan(fast.replyWaitMs); // a definite answer is not held for the bound
            await Bun.sleep(150);
            await nothingPending(mcp, 3);
            expect(immediate.seen.asked).toBe(1);
        } finally { mcp.close(); }
    });

    test('a sidecar that never answers: asking stops after the background window, and a later list asks again', async () => {
        const { seen, request } = lateSidecar(Number.POSITIVE_INFINITY, () => Response.json({ ok: true, enabled: true }));
        const mcp = session(request, { replyWaitMs: 100, retryMs: 10, backgroundMs: 300 });
        try {
            await initialize(mcp);
            expect(await listNames(mcp, 2)).toEqual(['browser_open_url']);
            await Bun.sleep(400);
            const stopped = seen.asked;
            await Bun.sleep(150);
            expect(seen.asked).toBe(stopped);
            await nothingPending(mcp, 3);
            expect(await listNames(mcp, 4)).toEqual(['browser_open_url']);
            expect(seen.asked).toBeGreaterThan(stopped);
        } finally { mcp.close(); }
    });

    test('closing the connection stops the background status loop and any in-flight status request', async () => {
        let asked = 0;
        const aborted = Promise.withResolvers<void>();
        const mcp = session((async (_url, init) => {
            asked++;
            if (asked < 3) throw new TypeError('connection refused');
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => { aborted.resolve(); reject(new Error('aborted')); }, { once: true });
            });
        }), { replyWaitMs: 50, retryMs: 10, backgroundMs: 60_000 });
        await initialize(mcp);
        expect(await listNames(mcp, 2)).toEqual(['browser_open_url']);
        for (let count = 0; count < 100 && asked < 3; count++) await Bun.sleep(10);
        expect(asked).toBe(3);
        const closedAt = Date.now();
        mcp.close();
        await aborted.promise;
        expect(Date.now() - closedAt).toBeLessThan(1000); // aborted by the close, not by its own 3 s timeout
        await Bun.sleep(150);
        expect(asked).toBe(3);
    });

    test('drives a disposable session through fixed localhost operations and returns only closed receipt fields', async () => {
        const sessionId = 'S'.repeat(22);
        const ref = 'R'.repeat(22);
        const seen: { path: string; body: Record<string, unknown> }[] = [];
        const mcp = session(olderSidecar(async (url, init) => {
            expect(init?.redirect).toBe('error');
            expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + cap);
            expect(new Headers(init?.headers).has('origin')).toBe(false);
            const body = JSON.parse(String(init?.body));
            const path = String(url).replace('http://127.0.0.1:9223/internal/code/browser/session/', '');
            seen.push({ path, body });
            const runId = body.requestId;
            if (path === 'launch' || path === 'navigate') return Response.json({
                ok: true, runId, sessionId, finalUrl: 'http://127.0.0.1:3032/fixture', title: 'Fixture', httpStatus: 200, elapsedMs: 9, debug: cap,
            });
            if (path === 'snapshot') return Response.json({
                ok: true, runId, sessionId, pageUrl: 'http://127.0.0.1:3032/fixture', title: 'Fixture',
                elements: [{ ref, kind: 'button', label: 'Mark done', selector: '#private' }],
            });
            if (path === 'click') return Response.json({ ok: true, runId, sessionId, pageUrl: 'http://127.0.0.1:3032/fixture', title: 'Clicked' });
            return Response.json({ ok: true, runId, sessionId, closed: true, cookies: cap });
        }));
        const call = async (name: string, args: object, id: number) => {
            mcp.send({ id, method: 'tools/call', params: { name, arguments: args } });
            return (await mcp.receive()).result;
        };
        try {
            await initialize(mcp);
            const launched = await call('browser_launch', { url: 'http://127.0.0.1:3032/fixture?q=1#top' }, 3);
            expect(launched.isError).toBe(false);
            expect(launched.structuredContent).toEqual({
                ok: true, runId: seen[0]!.body.requestId, sessionId, finalUrl: 'http://127.0.0.1:3032/fixture',
                title: 'Fixture', httpStatus: 200, elapsedMs: 9,
            });
            expect(seen[0]!.body).toEqual({ requestId: seen[0]!.body.requestId, url: 'http://127.0.0.1:3032/fixture?q=1#top', timeoutMs: 15000 });
            const snapshot = await call('browser_snapshot', { sessionId }, 4);
            expect(snapshot.structuredContent.elements).toEqual([{ ref, kind: 'button', label: 'Mark done' }]);
            expect((await call('browser_click', { sessionId, ref }, 5)).structuredContent.title).toBe('Clicked');
            expect((await call('browser_navigate', { sessionId, url: 'http://127.0.0.1:3032/fixture', timeoutMs: 2000 }, 6)).isError).toBe(false);
            const closed = await call('browser_close', { sessionId }, 7);
            expect(closed.structuredContent).toEqual({ ok: true, runId: seen[4]!.body.requestId, sessionId, closed: true });
            expect(seen.map(({ path, body }) => [path, Object.keys(body).sort()])).toEqual([
                ['launch', ['requestId', 'timeoutMs', 'url']],
                ['snapshot', ['requestId', 'sessionId']],
                ['click', ['ref', 'requestId', 'sessionId']],
                ['navigate', ['requestId', 'sessionId', 'timeoutMs', 'url']],
                ['close', ['requestId', 'sessionId']],
            ]);
            for (const result of [launched, snapshot, closed]) expect(JSON.stringify(result)).not.toContain(cap);
        } finally { mcp.close(); }
    });

    test('refuses malformed session arguments before dispatch and withholds a receipt for another session', async () => {
        let calls = 0;
        const mcp = session(olderSidecar(async (_url, init) => {
            calls++;
            const runId = JSON.parse(String(init?.body)).requestId;
            return Response.json({ ok: true, runId, sessionId: 'O'.repeat(22), closed: true });
        }));
        try {
            await initialize(mcp);
            const sessionId = 'S'.repeat(22);
            for (const [id, name, args] of [
                [3, 'browser_launch', { url: 'javascript:alert(1)' }],
                [4, 'browser_launch', { url: 'https://example.test/', sessionId }],
                [5, 'browser_click', { sessionId, ref: 'e1' }],
                [6, 'browser_snapshot', { sessionId: '../../other' }],
                [7, 'browser_navigate', { sessionId, url: 'https://user:pw@example.test/' }],
                [8, 'browser_attach', { sessionId }],
                [9, 'browser_close', {}],
            ] as const) {
                mcp.send({ id, method: 'tools/call', params: { name, arguments: args } });
                expect((await mcp.receive()).error.code).toBe(-32602);
            }
            expect(calls).toBe(0);
            mcp.send({ id: 10, method: 'tools/call', params: { name: 'browser_close', arguments: { sessionId } } });
            const other = (await mcp.receive()).result;
            expect(other.structuredContent).toMatchObject({ ok: false, error: 'browser_unavailable' });
            expect(JSON.stringify(other)).not.toContain('O'.repeat(22));
        } finally { mcp.close(); }
    });

    test('a stalled sidecar: ordinary calls cap at 16, Close keeps bounded reserved capacity and coalesces per session', async () => {
        const stalled: { path: string; body: Record<string, unknown>; answer: (r: Response) => void }[] = [];
        const mcp = session(olderSidecar(async (url, init) => new Promise<Response>(answer => {
            stalled.push({ path: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)), answer });
        })));
        const call = (id: number, name: string, args: object) => mcp.send({ id, method: 'tools/call', params: { name, arguments: args } });
        const [s1, s2, s3] = ['A', 'B', 'C'].map(c => c.repeat(22));
        try {
            await initialize(mcp);
            for (let id = 10; id < 26; id++) call(id, 'browser_snapshot', { sessionId: s1 });
            await Bun.sleep(20);
            expect(stalled.length).toBe(16);
            call(26, 'browser_snapshot', { sessionId: s1 });
            expect((await mcp.receive())).toMatchObject({ id: 26, error: { code: -32600 } });
            // Close is still accepted while ordinary work is stuck; repeated closes of one session share one request.
            call(30, 'browser_close', { sessionId: s1 });
            call(31, 'browser_close', { sessionId: s1 });
            call(32, 'browser_close', { sessionId: s2 });
            await Bun.sleep(20);
            expect(stalled.filter(r => r.path === 'close').map(r => r.body.sessionId)).toEqual([s1, s2]);
            // A third session would exceed the reserved capacity; so would unbounded waiters on one session.
            call(33, 'browser_close', { sessionId: s3 });
            expect((await mcp.receive())).toMatchObject({ id: 33, error: { code: -32600 } });
            for (let id = 34; id < 39; id++) call(id, 'browser_close', { sessionId: s2 });
            call(39, 'browser_close', { sessionId: s2 });
            expect((await mcp.receive())).toMatchObject({ id: 39, error: { code: -32600 } });
            // A cancelled caller stops waiting; the close it joined still runs and answers the others.
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 31 } });
            await Bun.sleep(10);
            expect(stalled.filter(r => r.path === 'close')).toHaveLength(2);
            // The sidecar recovers: every waiting caller of s1 and s2 gets the same closed receipt, then capacity frees.
            for (const r of stalled.filter(r => r.path === 'close')) {
                r.answer(Response.json({ ok: true, runId: r.body.requestId, sessionId: r.body.sessionId, closed: true }));
            }
            const answered = new Map<number, Record<string, unknown>>();
            for (let i = 0; i < 7; i++) { const m = await mcp.receive(); answered.set(m.id, m.result.structuredContent); }
            expect([...answered.keys()].sort((a, b) => a - b)).toEqual([30, 32, 34, 35, 36, 37, 38]);
            expect(answered.get(30)).toMatchObject({ ok: true, sessionId: s1, closed: true });
            expect(answered.get(38)).toMatchObject({ ok: true, sessionId: s2, closed: true });
            call(40, 'browser_close', { sessionId: s3 });
            await Bun.sleep(20);
            expect(stalled.filter(r => r.path === 'close').map(r => r.body.sessionId)).toEqual([s1, s2, s3]);
        } finally { mcp.close(); }
    });

    test('cancels the local request when the MCP client cancels and keeps the connection usable', async () => {
        const aborted = Promise.withResolvers<void>();
        const mcp = session((async (_url, init) => new Promise<Response>((resolve) => {
            init?.signal?.addEventListener('abort', () => { aborted.resolve(); resolve(Response.error()); }, { once: true });
        })));
        try {
            await initialize(mcp);
            open(mcp, { url: 'https://example.test/' });
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 3 } });
            await aborted.promise;
            mcp.send({ id: 4, method: 'ping' });
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 4, result: {} });
        } finally { mcp.close(); }
    });
});
