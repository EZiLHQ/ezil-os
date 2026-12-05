/**
 * The EZiL OpenCode relay (worker/opencode/ezil-opencode-relay.mjs): the only way the pinned OpenCode CLI, started in
 * an integrated terminal that never carries the AI variables, reaches the computer's EZiL AI proxy. Covers the
 * per-caller catalog it writes for OpenCode's managed config, the routes, headers and idempotency keys it sends, the
 * callers it refuses, its error envelopes, and its start from ezil_editor_prepare with the terminal scrub intact.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error -- plain ESM module shipped as-is into the image
import * as relayModule from '../opencode/ezil-opencode-relay.mjs';

const {
    CATALOG_CONTRACT, IDEMPOTENCY_TTL_MS, PROTOCOL_NPM, adaptError, idempotencyKeys, openCodeCatalog, parseIncludedModels,
    startRelay, userModelConfigured,
} = relayModule as any;

const worker = join(import.meta.dir, '..');
const TOKEN = 'a1'.repeat(32);
const NONCE = 'nonce-7f3c9b1e';

function row(id: string, protocol: string, extra: Record<string, unknown> = {}) {
    return {
        id, enabled: true, max_input_tokens: 200_000, max_output_tokens: 64_000, protocols: [protocol],
        availability: { state: 'available', reasons: [] },
        capabilities: { tool_calling: true, streaming: true, image_input: false },
        ...extra,
    };
}

const CATALOG = {
    contract: 'ezil.gateway.models.v1', killswitch: false, pause: null, default_model: 'claude-sonnet-5.5',
    data: [
        row('gemini-3.8-flash', 'anthropic-messages', { name: 'Gemini 3.8 Flash', max_output_tokens: 8_192 }),
        row('gpt-astra', 'openai-responses', { name: 'GPT Astra' }),
        row('claude-sonnet-5.5', 'anthropic-messages', { name: 'Claude Sonnet 5.5' }),
        row('us.moonshotai.kimi-k3', 'anthropic-messages', { capabilities: { tool_calling: true, streaming: false } }),
        row('chat-only', 'openai-chat-completions'),
        { ...row('off', 'anthropic-messages'), enabled: false },
        { ...row('locked', 'anthropic-messages'), availability: { state: 'unavailable', reasons: ['not_allowed_for_caller'] } },
        { ...row('second-protocol', 'openai-chat-completions'), protocols: ['openai-chat-completions', 'openai-responses'] },
        { ...row('no-stream-flag', 'anthropic-messages'), capabilities: { tool_calling: true } },
        row('Bad/Alias', 'anthropic-messages'),
    ],
};

describe('openCodeCatalog: the managed per-caller EZiL catalog', () => {
    it('lists only available, streamed Messages and Responses rows, each with its own SDK package', () => {
        const config = openCodeCatalog(CATALOG, undefined);
        const models = config.provider.ezil.models;
        expect(Object.keys(models)).toEqual(['gemini-3.8-flash', 'gpt-astra', 'claude-sonnet-5.5']);
        expect(models['gemini-3.8-flash'].provider.npm).toBe('@ai-sdk/anthropic');
        expect(models['gpt-astra'].provider.npm).toBe('@ai-sdk/openai');
        expect(models['claude-sonnet-5.5'].name).toBe('Claude Sonnet 5.5');
        expect(models['gemini-3.8-flash'].limit).toEqual({ context: 208_192, input: 200_000, output: 8_192 });
        // Responses bodies are capped at 256 KiB: at five bytes a token, OpenCode compacts before reaching it.
        expect(models['gpt-astra'].limit).toEqual({ context: 52_428 + 16_384, input: 52_428, output: 16_384 });
        expect(models['gpt-astra']).toMatchObject({ tool_call: true, attachment: false, modalities: { input: ['text'], output: ['text'] } });
        for (const model of Object.values(models) as any[]) {
            expect(Object.values(PROTOCOL_NPM)).toContain(model.provider.npm);
            expect(model.provider.npm).not.toBe('@ai-sdk/openai-compatible');
        }
        expect(config.$schema).toBe('https://opencode.ai/config.json');
        expect(Object.keys(config).sort()).toEqual(['$schema', 'model', 'provider']);
        expect(config.model).toBe('ezil/claude-sonnet-5.5');
    });

    it('lowers input limits to a smaller transport byte cap the catalog states, never above the relay\'s own', () => {
        const transport = { contract: 'ezil.gateway.transport.v1', max_request_bytes: { '/v1/messages': 500_000, '/v1/responses': 10_000_000 } };
        const models = openCodeCatalog({ ...CATALOG, transport }, undefined).provider.ezil.models;
        expect(models['gemini-3.8-flash'].limit.input).toBe(100_000);
        expect(models['gpt-astra'].limit.input).toBe(52_428);
        const unknown = openCodeCatalog({ ...CATALOG, transport: { ...transport, contract: 'other' } }, undefined).provider.ezil.models;
        expect(unknown['gemini-3.8-flash'].limit.input).toBe(200_000);
    });

    it('keeps only the models the plan includes and defaults to one of them', () => {
        const config = openCodeCatalog(CATALOG, parseIncludedModels('gemini-3.8-flash'));
        expect(Object.keys(config.provider.ezil.models)).toEqual(['gemini-3.8-flash']);
        expect(config.model).toBe('ezil/gemini-3.8-flash');
    });

    it('treats a malformed included-models header as no plan limit, like the editor', () => {
        expect(parseIncludedModels(null)).toBeUndefined();
        expect(parseIncludedModels('a,a')).toBeUndefined();
        expect(parseIncludedModels('Bad Alias')).toBeUndefined();
        expect(parseIncludedModels('gemini-3.8-flash,gpt-astra')).toEqual(['gemini-3.8-flash', 'gpt-astra']);
    });

    it('falls back to the first tool-calling row when the default is not listed, and sets none for the person\'s own model', () => {
        const config = openCodeCatalog({ ...CATALOG, default_model: 'locked' }, undefined);
        expect(config.model).toBe('ezil/gemini-3.8-flash');
        const own = openCodeCatalog(CATALOG, undefined, { userModel: true });
        expect(Object.hasOwn(own, 'model')).toBe(false);
        expect(Object.keys(own.provider.ezil.models)).toHaveLength(3);
    });

    it('lists a row paused only by the global killswitch, never as the default', () => {
        const paused = { ...row('gemini-3.8-flash', 'anthropic-messages'), availability: { state: 'unavailable', reasons: ['gateway_paused'] } };
        const config = openCodeCatalog({ ...CATALOG, killswitch: true, default_model: 'gemini-3.8-flash', data: [paused] }, undefined);
        expect(Object.keys(config.provider.ezil.models)).toEqual(['gemini-3.8-flash']);
        expect(Object.hasOwn(config, 'model')).toBe(false);
        expect(Object.keys(openCodeCatalog({ ...CATALOG, data: [paused] }, undefined).provider.ezil.models)).toEqual([]);
    });

    it('lists nothing from a legacy or malformed catalog', () => {
        expect(openCodeCatalog({ ...CATALOG, contract: undefined }, undefined)).toBeNull();
        expect(openCodeCatalog({ contract: CATALOG_CONTRACT }, undefined)).toBeNull();
        expect(openCodeCatalog([], undefined)).toBeNull();
    });

    it('reads a model from the person\'s own global config, JSONC included', () => {
        const dir = mkdtempSync(join(tmpdir(), 'opencode-user-'));
        try {
            expect(userModelConfigured(dir)).toBe(false);
            writeFileSync(join(dir, 'opencode.json'), '{ "$schema": "https://opencode.ai/config.json" }');
            expect(userModelConfigured(dir)).toBe(false);
            writeFileSync(join(dir, 'opencode.jsonc'), '{\n  // mine\n  "model": "anthropic/claude-x",\n}\n');
            expect(userModelConfigured(dir)).toBe(true);
        } finally { rmSync(dir, { recursive: true }); }
    });
});

describe('adaptError: refusals both pinned SDKs can show', () => {
    it('keeps the proxy code, message and request id in an Anthropic- and OpenAI-shaped envelope', () => {
        const { code, body } = adaptError(403, Buffer.from(JSON.stringify({ error: { code: 'os_model_not_included', source: 'ezil-os-proxy',
            message: 'This model is not included in your plan.' } })));
        expect(code).toBe('os_model_not_included');
        const parsed = JSON.parse(body);
        expect(parsed.type).toBe('error');
        expect(parsed.error).toMatchObject({ type: 'os_model_not_included', code: 'os_model_not_included',
            message: 'This model is not included in your plan.', source: 'ezil-os-proxy' });
    });

    it('gives the Gateway replay a readable message with its request id, and never echoes unknown fields', () => {
        const parsed = JSON.parse(adaptError(409, Buffer.from(JSON.stringify({ error: { code: 'idempotency_replay',
            request_id: 'req_123', secret: 'x' } }))).body);
        expect(parsed.error.message).toContain('already processed');
        expect(parsed.error.message).toContain('Request req_123.');
        expect(parsed.error.secret).toBeUndefined();
        expect(JSON.parse(adaptError(502, Buffer.from('<html>edge</html>')).body).error.code).toBe('http_502');
    });
});

describe('idempotencyKeys: one key per turn', () => {
    it('reuses an unfinished attempt\'s key for the same route and bytes within the TTL of its last send', () => {
        let clock = 0;
        const keys = idempotencyKeys({ now: () => clock });
        const first = keys.take('/messages', Buffer.from('{"a":1}'));
        expect(first.reused).toBe(false);
        expect(first.key).toMatch(/^ezil-oc-[0-9a-f-]{36}$/);
        keys.settle(first.fingerprint, false);
        clock += IDEMPOTENCY_TTL_MS - 1;
        expect(keys.take('/messages', Buffer.from('{"a":1}'))).toMatchObject({ key: first.key, reused: true });
        clock += IDEMPOTENCY_TTL_MS - 1; // sliding: measured from the last send
        expect(keys.take('/messages', Buffer.from('{"a":1}')).key).toBe(first.key);
        expect(keys.take('/responses', Buffer.from('{"a":1}')).key).not.toBe(first.key);
        expect(keys.take('/messages', Buffer.from('{"a":2}')).key).not.toBe(first.key);
        clock += IDEMPOTENCY_TTL_MS + 1;
        expect(keys.take('/messages', Buffer.from('{"a":1}'))).toMatchObject({ reused: false });
    });

    it('starts a new turn after a finished reply, so the same bytes later get a new key', () => {
        const keys = idempotencyKeys();
        const first = keys.take('/messages', Buffer.from('{"a":1}'));
        keys.settle(first.fingerprint, true);
        const again = keys.take('/messages', Buffer.from('{"a":1}'));
        expect(again.reused).toBe(false);
        expect(again.key).not.toBe(first.key);
    });
});

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
type Handler = (seen: Seen, res: ServerResponse) => void;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function listen(server: Server): Promise<number> {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    return (server.address() as { port: number }).port;
}

function catalogResponse(res: ServerResponse, included?: string) {
    res.writeHead(200, { 'content-type': 'application/json', ...(included ? { 'x-ezil-os-included-models': included } : {}) });
    res.end(JSON.stringify(CATALOG));
}

/** A mock code-host proxy (`$EZIL_AI_BASE_URL` = /ai/v1) and the relay in front of it. */
async function fixture({ handler, env, models = (_seen: Seen, res: ServerResponse) => catalogResponse(res, 'gemini-3.8-flash,gpt-astra') }:
    { handler?: Handler; env?: Record<string, string | undefined>; models?: Handler } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'opencode-relay-'));
    const seen: Seen[] = [];
    const upstream = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
            seen.push(entry);
            if (entry.url === '/ai/v1/models') return models(entry, res);
            if (handler) return handler(entry, res);
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'req_ok', 'set-cookie': 'leak=1' });
            res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
            res.end(`event: content_block_delta\ndata: {"text":"${NONCE}"}\n\n`);
        });
    });
    const upstreamPort = await listen(upstream);
    const logs: unknown[] = [];
    let clock = 1_000_000;
    const relay = startRelay({
        env: env ?? { EZIL_AI_BASE_URL: `http://127.0.0.1:${upstreamPort}/ai/v1`, EZIL_AI_PROXY_TOKEN: TOKEN },
        port: 0, catalogFile: join(root, 'run', 'catalog.jsonc'), configDir: join(root, 'config'),
        log: (line: unknown) => logs.push(line), now: () => clock,
    });
    await relay.ready;
    await relay.refreshCatalog();
    cleanups.push(async () => {
        await relay.close();
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
    });
    const port: number = relay.state.port;
    const call = (method: string, path: string, { headers = {}, body }: { headers?: Record<string, string>; body?: string | Buffer } = {}) =>
        new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
                const chunks: Buffer[] = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            req.end(body);
        });
    const inference = (path: string, body = '{"model":"gemini-3.8-flash","stream":true}', headers: Record<string, string> = {}) =>
        call('POST', path, { body, headers: { 'content-type': 'application/json', authorization: 'Bearer ezil-computer-relay',
            'x-api-key': 'ezil-computer-relay', 'anthropic-version': '2023-06-01', ...headers } });
    return { root, relay, seen, logs, call, inference, port, catalogFile: join(root, 'run', 'catalog.jsonc'),
        tick: (ms: number) => { clock += ms; }, posts: () => seen.filter(entry => entry.method === 'POST') };
}

describe('relay transport', () => {
    it('forwards Messages to the proxy with only the proxy token and a minted key, and streams the reply through', async () => {
        const f = await fixture();
        const reply = await f.inference('/v1/messages', undefined, { 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' });
        expect(reply.status).toBe(200);
        expect(reply.body).toContain(NONCE);
        expect(reply.headers['content-type']).toBe('text/event-stream');
        expect(reply.headers['x-ezil-request-id']).toBe('req_ok');
        expect(reply.headers['set-cookie']).toBeUndefined();
        const [sent] = f.posts();
        expect(sent!.url).toBe('/ai/v1/messages');
        expect(sent!.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(sent!.headers['x-api-key']).toBeUndefined();
        expect(sent!.headers['anthropic-version']).toBe('2023-06-01');
        expect(sent!.headers['anthropic-beta']).toBe('fine-grained-tool-streaming-2025-05-14');
        expect(sent!.headers['idempotency-key']).toMatch(/^ezil-oc-[0-9a-f-]{36}$/);
        expect(sent!.body).toBe('{"model":"gemini-3.8-flash","stream":true}');
    });

    it('forwards Responses to /responses without an anthropic-beta header', async () => {
        const f = await fixture();
        const reply = await f.inference('/v1/responses', '{"model":"gpt-astra","stream":true,"input":"hi"}', { 'anthropic-beta': 'x' });
        expect(reply.status).toBe(200);
        const [sent] = f.posts();
        expect(sent!.url).toBe('/ai/v1/responses');
        expect(sent!.headers['anthropic-beta']).toBeUndefined();
        expect(sent!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    });

    it('sends the same key when the CLI retries a reply that never finished, and a new one for a new turn', async () => {
        const f = await fixture(); // the default stream ends without message_stop
        await f.inference('/v1/messages');
        await f.inference('/v1/messages');
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash","stream":true,"turn":2}');
        f.tick(IDEMPOTENCY_TTL_MS + 1);
        await f.inference('/v1/messages');
        const keys = f.posts().map(entry => entry.headers['idempotency-key']);
        expect(keys[1]).toBe(keys[0]);
        expect(keys[2]).not.toBe(keys[0]);
        expect(keys[3]).not.toBe(keys[0]);
        expect(f.logs.filter((line: any) => line.event === 'opencode_relay' && line.reused === true)).toHaveLength(1);
        expect(f.logs.filter((line: any) => line.event === 'opencode_relay' && line.finished === false)).toHaveLength(4);
    });

    it('ends the turn on a finished stream or JSON reply, and keeps it after a refusal or a cut stream', async () => {
        let mode = 'messages-finished';
        const f = await fixture({ handler: (_seen, res) => {
            if (mode === 'refused') {
                res.writeHead(503, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ error: { code: 'upstream_unavailable' } }));
            }
            if (mode === 'cut') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
                return setTimeout(() => res.destroy(), 20);
            }
            if (mode === 'json') {
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end('{"id":"msg_1","type":"message"}');
            }
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const terminal = mode === 'responses-finished' ? 'response.completed' : mode === 'responses-incomplete' ? 'response.incomplete' : 'message_stop';
            res.write('event: content_block_delta\ndata: {"text":"hi"}\n\nevent: ' + terminal.slice(0, 5));
            res.end(terminal.slice(5) + '\ndata: {"type":"' + terminal + '"}\n\n');
        } });
        const keyOf = (index: number) => f.posts()[index]!.headers['idempotency-key'];
        await f.inference('/v1/messages');
        await f.inference('/v1/messages');
        expect(keyOf(1)).not.toBe(keyOf(0)); // finished, even with the event split across chunks
        mode = 'responses-finished';
        await f.inference('/v1/responses', '{"model":"gpt-astra"}');
        await f.inference('/v1/responses', '{"model":"gpt-astra"}');
        expect(keyOf(3)).not.toBe(keyOf(2));
        mode = 'responses-incomplete'; // cut at its output cap: complete, not a failure to retry
        await f.inference('/v1/responses', '{"model":"gpt-astra","n":0}');
        await f.inference('/v1/responses', '{"model":"gpt-astra","n":0}');
        expect(keyOf(5)).not.toBe(keyOf(4));
        mode = 'json';
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash"}');
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash"}');
        expect(keyOf(7)).not.toBe(keyOf(6));
        mode = 'refused';
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash","n":1}');
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash","n":1}');
        expect(keyOf(9)).toBe(keyOf(8));
        mode = 'cut';
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash","n":2}').catch(() => undefined);
        await f.inference('/v1/messages', '{"model":"gemini-3.8-flash","n":2}').catch(() => undefined);
        expect(keyOf(11)).toBe(keyOf(10));
    });

    it('keeps a valid client key and replaces a reserved one', async () => {
        const f = await fixture();
        await f.inference('/v1/responses', '{"model":"gpt-astra"}', { 'idempotency-key': 'turn-0001-abcd' });
        await f.inference('/v1/responses', '{"model":"gpt-astra"}', { 'idempotency-key': 'gw:forged-key' });
        const keys = f.posts().map(entry => entry.headers['idempotency-key']);
        expect(keys[0]).toBe('turn-0001-abcd');
        expect(keys[1]).toMatch(/^ezil-oc-/);
    });

    it('answers every other route locally, /v1/chat/completions included', async () => {
        const f = await fixture();
        for (const [method, path] of [['POST', '/v1/chat/completions'], ['GET', '/v1/messages'], ['POST', '/v1/models'],
            ['GET', '/v1/me/balance'], ['POST', '/ai/v1/messages'], ['GET', '/']]) {
            const reply = await f.call(method!, path!, { headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
            expect(reply.status).toBe(404);
            expect(JSON.parse(reply.body).error.message).toContain('no /v1/chat/completions');
        }
        expect((await f.call('OPTIONS', '/v1/messages')).status).toBe(405);
        expect(f.posts()).toHaveLength(0);
    });

    it('refuses browser requests and other Host names without contacting the proxy', async () => {
        const f = await fixture();
        for (const headers of [{ origin: 'https://example.com' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-dest': 'empty' },
            { referer: 'https://example.com/' }, { cookie: 'a=b' }]) {
            const reply = await f.inference('/v1/messages', undefined, headers);
            expect(reply.status).toBe(403);
            expect(JSON.parse(reply.body).error.code).toBe('relay_browser_refused');
        }
        const rebound = await f.inference('/v1/messages', undefined, { host: `attacker.example:${f.port}` });
        expect(rebound.status).toBe(403);
        expect(JSON.parse(rebound.body).error.code).toBe('relay_host_refused');
        expect(f.posts()).toHaveLength(0);
    });

    it('serves a non-browser fetch that sends Sec-Fetch-Mode alone (Node\'s fetch does)', async () => {
        const f = await fixture();
        expect((await f.inference('/v1/messages', undefined, { 'sec-fetch-mode': 'cors' })).status).toBe(200);
        expect(f.posts()).toHaveLength(1);
    });

    it('bounds bodies by the proxy limits and accepts JSON only', async () => {
        const f = await fixture();
        expect((await f.inference('/v1/responses', `{"input":"${'x'.repeat(262_144)}"}`)).status).toBe(413);
        expect((await f.inference('/v1/messages', 'hello', { 'content-type': 'text/plain' })).status).toBe(415);
        expect(f.posts()).toHaveLength(0);
    });

    it('adapts a proxy refusal and re-reads the catalog after a catalog refusal', async () => {
        const f = await fixture({ handler: (_seen, res) => {
            res.writeHead(403, { 'content-type': 'application/json', 'x-ezil-os-included-models': 'gemini-3.8-flash' });
            res.end(JSON.stringify({ error: { code: 'os_model_not_included', source: 'ezil-os-proxy', message: 'This model is not included in your plan.' } }));
        } });
        const before = f.seen.filter(entry => entry.url === '/ai/v1/models').length;
        const reply = await f.inference('/v1/messages', '{"model":"claude-sonnet-5.5","stream":true}');
        expect(reply.status).toBe(403);
        expect(JSON.parse(reply.body)).toMatchObject({ type: 'error', error: { type: 'os_model_not_included', message: 'This model is not included in your plan.' } });
        await Bun.sleep(1_300);
        expect(f.seen.filter(entry => entry.url === '/ai/v1/models').length).toBe(before + 1);
    });

    it('never logs the proxy token, the keys or the bodies', async () => {
        const f = await fixture();
        await f.inference('/v1/messages');
        await f.inference('/v1/chat/completions');
        const text = JSON.stringify(f.logs);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('ezil-oc-');
        expect(text).not.toContain(NONCE);
        expect(text).not.toContain('gemini-3.8-flash","stream');
    });
});

describe('relay without a credential', () => {
    for (const env of [{}, { EZIL_AI_BASE_URL: 'https://code.example/ai/v1', EZIL_AI_PROXY_TOKEN: '' },
        { EZIL_AI_BASE_URL: 'http://code.example/ai/v1', EZIL_AI_PROXY_TOKEN: TOKEN }]) {
        it(`answers 503 os_ai_unavailable and lists nothing (${JSON.stringify(Object.keys(env))})`, async () => {
            const root = mkdtempSync(join(tmpdir(), 'opencode-relay-off-'));
            const catalogFile = join(root, 'catalog.jsonc');
            writeFileSync(catalogFile, '{"stale":true}');
            let calls = 0;
            const relay = startRelay({ env, port: 0, catalogFile, configDir: root, log: () => {},
                fetchImpl: async () => { calls++; throw new Error('must not be called'); } });
            try {
                await relay.ready;
                const port = relay.state.port;
                const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
                expect(reply.status).toBe(503);
                const parsed = await reply.json() as any;
                expect(parsed).toMatchObject({ type: 'error', error: { type: 'os_ai_unavailable', code: 'os_ai_unavailable', source: 'ezil-opencode-relay' } });
                expect(parsed.error.message).toContain('not connected on this computer');
                expect(existsSync(catalogFile)).toBe(false);
                expect(calls).toBe(0);
            } finally {
                await relay.close();
                rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

describe('relay catalog file', () => {
    it('writes no catalog until a verified read, then the per-caller list', async () => {
        let answers = 0;
        const f = await fixture({ models: (_seen, res) => {
            if (answers++ === 0) {
                res.writeHead(401, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ error: { code: 'os_session_missing', source: 'ezil-os-proxy' } }));
            }
            catalogResponse(res, 'gemini-3.8-flash');
        } });
        // fixture() awaited the start-up read: the 401.
        expect(f.relay.state.catalog).toBe('unavailable');
        expect(existsSync(f.catalogFile)).toBe(false);
        await f.relay.refreshCatalog();
        expect(f.relay.state.catalog).toBe('verified');
        const written = JSON.parse(readFileSync(f.catalogFile, 'utf8'));
        expect(written).toEqual(openCodeCatalog(CATALOG, ['gemini-3.8-flash']));
        const reads = f.seen.filter(entry => entry.url === '/ai/v1/models');
        expect(reads.every(entry => entry.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
        expect(f.logs).toContainEqual({ event: 'opencode_relay_catalog', status: 401, code: 'os_session_missing', listed: null });
    });

    it('keeps the last verified list when a later read fails', async () => {
        let answers = 0;
        const f = await fixture({ models: (_seen, res) => {
            if (answers++ === 0) return catalogResponse(res);
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'os_plan_unavailable' } }));
        } });
        const before = readFileSync(f.catalogFile, 'utf8');
        await f.relay.refreshCatalog();
        expect(readFileSync(f.catalogFile, 'utf8')).toBe(before);
        expect(f.relay.state.catalog).toBe('verified');
    });
});

describe('ezil_editor_prepare starts the relay and keeps the terminal scrub', () => {
    function prepare() {
        const root = mkdtempSync(join(tmpdir(), 'opencode-prepare-'));
        const userData = join(root, 'user');
        const workspace = join(root, 'workspace');
        mkdirSync(join(workspace, '.ezil'), { recursive: true });
        const record = join(root, 'relay-start.json');
        const stub = join(root, 'relay.mjs');
        // Node opens descriptors of its own, so what matters is where each one points.
        writeFileSync(stub, `import { readdirSync, readlinkSync, writeFileSync } from 'node:fs';\nconst open = readdirSync('/proc/self/fd').map(fd => { try { return readlinkSync('/proc/self/fd/' + fd); } catch { return ''; } });\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), open, token: process.env.EZIL_AI_PROXY_TOKEN }));\n`);
        const result = spawnSync('bash', ['-c',
            `set -euo pipefail\nflock() { return 0; }\nfindmnt() { return 1; }\nexec 9>"$4/boot.lock"\n. "$1"\nEZIL_OPENCODE_RELAY="$5"\nezil_editor_prepare "$2" "$3"`,
            'bash', join(worker, 'scripts', 'editor-state.sh'), userData, workspace, root, stub],
            { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, EZIL_AI_PROXY_TOKEN: TOKEN, EZIL_HOSTS_FILE: join(root, 'hosts') } });
        const started = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null;
        const machine = JSON.parse(readFileSync(join(userData, 'Machine', 'settings.json'), 'utf8'));
        rmSync(root, { recursive: true });
        return { result, started, machine };
    }

    it('runs the relay with --start, the launcher environment, and neither lock descriptor', () => {
        const p = prepare();
        expect(p.result.status).toBe(0);
        expect(p.started.argv).toEqual(['--start']);
        expect(p.started.token).toBe(TOKEN);
        expect(p.started.open.filter((target: string) => target.endsWith('/.ezil-state.lock') || target.endsWith('/boot.lock'))).toEqual([]);
    });

    it('still removes every AI credential from integrated terminals', () => {
        const env = prepare().machine['terminal.integrated.env.linux'];
        expect(env).toEqual({ EZIL_AI_PROXY_TOKEN: null, EZIL_AI_BASE_URL: null, EZIL_EDITOR_BRIDGE_TOKEN: null, EZIL_PROFILE_EDITOR_BOOT_TOKEN: null });
    });
});
