import { TRPCError } from '@trpc/server';
import { resolveCloudflareGuacamoleConfig } from '@/server/lib/cloudflare-guacamole-provider';
import type { ControlTarget } from '@/server/lib/compute/aws-control-auth';
import type { ComputerRef } from '@/server/lib/compute/provider';
import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';
import type { AppManifest } from '../../../../sdk/src/app-manifest';

type AppRequest =
    | { action: 'status'; body: Record<string, never> }
    | { action: 'install'; body: { manifest: AppManifest } }
    | { action: 'uninstall' | 'open'; body: { appId: string } };

export interface WorkerAppStatus {
    apps: { id: string; version: string; sha256: string }[];
    tooLarge: boolean;
}

export function requestAppAction(target: ControlTarget, computer: ComputerRef, operation: AppRequest & { action: 'status' }): Promise<WorkerAppStatus>;
export function requestAppAction(target: ControlTarget, computer: ComputerRef, operation: AppRequest): Promise<unknown>;
export async function requestAppAction(target: ControlTarget, computer: ComputerRef, operation: AppRequest) {
    const config = resolveCloudflareGuacamoleConfig();
    const secret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim();
    if (target.auth.kind === 'v2' && target.auth.claims.provider === 'aws-ec2') {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'apps_unsupported_provider' });
    }
    if (!config.isConfigured || !secret) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'apps_unavailable' });

    const endpoint = new URL(`/sandbox/${encodeURIComponent(target.sandboxName)}/apps/${operation.action}`, config.workerUrl);
    const body = JSON.stringify(operation.body);
    const token = mintPreviewTokenV2(secret, {
        ts: Date.now(), userId: computer.userId, computerId: computer.computerId, sandboxId: target.sandboxName,
        provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0,
    }, { method: 'POST', path: endpoint.pathname, body });
    let response: Response;
    let result: Record<string, unknown> | null;
    try {
        response = await fetch(endpoint, { method: 'POST', body, redirect: 'error', cache: 'no-store',
            signal: AbortSignal.timeout(operation.action === 'status' ? 8000 : 255_000),
            headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: token } });
        result = await response.json();
    } catch {
        // The runtime may have finished. Keep the operation pending until its restore references can be read.
        throw new TRPCError({ code: 'TIMEOUT', message: 'apps_result_unknown' });
    }
    if (!response.ok || result?.ok !== true) {
        const code = result?.error;
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message:
            typeof code === 'string' && /^(apps?_[a-z0-9_]{1,64}|runtime_not_running|checksum_mismatch)$/.test(code) ? code : 'apps_operation_failed' });
    }
    if (operation.action !== 'status') return;
    if (!Array.isArray(result.apps) || !result.apps.every((ref) => ref && typeof ref.id === 'string'
        && typeof ref.version === 'string' && typeof ref.sha256 === 'string')) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'apps_invalid_status' });
    }
    return { apps: result.apps as WorkerAppStatus['apps'], tooLarge: result.tooLarge === true };
}
