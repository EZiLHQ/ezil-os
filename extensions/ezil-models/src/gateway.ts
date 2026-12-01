// EZiL AI gateway transport (provider type `ezil-gateway`): one Idempotency-Key per chat turn, the body
// serialized once and the same bytes reused on the only retries the contract allows, error mapping by
// `error.code`, the `/v1/models` limits cache and the credit states. ezil-ai-gateway
// docs/OS-INTEGRATION-CONTRACT.md §2-§9; in EZiL OS the base URL is the Worker proxy on the computer's own
// code host (`$EZIL_AI_BASE_URL`, `.../ai/v1`), authenticated by `$EZIL_AI_PROXY_TOKEN`.

import { randomUUID } from 'node:crypto';
import { GatewayError, type GatewayErrorOrigin } from './gateway-error';
import { appFailure, failureId, type AppFailure, type AppFailureStage } from './failure';
import { redact, type GatewayProtocol, type ResolvedModel, type ResolvedProvider } from './config';
import { sseEvents } from './sse';
import { compactRequest, COMPACT_TARGET, type CompactionInfo } from './compact';
import { buildGatewayBody, currentAttachmentRefusal, currentUserIndex, isImagePart, type GatewayBody, DEFAULT_TOOL_RESERVE, gatewayRequestBytes, gatewayRequestOutputTokens, modelInputByteBound, parseGatewayTransport, type GatewayTransport, INPUT_FRAMING, KIMI, LocalRequestError, type LocalRequestCounts } from './gateway-messages';
import { gatewayJson, gatewayStream, GatewayResponseError } from './gateway-response';
import { buildGatewayResponsesBody, gatewayResponsesJson, gatewayResponsesStream } from './gateway-responses';
import type { Usage } from './types';
import { localResetTime, parseBalance } from './status-data';
import { creditsWhole } from './credits-format';
import { toolCategory, type Category } from './inference-diagnostics';
import type { ChatRequest, StreamEvent } from './types';

/** Only an early transport failure may be resent; inference may already be running after this. */
export const GATEWAY_FIRST_BYTE_TIMEOUT_MS = 30_000;
/** Headers and first stream byte share this budget, including any early same-key resend. */
export const GATEWAY_STREAM_START_TIMEOUT_MS = 200_000;
export const GATEWAY_IDLE_TIMEOUT_MS = 30_000;
/**
 * Non-stream (JSON) requests only: the Gateway answers a JSON request after the whole generation (jsonThrough
 * reads the upstream body and settles before sending headers), so a 30 s first-byte deadline would cap every
 * Kimi reply at 30 s. Bounded instead by one completion deadline from the request's first send (only a transport
 * failure within its first 30 s is resent, and the resend shares it; see gatewayChat), the same value as the OS proxy's
 * AI_PROXY_COMPLETION_TIMEOUT_MS (worker/src/ai-proxy.ts). The Gateway figures below are cited from the Gateway
 * owner, not verifiable in this repo: a 180 s upstream headers deadline (EZiL AI Gateway src/config.ts
 * DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS) that starts only at its upstream fetch, after the proxy hop and admission;
 * and, when a client leaves, a 20 s drain, after which a call still unanswered becomes upstream_timeout, pending,
 * and disables that model route for everyone. 200 s is the Gateway owner's choice (3 Nov 2026): when the request
 * reaches the Gateway's upstream fetch within 20 s of its first send, counting admission and any resend, the
 * Gateway's own deadline answers first (a 504 with its request id); within 40 s, its deadline still fires during
 * the drain, so abandoning here never pauses a route the Gateway itself would not have paused. Later than that, a
 * reply that would have finished before the Gateway's deadline is abandoned and its route paused. A reply abandoned
 * here may still be charged if the model finished. Streaming uses the same 200 s start budget, then the existing 30 s inter-chunk idle budget.
 */
export const GATEWAY_COMPLETION_TIMEOUT_MS = 200_000;
/** Coupled to the Gateway's default `per_user_concurrency`; shared by all models for an identity. */
export const GATEWAY_MAX_IN_FLIGHT = 2;
const CONCURRENCY_WAIT_BUDGET_MS = 60_000;
const MODELS_TTL_MS = 5 * 60_000;
const SIDE_CALL_TIMEOUT_MS = 5_000;
const MICRO_PER_CREDIT = 1_000_000;

export { GatewayError, type GatewayErrorOrigin } from './gateway-error';

export type GatewayOptions = {
    onDiagnosticTransport?: (value: { clientRequestId?: string; gatewayRequestId?: string; wireBytes: number | null; totalWireBytes: number; offered: Record<Category, number>; attempts: number; replayed: boolean }) => void;
    signal: AbortSignal;
    fetch?: typeof fetch;
    /** Mints the per-turn key; injectable for tests. */
    newIdempotencyKey?: () => string;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
    log?: (line: string) => void;
    /** Called with the built request (no credentials) before it is sent. */
    onRequest?: (url: string, built: ReturnType<typeof buildGatewayBody> | ReturnType<typeof buildGatewayResponsesBody>, idempotencyKey: string) => void;
    /** Called when the request is sent compacted (compact.ts): sizes and counts only. */
    onCompact?: (info: CompactionInfo) => void;
    /** Local activity tied to one actual POST, released before any retry or backoff. */
    onInferenceStart?: () => (() => void) | undefined;
    /** The turn's app-failure records (docs/FEEDBACK-APP-FAILURES-CONTRACT.md): `retrying` before each automatic retry,
     * then `recovered`, `failed` or `cancelled`; nothing for a turn that succeeds first time. Content-free; a throwing
     * observer cannot change the turn. */
    onOutcome?: (record: AppFailure) => void;
    /**
     * Title, summary and progress calls only: all images are replaced with marked notes. Otherwise (the default, fail
     * closed) the request's current images go as images in every built copy, or nothing is sent.
     */
    imagesAsNotes?: boolean;
};

// ── /v1/models limits (cached) and credits ────────────────────────────────────

/** The catalog contract whose per-row fields (availability, capabilities, name) this client reads; any other is the legacy shape. */
export const CATALOG_CONTRACT = 'ezil.gateway.models.v1';
/** Closed in `ezil.gateway.models.v1` (Gateway docs/CATALOG-CONSUMER-CONTRACT.md §2); an unknown value is ignored. */
export const AVAILABILITY_STATES = ['available', 'unavailable', 'unknown'] as const;
export const AVAILABILITY_REASONS = ['model_disabled', 'no_active_pricing', 'gateway_paused', 'no_route', 'route_not_ready', 'not_allowed_for_caller',
    'entitlement_required', 'catalog_unavailable'] as const;
export type GatewayAvailability = { state: typeof AVAILABILITY_STATES[number]; reasons: (typeof AVAILABILITY_REASONS[number])[] };
/** Capability flags a row may carry. Absent means "not established": a catalog-only row gets none of them. */
export type GatewayCapabilities = { tool_calling?: boolean; image_input?: boolean; image_input_mime_types?: readonly string[]; streaming?: boolean; prompt_cache?: boolean };
export type GatewayModel = { id: string; enabled: boolean; max_input_tokens: number; max_output_tokens: number; protocols?: readonly GatewayProtocol[];
    availability?: GatewayAvailability; name?: string; capabilities?: GatewayCapabilities;
    /** v1 optional: the model's total context window in tokens (`context_window_tokens`), and the Gateway's real input
     *  admission bound in UTF-8 JSON bytes + framing (`max_input_bytes`). A malformed value is ignored for that row. */
    context_window_tokens?: number; max_input_bytes?: number;
    /** Derived only from the complete raw reason list; unknown restriction reasons must not be lost. */
    globalPauseOnly?: true };
export type GatewayModels = { transport?: GatewayTransport; killswitch: boolean; pause: 'operations' | 'reconciliation' | null; data: GatewayModel[];
    /** v1 `default_model`: the Gateway's suggested first model for this caller (contract §2 rule 8); absent when null. */
    default_model?: string;
    /** The models the account's OS plan includes (`INCLUDED_MODELS_HEADER`); absent = every model. */
    included?: readonly string[] };
export type GatewayGrant = { remaining_micro: number; live: boolean };
export type GatewayBalance = { state?: string; available_micro: number | string; held_micro: number | string; grants: GatewayGrant[] };

// Only Bearer auth is sent by this transport. Equivalent resolved providers must share admission
// and catalog state; neither their display name nor ignored custom headers change the identity.
function providerIdentity(provider: ResolvedProvider): string {
    return JSON.stringify([provider.baseUrl, provider.apiKey ?? '']);
}

const modelsCache = new Map<string, { baseUrl: ResolvedProvider['baseUrl']; at: number; models: GatewayModels }>();
/**
 * Per base URL + token: the plan's limit at the last verified read, with only the rows of the models it includes. Unlike
 * the catalog it does not expire: a limit that can no longer be re-read stays in force, so a Free account keeps its locks
 * and its default (Flash) and is never offered one its plan refuses. Those rows list the included models only and are
 * never what a request is checked against (a catalog-only model is still sent only after a read that succeeds now).
 * Cleared only by a verified read of a plan with no limit (a 200 catalog without the header: a paid transition) and by
 * a reload.
 */
const accessHints = new Map<string, GatewayModels>();
/**
 * Per base URL + token: the last answered read was the EZiL OS proxy's `os_plan_unavailable` (it holds no fresh plan).
 * Only that proxy sends it; a Gateway, an outage or another error never sets it. A verified catalog clears it, as does a
 * reload. A remembered limit or catalog still decides which rows are listed, never that the plan is confirmed.
 */
const unconfirmedPlans = new Set<string>();
/**
 * Per base URL + token: the `/v1/models` read under way. Every concurrent caller (the picker, a request, the credits
 * panel) shares it, so a cold or failing catalog costs one request at a time, not one per caller.
 */
type ModelsRead = { baseUrl: ResolvedProvider['baseUrl']; read: Promise<GatewayModels | undefined>;
    /** Set when the catalog is forgotten while this read is under way: its answer then changes and returns nothing of its own. */
    stale: boolean };
const modelsReads = new Map<string, ModelsRead>();

/** Refusals that mean the catalog this client listed is out of date (contract §4 freshness): read it again, and re-list. */
export const CATALOG_REFUSALS: readonly string[] = ['killswitch', 'model_disabled', 'model_not_found', 'no_provider_route', 'model_unavailable',
    'no_entitlement', 'model_not_allowed', 'os_model_not_included'];

/**
 * Clear the `/v1/models` cache after availability/limit refusals, and in tests. A refusal or a panel opening never
 * forgets the plan limit (`accessHints`): only a reload (no argument) does.
 */
export function forgetGatewayModels(baseUrl?: string): void {
    // A read already under way answers for before the refusal or reload: it may no longer change the cache or the plan's
    // limit, nor answer with its own catalog (readGatewayModels), and the next caller starts its own.
    for (const [key, pending] of modelsReads) {
        if (baseUrl !== undefined && pending.baseUrl !== baseUrl) continue;
        pending.stale = true;
        modelsReads.delete(key);
    }
    if (baseUrl === undefined) { modelsCache.clear(); accessHints.clear(); unconfirmedPlans.clear(); return; }
    for (const [key, cached] of modelsCache) if (cached.baseUrl === baseUrl) modelsCache.delete(key);
}

function authHeaders(provider: ResolvedProvider): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${provider.apiKey ?? ''}` };
    return headers;
}

async function getJson(provider: ResolvedProvider, path: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<{ status: number; json: unknown; headers: Headers }> {
    const timeout = AbortSignal.timeout(SIDE_CALL_TIMEOUT_MS);
    const response = await doFetch(`${provider.baseUrl}${path}`, {
        headers: authHeaders(provider),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
    });
    const text = await response.text().catch(() => '');
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: response.status, json, headers: response.headers };
}

/**
 * Set by the EZiL OS proxy on every `/models` answer when the account's plan includes only some models (Free: Gemini
 * 3.8 Flash), never by the Gateway (worker/src/ai-proxy.ts AI_INCLUDED_MODELS_HEADER). The proxy refuses any other
 * model itself (`os_model_not_included`); this client lists them locked so a click can offer the upgrade.
 */
export const INCLUDED_MODELS_HEADER = 'x-ezil-os-included-models';

/** The header's aliases, or undefined (every model) when absent or not 1–16 distinct catalog aliases. */
export function parseIncludedModels(value: string | null): readonly string[] | undefined {
    if (value === null) return undefined;
    const aliases = value.split(',');
    return aliases.length <= 16 && new Set(aliases).size === aliases.length && aliases.every(alias => CATALOG_ALIAS.test(alias))
        ? Object.freeze(aliases) : undefined;
}

/** Whether the account's OS plan includes `alias`; an unread catalog or one without a list includes every model. */
export function modelIncluded(catalog: GatewayModels | undefined, alias: string): boolean {
    return !catalog?.included || catalog.included.includes(alias);
}

const KNOWN_PROTOCOLS: readonly GatewayProtocol[] = ['anthropic-messages', 'openai-responses'];
/** The Gateway's own alias rule (src/catalog.ts MODEL_ALIAS); a catalog-only row is listed under this id. */
const CATALOG_ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Shown as plain text in the picker and the status panel: no control or bidirectional-override characters.
const DISPLAY_NAME = /^[^\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]{1,64}$/u;

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function availabilityOf(value: unknown): GatewayAvailability | undefined {
    if (!record(value) || !AVAILABILITY_STATES.includes(value.state as GatewayAvailability['state'])) return undefined;
    const reasons = Array.isArray(value.reasons) ? value.reasons.filter((reason): reason is GatewayAvailability['reasons'][number] =>
        AVAILABILITY_REASONS.includes(reason as GatewayAvailability['reasons'][number])) : [];
    return { state: value.state as GatewayAvailability['state'], reasons: [...new Set(reasons)] };
}

function capabilitiesOf(value: unknown): GatewayCapabilities | undefined {
    if (!record(value)) return undefined;
    const capabilities: GatewayCapabilities = {};
    for (const key of ['tool_calling', 'image_input', 'streaming', 'prompt_cache'] as const) if (typeof value[key] === 'boolean') capabilities[key] = value[key];
    if (Object.hasOwn(value, 'image_input_mime_types')) {
        capabilities.image_input_mime_types = Array.isArray(value.image_input_mime_types)
            && value.image_input_mime_types.includes('image/png') ? ['image/png'] : [];
    }
    return capabilities;
}

/**
 * `GET /v1/models`, reduced to the fields this client reads; everything else in a row (pricing, upstream model) is
 * dropped here. A malformed core field rejects the catalog as before. A new field's unknown or malformed value is
 * ignored for that row, never a reason to distrust the whole catalog. Availability, capabilities and name are read only
 * under `CATALOG_CONTRACT`; capabilities describe the route of the row's first protocol, so they are dropped when that
 * protocol is one this client does not speak.
 */
export function parseGatewayModels(json: unknown): GatewayModels | undefined {
    if (typeof json !== 'object' || json === null || !Array.isArray((json as GatewayModels).data)) return undefined;
    const raw = json as Record<string, unknown>;
    if (raw.data === undefined || !Array.isArray(raw.data) || raw.data.some(entry => typeof entry !== 'object' || entry === null
        || typeof entry.id !== 'string' || typeof entry.enabled !== 'boolean'
        || !Number.isSafeInteger(entry.max_input_tokens) || entry.max_input_tokens <= 0
        || !Number.isSafeInteger(entry.max_output_tokens) || entry.max_output_tokens <= 0
        || (entry.protocols !== undefined && (!Array.isArray(entry.protocols) || entry.protocols.some((protocol: unknown) => typeof protocol !== 'string'))))) return undefined;
    // A protocol this client does not speak is dropped from its row, never a reason to distrust the whole catalog:
    // a row left with no known protocol is selectable by nobody here (gatewayModelAvailable).
    const v1 = raw.contract === CATALOG_CONTRACT;
    const data = (raw.data as Record<string, unknown>[]).map(entry => {
        const row: GatewayModel = { id: entry.id as string, enabled: entry.enabled as boolean,
            max_input_tokens: entry.max_input_tokens as number, max_output_tokens: entry.max_output_tokens as number };
        const protocols = entry.protocols as GatewayProtocol[] | undefined;
        if (protocols !== undefined) row.protocols = protocols.filter(protocol => KNOWN_PROTOCOLS.includes(protocol));
        if (!v1) return row;
        // New optional caps (contract §freshness): an unknown or malformed value is ignored for that row, never a
        // reason to distrust the whole catalog, so a legacy or malformed field leaves today's behaviour unchanged.
        if (Number.isSafeInteger(entry.context_window_tokens) && (entry.context_window_tokens as number) > 0) row.context_window_tokens = entry.context_window_tokens as number;
        if (Number.isSafeInteger(entry.max_input_bytes) && (entry.max_input_bytes as number) > 0) row.max_input_bytes = entry.max_input_bytes as number;
        const availability = availabilityOf(entry.availability);
        if (availability) row.availability = availability;
        if (record(entry.availability) && entry.availability.state === 'unavailable' && Array.isArray(entry.availability.reasons)
            && entry.availability.reasons.length === 1 && entry.availability.reasons[0] === 'gateway_paused') row.globalPauseOnly = true;
        if (typeof entry.name === 'string' && DISPLAY_NAME.test(entry.name.trim())) row.name = entry.name.trim();
        const capabilities = capabilitiesOf(entry.capabilities);
        if (capabilities && protocols?.length && KNOWN_PROTOCOLS.includes(protocols[0]!)) row.capabilities = capabilities;
        return row;
    });
    const models: GatewayModels = { killswitch: raw.killswitch === true, pause: raw.pause === 'operations' || raw.pause === 'reconciliation' ? raw.pause : null, data };
    const transport = parseGatewayTransport(raw.transport);
    if (transport) models.transport = transport;
    if (v1 && typeof raw.default_model === 'string' && CATALOG_ALIAS.test(raw.default_model)) models.default_model = raw.default_model;
    return models;
}

/** A global pause changes admission, not model identity. Other unavailable reasons still hide the row. */
function pausedCatalogRow(entry: GatewayModel | undefined, catalog: GatewayModels | undefined): boolean {
    return catalog?.killswitch === true && entry?.enabled === true && entry.globalPauseOnly === true
        && entry.availability?.state === 'unavailable';
}

/** Picker-only availability. Requests still use `gatewayModelAvailable` and the normal pause guard. */
export function gatewayModelListed(model: ResolvedModel, catalog: GatewayModels | undefined): boolean {
    const entry = catalog?.data.find(entry => entry.id === model.model);
    if (model.provider.type !== 'ezil-gateway' || !pausedCatalogRow(entry, catalog)) return gatewayModelAvailable(model, catalog);
    const protocol = model.gatewayProtocol ?? 'anthropic-messages';
    return entry?.protocols?.includes(protocol) === true;
}

/** Legacy catalogs imply Messages only. Responses requires an explicit, enabled catalog route. */
export function gatewayModelAvailable(model: ResolvedModel, catalog: GatewayModels | undefined): boolean {
    if (model.provider.type !== 'ezil-gateway') return true;
    const entry = catalog?.data.find(entry => entry.id === model.model);
    if (entry?.enabled === false || entry?.availability?.state === 'unavailable') return false;
    const protocol = model.gatewayProtocol ?? 'anthropic-messages';
    if (protocol === 'openai-responses') return !catalog?.killswitch && entry?.enabled === true && entry.protocols?.includes(protocol) === true;
    return entry?.protocols === undefined || entry.protocols.includes(protocol);
}

/** The smaller of two optional caps; a configured value and a catalog value, min so the catalog can only tighten.
 *  Undefined only when both are. */
const minDefined = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);

/**
 * Apply validated catalog caps and capabilities without mutating config; callers still apply wire clamps/reserves.
 * The catalog can only take a capability away: a row saying `streaming: false` sends JSON from the first request.
 * Image input is the exception that must be proven, not just not denied: the config opts the model in, and the row of
 * a catalog read now says `image_input: true` for a Messages route. Without that row (unread, legacy, absent) it is off.
 * `context_window_tokens` and `max_input_bytes` are read here too (min with any configured value).
 */
function offersPng(entry: GatewayModel, protocol: GatewayProtocol): boolean {
    return protocol === 'anthropic-messages' && entry.protocols?.[0] === protocol
        && entry.capabilities?.image_input === true && entry.capabilities.image_input_mime_types?.includes('image/png') !== false;
}

export function withGatewayModelLimits(model: ResolvedModel, catalog: GatewayModels | undefined): ResolvedModel {
    if (model.provider.type !== 'ezil-gateway') return model;
    const entry = catalog?.data.find(entry => entry.id === model.model);
    if (!entry) return model.capabilities.imageInput ? { ...model, capabilities: { ...model.capabilities, imageInput: false } } : model;
    const capabilities = entry.capabilities;
    // A row that no longer says prompt_cache: true takes the catalog-granted markers away (route moved off Claude).
    const { gatewayPromptCache, ...rest } = model;
    const cache = gatewayPromptCache && capabilities?.prompt_cache !== true ? { cache: { ...model.cache, enabled: false } } : {};
    const keep = gatewayPromptCache && capabilities?.prompt_cache === true ? { gatewayPromptCache } : {};
    return { ...rest, ...keep, ...cache, maxInputTokens: Math.min(model.maxInputTokens, entry.max_input_tokens),
        contextWindowTokens: minDefined(model.contextWindowTokens, entry.context_window_tokens),
        maxInputBytes: minDefined(model.maxInputBytes, entry.max_input_bytes),
        maxOutputTokens: Math.min(model.maxOutputTokens, entry.max_output_tokens),
        gatewayMaxRequestBytes: catalog?.transport?.max_request_bytes[model.gatewayProtocol === 'openai-responses' ? '/v1/responses' : '/v1/messages'],
        capabilities: { toolCalling: capabilities?.tool_calling === false ? false : model.capabilities.toolCalling,
            imageInput: model.capabilities.imageInput && offersPng(entry, model.gatewayProtocol ?? 'anthropic-messages') },
        stream: capabilities?.streaming === false ? false : model.stream };
}

/**
 * Contract §2 rules 1 and 7: available for this caller, over the row's first protocol this client speaks. That is the
 * route its capabilities describe (when its first protocol is one this client does not speak, it has none).
 */
function selectableProtocol(entry: GatewayModel, catalog?: GatewayModels, listing = false): GatewayProtocol | undefined {
    if (entry.enabled !== true || (entry.availability?.state !== 'available' && !(listing && pausedCatalogRow(entry, catalog)))) return undefined;
    return entry.protocols?.[0];
}

/**
 * The picker id of a catalog-only model: `<provider config name>/<alias>`. Neither part can contain `/` (config
 * ID_PATTERN, CATALOG_ALIAS), so the id names exactly one configured provider (one account) and can never equal a
 * configured model's id. The alias alone is what is sent upstream.
 */
export function catalogModelId(provider: Pick<ResolvedProvider, 'name'>, alias: string): string {
    return `${provider.name}/${alias}`;
}

/** The provider name and alias in a catalog-only picker id, or undefined for anything else (a configured id). */
export function parseCatalogModelId(id: string): { providerName: string; alias: string } | undefined {
    const parts = id.split('/');
    return parts.length === 2 && parts[0] && CATALOG_ALIAS.test(parts[1]!) ? { providerName: parts[0], alias: parts[1]! } : undefined;
}

/**
 * The models a Gateway catalog adds to the configured ones (founder request 920): each row the Gateway marks
 * `available` for this caller over a protocol this client speaks, listed under `catalogModelId`. A model configured
 * on the same provider with the same alias wins; another provider's configuration never hides this account's row.
 * A catalog without `availability` adds nothing. Nothing the row does not say is assumed: tool calling, image input
 * and streaming stay off unless its capabilities turn them on. Discovered models take PNG only when the provider opts
 * into catalog image capabilities. Caps are the row's own. `listing` also preserves rows whose only unavailable reason is the active global pause;
 * that exception never changes request admission.
 */
export function gatewayCatalogModels(provider: ResolvedProvider, catalog: GatewayModels | undefined, configured: readonly ResolvedModel[], listing = false): ResolvedModel[] {
    if (provider.type !== 'ezil-gateway' || !catalog) return [];
    const taken = new Set(configured.filter(model => model.provider.type === 'ezil-gateway' && model.providerName === provider.name).map(model => model.model.toLowerCase()));
    const models: ResolvedModel[] = [];
    for (const entry of catalog.data) {
        const protocol = selectableProtocol(entry, catalog, listing);
        if (!protocol || !CATALOG_ALIAS.test(entry.id) || taken.has(entry.id)) continue;
        taken.add(entry.id);
        models.push({
            id: catalogModelId(provider, entry.id), name: entry.name ?? entry.id, providerName: provider.name, provider, model: entry.id,
            ...protocol === 'openai-responses' ? { gatewayProtocol: protocol } : {},
            family: entry.id, version: '1',
            gatewayMaxRequestBytes: catalog.transport?.max_request_bytes[protocol === 'openai-responses' ? '/v1/responses' : '/v1/messages'],
            maxInputTokens: entry.max_input_tokens, maxOutputTokens: Math.max(16, Math.min(16_384, entry.max_output_tokens)),
            ...(entry.context_window_tokens !== undefined ? { contextWindowTokens: entry.context_window_tokens } : {}),
            ...(entry.max_input_bytes !== undefined ? { maxInputBytes: entry.max_input_bytes } : {}),
            capabilities: { toolCalling: entry.capabilities?.tool_calling === true,
                imageInput: provider.catalogImageInput === true && offersPng(entry, protocol) },
            // Cache markers only where the Gateway says its serving route carries them (native Anthropic, Bedrock InvokeModel
            // Claude); its validator accepts ttl 5m only.
            ...entry.capabilities?.prompt_cache === true ? { gatewayPromptCache: true as const } : {},
            cache: { enabled: entry.capabilities?.prompt_cache === true, ttl: '5m' }, default: false, roles: [], forcedToolChoice: false,
            stream: entry.capabilities?.streaming === true && entry.id !== KIMI, toolReserve: DEFAULT_TOOL_RESERVE,
        });
    }
    return models;
}

/**
 * The Gateway's suggested first model (contract §2 rule 8, `default_model`) as the provider's declared default, in place
 * of the configured one, only when this read of the catalog shows it usable for an Agent session: its row is enabled,
 * `available` for this caller, over a protocol this client speaks, with tool calling, and the model is listed here
 * (configured on that provider, or a catalog-only row). Otherwise the list is returned unchanged: the configured
 * default stays. VS Code applies a declared default only while the user has not picked a model, so a pick still wins.
 */
export function withCatalogDefault(models: readonly ResolvedModel[], catalogs: ReadonlyMap<ResolvedProvider, GatewayModels | undefined>): ResolvedModel[] {
    for (const [provider, catalog] of catalogs) {
        const alias = catalog?.default_model;
        const entry = alias ? catalog.data.find(row => row.id === alias) : undefined;
        if (!entry || !selectableProtocol(entry) || entry.capabilities?.tool_calling !== true) continue;
        const pick = models.find(model => model.provider === provider && model.model.toLowerCase() === alias && model.capabilities.toolCalling);
        if (pick) return models.map(model => model.default === (model === pick) ? model : { ...model, default: model === pick });
    }
    return [...models];
}

/**
 * The account's OS plan (`included`, Free: Gemini 3.8 Flash only): each other model of that provider stays listed but
 * locked, so choosing it can offer the upgrade, and it is never the default, never selectable and never sent. A locked
 * default is dropped here; `withDefaultModel` then chooses among the unlocked. A catalog never read locks nothing; the
 * proxy decides.
 */
export function withPlanLocks(models: readonly ResolvedModel[], catalogs: ReadonlyMap<ResolvedProvider, GatewayModels | undefined>): ResolvedModel[] {
    return models.map(model => model.provider.type !== 'ezil-gateway' || modelIncluded(catalogs.get(model.provider), model.model) ? model
        : { ...model, locked: true, default: false });
}

/**
 * A provider whose plan is unconfirmed (`gatewayPlanUnconfirmed`): its models stay listed (the config, and the rows a
 * remembered limit or catalog lists), but none is selectable or the default until a verified read. Choosing one re-reads
 * the plan (lockedModelChosen); it never offers an upgrade or sends anything.
 */
export function withUnconfirmedPlan(models: readonly ResolvedModel[], unconfirmed: ReadonlySet<ResolvedProvider>): ResolvedModel[] {
    return models.map(model => model.provider.type === 'ezil-gateway' && unconfirmed.has(model.provider)
        ? { ...model, locked: true, unconfirmed: true, default: false } : model);
}

/** The model a new or unset chat starts on, on every plan, while it is available (founder decision 2026-11-09). */
export const PREFERRED_DEFAULT_MODEL = 'gemini-3.8-flash';

/**
 * The declared default, after the plan's locks. VS Code applies it only while nothing is picked, so an entitled user's
 * saved pick stays. In order:
 *   - the preferred model (Gemini 3.8 Flash) when it is listed, unlocked and calls tools, on every plan;
 *   - else the default already chosen (the Gateway's suggestion, else the configured one: a paid plan's fallback), when
 *     unlocked and tool-calling;
 *   - else the first model the plan includes that is listed and calls tools;
 *   - else none: a plan that includes only some models never starts on another, nor on an unavailable one.
 * A default the user configured on another (non-Gateway) provider is left alone.
 */
export function withDefaultModel(models: readonly ResolvedModel[], catalogs: ReadonlyMap<ResolvedProvider, GatewayModels | undefined>): ResolvedModel[] {
    const usable = (model: ResolvedModel) => model.provider.type === 'ezil-gateway' && !model.locked && !!model.capabilities.toolCalling;
    const current = models.find(model => model.default);
    if (current && current.provider.type !== 'ezil-gateway') return [...models];
    let pick = models.find(model => usable(model) && model.model.toLowerCase() === PREFERRED_DEFAULT_MODEL)
        ?? (current && usable(current) ? current : undefined);
    for (const [provider, catalog] of catalogs) {
        for (const alias of catalog?.included ?? []) pick ??= models.find(model => model.provider === provider && usable(model) && model.model.toLowerCase() === alias);
    }
    return models.map(model => model.default === (model === pick) ? model : { ...model, default: model === pick });
}

/** The display names of the models the plan includes, for refusal copy ("Gemini 3.8 Flash"). */
export function includedModelNames(catalog: GatewayModels | undefined): string {
    const names = (catalog?.included ?? []).map(alias => catalog?.data.find(row => row.id === alias)?.name ?? alias);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0] ?? 'an included model';
}

/**
 * `GET /v1/models`, cached for five minutes per base URL + auth context. `undefined` when it cannot be read. One read at
 * a time per base URL + auth context (`modelsReads`): a caller's signal ends only its own wait, never the shared read.
 */
export async function gatewayModels(provider: ResolvedProvider, doFetch: typeof fetch, now: number = Date.now(), signal?: AbortSignal,
    /** Read now even within the five minutes (a panel opening); a failed read keeps the last catalog. */ fresh = false): Promise<GatewayModels | undefined> {
    const key = providerIdentity(provider);
    const cached = modelsCache.get(key);
    if (!fresh && cached && now - cached.at < MODELS_TTL_MS) return cached.models;
    if (signal?.aborted) return undefined;
    let pending = modelsReads.get(key);
    if (!pending) {
        const entry: ModelsRead = pending = { baseUrl: provider.baseUrl, read: Promise.resolve(undefined), stale: false };
        entry.read = readGatewayModels(provider, key, doFetch, now, entry)
            .finally(() => { if (modelsReads.get(key) === entry) modelsReads.delete(key); });
        modelsReads.set(key, entry);
    }
    if (!signal) return pending.read;
    const read = pending.read;
    return new Promise(resolve => {
        const onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        void read.then(resolve).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

async function readGatewayModels(provider: ResolvedProvider, key: string, doFetch: typeof fetch, now: number, entry: ModelsRead): Promise<GatewayModels | undefined> {
    try {
        const { status, json, headers } = await getJson(provider, '/models', doFetch);
        // Forgotten meanwhile: only what was read since then (a later read's catalog, or none) answers.
        if (entry.stale) return modelsCache.get(key)?.models;
        const models = status === 200 ? parseGatewayModels(json) : undefined;
        if (models) unconfirmedPlans.delete(key);
        // Unknown now: the last catalog is not what anything goes by, only the remembered limit (accessHints) lists.
        else if (status === 503 && proxyPlanUnavailable(json)) { unconfirmedPlans.add(key); modelsCache.delete(key); }
        const header = headers.get(INCLUDED_MODELS_HEADER);
        const included = parseIncludedModels(header);
        if (models && included) {
            models.included = included;
            accessHints.set(key, { killswitch: models.killswitch, pause: models.pause, data: models.data.filter(row => included.includes(row.id)), included });
        }
        // No header on a verified catalog: the proxy names no limit (a paid plan). A header that cannot be read is not
        // that: the last verified limit stays in force.
        else if (models && header === null) accessHints.delete(key);
        else if (models && accessHints.has(key)) models.included = accessHints.get(key)!.included;
        if (models) modelsCache.set(key, { baseUrl: provider.baseUrl, at: now, models });
        return models;
    } catch {
        return undefined;
    }
}

/**
 * How old a `/v1/models` read may be, at the moment the editor emits its catalog, to count as evidence of what the Gateway
 * allows this account. This is the editor's own policy. OS separately treats a catalog as fresh for 45 s after IT receives it
 * (control-store CATALOG_FRESH_MS) and the MCP accepts OS's reading for 60 s; the two are different clocks, and the time in
 * transit between emission and receipt is not bounded by either.
 */
export const ACCOUNT_EVIDENCE_MAX_AGE_MS = 15_000;

/**
 * This token's `/v1/models` read no older than `maxAgeMs`: the cached one when it is that fresh, otherwise a new read.
 * A failed read is `undefined`, never the older catalog (unlike `knownGatewayModels`, which keeps listing rows): it is
 * evidence of what the Gateway allows THIS account now, so stale or missing evidence is no evidence.
 */
export async function freshGatewayModels(provider: ResolvedProvider, doFetch: typeof fetch, now: number = Date.now(),
    maxAgeMs: number = ACCOUNT_EVIDENCE_MAX_AGE_MS): Promise<{ at: number; models: GatewayModels } | undefined> {
    const cached = modelsCache.get(providerIdentity(provider));
    if (cached && now >= cached.at && now - cached.at <= maxAgeMs) return { at: cached.at, models: cached.models };
    const models = await gatewayModels(provider, doFetch, now, undefined, true);
    // The shared read may have begun before this caller joined it. Only the cache entry for
    // this exact result carries its real start time; missing/replaced evidence fails closed.
    const observed = modelsCache.get(providerIdentity(provider));
    return models && observed?.models === models ? { at: observed.at, models } : undefined;
}

/**
 * The Gateway says this account may use `alias` right now: its exact row is enabled and `available` under the catalog
 * contract (a legacy row carries no availability, so it says nothing), with no killswitch or pause.
 */
export function availableForAccount(catalog: GatewayModels, alias: string): boolean {
    if (catalog.killswitch || catalog.pause !== null) return false;
    const entry = catalog.data.find(row => row.id === alias);
    return entry?.enabled === true && entry.availability?.state === 'available';
}

/**
 * Of the picker ids `ids`, those the Gateway allows THIS account to use, on fresh evidence from each provider's own token.
 * A configured id names its row by its upstream alias (`model`); a catalog-only id is `<provider>/<alias>`. An id served
 * by any other provider type (a static, directly configured model) never has Gateway evidence, so it is never included.
 *
 * Freshness is judged against the clock at EVERY decision, not once at the start: a provider read can be slow and several
 * are made one after another. Each cache-or-read choice uses the time it is made, evidence that has aged out while the
 * others were read is read again, and when the set is emitted anything whose read began more than
 * `ACCOUNT_EVIDENCE_MAX_AGE_MS` ago (or whose clock ran backwards) is dropped: a slow collection fails closed.
 * Each read is stamped with the time it BEGAN, so its age is an upper bound. `now` is a fixed instant (tests) or a clock.
 * This bounds the age at emission only: the time the sync then spends in transit to OS is not counted here.
 */
export async function accountAvailableIds(models: readonly ResolvedModel[], ids: readonly string[], doFetch: typeof fetch,
    now: number | (() => number) = Date.now): Promise<Set<string>> {
    const clock = typeof now === 'function' ? now : () => now;
    type Evidence = { at: number; models: GatewayModels } | undefined;
    const evidence = new Map<string, Promise<Evidence>>();
    const read = async (provider: ResolvedProvider): Promise<Evidence> => {
        const key = providerIdentity(provider);
        const earlier = evidence.get(key);
        const value = earlier ? await earlier : undefined;
        // A read that failed stays failed for this build; one that has since aged out is read again.
        if (earlier && (!value || (clock() >= value.at && clock() - value.at <= ACCOUNT_EVIDENCE_MAX_AGE_MS))) return value;
        const next = freshGatewayModels(provider, doFetch, clock()).catch(() => undefined);
        evidence.set(key, next);
        return next;
    };
    const candidates = new Map<string, number>();
    for (const id of ids) {
        const configured = models.find(model => model.id === id);
        const catalogOnly = configured ? undefined : parseCatalogModelId(id);
        const provider = configured ? configured.provider
            : catalogOnly && models.find(model => model.provider.type === 'ezil-gateway' && model.providerName === catalogOnly.providerName)?.provider;
        const alias = configured ? configured.model : catalogOnly?.alias;
        if (!provider || provider.type !== 'ezil-gateway' || !alias) continue;
        const seen = await read(provider);
        if (seen && availableForAccount(seen.models, alias)) candidates.set(id, seen.at);
    }
    const emitted = clock();
    const allowed = new Set<string>();
    for (const [id, at] of candidates) if (emitted >= at && emitted - at <= ACCOUNT_EVIDENCE_MAX_AGE_MS) allowed.add(id);
    return allowed;
}

/** How long a catalog that can no longer be read still lists the rows it had (only for its own base URL + token). */
export const CATALOG_STALE_MS = 30 * 60_000;

/**
 * The last catalog read for this base URL + token, up to `CATALOG_STALE_MS` old, without a request. A failed read is
 * "unknown", never "unavailable": the rows already listed stay listed (contract §4: listing only), but a catalog-only
 * model is never sent on it unchecked; configured models still go and the request decides. Cleared, like the cache,
 * after an availability or limit refusal; never shared with another token.
 */
export function knownGatewayModels(provider: ResolvedProvider, now: number = Date.now()): GatewayModels | undefined {
    const cached = modelsCache.get(providerIdentity(provider));
    return cached && now - cached.at < CATALOG_STALE_MS ? cached.models : undefined;
}

/**
 * What the account's plan is known to include: the catalog `knownGatewayModels` still holds, else the last verified
 * limit with the rows of the models it includes (`accessHints`). The picker's list, its locks and its default read this;
 * a request's availability check never does.
 */
export function knownGatewayPlan(provider: ResolvedProvider, now: number = Date.now()): GatewayModels | undefined {
    const known = knownGatewayModels(provider, now);
    if (known) return known;
    return accessHints.get(providerIdentity(provider));
}

/** The EZiL OS proxy's own answer while it holds no fresh plan (worker/src/ai-proxy.ts). */
function proxyPlanUnavailable(json: unknown): boolean {
    const error = typeof json === 'object' && json !== null ? (json as { error?: unknown }).error : undefined;
    return typeof error === 'object' && error !== null
        && (error as Record<string, unknown>).code === 'os_plan_unavailable' && (error as Record<string, unknown>).source === 'ezil-os-proxy';
}

/**
 * The proxy's latest word on this account's plan is that it is unknown: no model of it may be offered, sent or turned
 * into an upgrade, whatever an earlier read (`knownGatewayPlan`) still lists, until a verified read.
 */
export function gatewayPlanUnconfirmed(provider: ResolvedProvider): boolean {
    return unconfirmedPlans.has(providerIdentity(provider));
}

/**
 * The proxy refused a request as `os_plan_unavailable`: this base URL + token is unconfirmed, as after such a `/models`
 * read. Its catalog, and a read already under way (it answers for before), no longer count; its remembered limit stays.
 */
export function markGatewayPlanUnconfirmed(provider: ResolvedProvider): void {
    const key = providerIdentity(provider);
    unconfirmedPlans.add(key);
    modelsCache.delete(key);
    const pending = modelsReads.get(key);
    if (pending) { pending.stale = true; modelsReads.delete(key); }
}

export async function gatewayBalance(provider: ResolvedProvider, doFetch: typeof fetch, signal?: AbortSignal): Promise<GatewayBalance | undefined> {
    try {
        const { status, json } = await getJson(provider, '/me/balance', doFetch, signal);
        if (status !== 200 || typeof json !== 'object' || json === null) return undefined;
        const raw = json as Record<string, unknown>;
        const balance = parseBalance(raw);
        if (!balance || !Array.isArray(raw.grants)
            || raw.grants.some(grant => typeof grant !== 'object' || grant === null || typeof grant.live !== 'boolean')) return undefined;
        return { ...balance, grants: raw.grants as GatewayGrant[] };
    } catch {
        return undefined;
    }
}

export type CreditState =
    | 'unknown'
    | 'paused_reconciliation' | 'paused_operations' | 'model_disabled'
    | 'used' | 'expired' | 'not_included' | 'held' | 'ok';

export const CREDIT_STATE_TEXT: Record<CreditState, string> = {
    unknown: 'AI credit balance is unavailable.',
    paused_reconciliation: 'AI is paused while usage is being reconciled. Your credits are safe.',
    paused_operations: 'AI is temporarily unavailable. Your credits are safe.',
    model_disabled: 'This model is not available right now.',
    used: 'You have used your included AI credits.',
    expired: 'Your AI credits have expired.',
    not_included: 'AI credits are not included for this account.',
    held: 'Your credits are held by requests in progress or being settled.',
    ok: 'AI credits available.',
};

/** Contract §7 "Credit UX states", evaluated top to bottom. Either input may be unknown. */
export function creditState(models: GatewayModels | undefined, balance: GatewayBalance | undefined, alias: string): { state: CreditState; text: string; credits?: number } {
    // Exact strings drive display. Legacy numeric convenience is returned only when safely representable.
    const pick = (state: CreditState, micro?: number | string) => ({ state, text: state === 'ok' && micro !== undefined ? `AI credits: ${creditsWhole(micro)} remaining` : CREDIT_STATE_TEXT[state],
        ...(micro === undefined || BigInt(micro) > BigInt(Number.MAX_SAFE_INTEGER) ? {} : { credits: Number(micro) / MICRO_PER_CREDIT }) });
    if (models?.killswitch) return pick(models.pause === 'reconciliation' ? 'paused_reconciliation' : 'paused_operations');
    if (models && models.data.find(entry => entry.id === alias)?.enabled === false) return pick('model_disabled');
    if (!balance) return pick('unknown');
    if (BigInt(balance.available_micro) === 0n && BigInt(balance.held_micro) === 0n) {
        if (balance.grants.some(grant => grant.live)) return pick('used');
        return pick(balance.grants.length ? 'expired' : 'not_included');
    }
    if (BigInt(balance.available_micro) === 0n && BigInt(balance.held_micro) > 0n) return pick('held');
    return pick('ok', balance.available_micro);
}

// ── error mapping (by error.code, never by message; contract §8) ─────────────

type ErrorBody = { code?: string; message?: string; request_id?: string; reason?: string; pause?: string; param?: string;
    no_live_grant?: boolean; available_micro?: number; hold_micro?: number | string; floor_hold_micro?: number; max_affordable_output_tokens?: number | null;
    input_bound_tokens?: number; max_input_tokens?: number; status?: string; source?: string;
    /** window_budget_reached: decimal strings, and the reset (null when no window has started). */
    budget_micro?: unknown; used_micro?: unknown; resets_at?: unknown };

/** A micro-credit amount sent as a decimal string or a safe integer, or undefined. */
function microValue(value: unknown): number | undefined {
    if (typeof value === 'string' && /^\d{1,15}$/.test(value)) return Number(value);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Who wrote an HTTP refusal. The OS proxy marks its own bodies `source: "ezil-os-proxy"` and uses `os_` codes
 * (worker/src/ai-proxy.ts proxyError). It relays Gateway refusals rebuilt from an allow-list that never copies
 * `source` and never admits an `os_` code (safeGatewayError). A body without a code came from neither.
 */
export function errorOrigin(body: ErrorBody): GatewayErrorOrigin {
    if (body.source === 'ezil-os-proxy' || (typeof body.code === 'string' && body.code.startsWith('os_'))) return 'os_proxy';
    return typeof body.code === 'string' ? 'gateway' : 'transport';
}

/** What helps once the earlier conversation is compacted: a smaller current request, or a model with a larger limit. */
const SHORTEN = 'Shorten your last message or its attachments, or pick a model with a larger input limit';
const NOTHING_CHARGED = `and the conversation is kept. ${SHORTEN}`;

export function parseErrorBody(text: string): ErrorBody {
    try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === 'object' && parsed.error !== null) return parsed.error as ErrorBody;
    } catch { /* not JSON (an edge error page) */ }
    return {};
}

export function retryDelay(value: string | null, fallback = 5, now = Date.now()): number {
    const seconds = value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value ? (Date.parse(value) - now) / 1000 : fallback;
    return Math.min(60, Math.max(0, Number.isFinite(seconds) ? seconds : fallback));
}

export function describeGatewayError(alias: string, status: number, retryAfter: string | null, body: ErrorBody, headerRequestId: string | null,
    balance?: GatewayBalance, now = Date.now()): GatewayError {
    const requestId = body.request_id ?? headerRequestId ?? undefined;
    const ref = requestId ? ` (request ${requestId})` : '';
    const code = body.code;
    const origin = errorOrigin(body);
    const make = (message: string) => new GatewayError(`${origin === 'os_proxy' ? 'EZiL OS' : 'EZiL AI'}: ${message}${ref}`, status, code, requestId, retryDelay(retryAfter), origin);
    const tooLarge = () => {
        if (origin === 'os_proxy') return make(`This request is larger than the 160 KiB EZiL OS forwards. Nothing was sent to EZiL AI or charged, ${NOTHING_CHARGED}`);
        if (origin === 'transport') return make(`This request was refused as too large (HTTP ${status}) before any model ran, so it was not charged, ${NOTHING_CHARGED}`);
        const bound = Number.isSafeInteger(body.input_bound_tokens) && Number.isSafeInteger(body.max_input_tokens)
            ? ` (input bound ${body.input_bound_tokens} > ${body.max_input_tokens} tokens)` : '';
        return make(`This conversation is too large for ${alias}${bound}. EZiL AI refused it before the model ran, so it was not charged, ${NOTHING_CHARGED}`);
    };
    if (body.reason === 'no_ezil_role' || code === 'no_ezil_role') return make('Your EZiL account has no AI access yet');
    switch (code) {
        case 'window_budget_reached': {
            // A credit window is a plan allowance apart from the wallet (the Gateway's docs/credit-window.md): buying
            // credits or changing plan does not lift it today. A request larger than the whole window never fits, so
            // waiting is no answer there: its hold exceeds the budget, or no window has started (resets_at null).
            const budget = microValue(body.budget_micro), used = microValue(body.used_micro), hold = microValue(body.hold_micro);
            const oversized = body.resets_at === null || (budget !== undefined && hold !== undefined && hold > budget);
            // This is a reset deadline, not a retry delay: never cap it to the transport's 60 seconds.
            const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : retryAfter ? (Date.parse(retryAfter) - now) / 1000 : NaN;
            const named = typeof body.resets_at === 'string' ? Date.parse(body.resets_at) : NaN;
            const at = oversized ? NaN : Number.isFinite(named) ? named : now + delay * 1000;
            const reset = Number.isFinite(at) && at >= now ? new Date(at) : undefined;
            const seconds = Number.isFinite(delay) ? Math.max(0, Math.ceil(delay)) : undefined;
            const left = budget !== undefined && used !== undefined ? Math.max(0, budget - used) : undefined;
            const head = oversized ? 'This request needs more EZiL AI credits than this window allows, so waiting will not make it fit.'
                : `This window's EZiL AI credits are used up. ${reset ? `Resets at ${localResetTime(reset)} (local time).` : 'Check EZiL AI status for the reset time.'}`;
            const guide = oversized || (left ?? 0) > 0
                ? ` A new chat or a smaller model uses fewer credits${!oversized && left !== undefined && left >= MICRO_PER_CREDIT ? `; ${creditsWhole(left)} credits are left in this window` : ''}.` : '';
            return new GatewayError(`EZiL AI: ${head} Buying credits or changing plan does not lift this window right now.${guide}${ref}`,
                status, code, requestId, seconds, origin, undefined, reset?.toISOString());
        }
        case 'insufficient_credits': case 'no_live_grant': {
            if (body.no_live_grant || code === 'no_live_grant') return make('You have no AI credits left. Add credits to continue.');
            const available = body.available_micro ?? balance?.available_micro;
            // Whole and floored: the balance is never shown as more than it is (the hold below is a requirement, so it keeps toFixed).
            const credits = (typeof available === 'number' && Number.isSafeInteger(available) && available >= 0)
                || (typeof available === 'string' && /^[0-9]+$/.test(available)) ? creditsWhole(available!) : 'Not measured';
            const state = typeof body.hold_micro === 'number' && Number.isFinite(body.hold_micro)
                && typeof available === 'number' && Number.isFinite(available) && body.hold_micro > available
                ? `This request needs up to ${(body.hold_micro / MICRO_PER_CREDIT).toFixed(2)} credits, and you have ${credits}.`
                : `Not enough AI credits for this request. Available credits: ${credits}.`;
            const shorter = typeof body.max_affordable_output_tokens === 'number' && Number.isFinite(body.max_affordable_output_tokens) && body.max_affordable_output_tokens > 0
                ? ' A shorter reply would fit; try again or reduce the conversation.' : '';
            return make(`${state} Add credits, or start a new chat or pick a smaller model to use less.${shorter}`);
        }
        // The OS app delivers a session only for accounts with an EZiL AI role (ai-credential.ts), so a missing
        // session means either no AI access on this account or no delivered sign-in yet: say both.
        case 'os_session_missing': return make('EZiL AI is not available here yet: this account has no EZiL AI access, or this computer has not received your sign-in. Reopen Code to retry');
        case 'os_session_expired': case 'access_token_expired': return make('Your OS sign-in has expired. Reopen Code or sign in again');
        case 'os_proxy_unauthorized': return make('This computer’s AI connection was refused. Restart the computer to reconnect');
        case 'unauthorized':
            if (body.reason === 'token_expired' || body.reason === 'expired') return make('Your AI sign-in has expired. Reopen Code or sign in again');
            if (body.reason === 'wrong_issuer') return make('EZiL AI does not accept this account’s sign-in (this OS environment is not connected to EZiL AI)');
            if (body.reason === 'bad_signature') return make('EZiL AI could not verify this account’s sign-in signature. Contact your administrator');
            return make('EZiL AI refused this account’s sign-in. Contact your administrator');
        case 'os_credits_pending': return make('Your AI credits are being confirmed. Please try again shortly');
        case 'os_ai_unavailable': return make('Could not reach EZiL AI. Retry the request');
        case 'os_completion_timeout': return make(`No complete reply from EZiL AI within ${GATEWAY_COMPLETION_TIMEOUT_MS / 1000} seconds, so EZiL OS stopped waiting. `
            + 'The request may still be charged if the model finished, never more than EZiL AI settles for it. You can retry or switch to a streaming model');
        case 'not_a_member': case 'role_mismatch': case 'forbidden': return make('Your EZiL account does not have AI membership');
        case 'account_suspended': case 'suspended': return make('AI access is suspended for your EZiL account');
        case 'input_too_large': case 'body_too_large': return tooLarge();
        case 'unsupported_bedrock_converse_request': case 'unsupported_gemini_request': case 'unsupported_parameter': case 'invalid_request':
        case 'max_output_tokens_invalid': case 'idempotency_conflict': case 'idempotency_key_required':
            return make(`Internal EZiL Models bug (${code}); please report it`);
        case 'killswitch': return make(body.pause === 'reconciliation' ? 'AI is paused while usage is reconciled' : 'AI is paused by operations');
        case 'paused': case 'pause': case 'global_cap_reached': return make('AI is temporarily paused');
        case 'no_provider_route': case 'model_disabled': case 'model_not_found': case 'model_unavailable': return make('This model is temporarily unavailable');
        // Caller-scoped (catalog reasons entitlement_required and not_allowed_for_caller): neither is about credits.
        case 'no_entitlement': return make('AI access is not included for this account: it needs an active plan');
        case 'model_not_allowed': return make('This model is not included for your access. Pick another model');
        // The OS proxy's plan list (Free: Gemini 3.8 Flash only), refused before the Gateway.
        case 'os_model_not_included': return make(`${alias} is not included in your plan. Nothing was sent or charged. `
            + 'Pick an included model, or upgrade in Settings → Billing');
        case 'os_invalid_request': return make(`Internal EZiL Models bug (${code}); please report it`);
        // The proxy has no fresh answer about the plan yet (the computer's sign-in refreshes it each minute): temporary.
        case 'os_plan_unavailable': return make('EZiL OS could not confirm which models your plan includes yet. Nothing was sent or charged. Try again in a minute');
        case 'upstream_timeout': return make('The model provider did not answer in time');
        case 'upstream_unavailable': return make('The model provider could not be reached');
        case 'upstream_error': return make('The model provider returned an error');
        case 'idempotency_replay': return make('already processed');
        case 'rate_limited': return make('Too many requests; try again later');
        case 'concurrency_limit': return make('Wait for the current response to finish');
        default:
            if (status === 401) return make('The AI service refused authentication. Contact your administrator');
            if (status === 402) return make('No AI credits available');
            if (status === 403) return make('Your EZiL account does not have AI access');
            if (status === 413) return tooLarge();
            return make(`AI request failed (${code ?? `HTTP ${status}`})`);
    }
}

// ── the turn ──────────────────────────────────────────────────────────────────

type AdmissionGate = { active: number; queue: (() => void)[] };
const admissionGates = new Map<string, AdmissionGate>();

/** FIFO admission; only retries after a server concurrency refusal have a queue deadline. */
function acquireGatewaySlot(key: string, signal: AbortSignal, budget?: { ms: number; error: GatewayError }): Promise<() => void> {
    signal.throwIfAborted();
    const gate = admissionGates.get(key) ?? { active: 0, queue: [] };
    admissionGates.set(key, gate);
    return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); };
        const enter = () => {
            cleanup();
            gate.active++;
            let released = false;
            resolve(() => {
                if (released) return;
                released = true;
                gate.active--;
                const next = gate.queue.shift();
                if (next) next();
                else if (gate.active === 0) admissionGates.delete(key);
            });
        };
        const leave = (error: unknown) => {
            const index = gate.queue.indexOf(enter);
            if (index >= 0) gate.queue.splice(index, 1);
            cleanup();
            reject(error);
        };
        const onAbort = () => leave(signal.reason);
        if (gate.active < GATEWAY_MAX_IN_FLIGHT) { enter(); return; }
        if (budget && budget.ms <= 0) { reject(budget.error); return; }
        gate.queue.push(enter);
        signal.addEventListener('abort', onAbort, { once: true });
        if (budget) timer = setTimeout(() => leave(budget.error), budget.ms);
    });
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

/** Race I/O as well as aborting it: even a transport that ignores abort cannot keep Thinking alive. */
async function bounded<T>(work: Promise<T>, ms: number, abort: AbortController, error: GatewayError): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const deadline = new Promise<never>((_, reject) => {
        onAbort = () => reject(abort.signal.reason);
        timer = setTimeout(() => abort.abort(error), Math.max(1, ms));
        abort.signal.addEventListener('abort', onAbort, { once: true });
        if (abort.signal.aborted) onAbort();
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); abort.signal.removeEventListener('abort', onAbort); }
}

type TransportCode = 'first_byte_timeout' | 'stream_idle_timeout' | 'completion_timeout' | 'connection_lost';
// Mirrors the cancelled notice: a JSON request abandoned or cut off here may still be charged if the model finished.
const MAY_BE_CHARGED = 'The request may still be charged if the model finished, never more than EZiL AI settles for it.';
const TRANSPORT_TEXT: Record<TransportCode, string> = {
    first_byte_timeout: `no first reply byte within ${GATEWAY_STREAM_START_TIMEOUT_MS / 1000} seconds, so EZiL Models stopped waiting. ${MAY_BE_CHARGED} You can retry`,
    stream_idle_timeout: 'the response stopped arriving. Retry the request',
    completion_timeout: `no complete reply within ${GATEWAY_COMPLETION_TIMEOUT_MS / 1000} seconds, so EZiL Models stopped waiting (this model sends its reply only when it is complete). `
        + `${MAY_BE_CHARGED} You can retry or switch to a streaming model`,
    // Not on the provider's Retry list, like completion_timeout: a retry is a new request and may be charged again.
    connection_lost: 'the connection was lost while waiting for the complete reply (this model sends its reply only when it is complete), '
        + `and EZiL AI may already have been running the request, so EZiL Models did not send it again. ${MAY_BE_CHARGED} You can retry or switch to a streaming model`,
};
const transportError = (code: TransportCode, requestId?: string, stream = false) => new GatewayError(
    `EZiL AI: ${code === 'connection_lost' && stream ? `the connection was lost while waiting for the first reply byte, and EZiL AI may already have been running the request, so EZiL Models did not send it again. ${MAY_BE_CHARGED} You can retry` : TRANSPORT_TEXT[code]}${requestId ? ` (request ${requestId})` : ''}`, undefined, code, requestId, undefined, 'transport');

/**
 * Streams: 200 s from first send to first byte, then 30 s per chunk. Non-stream: the whole reply by the completion
 * deadline counted from `sentAt`, when this request was first sent, so a transport resend gets only what is left.
 * With nothing left it fails with the matching start/completion timeout and sends nothing.
 */
async function timedResponse(doFetch: typeof fetch, url: string, init: RequestInit, abort: AbortController, stream: boolean, sentAt: number,
    onSend: () => void): Promise<Response> {
    const started = sentAt;
    const deadline = stream ? GATEWAY_STREAM_START_TIMEOUT_MS : GATEWAY_COMPLETION_TIMEOUT_MS;
    const firstCode: TransportCode = stream ? 'first_byte_timeout' : 'completion_timeout';
    const left = deadline - (performance.now() - started);
    if (left <= 0) { const expired = transportError(firstCode); abort.abort(expired); throw expired; }
    onSend();
    const response = await bounded(doFetch(url, { ...init, signal: abort.signal }), left, abort, transportError(firstCode));
    if (!response.body) return response;
    const reader = response.body.getReader();
    const requestId = response.headers.get('x-ezil-request-id') ?? undefined;
    let first = true;
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const remaining = deadline - (performance.now() - started);
                if (first && remaining <= 0) { const error = transportError(firstCode, requestId); abort.abort(error); throw error; }
                // After the first byte a body may idle 30 s per chunk, and a JSON reply must still finish by its deadline.
                const [ms, code]: [number, TransportCode] = first ? [remaining, firstCode]
                    : stream || remaining > GATEWAY_IDLE_TIMEOUT_MS ? [GATEWAY_IDLE_TIMEOUT_MS, 'stream_idle_timeout'] : [remaining, 'completion_timeout'];
                const next = await bounded(reader.read(), ms, abort, transportError(code, requestId));
                if (next.done || next.value.byteLength > 0) first = false;
                if (next.done) controller.close();
                else controller.enqueue(next.value);
            } catch (error) {
                void reader.cancel().catch(() => {});
                controller.error(error);
            }
        },
        cancel() { abort.abort(); void reader.cancel().catch(() => {}); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, headers: response.headers });
}

/** Validate the entire Responses completion before releasing any executable tool call.
 * The converters validate arguments and terminal usage, and SSE requires clean EOF. Keep the
 * suffix from the first non-text event so JSON text/tool order is preserved as well. */
async function* validateResponsesTools(events: Iterable<StreamEvent> | AsyncIterable<StreamEvent>, offered: ReadonlySet<string>,
    signal: AbortSignal, requestId?: string): AsyncGenerator<StreamEvent> {
    const pending: StreamEvent[] = [];
    for await (const event of events) {
        signal.throwIfAborted();
        if (event.type === 'text' && pending.length === 0) yield event;
        else pending.push(event);
    }
    signal.throwIfAborted();
    if (pending.some(event => event.type === 'tool_call' && !offered.has(event.name))) throw new GatewayResponseError(requestId, 'invalid_response', 'invalid_response');
    for (const event of pending) {
        signal.throwIfAborted();
        yield event;
    }
}

/** One UUID and serialization, bounded admission retries. No retries after generation starts. */
export async function* gatewayChat(model: ResolvedModel, request: ChatRequest, options: GatewayOptions): AsyncGenerator<StreamEvent> {
    const provider = model.provider;
    const doFetch = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    const started = now();
    const log = (line: string) => options.log?.(redact(line, [provider.apiKey ?? '', ...Object.values(provider.headers)]));
    let idempotencyKey = (options.newIdempotencyKey ?? randomUUID)();
    let previousIdempotencyKey: string | undefined;
    // The key of a certain resend that has not been sent yet: it replaces idempotencyKey only when that attempt starts, so
    // every record and log line names the last attempt actually made, with its own Gateway ID and status.
    let nextIdempotencyKey: string | undefined;
    let requestId: string | undefined;
    let hold: string | null = null;
    // The Gateway's exact response cache (opt-in set by EZiL OS, never by this extension): HIT or MISS, as evidence only.
    let cache: string | undefined;
    let status: number | undefined;
    let stopReason: string | undefined;
    let errorCode: string | undefined;
    let failureOrigin: GatewayErrorOrigin | undefined;
    let localCounts: LocalRequestCounts | undefined;
    let compaction: CompactionInfo | undefined;
    let attempts = 0;
    let wireBytes: number | null = null;
    let totalWireBytes = 0;
    const offered = { read: 0, search: 0, write: 0, other: 0 };
    let replayed = false;
    let partial = false;
    let failure: GatewayError | GatewayResponseError | undefined;
    // Where the turn is (contract `stage`), and the last failure an automatic retry answered.
    let stage: AppFailureStage = 'admission';
    let retriedAfter: { error: GatewayError; stage: AppFailureStage } | undefined;
    const report = (outcome: AppFailure['outcome'], error: unknown, at: AppFailureStage) => {
        try {
            options.onOutcome?.(appFailure({ outcome, error, stage: at, model: model.model, clientRequestId: idempotencyKey, gatewayRequestId: requestId, httpStatus: status,
                attempts, durationMs: Math.max(0, now() - started), ...(outcome === 'cancelled' ? { cancellationSource: 'caller' as const } : {}) }));
        } catch { /* An observer never changes the turn or its telemetry. */ }
    };
    const retrying = (error: GatewayError) => { retriedAfter = { error, stage }; report('retrying', error, stage); };
    // The request and compaction observers, like `report`: a throwing observer never changes the turn.
    const observe = (call: () => void) => { try { call(); } catch { /* observer only */ } };
    const responses = model.gatewayProtocol === 'openai-responses';
    let stream = (responses || model.model !== 'us.moonshotai.kimi-k3') && model.stream !== false;
    let used: Partial<Usage> = {};
    let attemptAbort = new AbortController();
    const cancelAttempt = () => attemptAbort.abort(options.signal.reason);
    options.signal.addEventListener('abort', cancelAttempt, { once: true });
    try {
        options.signal.throwIfAborted();
        // An unusable output budget fails before any Gateway request, the catalog read included.
        gatewayRequestOutputTokens(model, request.modelOptions);
        // A direct client invocation must enforce the same opt-in as the model picker.
        if (responses || (model.capabilities.imageInput && request.messages.some(message => message.role === 'user' && message.parts.some(isImagePart)))) {
            const catalog = await gatewayModels(provider, doFetch, now(), options.signal);
            options.signal.throwIfAborted();
            if (!gatewayModelAvailable(model, catalog)) {
                throw new GatewayError(responses ? 'EZiL AI: This model does not advertise an available Responses route' : 'EZiL AI: This model is not available right now.',
                    undefined, 'model_unavailable', undefined, undefined, 'local');
            }
            model = withGatewayModelLimits(model, catalog);
        }
        const current = request.messages[currentUserIndex(request.messages)];
        const currentImages = current?.role === 'user' ? current.parts.filter(isImagePart) : [];
        // The catalog can change between the provider's read and this one: refuse, never turn the user's image into a note.
        const strict = options.imagesAsNotes !== true;
        const attachmentRefusal = strict ? currentAttachmentRefusal(request, model) : undefined;
        if (attachmentRefusal) {
            throw new GatewayError(`EZiL AI: ${attachmentRefusal.message} Nothing was sent or charged.`,
                undefined, attachmentRefusal.code, undefined, undefined, 'local');
        }
        const required = new Set(strict && !responses && model.capabilities.imageInput ? currentImages : []);
        // The protocol's own builder, with the input limit scaled for compaction's target.
        const builder = (limits: ResolvedModel) => (candidate: ChatRequest, scale: number) => {
            const scaled = scale === 1 ? limits : { ...limits, maxInputTokens: Math.max(1, Math.floor(limits.maxInputTokens * scale)),
                ...(limits.maxInputBytes !== undefined ? { maxInputBytes: Math.max(1, Math.floor(limits.maxInputBytes * scale)) } : {}),
                gatewayMaxRequestBytes: Math.max(1, Math.floor(gatewayRequestBytes(limits) * scale)) };
            return responses ? buildGatewayResponsesBody(scaled, candidate, log, !strict) : buildGatewayBody(scaled, candidate, log, required, !strict);
        };
        const compact = (first: LocalRequestError, limits: ResolvedModel, cause?: 'remote') => {
            const compacted = compactRequest(request, first, builder(limits), cause);
            compaction = compacted.info;
            const info = compaction;
            observe(() => options.onCompact?.(info));
            return compacted.built;
        };
        let built: ReturnType<ReturnType<typeof builder>>;
        try {
            built = builder(model)(request, 1);
        } catch (error) {
            // Too large for this model as Copilot sent it: send a compacted copy instead (nothing sent yet).
            if (!(error instanceof LocalRequestError)) throw error;
            built = compact(error, model);
        }
        let compactRetried = false;
        // Snapshot the serialized request's tools before callbacks or network waits can mutate input.
        const offeredTools = new Set(built.body.tools?.map(tool => tool.name));
        stream = built.body.stream;
        for (const tool of built.body.tools ?? []) offered[toolCategory(tool.name)]++;
        wireBytes = built.bytes.byteLength;
        replayed = !responses && (built as ReturnType<typeof buildGatewayBody>).body.messages.some(turn => turn.content.some(block => block.type === 'thinking' || block.type === 'redacted_thinking'));
        const url = `${provider.baseUrl}/${responses ? 'responses' : 'messages'}`;
        // Callback is for tests/integration, never used for gateway prompt logging.
        observe(() => options.onRequest?.(url, built, idempotencyKey));
        const headers = { ...authHeaders(provider), 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json', 'idempotency-key': idempotencyKey };
        const identity = providerIdentity(provider);
        let retried = false;
        // Set once a transport failure was resent with the same key: a later idempotency_replay means the first send arrived.
        let resent = false;
        // On the performance.now() clock: when the request a transport resend repeats was first sent.
        // EZiL AI may already be running it, so the resend shares its completion deadline (and its admission wait
        // counts against it). A 429 refusal answers before anything runs, so the attempt after one starts afresh.
        let resendOf: number | undefined;
        let concurrencyStarted: number | undefined;
        let concurrencyWaited = 0;
        let concurrencyRetries = 0;
        let concurrencyError: GatewayError | undefined;
        // Count both requested sleeps (also with injected clocks) and elapsed time, including re-queueing.
        const remainingWait = () => Math.max(0, CONCURRENCY_WAIT_BUDGET_MS - Math.max(concurrencyWaited,
            concurrencyStarted === undefined ? 0 : now() - concurrencyStarted));
        for (;;) {
            options.signal.throwIfAborted();
            const release = await acquireGatewaySlot(identity, options.signal,
                concurrencyError ? { ms: remainingWait(), error: concurrencyError }
                    : resendOf !== undefined ? { ms: resendOf + GATEWAY_COMPLETION_TIMEOUT_MS - performance.now(), error: transportError(stream ? 'first_byte_timeout' : 'completion_timeout') } : undefined);
            let waitMs: number;
            let endInferenceActivity: (() => void) | undefined;
            try {
                options.signal.throwIfAborted();
                if (concurrencyError && now() - concurrencyStarted! > CONCURRENCY_WAIT_BUDGET_MS) throw concurrencyError;
                // Each attempt reports only its own response: a Gateway ID, status, hold or cache verdict from an earlier
                // attempt (a 429, a resend, the 413 before a compacted resend under a new key) never carries over.
                if (nextIdempotencyKey !== undefined) {
                    // Announce the resend, then commit to it only if the caller has not cancelled meanwhile: a
                    // cancellation here still names the 413 attempt, and the resend is never sent after it.
                    const next = nextIdempotencyKey;
                    observe(() => options.onRequest?.(url, built, next));
                    options.signal.throwIfAborted();
                    previousIdempotencyKey = idempotencyKey;
                    idempotencyKey = next;
                    nextIdempotencyKey = undefined;
                    headers['idempotency-key'] = idempotencyKey;
                }
                requestId = undefined; status = undefined; hold = null; cache = undefined;
                // No await from here to the fetch: a later cancellation reaches this attempt's own controller.
                attemptAbort = new AbortController();
                const sentAt = resendOf ?? performance.now();
                let response: Response;
                try {
                    response = await timedResponse(doFetch, url, { method: 'POST', headers, body: built.bytes, redirect: 'error' }, attemptAbort, stream, sentAt,
                        () => {
                            attempts++;
                            totalWireBytes += built.bytes.byteLength;
                            stage = 'request';
                            observe(() => { endInferenceActivity = options.onInferenceStart?.(); });
                        });
                } catch (error) {
                    if (options.signal.aborted || attemptAbort.signal.reason instanceof GatewayError) throw error;
                    // A late failure may cut off inference already running. Never replay it merely because response headers have not arrived.
                    if (performance.now() - sentAt > GATEWAY_FIRST_BYTE_TIMEOUT_MS) throw transportError('connection_lost', requestId, stream);
                    if (!retried) {
                        retried = true; resent = true; resendOf = sentAt;
                        retrying(new GatewayError('', undefined, 'os_unreachable', requestId, undefined, 'transport'));
                        continue;
                    }
                    throw new GatewayError('EZiL AI: cannot reach EZiL AI. Retry the request', undefined, 'os_unreachable', requestId, undefined, 'transport');
                }
                resendOf = undefined;
                status = response.status;
                hold = response.headers.get('x-ezil-hold-micro');
                const cached = response.headers.get('x-ezil-cache');
                cache = cached === 'HIT' || cached === 'MISS' ? cached : undefined;
                requestId = response.headers.get('x-ezil-request-id') ?? undefined;
                stage = response.ok ? 'stream' : 'headers';
                if (response.ok) {
                    options.signal.throwIfAborted();
                    const clamped = Number(response.headers.get('x-ezil-output-limit-clamped'));
                    const requested = Number(response.headers.get('x-ezil-output-limit-requested'));
                    if (Number.isSafeInteger(clamped) && clamped > 0 && Number.isSafeInteger(requested) && clamped < requested) {
                        log(`Reply limited to ${clamped} tokens to fit your credit balance`);
                    }
                    if (!response.body) throw new GatewayResponseError(requestId, 'stream_interrupted', 'invalid_response');
                    const contentType = response.headers.get('content-type') ?? '';
                    if (!(stream ? contentType.includes('text/event-stream') : contentType.includes('application/json'))) {
                        await response.body.cancel();
                        throw new GatewayResponseError(requestId, 'invalid_response', 'invalid_response');
                    }
                    const parsed = responses
                        ? stream ? gatewayResponsesStream(response.body, requestId)
                            : gatewayResponsesJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer())), requestId)
                        : stream ? gatewayStream(sseEvents(response.body), requestId) : gatewayJson(await response.json(), requestId);
                    const events = responses ? validateResponsesTools(parsed, offeredTools, options.signal, requestId) : parsed;
                    for await (const event of events) {
                        options.signal.throwIfAborted();
                        if (event.type === 'usage') used = event.usage;
                        if (event.type === 'stop') stopReason = event.reason;
                        if (event.type === 'text' || event.type === 'tool_call') partial = true;
                        yield event;
                    }
                    if (stopReason === 'max_tokens') throw new GatewayError(`Response truncated (request ${requestId ?? 'unknown'})`, status, 'max_tokens', requestId, undefined, 'response');
                    if (stopReason === 'incomplete' || stopReason === 'failed') throw new GatewayError(`EZiL AI: Response ${stopReason} (request ${requestId ?? 'unknown'})`, status, `response_${stopReason}`, requestId, undefined, 'response');
                    if (retriedAfter) report('recovered', retriedAfter.error, retriedAfter.stage);
                    return;
                }
                // Body read failures happen after headers: never treat them as pre-header transport failures.
                const body = parseErrorBody(await response.text());
                requestId = body.request_id ?? requestId;
                const retryAfter = response.headers.get('retry-after');
                if (status === 429 && body.code === 'concurrency_limit') {
                    concurrencyStarted ??= now();
                    concurrencyError = describeGatewayError(model.model, status, retryAfter, body, requestId ?? null, undefined, now());
                    const remaining = remainingWait();
                    if (remaining <= 0) throw concurrencyError;
                    const fallback = Math.min(15, 2 ** Math.min(concurrencyRetries + 1, 4));
                    waitMs = Math.min(remaining, Math.min(15, Math.max(1, retryDelay(retryAfter, fallback, now()))) * 1000);
                    concurrencyWaited += waitMs;
                    concurrencyRetries++;
                    retried = true;
                    retrying(concurrencyError);
                } else if (!retried && status === 429 && body.code === 'rate_limited') {
                    retried = true;
                    waitMs = retryDelay(retryAfter, 60, now()) * 1000;
                    retrying(describeGatewayError(model.model, status, retryAfter, body, requestId ?? null, undefined, now()));
                } else {
                    // An image refused as unsupported means the catalog that allowed it is out of date (the Gateway's flag went off).
                    const imageRefused = body.code === 'unsupported_parameter' && !responses
                        && (built.body as GatewayBody).messages.some(message => message.content.some(block => block.type === 'image'));
                    if (CATALOG_REFUSALS.includes(body.code ?? '') || ['max_output_tokens_invalid', 'input_too_large'].includes(body.code ?? '') || imageRefused) forgetGatewayModels(provider.baseUrl);
                    const refusal = describeGatewayError(model.model, status, retryAfter, body, requestId ?? null, undefined, now());
                    // A 413 size refusal by EZiL AI or EZiL OS answers before any model runs (the Gateway checks the body
                    // against the model's input allowance before reserving; the proxy before forwarding), so nothing was
                    // charged and nothing has been shown. Compact to the allowance it reports, else to COMPACT_TARGET of
                    // ours, and send once more under a new key. Once only, and only with different bytes.
                    if (compactRetried || status !== 413 || !['input_too_large', 'body_too_large'].includes(refusal.code ?? '')) {
                        throw resent && refusal.code === 'idempotency_replay' && refusal.origin === 'gateway' ? replayAfterResend(refusal) : refusal;
                    }
                    compactRetried = true;
                    const limit = Math.min(gatewayRequestBytes(model), modelInputByteBound(model));
                    // The Gateway names its bound in tokens, but it is body bytes plus framing (messagesBounds), the bound
                    // the builders check against maxInputTokens: so it applies as is.
                    const reported = Number.isSafeInteger(body.max_input_tokens) && body.max_input_tokens! > 0 && body.max_input_tokens! < limit ? body.max_input_tokens! : undefined;
                    const tightened = reported ?? Math.floor(limit * COMPACT_TARGET);
                    const tighter = { ...model, maxInputTokens: tightened, ...(model.maxInputBytes !== undefined ? { maxInputBytes: tightened } : {}) };
                    const refused = built.bytes;
                    let retry: ReturnType<typeof compactRequest<typeof built>>;
                    try {
                        retry = compactRequest(request, new LocalRequestError('local_input_too_large', { bodyBytes: refused.byteLength,
                            limitBytes: tighter.maxInputTokens - (responses ? 0 : INPUT_FRAMING), messages: 0, maxBlocks: 0, tools: 0, toolBytes: 0 }), builder(tighter), 'remote');
                    } catch (error) {
                        if (error instanceof LocalRequestError) throw refusal;
                        throw error;
                    }
                    // The same bytes (nothing more to compact) would only be refused again.
                    if (Buffer.from(retry.built.bytes).equals(Buffer.from(refused))) throw refusal;
                    built = retry.built;
                    wireBytes = built.bytes.byteLength;
                    replayed = !responses && (built as ReturnType<typeof buildGatewayBody>).body.messages.some(turn => turn.content.some(block => block.type === 'thinking' || block.type === 'redacted_thinking'));
                    compaction = retry.info;
                    const info = compaction;
                    observe(() => options.onCompact?.(info));
                    // The resend is certain now: report the 413 attempt under its own key, Gateway ID and status, so the turn's
                    // recovered or failed record (under the new key) follows a retrying one. The new key takes over only when
                    // the resend starts: a cancellation before then (in this callback, or in the admission wait) reports the
                    // 413 attempt's own key and Gateway ID, never the unsent key with them. No retryOfClientRequestId: the
                    // contract reserves it for a known manual retry; the chain is the attempt order.
                    retrying(refusal);
                    nextIdempotencyKey = (options.newIdempotencyKey ?? randomUUID)();
                    resent = false;
                    // A new request: an earlier concurrency wait does not count against it.
                    concurrencyError = undefined; concurrencyStarted = undefined; concurrencyWaited = 0; concurrencyRetries = 0;
                    waitMs = 0;
                }
            } finally {
                observe(() => endInferenceActivity?.());
                attemptAbort.abort();
                release();
            }
            await (options.sleep ?? defaultSleep)(waitMs, options.signal);
        }
    } catch (caught) {
        if (options.signal.aborted) return;
        let error: unknown = attemptAbort.signal.reason instanceof GatewayError ? attemptAbort.signal.reason : caught;
        if (error instanceof LocalRequestError) error = localRefusal(model, error);
        else if (!(error instanceof GatewayError || error instanceof GatewayResponseError)) {
            // Only a failure before any send is local; once a request may have left, it is an interrupted response.
            error = status !== undefined || attempts > 0 ? new GatewayResponseError(requestId, 'stream_interrupted', isNetworkError(error) ? 'connection_reset' : 'stream_malformed') : new GatewayError(
                `EZiL Models: internal error while preparing the request (${errorName(error)}); nothing was sent or charged. Please report it (local_build_error)`,
                undefined, 'local_build_error', undefined, undefined, 'local');
        }
        failure = error as GatewayError | GatewayResponseError;
        errorCode = failure.code;
        failureOrigin = failure.origin;
        localCounts = failure instanceof GatewayError ? failure.counts : undefined;
        throw failure;
    } finally {
        options.signal.removeEventListener('abort', cancelAttempt);
        attemptAbort.abort();
        const cancelled = options.signal.aborted;
        const latencyMs = Math.max(0, now() - started);
        observe(() => options.onDiagnosticTransport?.({ clientRequestId: idempotencyKey, gatewayRequestId: requestId, wireBytes, totalWireBytes, offered, attempts, replayed }));
        // Only the OUTER signal (the caller's cancellation) is a cancellation; an attempt controller's own cleanup abort never is.
        if (cancelled) report('cancelled', undefined, stage);
        else if (failure) report('failed', failure, stage);
        // Metadata only: local refusals add their sizes, never content.
        log(JSON.stringify({ request_id: requestId ?? null, model: model.model, stream, hold, http_status: status ?? null,
            client_request_id: failureId(idempotencyKey) ?? null,
            ...(failureId(previousIdempotencyKey) ? { previous_client_request_id: previousIdempotencyKey } : {}), attempts,
            partial: (cancelled || failure !== undefined) && partial,
            ...(!cancelled && failure instanceof GatewayResponseError ? { reason: failure.reason, upstream_type: failure.upstreamType } : {}),
            latency_ms: latencyMs, usage: { input: used.inputTokens, output: used.outputTokens, cache_read: used.cacheReadTokens, cache_write: used.cacheWriteTokens },
            stop_reason: stopReason ?? null, error_code: cancelled ? 'cancelled' : errorCode ?? null, origin: cancelled ? null : failureOrigin ?? null,
            ...(!cancelled && localCounts ? { body_bytes: localCounts.bodyBytes, limit_bytes: localCounts.limitBytes, messages: localCounts.messages,
                max_blocks: localCounts.maxBlocks, tools: localCounts.tools, tool_bytes: localCounts.toolBytes } : {}),
            ...(cache ? { cache } : {}),
            ...(compaction ? { compacted: { cause: compaction.cause, from_bytes: compaction.fromBytes, to_bytes: compaction.toBytes,
                limit_bytes: compaction.limitBytes, folded: compaction.folded, shortened: compaction.shortened } } : {}),
            ...(cancelled ? { notice: `cancelled; may still be charged (request ${requestId ?? 'unknown'})` } : {}) }));
    }
}

function isNetworkError(error: unknown): boolean {
    if (error instanceof TypeError || (error instanceof Error && error.name === 'NetworkError')) return true;
    if (typeof error !== 'object' || error === null || !('code' in error)) return false;
    return typeof error.code === 'string' && ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(error.code);
}

/**
 * The Gateway's idempotency_replay after this call's own same-key transport resend: the first send had reached EZiL AI,
 * which never runs a key twice, so the reply was lost on the way rather than refused. Code, status and origin are kept.
 */
function replayAfterResend(error: GatewayError): GatewayError {
    const ref = error.requestId ? ` (request ${error.requestId})` : '';
    return new GatewayError(`EZiL AI: the connection failed after this request had reached EZiL AI, so EZiL AI did not run it again and its reply was lost on the way. ${MAY_BE_CHARGED} You can retry${ref}`,
        error.status, error.code, error.requestId, error.retryAfterSeconds, error.origin);
}

/** An exception's class name only: its message may quote request content. */
function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : typeof error;
    return /^[A-Za-z0-9_$]{1,64}$/.test(name) ? name : 'Error';
}

const bytes = (value: number) => value.toLocaleString('en-US');

/**
 * The user-facing text of a local refusal: what was measured, that nothing left this computer, what to do. By the time
 * one reaches the user the earlier conversation was already compacted, so only the current request is left to shorten.
 */
function localRefusal(model: ResolvedModel, error: LocalRequestError): GatewayError {
    const c = error.counts;
    const compacted = error.afterCompaction ? ', even with the earlier conversation compacted' : '';
    const kept = 'Nothing was sent or charged, and the conversation is kept.';
    // Only a request with images can be over the code host's raw cap and not the input bound (gateway-messages.ts).
    const text = error.code === 'local_input_too_large' && c.limitBytes === gatewayRequestBytes(model)
        ? `This request is too large to send${compacted}: ${bytes(c.bodyBytes)} bytes, over EZiL AI's ${bytes(c.limitBytes)}-byte `
            + `request limit. ${kept} Attach a smaller file or start a new chat.`
        : error.code === 'local_input_too_large'
        ? `This request is too large for ${model.name}${compacted}: ${bytes(c.bodyBytes)} bytes (${bytes(c.toolBytes)} of them tool definitions), `
            + `over the ${bytes(c.limitBytes)}-byte limit. ${kept} ${SHORTEN}.`
        : error.code === 'local_too_many_messages'
            ? `This request has ${bytes(c.messages)} messages${compacted}, more than EZiL AI accepts at once. ${kept} ${SHORTEN}.`
            : `The latest step has ${bytes(c.maxBlocks)} parts, more than EZiL AI accepts in one message. ${kept} ${SHORTEN}.`;
    return new GatewayError(`EZiL Models: ${text} (${error.code})`, undefined, error.code, undefined, undefined, 'local', c);
}

/** For the "Show AI credits" command: models + balance + the §7 state for `alias`. */
export async function readCredits(provider: ResolvedProvider, alias: string, doFetch: typeof fetch = fetch): Promise<{ text: string; state: CreditState; models?: GatewayModels; balance?: GatewayBalance }> {
    forgetGatewayModels(provider.baseUrl); // the panel just opened: read it fresh (contract §3)
    const [models, balance] = await Promise.all([gatewayModels(provider, doFetch), gatewayBalance(provider, doFetch)]);
    const state = creditState(models, balance, alias);
    const text = !models && !balance ? 'EZiL AI could not be reached. Keep EZiL OS open and try again.' : state.text;
    return { text, state: state.state, models, balance };
}
