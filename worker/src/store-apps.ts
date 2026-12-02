import { parseAppId, parseAppManifest, publicAppUrl, type AppManifest } from '../../sdk/src/app-manifest';
import { mintPreviewTokenV2, type PreviewTokenV2Claims } from './hmac';
import type { RepoOpenExec } from './repo-open';

export type AppVerb = 'install' | 'open' | 'uninstall' | 'status';
export type AppOperation = { verb: 'install'; manifest: AppManifest } | { verb: 'open' | 'uninstall'; appId: string } | { verb: 'status' };
export type AppReference = { manifest: AppManifest; claims: PreviewTokenV2Claims; origin: string };
export type AppAnswer = { ok: false; error: string } | { ok: true; apps?: { id: string; version: string; sha256: string }[]; tooLarge?: boolean };

export function parseAppOperation(verb: AppVerb, body: Record<string, unknown>): AppOperation | null {
  const fields = Object.keys(body).join(',');
  if (verb === 'status') return fields === '' ? { verb } : null;
  if (verb === 'install') {
    if (fields !== 'manifest') return null;
    try { return { verb, manifest: parseAppManifest(body.manifest) }; } catch { return null; }
  }
  if (fields !== 'appId') return null;
  try { return { verb, appId: parseAppId(body.appId) }; } catch { return null; }
}

export const appPayloadKey = (sha: string) => `.ezil-snapshots/apps/sha256/${sha}`;

// Fetch from the public internet at the edge. The computer never contacts a
// publisher, even on a redirect, and a publisher never gets a capability.
function publicArtifactURL(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.port || url.protocol !== 'https:') throw new Error('apps_download_failed');
  // Signed release-asset redirects can have query parameters. Validate the
  // public origin with the same rules as publisher manifests.
  try { publicAppUrl(url.origin + '/artifact'); } catch { throw new Error('apps_download_failed'); }
  return url;
}

async function downloadSource(source: string, signal: AbortSignal): Promise<Response> {
  let url = publicArtifactURL(source);
  for (let i = 0; i < 6; i++) {
    const response = await fetch(url.href, { redirect: 'manual', headers: { 'accept-encoding': 'identity' }, signal });
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    url = publicArtifactURL(new URL(location, url).href);
  }
  throw new Error('apps_download_failed');
}

const MAX_DOWNLOAD = 4 * 1024 ** 3;
const PART_SIZE = 16 * 1024 ** 2;

// Multipart upload bounds Worker memory even for chunked HTTPS responses.
// Incomplete uploads are invisible. Only publish this hash key after hashing
// every byte, including the last part. Concurrent writers have identical bytes.
export async function cacheArtifact(bucket: R2Bucket, manifest: AppManifest, timeout: number) {
  const artifact = manifest.artifacts.x86_64;
  const key = appPayloadKey(artifact.sha256);
  if (await bucket.head(key)) return;
  const source = await downloadSource(artifact.url, AbortSignal.timeout(timeout)).catch(() => { throw new Error('apps_download_failed'); });
  const reader = source.body!.getReader();
  const digest = new crypto.DigestStream('SHA-256');
  const writer = digest.getWriter();
  const upload = await bucket.createMultipartUpload(key);
  const parts: R2UploadedPart[] = [];
  const buffer = new Uint8Array(PART_SIZE);
  let size = 0, used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_DOWNLOAD) throw new Error('apps_too_large');
      await writer.write(value);
      for (let offset = 0; offset < value.length;) {
        const length = Math.min(PART_SIZE - used, value.length - offset);
        buffer.set(value.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used === PART_SIZE) {
          parts.push(await upload.uploadPart(parts.length + 1, buffer));
          used = 0;
        }
      }
    }
    await writer.close();
    const sha = [...new Uint8Array(await digest.digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    if (sha !== artifact.sha256) throw new Error('apps_checksum_mismatch');
    if (!size) throw new Error('apps_invalid_artifact');
    if (used) parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, used)));
    await upload.complete(parts);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await upload.abort().catch(() => undefined);
    throw error;
  }
}

const knownErrors = new Set(['runtime_not_running', 'apps_checksum_mismatch', 'apps_too_large', 'apps_download_failed', 'apps_invalid_artifact',
  'apps_entry_missing', 'apps_not_installed', 'apps_preview_port_in_use', 'apps_launch_failed', 'apps_timeout',
  'apps_version_conflict', 'apps_storage_unavailable']);
export function storeAppError(error: unknown) {
  return error instanceof Error && knownErrors.has(error.message) ? error.message : 'apps_operation_failed';
}

async function invoke(exec: RepoOpenExec, operation: string, data: unknown, deadline: number) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('apps_timeout');
  // The Sandbox shell never parses manifest data as source. Base64 is ASCII
  // and safe even in SDKs that export session environment via a shell.
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const encoded = btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
  const result = await exec(`/usr/local/bin/ezil-app-install ${operation}`, {
    env: { EZIL_APP_INPUT: encoded }, timeout, origin: 'internal',
  });
  if (result.exitCode !== 0) throw new Error(result.stdout?.trim() || 'apps_operation_failed');
  return result.stdout?.trim();
}

export async function materializeApp(exec: RepoOpenExec, bucket: R2Bucket | undefined, secret: string | undefined,
  reference: AppReference, deadline: number) {
  const { manifest, claims, origin } = reference;
  if (await invoke(exec, 'check', { manifest }, deadline) === 'installed') return;
  if (!bucket || !secret) throw new Error('apps_storage_unavailable');
  await cacheArtifact(bucket, manifest, Math.max(1, deadline - Date.now()));
  const path = `/sandbox/${encodeURIComponent(claims.sandboxId)}/apps/payload/${manifest.artifacts.x86_64.sha256}`;
  const token = await mintPreviewTokenV2(secret, { ...claims, ts: Date.now() }, { method: 'GET', path, body: '' });
  await invoke(exec, 'install', { manifest, url: origin + path, token }, deadline);
}

export async function runAppCommand(exec: RepoOpenExec, operation: 'open' | 'uninstall', appId: string, deadline: number) {
  await invoke(exec, operation, { appId }, deadline);
}
