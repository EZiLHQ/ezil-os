import { expect, test } from 'bun:test';
import { parseGatewayModels, gatewayCatalogModels, withGatewayModelLimits } from '../src/gateway';
import { gatewayInputTokens, buildGatewayBody, gatewayRequestBytes, GATEWAY_INPUT_BYTES, ENDPOINT_MAX_BYTES, LocalRequestError } from '../src/gateway-messages';
import { gw, ask, msg, txt } from './fixtures/gateway';

// The Gateway now advertises a 4 MiB /v1/responses cap and two optional per-model catalog fields,
// context_window_tokens and max_input_bytes. The extension reads both (v1 only) at parse, withGatewayModelLimits
// and gatewayCatalogModels, uses max_input_bytes as the local byte pre-check, and feeds context_window_tokens to
// the existing picker formula min(maxInputTokens, contextWindowTokens - output) - reserves.
const transport4MiB = { contract: 'ezil.gateway.transport.v1',
    max_request_bytes: { '/v1/messages': 4_194_304, '/v1/responses': 4_194_304 },
    input_bound_method: 'utf8_json_plus_framing', token_limits_unit: 'tokens' } as const;

// One catalog-only GPT-style row (GPT/Haiku are not in models.json, so the picker path is gatewayCatalogModels).
const gptCatalog = (extra: Record<string, unknown> = {}, transport: unknown = transport4MiB) => parseGatewayModels({
    contract: 'ezil.gateway.models.v1', killswitch: false, pause: null, transport,
    data: [{ id: 'openai.gpt-5-codex', enabled: true, max_input_tokens: 272_000, max_output_tokens: 16_384,
        protocols: ['anthropic-messages'], availability: { state: 'available', reasons: [] },
        capabilities: { tool_calling: true }, ...extra }] });

test('parseGatewayModels reads context_window_tokens and max_input_bytes on a v1 row; legacy/malformed are ignored', () => {
    const v1 = gptCatalog({ context_window_tokens: 272_000, max_input_bytes: 1_000_000 });
    expect(v1!.data[0]!.context_window_tokens).toBe(272_000);
    expect(v1!.data[0]!.max_input_bytes).toBe(1_000_000);
    // Legacy (non-v1) contract: the new optional fields are not read.
    const legacy = parseGatewayModels({ data: [{ id: 'openai.gpt-5-codex', enabled: true, max_input_tokens: 272_000, max_output_tokens: 16_384,
        protocols: ['anthropic-messages'], context_window_tokens: 272_000, max_input_bytes: 1_000_000 }] });
    expect(legacy!.data[0]!.context_window_tokens).toBeUndefined();
    expect(legacy!.data[0]!.max_input_bytes).toBeUndefined();
    // A malformed value is ignored for that field; the row still parses (contract freshness rule).
    const bad = gptCatalog({ context_window_tokens: -1, max_input_bytes: '1000000' });
    expect(bad!.data[0]!.context_window_tokens).toBeUndefined();
    expect(bad!.data[0]!.max_input_bytes).toBeUndefined();
});

test('catalog-only GPT picker: ctx=272000 shows 237,376; the max_input_tokens bump alone or a true total context shows 253,760', () => {
    const resolved = (extra: Record<string, unknown>) => gatewayCatalogModels(gw().provider, gptCatalog(extra), [])[0]!;
    // Brief's literal values: ctx=272000, output 16384. The existing formula subtracts output once inside the window:
    //   min(272000, 272000 - 16384) - (8192 summary + 2048 system + 8000 tools) = 255616 - 18240 = 237,376.
    const withCtx = resolved({ context_window_tokens: 272_000, max_input_bytes: 1_000_000 });
    expect(withCtx.contextWindowTokens).toBe(272_000);
    expect(withCtx.maxInputBytes).toBe(1_000_000);
    expect(gatewayInputTokens(withCtx)).toBe(237_376);
    // The max_input_tokens:272000 bump ALONE (a transport is advertised, no ctx) takes the transport branch:
    //   272000 - 18240 = 253,760. This is where the brief's "253,760" actually comes from.
    const noCtx = resolved({ max_input_bytes: 1_000_000 });
    expect(noCtx.contextWindowTokens).toBeUndefined();
    expect(gatewayInputTokens(noCtx)).toBe(253_760);
    // A true total context window (ctx >= max + output) also shows 253,760, because max_input_tokens then binds:
    //   min(272000, 400000 - 16384) - 18240 = 272000 - 18240 = 253,760.
    expect(gatewayInputTokens(resolved({ context_window_tokens: 400_000 }))).toBe(253_760);
});

test('max_input_bytes raises the local byte pre-check above max_input_tokens (never refuses a body the Gateway would admit)', () => {
    const base = { ...gw(), maxInputTokens: 272_000, maxInputBytes: 1_000_000, gatewayMaxRequestBytes: 4_194_304, stream: false };
    // ~500 KB body: admitted, though it far exceeds max_input_tokens (272000) used as a byte proxy.
    const admitted = buildGatewayBody(base, ask([msg('user', txt('x'.repeat(500 * 1024)))]));
    expect(admitted.bytes.byteLength).toBeGreaterThan(272_000);
    expect(admitted.bytes.byteLength).toBeLessThan(1_000_000);
    // A body over max_input_bytes is still refused locally.
    expect(() => buildGatewayBody(base, ask([msg('user', txt('x'.repeat(1_000_001)))]))).toThrow(LocalRequestError);
    // Positive control: without max_input_bytes, today's max_input_tokens byte proxy refuses the same 500 KB body.
    expect(() => buildGatewayBody({ ...base, maxInputBytes: undefined }, ask([msg('user', txt('x'.repeat(500 * 1024)))]))).toThrow(LocalRequestError);
});

test('responses endpoint cap is min(advertised, 4 MiB); no advertised transport falls back to GATEWAY_INPUT_BYTES, not the raised cap', () => {
    const responsesModel = (responsesCap: number | undefined) => {
        const base = { ...gw(), gatewayProtocol: 'openai-responses' as const, maxInputTokens: 5_000_000 };
        if (responsesCap === undefined) return { ...base, gatewayMaxRequestBytes: undefined };
        return withGatewayModelLimits(base, parseGatewayModels({ contract: 'ezil.gateway.models.v1',
            transport: { ...transport4MiB, max_request_bytes: { '/v1/messages': 4_194_304, '/v1/responses': responsesCap } },
            data: [{ id: gw().model, enabled: true, max_input_tokens: 5_000_000, max_output_tokens: 8192 }] }));
    };
    expect(ENDPOINT_MAX_BYTES['/v1/responses']).toBe(4_194_304);
    expect(gatewayRequestBytes(responsesModel(4_194_304))).toBe(4_194_304); // new Gateway advertises 4 MiB -> 4 MiB
    expect(gatewayRequestBytes(responsesModel(262_144))).toBe(262_144);     // old Gateway advertises 256 KiB -> stays 256 KiB
    expect(gatewayRequestBytes(responsesModel(undefined))).toBe(GATEWAY_INPUT_BYTES); // no transport -> 131072, never the raised cap
});
