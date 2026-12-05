import { randomUUID } from 'node:crypto';
import type { ControlTarget } from './aws-control-auth';
import type { ClaudePanelModels } from './claude-panel-models';
import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from './preview-token-v2';

/**
 * "Open Claude Code with EZiL": the owner's deliberate request to run the official Claude Code panel in their AWS
 * computer's editor on the EZiL AI plan (the managed route). The app sends the Worker's owner-intent route,
 * `POST /sandbox/:name/panel-intent` (worker/src/aws-panel-intent.ts), one fresh operation per click:
 *
 *   * signed with the v2 envelope over the EXACT body string sent (preview-token-v2.ts), with the claims of the
 *     placement the session user owns (aws-control-auth.ts `controlTargetFor`): the Worker rechecks that the token's
 *     user owns the sandbox and that the claims are the computer's live tunnel epoch;
 *   * the body is only `{operationId, models}`. The Worker, not the app, chooses the owner, the binding, the boot, the
 *     launch budget and the window, and signs the intent the host verifies (infra/host-agent/.../panel_intent.py);
 *   * never retried with the same operationId (the host refuses a re-signed operation as replayed), and never sent
 *     on a timer: each start or renewal is one click. The answer's `notAfter` is when it ends.
 *
 * This is separate from the personal route: the extension's own Anthropic sign-in inside the editor is the user's,
 * and nothing here reads or changes it. Without a live intent the host serves no panel socket, so the extension runs
 * the user's own CLI as before.
 */

export { claudePanelModels, type ClaudePanelEnv, type ClaudePanelModels } from './claude-panel-models';

/** The Worker's and the host's operation id rule (aws-panel-intent.ts UUID, panel_intent.py UUID_RE). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUEST_TIMEOUT_MS = 20_000;

export const CLAUDE_PANEL_CODES = ['unsupported', 'not_enabled', 'model_not_offered', 'computer_changed', 'unavailable'] as const;
export type ClaudePanelCode = typeof CLAUDE_PANEL_CODES[number];

export type ClaudePanelIntentResult =
    | { ok: true; operationId: string; notAfter: number }
    | { ok: false; code: ClaudePanelCode };

export async function requestClaudePanelIntent(
    workerUrl: string,
    secret: string,
    target: ControlTarget,
    models: ClaudePanelModels | null,
    opts: { fetch?: typeof fetch; now?: () => number; operationId?: () => string; signal?: AbortSignal } = {},
): Promise<ClaudePanelIntentResult> {
    const refuse = (code: ClaudePanelCode): ClaudePanelIntentResult => {
        console.info(`[claude-panel-intent] code=${code}`);
        return { ok: false, code };
    };
    if (target.auth.kind !== 'v2' || target.auth.claims.provider !== 'aws-ec2') return refuse('unsupported');
    if (!models) return refuse('not_enabled');
    if (!secret.trim() || !workerUrl.trim()) return refuse('unavailable');
    const claims = target.auth.claims;
    let endpoint: URL;
    try { endpoint = new URL(`${workerUrl.trim().replace(/\/$/, '')}/sandbox/${claims.sandboxId}/panel-intent`); }
    catch { return refuse('unavailable'); }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        return refuse('unavailable');
    }
    const operationId = (opts.operationId ?? randomUUID)();
    if (!UUID.test(operationId)) return refuse('unavailable');
    const body = JSON.stringify({ operationId, models: { foreground: models.foreground, small: models.small } });
    try {
        const token = mintPreviewTokenV2(secret, { ts: (opts.now ?? Date.now)(), ...claims },
            { method: 'POST', path: endpoint.pathname, body });
        const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
            : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const response = await (opts.fetch ?? fetch)(endpoint.toString(), {
            method: 'POST', body, redirect: 'error', cache: 'no-store', signal,
            headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: token },
        });
        const data = await response.json().catch(() => null) as
            { ok?: unknown; outcome?: unknown; error?: unknown; operationId?: unknown; notAfter?: unknown } | null;
        if (response.status === 201 && data?.ok === true && data.outcome === 'intent_delivered'
            && data.operationId === operationId && typeof data.notAfter === 'number' && Number.isSafeInteger(data.notAfter)) {
            console.info('[claude-panel-intent] code=intent_delivered');
            return { ok: true, operationId, notAfter: data.notAfter };
        }
        if (response.status === 404 && data?.error === 'panel_intent_disabled') return refuse('not_enabled');
        if (response.status === 403 && data?.outcome === 'model_not_offered') return refuse('model_not_offered');
        if (response.status === 409) return refuse('computer_changed');
        return refuse('unavailable');
    } catch {
        return refuse('unavailable');
    }
}
