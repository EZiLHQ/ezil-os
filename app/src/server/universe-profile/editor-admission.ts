import type { db as database } from '@/server/db';
import { listModels } from '@/server/agent-session/control-store';
import { findDefaultLiveComputer } from '@/server/api/routers/computer-store';
import { BROWSER_STAGING_WORKER } from '@/server/browser-observe/contract';
import { readSmallBody } from '@/server/browser-observe/receiver';
import type { EditorRunningAdmission, PrepareProfileEditor, ProfileEditorAdmission } from '@/server/computer-start/start';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { ImageJobConflictError, readPlacement, readPlacementProvider } from '@/server/lib/compute/placement';
import { mintPreviewTokenV2, PREVIEW_TOKEN_V2_HEADER, type PreviewTokenV2Claims } from '@/server/lib/compute/preview-token-v2';
import { NO_EDITOR_ANSWER } from './operations';
import { presenterEnabled } from './presenter';

const unavailable = (): ProfileEditorAdmission => ({ allowed: false, reason: 'editor_admission_unavailable' });
/** The attended Code path's grant, and the explicit (`forEditor`) private workbench grant, at the same Worker route. */
export const PROFILE_EDITOR_PURPOSE = { attended: 'universe-profile-editor-v1', agent: 'universe-profile-agent-v1' } as const;

/** One signed admission request, minted just before it is sent (the Worker allows 60 s of clock difference). */
async function askWorker(secret: string, claims: Omit<PreviewTokenV2Claims, 'ts'>, purpose: string) {
    const path = '/sandbox/' + claims.sandboxId + '/profile-editor-admission';
    const body = JSON.stringify({ purpose });
    const signature = mintPreviewTokenV2(secret, { ...claims, ts: Date.now() }, { method: 'POST', path, body });
    const response = await fetch(new URL(path, BROWSER_STAGING_WORKER), {
        method: 'POST', body, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
        headers: { 'content-type': 'application/json', [PREVIEW_TOKEN_V2_HEADER]: signature },
    });
    let answer: Record<string, unknown> | null = null;
    try { answer = JSON.parse(await readSmallBody(response, 1024)) as Record<string, unknown> | null; } catch { /* no usable answer */ }
    const receipt = response.status === 200 && answer?.ok === true && typeof answer.expiresAt === 'number' && Number.isSafeInteger(answer.expiresAt)
        && answer.expiresAt > Date.now() && typeof answer.requiresRestart === 'boolean' ? { requiresRestart: answer.requiresRestart } : null;
    return { status: response.status, error: typeof answer?.error === 'string' ? answer.error : null, receipt };
}

/**
 * The explicit AWS request, after the boot answered running: the Worker grants only against the computer's live,
 * origin-verified tunnel epoch, so the claims are the placement read NOW, never the one pinned before the boot.
 * A host whose AMI cannot take the private token (409) is this request's answer only: the computer still runs.
 */
async function admitRunningAws(db: typeof database, userId: string, computerId: string, secret: string): Promise<EditorRunningAdmission> {
    let record;
    try {
        ({ record } = await readPlacement(db, computerId, userId));
    } catch (error) {
        // A rebase holds the computer; its new epoch is admitted by a later explicit start.
        if (error instanceof ImageJobConflictError) return { state: 'pending' };
        throw error;
    }
    if (!record || record.provider !== 'aws-ec2') return { state: 'refused', reason: 'editor_placement_changed' };
    if (record.state !== 'RUNNING' || record.generation < 1 || record.leaseEpoch < 1) return { state: 'pending' };
    // EBS has no v2 object-store claim: '' as every AWS v2 call signs it.
    const answer = await askWorker(secret, {
        sandboxId: deriveGuacamoleSandboxId(record.ownerUserId, record.computerId), computerId: record.computerId, userId: record.ownerUserId,
        provider: 'aws-ec2', store: '', generation: record.generation, leaseEpoch: record.leaseEpoch,
    }, PROFILE_EDITOR_PURPOSE.agent);
    // A capable host may still be running the guest it launched before the profile flag was enabled.
    // Its guarded idle stop permits a later signed start with a fresh boot credential.
    if (answer.receipt) return answer.receipt.requiresRestart ? { state: 'refused', reason: 'editor_runtime_upgrade_pending' } : { state: 'admitted' };
    // Not live yet (502), or the origin still starting / briefly unavailable (503): a later explicit start retries.
    if ((answer.status === 502 && answer.error === 'aws_origin_unavailable') || answer.status === 503) return { state: 'pending' };
    if (answer.status === 409 && answer.error === 'profile_editor_host_unsupported') return { state: 'refused', reason: 'editor_host_unsupported' };
    return { state: 'refused', reason: answer.status === 403 ? 'editor_admission_refused' : 'editor_admission_unavailable' };
}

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
        // An explicit AWS request is admitted after the boot. Before it, only the provider: an image job (rebase) hides
        // the record but must not refuse a start the plain path would run.
        if (forEditor && provider === 'aws-ec2') {
            if (await readPlacementProvider(db, computerId) !== 'aws-ec2') return { allowed: false, reason: 'editor_placement_changed' };
            return { allowed: true, afterRunning: () => admitRunningAws(db, userId, computerId, secret) };
        }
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
        // Preserve the normal AWS start. Static cohorts may connect after boot; no dynamic AWS authority is issued.
        if (provider === 'aws-ec2') return { allowed: true, reason: 'aws_static_editor_targets_only' };

        // Cloudflare is admitted cold, before its boot, for the generation the boot will carry.
        const generation = record.generation as 0 | 1;
        const answer = await askWorker(secret, {
            sandboxId: deriveGuacamoleSandboxId(userId, computerId), computerId, userId, provider: 'cloudflare', store: '', generation, leaseEpoch: 0,
        }, forEditor ? PROFILE_EDITOR_PURPOSE.agent : PROFILE_EDITOR_PURPOSE.attended);
        if (answer.status === 403) return { allowed: false, reason: 'editor_admission_refused' };
        if (!answer.receipt) return unavailable();
        if (!answer.receipt.requiresRestart) return { allowed: true, generation };
        // A running pre-upgrade boot cannot take the grant. The explicit request never restarts it or asks the owner to:
        // nothing boots, and the Worker's guarded idle flush stops it; a later explicit start admits it cold.
        return forEditor ? { allowed: false, reason: 'editor_runtime_upgrade_pending', pending: true } : { allowed: false, reason: 'editor_owner_restart_required' };
    } catch {
        return unavailable();
    }
}
