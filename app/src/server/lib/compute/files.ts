/**
 * OS server → Worker: the Files surface (issue #455).
 *
 *   signed v2 POST /sandbox/<name>/files/<op>   (worker/src/files.ts)
 *
 * The browser never talks to the Worker. Each `/api/shell/files/*` route
 * authenticates with `createTRPCContext` → `filesRouter.createCaller` (the
 * procedure is not on public `appRouter`, so the capped routes are the only way
 * in), and the procedure resolves the computer FROM THE CALLER (`pickDefaultComputer` over
 * `liveComputersOf(ctx.user.id)`) — the request carries no computer id, no
 * sandbox name and no bucket prefix, so there is nothing for a caller to
 * substitute. This module then:
 *
 * - refuses an AWS computer with the named `files_unsupported_provider` (409)
 *   before any network call: its container is not reachable from the Worker, and
 *   a named refusal is what the app shows. It never hangs;
 * - serialises the body ONCE and signs exactly those bytes — the Worker re-reads
 *   the same string, so a re-serialisation could not silently change it;
 * - bounds the request (`FILES_MAX_BODY_BYTES`, one chunk) and the answer
 *   (`FILES_RESPONSE_MAX_BYTES`), reading both as a stream and cancelling at the
 *   cap, so a compromised or buggy container cannot stream an unbounded body
 *   through the OS server;
 * - accepts only the Worker's closed error set. Anything else — a provider body,
 *   a proxy error page, a code it does not know — becomes `files_failed`, never
 *   forwarded text.
 */

import { deriveGuacamoleSandboxId, CORRELATION_HEADER } from '../cloudflare-guacamole-provider';
import { traceHeaders } from '../trace-context';
import type { ControlTarget } from './aws-control-auth';
import type { ComputerRef } from './provider';
import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from './preview-token-v2';

/** The operations the Worker implements; a route cannot ask for another. */
export const FILES_OPS = ['list', 'stat', 'get', 'put', 'mkdir', 'move', 'delete'] as const;
export type FilesOp = (typeof FILES_OPS)[number];

/**
 * The Worker's closed error set (`worker/src/files.ts` FILES_ERRORS). Kept as a
 * literal here because this is a deployed boundary, not an import: the app must
 * refuse a code it does not know rather than pass it on. `files.test.ts` reads
 * the Worker's own list and fails if these two ever drift.
 */
export const FILES_ERROR_CODES = [
    'files_checksum_mismatch',
    'files_changed',
    'files_exists',
    'files_failed',
    'files_invalid_request',
    'files_is_a_directory',
    'files_no_space',
    'files_not_a_directory',
    'files_not_a_file',
    'files_not_found',
    'files_outside_root',
    'files_parent_missing',
    'files_permission_denied',
    'files_root_unavailable',
    'files_runtime_not_running',
    'files_timeout',
    'files_too_large',
    'files_unsupported_provider',
    'files_workspace_not_ready',
] as const;
export type FilesErrorCode = (typeof FILES_ERROR_CODES)[number];

/** Mirrors the Worker's signed-body cap: one 64 KiB chunk plus its keys. */
export const FILES_MAX_BODY_BYTES = 128 * 1024;
/**
 * A listing page is the largest answer there is; anything bigger is refused,
 * not read. The Worker's page is at most 500 entries (`FILES_LIST_MAX_LIMIT`),
 * each a name of at most 255 bytes whose worst-case JSON escaping is six bytes
 * per byte plus ~100 bytes of fields — under 900 KB for a whole page, so 2 MiB
 * is generous and still bounded. 256 KiB was not enough for a real directory of
 * long non-ASCII names, which turned a valid page into `files_failed`.
 */
export const FILES_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The route's own budget: every `/api/shell/files/*` route sets `maxDuration`
 * from one of these, and the platform terminates the handler at it.
 */
export const FILES_READ_TIMEOUT_MS = 35_000;
export const FILES_MUTATE_TIMEOUT_MS = 75_000;
/**
 * The Worker bounds each op in the container at 20 s (60 s for a mutation:
 * `FILES_EXEC_TIMEOUT_MS` / `FILES_MUTATE_TIMEOUT_MS` in `worker/src/files.ts`).
 * The transport budget adds this margin for opening a session and for the
 * answer, and `FILES_ROUTE_HEADROOM_MS` keeps it INSIDE the route's own budget:
 * a hung Worker must come back as `files_timeout` (504), not be killed by the
 * platform before the handler can answer at all.
 */
export const FILES_TRANSPORT_MARGIN_MS = 10_000;
export const FILES_ROUTE_HEADROOM_MS = 5_000;
/**
 * The platform's `maxDuration` for these routes — the same numbers the seven
 * Route Handlers declare literally, because Next reads them statically.
 *
 * 🔴 It is measured from the handler's ENTRY, so the transport's deadline has to
 * start there too: authentication and the caller's computer lookup run first,
 * and a budget that started after them would let a hung Worker outlive the
 * handler, killed by the platform before it could answer `files_timeout` (504).
 */
export const FILES_ROUTE_PLATFORM_MS = { read: FILES_READ_TIMEOUT_MS, mutate: FILES_MUTATE_TIMEOUT_MS } as const;
/** Left for the handler to serialise its answer once the transport gives up. */
export const FILES_ROUTE_ANSWER_MARGIN_MS = 1_000;

/** The instant one request must be done by, counted from the handler's entry. */
export function filesRouteDeadlineAt(op: FilesOp, startedAt: number): number {
    const platform = op === 'move' || op === 'delete' || op === 'mkdir' ? FILES_ROUTE_PLATFORM_MS.mutate : FILES_ROUTE_PLATFORM_MS.read;
    return startedAt + platform - FILES_ROUTE_ANSWER_MARGIN_MS;
}

const ERROR_SET = new Set<string>(FILES_ERROR_CODES);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What the procedure hands the route: the Worker's own answer and the status to return with it. */
export interface FilesForwardResult {
    status: number;
    answer: Record<string, unknown>;
}

/** The refusal shape, so a caller (and a test) can build one without guessing. */
export function filesRefusal(error: FilesErrorCode, status: number): FilesForwardResult {
    return { status, answer: { ok: false, error } };
}

/** True when a page's body is one chunk of base64 plus a digest, or a small control body. */
export function filesBodyWithinBounds(body: unknown): boolean {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    try {
        return Buffer.byteLength(JSON.stringify(body), 'utf8') <= FILES_MAX_BODY_BYTES;
    } catch {
        return false;
    }
}

/** The body's keys that this module will re-check before signing: nothing else is examined. */
function checkPutChunk(body: Record<string, unknown>): FilesErrorCode | null {
    if (typeof body.content !== 'string' || !BASE64.test(body.content)) return 'files_invalid_request';
    if (typeof body.sha256 !== 'string' || !SHA256_HEX.test(body.sha256)) return 'files_invalid_request';
    return null;
}

/**
 * A response body as text, refusing to read past `max` bytes: the stream is
 * cancelled the moment the running total passes it, so a Worker — or a proxy in
 * front of it — cannot make the OS server buffer an unbounded answer. Returns
 * null when the body is too large or cannot be read.
 */
async function readCappedBody(response: Response, max: number): Promise<string | null> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const pieces: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > max) {
                await reader.cancel().catch(() => {});
                return null;
            }
            pieces.push(value);
        }
    } catch {
        await reader.cancel().catch(() => {});
        return null;
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const piece of pieces) {
        bytes.set(piece, at);
        at += piece.byteLength;
    }
    return new TextDecoder().decode(bytes);
}

/**
 * Forward one Files operation to the Worker for a computer this server has
 * ALREADY resolved and authorised. Never throws for a refusal: the caller gets
 * a status and the Worker's own `{ok:false,error}` so the route can return it
 * unchanged.
 */
export async function requestFiles(
    workerUrl: string,
    hmacSecret: string,
    target: ControlTarget,
    computer: ComputerRef,
    op: string,
    body: unknown,
    deps: {
        fetch?: typeof fetch;
        now?: () => number;
        signal?: AbortSignal;
        correlationId?: string;
        /**
         * The epoch millisecond this request must be DONE by — the Route
         * Handler's own `maxDuration` measured from its entry, not from here.
         * Authentication and the computer lookup have already spent part of
         * that budget, and a hung Worker still has to come back as
         * `files_timeout` (504) before the platform kills the handler.
         */
        deadlineAt?: number;
    } = {},
): Promise<FilesForwardResult> {
    if (!(FILES_OPS as readonly string[]).includes(op)) return filesRefusal('files_invalid_request', 400);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return filesRefusal('files_invalid_request', 400);
    // 🔴 A named refusal, not a hang: an AWS computer's container is not reachable from the Worker.
    if (target.auth.kind === 'v2' && target.auth.claims.provider === 'aws-ec2') {
        return filesRefusal('files_unsupported_provider', 409);
    }
    // The target must BE this computer. A mismatch is a server bug, never a caller's to fix.
    if (target.sandboxName !== deriveGuacamoleSandboxId(computer.userId, computer.computerId)) {
        return filesRefusal('files_failed', 502);
    }
    if (!workerUrl.trim() || !hmacSecret.trim()) {
        console.warn('[files] worker URL or HMAC secret is not configured');
        return filesRefusal('files_failed', 503);
    }
    const record = body as Record<string, unknown>;
    if (!filesBodyWithinBounds(record)) return filesRefusal('files_too_large', 413);
    if (op === 'put') {
        const invalid = checkPutChunk(record);
        if (invalid) return filesRefusal(invalid, 400);
    }
    const endpoint = new URL(`/sandbox/${encodeURIComponent(target.sandboxName)}/files/${op}`, workerUrl);
    // Serialised ONCE: the Worker verifies the signature over exactly these bytes.
    const text = JSON.stringify(record);
    const now = deps.now ?? Date.now;
    const claims = target.auth.kind === 'v2' ? target.auth.claims : {
        sandboxId: target.sandboxName, computerId: computer.computerId, userId: computer.userId,
        provider: 'cloudflare' as const, store: '' as const, generation: 0, leaseEpoch: 0,
    };
    let token: string;
    try {
        token = mintPreviewTokenV2(hmacSecret, { ...claims, ts: now() }, { method: 'POST', path: endpoint.pathname, body: text });
    } catch {
        return filesRefusal('files_failed', 502);
    }
    const allowed = (op === 'move' || op === 'delete' || op === 'mkdir' ? FILES_MUTATE_TIMEOUT_MS : FILES_READ_TIMEOUT_MS) - FILES_ROUTE_HEADROOM_MS;
    const budget = deps.deadlineAt === undefined ? allowed : Math.min(allowed, deps.deadlineAt - now());
    if (budget <= 0) return filesRefusal('files_timeout', 504);
    const own = AbortSignal.timeout(budget);
    const active = deps.signal ? AbortSignal.any([deps.signal, own]) : own;
    let response: Response;
    try {
        response = await (deps.fetch ?? fetch)(endpoint, {
            method: 'POST', body: text, redirect: 'error', cache: 'no-store', signal: active,
            headers: {
                'content-type': 'application/json',
                [PREVIEW_TOKEN_V2_HEADER]: token,
                ...(deps.correlationId ? { [CORRELATION_HEADER]: deps.correlationId } : {}),
                ...traceHeaders(),
            },
        });
    } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const timedOut = name === 'TimeoutError' || name === 'AbortError' || active.aborted;
        console.warn('[files] worker transport failed', { op, timedOut });
        return filesRefusal(timedOut ? 'files_timeout' : 'files_failed', timedOut ? 504 : 502);
    }
    const raw = await readCappedBody(response, FILES_RESPONSE_MAX_BYTES);
    if (raw === null) return filesRefusal('files_failed', 502);
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return filesRefusal('files_failed', 502);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return filesRefusal('files_failed', 502);
    const answer = value as Record<string, unknown>;
    if (answer.ok === true) {
        if (!response.ok) return filesRefusal('files_failed', 502);
        return { status: 200, answer };
    }
    if (answer.ok !== false) return filesRefusal('files_failed', 502);
    const error = typeof answer.error === 'string' && ERROR_SET.has(answer.error) ? answer.error as FilesErrorCode : 'files_failed';
    const status = Number.isInteger(response.status) && response.status >= 400 && response.status <= 599 ? response.status : 502;
    // A refusal and its status must agree: a 200 with `ok:false` is not a refusal we can trust.
    if (status < 400) return filesRefusal(error, 502);
    return { status, answer: { ok: false, error } };
}
