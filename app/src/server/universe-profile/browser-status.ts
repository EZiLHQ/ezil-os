/**
 * `browser.status`: what Profile Builder may say about its computer's browser while it starts. Read-only: it never starts,
 * wakes or renews a computer, opens no tab and reads no page. Each milestone is something observed, or `unavailable`.
 * There is no percent: nothing here measures one.
 *
 * - `stage`: the recorded lifecycle stage (`computer.progress`, owner-scoped; a Cloudflare computer records none).
 * - `browser`: one signed readiness probe through the presenter's browser receiver, which keeps its signature, presenter
 *   origin, ownership and placement checks and rechecks placement after the answer:
 *   `ready` / `not_ready` (the sidecar's own answers), `desktop_not_running` (the Worker found no running desktop),
 *   `unsupported` (this host or desktop image cannot answer the probe), else `unavailable` (no usable placement, placement
 *   changed, an outage).
 *
 * `tools`: `available` only on `ready`. `unverified` only where readiness can never be observed (`unsupported`), so the
 * browser ops' own refusals stay the gate there. Everything else, including a computer still booting, is `unavailable`.
 */
import type { OperationDeps, OperationReply } from './operations';
import { procedureFailure } from './operations';

/** Poll intervals. The probe briefly holds the desktop's lifecycle queue, so it is never tight. */
export const BROWSER_STATUS_RETRY_MS = 3_000;
export const DESKTOP_NOT_RUNNING_RETRY_MS = 5_000;

const ANSWERS = {
    browser_not_ready: 'not_ready', browser_desktop_not_running: 'desktop_not_running', browser_readiness_unsupported: 'unsupported',
} as const;
type Browser = 'ready' | 'unavailable' | (typeof ANSWERS)[keyof typeof ANSWERS];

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

    let browser: Browser = 'unavailable';
    try {
        const probe = await deps.browserProfileOpen(computerId, { action: { kind: 'check_browser_readiness' } });
        const body = record(probe.body);
        if (probe.status === 200 && body.ok === true && body.observed === 'browser_ready') browser = 'ready';
        else if (probe.status === 409 && body.ok === false && typeof body.error === 'string' && Object.hasOwn(ANSWERS, body.error)) {
            browser = ANSWERS[body.error as keyof typeof ANSWERS];
        }
    } catch { /* Not observed. */ }

    const ready = browser === 'ready';
    return {
        status: 200,
        body: {
            computerId, ready,
            tools: ready ? 'available' : browser === 'unsupported' ? 'unverified' : 'unavailable',
            milestones: { stage, browser },
            observedAt: new Date(now()).toISOString(),
            retryAfterMs: ready || browser === 'unsupported' ? null
                : browser === 'desktop_not_running' ? DESKTOP_NOT_RUNNING_RETRY_MS : BROWSER_STATUS_RETRY_MS,
        },
    };
}
