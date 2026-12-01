/**
 * `POST /api/first-party/universe/profile-tools/v1`: the Universe staging Profile Builder acting for ONE signed-in builder
 * (receipts contract-final.md + OS amendment). Staging only; off, it is a plain 404.
 *
 * Order, each refusal before any side effect: switch, bounded body, closed envelope (`{"op","input"}`, a known op),
 * Idempotency-Key exactly for a mutating op, the presenter and the builder's own ID token (./presenter.ts), the op's
 * closed input, then the builder's OS account: the existing account linked to that EZiL ID subject, or for a first-time
 * builder the one `ensureMcpAuth0Account` creates under the subject lock (EZiL ID verified email only, never an email
 * match onto an unlinked account). Then one op (./operations.ts).
 *
 * Free of `@/server/db` and `@/env`; the route wires the dependencies.
 */
import { randomUUID } from 'node:crypto';

import { isOperation, OPERATIONS, OperationError, runOperation, type OperationDeps, type OperationReply } from './operations';
import type { PresenterOutcome } from './presenter';

export const MAX_BODY_BYTES = 20_480;
const IDEMPOTENCY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EndpointDeps {
    enabled: boolean;
    readBody: (request: Request) => Promise<Uint8Array>;
    verify: (header: string | null, raw: Uint8Array, op: string, idempotencyKey: string | null) => Promise<PresenterOutcome>;
    /** The OS account id for this verified subject, or null: never a guess. */
    resolveAccount: (subject: string, verifiedEmail: string | null) => Promise<string | null>;
    /**
     * `subject`: this request's verified presenter subject (the builder's EZiL ID); `emailVerified`: EZiL ID verified the
     * token's email, as the browser sign-in bridge requires. Both for the AI credential renewal only.
     */
    operations: (userId: string, jti: string, subject: string, emailVerified: boolean) => OperationDeps;
    audit?: (line: Record<string, unknown>) => void;
}

const REFUSAL_STATUS = { presenter_invalid: 401, subject_token_invalid: 401, subject_mismatch: 403, replayed: 401, unavailable: 503 } as const;

export async function handleProfileTools(request: Request, deps: EndpointDeps): Promise<Response> {
    const requestId = randomUUID();
    let op: string | null = null;
    const reply = (result: OperationReply, outcome: string) => {
        (deps.audit ?? (line => console.info(JSON.stringify(line))))({
            event: 'ezil_universe_profile_tools', request_id: requestId, op, status: result.status, outcome,
        });
        return Response.json(result.body, { status: result.status, headers: { 'cache-control': 'no-store', 'x-request-id': requestId } });
    };
    const fail = (status: number, code: string, retryable = false, reason: string | null = null) =>
        reply({ status, body: { error: { code, retryable, ...(reason ? { reason } : {}) } } }, code);

    if (!deps.enabled) return fail(404, 'not_found');
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.search !== '' || request.headers.get('content-type') !== 'application/json') {
        return fail(400, 'invalid_input');
    }
    let raw: Uint8Array;
    let envelope: Record<string, unknown>;
    try {
        raw = await deps.readBody(request);
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        envelope = parsed as Record<string, unknown>;
    } catch {
        return fail(400, 'invalid_input');
    }
    if (Object.keys(envelope).length !== 2 || !Object.hasOwn(envelope, 'input') || !isOperation(envelope.op)) return fail(400, 'invalid_input');
    const name = envelope.op;
    op = name;
    const spec = OPERATIONS[name];
    const key = request.headers.get('idempotency-key');
    if (spec.mutating ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) return fail(400, 'invalid_input');

    const presented = await deps.verify(request.headers.get('authorization'), raw, name, key);
    if (presented.kind === 'rejected') return fail(REFUSAL_STATUS[presented.code], presented.code, presented.code === 'unavailable');

    const input = spec.input.safeParse(envelope.input);
    if (!input.success) return fail(400, 'invalid_input');

    let userId: string | null;
    try {
        userId = await deps.resolveAccount(presented.subject, presented.verifiedEmail);
    } catch {
        return fail(503, 'unavailable', true);
    }
    if (!userId) return fail(403, 'not_allowed');

    try {
        const result = await runOperation(name, input.data as Record<string, unknown>, key,
            deps.operations(userId, presented.jti, presented.subject, presented.verifiedEmail !== null));
        return reply(result, result.status === 200 ? 'ok' : 'refused');
    } catch (error) {
        if (error instanceof OperationError) return fail(error.status, error.code, error.retryable, error.reason);
        return fail(503, 'unavailable', true);
    }
}
