import type { db as database } from '@/server/db';
import { listModels } from '@/server/agent-session/control-store';
import { findDefaultLiveComputer } from '@/server/api/routers/computer-store';
import { BROWSER_STAGING_WORKER } from '@/server/browser-observe/contract';
import { readSmallBody } from '@/server/browser-observe/receiver';
import type { PrepareProfileEditor, ProfileEditorAdmission } from '@/server/computer-start/start';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { readPlacement } from '@/server/lib/compute/placement';
import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';
import { NO_EDITOR_ANSWER } from './operations';
import { presenterEnabled } from './presenter';

const unavailable = (): ProfileEditorAdmission => ({ allowed: false, reason: 'editor_admission_unavailable' });
/** The attended Code path's grant, and the explicit (`forEditor`) private workbench grant, at the same Worker route. */
export const PROFILE_EDITOR_PURPOSE = { attended: 'universe-profile-editor-v1', agent: 'universe-profile-agent-v1' } as const;

/** Only the verified staging presenter installs this callback, invoked after the ordinary start checks and pin. */
export async function admitProfileEditor(db: typeof database, userId: string, id: string, provider: Parameters<PrepareProfileEditor>[1],
    request: Parameters<PrepareProfileEditor>[2] = { forEditor: false }): Promise<ProfileEditorAdmission> {
    const forEditor = request.forEditor === true;
    const { EZIL_UNIVERSE_PROFILE_TOOLS, EZIL_DELEGATION_AUDIENCE } = process.env;
    if (!presenterEnabled({ EZIL_UNIVERSE_PROFILE_TOOLS, EZIL_DELEGATION_AUDIENCE })
        || process.env.CLOUDFLARE_GUACAMOLE_WORKER_URL?.replace(/\/$/, '') !== BROWSER_STAGING_WORKER) return unavailable();
    const computerId = id.toLowerCase();
    const secret = process.env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim();
    if (!secret) return unavailable();

    try {
        // Same default choice as computer.ensure, including a recently-opened higher slot. This read cannot create.
        const owned = await findDefaultLiveComputer(db, userId);
        if (!owned || owned.id !== computerId || owned.userId !== userId) return { allowed: false, reason: 'editor_default_computer_required' };
        const { record } = await readPlacement(db, computerId, userId);
        if (!record || record.provider !== provider) return { allowed: false, reason: 'editor_placement_changed' };
        if (provider === 'cloudflare' && (record.leaseEpoch !== 0 || ![0, 1].includes(record.generation)
            || !['STOPPED', 'RUNNING'].includes(record.state))) return { allowed: false, reason: 'editor_placement_changed' };

        // An explicit request always asks the Worker, so it can grant or renew: a connected ordinary editor proves no
        // private grant. Otherwise an active statically enabled editor needs no dynamic permission, on either provider.
        if (!forEditor) {
            const editor = await listModels(db, userId, computerId);
            const connected = (editor.catalog === 'available' && editor.accountScoped === true)
                || (editor.catalog === 'unavailable' && !!editor.reason && !editor.reason.startsWith(NO_EDITOR_ANSWER));
            if (connected) return provider === 'cloudflare' ? { allowed: true, generation: record.generation as 0 | 1 } : { allowed: true };
        }
        // Preserve the normal AWS start. Static cohorts may connect after boot; no dynamic AWS authority is issued, so an
        // explicit request answers this reason too, never a silent grant.
        if (provider === 'aws-ec2') return { allowed: true, reason: 'aws_static_editor_targets_only' };

        const generation = record.generation as 0 | 1;
        const sandboxId = deriveGuacamoleSandboxId(userId, computerId);
        const path = '/sandbox/' + sandboxId + '/profile-editor-admission';
        const body = JSON.stringify({ purpose: forEditor ? PROFILE_EDITOR_PURPOSE.agent : PROFILE_EDITOR_PURPOSE.attended });
        const signature = mintPreviewTokenV2(secret, {
            ts: Date.now(), sandboxId, computerId, userId, provider: 'cloudflare', store: '', generation, leaseEpoch: 0,
        }, { method: 'POST', path, body });
        const response = await fetch(new URL(path, BROWSER_STAGING_WORKER), {
            method: 'POST', body, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
            headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: signature },
        });
        if (response.status === 403) return { allowed: false, reason: 'editor_admission_refused' };
        if (response.status !== 200) return unavailable();
        const receipt = JSON.parse(await readSmallBody(response, 1024)) as Record<string, unknown> | null;
        if (receipt?.ok !== true || typeof receipt.expiresAt !== 'number' || !Number.isSafeInteger(receipt.expiresAt)
            || receipt.expiresAt <= Date.now() || typeof receipt.requiresRestart !== 'boolean') return unavailable();
        return receipt.requiresRestart ? { allowed: false, reason: 'editor_owner_restart_required' } : { allowed: true, generation };
    } catch {
        return unavailable();
    }
}
