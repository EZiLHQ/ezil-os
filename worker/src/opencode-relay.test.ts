/**
 * The EZiL OpenCode relay (worker/opencode/ezil-opencode-relay.mjs): the only way the pinned OpenCode CLI, started in
 * an integrated terminal that never carries the AI variables, reaches the computer's EZiL AI proxy. Covers the
 * per-caller catalog it writes for OpenCode's managed config, the routes, headers and idempotency keys it sends, the
 * callers it refuses, its error envelopes, and its start from ezil_editor_prepare with the terminal scrub intact.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAssignmentPreloadForward, OPENCODE_RELAY_PORT } from './assignment-preload';
// @ts-expect-error -- plain ESM module shipped as-is into the image
import * as relayModule from '../opencode/ezil-opencode-relay.mjs';

const {
    CATALOG_CONTRACT, IDEMPOTENCY_TTL_MS, INPUT_FRAMING, PROTOCOL_NPM, RELAY_KEY_FILE, RELAY_PORT, adaptError, ensureRelayKey, idempotencyKeys,
    bindsThinkingBlocks, openCodeCatalog, parseIncludedModels, relayKeyPresented, sseTerminal, startRelay, userModelConfigured,
} = relayModule as any;

const worker = join(import.meta.dir, '..');
const relayScript = join(worker, 'opencode', 'ezil-opencode-relay.mjs');
const TOKEN = 'a1'.repeat(32);
const RELAY_KEY = 'c3'.repeat(32);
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
        // The Gateway's max_input_tokens bounds body bytes (plus Messages framing), not tokens: at five bytes a token,
        // a 200,000 bound is 39,788 OpenCode tokens on Messages, not 200,000 (which would send ~1 MB and get a 413).
        expect(models['gemini-3.8-flash'].limit).toEqual({ context: 39_788 + 8_192, input: 39_788, output: 8_192 });
        // Responses has no framing allowance; its 256 KiB route cap is above this row's bound.
        expect(models['gpt-astra'].limit).toEqual({ context: 40_000 + 16_384, input: 40_000, output: 16_384 });
        expect(models['gpt-astra']).toMatchObject({ tool_call: true, attachment: false, modalities: { input: ['text'], output: ['text'] } });
        for (const model of Object.values(models) as any[]) {
            expect(Object.values(PROTOCOL_NPM)).toContain(model.provider.npm);
            expect(model.provider.npm).not.toBe('@ai-sdk/openai-compatible');
        }
        expect(config.$schema).toBe('https://opencode.ai/config.json');
        expect(Object.keys(config).sort()).toEqual(['$schema', 'model', 'provider']);
        expect(config.model).toBe('ezil/claude-sonnet-5.5');
    });

    it('carries the only reference to the relay key file, which the static managed config leaves out', () => {
        const config = openCodeCatalog(CATALOG, undefined);
        expect(RELAY_KEY_FILE).toBe('/run/ezil/opencode/relay-key');
        expect(Object.keys(config.provider)).toEqual(['ezil']);
        expect(Object.keys(config.provider.ezil)).toEqual(['options', 'models']);
        expect(config.provider.ezil.options).toEqual({ apiKey: `{file:${RELAY_KEY_FILE}}` });
        const text = JSON.stringify(config);
        expect(text.split('{file:')).toHaveLength(2);
        expect(text).not.toContain('{env:');
    });

    it('budgets input from the smaller byte bound: the row\'s, or a transport cap the catalog states, never above the relay\'s own', () => {
        const transport = { contract: 'ezil.gateway.transport.v1', max_request_bytes: { '/v1/messages': 100_000, '/v1/responses': 10_000_000 } };
        const models = openCodeCatalog({ ...CATALOG, transport }, undefined).provider.ezil.models;
        expect(models['gemini-3.8-flash'].limit.input).toBe(20_000); // the transport cap is smaller
        expect(models['gpt-astra'].limit.input).toBe(40_000); // 10 MB never relaxes the relay's 256 KiB; the row is smaller still
        const wide = { ...transport, max_request_bytes: { '/v1/messages': 500_000, '/v1/responses': 10_000_000 } };
        expect(openCodeCatalog({ ...CATALOG, transport: wide }, undefined).provider.ezil.models['gemini-3.8-flash'].limit.input).toBe(39_788);
        const unknown = openCodeCatalog({ ...CATALOG, transport: { ...transport, contract: 'other' } }, undefined).provider.ezil.models;
        expect(unknown['gemini-3.8-flash'].limit.input).toBe(39_788);
        const big = openCodeCatalog({ ...CATALOG, data: [row('big', 'openai-responses', { max_input_tokens: 1_000_000 })] }, undefined);
        expect(big.provider.ezil.models.big.limit.input).toBe(Math.floor(262_144 / 5));
    });

    it('opts Claude 5.1+ Messages rows out of OpenCode\'s thinking block binding, keeping its adaptive default', () => {
        const ids = ['claude-sonnet-5-5', 'claude-sonnet-5.5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1',
            'claude-sonnet-5', 'claude-haiku-4-5', 'claude-mythos-5-1', 'gemini-3.8-flash', 'qwen.qwen3-coder-next'];
        const data = [...ids.map(id => row(id, 'anthropic-messages')), row('claude-opus-5-5-responses', 'openai-responses')];
        const models = openCodeCatalog({ ...CATALOG, data }, undefined).provider.ezil.models;
        const optedOut = Object.keys(models).filter(id => models[id].options !== undefined);
        expect(optedOut).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5.5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1']);
        for (const id of optedOut) expect(models[id].options).toEqual({ thinking: { type: 'adaptive', blockBinding: false } });
        expect(bindsThinkingBlocks('claude-opus-6')).toBe(true);
        expect(bindsThinkingBlocks('anthropic.claude-sonnet-5-5@2026')).toBe(true);
        expect(bindsThinkingBlocks('claude-3-7-sonnet')).toBe(false);
    });

    it('lists no row whose byte bound leaves no room once Messages framing is taken out', () => {
        const tiny = [row('tiny-messages', 'anthropic-messages', { max_input_tokens: INPUT_FRAMING + 4 }),
            row('tiny-responses', 'openai-responses', { max_input_tokens: INPUT_FRAMING + 4 })];
        expect(Object.keys(openCodeCatalog({ ...CATALOG, data: tiny }, undefined).provider.ezil.models)).toEqual(['tiny-responses']);
    });

    it('uses the EZiL Models extension\'s Messages framing allowance', () => {
        const source = readFileSync(join(worker, '..', 'extensions', 'ezil-models', 'src', 'gateway-messages.ts'), 'utf8');
        expect(Number(/export const INPUT_FRAMING = (\d+);/.exec(source)?.[1])).toBe(INPUT_FRAMING);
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

describe('sseTerminal: end of a streamed reply, by SSE event', () => {
    const feed = (names: string[], ...chunks: string[]) => {
        const terminal = sseTerminal(names);
        return chunks.map(chunk => terminal.push(Buffer.from(chunk))).at(-1);
    };
    const delta = (text: string) => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}\n\n`;

    it('ignores the event names inside model text, even text that looks like a whole SSE frame', () => {
        expect(feed(['message_stop'], delta('say "message_stop" now'))).toBe(false);
        expect(feed(['message_stop'], delta('event: message_stop\n\ndata: {"type":"message_stop"}\n\n'))).toBe(false);
        expect(feed(['response.completed'], 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"response.completed"}\n\n')).toBe(false);
        expect(feed(['message_stop'], ': message_stop\n\n')).toBe(false); // a comment
    });

    it('ends on the terminal event, split anywhere and with any line ending', () => {
        const frame = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
        expect(feed(['message_stop'], frame)).toBe(true);
        for (let cut = 1; cut < frame.length; cut++) expect(feed(['message_stop'], frame.slice(0, cut), frame.slice(cut))).toBe(true);
        expect(feed(['message_stop'], frame.replaceAll('\n', '\r\n'))).toBe(true);
        expect(feed(['message_stop'], 'event: message_stop\r', '\ndata: {}\r', '\n\r', '\n')).toBe(true);
        expect(feed(['message_stop'], frame.replaceAll('\n', '\r'))).toBe(true);
        expect(feed(['message_stop'], 'event:message_stop\ndata:{}\n\n')).toBe(true);
    });

    it('reads a data-only frame\'s top-level type, as the extension does, and needs the blank line', () => {
        expect(feed(['response.completed'], 'data: {"type":"response.completed","response":{}}\n\n')).toBe(true);
        expect(feed(['response.completed'], 'data: {"type":"response.output_text.delta","delta":"{\\"type\\":\\"response.completed\\"}"}\n\n')).toBe(false);
        expect(feed(['message_stop'], 'event: message_stop\ndata: {"type":"message_stop"}\n')).toBe(false); // cut before the frame ended
        expect(feed(['message_stop'], 'event: message_stop\n\n')).toBe(false); // no data: never dispatched
        expect(feed(['message_stop'], 'event: ping\ndata: {"type":"message_stop"}\n\n')).toBe(false); // the event field wins
    });
});

describe('relay key', () => {
    it('accepts the key in Authorization: Bearer or x-api-key, and every one sent must match', () => {
        const key = Buffer.from(new Bun.CryptoHasher('sha256').update(RELAY_KEY).digest());
        expect(relayKeyPresented({ authorization: `Bearer ${RELAY_KEY}` }, key)).toBe(true);
        expect(relayKeyPresented({ 'x-api-key': RELAY_KEY }, key)).toBe(true);
        expect(relayKeyPresented({ authorization: `Bearer ${RELAY_KEY}`, 'x-api-key': RELAY_KEY }, key)).toBe(true);
        expect(relayKeyPresented({}, key)).toBe(false);
        expect(relayKeyPresented({ authorization: RELAY_KEY }, key)).toBe(false);
        expect(relayKeyPresented({ authorization: `Bearer ${RELAY_KEY}`, 'x-api-key': 'ezil-computer-relay' }, key)).toBe(false);
        expect(relayKeyPresented({ 'x-api-key': RELAY_KEY.slice(1) }, key)).toBe(false);
        expect(relayKeyPresented({ 'x-api-key': RELAY_KEY }, null)).toBe(false);
    });

    it('writes a random 64-hex key without a newline, 0600 in a 0700 directory, and keeps a valid one', () => {
        const root = mkdtempSync(join(tmpdir(), 'opencode-key-'));
        try {
            const file = join(root, 'run', 'ezil', 'opencode', 'relay-key');
            const key = ensureRelayKey(file);
            expect(key).toMatch(/^[0-9a-f]{64}$/);
            expect(readFileSync(file, 'utf8')).toBe(key);
            expect(statSync(file).mode & 0o777).toBe(0o600);
            expect(statSync(join(root, 'run', 'ezil', 'opencode')).mode & 0o777).toBe(0o700);
            expect(ensureRelayKey(file)).toBe(key);
            expect(ensureRelayKey(join(root, 'other', 'relay-key'))).not.toBe(key);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('replaces a key that is malformed, too open or a link, and tightens or refuses its directory', () => {
        const root = mkdtempSync(join(tmpdir(), 'opencode-key-'));
        try {
            const dir = join(root, 'opencode');
            const file = join(dir, 'relay-key');
            mkdirSync(dir, { mode: 0o755 });
            chmodSync(dir, 0o755);
            writeFileSync(file, `${RELAY_KEY}\n`, { mode: 0o600 });
            const first = ensureRelayKey(file);
            expect(first).not.toBe(RELAY_KEY);
            expect(statSync(dir).mode & 0o777).toBe(0o700);
            chmodSync(file, 0o644);
            const second = ensureRelayKey(file);
            expect(second).not.toBe(first);
            rmSync(file);
            writeFileSync(join(root, 'elsewhere'), RELAY_KEY, { mode: 0o600 });
            symlinkSync(join(root, 'elsewhere'), file);
            expect(ensureRelayKey(file)).not.toBe(RELAY_KEY);
            expect(readFileSync(join(root, 'elsewhere'), 'utf8')).toBe(RELAY_KEY);
            const shared = join(root, 'shared');
            mkdirSync(shared);
            chmodSync(shared, 0o777);
            expect(() => ensureRelayKey(join(shared, 'relay-key'))).toThrow();
            expect(statSync(shared).mode & 0o7777).toBe(0o777); // a shared directory such as /tmp is never changed
            expect(existsSync(join(shared, 'relay-key'))).toBe(false);
        } finally { rmSync(root, { recursive: true, force: true }); }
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
async function fixture({ handler, env, relayKey = RELAY_KEY, models = (_seen: Seen, res: ServerResponse) => catalogResponse(res, 'gemini-3.8-flash,gpt-astra') }:
    { handler?: Handler; env?: Record<string, string | undefined>; relayKey?: string; models?: Handler } = {}) {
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
        env: env ?? { EZIL_AI_BASE_URL: `http://127.0.0.1:${upstreamPort}/ai/v1`, EZIL_AI_PROXY_TOKEN: TOKEN }, relayKey,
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
    // Every call presents the relay key as OpenCode's @ai-sdk/openai does, unless `key: false`.
    const call = (method: string, path: string, { headers = {}, body, key = true }: { headers?: Record<string, string>; body?: string | Buffer; key?: boolean } = {}) =>
        new Promise<{ status: number; headers: IncomingMessage['headers']; body: string }>((resolve, reject) => {
            const sent = { host: `127.0.0.1:${port}`, ...(key ? { authorization: `Bearer ${RELAY_KEY}` } : {}), ...headers };
            const req = request({ host: '127.0.0.1', port, method, path, headers: sent }, res => {
                const chunks: Buffer[] = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            req.end(body);
        });
    const inference = (path: string, body = '{"model":"gemini-3.8-flash","stream":true}', headers: Record<string, string> = {}, key = true) =>
        call('POST', path, { body, key, headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': RELAY_KEY } : {}),
            'anthropic-version': '2023-06-01', ...headers } });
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
        expect(JSON.stringify(f.seen)).not.toContain(RELAY_KEY);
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

    it('keeps the turn open when "message_stop" is only model text in a reply that ends without its terminal event', async () => {
        const f = await fixture({ handler: (_seen, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"message_stop event: message_stop\\n\\n"}}\n\n');
            res.end('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"type\\":\\"message_stop"}}\n\n');
        } });
        await f.inference('/v1/messages');
        await f.inference('/v1/messages');
        const keys = f.posts().map(entry => entry.headers['idempotency-key']);
        expect(keys).toHaveLength(2);
        expect(keys[1]).toBe(keys[0]); // the retry is the same turn: never a second charge
        expect(f.logs.filter((line: any) => line.event === 'opencode_relay' && line.outcome === 'complete' && line.finished === false)).toHaveLength(2);
    });

    it('keeps the key after a 409 replay, so a retry is answered "already processed" again and never charged', async () => {
        const f = await fixture({ handler: (_seen, res) => {
            res.writeHead(409, { 'content-type': 'application/json', 'x-ezil-request-id': 'req_replay' });
            res.end(JSON.stringify({ error: { code: 'idempotency_replay', request_id: 'req_replay' } }));
        } });
        const first = await f.inference('/v1/messages');
        const second = await f.inference('/v1/messages');
        expect([first.status, second.status]).toEqual([409, 409]);
        expect(JSON.parse(second.body).error.message).toContain('already processed');
        const keys = f.posts().map(entry => entry.headers['idempotency-key']);
        expect(keys[1]).toBe(keys[0]);
    });

    it('answers 401 without the relay key, or with a wrong one, before any route, and contacts nothing', async () => {
        const f = await fixture();
        const reads = f.seen.length;
        for (const headers of [{}, { authorization: 'Bearer ezil-computer-relay' }, { 'x-api-key': 'ezil-computer-relay' },
            { authorization: `Bearer ${TOKEN}` }, { authorization: RELAY_KEY }, { 'x-api-key': RELAY_KEY, authorization: 'Bearer wrong' }]) {
            for (const [method, path] of [['POST', '/v1/messages'], ['POST', '/v1/responses'], ['GET', '/v1/models'], ['POST', '/v1/chat/completions']]) {
                const reply = await f.call(method!, path!, { key: false, headers: { 'content-type': 'application/json', ...headers },
                    body: method === 'POST' ? '{"model":"gemini-3.8-flash","stream":true}' : undefined });
                expect(reply.status).toBe(401);
                expect(JSON.parse(reply.body).error).toMatchObject({ code: 'relay_unauthorized', source: 'ezil-opencode-relay' });
                expect(reply.body).not.toContain(TOKEN);
            }
        }
        expect(f.seen.length).toBe(reads);
        expect(JSON.stringify(f.logs)).not.toContain(RELAY_KEY);
        expect((await f.inference('/v1/messages', undefined, { 'x-api-key': RELAY_KEY }, false)).status).toBe(200);
        expect((await f.call('GET', '/v1/models')).status).toBe(200);
    });

    it('answers 401 to everyone when started without a valid relay key', async () => {
        const f = await fixture({ relayKey: 'short' });
        expect((await f.inference('/v1/messages', undefined, { 'x-api-key': 'short', authorization: 'Bearer short' }, false)).status).toBe(401);
        expect(f.posts()).toHaveLength(0);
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
            const relay = startRelay({ env, relayKey: RELAY_KEY, port: 0, catalogFile, configDir: root, log: () => {},
                fetchImpl: async () => { calls++; throw new Error('must not be called'); } });
            try {
                await relay.ready;
                const port = relay.state.port;
                const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST',
                    headers: { 'content-type': 'application/json', 'x-api-key': RELAY_KEY }, body: '{}' });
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

describe('relay --start: the detached relay holds no credential in its environment or argv', () => {
    it('writes the key first, hands key and token over stdin, and serves only with the key', async () => {
        const root = mkdtempSync(join(tmpdir(), 'opencode-start-'));
        const upstreamSeen: IncomingMessage['headers'][] = [];
        const upstream = createServer((req, res) => {
            upstreamSeen.push(req.headers);
            req.resume();
            req.on('end', () => catalogResponse(res, 'gemini-3.8-flash'));
        });
        const upstreamPort = await listen(upstream);
        const probe = createServer();
        const port = await listen(probe);
        await new Promise<void>(resolve => probe.close(() => resolve()));
        const keyFile = join(root, 'run', 'opencode', 'relay-key');
        const pidFile = join(root, 'run', 'opencode', 'relay.pid');
        let pid = 0;
        try {
            const started = spawn('node', [relayScript, '--start'], { stdio: ['ignore', 'ignore', 'ignore'], env: {
                PATH: process.env.PATH, HOME: root, EZIL_AI_BASE_URL: `http://127.0.0.1:${upstreamPort}/ai/v1`, EZIL_AI_PROXY_TOKEN: TOKEN,
                EZIL_EDITOR_BRIDGE_TOKEN: 'b2'.repeat(32), EZIL_OPENCODE_RELAY_KEY_FILE: keyFile, EZIL_OPENCODE_RELAY_PID_FILE: pidFile,
                EZIL_OPENCODE_RELAY_LOG: join(root, 'relay.log'), EZIL_OPENCODE_RELAY_PORT: String(port),
                EZIL_OPENCODE_CATALOG_FILE: join(root, 'run', 'opencode', 'catalog.jsonc'),
            } });
            expect(await new Promise(resolve => started.on('exit', resolve))).toBe(0);
            const key = readFileSync(keyFile, 'utf8');
            expect(key).toMatch(/^[0-9a-f]{64}$/);
            expect(statSync(keyFile).mode & 0o777).toBe(0o600);
            pid = Number(readFileSync(pidFile, 'utf8').trim());
            const environ = readFileSync(`/proc/${pid}/environ`, 'latin1');
            const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'latin1');
            expect(environ).toContain('EZIL_AI_BASE_URL=');
            for (const secret of [TOKEN, key, 'b2'.repeat(32), 'EZIL_AI_PROXY_TOKEN', 'EZIL_EDITOR_BRIDGE_TOKEN']) {
                expect(environ).not.toContain(secret);
                expect(cmdline).not.toContain(secret);
            }
            const ask = async (headers: Record<string, string>) => {
                for (let attempt = 0; ; attempt++) {
                    try { return await fetch(`http://127.0.0.1:${port}/v1/models`, { headers }); } catch (error) {
                        if (attempt > 50) throw error;
                        await Bun.sleep(100);
                    }
                }
            };
            expect((await ask({})).status).toBe(401);
            expect((await ask({ authorization: `Bearer ${key}` })).status).toBe(200);
            expect(upstreamSeen.length).toBeGreaterThan(0);
            expect(upstreamSeen.every(headers => headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
            expect(readFileSync(join(root, 'relay.log'), 'utf8')).not.toContain(key);
        } finally {
            if (pid) try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
            upstream.closeAllConnections();
            await new Promise<void>(resolve => upstream.close(() => resolve()));
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('relay --start without a relay key: OpenCode still starts, with no EZiL models', () => {
    it('exits non-zero, writes no key, starts no relay and removes an earlier catalog', async () => {
        const root = mkdtempSync(join(tmpdir(), 'opencode-nokey-'));
        try {
            // A shared directory such as /tmp is refused for the key, so the relay cannot initialize.
            const shared = join(root, 'shared');
            mkdirSync(shared);
            chmodSync(shared, 0o777);
            const keyFile = join(shared, 'relay-key');
            const catalogFile = join(root, 'catalog.jsonc');
            writeFileSync(catalogFile, JSON.stringify(openCodeCatalog(CATALOG, undefined)));
            const pidFile = join(root, 'relay.pid');
            const started = spawn('node', [relayScript, '--start'], { stdio: ['ignore', 'ignore', 'ignore'], env: {
                PATH: process.env.PATH, HOME: root, EZIL_AI_BASE_URL: 'http://127.0.0.1:9/ai/v1', EZIL_AI_PROXY_TOKEN: TOKEN,
                EZIL_OPENCODE_RELAY_KEY_FILE: keyFile, EZIL_OPENCODE_RELAY_PID_FILE: pidFile,
                EZIL_OPENCODE_RELAY_LOG: join(root, 'relay.log'), EZIL_OPENCODE_CATALOG_FILE: catalogFile,
            } });
            expect(await new Promise(resolve => started.on('exit', resolve))).not.toBe(0);
            expect(existsSync(keyFile)).toBe(false);
            expect(existsSync(pidFile)).toBe(false);
            // The catalog is the only place the key file is referenced; with it gone, OpenCode reads just the static
            // managed file, which references no file, so it starts on its own providers and lists no EZiL model.
            expect(existsSync(catalogFile)).toBe(false);
            const managed = readFileSync(join(worker, 'opencode', 'managed', 'opencode.json'), 'utf8');
            expect(managed).not.toMatch(/\{(file|env):/);
            expect(JSON.parse(managed).provider.ezil.models).toBeUndefined();
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
});

describe('the Worker never forwards the relay port', () => {
    it('blocks 47631 on code-server /proxy and /absproxy and on port hosts', () => {
        expect(OPENCODE_RELAY_PORT).toBe(RELAY_PORT);
        for (const target of ['https://8443-guac-u-c-code.ezil.org/proxy/47631/v1/messages', 'https://8443-guac-u-c-code.ezil.org/absproxy/47631/',
            'https://8443-guac-u-c-code.ezil.org/preview-ws/proxy/%34%37%36%33%31/', 'https://47631-guac-u-c-code.ezil.org/']) {
            expect(isAssignmentPreloadForward(new URL(target), true)).toBe(true);
        }
        expect(isAssignmentPreloadForward(new URL('https://8443-guac-u-c-code.ezil.org/proxy/47632/'), true)).toBe(false);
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
        expect(env).toEqual({ EZIL_AI_PROXY_TOKEN: null, EZIL_AI_BASE_URL: null, EZIL_CODE_BROWSER_MCP_TOKEN: null, EZIL_EDITOR_BRIDGE_TOKEN: null, EZIL_PROFILE_EDITOR_BOOT_TOKEN: null });
    });
});
