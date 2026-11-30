import { isComputerId } from './aws-origin';
import { resolveOsBridgeUrl } from './editor-bridge';
import type { PreviewTokenV2Claims } from './hmac';

export const PROFILE_EDITOR_GRANT_KEY = 'profile-editor-admission-v1';
export const PROFILE_EDITOR_TTL_MS = 60 * 60_000;
export const PROFILE_EDITOR_WORKER = 'https://api-desktop-staging.ezil.work';
export const PROFILE_EDITOR_PATH = /^\/sandbox\/(guac-[a-f0-9]{16}-[a-f0-9]{16})\/profile-editor-admission$/;

export interface ProfileEditorBinding {
  userId: string;
  computerId: string;
  sandboxId: string;
  provider: 'cloudflare';
  generation: number;
  leaseEpoch: 0;
  store: '';
}
export interface ProfileEditorGrant extends ProfileEditorBinding { expiresAt: number; privateUntil?: number }
export type ProfileEditorAdmission = { ok: true; expiresAt: number; requiresRestart: boolean } | { ok: false };

export function profileEditorEnabled(env: { EZIL_PROFILE_EDITOR_ADMISSION?: string; EZIL_OS_BRIDGE_URL?: string; EZIL_EDITOR_BRIDGE_ENVIRONMENT?: string }): boolean {
  return env.EZIL_PROFILE_EDITOR_ADMISSION === 'enabled'
    && resolveOsBridgeUrl(env.EZIL_OS_BRIDGE_URL, env.EZIL_EDITOR_BRIDGE_ENVIRONMENT) !== null;
}

/** Both grant and boot must carry the full, canonical OS-signed placement. A sandbox name is only a prefix pair. */
export function profileEditorBinding(claims: PreviewTokenV2Claims | undefined, sandboxId: string): ProfileEditorBinding | undefined {
  if (!claims || claims.provider !== 'cloudflare' || claims.leaseEpoch !== 0 || claims.store !== ''
    || (claims.generation !== 0 && claims.generation !== 1)
    || !isComputerId(claims.computerId) || !isComputerId(claims.userId) || claims.sandboxId !== sandboxId) return;
  const prefix = (id: string) => id.replaceAll('-', '').slice(0, 16);
  if (sandboxId !== `guac-${prefix(claims.userId)}-${prefix(claims.computerId)}`) return;
  return { userId: claims.userId, computerId: claims.computerId, sandboxId,
    provider: 'cloudflare', generation: claims.generation, leaseEpoch: 0, store: '' };
}

export function sameProfileEditorBinding(a: ProfileEditorBinding | undefined, b: ProfileEditorBinding | undefined): boolean {
  return !!a && !!b && a.sandboxId === b.sandboxId && a.userId === b.userId && a.computerId === b.computerId
    && a.provider === b.provider && a.generation === b.generation && a.leaseEpoch === b.leaseEpoch && a.store === b.store;
}
