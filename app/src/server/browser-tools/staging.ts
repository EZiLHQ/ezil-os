import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';

import { BROWSER_STAGING_WORKER } from '../browser-observe/contract';
import { readSmallBody } from '../browser-observe/receiver';
import type { BrowserTarget } from '../browser-observe/target';
import { browserToolReceipt, type BrowserToolCall, type BrowserToolReceipt } from './contract';

/**
 * The EZiL Browser app's transport for the shared `ezil-browser-tools/1` tools (`POST /api/shell/browser-tools`;
 * its switch is `./gate`).
 *
 * A call crosses the staging Worker (`/sandbox/<id>/browser-observe`, deadline 8 s), the AWS host edge (the signed
 * `profile-browser` relay, 9 s) and reaches the desktop sidecar's one session service on its `app` lane, so a URL
 * operation's timeout is capped at 6 s here and again in the sidecar.
 */

export const SHELL_BROWSER_TOOLS_TIMEOUT_MS = 6_000;
// A snapshot is at most 16 elements of a 22-character ref and an 80-character label, plus a page URL and title.
const RESULT_MAX_BYTES = 8_192;

/** The app channel's bound: a URL operation's timeout is capped to fit the Worker and the host edge. */
export function shellBrowserToolCall(call: BrowserToolCall): BrowserToolCall {
    if (typeof call.body.timeoutMs !== 'number') return call;
    const timeoutMs = Math.min(call.body.timeoutMs, SHELL_BROWSER_TOOLS_TIMEOUT_MS);
    return { ...call, timeoutMs, body: { ...call.body, timeoutMs } };
}

export const browserToolFailure = (runId: string, error: string, stage: string, retryable = false): BrowserToolReceipt =>
    ({ ok: false, runId, error, stage, retryable });

/**
 * One call, relayed with the server-derived binding and v2 claims for the owner's live AWS placement. The answer is
 * rebuilt from closed fields by the shared receipt check; anything else is `browser_unavailable` (retryable: the same
 * request ID returns the sidecar's recorded result, or `request_pending`).
 */
export async function relayShellBrowserTool(target: BrowserTarget, owner: { userId: string; computerId: string },
    requestId: string, call: BrowserToolCall, signal: AbortSignal): Promise<BrowserToolReceipt> {
    const unavailable = browserToolFailure(requestId, 'browser_unavailable', 'runtime', true);
    const secret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim();
    if (!target.aws || !secret) return unavailable;
    const endpoint = new URL('/sandbox/' + target.sandboxId + '/browser-observe', BROWSER_STAGING_WORKER);
    const body = JSON.stringify({ binding: target.binding, browserTool: { operation: call.operation, requestId, ...call.body } });
    const signature = mintPreviewTokenV2(secret, {
        ts: Date.now(), sandboxId: target.sandboxId, computerId: owner.computerId, userId: owner.userId,
        provider: 'aws-ec2', store: '', generation: target.aws.generation, leaseEpoch: target.aws.leaseEpoch,
    }, { method: 'POST', path: endpoint.pathname, body });
    try {
        const response = await fetch(endpoint, {
            method: 'POST', body, redirect: 'error', cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: signature },
        });
        if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            return unavailable;
        }
        return browserToolReceipt(JSON.parse(await readSmallBody(response, RESULT_MAX_BYTES)), requestId, call) ?? unavailable;
    } catch { return unavailable; }
}
