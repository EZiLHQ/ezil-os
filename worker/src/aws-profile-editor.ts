/**
 * Staging only: an AWS computer's temporary private Code workbench for one signed owner request.
 *
 * Every trusted config push to a host that reports `profileEditor` carries a dormant boot token
 * (`ai.profileEditorToken` -> `EZIL_PROFILE_EDITOR_BOOT_TOKEN`; derived from this boot's AI
 * nonce via `privateEditorNonce`). It authorizes nothing until OS admits an owner's request for
 * this exact live epoch: `POST /sandbox/:name/profile-editor-admission`
 * `{"purpose":"universe-profile-agent-v1"}`, v2-signed by OS. The grant lives on the epoch's
 * tunnel record, so a fence or the next epoch drops it, and it ends 60 min after OS signed it.
 * Only while it is active does `/editor-bridge/v1/profile-grant` answer and the private sync
 * forward (`editor-bridge.ts`, shared with Cloudflare).
 */
import { isComputerId, type AwsProfileGrant, type AwsTunnelRecord } from './aws-origin';
import type { AwsDesktopStatus } from './aws-ice';
import { deriveEditorBridgeToken, privateEditorNonce, type PrivateEditorGrant } from './editor-bridge';
import type { PreviewTokenV2Claims } from './hmac';
import { PROFILE_EDITOR_TTL_MS } from './profile-editor-admission';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** The admission's host status read: OS gives the whole call 5 s, so a slow host answers our 503, never OS's abort. */
export const AWS_PROFILE_ADMISSION_STATUS_TIMEOUT_MS = 3_000;

/**
 * The `ai` fields one config push adds for this boot's nonce: the dormant boot token, only while
 * the staging flag is on and only to a host that reported it accepts the key in the status read
 * for this very push (an older AMI's agent refuses the whole config: `ice_config_invalid`).
 */
export async function awsProfileEditorBootToken(secret: string, sandboxId: string, nonce: string, hostAccepts: boolean,
  enabled: boolean): Promise<{ profileEditorToken?: string }> {
  return hostAccepts && enabled ? { profileEditorToken: await deriveEditorBridgeToken(secret, sandboxId, privateEditorNonce(nonce)) } : {};
}

/** The OS-signed AWS placement, only when it is exactly this live epoch's and names its owner's sandbox. */
export function awsProfileGrantBinding(claims: PreviewTokenV2Claims | undefined, record: AwsTunnelRecord):
  Omit<AwsProfileGrant, 'expiresAt'> | undefined {
  if (!claims || claims.provider !== 'aws-ec2' || !isComputerId(claims.userId) || !isComputerId(claims.computerId)
    || claims.computerId !== record.computerId || claims.sandboxId !== record.sandboxId
    || claims.generation !== record.generation || claims.leaseEpoch !== record.leaseEpoch) return;
  const prefix = (id: string) => id.replaceAll('-', '').slice(0, 16);
  if (record.sandboxId !== `guac-${prefix(claims.userId)}-${prefix(claims.computerId)}`) return;
  return { userId: claims.userId, computerId: claims.computerId, sandboxId: record.sandboxId,
    generation: record.generation, leaseEpoch: record.leaseEpoch, store: claims.store };
}

export interface AwsProfileAdmission {
  record: AwsTunnelRecord;
  claims: PreviewTokenV2Claims | undefined;
  nowMs: number;
  /** GW-5 `desktop` for this epoch (aws-ice.ts readAwsDesktopStatus). */
  readStatus: () => Promise<AwsDesktopStatus>;
  /** The tunnel registry's `profileGrant`: the stored end, or null when refused. */
  storeGrant: (grant: AwsProfileGrant) => Promise<number | null>;
}

/**
 * Metadata only: never starts, restarts or pushes anything. `requiresRestart`: the host's
 * current desktop spec lacks the boot token (it booted before the flag, or was never given an
 * AI config); OS's ordinary AWS restart (`/sandbox/:name/restart`) stages a config with it.
 */
export async function handleAwsProfileEditorAdmission(p: AwsProfileAdmission): Promise<Response> {
  const binding = awsProfileGrantBinding(p.claims, p.record);
  const signedAt = p.claims?.ts;
  if (!binding || !p.record.originVerified || !Number.isSafeInteger(signedAt) || Math.abs(p.nowMs - signedAt!) > 60_000) {
    return json({ ok: false }, 403);
  }
  let status: AwsDesktopStatus;
  try {
    status = await p.readStatus();
  } catch {
    return json({ ok: false }, 503);
  }
  // An older AMI's agent refuses the boot token: no grant it could never use.
  if (status.profileEditor !== true) return json({ ok: false, error: 'profile_editor_host_unsupported' }, 409);
  const expiresAt = await p.storeGrant({ ...binding, expiresAt: signedAt! + PROFILE_EDITOR_TTL_MS });
  if (expiresAt === null) return json({ ok: false }, 403);
  return json({ ok: true, expiresAt, requiresRestart: status.profileEditorConfigured !== true });
}

/** The private bridge credential for this record's current boot, only while its own epoch's grant is active. */
export function awsPrivateEditorGrant(record: AwsTunnelRecord | null | undefined, nowMs: number): PrivateEditorGrant | null {
  const grant = record?.profileGrant;
  if (!record || !grant || !record.originVerified || !record.aiProxyNonce || grant.expiresAt <= nowMs
    || grant.computerId !== record.computerId || grant.sandboxId !== record.sandboxId
    || grant.generation !== record.generation || grant.leaseEpoch !== record.leaseEpoch) return null;
  return { nonce: record.aiProxyNonce, expiresAt: grant.expiresAt };
}
