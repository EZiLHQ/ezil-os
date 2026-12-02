/**
 * Code's Browser session tools (launch/navigate/snapshot/click/close in a disposable context; the desktop sidecar's
 * worker/sidecar/mcp-browser-session.mjs) are off everywhere except one Browser fixture computer that this staging
 * Worker names explicitly: `EZIL_CODE_BROWSER_FIXTURE_SANDBOX`, unset by default, read only when the Worker carries
 * its committed staging markers (wrangler.toml [env.staging.vars] `EZIL_EDITOR_BRIDGE_ENVIRONMENT=staging` and the
 * staging preview zone `SANDBOX_PREVIEW_ZONE_ROOT=ezil.work`). The acceptance sandbox (./acceptance-faults.ts) is a
 * separate authorization and never enables Browser. That one sandbox's boot gets `EZIL_CODE_BROWSER_SESSIONS=on` and
 * the normal boot-local Code Browser capability, and only with a valid list of approved test origins for the
 * sidecar. Anything missing, malformed or for another sandbox closes it: the boot env is then exactly what it was.
 * No secret, route or ingress is involved; an older desktop image ignores the field.
 */
const SANDBOX = /^guac-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/;
// The desktop's own control and service ports (worker/sidecar/mcp-browser-open.mjs RESERVED_PORTS).
const RESERVED_PORTS = new Set(['3000', '3002', '4243', '8080', '8181', '8443', '9090', '9222', '9223']);

/** The sidecar's own rule for one approved origin: an https DNS name, or a loopback test port it doesn't reserve. */
function approvedOrigin(entry: string): boolean {
  if (entry.length > 2048 || /[\s\\]/.test(entry)) return false;
  let url: URL;
  try { url = new URL(entry + '/'); } catch { return false; }
  if (url.origin !== entry || url.username || url.password) return false;
  if (url.protocol === 'https:') {
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname) && !/^[0-9.]+$/.test(url.hostname) && !url.hostname.endsWith('.localhost');
  }
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' && Number(url.port) >= 1024 && !RESERVED_PORTS.has(url.port);
}

/** Every approved origin valid, at most 20; otherwise null. */
export function approvedTestOrigins(raw: string | undefined): string[] | null {
  const entries = (raw ?? '').split(/[\s,]+/u).filter(Boolean);
  if (entries.length === 0 || entries.length > 20 || !entries.every(approvedOrigin)) return null;
  return entries;
}

export interface CodeBrowserSessionsEnv {
  EZIL_EDITOR_BRIDGE_ENVIRONMENT?: string;
  SANDBOX_PREVIEW_ZONE_ROOT?: string;
  EZIL_CODE_BROWSER_FIXTURE_SANDBOX?: string;
  EZIL_BROWSER_TEST_ALLOWED_ORIGINS?: string;
}

/** True only on the staging Worker, for its one named Browser fixture sandbox booting as itself, with valid origins. */
export function codeBrowserSessionsAllowed(env: CodeBrowserSessionsEnv, sandboxId: string): boolean {
  const sandbox = env.EZIL_CODE_BROWSER_FIXTURE_SANDBOX;
  return env.EZIL_EDITOR_BRIDGE_ENVIRONMENT === 'staging' && env.SANDBOX_PREVIEW_ZONE_ROOT === 'ezil.work'
    && typeof sandbox === 'string' && SANDBOX.test(sandbox) && sandbox === sandboxId
    && approvedTestOrigins(env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS) !== null;
}
