/**
 * TRACE-PLAN Phase 0 item 2: one JSON line per GW-1 tunnel delete. Before this, all seven call sites swallowed the
 * Worker's answer, so "who removed this computer's tunnel, and did the Worker agree" had no app-side record
 * (incident da062ae8: a tunnel record went missing and no log said whether the app had fenced it).
 *
 * The line carries bounded fields only: the site, the first eight characters of the computer id, the epoch pair, the
 * Worker's verdict (`ok`, HTTP status or null for a transport failure) and the ambient session trace. Never the
 * sandbox id (`guac-<user16>-...` embeds the owner), the owner, a token or a body.
 *
 * Behaviour is unchanged: the result (or the rejection) is returned exactly as `deleteTunnel` gave it, and a logging
 * failure never reaches the caller.
 */
import { stampTrace } from '../trace-context';
import type { TunnelClient } from './aws-enroll';

/** Which fence deleted the tunnel. One value per call site; adding a site adds a value. */
export type TunnelDeleteSite =
    | 'receipt_stop_fence' | 'receipt_volume_release' | 'guest_stop_release'
    | 'rebase_generation' | 'failed_release_park' | 'pool_adopt_stall' | 'pool_release_recovery';

type DeleteRequest = Parameters<TunnelClient['deleteTunnel']>[1];
type DeleteResult = Awaited<ReturnType<TunnelClient['deleteTunnel']>>;

function logDelete(site: TunnelDeleteSite, request: DeleteRequest, outcome: { ok: boolean; status: number | null; threw?: true }, startedAt: number): void {
    try {
        const computer = typeof request.computerId === 'string' ? request.computerId.toLowerCase().slice(0, 8) : null;
        console.info(JSON.stringify(stampTrace({
            event: 'aws-tunnel-delete', site, computer,
            generation: Number.isSafeInteger(request.generation) ? request.generation : null,
            leaseEpoch: Number.isSafeInteger(request.leaseEpoch) ? request.leaseEpoch : null,
            ok: outcome.ok, status: outcome.status, ...(outcome.threw ? { threw: true } : {}), ms: Date.now() - startedAt,
        })));
    } catch { /* A log line never changes a fence. */ }
}

/** `tunnels.deleteTunnel(owner, request)`, plus its one log line. Returns or rejects exactly as the client did. */
export async function deleteTunnelLogged(tunnels: Pick<TunnelClient, 'deleteTunnel'>, site: TunnelDeleteSite,
    owner: { userId: string }, request: DeleteRequest): Promise<DeleteResult> {
    const startedAt = Date.now();
    let result: DeleteResult;
    try {
        result = await tunnels.deleteTunnel(owner, request);
    } catch (error) {
        logDelete(site, request, { ok: false, status: null, threw: true }, startedAt);
        throw error;
    }
    const status = typeof result?.status === 'number' && Number.isSafeInteger(result.status) ? result.status : null;
    logDelete(site, request, { ok: result?.ok === true, status }, startedAt);
    return result;
}
