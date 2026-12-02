// Integration: the VS Code-facing provider against in-process mock Anthropic / OpenAI servers, with a
// fake `vscode` module. Exercises the full Agent-mode tool-call round trip both ways.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { parseModelsConfig, type ResolvedConfig, type ResolvedModel } from '../src/config';
import { forgetGatewayModels, gatewayCatalogModels, parseGatewayModels } from '../src/gateway';
import type { Usage } from '../src/types';
import { startMockAnthropic, type MockServer as AnthropicMock } from './fixtures/mock-anthropic';
import { startMockOpenAI, type MockServer as OpenAIMock } from './fixtures/mock-openai';

import { TextPart, ToolCallPart, ToolResultPart, DataPart, ThinkingPart, EventEmitter, fakeVscode } from './fixtures/fake-vscode';

const showRetryError = mock(async (_message: string, ..._actions: string[]): Promise<string | undefined> => undefined);
const retryCommand = mock(async (_command: string) => undefined);
const showCreditWarning = mock(async (_message: string, ..._actions: string[]): Promise<string | undefined> => undefined);
const openExternal = mock(async (_uri: URL) => true);
(fakeVscode.window as Record<string, unknown>).showErrorMessage = showRetryError;
(fakeVscode.window as Record<string, unknown>).showWarningMessage = showCreditWarning;
(fakeVscode.commands as Record<string, unknown>).executeCommand = retryCommand;
(fakeVscode.env as Record<string, unknown>).openExternal = openExternal;

mock.module('vscode', () => fakeVscode);

const providerModule = await import('../src/provider');
const { EZiLModelsProvider, toNeutralMessage, toInformation, requestForLog } = providerModule;

type Token = { isCancellationRequested: boolean; onCancellationRequested: (cb: () => void) => { dispose(): void }; cancel(): void };
function token(): Token {
    const listeners: (() => void)[] = [];
    const value: Token = { isCancellationRequested: false, onCancellationRequested: cb => { listeners.push(cb); return { dispose() {} }; }, cancel() { value.isCancellationRequested = true; for (const cb of listeners) cb(); } };
    return value;
}
const message = (role: number, content: unknown[], name?: string) => ({ role, content, name });
const CREATE_FILE = { name: 'create_file', description: 'Create a file', inputSchema: { type: 'object', properties: { filePath: { type: 'string' }, content: { type: 'string' } }, required: ['filePath', 'content'] } };
const KEY = 'sk-test-secret-key-000111222';

let anthropic: AnthropicMock;
let openai: OpenAIMock;
let config: ResolvedConfig;
let logs: string[];
let usages: { model: string; usage: Usage }[];
let logRequests = false;
let provider: InstanceType<typeof EZiLModelsProvider>;

beforeAll(async () => {
    anthropic = await startMockAnthropic({ apiKey: KEY });
    openai = await startMockOpenAI({ apiKey: KEY });
    config = parseModelsConfig(JSON.stringify({
        providers: {
            anthropic: { type: 'anthropic', apiKey: '{env:TEST_KEY}', baseUrl: anthropic.url },
            foundry: { type: 'anthropic-foundry', apiKey: KEY, baseUrl: `${anthropic.url}/anthropic` },
            compat: { type: 'openai-compatible', apiKey: KEY, baseUrl: `${openai.url}/v1` },
            azure: { type: 'azure-openai', apiKey: KEY, baseUrl: `${openai.url}/openai/v1`, apiVersion: 'preview' },
            unreachable: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' },
        },
        models: [
            { id: 'claude', provider: 'anthropic', model: 'claude-sonnet-5', thinking: { type: 'adaptive', effort: 'high' }, default: true, roles: ['default'] },
            { id: 'claude-foundry', provider: 'foundry', model: 'my-deployment', cache: { ttl: '1h' } },
            { id: 'gpt', provider: 'compat', model: 'gpt-mock' },
            { id: 'gpt-azure', provider: 'azure', model: 'gpt-deployment' },
            { id: 'bad-key', provider: 'anthropic', model: 'mock-401' },
            { id: 'echo-key', provider: 'anthropic', model: 'mock-401-echo' },
            { id: 'limited', provider: 'anthropic', model: 'mock-429' },
            { id: 'refuses', provider: 'anthropic', model: 'mock-refusal' },
            { id: 'nowhere', provider: 'unreachable', model: 'x' },
        ],
    }), { env: { TEST_KEY: KEY } });
    logs = []; usages = [];
    provider = new EZiLModelsProvider(host);
});
const host = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.throwIfAborted();
        if (String(input).startsWith(anthropic.url)) return anthropic.fetch(input, init);
        if (String(input).startsWith(openai.url)) return openai.fetch(input, init);
        throw new TypeError('fetch failed');
    }) as typeof fetch,
    models: () => config.models,
    configError: () => undefined,
    secrets: () => config.secrets,
    logRequests: () => logRequests,
    log: (line: string) => logs.push(line),
    recordUsage: (model: ResolvedModel, usage: Usage) => usages.push({ model: model.id, usage }),
};
afterAll(async () => { await anthropic.close(); await openai.close(); });

async function run(modelId: string, messages: unknown[], tools: unknown[] = [CREATE_FILE], toolMode = 1, cancel?: Token) {
    const info = toInformation(config.models.find(model => model.id === modelId)!);
    const parts: unknown[] = [];
    await provider.provideLanguageModelChatResponse(info as never, messages as never, { tools, toolMode, modelOptions: { _enableThinking: true, requestInitiator: 'github.copilot-chat' } } as never, { report: (part: unknown) => parts.push(part) }, (cancel ?? token()) as never);
    return parts;
}

describe('VS Code bridge', () => {
    test('maps every part class and the System role (3) to neutral messages', () => {
        const neutral = toNeutralMessage(message(3, [new TextPart('sys'), DataPart.text('ephemeral', 'cache_control')]) as never);
        expect(neutral).toEqual({ role: 'system', parts: [{ type: 'text', value: 'sys' }, { type: 'data', mimeType: 'cache_control', data: new TextEncoder().encode('ephemeral') }] });
        const assistant = toNeutralMessage(message(2, [new ThinkingPart('', undefined, { signature: 's', _completeThinking: 't' }), new TextPart('hi'), new ToolCallPart('c1', 'create_file', { a: 1 })]) as never);
        expect(assistant.parts).toEqual([{ type: 'thinking', value: '', id: undefined, metadata: { signature: 's', _completeThinking: 't' } }, { type: 'text', value: 'hi' }, { type: 'tool_call', callId: 'c1', name: 'create_file', input: { a: 1 } }]);
        const user = toNeutralMessage(message(1, [new ToolResultPart('c1', [new TextPart('ok'), new DataPart(new Uint8Array([1, 2]), 'image/png')])], 'tool') as never);
        expect(user).toEqual({ role: 'user', name: 'tool', parts: [{ type: 'tool_result', callId: 'c1', content: [{ type: 'text', value: 'ok' }, { type: 'data', mimeType: 'image/png', data: new Uint8Array([1, 2]) }] }] });
    });

    test('model information carries capabilities, limits and the default flag', async () => {
        const infos = await provider.provideLanguageModelChatInformation({ silent: true } as never, token() as never);
        expect(infos.map(info => info.id)).toEqual(config.models.map(model => model.id));
        expect(infos[0]).toEqual(expect.objectContaining({ id: 'claude', name: 'claude', family: 'claude', version: '1', maxInputTokens: 200_000, maxOutputTokens: 64_000, capabilities: { toolCalling: true, imageInput: true }, isDefault: true, isUserSelectable: true }));
        expect((infos[1] as { isDefault?: boolean }).isDefault).toBe(false);
        expect(await provider.provideTokenCount(infos[0]!, 'hello world', token() as never)).toBeGreaterThan(0);
        expect(await provider.provideTokenCount(infos[0]!, message(1, [new TextPart('hello world'), new DataPart(new Uint8Array(3), 'image/png')]) as never, token() as never)).toBeGreaterThan(1600);
    });
});

describe('Anthropic round trip through the provider', () => {
    test('turn 1 streams text + tool call; turn 2 with the tool result reads the cache', async () => {
        anthropic.requests.length = 0; usages.length = 0;
        const system = message(3, [new TextPart(`You are an expert AI programming assistant. ${'Follow the rules. '.repeat(120)}`)]);
        const turn1 = await run('claude', [system, message(1, [new TextPart('create hello.txt containing hi')])]);
        expect(turn1.filter(part => part instanceof TextPart).map(part => (part as TextPart).value).join('')).toBe('I will create hello.txt now.');
        const call = turn1.find(part => part instanceof ToolCallPart) as ToolCallPart;
        expect(call.name).toBe('create_file');
        expect(call.input).toEqual({ filePath: '/home/coder/project/hello.txt', content: 'hi\n' });
        const request1 = anthropic.requests[0]!;
        expect(request1.url).toBe('/v1/messages');
        expect(request1.headers['x-api-key']).toBe(KEY);
        expect(request1.headers['anthropic-version']).toBe('2023-06-01');
        expect(request1.headers.authorization).toBeUndefined();
        expect(request1.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
        expect(request1.body.output_config).toEqual({ effort: 'high' });
        expect((request1.body.system as { cache_control: unknown }[])[0]!.cache_control).toEqual({ type: 'ephemeral' });
        expect((request1.body.tools as { name: string; cache_control?: unknown }[])[0]).toEqual(expect.objectContaining({ name: 'create_file', cache_control: { type: 'ephemeral' } }));
        expect(usages[0]!.usage.cacheWriteTokens).toBeGreaterThan(0);
        expect(usages[0]!.usage.cacheReadTokens).toBe(0);

        const turn2 = await run('claude', [
            system,
            message(1, [new TextPart('create hello.txt containing hi')]),
            message(2, [new TextPart('I will create hello.txt now.'), new ToolCallPart(call.callId, call.name, call.input)]),
            message(1, [new ToolResultPart(call.callId, [new TextPart('The following files were successfully edited:\n/home/coder/project/hello.txt\n')])], 'tool'),
        ]);
        expect(turn2.map(part => (part as TextPart).value).join('')).toBe('Done. I created the file as requested.');
        const request2 = anthropic.requests[1]!;
        const messages = request2.body.messages as { role: string; content: Record<string, unknown>[] }[];
        expect(messages.map(entry => entry.role)).toEqual(['user', 'assistant', 'user']);
        expect(messages[1]!.content[1]).toEqual({ type: 'tool_use', id: call.callId, name: 'create_file', input: call.input });
        expect(messages[2]!.content[0]).toEqual({ type: 'tool_result', tool_use_id: call.callId, content: [{ type: 'text', text: expect.stringContaining('successfully edited') }], cache_control: { type: 'ephemeral' } });
        expect(usages[1]!.usage.cacheReadTokens).toBeGreaterThan(0);
        expect(logs.some(line => line.includes('[request] claude ->'))).toBe(true);
        for (const line of logs) expect(line).not.toContain(KEY);
    });

    test('Foundry provider posts to <base>/anthropic/v1/messages with x-api-key and 1h cache ttl', async () => {
        anthropic.requests.length = 0;
        await run('claude-foundry', [message(3, [new TextPart('sys')]), message(1, [new TextPart('hello')])], []);
        const request = anthropic.requests[0]!;
        expect(request.url).toBe('/anthropic/v1/messages');
        expect(request.headers['x-api-key']).toBe(KEY);
        expect(request.body.model).toBe('my-deployment');
        expect((request.body.system as { cache_control: unknown }[])[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
        expect(request.body.tools).toBeUndefined();
    });

    test('thinking parts are reported when the proposed class exists and dropped otherwise; logRequests prints a redacted body', async () => {
        anthropic.next([{ type: 'thinking', thinking: 'pondering', signature: 'SIG' }, { type: 'text', text: 'answer' }]);
        logRequests = true; logs.length = 0;
        const withThinking = await run('claude', [message(3, [new TextPart(`secret in prompt ${KEY}`)]), message(1, [new TextPart('q')])], []);
        logRequests = false;
        expect(withThinking.filter(part => part instanceof ThinkingPart)).toHaveLength(3);
        expect((withThinking.at(-2) as ThinkingPart).metadata).toEqual({ signature: 'SIG', _completeThinking: 'pondering' });
        expect((withThinking.at(-1) as TextPart).value).toBe('answer');
        const dump = logs.find(line => line.includes('"messages"'))!;
        expect(dump).toContain('"system"');
        expect(dump).toContain('[redacted]');
        expect(dump).not.toContain(KEY);
        // Without the proposed class (stable VS Code without the proposal): thinking is dropped, text still flows.
        mock.module('vscode', () => ({ ...fakeVscode, LanguageModelThinkingPart: undefined }));
        try {
            // A query string makes bun evaluate a second copy of provider.ts against the re-mocked `vscode`.
            const freshCopy: string = '../src/provider?nothinking';
            const { EZiLModelsProvider: Without } = await import(freshCopy) as typeof providerModule;
            const bare = new Without(host);
            anthropic.next([{ type: 'thinking', thinking: 'pondering', signature: 'SIG' }, { type: 'text', text: 'answer' }]);
            const parts: unknown[] = [];
            await bare.provideLanguageModelChatResponse(toInformation(config.models[0]!) as never, [message(1, [new TextPart('q')])] as never, { tools: [], toolMode: 1, modelOptions: {} } as never, { report: (part: unknown) => parts.push(part) }, token() as never);
            expect(parts).toEqual([new TextPart('answer')]);
        } finally { mock.module('vscode', () => fakeVscode); }
    });

    test('errors are readable and never leak keys; refusal becomes an error; cancellation is silent', async () => {
        await expect(run('bad-key', [message(1, [new TextPart('q')])], [])).rejects.toThrow(/rejected the API key \(401\).*providers\.anthropic\.apiKey/);
        const echoed = await run('echo-key', [message(1, [new TextPart('q')])], []).then(() => undefined, (error: Error) => error);
        expect(echoed).toBeInstanceOf(Error);
        expect(echoed!.message).toMatch(/Upstream said: authentication_error: invalid x-api-key \[redacted\]/);
        expect(echoed!.message).not.toContain(KEY);
        await expect(run('limited', [message(1, [new TextPart('q')])], [])).rejects.toThrow(/rate limiting \(429\); retry after 7s/);
        anthropic.next([]); // refusal before any text -> error; with text already streamed the note is appended instead
        await expect(run('refuses', [message(1, [new TextPart('q')])], [])).rejects.toThrow(/declined this request \(cyber\)/);
        const partial = await run('refuses', [message(1, [new TextPart('q')])], []);
        expect(partial.map(part => (part as TextPart).value).join('')).toMatch(/Mock Claude reply.*_The model declined this request \(cyber\)/s);
        await expect(run('nowhere', [message(1, [new TextPart('q')])], [])).rejects.toThrow(/cannot reach unreachable at 127\.0\.0\.1:9/);
        const cancel = token(); cancel.cancel();
        anthropic.requests.length = 0;
        expect(await run('claude', [message(1, [new TextPart('q')])], [], 1, cancel)).toEqual([]);
        expect(anthropic.requests).toHaveLength(0);
        for (const line of logs) expect(line).not.toContain(KEY);
    });
});

describe('OpenAI-compatible round trip through the provider', () => {
    test('tool call and tool result flow through chat completions with Bearer auth', async () => {
        openai.requests.length = 0;
        const turn1 = await run('gpt', [message(3, [new TextPart('You are helpful.')]), message(1, [new TextPart('create hello.txt containing hi')])], [CREATE_FILE], 2);
        const call = turn1.find(part => part instanceof ToolCallPart) as ToolCallPart;
        expect(call.name).toBe('create_file');
        expect(call.input).toEqual({ filePath: '/home/coder/project/hello.txt', content: 'hi\n' });
        const request1 = openai.requests[0]!;
        expect(request1.url).toBe('/v1/chat/completions');
        expect(request1.headers.authorization).toBe(`Bearer ${KEY}`);
        expect(request1.body.tool_choice).toBe('required');
        expect(request1.body.max_tokens).toBe(32_768);
        expect((request1.body.messages as { role: string }[]).map(entry => entry.role)).toEqual(['system', 'user']);

        const turn2 = await run('gpt', [
            message(3, [new TextPart('You are helpful.')]),
            message(1, [new TextPart('create hello.txt containing hi')]),
            message(2, [new TextPart('I will create hello.txt now.'), new ToolCallPart(call.callId, call.name, call.input)]),
            message(1, [new ToolResultPart(call.callId, [new TextPart('ok')])]),
        ]);
        expect(turn2.map(part => (part as TextPart).value).join('')).toBe('Done. I created the file as requested.');
        const messages = openai.requests[1]!.body.messages as Record<string, unknown>[];
        expect(messages.map(entry => entry.role)).toEqual(['system', 'user', 'assistant', 'tool']);
        expect(messages[2]!.tool_calls).toEqual([{ id: call.callId, type: 'function', function: { name: 'create_file', arguments: JSON.stringify(call.input) } }]);
        expect(messages[3]).toEqual({ role: 'tool', tool_call_id: call.callId, content: 'ok' });
        expect(usages.at(-1)!.usage.inputTokens).toBeGreaterThan(0);
    });

    test('Azure OpenAI uses the api-key header and the openai/v1 path with api-version', async () => {
        openai.requests.length = 0;
        await run('gpt-azure', [message(1, [new TextPart('hello')])], []);
        const request = openai.requests[0]!;
        expect(request.url).toBe('/openai/v1/chat/completions?api-version=preview');
        expect(request.headers['api-key']).toBe(KEY);
        expect(request.headers.authorization).toBeUndefined();
        expect(request.body.max_completion_tokens).toBe(32_768);
    });
});

test('requestForLog shortens base64 payloads', () => {
    const body = { messages: [{ content: [{ type: 'image', source: { data: 'A'.repeat(500) } }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'B'.repeat(500)}` } }] }] };
    const text = requestForLog(body, ['nothing']);
    expect(text).toContain('<500 base64 chars>');
    expect(text).toContain('data:image/png;base64,<omitted>');
    expect(text.length).toBeLessThan(400);
});

// Gateway bridge coverage uses the same VS Code mock and entirely injected transports.
const { gw } = await import('./fixtures/gateway');
const { frames, messageJson } = await import('./fixtures/gateway-response');
const { gatewayTokenCount, KIMI } = await import('../src/gateway-messages');

test('picker labels signed provider and EZiL total context without changing the chat input budget', () => {
    const row = { id: 'claude-sonnet-5-5', enabled: true, max_input_tokens: 272_000, max_input_bytes: 1_000_000, max_output_tokens: 64_000,
        context_window_tokens: 272_000, provider_context_window_tokens: 1_000_000,
        protocols: ['anthropic-messages'], availability: { state: 'available', reasons: [] } };
    const catalog = parseGatewayModels({ contract: 'ezil.gateway.models.v1', data: [row] });
    const model = gatewayCatalogModels(gw().provider, catalog, [])[0]!;
    const info = toInformation(model);
    expect(info.detail).toContain('Provider context: 1,000,000 tokens · EZiL context cap: 272,000 tokens');
    expect(info.tooltip).toContain('Provider context: 1,000,000 tokens · EZiL context cap: 272,000 tokens');
    expect(info.maxInputTokens).toBe(toInformation({ ...model, gatewayProviderContextWindowTokens: undefined }).maxInputTokens);
    expect(toInformation({ ...model, gatewayProviderContextWindowTokens: undefined }).detail).not.toContain('Provider context:');
    expect(toInformation({ ...model, gatewayProviderContextWindowTokens: 100_000 }).detail).not.toContain('Provider context:');
    const legacy = parseGatewayModels({ data: [row] });
    expect(legacy?.data[0]?.provider_context_window_tokens).toBeUndefined();
    expect(legacy?.data[0]?.context_window_tokens).toBeUndefined();
    const malformed = parseGatewayModels({ contract: 'ezil.gateway.models.v1', data: [{ ...row, provider_context_window_tokens: '1000000' }] });
    expect(malformed?.data[0]?.provider_context_window_tokens).toBeUndefined();
});

describe('EZiL gateway VS Code bridge', () => {
    // Fixtures reuse the same URL/auth identity but provide independent catalogs in each test.
    beforeEach(() => forgetGatewayModels());

    function catalog(maxInputTokens = 131072, maxOutputTokens = 8192) {
        return { data: [gw(), gw(KIMI)].map(model => ({ id: model.model, alias: model.model, upstream_model: 'upstream', enabled: true,
            max_input_tokens: maxInputTokens, max_output_tokens: maxOutputTokens })) };
    }
    function gatewayHost(doFetch: typeof fetch, getCatalog: () => Response = () => Response.json(catalog())) {
        const models = [gw(), gw(KIMI)];
        models[1]!.provider = models[0]!.provider;
        models[0]!.default = true; models[1]!.default = false;
        const lines: string[] = []; const usage: Usage[] = [];
        const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            init?.signal?.throwIfAborted();
            return String(input).endsWith('/models') ? getCatalog() : doFetch(input, init);
        }) as typeof globalThis.fetch;
        return { models: () => models, configError: () => undefined, secrets: () => ['synthetic-proxy-token'], logRequests: () => true,
            log: (s: string) => lines.push(s), recordUsage: (_m: ResolvedModel, u: Usage) => usage.push(u), fetch, lines, usage };
    }
    test('final JSON/SSE metadata reaches the owning request, including out-of-order and cancelled replies', async () => {
        const pending = new Map<string, (response: Response) => void>();
        const budgets = new Map<string, unknown>();
        const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
            const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array));
            budgets.set(body.model, body.max_tokens);
            return new Promise<Response>(resolve => pending.set(body.model, resolve));
        }) as typeof fetch);
        const p = new EZiLModelsProvider(host);
        const infos = await p.provideLanguageModelChatInformation({} as never, token() as never);
        for (const cancelFirst of [false, true]) {
            pending.clear(); budgets.clear();
            const parts: unknown[][] = [[], []]; const cancellation = [token(), token()];
            // The first request asks for its own smaller output budget; the second keeps its model's default.
            const sends = infos.map((info, i) => p.provideLanguageModelChatResponse(info, [message(1, [new TextPart('q')])] as never,
                { tools: [], modelOptions: { _conversationId: `session-${i}`, ...(i === 0 ? { maxTokens: 1000 } : {}) } } as never,
                { report: part => { parts[i]!.push(part); } }, cancellation[i]! as never));
            for (let i = 0; i < 100 && pending.size < 2; i++) await Bun.sleep(1);
            expect(pending.size).toBe(2);
            expect(budgets.get(gw().model)).toBe(1000); expect(budgets.get(KIMI)).toBe(4096);
            pending.get(KIMI)!(Response.json({ ...messageJson(), usage: { input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 90 } }));
            await sends[1];
            if (cancelFirst) cancellation[0]!.cancel();
            pending.get(gw().model)!(new Response(frames().join(''), { headers: { 'content-type': 'text/event-stream' } }));
            await sends[0];
            const read = (i: number) => parts[i]!.filter((part): part is DataPart => part instanceof DataPart && part.mimeType === 'usage')
                .map(part => JSON.parse(new TextDecoder().decode(part.data)));
            expect(read(1)).toEqual([{ prompt_tokens: 290, completion_tokens: 40, total_tokens: 330,
                prompt_tokens_details: { cached_tokens: 90 }, ezil_usage: { source: 'estimated', output_limit: 4096, cache_coverage: 'unknown' } }]);
            if (cancelFirst) expect(read(0)).toEqual([]);
            else expect(read(0)).toEqual([{ prompt_tokens: 107, completion_tokens: 8, total_tokens: 115,
                prompt_tokens_details: { cached_tokens: 3, cache_creation_input_tokens: 4 }, ezil_usage: { source: 'measured', output_limit: 1000 } }]);
        }
    });
    describe('credit refusal action', () => {
        const baseUrl = process.env.EZIL_AI_BASE_URL;
        beforeEach(() => {
            showCreditWarning.mockReset(); openExternal.mockReset(); showRetryError.mockClear();
            process.env.EZIL_AI_BASE_URL = 'https://os.invalid:8443/ai/v1?discard=yes#discard';
        });
        afterEach(() => {
            if (baseUrl === undefined) delete process.env.EZIL_AI_BASE_URL;
            else process.env.EZIL_AI_BASE_URL = baseUrl;
        });
        function refusal(code = 'insufficient_credits', extra = {}) {
            const host = gatewayHost((async () => Response.json({ error: { code, available_micro: 63_092_750,
                hold_micro: 80_000_000, max_affordable_output_tokens: null, ...extra } }, { status: 402 })) as unknown as typeof fetch);
            const requestFinished = mock((_model: ResolvedModel) => {});
            const provider = new EZiLModelsProvider({ ...host, requestFinished });
            return { host, requestFinished, send: (index = 0) => provider.provideLanguageModelChatResponse(toInformation(host.models()[index]!),
                [message(1, [new TextPart('q')])] as never, { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never) };
        }
        for (const [code, extra, text] of [
            ['insufficient_credits', {}, 'This request needs up to 80.00 credits, and you have 63.'],
            ['insufficient_credits', { no_live_grant: true }, 'You have no AI credits left. Add credits to continue.'],
            ['no_live_grant', {}, 'You have no AI credits left. Add credits to continue.'],
        ] as const) test(`${code} ${JSON.stringify(extra)} opens the OS billing card when chosen`, async () => {
            showCreditWarning.mockResolvedValueOnce('Add credits');
            const h = refusal(code, extra);
            await expect(h.send()).rejects.toThrow(text);
            await Promise.resolve();
            expect(showCreditWarning).toHaveBeenCalledTimes(1);
            expect(showCreditWarning).toHaveBeenCalledWith(expect.stringContaining(text), 'Add credits');
            expect(openExternal).toHaveBeenCalledTimes(1);
            expect(openExternal.mock.calls[0]![0].toString()).toBe('https://os.invalid:8443/os?settings=billing&section=ai-credits&reason=insufficient_credits');
            expect(showRetryError).not.toHaveBeenCalled();
            expect(h.host.usage).toHaveLength(0); expect(h.requestFinished).toHaveBeenCalledTimes(1);
        });
        // Only a credit refusal offers Add credits: buying credits fixes none of these, so none of them may suggest it.
        // (rate_limited and tpm_limited retry through the transport first; their copy is pinned in gateway.test.ts.)
        for (const [status, code, extra] of [[429, 'window_budget_reached', {}],
            [401, 'unauthorized', { reason: 'token_expired' }], [403, 'not_a_member', {}], [503, 'paused', {}], [502, 'os_ai_unavailable', { origin: 'os_proxy' }],
            [504, 'upstream_timeout', {}], [500, 'internal_error', {}]] as const) {
            test(`${code} (HTTP ${status}) never offers Add credits`, async () => {
                const host = gatewayHost((async () => Response.json({ error: { code, ...extra } }, { status })) as unknown as typeof fetch);
                const provider = new EZiLModelsProvider(host);
                await expect(provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
                    { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never)).rejects.toThrow();
                await Bun.sleep(0);
                // A used-up credit window (no OS window here) gets Code's own notice saying no purchase lifts it, with no action.
                expect(showCreditWarning).toHaveBeenCalledTimes(code === 'window_budget_reached' ? 1 : 0);
                expect(showCreditWarning.mock.calls.every(call => call.length === 1)).toBe(true);
                if (code === 'window_budget_reached') expect(String(showCreditWarning.mock.calls[0]![0])).toContain('does not lift this window right now');
                expect(openExternal).not.toHaveBeenCalled();
            });
        }
        for (const value of [undefined, '', 'not a URL', '/ai/v1', 'http://os.invalid/ai/v1', 'javascript:alert(1)', 'file:///ai/v1']) {
            test(`no button without a usable HTTPS environment origin: ${value}`, async () => {
                if (value === undefined) delete process.env.EZIL_AI_BASE_URL;
                else process.env.EZIL_AI_BASE_URL = value;
                const h = refusal();
                await expect(h.send()).rejects.toThrow('This request needs up to 80.00 credits');
                expect(showCreditWarning).toHaveBeenCalledWith(expect.stringContaining('and you have 63.'));
                expect(openExternal).not.toHaveBeenCalled();
            });
        }
        test('dismissing the warning does not open the billing card', async () => {
            await expect(refusal().send()).rejects.toThrow('This request needs up to 80.00 credits');
            expect(showCreditWarning).toHaveBeenCalledTimes(1); expect(openExternal).not.toHaveBeenCalled();
        });
        test('warnings across models are deduplicated for 60 seconds, including pending actions', async () => {
            const now = spyOn(Date, 'now').mockReturnValue(0);
            let dismiss!: (choice: string | undefined) => void;
            showCreditWarning.mockImplementation(() => new Promise(resolve => { dismiss = resolve; }));
            try {
                const h = refusal();
                await Promise.all([0, 1].map(index => expect(h.send(index)).rejects.toThrow('This request needs up to')));
                expect(showCreditWarning).toHaveBeenCalledTimes(1);
                now.mockReturnValue(59_999);
                await expect(h.send()).rejects.toThrow('This request needs up to');
                expect(showCreditWarning).toHaveBeenCalledTimes(1);
                dismiss(undefined);
                now.mockReturnValue(60_000);
                await expect(h.send(1)).rejects.toThrow('This request needs up to');
                expect(showCreditWarning).toHaveBeenCalledTimes(2);
                dismiss(undefined);
                expect(h.requestFinished).toHaveBeenCalledTimes(4);
            } finally { now.mockRestore(); }
        });
        test('failure to open the billing card preserves the original chat error', async () => {
            showCreditWarning.mockResolvedValueOnce('Add credits');
            openExternal.mockRejectedValueOnce(new Error('cannot open browser'));
            await expect(refusal().send()).rejects.toThrow('This request needs up to 80.00 credits');
            await Promise.resolve();
            expect(openExternal).toHaveBeenCalledTimes(1);
        });
    });
    test('advertises reserved input and per-model output; hides disabled models and caches catalog', async () => {
        let gets = 0;
        const host = gatewayHost((async () => { throw new Error('unexpected POST'); }) as unknown as typeof fetch, () => {
            gets++; const models = catalog(); models.data[1]!.enabled = false; return Response.json(models);
        });
        const provider = new EZiLModelsProvider(host);
        const info = await provider.provideLanguageModelChatInformation({} as never, token() as never);
        expect(info).toHaveLength(1); expect(info[0]).toMatchObject({ maxInputTokens: 88640, maxOutputTokens: 8192, capabilities: { imageInput: false }, isDefault: true });
        const calls = gets;
        await provider.provideLanguageModelChatInformation({} as never, token() as never);
        expect(gets).toBe(calls);
        const value = message(1, [new TextPart('你好 🌍')]);
        expect(await provider.provideTokenCount(info[0]!, value as never, token() as never)).toBe(gatewayTokenCount(toNeutralMessage(value as never)));
        expect(toInformation(host.models()[1]!)).toMatchObject({ maxOutputTokens: 4096 });
    });
    for (const [configured, advertised, effective] of [[8192, 4096, 4096], [1024, 8192, 1024], [65536, 65536, 16384], [1, 4096, 16]] as const) {
        test(`output config=${configured} catalog=${advertised} advertises and sends ${effective}`, async () => {
            let gets = 0;
            const bodies: Record<string, unknown>[] = [];
            const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
                bodies.push(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)));
                return new Response(frames().join(''), { headers: { 'content-type': 'text/event-stream' } });
            }) as unknown as typeof fetch, () => { gets++; return Response.json(catalog(131072, advertised)); });
            host.models()[0]!.maxOutputTokens = configured;
            host.models()[0]!.id = 'configured-picker-id'; // Catalog lookup uses the wire model, not the picker ID.
            const provider = new EZiLModelsProvider(host);
            // A response must load limits even when VS Code has not requested model information yet.
            await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
                { tools: [], modelOptions: { max_tokens: 16384 } } as never, { report: () => {} }, token() as never);
            const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
            expect(infos[0]!.maxOutputTokens).toBe(effective);
            expect(bodies).toHaveLength(1); expect(bodies[0]!.max_tokens).toBe(effective);
            expect(gets).toBe(1); expect(host.models()[0]!.maxOutputTokens).toBe(configured);
        });
    }
    for (const [configured, advertised] of [[131072, 32768], [32768, 65536]] as const) {
        test(`input config=${configured} catalog=${advertised} reserves space and bounds UTF-8 bytes`, async () => {
            const bodies: Uint8Array[] = [];
            const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
                bodies.push(init!.body as Uint8Array);
                return new Response(frames().join(''), { headers: { 'content-type': 'text/event-stream' } });
            }) as unknown as typeof fetch, () => Response.json(catalog(advertised)));
            host.models()[0]!.maxInputTokens = configured;
            const provider = new EZiLModelsProvider(host);
            const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
            expect(infos[0]!.maxInputTokens).toBe(1);
            const send = (text: string) => provider.provideLanguageModelChatResponse(infos[0]!, [message(1, [new TextPart(text)])] as never,
                { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
            await send('字'.repeat(10000));
            expect(bodies[0]!.byteLength + 1056).toBeLessThanOrEqual(32768);
            await expect(send('字'.repeat(11000))).rejects.toThrow('Nothing was sent or charged, and the conversation is kept. Shorten your last message or its attachments, or pick a model with a larger input limit. (local_input_too_large)');
            expect(bodies).toHaveLength(1); expect(host.models()[0]!.maxInputTokens).toBe(configured);
        });
    }
    test('a long chat is compacted, not refused: one request, the host told once, and its turn settles with the request', async () => {
        const bodies: Uint8Array[] = [];
        const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
            bodies.push(init!.body as Uint8Array);
            return Response.json(messageJson());
        }) as unknown as typeof fetch);
        const compacted: { model: string; folded: number; finished: Promise<void> }[] = [];
        const provider = new EZiLModelsProvider({ ...host, compacted: (model, info, finished) => compacted.push({ model: model.id, folded: info.folded, finished }) });
        const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
        const kimi = infos.find(info => info.id === KIMI)!;
        const history = Array.from({ length: 50 }, (_, i) => [message(1, [new TextPart(`Rule ${i}.`)]), message(2, [new TextPart('a'.repeat(4000))])]).flat();
        let settled = false;
        const turn = provider.provideLanguageModelChatResponse(kimi, [...history, message(1, [new TextPart('Now?')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
        await turn;
        expect(bodies).toHaveLength(1);
        expect(bodies[0]!.byteLength).toBeLessThan(131072);
        expect(compacted).toHaveLength(1);
        expect(compacted[0]).toMatchObject({ model: KIMI });
        expect(compacted[0]!.folded).toBeGreaterThan(0);
        void compacted[0]!.finished.then(() => { settled = true; });
        await Promise.resolve(); await Promise.resolve();
        expect(settled).toBe(true);
    });
    test('a failed request reaches Copilot as its message alone, without stack frames (Copilot prints a stack under "Reason:")', async () => {
        const host = gatewayHost((async () => Response.json({ error: { code: 'killswitch' } }, { status: 503 })) as unknown as typeof fetch);
        const provider = new EZiLModelsProvider(host);
        const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
        const send = (text: string) => provider.provideLanguageModelChatResponse(infos[0]!, [message(1, [new TextPart(text)])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
        for (const text of ['q', '字'.repeat(50_000)]) {
            let caught: Error | undefined;
            try { await send(text); } catch (error) { caught = error as Error; }
            expect(caught).toBeInstanceOf(Error);
            expect(caught!.stack).toBe('');
            expect(caught!.message).toStartWith('EZiL');
            expect(caught!.message).not.toMatch(/\n\s+at |extension\.js|provideLanguageModelChatResponse/);
        }
    });
    test('a nested cause reaches Copilot without its stack either (VS Code serializes cause; re-review LOW-3)', async () => {
        const host = gatewayHost((async () => { throw new Error('socket closed', { cause: new Error('inner') }); }) as unknown as typeof fetch);
        const failing = { ...host, models: () => { throw new Error('config broke', { cause: new Error('nested reason') }); } };
        const provider = new EZiLModelsProvider(failing);
        let caught: Error | undefined;
        try { await provider.provideLanguageModelChatResponse({ id: 'x' } as never, [] as never, { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never); }
        catch (error) { caught = error as Error; }
        expect(caught!.stack).toBe('');
        expect((caught!.cause as Error).stack).toBe('');
    });
    for (const [status, code] of [[400, 'max_output_tokens_invalid'], [413, 'input_too_large']] as const) {
        test(`${status} ${code} clears cached limits for the next call without retrying`, async () => {
            let gets = 0;
            const bodies: Record<string, unknown>[] = [];
            const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
                bodies.push(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)));
                if (bodies.length === 1) return Response.json({ error: { code } }, { status });
                return new Response(frames().join(''), { headers: { 'content-type': 'text/event-stream' } });
            }) as unknown as typeof fetch, () => { gets++; return Response.json(gets === 1 ? catalog() : catalog(32768, 4096)); });
            const provider = new EZiLModelsProvider(host);
            const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
            expect(infos[0]).toMatchObject({ maxInputTokens: 88640, maxOutputTokens: 8192 });
            const send = (text = 'q') => provider.provideLanguageModelChatResponse(infos[0]!, [message(1, [new TextPart(text)])] as never,
                { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
            await expect(send()).rejects.toThrow(code === 'input_too_large' ? 'EZiL AI: This conversation is too large for qwen.qwen3-coder-next. EZiL AI refused it before the model ran' : code);
            expect(bodies).toHaveLength(1); expect(gets).toBe(1);
            await send(); // Still passes the old VS Code information object.
            expect(bodies.map(body => body.max_tokens)).toEqual([8192, 4096]); expect(gets).toBe(2);
            const refreshed = await provider.provideLanguageModelChatInformation({} as never, token() as never);
            expect(refreshed[0]).toMatchObject({ maxInputTokens: 1, maxOutputTokens: 4096 });
            await expect(send('字'.repeat(11000))).rejects.toThrow('(local_input_too_large)');
            expect(bodies).toHaveLength(2); expect(gets).toBe(2);
        });
    }

    test('pending credits finish the turn with an explicit retry and never open billing or charge recovery', async () => {
        showRetryError.mockClear(); showCreditWarning.mockClear(); openExternal.mockClear(); retryCommand.mockClear();
        let posts = 0;
        const host = gatewayHost((async () => { posts++; return Response.json({ error: { code: 'os_credits_pending', source: 'ezil-os-proxy' } }, { status: 503 }); }) as unknown as typeof fetch);
        const billingIntent = mock(async () => true);
        const finished = mock(() => {});
        const p = new EZiLModelsProvider({ ...host, billingIntent, requestFinished: finished });
        const send = () => p.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
        await expect(send()).rejects.toThrow('Your AI credits are being confirmed');
        await expect(send()).rejects.toThrow('Your AI credits are being confirmed');
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(posts).toBe(2); // No automatic replay or transport retry.
        expect(showRetryError).toHaveBeenCalledTimes(1); // Utility/title failures do not spam notices.
        expect(showRetryError.mock.calls[0]![1]).toBe('Retry');
        expect(showCreditWarning).not.toHaveBeenCalled();
        expect(openExternal).not.toHaveBeenCalled();
        expect(billingIntent).not.toHaveBeenCalled();
        expect(retryCommand).not.toHaveBeenCalled();
        expect(host.usage).toHaveLength(0);
        expect(finished).toHaveBeenCalledTimes(2);
    });
    test('recoverable gateway failure ends the turn and Retry resubmits only on user action', async () => {
        showRetryError.mockClear(); retryCommand.mockClear();
        showRetryError.mockImplementationOnce(async () => 'Retry');
        let posts = 0;
        const host = gatewayHost((async () => { posts++; return Response.json({ error: { code: 'os_ai_unavailable' } }, { status: 504 }); }) as unknown as typeof fetch);
        const provider = new EZiLModelsProvider(host);
        await expect(provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never)).rejects.toThrow('Retry');
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(showRetryError).toHaveBeenCalledWith(expect.stringContaining('EZiL OS: Could not reach EZiL AI'), 'Retry');
        expect(retryCommand).toHaveBeenCalledWith('workbench.action.chat.retry');
        expect(posts).toBe(1);
    });
    test('gateway issuer refusal terminates without refresh polling or a retry notification', async () => {
        showRetryError.mockClear();
        let posts = 0;
        const host = gatewayHost((async () => { posts++; return Response.json({ error: { code: 'unauthorized', reason: 'wrong_issuer' } }, { status: 401 }); }) as unknown as typeof fetch);
        const provider = new EZiLModelsProvider(host);
        await expect(provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never)).rejects.toThrow('this OS environment is not connected');
        expect(posts).toBe(1); expect(showRetryError).not.toHaveBeenCalled();
    });
    test('exhausted window reaches chat without retry action and refreshes status after refusal', async () => {
        showRetryError.mockClear(); retryCommand.mockClear();
        let posts = 0;
        const host = gatewayHost((async () => { posts++; return Response.json({ error: { code: 'window_budget_reached' } },
            { status: 429, headers: { 'retry-after': '7200' } }); }) as unknown as typeof fetch);
        const requestFinished = mock((_model: ResolvedModel) => {});
        const provider = new EZiLModelsProvider({ ...host, requestFinished });
        await expect(provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never)).rejects.toThrow("This window's EZiL AI credits are used up. Resets at");
        expect(posts).toBe(1);
        expect(showRetryError).not.toHaveBeenCalled();
        expect(retryCommand).not.toHaveBeenCalled();
        expect(host.usage).toHaveLength(0);
        expect(requestFinished).toHaveBeenCalledTimes(1);
        expect(requestFinished.mock.calls[0]![0].provider.type).toBe('ezil-gateway');
    });
    for (const mode of ['stream', 'json', 'interrupted', 'cancelled'] as const) test(`refresh hook runs once after ${mode} chat finishes`, async () => {
        const host = gatewayHost((async () => mode === 'json' ? Response.json(messageJson())
            : new Response((mode === 'interrupted' ? frames().slice(0, -1) : frames()).join(''), { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch);
        const requestFinished = mock((_model: ResolvedModel) => {});
        const provider = new EZiLModelsProvider({ ...host, recordUsage: (model, usage) => {
            expect(requestFinished).not.toHaveBeenCalled(); host.recordUsage(model, usage);
        }, requestFinished });
        const cancel = token();
        const send = provider.provideLanguageModelChatResponse(toInformation(host.models()[mode === 'json' ? 1 : 0]!),
            [message(1, [new TextPart('q')])] as never, { tools: [], modelOptions: {} } as never,
            { report: () => { expect(requestFinished).not.toHaveBeenCalled(); if (mode === 'cancelled') cancel.cancel(); } }, cancel as never);
        if (mode === 'interrupted') await expect(send).rejects.toThrow('interrupted');
        else await send;
        expect(requestFinished).toHaveBeenCalledTimes(1);
        expect(host.usage).toHaveLength(mode === 'cancelled' || mode === 'interrupted' ? 0 : 1);
    });
    test('Kimi reports JSON parts in order and never logs bodies even with logRequests enabled', async () => {
        const host = gatewayHost((async () => Response.json(messageJson(), { headers: { 'x-ezil-request-id': 'bridge-json' } })) as unknown as typeof fetch);
        const provider = new EZiLModelsProvider(host); const parts: unknown[] = [];
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[1]!), [message(1, [new TextPart('private question')])] as never,
            { tools: [], modelOptions: {} } as never, { report: p => { if (!(p instanceof DataPart && p.mimeType === 'usage')) parts.push(p); } }, token() as never);
        expect(parts.map(p => (p as object).constructor)).toEqual([TextPart, ThinkingPart, ToolCallPart, TextPart]);
        expect(host.lines).toHaveLength(1); expect(host.lines[0]).not.toMatch(/private question|reasoning|synthetic-proxy-token/);
        expect(host.usage).toHaveLength(1);
    });
    test('Qwen serves explicit title/summary/progress utility roles even with Kimi selected', async () => {
        const bodies: Record<string, unknown>[] = [];
        const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
            bodies.push(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)));
            return new Response(frames().join(''), { headers: { 'content-type': 'text/event-stream' } });
        }) as unknown as typeof fetch, () => Response.json(catalog(131072, 2048)));
        const stopActivity = mock(() => {});
        const beginInferenceActivity = mock(() => stopActivity);
        const provider = new EZiLModelsProvider({ ...host, beginInferenceActivity });
        for (const requestInitiator of ['title', 'copilot.summary', 'progress', 'utilitySmall']) {
            await provider.provideLanguageModelChatResponse(toInformation(host.models()[1]!), [message(1, [new TextPart('q')])] as never,
                { tools: [], modelOptions: { requestInitiator } } as never, { report: () => {} }, token() as never);
        }
        expect(bodies.every(b => b.model === gw().model && b.stream === true)).toBe(true);
        expect(bodies.map(b => b.max_tokens)).toEqual([2048, 2048, 2048, 2048]);
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: { _ezilCompaction: true } } as never, { report: () => {} }, token() as never);
        expect(beginInferenceActivity).not.toHaveBeenCalled();
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => {} }, token() as never);
        expect(beginInferenceActivity).toHaveBeenCalledTimes(1);
        expect(stopActivity).toHaveBeenCalledTimes(1);
    });
    const baselineRoot = process.env.COPILOT_BASELINE_TEST_ROOT;
    const patchedRoot = process.env.COPILOT_PATCHED_TEST_ROOT;
    test.skipIf(!baselineRoot || !patchedRoot)('pinned Copilot compaction crosses the real provider once per failed history frontier', async () => {
        const { frame } = await import('./fixtures/load');
        const history = [
            { role: 'user', content: [{ type: 'text', text: 'Keep AMBER-7 in the output' }] },
            { role: 'assistant', content: [], toolCalls: [{ id: 'write_1', function: { name: CREATE_FILE.name, arguments: '{"filePath":"out.txt","content":"AMBER-7"}' } }] },
            { role: 'tool', toolCallId: 'write_1', content: [{ type: 'text', text: 'Saved out.txt' }] },
        ];
        const prompt = { role: 'user', content: [{ type: 'text', text: 'Produce a wrapped summary' }] };
        const tool = { type: 'function', function: { name: CREATE_FILE.name, description: CREATE_FILE.description, parameters: CREATE_FILE.inputSchema } };

        function bundleParts(root: string) {
            const bundle = readFileSync(join(root, 'extensions/copilot/dist/extension.js'), 'utf8');
            const between = (start: string, end: string) => {
                const begin = bundle.indexOf(start);
                const finish = bundle.indexOf(end, begin + start.length);
                if (begin < 0 || finish < 0) throw Error('Pinned Copilot anchor missing: ' + start);
                return bundle.slice(begin, finish);
            };
            const bridge = between('async makeChatRequest2({debugName:e,messages:n,ignoreStatefulMarker:r,summarizedAtRoundId:o', 'createRequestBody(e){throw new Error("unreachable")}');
            const dispatcher = between('_startBackgroundSummarization(n,r,o,a,s,c){', '_getOrCreateBackgroundSummarizer(n){');
            const parser = between('function IMt(t){', 'var h_r=');
            const converter = between('function Sgn(t,e={}){', 'cr();tt();We();var U7a=');
            const controller = between('function s5n(t,e){', ';var JMt=');
            return runInNewContext(controller + ';' + parser + converter + '({ Controller:L7e, bridge:({' + bridge
                + '}).makeChatRequest2, start:({' + dispatcher + '})._startBackgroundSummarization })', {
                dm: { ...fakeVscode, LanguageModelToolResultPart2: ToolResultPart },
                xL: { Raw: { ChatRole: { System: 'system', User: 'user', Assistant: 'assistant', Tool: 'tool' }, ChatCompletionContentPartKind: { Text: 'text' } } },
                rs: { Usage: 'usage', StatefulMarker: 'stateful_marker', ContextManagement: 'context_management' },
                Si: class { token = token(); cancel() { this.token.cancel(); } dispose() {} },
                ma: { stripInternalToolCallIds: (value: unknown) => value },
                al: async () => ({ messages: [prompt] }), JHe: {},
                rP: (family: unknown, tools: unknown) => tools,
                u5e: () => false, vt: () => 'synthetic-request-id', O7a: () => undefined,
                bBn: () => {}, x9: () => {}, Dre: class { constructor(public callback: unknown) {} }, _m: String,
                Ixe: () => true, TextDecoder,
                YHe: () => ({ numRounds: 2, numRoundsSinceLastSummarization: 2 }),
                _l: (content: unknown[]) => content, EMt: (summary: string) => summary,
            });
        }

        function connect(root: string, plan?: string) {
            forgetGatewayModels();
            const recorded: { model: string; tools?: unknown[]; messages: unknown[] }[] = [];
            const replies: string[] = [];
            const host = gatewayHost((async (_url: unknown, init?: RequestInit) => {
                const body = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array));
                recorded.push(body);
                const reply = replies.shift() ?? 'unwrapped response';
                if (!body.stream) return Response.json({ ...messageJson(), content: [{ type: 'text', text: reply }] });
                const stream = frames('end_turn');
                return new Response([stream[0], frame('content_block_start', { type: 'content_block_start', index: 0,
                    content_block: { type: 'text', text: reply } }), stream[3], ...stream.slice(-2)].join(''),
                    { headers: { 'content-type': 'text/event-stream' } });
            }) as unknown as typeof fetch, () => Response.json(catalog(), plan ? { headers: { 'x-ezil-os-included-models': plan } } : undefined));
            const provider = new EZiLModelsProvider(host);
            const info = toInformation(host.models()[1]!);
            const parts = bundleParts(root);
            const endpoint = {
                model: KIMI, family: 'kimi', modelProvider: 'ezil',
                languageModel: { id: KIMI, vendor: 'ezil', async sendRequest(input: never, options: never, cancellation: never) {
                    const parts: unknown[] = [];
                    await provider.provideLanguageModelChatResponse(info, input, options, { report: part => parts.push(part) }, cancellation);
                    return { stream: (async function* () { yield* parts; })() };
                } },
                _otelService: { getActiveTraceContext: () => undefined },
                makeChatRequest2: parts.bridge,
            };
            const agent = { endpoint, instantiationService: {}, _lastModelCapabilities: { enableThinking: true },
                logService: { debug() {}, error() {}, warn() {} }, telemetryService: { sendMSFTTelemetryEvent() {} },
                sessionTranscriptService: { getTranscriptPath() { return undefined; } } };
            const controller = () => new parts.Controller(16000, KIMI);
            async function compact(control: ReturnType<typeof controller>, rounds: string[], sessionId = 'chat-1') {
                const context = { history: [], toolCallRounds: rounds.map(id => ({ id })),
                    tools: { availableTools: [CREATE_FILE] },
                    conversation: { sessionId, getLatestTurn: () => ({ id: 'turn-1' }) } };
                parts.start.call(agent, control, history, context, {}, token(), 1);
                await control.waitForCompletion();
            }
            async function normalTurn() {
                await endpoint.makeChatRequest2({ debugName: 'agent', messages: [...history, prompt],
                    requestOptions: { tools: [tool] }, conversationId: 'chat-1' }, token());
            }
            return { recorded, replies, controller, compact, normalTurn };
        }

        const baseline = connect(baselineRoot!);
        const old = baseline.controller();
        await baseline.compact(old, ['round-1']);
        expect(old.state).toBe('Failed');
        await baseline.compact(old, ['round-1']);
        expect(baseline.recorded.map(call => [call.model, call.tools?.length])).toEqual([[KIMI, 1], [KIMI, 1]]);

        const candidate = connect(patchedRoot!);
        const current = candidate.controller();
        candidate.replies.push('unwrapped response', '<summary>Keep AMBER-7.</summary>', '<summary>Other chat.</summary>');
        await candidate.compact(current, ['round-1']);
        expect(current.state).toBe('Failed');
        await candidate.compact(current, ['round-1']);
        expect(candidate.recorded).toHaveLength(1);
        const summaryBody = candidate.recorded[0]!;
        expect(summaryBody.model).toBe(gw().model);
        expect(summaryBody.tools ?? []).toEqual([]);
        expect(JSON.stringify(summaryBody.messages)).toContain('[Earlier create_file call write_1]');
        expect(JSON.stringify(summaryBody.messages)).toContain('Saved out.txt');
        expect(JSON.stringify(summaryBody.messages)).toContain('AMBER-7');
        await candidate.compact(current, ['round-1', 'round-2']);
        expect(current.consumeAndReset()).toMatchObject({ summary: 'Keep AMBER-7.', toolCallRoundId: 'round-1' });
        const independent = candidate.controller();
        await candidate.compact(independent, ['round-1'], 'chat-2');
        expect(independent.consumeAndReset()).toMatchObject({ summary: 'Other chat.' });
        await candidate.normalTurn();
        expect(candidate.recorded.map(call => [call.model, call.tools?.length ?? 0])).toEqual([
            [gw().model, 0], [gw().model, 0], [gw().model, 0], [KIMI, 1],
        ]);

        // A restricted plan keeps its eligible model when the usual utility model is excluded.
        const limited = connect(patchedRoot!, KIMI);
        const limitedControl = limited.controller();
        limited.replies.push('<summary></summary>', '<summary>Free chat.</summary>');
        await limited.compact(limitedControl, ['round-1']);
        expect(limitedControl.state).toBe('Failed');
        await limited.compact(limitedControl, ['round-1']);
        await limited.compact(limitedControl, ['round-1', 'round-2']);
        expect(limitedControl.consumeAndReset()).toMatchObject({ summary: 'Free chat.' });
        expect(limited.recorded.map(call => [call.model, call.tools?.length ?? 0])).toEqual([[KIMI, 0], [KIMI, 0]]);
    });

    test('cancellation before catalog lookup makes no requests', async () => {
        let gets = 0; let posts = 0;
        const host = gatewayHost((async () => { posts++; throw new Error('unexpected POST'); }) as unknown as typeof fetch,
            () => { gets++; return Response.json(catalog()); });
        const provider = new EZiLModelsProvider(host);
        const cancel = token(); cancel.cancel();
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: () => { throw new Error('unexpected response'); } }, cancel as never);
        expect(gets).toBe(0); expect(posts).toBe(0);
    });
    test('cancellation after first streamed text suppresses all further parts and usage', async () => {
        const cancel = token(); let wireCancelled = false;
        const host = gatewayHost((async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frames().slice(0, 3).join(''))); }, cancel() { wireCancelled = true; } }),
            { headers: { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'cancel-mid' } })) as unknown as typeof fetch);
        const provider = new EZiLModelsProvider(host); const parts: unknown[] = [];
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), [message(1, [new TextPart('q')])] as never,
            { tools: [], modelOptions: {} } as never, { report: p => { parts.push(p); cancel.cancel(); } }, cancel as never);
        expect(parts).toHaveLength(1); expect(host.usage).toHaveLength(0); expect(wireCancelled).toBe(true);
        expect(host.lines.join()).toContain('cancelled; may still be charged (request cancel-mid)');
    });
    test('Kimi thinking is skipped if the proposed API is absent', async () => {
        mock.module('vscode', () => ({ ...fakeVscode, LanguageModelThinkingPart: undefined }));
        try {
            const path = '../src/provider?gateway-no-thinking';
            const { EZiLModelsProvider: Without } = await import(path) as typeof providerModule;
            const host = gatewayHost((async () => Response.json(messageJson())) as unknown as typeof fetch);
            const provider = new Without(host); const parts: unknown[] = [];
            await provider.provideLanguageModelChatResponse(toInformation(host.models()[1]!), [message(1, [new TextPart('q')])] as never,
                { tools: [], modelOptions: {} } as never, { report: p => { if (!(p instanceof DataPart && p.mimeType === 'usage')) parts.push(p); } }, token() as never);
            expect(parts.map(p => (p as object).constructor)).toEqual([TextPart, ToolCallPart, TextPart]);
        } finally { mock.module('vscode', () => fakeVscode); }
    });
    test('without the ThinkingPart API, a native Claude tool turn keeps its signed thinking for the next request (memory only)', async () => {
        mock.module('vscode', () => ({ ...fakeVscode, LanguageModelThinkingPart: undefined }));
        try {
            const path = '../src/provider?gateway-signed-thinking-fallback';
            const { EZiLModelsProvider: Without } = await import(path) as typeof providerModule;
            const thought = 'PRIVATE-THOUGHT inspect first', signature = 'synthetic-signature==';
            const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
            const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
            const turn = [ev('message_start', { message: { role: 'assistant', usage } }),
                ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
                ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: thought } }),
                ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature } }), ev('content_block_stop', { index: 0 }),
                ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'create_file', input: {} } }),
                ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"filePath":"a","content":"b"}' } }),
                ev('content_block_stop', { index: 1 }),
                ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }), ev('message_stop', {})].join('');
            const bodies: Record<string, unknown>[] = [];
            const claude = { ...gw('claude-sonnet-5-5'), default: true, capabilities: { toolCalling: true, imageInput: false } };
            const opus = { ...gw('claude-opus-5-5'), default: false, capabilities: { toolCalling: true, imageInput: false } };
            const make = () => {
                const host = gatewayHost((async (_input: unknown, init?: RequestInit) => {
                    bodies.push(JSON.parse(typeof init!.body === 'string' ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)));
                    return new Response(turn, { headers: { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'thinking-fallback' } });
                }) as unknown as typeof fetch, () => Response.json({ data: [claude, opus].map(m => ({ id: m.model, enabled: true, max_input_tokens: 131072, max_output_tokens: 8192 })) }));
                opus.provider = claude.provider;
                host.models = () => [claude, opus];
                return { host, provider: new Without(host) };
            };
            const ask = (provider: InstanceType<typeof Without>, history: unknown[], model = claude) => {
                const parts: unknown[] = [];
                return provider.provideLanguageModelChatResponse(toInformation(model), history as never, { tools: [CREATE_FILE], modelOptions: {} } as never,
                    { report: p => { if (!(p instanceof DataPart && p.mimeType === 'usage')) parts.push(p); } }, token() as never).then(() => parts);
            };
            const first = make();
            const parts = await ask(first.provider, [message(1, [new TextPart('make a file')])]);
            expect(parts.map(p => (p as object).constructor)).toEqual([ToolCallPart]); // no thinking part can be reported
            const history = [message(1, [new TextPart('make a file')]), message(2, [new ToolCallPart('toolu_1', 'create_file', { filePath: 'a', content: 'b' })]),
                message(1, [new ToolResultPart('toolu_1', [new TextPart('done')])])];
            await ask(first.provider, history);
            const assistant = (bodies[1]!.messages as { role: string; content: Record<string, unknown>[] }[]).find(m => m.role === 'assistant')!;
            expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            expect(assistant.content[1]).toMatchObject({ type: 'tool_use', id: 'toolu_1' });
            for (const line of first.host.lines) expect(line).not.toContain('PRIVATE-THOUGHT');
            // Never into anything but the exact continuation: each body below must carry no thinking at all.
            const leaked = (body: Record<string, unknown>) => JSON.stringify(body).includes('PRIVATE-THOUGHT') || JSON.stringify(body).includes(signature);
            const call = (input: Record<string, unknown>) => message(2, [new ToolCallPart('toolu_1', 'create_file', input)]);
            const result = message(1, [new ToolResultPart('toolu_1', [new TextPart('done')])]);
            // Another conversation that reuses the same call id, name and input after a different user turn.
            await ask(first.provider, [message(1, [new TextPart('an unrelated chat')]), call({ filePath: 'a', content: 'b' }), result]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            // The same history, but the tool call's input differs (another file).
            await ask(first.provider, [message(1, [new TextPart('make a file')]), call({ filePath: 'different.ts', content: 'b' }), result]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            // The same history and call, sent to another model.
            await ask(first.provider, history, opus);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            // The same provider name and model, reconfigured to another endpoint: the old endpoint's thinking never follows.
            const moved = { ...claude, provider: { ...claude.provider, baseUrl: 'https://other-gateway.invalid/ai/v1' } };
            const movedHost = first.host.models;
            first.host.models = () => [moved, opus];
            await ask(first.provider, history, moved);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            first.host.models = movedHost;
            // The same endpoint, provider name and model under another credential (account): nothing follows either.
            const rekeyed = { ...claude, provider: { ...claude.provider, apiKey: 'synthetic-other-account-token' } };
            first.host.models = () => [rekeyed, opus];
            await ask(first.provider, history, rekeyed);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            first.host.models = movedHost;
            // A direct Anthropic provider (custom header auth possible) never uses the fallback: neither an exact
            // continuation nor one whose x-api-key header override changed gets any thinking back.
            const direct = { ...claude, provider: { ...claude.provider, type: 'anthropic' as const, headers: { 'x-api-key': 'account-a' } } };
            const directOther = { ...direct, provider: { ...direct.provider, headers: { 'x-api-key': 'account-b' } } };
            const gatewayModels = first.host.models;
            first.host.models = () => [direct];
            await ask(first.provider, [message(1, [new TextPart('make a file')])], direct);
            await ask(first.provider, history, direct);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            first.host.models = () => [directOther];
            await ask(first.provider, history, directOther);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            first.host.models = gatewayModels;
            // The exact continuation still gets it, after all of the above.
            await ask(first.provider, history);
            expect(leaked(bodies.at(-1)!)).toBe(true);
            // Honest limit: a new provider (a reload) has nothing to replay, and the request goes without it as before.
            const fresh = make();
            await ask(fresh.provider, history);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            expect(JSON.stringify(bodies.at(-1))).not.toContain('"thinking"');
        } finally { mock.module('vscode', () => fakeVscode); }
    });
    test('without the ThinkingPart API, a turn Copilot replays as split assistant messages (text and calls, or one call each) still gets its signed thinking', async () => {
        mock.module('vscode', () => ({ ...fakeVscode, LanguageModelThinkingPart: undefined }));
        try {
            const path = '../src/provider?gateway-signed-thinking-split';
            const { EZiLModelsProvider: Without } = await import(path) as typeof providerModule;
            const thought = 'PRIVATE-THOUGHT two files', signature = 'synthetic-signature-split==';
            const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
            const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
            const use = (index: number, id: string, input: object) => [ev('content_block_start', { index, content_block: { type: 'tool_use', id, name: 'create_file', input: {} } }),
                ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }), ev('content_block_stop', { index })];
            const turn = [ev('message_start', { message: { role: 'assistant', usage } }),
                ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
                ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: thought } }),
                ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature } }), ev('content_block_stop', { index: 0 }),
                ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
                ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Creating both.' } }), ev('content_block_stop', { index: 1 }),
                ...use(2, 'toolu_a', { filePath: 'a', content: '1' }), ...use(3, 'toolu_b', { filePath: 'b', content: '2' }),
                ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }), ev('message_stop', {})].join('');
            const bodies: Record<string, unknown>[] = [];
            const claude = { ...gw('claude-sonnet-5-5'), default: true, capabilities: { toolCalling: true, imageInput: false } };
            const opus = { ...gw('claude-opus-5-5'), default: false, capabilities: { toolCalling: true, imageInput: false } };
            const host = gatewayHost((async (_input: unknown, init?: RequestInit) => {
                bodies.push(JSON.parse(typeof init!.body === 'string' ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)));
                return new Response(turn, { headers: { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'thinking-split' } });
            }) as unknown as typeof fetch, () => Response.json({ data: [claude, opus].map(m => ({ id: m.model, enabled: true, max_input_tokens: 131072, max_output_tokens: 8192 })) }));
            opus.provider = claude.provider;
            host.models = () => [claude, opus];
            const provider = new Without(host);
            const ask = (history: unknown[], model = claude) => provider.provideLanguageModelChatResponse(toInformation(model), history as never,
                { tools: [CREATE_FILE], modelOptions: {} } as never, { report: () => {} }, token() as never);
            const user = message(1, [new TextPart('make two files')]);
            await ask([user]);
            const text = new TextPart('Creating both.');
            const a = new ToolCallPart('toolu_a', 'create_file', { filePath: 'a', content: '1' }), b = new ToolCallPart('toolu_b', 'create_file', { filePath: 'b', content: '2' });
            const results = message(1, [new ToolResultPart('toolu_a', [new TextPart('done')]), new ToolResultPart('toolu_b', [new TextPart('done')])]);
            const assistantOf = (body: Record<string, unknown>) => (body.messages as { role: string; content: Record<string, unknown>[] }[]).find(m => m.role === 'assistant')!;
            const leaked = (body: Record<string, unknown>) => JSON.stringify(body).includes('PRIVATE-THOUGHT') || JSON.stringify(body).includes(signature);
            for (const assistant of [[message(2, [text, a, b])], [message(2, [text]), message(2, [a, b])], [message(2, [text, a]), message(2, [b])],
                [message(2, [text]), message(2, [a]), message(2, [b])]]) {
                await ask([user, ...assistant, results]);
                const sent = assistantOf(bodies.at(-1)!).content;
                expect(sent[0]).toEqual({ type: 'thinking', thinking: thought, signature });
                expect(sent.filter(block => block.type === 'thinking')).toHaveLength(1);
                expect(sent.filter(block => block.type === 'tool_use').map(block => block.id)).toEqual(['toolu_a', 'toolu_b']);
            }
            // The history before the turn is compared as logical turns too: asked as two adjacent user messages, continued
            // with them joined into one (and the reply split), it is the same continuation.
            const context = new TextPart('synthetic context'), prompt = new TextPart('make two files, again');
            await ask([message(1, [context]), message(1, [prompt])]);
            await ask([message(1, [context, prompt]), message(2, [text, a]), message(2, [b]), results]);
            expect(assistantOf(bodies.at(-1)!).content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            // Every system message is hoisted into the turn's effective system prompt: the same system text moved inside the
            // split turn still restores (it does not split the turn); a new, changed or removed system note never does.
            const note = (value: string) => message(3, [new TextPart(value)]);
            const noted = message(1, [new TextPart('make two files, noted')]);
            await ask([note('a synthetic system note'), noted]);
            await ask([noted, message(2, [text, a]), note('a synthetic system note'), message(2, [b]), results]);
            expect(assistantOf(bodies.at(-1)!).content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            for (const notes of [[note('a synthetic system note'), note('a new synthetic note')], [note('a changed synthetic note')], []]) {
                await ask([noted, message(2, [text, a]), ...notes, message(2, [b]), results]);
                expect(leaked(bodies.at(-1)!)).toBe(false);
            }
            // Storage takes the system text of the whole answered request too, also when that request ends in an assistant
            // turn with a system note inside it; and the order of distinct system messages is part of the key.
            const ruled = message(1, [new TextPart('continue with rules')]);
            const zCall = message(2, [new TextPart('Earlier step.'), new ToolCallPart('toolu_z', 'create_file', { filePath: 'z', content: '0' })]);
            const zResults = message(1, [new ToolResultPart('toolu_z', [new TextPart('done')]), new ToolResultPart('toolu_a', [new TextPart('done')]),
                new ToolResultPart('toolu_b', [new TextPart('done')])]);
            await ask([ruled, zCall, note('RULES B')]);
            await ask([ruled, zCall, note('RULES B'), message(2, [text, a, b]), zResults]);
            expect(assistantOf(bodies.at(-1)!).content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            await ask([ruled, zCall, message(2, [text, a, b]), zResults]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            const ordered = message(1, [new TextPart('make two files, ordered rules')]);
            await ask([note('RULES A'), note('RULES B'), ordered]);
            await ask([note('RULES B'), note('RULES A'), ordered, message(2, [text, a, b]), results]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            await ask([note('RULES A'), note('RULES B'), ordered, message(2, [text, a, b]), results]);
            expect(assistantOf(bodies.at(-1)!).content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            // Stored with no system text at all; continued with a new system note inside the turn: not restored.
            await ask([user, message(2, [text, a]), note('new synthetic rules'), message(2, [b]), results]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            // System text is compared as the Gateway receives it, hoisted out in order: its position among the messages
            // does not matter, its text does.
            const rules = (value: string) => message(3, [new TextPart(value)]);
            const asked = message(1, [new TextPart('make two files, with rules')]);
            await ask([rules('synthetic rules'), asked]);
            await ask([asked, rules('synthetic rules'), message(2, [text, a, b]), results]);
            expect(assistantOf(bodies.at(-1)!).content[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            await ask([rules('other synthetic rules'), asked, message(2, [text, a, b]), results]);
            expect(leaked(bodies.at(-1)!)).toBe(false);
            // A history that ends in an assistant turn: the reply continues that turn (one assistant message at the
            // Gateway), and the continuation finds the thinking with the earlier calls ahead of the reply's.
            const earlier = message(2, [new TextPart('Earlier step.'), new ToolCallPart('toolu_z', 'create_file', { filePath: 'z', content: '0' })]);
            const ending = [message(1, [new TextPart('continue the plan')]), earlier];
            await ask(ending);
            await ask([...ending, message(2, [text, a, b]), message(1, [new ToolResultPart('toolu_z', [new TextPart('done')]),
                new ToolResultPart('toolu_a', [new TextPart('done')]), new ToolResultPart('toolu_b', [new TextPart('done')])])]);
            const merged = assistantOf(bodies.at(-1)!).content;
            expect(merged[0]).toEqual({ type: 'thinking', thinking: thought, signature });
            expect(merged.filter(block => block.type === 'tool_use').map(block => block.id)).toEqual(['toolu_z', 'toolu_a', 'toolu_b']);
            // Split the same way, but not this turn's exact continuation: another chat, a missing call, the calls reordered,
            // or another model. None of these gets the thinking.
            for (const [history, model] of [[[message(1, [new TextPart('an unrelated chat')]), message(2, [text]), message(2, [a, b]), results], claude],
                [[user, message(2, [text]), message(2, [a]), message(1, [new ToolResultPart('toolu_a', [new TextPart('done')])])], claude],
                [[user, message(2, [text]), message(2, [b]), message(2, [a]), results], claude],
                [[user, message(2, [text]), message(2, [a, b]), results], opus]] as const) {
                await ask(history as readonly unknown[] as unknown[], model);
                expect(leaked(bodies.at(-1)!)).toBe(false);
            }
        } finally { mock.module('vscode', () => fakeVscode); }
    });
});

describe('Gateway Responses VS Code bridge', () => {
    beforeEach(() => { forgetGatewayModels(); showRetryError.mockClear(); retryCommand.mockClear(); });

    const textOutput = (text: string) => ({ type: 'message' as const, id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] });
    const callOutput = (args = '{"filePath":"hello.txt","content":"hi"}') => ({ type: 'function_call' as const, id: 'fc_1',
        call_id: 'call_1', name: 'create_file', arguments: args, status: 'completed' });
    const completed = (output: unknown[]) => ({ object: 'response', id: 'resp_1', status: 'completed', output,
        usage: { input_tokens: 100, output_tokens: 12, input_tokens_details: { cached_tokens: 7 }, output_tokens_details: { reasoning_tokens: 0 } } });
    const frame = (type: string, fields: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
    function streamFrames(output: ReturnType<typeof textOutput> | ReturnType<typeof callOutput>) {
        const initial = output.type === 'message' ? { ...output, status: 'in_progress', content: [] }
            : { ...output, status: 'in_progress', arguments: '' };
        return [frame('response.created', { response: { object: 'response', id: 'resp_1', status: 'in_progress', output: [] } }),
            frame('response.output_item.added', { output_index: 0, item: initial }),
            ...(output.type === 'message' ? [
                frame('response.content_part.added', { item_id: output.id, output_index: 0, content_index: 0,
                    part: { type: 'output_text', text: '', annotations: [] } }),
                frame('response.output_text.delta', { item_id: output.id, output_index: 0, content_index: 0, delta: output.content[0]!.text }),
                frame('response.output_text.done', { item_id: output.id, output_index: 0, content_index: 0, text: output.content[0]!.text }),
                frame('response.content_part.done', { item_id: output.id, output_index: 0, content_index: 0, part: output.content[0] }),
            ] : [
                frame('response.function_call_arguments.delta', { item_id: output.id, output_index: 0, delta: output.arguments.slice(0, 12) }),
                frame('response.function_call_arguments.delta', { item_id: output.id, output_index: 0, delta: output.arguments.slice(12) }),
                frame('response.function_call_arguments.done', { item_id: output.id, output_index: 0, arguments: output.arguments }),
            ]),
            frame('response.output_item.done', { output_index: 0, item: output }),
            frame('response.completed', { response: completed([output]) })];
    }
    function responsesHost(reply: (body: Record<string, unknown>, index: number) => Response, stream = true,
        catalogValue: unknown = { data: [{ id: 'reviewed-azure', enabled: true, max_input_tokens: 131072, max_output_tokens: 4096, protocols: ['openai-responses'] }] }) {
        const model = { ...gw('reviewed-azure'), gatewayProtocol: 'openai-responses' as const, stream };
        const models: ResolvedModel[] = [model];
        const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
        const reads: { url: string; init: RequestInit }[] = [];
        const lines: string[] = []; const usage: Usage[] = [];
        const requestFinished = mock((_model: ResolvedModel) => {});
        return { models: () => models, configError: () => undefined, secrets: () => ['synthetic-proxy-token'], logRequests: () => true,
            log: (line: string) => lines.push(line), recordUsage: (_model: ResolvedModel, value: Usage) => usage.push(value), requestFinished,
            fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
                init.signal?.throwIfAborted();
                const url = String(input);
                if (url.endsWith('/models')) { reads.push({ url, init }); return Response.json(catalogValue); }
                const body = JSON.parse(new TextDecoder().decode(init.body as Uint8Array));
                requests.push({ url, init, body });
                return reply(body, requests.length - 1);
            }) as typeof fetch,
            requests, reads, lines, usage };
    }
    const streamResponse = (wire: string[]) => new Response(wire.join(''), { headers: { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'response-request' } });
    async function sendResponses(host: ReturnType<typeof responsesHost>, messages: unknown[], tools: unknown[] = [],
        report: (part: unknown) => void = () => {}, cancellation = token(), modelOptions = {}) {
        const provider = new EZiLModelsProvider(host);
        await provider.provideLanguageModelChatResponse(toInformation(host.models()[0]!), messages as never,
            { tools, modelOptions } as never, { report: part => { if (!(part instanceof DataPart && part.mimeType === 'usage')) report(part); } }, cancellation as never);
    }

    for (const catalogValue of [undefined, {}, { data: [] },
        { data: [{ id: 'reviewed-azure', enabled: true, max_input_tokens: 131072, max_output_tokens: 4096 }] },
        { data: [{ id: 'reviewed-azure', enabled: true, max_input_tokens: 131072, max_output_tokens: 4096, protocols: ['anthropic-messages'] }] },
        { data: [{ id: 'reviewed-azure', enabled: false, max_input_tokens: 131072, max_output_tokens: 4096, protocols: ['openai-responses'] }] },
    ]) test(`Responses model requires enabled advertised protocol: ${JSON.stringify(catalogValue)}`, async () => {
        const host = responsesHost(() => { throw new Error('unexpected inference'); }, true, catalogValue ?? null);
        const provider = new EZiLModelsProvider(host);
        expect(await provider.provideLanguageModelChatInformation({} as never, token() as never)).toEqual([]);
        await expect(sendResponses(host, [message(1, [new TextPart('q')])])).rejects.toThrow('not available');
        expect(host.requests).toHaveLength(0);
        expect(host.requestFinished).toHaveBeenCalledTimes(1);
    });

    test('protocol is not inferred from an Azure alias or a Responses-only catalog advertisement', async () => {
        const host = responsesHost(() => { throw new Error('unexpected inference'); });
        delete host.models()[0]!.gatewayProtocol;
        const provider = new EZiLModelsProvider(host);
        expect(await provider.provideLanguageModelChatInformation({} as never, token() as never)).toEqual([]);
        await expect(sendResponses(host, [message(1, [new TextPart('q')])])).rejects.toThrow('not available');
        expect(host.requests).toHaveLength(0);
    });

    for (const stream of [false, true]) test(`${stream ? 'SSE' : 'JSON'} tool-call round trip uses flat function tools and one operation per turn`, async () => {
        const host = responsesHost((_body, index) => stream ? streamResponse(streamFrames(index ? textOutput('Created hello.txt.') : callOutput()))
            : Response.json(completed([index ? textOutput('Created hello.txt.') : callOutput()])), stream);
        const provider = new EZiLModelsProvider(host);
        const infos = await provider.provideLanguageModelChatInformation({} as never, token() as never);
        expect(infos[0]).toMatchObject({ id: 'reviewed-azure', maxOutputTokens: 4096, capabilities: { imageInput: false } });
        const parts: unknown[] = [];
        const first = message(1, [new TextPart('Create hello.txt containing hi')]);
        await sendResponses(host, [message(3, [new TextPart('You write files.')]), first], [CREATE_FILE], part => parts.push(part));
        expect(parts).toEqual([new ToolCallPart('call_1', 'create_file', { filePath: 'hello.txt', content: 'hi' })]);
        const call = parts[0] as ToolCallPart;
        parts.length = 0;
        await sendResponses(host, [first, message(2, [call]), message(1, [new ToolResultPart(call.callId, [new TextPart('File created')])])],
            [CREATE_FILE], part => parts.push(part));
        expect(parts).toEqual([new TextPart('Created hello.txt.')]);
        expect(host.requests).toHaveLength(2);
        const [request1, request2] = host.requests;
        expect(request1!.url).toBe('https://proxy.invalid/ai/v1/responses');
        expect(request1!.body).toMatchObject({ model: 'reviewed-azure', stream, store: false, max_output_tokens: 4096,
            tools: [{ type: 'function', name: CREATE_FILE.name, description: CREATE_FILE.description, parameters: CREATE_FILE.inputSchema }] });
        expect(request2!.body.input).toEqual(expect.arrayContaining([
            { type: 'function_call', call_id: call.callId, name: call.name, arguments: JSON.stringify(call.input) },
            { type: 'function_call_output', call_id: call.callId, output: 'File created' },
        ]));
        expect(new Headers(request1!.init.headers).get('authorization')).toBe('Bearer synthetic-proxy-token');
        expect(new Headers(request1!.init.headers).get('idempotency-key')).not.toBe(new Headers(request2!.init.headers).get('idempotency-key'));
        expect(host.reads).toHaveLength(1);
        expect(new Headers(host.reads[0]!.init.headers).get('authorization')).toBe('Bearer synthetic-proxy-token');
        expect(host.usage).toEqual(Array(2).fill({ inputTokens: 100, outputTokens: 12, cacheReadTokens: 7, cacheWriteTokens: undefined, inputIncludesCache: true, reasoningTokens: 0 }));
        expect(host.requestFinished).toHaveBeenCalledTimes(2);
        expect(host.lines.join()).not.toMatch(/Create hello|File created|synthetic-proxy-token/);
    });

    test('text without tools is emitted once; explicit Responses utility stays on its selected model', async () => {
        const host = responsesHost(() => streamResponse(streamFrames(textOutput('A title'))));
        host.models().push({ ...gw(), provider: host.models()[0]!.provider });
        const parts: unknown[] = [];
        await sendResponses(host, [message(1, [new TextPart('Summarize this')])], [], part => parts.push(part), token(), { requestInitiator: 'title' });
        expect(parts).toEqual([new TextPart('A title')]);
        expect(host.requests).toHaveLength(1);
        expect(host.requests[0]!.body.model).toBe('reviewed-azure');
        expect(host.requests[0]!.body.tools).toBeUndefined();
        expect(host.requests[0]!.body).not.toHaveProperty('messages');
    });

    for (const mimeType of ['image/png', 'application/pdf', 'audio/wav']) test(`refuses ${mimeType} before sending a Responses operation`, async () => {
        const host = responsesHost(() => { throw new Error('unexpected inference'); });
        await expect(sendResponses(host, [message(1, [new TextPart('Inspect this'), new DataPart(new Uint8Array([1, 2]), mimeType)])])).rejects.toThrow();
        expect(host.requests).toHaveLength(0); expect(host.usage).toHaveLength(0);
    });

    test('terminal incomplete preserves partial output and usage while ending as truncation without retry', async () => {
        const output = textOutput('Partial answer');
        const wire = streamFrames(output);
        wire[wire.length - 1] = frame('response.incomplete', { response: { ...completed([output]), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } });
        const host = responsesHost(() => streamResponse(wire)); const parts: unknown[] = [];
        await expect(sendResponses(host, [message(1, [new TextPart('q')])], [], part => parts.push(part))).rejects.toThrow('truncated');
        expect(parts).toEqual([new TextPart('Partial answer')]);
        expect(host.usage).toHaveLength(1); expect(host.requests).toHaveLength(1);
        expect(host.requestFinished).toHaveBeenCalledTimes(1); expect(retryCommand).not.toHaveBeenCalled();
    });

    for (const ending of ['eof', 'missing-usage', 'failed', 'malformed'] as const) test(`${ending} never turns partial output into success or retries inference`, async () => {
        const output = textOutput('Partial answer');
        const wire = streamFrames(output);
        wire.pop();
        if (ending === 'missing-usage') wire.push(frame('response.completed', { response: { ...completed([output]), usage: null } }));
        if (ending === 'failed') wire.push(frame('response.failed', { response: { ...completed([output]), status: 'failed', error: { code: 'server_error', message: 'never display provider detail' } } }));
        if (ending === 'malformed') wire.push('event: response.completed\ndata: {\n\n');
        const host = responsesHost(() => streamResponse(wire)); const parts: unknown[] = [];
        const failure = await sendResponses(host, [message(1, [new TextPart('q')])], [], part => parts.push(part)).then(() => undefined, error => error as Error);
        expect(failure).toBeInstanceOf(Error); expect(failure!.message).not.toContain('never display provider detail');
        expect(parts).toEqual([new TextPart('Partial answer')]);
        expect(host.usage).toHaveLength(ending === 'failed' ? 1 : 0); expect(host.requests).toHaveLength(1);
        expect(host.requestFinished).toHaveBeenCalledTimes(1); expect(retryCommand).not.toHaveBeenCalled();
    });

    test('cancelling after the first text aborts the body and reports no later usage or tool call', async () => {
        const cancellation = token(); let wireCancelled = false;
        const wire = streamFrames(textOutput('Partial answer'));
        const host = responsesHost(() => new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode(wire.slice(0, 4).join(''))); },
            cancel() { wireCancelled = true; },
        }), { headers: { 'content-type': 'text/event-stream', 'x-ezil-request-id': 'cancel-responses' } }));
        const parts: unknown[] = [];
        await sendResponses(host, [message(1, [new TextPart('q')])], [], part => { parts.push(part); cancellation.cancel(); }, cancellation);
        expect(parts).toEqual([new TextPart('Partial answer')]);
        expect(wireCancelled).toBe(true); expect(host.usage).toHaveLength(0); expect(host.requests).toHaveLength(1);
        expect(host.requestFinished).toHaveBeenCalledTimes(1); expect(host.lines.join()).toContain('cancelled; may still be charged');
    });
});
