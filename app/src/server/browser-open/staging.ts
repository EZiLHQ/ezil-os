import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';
import { BROWSER_STAGING_MCP, BROWSER_STAGING_OS, BROWSER_STAGING_WORKER } from '@/server/browser-observe/contract';
import { readSmallBody } from '@/server/browser-observe/receiver';
import { resolveCloudflareBrowserTarget } from '@/server/browser-observe/target';

import { browserTestOrigins } from './contract';
import { handleBrowserOpen, type BrowserPrincipal } from './receiver';

type Verify = (headers: Headers, input: string, procedure: string, scope: string) => Promise<BrowserPrincipal | null>;

/**
 * The staging browser open-url receiver with its Worker hop, for any caller that brings its own `verify`: the EZiL MCP
 * route (EZiL-Delegation) and the Universe Profile Builder endpoint (its verified presenter). Same switches, origin
 * allow-list, placement and signed Worker call for both.
 */
export function stagingBrowserOpen(request: Request, verify: Verify): Promise<Response> {
    const secret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim();
    const allowedOrigins = browserTestOrigins(process.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS);
    return handleBrowserOpen(request, {
        enabled: process.env.EZIL_DELEGATED_BROWSER_OPEN_URL === 'enabled'
            && process.env.EZIL_DELEGATION_ISSUER === BROWSER_STAGING_MCP
            && process.env.EZIL_DELEGATION_AUDIENCE === BROWSER_STAGING_OS
            && process.env.CLOUDFLARE_GUACAMOLE_WORKER_URL?.replace(/\/$/, '') === BROWSER_STAGING_WORKER
            && Boolean(secret) && allowedOrigins.size > 0,
        allowedOrigins,
        verify,
        target: (principal, computerId) => resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-open-url-v1'),
        async open({ userId }, computerId, target, input, signal) {
            const endpoint = new URL('/sandbox/' + target.sandboxId + '/browser-open-url', BROWSER_STAGING_WORKER);
            const body = JSON.stringify({ binding: target.binding, ...input });
            const signature = mintPreviewTokenV2(secret!, {
                ts: Date.now(), sandboxId: target.sandboxId, computerId, userId,
                provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0,
            }, { method: 'POST', path: endpoint.pathname, body });
            const response = await fetch(endpoint, {
                method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs + 5000)]),
                redirect: 'error', cache: 'no-store',
                headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: signature },
            });
            return JSON.parse(await readSmallBody(response, 4096)) as unknown;
        },
    });
}
