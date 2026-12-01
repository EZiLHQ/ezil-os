import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';

import { browserTestOrigins } from '../browser-open/contract';
import { PROFILE_BROWSER_ORIGIN, BROWSER_STAGING_MCP, BROWSER_STAGING_OS, BROWSER_STAGING_WORKER, BROWSER_PUBLIC_CAPTURE_MAX_BYTES,
    BROWSER_PUBLIC_RESULT_MAX_BYTES, BROWSER_UI_RESULT_MAX_BYTES } from './contract';
import { handleBrowserObserve, readSmallBody } from './receiver';
import { resolveCloudflareBrowserTarget, resolveProfileBrowserTarget, type BrowserTarget } from './target';

type Verify = (headers: Headers, input: string, procedure: string, scope: string) => Promise<{ userId: string; clientId: string } | null>;
const PUBLIC_PAGE_ACTIONS = new Set<string>(['open_public_url', 'read_public_page', 'click_public_element', 'type_public_element']);

/**
 * The staging browser observe/control receiver with its Worker hop, for any caller that brings its own `verify`: the
 * EZiL MCP route (EZiL-Delegation) and the Universe Profile Builder endpoint (its verified presenter).
 */
export function stagingBrowserObserve(request: Request, verify: Verify): Promise<Response> {
    return stagingBrowserReceiver(request, verify, false);
}

/** Only the verified Universe presenter route calls this adapter; the external route always uses stagingBrowserObserve. */
export function stagingProfileBrowserOpen(request: Request, verify: Verify): Promise<Response> {
    return stagingBrowserReceiver(request, verify, true);
}

function stagingBrowserReceiver(request: Request, verify: Verify, profileOpen: boolean): Promise<Response> {
    const secret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim();
    const stagingConfigured = process.env.EZIL_DELEGATION_ISSUER === BROWSER_STAGING_MCP
            && process.env.EZIL_DELEGATION_AUDIENCE === BROWSER_STAGING_OS
            && process.env.CLOUDFLARE_GUACAMOLE_WORKER_URL?.replace(/\/$/, '') === BROWSER_STAGING_WORKER
            && Boolean(secret);
    return handleBrowserObserve(request, {
        profileOpen: profileOpen && stagingConfigured && process.env.EZIL_DELEGATED_BROWSER_OPEN_URL === 'enabled'
            && browserTestOrigins(process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS).has(PROFILE_BROWSER_ORIGIN),
        enabled: !profileOpen && stagingConfigured && process.env.EZIL_DELEGATED_BROWSER_OBSERVE === 'enabled',
        controlEnabled: !profileOpen && stagingConfigured && process.env.EZIL_DELEGATED_BROWSER_CONTROL === 'enabled',
        now: Date.now,
        verify,
        target: (principal, computerId) => profileOpen ? resolveProfileBrowserTarget(principal, computerId)
            : resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1'),
        async observe({ userId }, computerId, target: BrowserTarget, input) {
            const endpoint = new URL('/sandbox/' + target.sandboxId + '/browser-observe', BROWSER_STAGING_WORKER);
            const body = JSON.stringify({ binding: target.binding, ...input });
            const signature = mintPreviewTokenV2(secret!, {
                ts: Date.now(), sandboxId: target.sandboxId, computerId, userId,
                provider: target.aws ? 'aws-ec2' : 'cloudflare', store: '',
                generation: target.aws?.generation ?? 0, leaseEpoch: target.aws?.leaseEpoch ?? 0,
            }, { method: 'POST', path: endpoint.pathname, body });
            const response = await fetch(endpoint, {
                method: 'POST', body, signal: AbortSignal.timeout(10_000), redirect: 'error', cache: 'no-store',
                headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: signature },
            });
            const kind = 'action' in input ? input.action.kind : undefined;
            const readiness = profileOpen && kind === 'check_browser_readiness';
            if (!response.ok) {
                void response.body?.cancel().catch(() => {});
                // For the readiness probe the hop's status is the observation: 409 is the Worker finding no running
                // desktop for this placement; 400, 401 and 404 are a host or configuration that cannot answer it.
                if (readiness && response.status === 409) return { ok: false, error: 'browser_desktop_not_running' };
                if (readiness && [400, 401, 404].includes(response.status)) return { ok: false, error: 'browser_readiness_unsupported' };
                return { ok: false, error: "browser_unavailable" };
            }
            const limit = profileOpen && kind === 'capture_public_page' ? BROWSER_PUBLIC_CAPTURE_MAX_BYTES
                : profileOpen && kind && PUBLIC_PAGE_ACTIONS.has(kind) ? BROWSER_PUBLIC_RESULT_MAX_BYTES
                    : !profileOpen && kind ? BROWSER_UI_RESULT_MAX_BYTES : 2048;
            const output = JSON.parse(await readSmallBody(response, limit)) as unknown;
            // A desktop image from before the probe answers it as an unknown action.
            if (readiness && JSON.stringify(output) === '{"ok":false,"error":"browser_invalid_request"}') {
                return { ok: false, error: 'browser_readiness_unsupported' };
            }
            return output;
        },
    });
}
