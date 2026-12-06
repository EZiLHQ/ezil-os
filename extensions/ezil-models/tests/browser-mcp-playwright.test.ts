import { describe, expect, test } from 'bun:test';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { browserOpenTool, browserTools } from '../../../app/src/server/browser-tools/contract.js';
import { UPSTREAM_TOOLS } from '../../../app/src/server/browser-tools/playwright-mcp-catalog.js';
import { serveBrowserMcp, type BrowserRequest, type RelayTiming, type StatusTiming } from '../src/browser-mcp-stdio';

// Code's `ezil-browser` built-in under the Playwright MCP catalog (`playwright-mcp/0.0.86+ezil.1`), against a stubbed
// sidecar: every request is recorded by route and answered by the test. No network.

const cap = 'a'.repeat(43);
const base = 'http://127.0.0.1:9223/internal/code/browser/';
const contract = 'playwright-mcp/0.0.86+ezil.1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fast: StatusTiming = { replyWaitMs: 300, retryMs: 20, backgroundMs: 3000 };
const quick: RelayTiming = { callTimeoutMs: 2000, releaseTimeoutMs: 500 };

// What Code lists, written out rather than computed (the server computes it from the codec): the 21 served tools in
// upstream's own listing order, and upstream's opt-in vision tools at their upstream place, after browser_type.
const served = [
    'browser_close', 'browser_resize', 'browser_console_messages', 'browser_handle_dialog', 'browser_emulate_media',
    'browser_find', 'browser_fill_form', 'browser_press_key', 'browser_type', 'browser_navigate', 'browser_navigate_back',
    'browser_network_requests', 'browser_network_request', 'browser_take_screenshot', 'browser_snapshot', 'browser_click',
    'browser_drag', 'browser_hover', 'browser_select_option', 'browser_tabs', 'browser_wait_for',
];
const visionTools = ['browser_mouse_move_xy', 'browser_mouse_click_xy', 'browser_mouse_drag_xy', 'browser_mouse_down', 'browser_mouse_up', 'browser_mouse_wheel'];
const servedWithVision = [...served.slice(0, served.indexOf('browser_type') + 1), ...visionTools, ...served.slice(served.indexOf('browser_type') + 1)];
// The one property EZiL Browser removes from each scoped tool: a file on the sidecar's disk, a second browser context.
const stripped: Record<string, string> = {
    browser_snapshot: 'filename', browser_take_screenshot: 'filename', browser_find: 'filename', browser_console_messages: 'filename',
    browser_network_requests: 'filename', browser_network_request: 'filename', browser_tabs: 'isolatedContext',
};

function upstream(name: string) {
    const tool = UPSTREAM_TOOLS.find(entry => entry.name === name);
    if (!tool) throw new Error('not in the upstream catalog: ' + name);
    return tool;
}

/** Upstream's definition with only EZiL's stripped property removed, from `properties` and from `required`. */
function expected(name: string): Record<string, unknown> {
    const tool = JSON.parse(JSON.stringify(upstream(name)));
    const key = Object.hasOwn(stripped, name) ? stripped[name] : undefined;
    if (key) {
        delete tool.inputSchema.properties[key];
        if (Array.isArray(tool.inputSchema.required)) tool.inputSchema.required = tool.inputSchema.required.filter((k: string) => k !== key);
    }
    return tool;
}

type Seen = { route: string; body: Record<string, unknown>; init: RequestInit };
type Answer = (route: string, body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>;

/** A sidecar that records every request by route (`mcp/status`, `mcp/call`, `session/status`, `open-url`, ...). */
function sidecar(answer: Answer) {
    const seen: Seen[] = [];
    const request: BrowserRequest = async (url, init) => {
        expect(String(url).startsWith(base)).toBe(true);
        const route = String(url).slice(base.length);
        const body = JSON.parse(String(init.body));
        seen.push({ route, body, init });
        return answer(route, body, init);
    };
    return { seen, request, routes: () => seen.map(entry => entry.route), calls: () => seen.filter(entry => entry.route === 'mcp/call') };
}

const lane = (capabilities: string[] = [], extra: object = {}) => Response.json({ ok: true, enabled: true, contract, capabilities, ...extra });
const reply = (body: Record<string, unknown>, result: object) => Response.json({ ok: true, runId: body.requestId, result });
const textResult = (text: string) => ({ content: [{ type: 'text', text }] });
const unavailableText = { content: [{ type: 'text', text: '### Error\nEZiL Browser is unavailable.' }], isError: true };
/** What a call still queued when browser_close arrives is answered with: it is never sent. */
const closedFirst = { content: [{ type: 'text', text: '### Error\nbrowser_close ended this EZiL Browser session before the call ran.' }], isError: true };
/** The Playwright lane is on, and every call is answered with its own name as text. */
const echo: Answer = (route, body) => route === 'mcp/status' ? lane() : reply(body, textResult(String(body.name)));

function session(request: BrowserRequest, timing: StatusTiming = fast, relay: RelayTiming = quick) {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output });
    const responses = lines[Symbol.asyncIterator]();
    serveBrowserMcp(input, output, cap, request, timing, relay);
    const send = (message: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return {
        send,
        receive: async () => JSON.parse((await responses.next()).value),
        call: (id: number, name: string, args?: unknown) => send({ id, method: 'tools/call', params: { name, arguments: args } }),
        close: () => { input.end(); lines.close(); output.end(); },
    };
}
type Session = ReturnType<typeof session>;

async function initialize(mcp: Session) {
    mcp.send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const { result } = await mcp.receive();
    // The lane is not known when initialize answers, so the version names no contract.
    expect(result).toEqual({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'ezil-browser', version: '1.0.0' } });
    mcp.send({ method: 'notifications/initialized' });
}

async function list(mcp: Session, id: number): Promise<Record<string, unknown>[]> {
    mcp.send({ id, method: 'tools/list' });
    const message = await mcp.receive();
    expect(message.id).toBe(id);
    return message.result.tools;
}
const names = (tools: Record<string, unknown>[]) => tools.map(tool => tool.name);

/** Nothing else (a stray reply, a list_changed) was written before this point: the next line is the ping's reply. */
async function nothingPending(mcp: Session, id: number) {
    mcp.send({ id, method: 'ping' });
    expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: {} });
}

async function until(condition: () => boolean, what: string) {
    for (let count = 0; count < 200 && !condition(); count++) await Bun.sleep(5);
    if (!condition()) throw new Error('timed out waiting for ' + what);
}

/** A call the test answers by hand; `aborted` resolves when the server aborts its request. */
type Held = { body: Record<string, unknown>; answer: (response: Response) => void; aborted: Promise<void>; signal: AbortSignal };
function holding(status: object = {}) {
    const held: Held[] = [];
    const stub = sidecar((route, body, init) => {
        if (route === 'mcp/status') return lane([], status);
        return new Promise<Response>(answer => {
            const aborted = Promise.withResolvers<void>();
            init.signal?.addEventListener('abort', () => { aborted.resolve(); answer(Response.error()); }, { once: true });
            held.push({ body, answer, aborted: aborted.promise, signal: init.signal! });
        });
    });
    return { ...stub, held };
}

describe('Code Browser MCP, Playwright MCP catalog', () => {
    test('lists browser_open_url and upstream\'s own definitions of the served tools; scoped ones lose only their one property', async () => {
        const stub = sidecar(route => route === 'mcp/status' ? lane() : Response.error());
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            const tools = await list(mcp, 2);
            expect(names(tools)).toEqual(['browser_open_url', ...served]);
            expect(tools[0]).toEqual(browserOpenTool as unknown as Record<string, unknown>);
            let unchanged = 0;
            for (const tool of tools.slice(1)) {
                const name = String(tool.name);
                // Byte for byte, key order included: upstream's title, annotations and $schema as the catalog holds them.
                expect(JSON.stringify(tool)).toBe(JSON.stringify(expected(name)));
                const key = Object.hasOwn(stripped, name) ? stripped[name] : undefined;
                if (!key) {
                    expect(tool).toEqual(upstream(name) as Record<string, unknown>);
                    unchanged++;
                    continue;
                }
                // Positive control: upstream does define the property the listing leaves out.
                expect(Object.keys(upstream(name).inputSchema.properties ?? {})).toContain(key);
                expect(Object.keys((tool.inputSchema as { properties: object }).properties)).not.toContain(key);
                expect(tool).not.toEqual(upstream(name) as Record<string, unknown>);
            }
            expect(unchanged).toBe(served.length - Object.keys(stripped).length);
            expect((tools.find(tool => tool.name === 'browser_take_screenshot')!.inputSchema as { required: string[] }).required).toEqual(['scale']);
            // The status was asked once, over the boot capability, with nothing but a request id; no v1 status followed.
            expect(stub.routes()).toEqual(['mcp/status']);
            const [status] = stub.seen;
            expect(Object.keys(status!.body)).toEqual(['requestId']);
            expect(status!.body.requestId).toMatch(uuid);
            expect(status!.init.method).toBe('POST');
            expect(status!.init.redirect).toBe('error');
            expect(new Headers(status!.init.headers).get('authorization')).toBe('Bearer ' + cap);
            expect(new Headers(status!.init.headers).get('content-type')).toBe('application/json');
            expect(new Headers(status!.init.headers).has('origin')).toBe(false);
            await nothingPending(mcp, 3);
            expect(names(await list(mcp, 4))).toEqual(['browser_open_url', ...served]);
            expect(stub.routes()).toEqual(['mcp/status']); // a definite answer is kept for the connection
        } finally { mcp.close(); }
    });

    test('lists upstream\'s vision tools only when the sidecar reports that capability; other names add nothing', async () => {
        const listing = async (capabilities: string[]) => {
            const mcp = session(sidecar(route => route === 'mcp/status' ? lane(capabilities) : Response.error()).request);
            try {
                await initialize(mcp);
                return await list(mcp, 2);
            } finally { mcp.close(); }
        };
        const withVision = await listing(['vision']);
        expect(names(withVision)).toEqual(['browser_open_url', ...servedWithVision]);
        for (const name of visionTools) expect(withVision.find(tool => tool.name === name)).toEqual(upstream(name) as Record<string, unknown>);
        expect(names(await listing([]))).toEqual(['browser_open_url', ...served]);
        // Inherited property names, upstream's other opt-ins (omitted by EZiL Browser) and a newer name list nothing more.
        expect(names(await listing(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'pdf', 'devtools', 'vision-2'])))
            .toEqual(['browser_open_url', ...served]);
    });

    test('an older sidecar (404) gets the ezil-browser-tools/1 catalog and calls exactly as before', async () => {
        const v1 = (enabled: boolean) => sidecar((route, body) => {
            if (route === 'mcp/status') return new Response(null, { status: 404 });
            if (route === 'session/status') return enabled ? Response.json({ ok: true, enabled: true }) : new Response(null, { status: 404 });
            return Response.json({ ok: true, runId: body.requestId, sessionId: body.sessionId, closed: true });
        });
        const on = v1(true);
        let mcp = session(on.request);
        try {
            await initialize(mcp);
            const tools = await list(mcp, 2);
            expect(tools).toEqual(browserTools as unknown as Record<string, unknown>[]);
            expect(on.routes()).toEqual(['mcp/status', 'session/status']);
            // browser_close means the v1 tool here: a sessionId, the session route, a closed receipt.
            const sessionId = 'S'.repeat(22);
            mcp.call(3, 'browser_close', { sessionId });
            const closed = (await mcp.receive()).result;
            expect(closed.structuredContent).toEqual({ ok: true, runId: on.seen[2]!.body.requestId, sessionId, closed: true });
            expect(on.routes()).toEqual(['mcp/status', 'session/status', 'session/close']);
            mcp.call(4, 'browser_close', {}); // the Playwright shape is not a v1 call
            expect((await mcp.receive()).error).toEqual({ code: -32602, message: 'Invalid browser tool arguments' });
        } finally { mcp.close(); }
        const off = v1(false);
        mcp = session(off.request);
        try {
            await initialize(mcp);
            expect(await list(mcp, 2)).toEqual([browserOpenTool as unknown as Record<string, unknown>]);
            await nothingPending(mcp, 3);
        } finally { mcp.close(); }
        // A call needs only the lane: with no tools/list, the v1 session status is never asked.
        const callOnly = v1(true);
        mcp = session(callOnly.request);
        try {
            await initialize(mcp);
            mcp.call(2, 'browser_close', { sessionId: 'S'.repeat(22) });
            expect((await mcp.receive()).result.structuredContent).toMatchObject({ ok: true, closed: true });
            expect(callOnly.routes()).toEqual(['mcp/status', 'session/close']);
        } finally { mcp.close(); }
    });

    test('a definite status that is not exactly this contract is the v1 catalog; only this contract lists Playwright', async () => {
        const answers: [string, object][] = [
            ['another contract', { ok: true, enabled: true, contract: 'playwright-mcp/0.0.87+ezil.1', capabilities: [] }],
            ['the lane off', { ok: true, enabled: false, contract, capabilities: [] }],
            ['no capabilities', { ok: true, enabled: true, contract }],
            ['capabilities not strings', { ok: true, enabled: true, contract, capabilities: [1] }],
            ['capabilities not a list', { ok: true, enabled: true, contract, capabilities: 'vision' }],
            ['not ok', { ok: 'true', enabled: true, contract, capabilities: [] }],
        ];
        const listing = async (status: object) => {
            const stub = sidecar(route => route === 'mcp/status' ? Response.json(status) : Response.json({ ok: true, enabled: true }));
            const mcp = session(stub.request);
            try {
                await initialize(mcp);
                return { names: names(await list(mcp, 2)), routes: stub.routes() };
            } finally { mcp.close(); }
        };
        for (const [what, status] of answers) {
            expect({ what, ...(await listing(status)) }).toEqual({ what, names: browserTools.map(tool => tool.name), routes: ['mcp/status', 'session/status'] });
        }
        // Positive control: the same stub with exactly this contract.
        expect(await listing({ ok: true, enabled: true, contract, capabilities: [] })).toEqual({ names: ['browser_open_url', ...served], routes: ['mcp/status'] });
    });

    test('refuses an omitted tool, an unserved name or a stripped argument in upstream\'s error style, without a sidecar call', async () => {
        const stub = sidecar(echo);
        const mcp = session(stub.request);
        const refusal = (message: string) => ({ content: [{ type: 'text', text: '### Error\n' + message }], isError: true });
        try {
            await initialize(mcp);
            const cases: [string, unknown, string][] = [
                ['browser_evaluate', { function: '() => document.cookie' }, 'Tool "browser_evaluate" is not available in EZiL Browser.'],
                ['browser_run_code_unsafe', { code: 'async page => 1' }, 'Tool "browser_run_code_unsafe" is not available in EZiL Browser.'],
                ['browser_file_upload', { paths: ['/etc/passwd'] }, 'Tool "browser_file_upload" is not available in EZiL Browser.'],
                ['browser_mouse_click_xy', { x: 1, y: 1 }, 'Tool "browser_mouse_click_xy" not found.'], // vision is off here
                ['browser_launch', { url: 'https://example.test/' }, 'Tool "browser_launch" not found.'], // a v1 name
                ['browser_snapshot', { filename: 'page.md' }, '"filename" is not available in EZiL Browser.'],
                ['browser_take_screenshot', { scale: 'css', filename: '/tmp/x.png' }, '"filename" is not available in EZiL Browser.'],
                ['browser_tabs', { action: 'new', isolatedContext: 'other' }, '"isolatedContext" is not available in EZiL Browser.'],
                ['browser_click', ['e1'], 'Tool arguments must be an object.'],
            ];
            let id = 2;
            for (const [name, args, message] of cases) {
                mcp.call(++id, name, args);
                expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: refusal(message) });
            }
            expect(stub.calls()).toHaveLength(0);
            // Positive control: a served tool with its own arguments is relayed.
            mcp.call(++id, 'browser_snapshot', { depth: 2 });
            expect((await mcp.receive()).result).toEqual(textResult('browser_snapshot'));
            expect(stub.calls().map(entry => entry.body.name)).toEqual(['browser_snapshot']);
        } finally { mcp.close(); }
    });

    test('relays a fresh requestId, the connection\'s own stable connectionId, the name and the arguments, never a binding', async () => {
        const first = sidecar(echo);
        const second = sidecar(echo);
        const fields = Array.from({ length: 40 }, (_, i) => ({
            target: `e${i}`, name: `Field number ${i} of the signup form`, type: 'textbox', value: `value ${i} `.repeat(4),
            element: `Text box for field ${i}`,
        }));
        const a = session(first.request);
        const b = session(second.request);
        try {
            await initialize(a);
            await initialize(b);
            a.call(2, 'browser_fill_form', { fields });
            expect((await a.receive()).result).toEqual(textResult('browser_fill_form'));
            a.call(3, 'browser_navigate_back');
            expect((await a.receive()).result).toEqual(textResult('browser_navigate_back'));
            b.call(2, 'browser_snapshot', {});
            expect((await b.receive()).result).toEqual(textResult('browser_snapshot'));
            const [fill, back] = first.calls();
            const [other] = second.calls();
            for (const entry of [fill!, back!, other!]) {
                expect(Object.keys(entry.body).sort()).toEqual(['arguments', 'connectionId', 'name', 'requestId']);
                expect(entry.body.requestId).toMatch(uuid);
                expect(entry.body.connectionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
                expect(entry.init.method).toBe('POST');
                expect(entry.init.redirect).toBe('error');
                expect(new Headers(entry.init.headers).get('authorization')).toBe('Bearer ' + cap);
                expect(new Headers(entry.init.headers).get('content-type')).toBe('application/json');
                expect(new Headers(entry.init.headers).has('origin')).toBe(false);
            }
            expect(fill!.body).toMatchObject({ name: 'browser_fill_form', arguments: { fields } });
            expect(back!.body).toMatchObject({ name: 'browser_navigate_back', arguments: {} }); // no arguments: upstream's {}
            expect(back!.body.connectionId).toBe(fill!.body.connectionId);
            expect(back!.body.requestId).not.toBe(fill!.body.requestId);
            expect(other!.body.connectionId).not.toBe(fill!.body.connectionId);
            // That form fits the line limit, which stays 16384; a longer line is refused before anything else.
            expect(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_fill_form', arguments: { fields } } }).length)
                .toBeLessThan(16384);
            a.call(4, 'browser_type', { target: 'e1', text: 'x'.repeat(16400) });
            expect((await a.receive()).error).toEqual({ code: -32600, message: 'Invalid request' });
            expect(first.calls()).toHaveLength(2);
        } finally { a.close(); b.close(); }
    });

    test('answers with upstream\'s CallToolResult as sent: image parts kept, isError only where upstream set it', async () => {
        const png = Buffer.from('\x89PNG\r\n\x1a\n-pixels-', 'latin1').toString('base64');
        const large = Buffer.alloc(4 * 1024 * 1024, 7).toString('base64'); // a full-size screenshot, about 5.6 MB as base64
        const results: object[] = [
            { content: [{ type: 'text', text: '### Result\nTook the screenshot' }, { type: 'image', data: png, mimeType: 'image/png' }] },
            { content: [{ type: 'text', text: '### Error\nTimeout 5000ms exceeded.' }], isError: true },
            { content: [{ type: 'text', text: 'ok' }], isError: false },
            { content: [{ type: 'image', data: png, mimeType: 'image/jpeg' }, { type: 'image', data: png, mimeType: 'image/webp' }] },
            { content: [{ type: 'text', text: '### Page\n- Page URL: http://127.0.0.1:3032/' }, { type: 'image', data: large, mimeType: 'image/png' }] },
        ];
        let next = 0;
        const stub = sidecar((route, body) => route === 'mcp/status' ? lane() : reply(body, results[next++]!));
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            for (let i = 0; i < results.length; i++) {
                mcp.call(10 + i, 'browser_take_screenshot', { scale: 'css' });
                const message = await mcp.receive();
                expect(message.id).toBe(10 + i);
                expect(message.result).toEqual(results[i]);
                expect(Object.keys(message.result)).toEqual(Object.keys(results[i]!)); // an omitted isError stays omitted
            }
        } finally { mcp.close(); }
    });

    test('rebuilds the result from its closed fields: anything upstream does not send is dropped', async () => {
        const stub = sidecar((route, body) => route === 'mcp/status' ? lane() : reply(body, {
            content: [{ type: 'text', text: 'x', debug: cap }], isError: false, structuredContent: { cap }, _meta: { cap },
        }));
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(2, 'browser_snapshot');
            const { result } = await mcp.receive();
            expect(result).toEqual({ content: [{ type: 'text', text: 'x' }], isError: false });
            expect(JSON.stringify(result)).not.toContain(cap);
        } finally { mcp.close(); }
    });

    test('a malformed, mismatched or failed reply reads as upstream-style error text; a failure names its code', async () => {
        const png = Buffer.from('png').toString('base64');
        const ok = (body: Record<string, unknown>, result: unknown) => Response.json({ ok: true, runId: body.requestId, result });
        const bad: [string, (body: Record<string, unknown>) => Response | Promise<Response>][] = [
            ['HTTP 500', () => new Response('{}', { status: 500 })],
            ['HTTP 401', body => Response.json({ ok: true, runId: body.requestId, result: textResult(cap) }, { status: 401 })],
            ['not JSON', () => new Response('<html>')],
            ['no body', () => new Response(null)],
            ['transport failure', () => { throw new TypeError('connection refused'); }],
            ['another runId on success', () => Response.json({ ok: true, runId: crypto.randomUUID(), result: textResult('x') })],
            ['another runId on failure', () => Response.json({ ok: false, runId: crypto.randomUUID(), error: 'browser_busy', stage: 'runtime', retryable: true })],
            ['no runId', () => Response.json({ ok: true, result: textResult('x') })],
            ['ok not true', body => Response.json({ ok: 'yes', runId: body.requestId, result: textResult('x') })],
            ['no result', body => Response.json({ ok: true, runId: body.requestId })],
            ['content not a list', body => ok(body, { content: 'x' })],
            ['a resource part', body => ok(body, { content: [{ type: 'resource', resource: { uri: 'file:///etc/passwd', text: 'x' } }] })],
            ['an audio part', body => ok(body, { content: [{ type: 'audio', data: png, mimeType: 'audio/wav' }] })],
            ['a text part without text', body => ok(body, { content: [{ type: 'text' }] })],
            ['an image that is not base64', body => ok(body, { content: [{ type: 'image', data: 'not base64!', mimeType: 'image/png' }] })],
            ['an image of another type', body => ok(body, { content: [{ type: 'image', data: png, mimeType: 'image/svg+xml' }] })],
            ['isError not a boolean', body => ok(body, { content: [{ type: 'text', text: 'x' }], isError: 'yes' })],
            ['a reply over 8 MiB', body => ok(body, textResult('x'.repeat(8 * 1024 * 1024 + 1)))],
            ['an unknown failure code', body => Response.json({ ok: false, runId: body.requestId, error: 'kaboom', stage: 'runtime', retryable: false })],
            ['an unknown failure stage', body => Response.json({ ok: false, runId: body.requestId, error: 'browser_busy', stage: 'nowhere', retryable: false })],
            ['a failure without retryable', body => Response.json({ ok: false, runId: body.requestId, error: 'browser_busy', stage: 'runtime' })],
        ];
        const good: [string, (body: Record<string, unknown>) => Response, object][] = [
            ['a result', body => ok(body, textResult('fine')), textResult('fine')],
            ['a retryable failure', body => Response.json({ ok: false, runId: body.requestId, error: 'browser_busy', stage: 'runtime', retryable: true }),
                { content: [{ type: 'text', text: '### Error\nEZiL Browser failed: browser_busy (stage runtime, retryable).' }], isError: true }],
            ['a final failure', body => Response.json({ ok: false, runId: body.requestId, error: 'navigation_timeout', stage: 'navigation', retryable: false }),
                { content: [{ type: 'text', text: '### Error\nEZiL Browser failed: navigation_timeout (stage navigation).' }], isError: true }],
        ];
        const scripted: ((body: Record<string, unknown>) => Response | Promise<Response>)[] = [...bad.map(([, answer]) => answer), ...good.map(([, answer]) => answer)];
        let next = 0;
        const mcp = session(sidecar((route, body) => route === 'mcp/status' ? lane() : scripted[next++]!(body)).request);
        try {
            await initialize(mcp);
            let id = 100;
            for (const [what] of bad) {
                mcp.call(++id, 'browser_snapshot');
                const message = await mcp.receive();
                expect({ what, id: message.id, result: message.result }).toEqual({ what, id, result: unavailableText });
                expect(JSON.stringify(message)).not.toContain(cap);
            }
            // Positive controls through the same harness: a well-formed reply and two named failures.
            for (const [what, , result] of good) {
                mcp.call(++id, 'browser_snapshot');
                expect({ what, result: (await mcp.receive()).result }).toEqual({ what, result });
            }
        } finally { mcp.close(); }
    });

    test('calls on one connection run one at a time, in arrival order', async () => {
        const stub = holding();
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(3, 'browser_snapshot');
            mcp.call(4, 'browser_click', { element: 'Save', target: 'e7' });
            mcp.call(5, 'browser_type', { target: 'e8', text: 'hello' });
            mcp.call(5, 'browser_hover', { target: 'e9' }); // the id is still in use
            expect((await mcp.receive())).toEqual({ jsonrpc: '2.0', id: 5, error: { code: -32600, message: 'Request unavailable' } });
            await until(() => stub.held.length === 1, 'the first call');
            await Bun.sleep(30);
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_snapshot']); // the second waits for the first
            for (const [index, name, id] of [[0, 'browser_snapshot', 3], [1, 'browser_click', 4], [2, 'browser_type', 5]] as const) {
                const entry = stub.held[index]!;
                expect(entry.body.name).toBe(name);
                entry.answer(reply(entry.body, textResult(name)));
                expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: textResult(name) });
                if (index < 2) await until(() => stub.held.length === index + 2, 'the next call');
            }
            await Bun.sleep(20);
            expect(stub.held).toHaveLength(3);
        } finally { mcp.close(); }
    });

    test('browser_close goes past the queue at once, and concurrent closes share one request', async () => {
        const stub = holding();
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(3, 'browser_navigate', { url: 'http://127.0.0.1:3032/slow' });
            mcp.call(4, 'browser_snapshot');
            await until(() => stub.held.length === 1, 'the running call');
            mcp.call(10, 'browser_close');
            // The call queued behind the running one is answered by the close, never sent (see the barrier test below).
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 4, result: closedFirst });
            mcp.call(11, 'browser_close', {});
            await until(() => stub.held.length === 2, 'the close');
            await Bun.sleep(30);
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_navigate', 'browser_close']);
            const close = stub.held[1]!;
            expect(close.body.connectionId).toBe(stub.held[0]!.body.connectionId);
            close.answer(reply(close.body, textResult('### Result\nNo open tabs.')));
            const answered = [await mcp.receive(), await mcp.receive()];
            expect(answered.map(message => message.id).sort()).toEqual([10, 11]);
            for (const message of answered) expect(message.result).toEqual(textResult('### Result\nNo open tabs.'));
            // The running call is untouched: the sidecar ends it with its session.
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_navigate', 'browser_close']);
            stub.held[0]!.answer(reply(stub.held[0]!.body, textResult('navigated')));
            expect((await mcp.receive())).toMatchObject({ id: 3, result: textResult('navigated') });
            await Bun.sleep(30);
            expect(stub.held).toHaveLength(2);
            await nothingPending(mcp, 12);
        } finally { mcp.close(); }
    });

    test('browser_close is a queue barrier: held call + queued navigate + close never reopens the browser', async () => {
        const stub = holding();
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(3, 'browser_wait_for', { time: 10 }); // held in flight
            mcp.call(4, 'browser_navigate', { url: 'http://127.0.0.1:3032/reopen' }); // queued behind it
            mcp.call(5, 'browser_snapshot'); // queued behind it
            await until(() => stub.held.length === 1, 'the held call');
            mcp.call(10, 'browser_close');
            // Both queued calls are answered at once, in order, and leave their places.
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 4, result: closedFirst });
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 5, result: closedFirst });
            await until(() => stub.held.length === 2, 'the close');
            // A call made after the close waits for it, rather than racing it to the sidecar.
            mcp.call(11, 'browser_navigate', { url: 'http://127.0.0.1:3032/after' });
            const held = stub.held[0]!;
            held.answer(Response.json({ ok: false, runId: held.body.requestId, error: 'target_closed', stage: 'runtime', retryable: false }));
            expect((await mcp.receive()).id).toBe(3);
            await Bun.sleep(40);
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_wait_for', 'browser_close']);
            const close = stub.held[1]!;
            close.answer(reply(close.body, textResult('### Result\nNo open tabs.')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 10, result: textResult('### Result\nNo open tabs.') });
            // Only the call made after the close goes to the sidecar; the queued navigate never does.
            await until(() => stub.held.length === 3, 'the call after the close');
            await Bun.sleep(40);
            expect(stub.held.map(entry => [entry.body.name, (entry.body.arguments as Record<string, unknown>).url])).toEqual([
                ['browser_wait_for', undefined], ['browser_close', undefined], ['browser_navigate', 'http://127.0.0.1:3032/after'],
            ]);
            stub.held[2]!.answer(reply(stub.held[2]!.body, textResult('navigated')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 11, result: textResult('navigated') });
            // The answered calls' ids and places are free again.
            mcp.call(4, 'browser_snapshot');
            await until(() => stub.held.length === 4, 'the reused id');
            stub.held[3]!.answer(reply(stub.held[3]!.body, textResult('snapshot')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 4, result: textResult('snapshot') });
            await nothingPending(mcp, 12);
        } finally { mcp.close(); }
    });

    test('an ordered sidecar gets each call\'s sending order: close is above the held call, calls after the close above it', async () => {
        const stub = holding({ ordered: true });
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(3, 'browser_navigate', { url: 'http://127.0.0.1:3032/' }); // held in flight
            mcp.call(4, 'browser_navigate', { url: 'http://127.0.0.1:3032/reopen' }); // queued: answered by the close
            await until(() => stub.held.length === 1, 'the held call');
            mcp.call(10, 'browser_close');
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 4, result: closedFirst });
            await until(() => stub.held.length === 2, 'the close');
            mcp.call(11, 'browser_navigate', { url: 'http://127.0.0.1:3032/after' }); // waits for the close
            // The sidecar refuses the held call when it is delivered after the close (its seq is below the close's).
            const held = stub.held[0]!;
            held.answer(reply(held.body, { content: [{ type: 'text', text: '### Error\nbrowser_close ended this EZiL Browser session before the call ran.' }], isError: true }));
            expect((await mcp.receive())).toEqual({ jsonrpc: '2.0', id: 3, result: closedFirst });
            const close = stub.held[1]!;
            close.answer(reply(close.body, textResult('### Result\nNo open tabs.')));
            expect((await mcp.receive()).id).toBe(10);
            await until(() => stub.held.length === 3, 'the call after the close');
            stub.held[2]!.answer(reply(stub.held[2]!.body, textResult('navigated')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 11, result: textResult('navigated') });
            expect(stub.held.map(entry => [entry.body.name, entry.body.seq])).toEqual([
                ['browser_navigate', 1], ['browser_close', 2], ['browser_navigate', 3],
            ]);
            for (const entry of stub.held) expect(Object.keys(entry.body).sort()).toEqual(['arguments', 'connectionId', 'name', 'requestId', 'seq']);
        } finally { mcp.close(); }
    });

    test('a sidecar that does not say ordered gets no seq', async () => {
        const stub = sidecar(echo);
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(2, 'browser_snapshot', {});
            expect((await mcp.receive()).result).toEqual(textResult('browser_snapshot'));
            mcp.call(3, 'browser_close', {});
            await mcp.receive();
            for (const entry of stub.calls()) expect(Object.hasOwn(entry.body, 'seq')).toBe(false);
        } finally { mcp.close(); }
    });

    test('a tool name that is not a string is refused with fixed text, no sidecar call, and the server keeps serving', async () => {
        const stub = sidecar(echo);
        const mcp = session(stub.request);
        const refused = { content: [{ type: 'text', text: '### Error\nTool name must be a string.' }], isError: true };
        try {
            await initialize(mcp);
            // The first one arrives before the lane is known, the others after.
            const names: unknown[] = [{ toString: 1 }, { toString: 1, valueOf: 1 }, ['browser_evaluate'], ['browser_snapshot'], 1, null, true, {}];
            let id = 2;
            for (const name of names) {
                mcp.send({ id: ++id, method: 'tools/call', params: { name, arguments: {} } });
                expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: refused });
            }
            mcp.send({ id: ++id, method: 'tools/call', params: { arguments: {} } });
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: refused });
            // Inherited property names are no tool either.
            for (const name of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
                mcp.call(++id, name, {});
                expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `### Error\nTool "${name}" not found.` }], isError: true } });
            }
            expect(stub.calls()).toHaveLength(0);
            await nothingPending(mcp, ++id);
            mcp.call(++id, 'browser_snapshot', {});
            expect((await mcp.receive()).result).toEqual(textResult('browser_snapshot'));
        } finally { mcp.close(); }
    });

    test('16 calls fill a connection; a 17th is unavailable while browser_close is still accepted', async () => {
        const stub = holding();
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            for (let id = 10; id < 26; id++) mcp.call(id, 'browser_snapshot');
            await until(() => stub.held.length === 1, 'the lane and the first call'); // 1 running, 15 queued
            mcp.call(26, 'browser_snapshot');
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 26, error: { code: -32600, message: 'Request unavailable' } });
            mcp.call(27, 'browser_close');
            // The 15 queued calls are answered by the close, in order, and never sent.
            for (let id = 11; id < 26; id++) expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id, result: closedFirst });
            await until(() => stub.held.length === 2, 'the close');
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_snapshot', 'browser_close']);
            const close = stub.held[1]!;
            close.answer(reply(close.body, textResult('closed')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 27, result: textResult('closed') });
        } finally { mcp.close(); }
    });

    test('cancelling aborts a running call\'s request and drops a queued one; neither is answered', async () => {
        const stub = holding();
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            mcp.call(3, 'browser_wait_for', { time: 20 });
            mcp.call(4, 'browser_click', { target: 'e1' });
            mcp.call(5, 'browser_snapshot');
            await until(() => stub.held.length === 1, 'the running call');
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 4 } }); // queued: never sent
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 3 } }); // running: its request is aborted
            await stub.held[0]!.aborted;
            await until(() => stub.held.length === 2, 'the call after the cancelled ones');
            expect(stub.held.map(entry => entry.body.name)).toEqual(['browser_wait_for', 'browser_snapshot']);
            expect(stub.held[1]!.signal.aborted).toBe(false);
            stub.held[1]!.answer(reply(stub.held[1]!.body, textResult('snapshot')));
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 5, result: textResult('snapshot') });
            await nothingPending(mcp, 6);
            // A cancelled id is free again.
            mcp.call(4, 'browser_hover', { target: 'e2' });
            await until(() => stub.held.length === 3, 'the reused id');
            expect(stub.held[2]!.body.name).toBe('browser_hover');
        } finally { mcp.close(); }
    });

    test('the call timeout runs from the moment a call is sent, never while it waits in the queue', async () => {
        const stub = holding();
        const mcp = session(stub.request, fast, { callTimeoutMs: 400, releaseTimeoutMs: 100 });
        try {
            await initialize(mcp);
            const started = Date.now();
            mcp.call(3, 'browser_snapshot');
            mcp.call(4, 'browser_snapshot');
            await until(() => stub.held.length === 1, 'the first call');
            await Bun.sleep(250);
            stub.held[0]!.answer(reply(stub.held[0]!.body, textResult('first')));
            expect((await mcp.receive()).result).toEqual(textResult('first'));
            await until(() => stub.held.length === 2, 'the second call');
            await Bun.sleep(250); // 500 ms since it was queued, 250 ms since it was sent
            expect(stub.held[1]!.signal.aborted).toBe(false);
            stub.held[1]!.answer(reply(stub.held[1]!.body, textResult('second')));
            expect((await mcp.receive()).result).toEqual(textResult('second'));
            expect(Date.now() - started).toBeGreaterThan(400);
            // A call that is never answered: its request is aborted at the bound and the reply reads unavailable.
            mcp.call(5, 'browser_snapshot');
            await until(() => stub.held.length === 3, 'the stalled call');
            const sent = Date.now();
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 5, result: unavailableText });
            expect(stub.held[2]!.signal.aborted).toBe(true);
            expect(Date.now() - sent).toBeGreaterThanOrEqual(350);
        } finally { mcp.close(); }
    });

    test('closing stdin aborts a stuck call and sends one release, on its own timeout, with only the connection id', async () => {
        const released = Promise.withResolvers<Seen & { abortedWhenSent: boolean | undefined }>();
        const stub = sidecar((route, body, init) => {
            if (route === 'mcp/status') return lane();
            if (route === 'mcp/release') {
                released.resolve({ route, body, init, abortedWhenSent: init.signal?.aborted });
                return Response.json({ ok: true, runId: body.requestId, released: true });
            }
            return new Promise<Response>((_answer, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        });
        const mcp = session(stub.request);
        await initialize(mcp);
        mcp.call(2, 'browser_wait_for', { time: 30 });
        await until(() => stub.calls().length === 1, 'the stuck call');
        mcp.close();
        const release = await released.promise;
        // The closed connection's signal is already aborted: the release rides on its own timeout, not on that.
        expect(release.abortedWhenSent).toBe(false);
        expect(release.init.signal).toBeDefined();
        expect(stub.calls()[0]!.init.signal?.aborted).toBe(true);
        expect(Object.keys(release.body).sort()).toEqual(['connectionId', 'requestId']);
        expect(release.body.connectionId).toBe(stub.calls()[0]!.body.connectionId);
        expect(release.body.requestId).toMatch(uuid);
        expect(release.init.method).toBe('POST');
        expect(release.init.redirect).toBe('error');
        expect(new Headers(release.init.headers).get('authorization')).toBe('Bearer ' + cap);
        await Bun.sleep(100);
        expect(stub.routes().filter(route => route === 'mcp/release')).toHaveLength(1);
    });

    test('no release without the Playwright lane: neither on an older sidecar nor before the lane is known', async () => {
        const older = sidecar(route => route === 'mcp/status' ? new Response(null, { status: 404 }) : new Response(null, { status: 404 }));
        let mcp = session(older.request);
        await initialize(mcp);
        expect(names(await list(mcp, 2))).toEqual(['browser_open_url']);
        mcp.close();
        const silent = sidecar(() => { throw new TypeError('connection refused'); });
        mcp = session(silent.request, { replyWaitMs: 50, retryMs: 10, backgroundMs: 200 });
        await initialize(mcp);
        expect(names(await list(mcp, 2))).toEqual(['browser_open_url']);
        mcp.close();
        // Positive control: the same close under the Playwright lane releases.
        const playwright = sidecar((route, body) => route === 'mcp/status' ? lane() : Response.json({ ok: true, runId: body.requestId, released: true }));
        mcp = session(playwright.request);
        await initialize(mcp);
        expect(names(await list(mcp, 2))).toHaveLength(served.length + 1);
        mcp.close();
        await until(() => playwright.routes().includes('mcp/release'), 'the release');
        await Bun.sleep(100);
        expect(older.routes()).toEqual(['mcp/status', 'session/status']);
        expect(silent.routes().every(route => route === 'mcp/status')).toBe(true);
        expect(silent.routes().length).toBeGreaterThan(1);
    });

    test('a late sidecar: the URL tool first, then exactly one list_changed, then the Playwright catalog', async () => {
        const upAt = Date.now() + 600;
        const stub = sidecar(route => {
            if (Date.now() < upAt) throw new TypeError('connection refused');
            return route === 'mcp/status' ? lane() : Response.error();
        });
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            const started = Date.now();
            expect(names(await list(mcp, 2))).toEqual(['browser_open_url']);
            expect(Date.now() - started).toBeGreaterThanOrEqual(fast.replyWaitMs - 20);
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
            expect(Date.now() - started).toBeGreaterThanOrEqual(550);
            expect(names(await list(mcp, 3))).toEqual(['browser_open_url', ...served]);
            const asked = stub.seen.length;
            await Bun.sleep(150);
            await nothingPending(mcp, 4);
            expect(stub.seen.length).toBe(asked);
            expect(new Set(stub.routes())).toEqual(new Set(['mcp/status'])); // never the v1 status
        } finally { mcp.close(); }
    });

    test('a call before the lane is known waits for it, then goes to the lane; without an answer it reads unavailable', async () => {
        const upAt = Date.now() + 120;
        const late = sidecar((route, body) => {
            if (Date.now() < upAt) throw new TypeError('connection refused');
            return route === 'mcp/status' ? lane() : reply(body, textResult(String(body.name)));
        });
        let mcp = session(late.request);
        try {
            await initialize(mcp);
            mcp.call(2, 'browser_snapshot');
            mcp.call(3, 'browser_navigate_back');
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 2, result: textResult('browser_snapshot') });
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 3, result: textResult('browser_navigate_back') });
            expect(late.routes().filter(route => route !== 'mcp/status')).toEqual(['mcp/call', 'mcp/call']);
            expect(late.calls().map(entry => entry.body.name)).toEqual(['browser_snapshot', 'browser_navigate_back']);
        } finally { mcp.close(); }
        const silent = sidecar(() => { throw new TypeError('connection refused'); });
        mcp = session(silent.request);
        try {
            await initialize(mcp);
            const started = Date.now();
            mcp.call(2, 'browser_snapshot');
            expect(await mcp.receive()).toEqual({ jsonrpc: '2.0', id: 2, result: unavailableText });
            expect(Date.now() - started).toBeGreaterThanOrEqual(fast.replyWaitMs - 20);
            expect(silent.routes().every(route => route === 'mcp/status')).toBe(true);
            // A waiting call can be cancelled; it is not answered.
            mcp.call(3, 'browser_snapshot');
            mcp.send({ method: 'notifications/cancelled', params: { requestId: 3 } });
            await Bun.sleep(fast.replyWaitMs + 50);
            await nothingPending(mcp, 4);
        } finally { mcp.close(); }
    });

    test('browser_open_url keeps the ezil-browser-tools/1 relay under the Playwright catalog, outside the queue', async () => {
        const held: ((response: Response) => void)[] = [];
        const stub = sidecar((route, body) => {
            if (route === 'mcp/status') return lane();
            if (route === 'mcp/call') return new Promise<Response>(answer => held.push(answer));
            return Response.json({ ok: true, runId: body.requestId, finalUrl: 'http://127.0.0.1:3032/fixture', title: 'Fixture', httpStatus: 200, elapsedMs: 3 });
        });
        const mcp = session(stub.request);
        try {
            await initialize(mcp);
            expect(names(await list(mcp, 2))[0]).toBe('browser_open_url');
            mcp.call(3, 'browser_wait_for', { time: 5 }); // running, and never answered
            await until(() => held.length === 1, 'the running call');
            mcp.call(4, 'browser_open_url', { url: 'http://127.0.0.1:3032/fixture' });
            const { result } = await mcp.receive();
            const open = stub.seen.find(entry => entry.route === 'open-url')!;
            expect(Object.keys(open.body).sort()).toEqual(['requestId', 'timeoutMs', 'url']);
            expect(result.isError).toBe(false);
            expect(result.structuredContent).toEqual({
                ok: true, runId: open.body.requestId, finalUrl: 'http://127.0.0.1:3032/fixture', title: 'Fixture', httpStatus: 200, elapsedMs: 3,
            });
        } finally { mcp.close(); }
    });
});
