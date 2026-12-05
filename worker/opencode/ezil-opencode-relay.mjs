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
 * Host, carry no browser marker (Origin, Referer, Cookie, Sec-Fetch-Site, Sec-Fetch-Dest) and present this runtime's
 * relay key are served: a web page in the desktop's browser, or a loopback forwarder such as code-server's /proxy, gets
 * 403 or 401. The key is random, lives in RELAY_KEY_FILE (0600, directory 0700), and is what the catalog this relay
 * writes gives OpenCode as its apiKey (`{file:...}`); the client's Authorization and x-api-key carry it and are never
 * forwarded. OpenCode refuses to start on a missing `{file:}`, so the static managed config references no file: without
 * a key there is no catalog, and OpenCode starts with its own providers and no EZiL models.
 *
 * `--start` writes the key before anything else (or, failing that, removes any earlier catalog), then hands the key and
 * the proxy token to the detached `--serve` process over its stdin pipe. Neither is ever in that long-lived process's
 * environment (/proc/<pid>/environ) or argv.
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
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELAY_HOST = '127.0.0.1';
export const RELAY_PORT = 47631;
export const PROVIDER_ID = 'ezil';
export const CATALOG_FILE = '/run/ezil/opencode/catalog.jsonc';
export const PID_FILE = '/run/ezil/opencode/relay.pid';
/** The relay key the managed OpenCode config reads as `{file:...}`; nothing else ever reads it. */
export const RELAY_KEY_FILE = '/run/ezil/opencode/relay-key';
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
const MAX_SECRETS_BYTES = 16 * 1024;
/** A data line kept for a data-only SSE frame's `type`; the extension's own SSE reader caps an event at 4 MiB. */
const MAX_SSE_LINE = 4 * 1024 * 1024;
/** Never passed to the detached relay's environment; the token arrives over its stdin instead. */
const SECRET_ENV = ['EZIL_AI_PROXY_TOKEN', 'EZIL_EDITOR_BRIDGE_TOKEN', 'EZIL_PROFILE_EDITOR_BOOT_TOKEN', 'EZIL_CODE_BROWSER_MCP_TOKEN'];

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
const RELAY_KEY = /^[0-9a-f]{64}$/;
const CATALOG_ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// eslint-disable-next-line no-control-regex
const DISPLAY_NAME = /^[^\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]{1,64}$/u;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGES = {
    not_found: 'EZiL AI serves only /v1/messages, /v1/responses and /v1/models here (no /v1/chat/completions).',
    os_ai_unavailable: 'EZiL AI is not connected on this computer. Restart the computer from EZiL OS to connect it.',
    relay_unauthorized: 'This EZiL AI relay serves only OpenCode on this computer. Restart OpenCode to read the current relay key.',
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
 * OpenCode budgets input in tokens, but both caps a body meets are in bytes: the proxy's per-route body cap (Responses:
 * 256 KiB) and the Gateway's per-model `max_input_tokens`, which despite its name bounds the body's UTF-8 JSON bytes plus
 * a fixed framing allowance on Messages (ezil-models gateway.ts 413 path, gateway-messages.ts INPUT_FRAMING). A
 * conservative five bytes per token makes OpenCode compact before a body reaches the smaller of the two. A body over the
 * route cap is refused here with 413, which OpenCode 1.19.0 reads as a context overflow (provider/error.ts) and compacts.
 */
const BYTES_PER_TOKEN = 5;
export const INPUT_FRAMING = 1056;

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
 * OpenCode 1.19.0 gives every `@ai-sdk/anthropic` model this matches (Claude 5.1 and later, not Mythos 5.1) a default
 * `thinking: {type: "adaptive", blockBinding: {prefixMismatchBehavior: "drop_block"}}`, which the SDK sends as
 * `thinking.block_binding`; the Gateway's Messages validator accepts only `type`, `budget_tokens` and `display` there
 * (validate.ts THINKING_KEYS) and refuses the request. Same regex as provider/transform.ts at v1.19.0.
 */
export function bindsThinkingBlocks (id) {
    const match = /claude-(?:([a-z]+)-)?(\d+)(?:[.-](\d{1,2}))?(?:-([a-z]+))?(?:[.@-]|$)/i.exec(id);
    if (!match) return false;
    const major = Number(match[2]), minor = Number(match[3] ?? 0);
    if (major === 5 && minor === 1 && (match[1] ?? match[4])?.toLowerCase() === 'mythos') return false;
    return major > 5 || (major === 5 && minor >= 1);
}

/**
 * OpenCode's own opt-out (provider/transform.ts v1.19.0): `thinking.blockBinding === false` is consumed before the
 * request is built and the rest of `thinking` is sent as is. `type: "adaptive"` is the thinking those models get by
 * default, so they keep it; without it the opt-out would leave `thinking` empty and drop it. A variant's options merge
 * over these and keep the opt-out.
 */
const BLOCK_BINDING_OPT_OUT = Object.freeze({ thinking: Object.freeze({ type: 'adaptive', blockBinding: false }) });

/**
 * The managed OpenCode config for one verified catalog read, or null for a catalog this client cannot use (not the v1
 * contract: a legacy catalog lists nothing). Ported from ezil-models gateway.ts (parseGatewayModels, selectableProtocol,
 * pausedCatalogRow, withCatalogDefault): a row is listed when it is enabled, `available` for this caller (or unavailable
 * only for an active global pause), its first protocol is Messages or Responses, it says it streams (the CLI always
 * streams), and the owner's plan includes it. Every row names its own SDK package, so no row can fall back to
 * OpenCode's openai-compatible default (/chat/completions). Output limits use the extension's 16–16,384 clamp; input
 * limits are the smaller byte bound (the row's `max_input_tokens` less Messages framing, or the route's request byte
 * cap) at BYTES_PER_TOKEN, and a row whose bound leaves no room is not listed.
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
        const framing = protocol === 'anthropic-messages' ? INPUT_FRAMING : 0;
        const input = Math.floor(Math.min(row.max_input_tokens - framing, requestBytes(catalog, protocol)) / BYTES_PER_TOKEN);
        if (input < 1) continue;
        const name = typeof row.name === 'string' && DISPLAY_NAME.test(row.name.trim()) ? row.name.trim() : row.id;
        const output = Math.max(16, Math.min(16_384, row.max_output_tokens));
        models[row.id] = {
            name,
            provider: { npm: PROTOCOL_NPM[protocol] },
            tool_call: capabilities.tool_calling === true,
            attachment: false,
            modalities: { input: ['text'], output: ['text'] },
            limit: { context: input + output, input, output },
            ...protocol === 'anthropic-messages' && bindsThinkingBlocks(row.id) && { options: BLOCK_BINDING_OPT_OUT },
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
    // The relay key is referenced here, not in the static managed file: OpenCode refuses to start on a missing `{file:}`,
    // and this catalog exists only after `--start` wrote the key. Loaded after opencode.json, it replaces that file's
    // non-secret placeholder.
    config.provider = { [PROVIDER_ID]: { options: { apiKey: `{file:${RELAY_KEY_FILE}}` }, models } };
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

/**
 * Whether a streamed reply reached one of `names` as a whole SSE event: a frame ended by its blank line (LF, CRLF or CR
 * line ends, split anywhere across chunks) whose `event:` field, or else its data's top-level JSON `type`, is the name,
 * read as the extension's Responses reader does (gateway-responses.ts). Text inside a delta is never an event, and an
 * unterminated frame at the end of the stream does not count. Only the current line is held, up to MAX_SSE_LINE.
 */
export function sseTerminal (names, { maxLine = MAX_SSE_LINE } = {}) {
    let line = '', overflow = false, skipLf = false, ended = false;
    let event, data = '', hasData = false, dataLost = false;
    const dispatch = () => {
        let type = event;
        if (type === undefined && hasData && !dataLost) {
            try { const raw = JSON.parse(data); if (record(raw) && typeof raw.type === 'string') type = raw.type; } catch { /* not JSON */ }
        }
        if (hasData && names.includes(type)) ended = true;
        event = undefined; data = ''; hasData = false; dataLost = false;
    };
    const field = () => {
        if (line === '' && !overflow) return dispatch();
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const name = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (name === 'event') event = overflow ? '' : value;
        else if (name === 'data') {
            if (hasData) data += '\n';
            hasData = true;
            if (overflow || event !== undefined || data.length + value.length > maxLine) { dataLost = true; data = ''; } else data += value;
        }
    };
    const append = text => {
        if (overflow || !text) return;
        line += text;
        if (line.length > maxLine) { line = line.slice(0, 64); overflow = true; }
    };
    return {
        push (chunk) {
            if (ended) return true;
            const text = Buffer.from(chunk).toString('latin1');
            let start = 0;
            for (let i = 0; i < text.length && !ended; i++) {
                const c = text.charCodeAt(i);
                if (skipLf) { skipLf = false; if (c === 10) { start = i + 1; continue; } }
                if (c !== 10 && c !== 13) continue;
                append(text.slice(start, i));
                field();
                line = ''; overflow = false; skipLf = c === 13; start = i + 1;
            }
            if (!ended) append(text.slice(start));
            return ended;
        },
    };
}

const digest = value => createHash('sha256').update(String(value)).digest();

/** Whether the request carries `keyDigest`'s key: at least one of Authorization: Bearer and x-api-key, and every one sent equal. */
export function relayKeyPresented (headers, keyDigest) {
    if (!keyDigest) return false;
    const sent = [];
    if (headers.authorization !== undefined) sent.push(/^Bearer (\S+)$/.exec(String(headers.authorization))?.[1] ?? '');
    if (headers['x-api-key'] !== undefined) sent.push(typeof headers['x-api-key'] === 'string' ? headers['x-api-key'] : '');
    // Digests are equal-length, so the comparison takes the same time for any presented value.
    return sent.length > 0 && sent.map(value => timingSafeEqual(digest(value), keyDigest)).every(Boolean);
}

/**
 * A directory only this user can enter: created 0700, tightened to 0700 if it exists. A link, another user's directory
 * or a shared one (sticky or world-writable, such as /tmp) is refused rather than changed.
 */
function privateDir (dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (stat.mode & 0o1002) !== 0 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        throw Object.assign(new Error('relay directory is not a private directory'), { code: 'relay_dir_unsafe' });
    }
    if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * This runtime's relay key, written to `file` (0600, no newline) before the relay starts. A valid key already there (a
 * regular 0600 file of this user, 64 hex characters) is kept, so an OpenCode started earlier in this runtime, which read
 * it once at its start, keeps working when the editor relaunches; anything else is replaced with a new random key.
 */
export function ensureRelayKey (file = RELAY_KEY_FILE) {
    privateDir(dirname(file));
    try {
        const stat = lstatSync(file);
        const mine = typeof process.getuid !== 'function' || stat.uid === process.getuid();
        if (stat.isFile() && mine && (stat.mode & 0o777) === 0o600) {
            const existing = readFileSync(file, 'utf8');
            if (RELAY_KEY.test(existing)) return existing;
        }
    } catch { /* no key yet */ }
    const key = randomBytes(32).toString('hex');
    const temporary = `${file}.${process.pid}.tmp`;
    try {
        writeFileSync(temporary, key, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
    return key;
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
 * inference answers 503 os_ai_unavailable locally, nothing is sent, and no catalog is written. `relayKey` is the key
 * every caller must present; without a valid one every request answers 401.
 */
export function startRelay ({
    env = process.env, relayKey, host = RELAY_HOST, port = RELAY_PORT, catalogFile = CATALOG_FILE, fetchImpl = globalThis.fetch,
    configDir = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode'), now = Date.now,
    log = line => process.stderr.write(JSON.stringify(line) + '\n'), keys = idempotencyKeys({ now }),
} = {}) {
    const base = upstreamBase(env.EZIL_AI_BASE_URL);
    const token = TOKEN.test(String(env.EZIL_AI_PROXY_TOKEN ?? '')) ? String(env.EZIL_AI_PROXY_TOKEN) : null;
    const configured = base !== null && token !== null;
    const keyDigest = RELAY_KEY.test(String(relayKey ?? '')) ? digest(relayKey) : null;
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
        mkdirSync(dirname(catalogFile), { recursive: true, mode: 0o700 });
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
        if (!relayKeyPresented(incoming.headers, keyDigest)) {
            done(401, { code: 'relay_unauthorized' });
            return reply(response, 401, 'relay_unauthorized');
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
            // A streamed reply is finished only by its route's terminal SSE event; a JSON reply by its last byte.
            const terminal = /text\/event-stream/i.test(out['content-type'] ?? '') ? sseTerminal(TERMINAL_EVENTS[route.upstream]) : undefined;
            let outcome = 'complete', ended = terminal === undefined;
            try {
                if (upstream.body) {
                    for await (const chunk of upstream.body) {
                        if (!ended) ended = terminal.push(chunk);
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

/**
 * `--start`: write this runtime's relay key first, then replace this boot's relay with a detached one. The child gets the
 * launcher's environment without any credential; the key and the proxy token go over its stdin pipe, which is then closed.
 */
function startDetached (script) {
    let relayKey;
    try {
        relayKey = ensureRelayKey(process.env.EZIL_OPENCODE_RELAY_KEY_FILE || RELAY_KEY_FILE);
    } catch (error) {
        // No key: an earlier catalog (which references the key file) must not outlive it, or OpenCode would not start.
        try { rmSync(process.env.EZIL_OPENCODE_CATALOG_FILE || CATALOG_FILE, { force: true }); } catch { /* nothing to remove */ }
        throw error;
    }
    const pidFile = process.env.EZIL_OPENCODE_RELAY_PID_FILE || PID_FILE;
    mkdirSync(dirname(pidFile), { recursive: true, mode: 0o700 });
    try {
        const old = readFileSync(pidFile, 'utf8').trim();
        if (/^[0-9]+$/.test(old) && readFileSync(`/proc/${old}/cmdline`, 'utf8').split('\0').includes(script)) process.kill(Number(old), 'SIGTERM');
    } catch { /* no earlier relay, or it is already gone */ }
    const logFd = openSync(process.env.EZIL_OPENCODE_RELAY_LOG || LOG_FILE, 'a', 0o600);
    const env = { ...process.env };
    for (const name of SECRET_ENV) delete env[name];
    const child = spawn(process.execPath, [script, '--serve'], { detached: true, stdio: ['pipe', logFd, logFd], env });
    child.stdin.on('error', () => { /* the relay exited first; it logs why */ });
    child.stdin.end(JSON.stringify({ relay_key: relayKey, proxy_token: process.env.EZIL_AI_PROXY_TOKEN ?? '' }));
    writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o644 });
    child.unref();
}

/** The `--start` handoff from stdin (bounded, read once, then closed); nothing from the environment. */
async function readHandoff () {
    const chunks = [];
    let total = 0;
    try {
        for await (const chunk of process.stdin) {
            total += chunk.length;
            if (total > MAX_SECRETS_BYTES) return {};
            chunks.push(chunk);
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        return record(value) ? value : {};
    } catch { return {}; } finally { process.stdin.destroy(); }
}

async function serve () {
    const handoff = await readHandoff();
    // Only a relay started some other way could have inherited these; none is ever read from the environment.
    for (const name of SECRET_ENV) delete process.env[name];
    const env = { ...process.env, EZIL_AI_PROXY_TOKEN: typeof handoff.proxy_token === 'string' ? handoff.proxy_token : '' };
    const relay = startRelay({
        env,
        relayKey: handoff.relay_key,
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
    else if (process.argv[2] === '--serve') void serve();
    else { process.stderr.write('usage: ezil-opencode-relay.mjs --start|--serve\n'); process.exit(2); }
}
