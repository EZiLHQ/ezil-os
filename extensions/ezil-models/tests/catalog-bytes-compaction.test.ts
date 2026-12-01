import { expect, test } from 'bun:test';
import { gatewayChat } from '../src/gateway';
import { buildGatewayBody, INPUT_FRAMING, LocalRequestError } from '../src/gateway-messages';
import { buildGatewayResponsesBody } from '../src/gateway-responses';
import { COMPACT_TARGET } from '../src/compact';
import { gw, ask, msg, txt, call, result, tool } from './fixtures/gateway';
import { messageJson } from './fixtures/gateway-response';

// Compactible tool history of ~`turns` * 50 KiB, keeping a system message and a final user turn.
function bigHistory(turns: number) {
    const history = [msg('system', txt('KEEP system rules'))];
    for (let i = 0; i < turns; i++) history.push(msg('assistant', call(`c${i}`, 'read_file', { path: `f${i}.ts` })), msg('user', result(`c${i}`, [txt('x'.repeat(50 * 1024))])));
    history.push(msg('user', txt('final question')));
    return { ...ask(history), tools: [tool] };
}

// gateway-responses.ts:107 — max_input_bytes, when present, is the Responses builder's local byte bound.
test('the Responses builder uses max_input_bytes as the local byte bound', () => {
    const base = { ...gw(), gatewayProtocol: 'openai-responses' as const, maxInputTokens: 272_000, maxInputBytes: 1_000_000, gatewayMaxRequestBytes: 4_194_304, stream: false };
    const admitted = buildGatewayResponsesBody(base, ask([msg('user', txt('x'.repeat(500 * 1024)))]));
    expect(admitted.bytes.byteLength).toBeGreaterThan(272_000); // over max_input_tokens used as a byte proxy
    expect(admitted.bytes.byteLength).toBeLessThan(1_000_000);  // under max_input_bytes
    // Positive control: without max_input_bytes the max_input_tokens byte proxy (272000) refuses the same body.
    expect(() => buildGatewayResponsesBody({ ...base, maxInputBytes: undefined }, ask([msg('user', txt('x'.repeat(500 * 1024)))]))).toThrow(LocalRequestError);
});

// gateway.ts ~922 — local size compaction scales the max_input_bytes bound to COMPACT_TARGET.
test('local compaction tightens the max_input_bytes bound to COMPACT_TARGET of the limit', async () => {
    const model = { ...gw(), maxInputTokens: 5_000_000, maxInputBytes: 600_000, gatewayMaxRequestBytes: 4_194_304, stream: false };
    let posts = 0, lastBytes = 0, compactions = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => { posts++; lastBytes = (init!.body as Uint8Array).byteLength; return Response.json(messageJson()); }) as typeof fetch;
    for await (const _ of gatewayChat(model, bigHistory(18), { signal: new AbortController().signal, fetch: fetchImpl, onCompact: () => { compactions++; } })) { /* drain */ }
    expect(posts).toBe(1);
    expect(compactions).toBeGreaterThan(0);
    // Sent body fits under 0.8 * max_input_bytes; without scaling max_input_bytes it would only fit under the full 600000.
    expect(lastBytes + INPUT_FRAMING).toBeLessThanOrEqual(Math.floor(600_000 * COMPACT_TARGET));
});

// gateway.ts ~1062 — a remote 413 input_too_large recompacts under max_input_bytes * COMPACT_TARGET and resends once.
test('a remote 413 input_too_large recompacts to max_input_bytes * COMPACT_TARGET and resends once', async () => {
    const model = { ...gw(), maxInputTokens: 5_000_000, maxInputBytes: 1_000_000, gatewayMaxRequestBytes: 4_194_304, stream: false };
    let posts = 0, key = 0; const sizes: number[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        posts++; sizes.push((init!.body as Uint8Array).byteLength);
        if (posts === 1) return Response.json({ error: { code: 'input_too_large' } }, { status: 413, headers: { 'x-ezil-request-id': 'req-413' } });
        return Response.json(messageJson(), { headers: { 'x-ezil-request-id': 'req-ok' } });
    }) as typeof fetch;
    // ~850 KiB history: under max_input_bytes so the first POST is sent, then recompacted after the 413.
    for await (const _ of gatewayChat(model, bigHistory(16), { signal: new AbortController().signal, fetch: fetchImpl, newIdempotencyKey: () => `key-${++key}`, sleep: async () => {} })) { /* drain */ }
    expect(posts).toBe(2);
    expect(sizes[1]!).toBeLessThan(sizes[0]!);
    expect(sizes[1]! + INPUT_FRAMING).toBeLessThanOrEqual(Math.floor(1_000_000 * COMPACT_TARGET));
});
