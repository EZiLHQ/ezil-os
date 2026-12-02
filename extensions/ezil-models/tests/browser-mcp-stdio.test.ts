import { describe, expect, test } from 'bun:test';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { hasBrowserCapability, serveBrowserMcp, type BrowserRequest } from '../src/browser-mcp-stdio';

const cap = 'a'.repeat(43);

function session(request: BrowserRequest) {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const responses = lines[Symbol.asyncIterator]();
    serveBrowserMcp(input, output, cap, request);
    const send = (message: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return {
        send,
        receive: async () => JSON.parse((await responses.next()).value),
        close: () => { input.end(); lines.close(); output.end(); },
    };
}

async function initialize(mcp: ReturnType<typeof session>) {
    mcp.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect((await mcp.receive()).result).toMatchObject({
        protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'ezil-browser' },
    });
    mcp.send({ method: 'notifications/initialized' });
}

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
        const mcp = session((async (url, init) => {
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

    test('lists the session tools only when the sidecar says they are on; an unreachable sidecar is asked again', async () => {
        let answer: 'down' | 'on' = 'down';
        let asked = 0;
        const mcp = session((async (url, init) => {
            expect(String(url)).toBe('http://127.0.0.1:9223/internal/code/browser/session/status');
            expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + cap);
            asked++;
            if (answer === 'down') throw new TypeError('connection refused');
            return Response.json({ ok: true, enabled: true });
        }));
        try {
            await initialize(mcp);
            const names = async (id: number) => {
                mcp.send({ id, method: 'tools/list' });
                return (await mcp.receive()).result.tools.map((tool: { name: string }) => tool.name);
            };
            expect(await names(2)).toEqual(['browser_open_url']);
            answer = 'on';
            expect(await names(3)).toEqual(['browser_open_url', 'browser_launch', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_close']);
            expect(await names(4)).toHaveLength(6);
            expect(asked).toBe(2);
        } finally { mcp.close(); }
    });

    test('drives a disposable session through fixed localhost operations and returns only closed receipt fields', async () => {
        const sessionId = 'S'.repeat(22);
        const ref = 'R'.repeat(22);
        const seen: { path: string; body: Record<string, unknown> }[] = [];
        const mcp = session((async (url, init) => {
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
        const mcp = session((async (_url, init) => {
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
        const mcp = session((async (url, init) => new Promise<Response>(answer => {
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
