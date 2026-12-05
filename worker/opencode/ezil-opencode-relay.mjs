#!/usr/bin/env node
/**
 * EZiL OpenCode relay: the computer's own loopback hop from the pinned OpenCode CLI (opencode-ai 1.19.0) to the
 * per-computer EZiL AI proxy (docs/AI-GATEWAY.md). Integrated terminals never carry EZIL_AI_BASE_URL or
 * EZIL_AI_PROXY_TOKEN (worker/scripts/editor-state.sh), and the official OpenCode extension starts the CLI in one, so
 * the CLI has no credential of its own. The editor launcher, which does hold them, starts this process; it keeps the
 * token in memory and attaches it to three routes only:
 *
 *   GET  /v1/models     -> $EZIL_AI_BASE_URL/models
 *   POST /v1/messages   -> $EZIL_AI_BASE_URL/messages    (Anthropic Messages: @ai-sdk/anthropic)
 *   POST /v1/responses  -> $EZIL_AI_BASE_URL/responses   (OpenAI Responses: @ai-sdk/openai)
 *
 * Everything else, /v1/chat/completions included, is a local 404. Only loopback callers that name this relay as their
 * Host and carry no browser marker (Origin, Referer, Cookie, Sec-Fetch-Site, Sec-Fetch-Dest) are served, so a web page
 * in the desktop's browser cannot use it. The client's own Authorization and x-api-key (the CLI's placeholder) are dropped.
 *
 * The Gateway refuses an inference POST without an Idempotency-Key and answers a repeat of the same key and bytes with
 * 409 idempotency_replay, never a second charge (Gateway docs/OS-INTEGRATION-CONTRACT.md §6). The CLI sends no key and
 * retries a failed turn with the same bytes, so the relay mints one key per turn: the same route and bytes reuse the key
 * of an attempt that did not finish (no terminal event) within IDEMPOTENCY_TTL_MS, and a finished reply ends the turn.
 * An automatic retry can never be charged twice, and the same first prompt in a new session is a new request.
 *
 * The relay also writes the per-caller catalog the managed OpenCode config links to (/etc/opencode/opencode.jsonc ->
 * CATALOG_FILE): the rows the Gateway marks available for this caller, over a protocol the CLI speaks, streamed, and
 * included in the owner's plan (x-ezil-os-included-models). Nothing is listed before a verified read, so a computer
 * without EZiL AI shows no EZiL models rather than ones that cannot answer. Logs carry routes, statuses, codes and
 * request ids; never tokens, keys or bodies.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELAY_HOST = '127.0.0.1';
export const RELAY_PORT = 47631;
export const PROVIDER_ID = 'ezil';
export const CATALOG_FILE = '/run/ezil/opencode/catalog.jsonc';
export const PID_FILE = '/run/ezil/opencode/relay.pid';
export const LOG_FILE = '/tmp/ezil-opencode-relay.log';
/** The Gateway catalog contract whose per-row availability, capabilities and names are read (ezil-models gateway.ts). */
export const CATALOG_CONTRACT = 'ezil.gateway.models.v1';
export const INCLUDED_MODELS_HEADER = 'x-ezil-os-included-models';
export const PROTOCOL_NPM = Object.freeze({ 'anthropic-messages': '@ai-sdk/anthropic', 'openai-responses': '@ai-sdk/openai' });
/** An unfinished attempt's key is offered to the same bytes for this long; OpenCode's own retries end well inside it. */
export const IDEMPOTENCY_TTL_MS = 5 * 60_000;
export const CATALOG_REFRESH_MS = 10 * 60_000;
const CATALOG_RETRY_FAST_MS = 3_000;
const CATALOG_RETRY_SLOW_MS = 30_000;
const CATALOG_FAST_WINDOW_MS = 2 * 60_000;
const CATALOG_TIMEOUT_MS = 5_000;
const MAX_IN_FLIGHT = 8;
const MAX_KEYS = 512;
const MAX_ERROR_BYTES = 64 * 1024;

/** Request bodies above the Worker proxy's own caps (worker/src/ai-proxy.ts AI_PROXY_BODY_LIMITS) never leave. */
const ROUTES = new Map([
    ['GET /v1/models', { upstream: '/models', limit: 0 }],
    ['POST /v1/messages', { upstream: '/messages', limit: 4_194_304 }],
    ['POST /v1/responses', { upstream: '/responses', limit: 262_144 }],
]);
// Browsers send Fetch Metadata to loopback; Node's fetch sends Sec-Fetch-Mode alone, so that one is not a marker.
const BROWSER_MARKERS = ['origin', 'referer', 'cookie', 'sec-fetch-site', 'sec-fetch-dest'];
/** The events that end a complete streamed reply on each route (a Responses reply cut at its output cap is complete). */
const TERMINAL_EVENTS = { '/messages': ['message_stop'], '/responses': ['response.completed', 'response.incomplete'] };
const FORWARDED_HEADERS = ['content-type', 'accept', 'anthropic-version'];
const RESPONSE_HEADERS = ['content-type', 'cache-control', 'retry-after', 'x-accel-buffering', 'x-ezil-request-id',
    'x-ezil-trace-id', 'traceparent', 'x-ezil-hold-micro', INCLUDED_MODELS_HEADER];
/** Refusals that mean the listed catalog is out of date (ezil-models gateway.ts CATALOG_REFUSALS). */
const CATALOG_REFUSALS = new Set(['killswitch', 'model_disabled', 'model_not_found', 'no_provider_route', 'model_unavailable',
    'no_entitlement', 'model_not_allowed', 'os_model_not_included']);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,8192}$/;
const CATALOG_ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const DISPLAY_NAME = /^[^\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]{1,64}$/u;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGES = {
    not_found: 'EZiL AI serves only /v1/messages, /v1/responses and /v1/models here (no /v1/chat/completions).',
    os_ai_unavailable: 'EZiL AI is not connected on this computer. Restart the computer from EZiL OS to connect it.',
    relay_busy: 'Too many EZiL AI requests are in flight on this computer. Try again in a moment.',
    body_too_large: 'Request body is too large for EZiL AI.',
    idempotency_replay: 'EZiL AI already processed this exact request; nothing new was sent or charged. Send a new message to continue.',
    insufficient_credits: 'Not enough EZiL AI credits for this request. Add credits in EZiL OS Billing.',
    no_live_grant: 'Not enough EZiL AI credits for this request. Add credits in EZiL OS Billing.',
    window_budget_reached: 'Your plan\'s EZiL AI usage window is used up. It resets later; nothing was charged for this request.',
};

const record = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const PROTOCOL_ROUTE = { 'anthropic-messages': '/v1/messages', 'openai-responses': '/v1/responses' };
/**
 * OpenCode budgets input in tokens; the proxy caps request bodies in bytes (Responses: 256 KiB). A conservative five
 * bytes per token makes OpenCode compact before a body reaches the cap. A body over the cap is refused here with 413,
 * which OpenCode 1.19.0 reads as a context overflow (provider/error.ts) and compacts.
 */
const BYTES_PER_TOKEN = 5;

/** The route's request byte cap: the relay's own, lowered by the catalog's transport caps when it states them. */
function requestBytes (catalog, protocol) {
    const path = PROTOCOL_ROUTE[protocol];
    const hard = ROUTES.get(`POST ${path}`).limit;
    const transport = catalog.transport;
    const caps = record(transport) && transport.contract === 'ezil.gateway.transport.v1' && record(transport.max_request_bytes)
        ? transport.max_request_bytes : {};
    return positive(caps[path]) ? Math.min(hard, caps[path]) : hard;
}

/** `$EZIL_AI_BASE_URL` without a trailing slash: https, or http to the loopback host (tests); else null. */
export function upstreamBase (raw) {
    try {
        const url = new URL(String(raw ?? ''));
        const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        if (url.username || url.password || url.search || url.hash) return null;
        if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
        return url.href.replace(/\/+$/, '');
    } catch { return null; }
}

/** The included-models header's aliases; undefined (every model) when absent or not 1–16 distinct aliases. */
export function parseIncludedModels (value) {
    if (value === null || value === undefined) return undefined;
    const aliases = String(value).split(',');
    return aliases.length <= 16 && new Set(aliases).size === aliases.length && aliases.every(alias => CATALOG_ALIAS.test(alias))
        ? aliases : undefined;
}

/** JSONC as OpenCode reads it: comments and trailing commas dropped, string contents untouched. */
export function parseJsonc (text) {
    let out = '', i = 0, inString = false;
    while (i < text.length) {
        const c = text[i], n = text[i + 1];
        if (inString) { out += c; if (c === '\\') { out += n ?? ''; i += 2; continue; } if (c === '"') inString = false; i++; continue; }
        if (c === '"') { inString = true; out += c; i++; continue; }
        if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
        if (c === '/' && n === '*') { const close = text.indexOf('*/', i + 2); i = close < 0 ? text.length : close + 2; continue; }
        out += c; i++;
    }
    return JSON.parse(out.replace(/,(\s*[\]}])/g, '$1'));
}

/** Whether the person's own global OpenCode config names a model; theirs then stays the default. */
export function userModelConfigured (configDir) {
    for (const name of ['config.json', 'opencode.json', 'opencode.jsonc']) {
        let text;
        try { text = readFileSync(join(configDir, name), 'utf8'); } catch { continue; }
        try {
            const value = parseJsonc(text);
            if (record(value) && typeof value.model === 'string' && value.model.trim()) return true;
        } catch { /* OpenCode itself skips an unreadable global config */ }
    }
    return false;
}

/**
 * The managed OpenCode config for one verified catalog read, or null for a catalog this client cannot use (not the v1
 * contract: a legacy catalog lists nothing). Ported from ezil-models gateway.ts (parseGatewayModels, selectableProtocol,
 * pausedCatalogRow, withCatalogDefault): a row is listed when it is enabled, `available` for this caller (or unavailable
 * only for an active global pause), its first protocol is Messages or Responses, it says it streams (the CLI always
 * streams), and the owner's plan includes it. Every row names its own SDK package, so no row can fall back to
 * OpenCode's openai-compatible default (/chat/completions). Output limits use the extension's 16–16,384 clamp; input
 * limits are the row's, lowered to fit the route's request byte cap (BYTES_PER_TOKEN).
 * The Gateway's default_model (or else the first listed tool-calling row) becomes `model` unless the person's own
 * global config names one.
 */
export function openCodeCatalog (catalog, included, { userModel = false } = {}) {
    if (!record(catalog) || catalog.contract !== CATALOG_CONTRACT || !Array.isArray(catalog.data)) return null;
    const killswitch = catalog.killswitch === true;
    const models = {};
    const available = [];
    for (const row of catalog.data) {
        if (!record(row) || typeof row.id !== 'string' || !CATALOG_ALIAS.test(row.id) || Object.hasOwn(models, row.id)) continue;
        if (row.enabled !== true || !positive(row.max_input_tokens) || !positive(row.max_output_tokens)) continue;
        const protocol = Array.isArray(row.protocols) ? row.protocols[0] : undefined;
        if (typeof protocol !== 'string' || !Object.hasOwn(PROTOCOL_NPM, protocol)) continue;
        const availability = record(row.availability) ? row.availability : {};
        const pausedOnly = killswitch && availability.state === 'unavailable' && Array.isArray(availability.reasons)
            && availability.reasons.length === 1 && availability.reasons[0] === 'gateway_paused';
        if (availability.state !== 'available' && !pausedOnly) continue;
        const capabilities = record(row.capabilities) ? row.capabilities : {};
        if (capabilities.streaming !== true) continue;
        if (included && !included.includes(row.id)) continue;
        const name = typeof row.name === 'string' && DISPLAY_NAME.test(row.name.trim()) ? row.name.trim() : row.id;
        const output = Math.max(16, Math.min(16_384, row.max_output_tokens));
        const input = Math.min(row.max_input_tokens, Math.floor(requestBytes(catalog, protocol) / BYTES_PER_TOKEN));
        models[row.id] = {
            name,
            provider: { npm: PROTOCOL_NPM[protocol] },
            tool_call: capabilities.tool_calling === true,
            attachment: false,
            modalities: { input: ['text'], output: ['text'] },
            limit: { context: input + output, input, output },
        };
        if (!pausedOnly) available.push(row.id);
    }
    const config = { $schema: 'https://opencode.ai/config.json' };
    if (!userModel) {
        const preferred = typeof catalog.default_model === 'string' ? catalog.default_model : undefined;
        const pick = preferred && available.includes(preferred) && models[preferred].tool_call
            ? preferred : available.find(id => models[id].tool_call);
        if (pick) config.model = `${PROVIDER_ID}/${pick}`;
    }
    config.provider = { [PROVIDER_ID]: { models } };
    return config;
}

/** The OpenAI-shaped and Anthropic-shaped error envelope both pinned SDKs parse: `{type, error: {type, code, message}}`. */
export function errorEnvelope (code, message, extra = {}) {
    return JSON.stringify({ type: 'error', error: { type: code, code, message, ...extra } });
}

/** An upstream refusal adapted for the CLI: the Worker's allow-listed fields kept, a readable message always present. */
export function adaptError (status, bytes) {
    let raw = {};
    try {
        const parsed = JSON.parse(Buffer.from(bytes ?? []).toString('utf8'));
        if (record(parsed) && record(parsed.error)) raw = parsed.error;
    } catch { /* a body that is not JSON keeps only its status */ }
    const code = typeof raw.code === 'string' && /^[a-z0-9_]{1,64}$/.test(raw.code) ? raw.code : `http_${status}`;
    const extra = {};
    if (typeof raw.request_id === 'string' && REQUEST_ID.test(raw.request_id)) extra.request_id = raw.request_id;
    for (const field of ['source', 'reason', 'resets_at']) if (typeof raw[field] === 'string' && raw[field].length <= 64) extra[field] = raw[field];
    for (const field of ['retry_after_seconds', 'available_micro', 'max_affordable_output_tokens']) {
        if (Number.isSafeInteger(raw[field]) && raw[field] >= 0) extra[field] = raw[field];
    }
    const own = typeof raw.message === 'string' && raw.message.trim() && raw.message.length <= 500 ? raw.message.trim() : undefined;
    let message = own ?? MESSAGES[code] ?? `EZiL AI refused this request (${code}).`;
    if (extra.request_id) message += ` Request ${extra.request_id}.`;
    return { code, body: errorEnvelope(code, message, extra) };
}

/**
 * One key per turn. `take` reuses the key of an attempt with the same route and bytes that has not finished (still in
 * flight, refused, failed or cut off) and was last sent within the TTL: that is the CLI retrying the turn. `settle`
 * with a finished reply ends the turn, so the same bytes sent later (the same first prompt in a new session) are a new
 * request with a new key, not a replay.
 */
export function idempotencyKeys ({ now = Date.now, ttlMs = IDEMPOTENCY_TTL_MS, max = MAX_KEYS, mint = () => `ezil-oc-${randomUUID()}` } = {}) {
    const keys = new Map();
    return {
        take (route, body) {
            const at = now();
            for (const [fingerprint, entry] of keys) {
                if (at - entry.at <= ttlMs) break;
                keys.delete(fingerprint);
            }
            const fingerprint = createHash('sha256').update(route).update('\n').update(body).digest('hex');
            const hit = keys.get(fingerprint);
            const key = hit ? hit.key : mint();
            keys.delete(fingerprint);
            keys.set(fingerprint, { key, at });
            while (keys.size > max) keys.delete(keys.keys().next().value);
            return { key, reused: hit !== undefined, fingerprint };
        },
        settle (fingerprint, finished) {
            if (finished) keys.delete(fingerprint);
        },
    };
}

/** The whole body, or null past `limit`; an oversized body is still read to its end (and dropped) before the reply. */
async function readLimited (incoming, limit) {
    const chunks = [];
    let total = 0;
    for await (const chunk of incoming) {
        total += chunk.length;
        if (total <= limit) chunks.push(chunk);
    }
    return total > limit ? null : Buffer.concat(chunks, total);
}

/**
 * Start the relay. `env` holds EZIL_AI_BASE_URL and EZIL_AI_PROXY_TOKEN; without both (or with malformed values) every
 * inference answers 503 os_ai_unavailable locally, nothing is sent, and no catalog is written.
 */
export function startRelay ({
    env = process.env, host = RELAY_HOST, port = RELAY_PORT, catalogFile = CATALOG_FILE, fetchImpl = globalThis.fetch,
    configDir = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode'), now = Date.now,
    log = line => process.stderr.write(JSON.stringify(line) + '\n'), keys = idempotencyKeys({ now }),
} = {}) {
    const base = upstreamBase(env.EZIL_AI_BASE_URL);
    const token = TOKEN.test(String(env.EZIL_AI_PROXY_TOKEN ?? '')) ? String(env.EZIL_AI_PROXY_TOKEN) : null;
    const configured = base !== null && token !== null;
    const started = now();
    let inFlight = 0;
    let closed = false;
    let timer = null;
    let catalogRead = null;
    const state = { configured, catalog: 'pending', listed: null, port: null };

    function schedule (ms) {
        if (closed || !configured) return;
        clearTimeout(timer);
        timer = setTimeout(() => { void refreshCatalog(); }, ms);
        timer.unref?.();
    }

    function writeCatalog (config) {
        mkdirSync(dirname(catalogFile), { recursive: true, mode: 0o755 });
        const temporary = `${catalogFile}.${process.pid}.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o644 });
            renameSync(temporary, catalogFile);
        } finally { rmSync(temporary, { force: true }); }
    }

    /** One catalog read; a verified answer replaces the listed models, anything else keeps the last verified list. */
    async function refreshCatalog () {
        if (!configured || closed) return state;
        if (catalogRead) return catalogRead;
        catalogRead = (async () => {
            let status = 0, code = null, ok = false;
            try {
                const response = await fetchImpl(`${base}/models`, {
                    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
                    redirect: 'manual', signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
                });
                status = response.status;
                const text = await response.text();
                if (response.ok) {
                    const config = openCodeCatalog(JSON.parse(text), parseIncludedModels(response.headers.get(INCLUDED_MODELS_HEADER)),
                        { userModel: userModelConfigured(configDir) });
                    if (config) {
                        writeCatalog(config);
                        ok = true;
                        state.catalog = 'verified';
                        state.listed = Object.keys(config.provider[PROVIDER_ID].models);
                    } else code = 'catalog_contract';
                } else code = adaptError(status, Buffer.from(text)).code;
            } catch (error) {
                code = error?.name === 'TimeoutError' ? 'catalog_timeout' : code ?? 'catalog_unreadable';
            }
            if (!ok && state.catalog !== 'verified') state.catalog = 'unavailable';
            log({ event: 'opencode_relay_catalog', status, code, listed: ok ? state.listed.length : null });
            schedule(ok ? CATALOG_REFRESH_MS : state.catalog === 'verified' ? 60_000
                : now() - started < CATALOG_FAST_WINDOW_MS ? CATALOG_RETRY_FAST_MS : CATALOG_RETRY_SLOW_MS);
            return state;
        })().finally(() => { catalogRead = null; });
        return catalogRead;
    }

    function reply (response, status, code, message, headers = {}) {
        const body = errorEnvelope(code, message ?? MESSAGES[code] ?? code, { source: 'ezil-opencode-relay' });
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
        response.end(body);
    }

    const server = createServer(async (incoming, response) => {
        const begun = now();
        const path = (incoming.url ?? '').split('?')[0];
        const route = ROUTES.get(`${incoming.method} ${path}`);
        const label = route ? `${incoming.method} ${path}` : 'unmatched';
        const done = (status, fields = {}) => log({ event: 'opencode_relay', route: label, status, ...fields, ms: now() - begun });
        const remote = incoming.socket.remoteAddress;
        if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
            done(403, { code: 'relay_not_loopback' });
            return reply(response, 403, 'relay_not_loopback', 'Only this computer can use its EZiL AI relay.');
        }
        const hostHeader = incoming.headers.host;
        if (hostHeader !== `${RELAY_HOST}:${state.port}` && hostHeader !== `localhost:${state.port}`) {
            done(403, { code: 'relay_host_refused' });
            return reply(response, 403, 'relay_host_refused', 'This EZiL AI relay answers only to its own loopback address.');
        }
        if (BROWSER_MARKERS.some(name => incoming.headers[name] !== undefined)) {
            done(403, { code: 'relay_browser_refused' });
            return reply(response, 403, 'relay_browser_refused', 'Web pages cannot use this computer\'s EZiL AI relay.');
        }
        if (!route) {
            const status = incoming.method === 'OPTIONS' ? 405 : 404;
            done(status, { code: 'not_found' });
            return reply(response, status, 'not_found');
        }
        if (!configured) {
            done(503, { code: 'os_ai_unavailable' });
            return reply(response, 503, 'os_ai_unavailable');
        }
        if (inFlight >= MAX_IN_FLIGHT) {
            done(429, { code: 'relay_busy' });
            return reply(response, 429, 'relay_busy', undefined, { 'retry-after': '2' });
        }
        inFlight++;
        const abort = new AbortController();
        response.once('close', () => { if (!response.writableFinished) abort.abort(); });
        try {
            let body;
            const headers = { authorization: `Bearer ${token}` };
            for (const name of FORWARDED_HEADERS) if (typeof incoming.headers[name] === 'string') headers[name] = incoming.headers[name];
            let reused = false, fingerprint = null;
            if (incoming.method === 'POST') {
                body = await readLimited(incoming, route.limit);
                if (body === null) { done(413, { code: 'body_too_large' }); return reply(response, 413, 'body_too_large'); }
                if (!/^application\/json\b/i.test(headers['content-type'] ?? '')) {
                    done(415, { code: 'invalid_request' });
                    return reply(response, 415, 'invalid_request', 'EZiL AI accepts JSON request bodies only.');
                }
                if (route.upstream === '/messages' && typeof incoming.headers['anthropic-beta'] === 'string') {
                    headers['anthropic-beta'] = incoming.headers['anthropic-beta'];
                }
                const own = incoming.headers['idempotency-key'];
                if (typeof own === 'string' && IDEMPOTENCY_KEY.test(own) && !/^(pk|gw):/.test(own)) headers['idempotency-key'] = own;
                else ({ key: headers['idempotency-key'], reused, fingerprint } = keys.take(route.upstream, body));
            }
            let upstream;
            try {
                upstream = await fetchImpl(`${base}${route.upstream}`, {
                    method: incoming.method, headers, body, redirect: 'manual', signal: abort.signal,
                });
            } catch {
                if (abort.signal.aborted) { done(499, { code: 'client_disconnected', reused }); return; }
                done(502, { code: 'os_ai_unavailable', reused });
                return reply(response, 502, 'os_ai_unavailable', 'EZiL AI could not be reached from this computer. Try again.');
            }
            const requestId = upstream.headers.get('x-ezil-request-id');
            const out = {};
            for (const name of RESPONSE_HEADERS) {
                const value = upstream.headers.get(name);
                if (value !== null) out[name] = value;
            }
            if (!upstream.ok) {
                const bytes = await readLimited(upstream.body ?? [], MAX_ERROR_BYTES).catch(() => null);
                const { code, body: envelope } = adaptError(upstream.status, bytes);
                if (CATALOG_REFUSALS.has(code)) schedule(1_000);
                done(upstream.status, { code, request_id: requestId, reused });
                response.writeHead(upstream.status, { ...out, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                return response.end(envelope);
            }
            response.writeHead(upstream.status, out);
            // A streamed reply is finished only by its route's terminal event; a JSON reply by its last byte.
            const terminal = /text\/event-stream/i.test(out['content-type'] ?? '') ? TERMINAL_EVENTS[route.upstream] : undefined;
            let outcome = 'complete', tail = '', ended = terminal === undefined;
            try {
                if (upstream.body) {
                    for await (const chunk of upstream.body) {
                        if (!ended) {
                            const text = tail + Buffer.from(chunk).toString('latin1');
                            ended = terminal.some(event => text.includes(event));
                            tail = text.slice(-64);
                        }
                        if (!response.write(chunk)) await new Promise(resolve => response.once('drain', resolve));
                    }
                }
            } catch { outcome = abort.signal.aborted ? 'client_disconnected' : 'upstream_interrupted'; }
            response.end();
            const finished = outcome === 'complete' && ended;
            if (fingerprint) keys.settle(fingerprint, finished);
            done(upstream.status, { code: null, request_id: requestId, reused, outcome, finished });
        } finally {
            inFlight--;
        }
    });

    const ready = new Promise((resolve, reject) => {
        let attempts = 0;
        const listen = () => server.listen(port, host);
        server.on('error', error => {
            // A relay being replaced may still hold the port for a moment.
            if (error.code === 'EADDRINUSE' && attempts++ < 40 && !closed) { setTimeout(listen, 250).unref?.(); return; }
            reject(error);
        });
        server.on('listening', () => {
            state.port = server.address().port;
            log({ event: 'opencode_relay_listening', port: state.port, configured });
            if (configured) void refreshCatalog();
            else rmSync(catalogFile, { force: true });
            resolve(state);
        });
        listen();
    });

    return {
        server, ready, state, refreshCatalog,
        close () {
            closed = true;
            clearTimeout(timer);
            server.closeAllConnections?.();
            return new Promise(resolve => server.close(() => resolve()));
        },
    };
}

/** `--start`: replace this boot's relay with a detached one that inherits the launcher's environment. */
function startDetached (script) {
    const pidFile = process.env.EZIL_OPENCODE_RELAY_PID_FILE || PID_FILE;
    mkdirSync(dirname(pidFile), { recursive: true, mode: 0o755 });
    try {
        const old = readFileSync(pidFile, 'utf8').trim();
        if (/^[0-9]+$/.test(old) && readFileSync(`/proc/${old}/cmdline`, 'utf8').split('\0').includes(script)) process.kill(Number(old), 'SIGTERM');
    } catch { /* no earlier relay, or it is already gone */ }
    const logFd = openSync(process.env.EZIL_OPENCODE_RELAY_LOG || LOG_FILE, 'a', 0o600);
    const child = spawn(process.execPath, [script, '--serve'], { detached: true, stdio: ['ignore', logFd, logFd], env: process.env });
    writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o644 });
    child.unref();
}

function serve () {
    const env = { ...process.env };
    // Nothing is ever spawned from here; the credential stays in this process's memory only.
    for (const name of ['EZIL_AI_PROXY_TOKEN', 'EZIL_EDITOR_BRIDGE_TOKEN', 'EZIL_PROFILE_EDITOR_BOOT_TOKEN', 'EZIL_CODE_BROWSER_MCP_TOKEN']) delete process.env[name];
    const relay = startRelay({
        env,
        port: Number(env.EZIL_OPENCODE_RELAY_PORT) || RELAY_PORT,
        catalogFile: env.EZIL_OPENCODE_CATALOG_FILE || CATALOG_FILE,
    });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void relay.close().then(() => process.exit(0)); });
    relay.ready.catch(error => {
        process.stderr.write(JSON.stringify({ event: 'opencode_relay_failed', code: error?.code ?? 'listen_failed' }) + '\n');
        process.exit(1);
    });
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] === script) {
    if (process.argv[2] === '--start') startDetached(script);
    else if (process.argv[2] === '--serve') serve();
    else { process.stderr.write('usage: ezil-opencode-relay.mjs --start|--serve\n'); process.exit(2); }
}
