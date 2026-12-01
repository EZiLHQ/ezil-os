/**
 * `browser.status`: what Profile Builder may say about its computer's browser while it starts. Read-only: it never starts,
 * wakes or renews a computer, opens no tab and reads no page. Each milestone is something observed, or `unavailable`.
 * There is no percent: nothing here measures one.
 *
 * - `stage`: the recorded lifecycle stage (`computer.progress`, owner-scoped; a Cloudflare computer records none).
 * - `browser`: one signed readiness probe through the presenter's browser receiver, which keeps its signature, presenter
 *   origin, ownership and placement checks and rechecks placement after the answer. `ready` and `not_ready` are the
 *   sidecar's own closed answers; anything else (computer not running, a desktop image or host that cannot answer,
 *   placement changed, an outage) is `unavailable`.
 *
 * `tools`: `available` only on `ready`; `unavailable` while the browser is observed not ready; `unverified` when readiness
 * could not be observed, where the browser ops' own refusals remain the gate (so an older desktop keeps today's tools).
 */
import type { OperationDeps, OperationReply } from './operations';
import { procedureFailure } from './operations';

/** How long Universe waits before asking again while the browser is not ready or not observed. */
export const BROWSER_STATUS_RETRY_MS = 2_000;

const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export async function browserStatus(computerId: string, deps: Pick<OperationDeps, 'call' | 'browserProfileOpen'>,
    now: () => number = Date.now): Promise<OperationReply> {
    let progress: Record<string, unknown>;
    try {
        progress = record(await deps.call('computer.progress', 'query', { computerId }));
    } catch (error) {
        throw procedureFailure(error);
    }
    const stage = typeof progress.stage === 'string' ? progress.stage : 'unavailable';

    let browser: 'ready' | 'not_ready' | 'unavailable' = 'unavailable';
    try {
        const probe = await deps.browserProfileOpen(computerId, { action: { kind: 'check_browser_readiness' } });
        const body = record(probe.body);
        if (probe.status === 200 && body.ok === true && body.observed === 'browser_ready') browser = 'ready';
        else if (probe.status === 409 && body.ok === false && body.error === 'browser_not_ready') browser = 'not_ready';
    } catch { /* Not observed. */ }

    const ready = browser === 'ready';
    return {
        status: 200,
        body: {
            computerId, ready,
            readiness: ready ? 'ready' : browser === 'not_ready' ? 'not_ready' : 'unobserved',
            tools: ready ? 'available' : browser === 'not_ready' ? 'unavailable' : 'unverified',
            milestones: { stage, browser },
            observedAt: new Date(now()).toISOString(),
            retryAfterMs: ready ? null : BROWSER_STATUS_RETRY_MS,
        },
    };
}
