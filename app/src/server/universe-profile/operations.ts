/**
 * The fixed Profile Builder tool list (receipts contract-final.md + the OS amendment) and how each one maps onto an
 * owner-scoped OS procedure or browser receiver. Each operation validates a closed input schema and chooses its own
 * receiver or tRPC procedure. The signed browser receiver enforces ownership and placement for navigation.
 * Ids that are not the builder's own read as not_found.
 *
 * Free of `@/server/db` and `@/env`: the procedure caller and the browser receivers are injected (./dispatch.ts).
 */
import { z } from 'zod';
import { CLOUDFLARE_WAKE_DISPATCHED } from '../agent-session/control-store';
import { OPENING_MILESTONES_V3, type OpeningMilestoneV3 } from '../billing/v3/contract';
import { BROWSER_STAGING_OS, PROFILE_BROWSER_ORIGIN, PROFILE_BROWSER_URL, profilePublicUrl, publicControlText, publicElementRef, sessionId,
    type ProfileBrowserRequest } from '../browser-observe/contract';
import { parseBrowserTestUrl } from '../browser-open/contract';

const uuid = z.string().uuid();
/** A catalog model id the builder asks for, bounded as agentSession.create takes it (routers/agent-session.ts): never free text. */
const modelId = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/);

export const OPERATIONS = {
    'computer.ensure': { mutating: true, input: z.object({}).strict() },
    'computer.status': { mutating: false, input: z.object({ computerId: uuid }).strict() },
    // `forEditor`: the builder's explicit, signed request for the private workbench (universe-profile-agent-v1).
    'computer.start': { mutating: true, input: z.object({ computerId: uuid, forEditor: z.literal(true).optional() }).strict() },
    'editor.status': { mutating: false, input: z.object({ computerId: uuid }).strict() },
    // `model`: the builder's requested catalog model, checked on every open, send and result (never a silent fallback).
    'editor.chat.open': { mutating: true, input: z.object({ computerId: uuid, model: modelId.optional() }).strict() },
    'editor.chat.send': { mutating: true, input: z.object({ sessionId: uuid, text: z.string().min(1).max(16_384), model: modelId.optional() }).strict() },
    'editor.chat.result': { mutating: false, input: z.object({ sessionId: uuid, operationId: uuid, model: modelId.optional() }).strict() },
    'editor.chat.close': { mutating: true, input: z.object({ sessionId: uuid }).strict() },
    // Select a catalog model on an existing chat after its no-model open (agentSession.configure: setModel on that same session).
    'editor.chat.configure': { mutating: true, input: z.object({ sessionId: uuid, model: modelId }).strict() },
    'browser.navigate': { mutating: true, input: z.object({
        computerId: uuid, url: z.string().min(1).max(2048), browserSessionId: sessionId.optional(),
    }).strict().refine(input => !input.browserSessionId || !!profilePublicUrl(input.url)) },
    'browser.observe': { mutating: false, input: z.union([
        z.object({ computerId: uuid, browserSessionId: sessionId.optional() }).strict(),
        z.object({ computerId: uuid, browserSessionId: sessionId, publicPage: z.literal(true) }).strict(),
    ]) },
    // The retained public tab only: a ref is one of that handle's own e1..e16, never a selector or URL.
    'browser.click': { mutating: true, input: z.object({ computerId: uuid, browserSessionId: sessionId, ref: publicElementRef }).strict() },
    'browser.type': { mutating: true, input: z.object({
        computerId: uuid, browserSessionId: sessionId, ref: publicElementRef, text: publicControlText,
    }).strict() },
    'browser.screenshot': { mutating: false, input: z.object({ computerId: uuid, browserSessionId: sessionId }).strict() },
} as const;
export type OperationName = keyof typeof OPERATIONS;
export const isOperation = (op: unknown): op is OperationName => typeof op === 'string' && Object.hasOwn(OPERATIONS, op);

/** Presenter-only call context: never part of the procedure's own (strict) wire input. */
export interface ProcedureOptions { forEditor: true }
/** One procedure call as the builder, through the router's delegation gate (exactly this procedure and type). */
export type ProcedureCall = (procedure: string, type: 'query' | 'mutation', input?: unknown, options?: ProcedureOptions) => Promise<unknown>;
/** The existing browser receivers' JSON answer and HTTP status. */
export interface ReceiverReply { status: number; body: unknown }

/**
 * The route's AI credential renewal for the builder's own computer (./ai-credential.ts). Each hook is told only an id the
 * op's procedure has already proved is the builder's own, and none can change the op's reply, status or records.
 */
export interface ProfileAiCredentialHooks {
    /** After an explicit editor start whose row is running or starting (the row proves the computer). Not awaited. */
    afterEditorStart(computerId: string): void;
    /** After `agentSession.models` (which checks ownership) answered for a connected editor. Not awaited. */
    afterEditorStatus(computerId: string, ready: boolean): void;
    /** After `agentSession.create` (which checks ownership) accepted or applied a chat, so a first send finds a token. Not awaited. */
    afterChatOpen(computerId: string): void;
    /** Before a send is dispatched: awaited, its failures ignored; the route bounds how long it takes. */
    beforeSend(sessionId: string): Promise<void>;
    /** After `agentSession.operation` (owner-scoped) answered a non-final send of exactly this session, so a long turn keeps its token. Not awaited. */
    afterChatResult(sessionId: string): void;
}

export interface OperationDeps {
    call: ProcedureCall;
    browserOpen: (computerId: string, input: { requestId: string; url: string; timeoutMs: number }) => Promise<ReceiverReply>;
    browserProfileOpen: (computerId: string, input: ProfileBrowserRequest) => Promise<ReceiverReply>;
    browserObserve: (computerId: string, input: { browserSessionId?: string }) => Promise<ReceiverReply>;
    /** This OS's own origin, for the readiness hand-off link. */
    osOrigin: string;
    aiCredential?: ProfileAiCredentialHooks;
    /** OS's own clock for `statusAt` (tests fix it). */
    now?: () => Date;
}

export interface OperationReply { status: number; body: unknown }

const FINAL_OPERATION = new Set(['completed', 'finished_unverified', 'failed', 'rejected', 'refused_allowance', 'expired', 'cancelled', 'uncertain']);
/** A send the editor ran: its model must have been reported, or the reply cannot be shown as the requested model's. */
const RAN_OPERATION = new Set(['completed', 'finished_unverified', 'failed', 'cancelled']);
/** agentSession.create's and .configure's own refusals of a requested model (control-store.ts modelVerdict): nothing was created or changed. */
const MODEL_REFUSALS = new Set(['model_not_offered', 'catalog_unavailable']);
export const MAX_RESULT_TEXT = 8_000;
/** Navigation budget, so open + Worker hop stay inside Universe's 10 s client timeout. */
export const BROWSER_OPEN_TIMEOUT_MS = 7_000;
/** The start of `agentSession.models`' answer when no editor holds a live lease (control-store.ts GAP_NO_EDITOR). */
export const NO_EDITOR_ANSWER = 'No editor is connected on this computer';

export class OperationError extends Error {
    /** `reason`: the procedure's own short refusal code (e.g. `computer_limit_reached`), never free text. */
    constructor(readonly status: number, readonly code: string, readonly retryable = false, readonly reason: string | null = null) {
        super(code);
    }
}

/**
 * An explicit editor start's answer, from its recorded row only. Admitted is exactly a start that ran (or, on Cloudflare,
 * was dispatched) after the Worker granted; a start still in flight, or any other reason, never reads as admitted.
 * `pending`: re-issue the explicit start under a NEW key once the computer runs; the same key replays this row.
 */
export function editorAdmissionOf(status: string | null, reason: string | null): 'admitted' | 'pending' | 'none' {
    if ((status === 'running' && reason === null) || (status === 'starting' && reason === CLOUDFLARE_WAKE_DISPATCHED)) return 'admitted';
    return status === 'starting' || reason === 'editor_admission_pending' || reason === 'editor_runtime_upgrade_pending' ? 'pending' : 'none';
}

const EDITOR_NEXT_ACTION: Record<string, { kind: string; guidance: string }> = {
    editor_owner_restart_required: {
        kind: 'owner_stop_then_start', guidance: 'Save your work, stop your computer in EZiL OS, then request a fresh start in Profile Builder.',
    },
    // A supported host with a pre-upgrade guest can take a fresh signed request after its normal idle stop.
    editor_runtime_upgrade_pending: {
        kind: 'await_fresh_start',
        guidance: 'Your computer is running an older session and nothing was stopped. The automatic editor is ready from its next fresh '
            + 'start: after it stops on its own while idle, or whenever you stop it yourself.',
    },
    // Old AWS image (Worker 409 profile_editor_host_unsupported): this request's answer only; the computer runs as before.
    editor_host_unsupported: {
        kind: 'await_computer_update',
        guidance: 'Your computer is running and your files are unchanged, but its system image is too old for the automatic editor. '
            + 'It becomes available after your computer is updated to the current release; until then, open Code yourself.',
    },
};

const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => (typeof value === 'string' ? value : null);
const ok = (body: unknown): OperationReply => ({ status: 200, body });
const statusAt = (deps: OperationDeps) => (deps.now ?? (() => new Date()))().toISOString();

/** Only observed opening milestones and counted transfer bytes belong on the Builder's progress card. */
function recordedProgress(progress: Record<string, unknown>) {
    if (progress.paused || progress.needsOperator) return {};
    let openingMilestone: OpeningMilestoneV3 | undefined;
    if (Array.isArray(progress.milestones) && (progress.operation === 'opening' || progress.operation === 'migration')) {
        const stamped = progress.milestones.map(record)
            .filter(row => typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)));
        for (const key of OPENING_MILESTONES_V3) {
            if (stamped.some(row => row.key === key)) openingMilestone = key;
        }
    }
    const { transferred, total } = record(progress.bytes);
    let transfer: { bytesTransferred: number; bytesTotal: number } | undefined;
    if ((progress.operation === 'migration' || progress.operation === 'moving')
        && typeof transferred === 'number' && Number.isSafeInteger(transferred) && transferred >= 0
        && typeof total === 'number' && Number.isSafeInteger(total) && total > 0 && transferred <= total
        && progress.percent === Math.floor(100 * transferred / total)) {
        transfer = { bytesTransferred: transferred, bytesTotal: total };
    }
    return openingMilestone || transfer ? { progress: { ...(openingMilestone && { openingMilestone }), ...(transfer && { transfer }) } } : {};
}

/** A model the editor offers this account, as `agentSession.models` attests it now. */
export interface OfferedModel { id: string; label: string; engine: string }

/** The editor's attested catalog for this computer, or none (unavailable, or the read failed): never a guess. */
function offeredOf(catalog: Record<string, unknown>): OfferedModel[] {
    if (catalog.catalog !== 'available' || !Array.isArray(catalog.models)) return [];
    return catalog.models.map(record).filter(m => typeof m.id === 'string' && typeof m.label === 'string')
        .map(m => ({ id: String(m.id), label: String(m.label), engine: typeof m.engine === 'string' ? m.engine : '' }));
}

async function offered(deps: OperationDeps, computerId: string): Promise<OfferedModel[]> {
    try {
        return offeredOf(record(await deps.call('agentSession.models', 'query', { computerId })));
    } catch {
        return [];
    }
}

/**
 * The requested and the editor-reported model of a chat answer. `actual` is the editor's own report of the pane's model
 * (never proof from the model provider); labels and engine come from the catalog the editor attests now, null when unlisted.
 */
async function modelOf(deps: OperationDeps, computerId: () => Promise<string | null>, requested: string | null, actual: string | null) {
    const catalog = requested === null && actual === null ? [] : await computerId().then(id => (id ? offered(deps, id) : []), () => []);
    const listed = (id: string | null) => (id === null ? undefined : catalog.find(m => m.id === id));
    return { requested, actual, requestedLabel: listed(requested)?.label ?? null, actualLabel: listed(actual)?.label ?? null,
        engine: listed(actual)?.engine ?? null };
}

const modelRefusal = (code: 'model_unavailable' | 'model_mismatch' | 'model_unverified', retryable: boolean,
    fields: Record<string, unknown>): OperationReply => ({ status: 409, body: { error: { code, retryable, ...fields } } });

/** The session's computer, owner-scoped (`agentSession.get`), for the catalog labels only. */
const sessionComputer = (deps: OperationDeps, sessionId: string) => async () =>
    text(record(await deps.call('agentSession.get', 'query', { sessionId })).computerId);

/** The tRPC error codes the procedures throw, onto the contract's error codes. */
export function procedureFailure(error: unknown): OperationError {
    const { code, message } = record(error);
    const reason = typeof message === 'string' && /^[a-z_]{1,64}$/.test(message) ? message : null;
    switch (code) {
        case 'NOT_FOUND': return new OperationError(404, 'not_found');
        case 'BAD_REQUEST': return new OperationError(400, 'invalid_input', false, reason);
        case 'CONFLICT': return new OperationError(409, 'idempotency_conflict');
        // The delegated context always carries a user, so UNAUTHORIZED here is a staging switch that is off.
        case 'UNAUTHORIZED': return new OperationError(501, 'op_unavailable');
        // A definite refusal (e.g. computer_limit_reached): final, never retried as an outage.
        case 'FORBIDDEN': case 'PRECONDITION_FAILED': case 'PAYMENT_REQUIRED': return new OperationError(403, 'refused', false, reason);
        case 'TOO_MANY_REQUESTS': return new OperationError(429, 'rate_limited', true);
        case 'INTERNAL_SERVER_ERROR': case 'TIMEOUT': case 'CLIENT_CLOSED_REQUEST': return new OperationError(503, 'unavailable', true);
        default: return new OperationError(500, 'failed');
    }
}

async function call(deps: OperationDeps, procedure: string, type: 'query' | 'mutation', input?: unknown, options?: ProcedureOptions) {
    try {
        return record(await (options ? deps.call(procedure, type, input, options) : deps.call(procedure, type, input)));
    } catch (error) {
        throw procedureFailure(error);
    }
}

function receiverReply(reply: ReceiverReply, success: (body: Record<string, unknown>) => unknown): OperationReply {
    const body = record(reply.body);
    if (reply.status === 200 && body.ok === true) return ok(success(body));
    const code = typeof body.error === 'string' && /^[a-z_]{1,64}$/.test(body.error) ? body.error : 'browser_unavailable';
    return { status: reply.status >= 400 && reply.status < 600 ? reply.status : 503,
        body: { error: { code, retryable: body.retryable === true } } };
}

// The private receiver has already checked the strict page projection, handle, expiry and owner placement.
function publicPage(body: Record<string, unknown>) {
    return { observed: body.observed, url: body.url, title: body.title, text: body.text,
        browserSessionId: body.browserSessionId, expiresAt: body.expiresAt, elements: body.elements };
}

/**
 * Run one op for the builder. `input` has already passed OPERATIONS[op].input; `idempotencyKey` is present exactly for a
 * mutating op. Replays are the underlying record's own: the same key and input return that record as it stands now, and
 * the same key with other input is 409.
 */
export async function runOperation(op: OperationName, input: Record<string, unknown>, idempotencyKey: string | null,
    deps: OperationDeps): Promise<OperationReply> {
    const key = idempotencyKey!;
    switch (op) {
        case 'computer.ensure': {
            const out = await call(deps, 'computer.getOrCreateDefault', 'mutation');
            const computer = record(out.computer);
            return ok({ computer: { id: String(computer.id), name: text(computer.name) }, created: out.created === true });
        }
        case 'computer.status': {
            // Ownership and the RECORDED lifecycle stage only (computer.progress never probes or wakes the computer). A
            // Cloudflare computer records none, so `stage` is `unavailable`: this is never proof the computer is running.
            const computer = await call(deps, 'computer.get', 'query', { id: input.computerId });
            const progress = await call(deps, 'computer.progress', 'query', { computerId: input.computerId });
            return ok({ computer: { id: String(computer.id), name: text(computer.name) }, stage: text(progress.stage) ?? 'unavailable',
                ...recordedProgress(progress) });
        }
        case 'computer.start': {
            const forEditor = input.forEditor === true;
            const row = await call(deps, 'computer.start', 'mutation', { computerId: input.computerId, idempotencyKey: key },
                forEditor ? { forEditor: true } : undefined);
            const status = text(row.status);
            const reason = text(row.reason);
            const next = reason === null ? undefined : EDITOR_NEXT_ACTION[reason];
            if (forEditor && (status === 'running' || status === 'starting') && typeof row.computerId === 'string') {
                try { deps.aiCredential?.afterEditorStart(row.computerId); } catch { /* never in the op's way */ }
            }
            // An admitted Cloudflare wake still in flight answers `starting` with its internal reason masked; the row's flag
            // restores it here, or every slow wake would read as pending and a new key would dispatch another one.
            const admissionReason = row.wakeDispatched === true ? CLOUDFLARE_WAKE_DISPATCHED : reason;
            return ok({ computerId: String(row.computerId), status, reason,
                ...(forEditor ? { editorAdmission: editorAdmissionOf(status, admissionReason) } : {}),
                ...(next ? { nextAction: next } : {}),
                statusAt: statusAt(deps),
            });
        }
        case 'editor.status': {
            // Ready only on the editor's own fresh, account-scoped report; a link is never readiness. `agentSession.models`
            // checks the live lease FIRST, so only its no-editor answer means nothing is connected: any other unavailable
            // answer comes from a connected editor (protocol, missing/stale catalog, no attested model), where reopening
            // Code is not the fix and no hand-off is offered.
            const catalog = await call(deps, 'agentSession.models', 'query', { computerId: input.computerId });
            const ready = catalog.catalog === 'available';
            const reason = ready ? null : text(catalog.reason);
            const connected = ready || !(reason ?? NO_EDITOR_ANSWER).startsWith(NO_EDITOR_ANSWER);
            // A connected editor reads its catalog with the computer's own AI credential, so one that expired (or was
            // never pushed) keeps it not ready until something renews it: this check does, throttled (./ai-credential.ts).
            if (connected) {
                try { deps.aiCredential?.afterEditorStatus(String(input.computerId), ready); } catch { /* never in the op's way */ }
            }
            return ok({
                computerId: input.computerId, editor: connected ? 'connected' : 'not_connected', ready, reason, observedAt: text(catalog.observedAt),
                // What the builder may ask for by exact id: the attested catalog only, [] whenever it is not available.
                models: offeredOf(catalog),
                // The bridge is a one-time, owner-only Code setting (default off; docs/UNATTENDED-CODE.md): OS cannot and
                // does not set it. Opening Code alone connects nothing while it is off.
                nextAction: connected ? null : {
                    kind: 'open_code', setting: 'ezil.chatBridge.enabled',
                    guidance: 'Open Code and enable EZiL Chat Bridge in your own settings if you want Profile Builder to control this editor.',
                    url: `${deps.osOrigin}/app/code?computer=${encodeURIComponent(String(input.computerId))}`,
                },
            });
        }
        case 'editor.chat.open': {
            const computerId = String(input.computerId);
            const requested = text(input.model);
            // agentSession.create itself refuses a model the editor does not attest for this account, before anything is queued.
            const row = await call(deps, 'agentSession.create', 'mutation',
                { computerId, ...(requested === null ? {} : { model: requested }), idempotencyKey: key });
            const status = text(row.status);
            const reason = text(row.reason);
            if (requested !== null && status === 'rejected' && reason !== null && MODEL_REFUSALS.has(reason)) {
                // A new key may succeed once the editor reports its catalog; this key replays the refusal.
                return modelRefusal('model_unavailable', reason === 'catalog_unavailable', { reason, requested, available: await offered(deps, computerId) });
            }
            // What the editor reported it opened (control-sync.ts `effective_model`), only once it applied the create.
            const actual = status === 'applied' ? text(record(row.effective).model) : null;
            if (requested !== null && status === 'applied' && actual !== requested) {
                // The chat exists on another (or an unreported) model: the caller closes it and never sends to it.
                return modelRefusal('model_mismatch', false, { requested, actual, sessionId: text(row.sessionId) });
            }
            // A chat the editor took (or is taking): its first send should not wait for a cold mint (./ai-credential.ts).
            if (status === 'accepted' || status === 'applied') {
                try { deps.aiCredential?.afterChatOpen(computerId); } catch { /* never in the op's way */ }
            }
            return ok({ sessionId: text(row.sessionId), status, reason, expiresAt: text(row.expiresAt),
                model: await modelOf(deps, async () => computerId, requested, actual) });
        }
        case 'editor.chat.send': {
            const sessionId = String(input.sessionId);
            const requested = text(input.model);
            let computerId: string | null = null;
            if (requested !== null) {
                // The pane's model as the connected editor last reported it (fresh, or null): a send never runs on another one.
                const settings = await call(deps, 'agentSession.settings', 'query', { sessionId });
                computerId = text(settings.computerId);
                const current = text(record(settings.settings).model);
                if (current === null) return modelRefusal('model_unverified', true, { requested, actual: null });
                if (current !== requested) return modelRefusal('model_mismatch', false, { requested, actual: current });
            }
            // The turn's model calls need the computer's AI credential: renewed first (bounded by the route), never in the way.
            await Promise.resolve().then(() => deps.aiCredential?.beforeSend(sessionId)).catch(() => undefined);
            const sent = await call(deps, 'agentSession.send', 'mutation', { sessionId, text: input.text, idempotencyKey: key });
            const actual = text(sent.selectedModelId);
            return ok({ operationId: String(sent.id), status: text(sent.status), reason: text(sent.reason),
                model: await modelOf(deps, computerId ? async () => computerId : sessionComputer(deps, sessionId), requested, actual),
                statusAt: statusAt(deps) });
        }
        case 'editor.chat.result': {
            const sessionId = String(input.sessionId);
            const requested = text(input.model);
            const operation = await call(deps, 'agentSession.operation', 'query', { operationId: input.operationId, replyForSession: sessionId });
            if (operation.sessionId !== sessionId || operation.kind !== 'send') throw new OperationError(404, 'not_found');
            const status = text(operation.status);
            const final = FINAL_OPERATION.has(String(status));
            // The pane's model the editor reported when it took the send (store.ts `selected_model_id`).
            const actual = text(operation.selectedModelId);
            if (requested !== null && (actual === null ? RAN_OPERATION.has(String(status)) : actual !== requested)) {
                // Never shown as the requested model's reply: no text.
                return modelRefusal('model_mismatch', false, { requested, actual, status, final });
            }
            // A turn still queued or running keeps making model calls: its credential is renewed while Universe polls it.
            if (!final) {
                try { deps.aiCredential?.afterChatResult(sessionId); } catch { /* never in the op's way */ }
            }
            return ok({
                status, final, reason: text(operation.reason),
                text: final && typeof operation.replyText === 'string' ? operation.replyText.slice(-MAX_RESULT_TEXT) : null,
                model: await modelOf(deps, sessionComputer(deps, sessionId), requested, actual),
                statusAt: statusAt(deps),
            });
        }
        case 'editor.chat.close': {
            // A real close of the session's own chat tab (agentSession.close), never an operation cancel.
            const row = await call(deps, 'agentSession.close', 'mutation', { sessionId: input.sessionId, idempotencyKey: key });
            return ok({ sessionId: String(input.sessionId), status: text(row.status), closed: row.status === 'closed', reason: text(row.reason) });
        }
        case 'editor.chat.configure': {
            const sessionId = String(input.sessionId);
            const requested = String(input.model);
            // Owner-scoped and replayed per key by agentSession.configure, which refuses a model the editor does not attest now.
            const row = await call(deps, 'agentSession.configure', 'mutation', { sessionId, model: requested, idempotencyKey: key });
            const status = text(row.status);
            const reason = text(row.reason);
            const computerId = text(row.computerId);
            if (status === 'rejected' && reason !== null && MODEL_REFUSALS.has(reason)) {
                return modelRefusal('model_unavailable', reason === 'catalog_unavailable',
                    { reason, requested, available: computerId ? await offered(deps, computerId) : [] });
            }
            // Only the editor's read-back after an applied change; a change in flight (or refused) reports no model.
            const actual = status === 'applied' ? text(record(row.effective).model) : null;
            // The chat stays as the editor left it: the caller never sends to it as the requested model. An applied row is final
            // (control-sync.ts writes it once, read-back included), so a missing read-back never arrives under this key.
            if (status === 'applied' && actual === null) return modelRefusal('model_unverified', false, { requested, actual, sessionId });
            if (status === 'applied' && actual !== requested) return modelRefusal('model_mismatch', false, { requested, actual, sessionId });
            return ok({ sessionId, status, reason, model: await modelOf(deps, async () => computerId, requested, actual) });
        }
        case 'browser.navigate': {
            if (input.url === PROFILE_BROWSER_URL || input.url === PROFILE_BROWSER_URL + '/') {
                return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                    action: { kind: 'open_profile_builder' }, requestId: key,
                }), body => ({
                    status: 'opened', url: body.observed === 'profile_builder' ? PROFILE_BROWSER_URL : null, title: null,
                    browserSessionId: text(body.browserSessionId), expiresAt: text(body.expiresAt),
                    observed: text(body.observed), profileHeadingVisible: body.profileHeadingVisible === true,
                    universeIdentity: 'unverified',
                }));
            }
            const url = String(input.url);
            if (profilePublicUrl(url)) {
                return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                    action: { kind: 'open_public_url', url }, requestId: key,
                    ...(input.browserSessionId ? { browserSessionId: String(input.browserSessionId) } : {}),
                }), body => ({ status: 'opened', ...publicPage(body) }));
            }
            const stagingOrigin = parseBrowserTestUrl(url)?.origin;
            if (stagingOrigin !== PROFILE_BROWSER_ORIGIN && stagingOrigin !== BROWSER_STAGING_OS) {
                return { status: 403, body: { error: { code: 'destination_denied', retryable: false } } };
            }
            return receiverReply(await deps.browserOpen(String(input.computerId), { requestId: key, url, timeoutMs: BROWSER_OPEN_TIMEOUT_MS }),
                body => ({ status: 'opened', mode: 'isolated', url: text(body.finalUrl), title: text(body.title), httpStatus: body.httpStatus ?? null }));
        }
        case 'browser.observe':
            if (input.publicPage === true) {
                return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                    action: { kind: 'read_public_page' }, browserSessionId: String(input.browserSessionId),
                }), publicPage);
            }
            const fixed = input.browserSessionId === undefined
                ? await deps.browserObserve(String(input.computerId), {})
                : await deps.browserProfileOpen(String(input.computerId), { browserSessionId: String(input.browserSessionId) });
            return receiverReply(fixed, body => ({
                observed: text(body.observed), profileHeadingVisible: body.profileHeadingVisible === true,
                browserSessionId: text(body.browserSessionId), expiresAt: text(body.expiresAt), universeIdentity: 'unverified',
            }));
        case 'browser.click':
            return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                action: { kind: 'click_public_element', ref: String(input.ref) },
                requestId: key, browserSessionId: String(input.browserSessionId),
            }), body => ({ status: 'opened', ...publicPage(body) }));
        case 'browser.type':
            return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                action: { kind: 'type_public_element', ref: String(input.ref), text: String(input.text) },
                requestId: key, browserSessionId: String(input.browserSessionId),
            }), body => ({ status: 'opened', ...publicPage(body) }));
        case 'browser.screenshot':
            // The receiver admitted only a same-handle JPEG capture with no page text.
            return receiverReply(await deps.browserProfileOpen(String(input.computerId), {
                action: { kind: 'capture_public_page' }, browserSessionId: String(input.browserSessionId),
            }), body => {
                const image = record(body.image);
                return { observed: body.observed, url: body.url, title: body.title, browserSessionId: body.browserSessionId,
                    expiresAt: body.expiresAt, image: { mime: image.mime, data: image.data } };
            });
    }
}
