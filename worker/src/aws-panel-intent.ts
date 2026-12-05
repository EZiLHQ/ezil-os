/**
 * Owner-attested issue and delivery of a managed Claude Code panel intent (`pi1`) to an AWS host.
 *
 * `POST /sandbox/:name/panel-intent`, called by the app for one owner-attested operation:
 *
 *   * authenticated by the app's PreviewV2 token (`x-ezil-auth`) over the EXACT method, path
 *     and body (hmac.ts `verifyPreviewTokenV2`); no secret, no token or a token for any other
 *     request is 401;
 *   * the claims must be this computer's live tunnel epoch (aws-ec2, sandbox, computer,
 *     generation, lease epoch; a verified origin), else 409; and the token's user must OWN the
 *     sandbox (the sandbox id is derived from the owner's user id and the computer id, exactly
 *     as index.ts `deriveSandboxId`), else 403;
 *   * the body is exactly {"operationId": <uuid>, "models": {"foreground", "small"}}; both
 *     models must be on the Worker's configured panel allowlist, else 403 `model_not_offered`.
 *     The caller never chooses the owner, the computer, its epoch, the boot, the launch budget
 *     or the window: the owner is the token's user, the binding is the tunnel record's, the
 *     boot is read from the host itself (GW-5 `desktop` status), and the budget and window are
 *     this Worker's policy.
 *
 * The intent is signed with panel-intent.ts under the record's control key and delivered on the
 * existing authenticated control path, `POST /__ezil/control/panel-intent/<sha256(body)>` with
 * the gw1 header (aws-origin.ts): the body's sha256 is in the signed path, as for `ice`. The host
 * (edge.py, panel_intent_store.py) verifies it for itself and stores it; only an exact host
 * acknowledgment is success. The MAC is never returned to the caller, and host failures are
 * redacted.
 */
import { AWS_GATEWAY_HEADER, awsOriginHostname, decodeControlKey, signGatewayHeader, type AwsTunnelRecord, type FetchLike } from './aws-origin';
import { readAwsDesktopStatus, sha256Hex } from './aws-ice';
import { verifyPreviewTokenV2 } from './hmac';
import { PANEL_INTENT_MAX_LAUNCHES, PANEL_INTENT_MAX_WINDOW_MS, panelIntentShapeError, signPanelIntentForRecord, type PanelIntent } from './panel-intent';

export const PANEL_INTENT_CONTROL_PREFIX = '/__ezil/control/panel-intent/';
/** The caller's request body: an operation id and two model names. */
export const MAX_PANEL_INTENT_REQUEST_BYTES = 512;
/** The host's limit for the delivered body (panel_intent_store.MAX_BODY). */
export const MAX_PANEL_INTENT_DELIVERY_BYTES = 4096;
export const PANEL_INTENT_DEFAULT_LAUNCHES = 8;
export const PANEL_INTENT_DEFAULT_WINDOW_MS = 1_800_000;

/** The intent's UUID rule (panel-intent.ts, panel_intent.py) for the operation and owner ids. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,62}$/;

/** The Worker's panel policy: which models may be offered, and each intent's budget and window. */
export interface PanelIntentPolicy {
  foreground: readonly string[];
  small: readonly string[];
  maxLaunches: number;
  windowMs: number;
}

/** A policy from comma-separated model lists, or null (the route is off) when either is empty or invalid. */
export function panelIntentPolicyFromEnv(env: { PANEL_INTENT_FOREGROUND_MODELS?: string; PANEL_INTENT_SMALL_MODELS?: string }):
  PanelIntentPolicy | null {
  const list = (raw: string | undefined) => (raw ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const foreground = list(env.PANEL_INTENT_FOREGROUND_MODELS), small = list(env.PANEL_INTENT_SMALL_MODELS);
  const policy = { foreground, small, maxLaunches: PANEL_INTENT_DEFAULT_LAUNCHES, windowMs: PANEL_INTENT_DEFAULT_WINDOW_MS };
  return validPolicy(policy) ? policy : null;
}

function validPolicy(p: PanelIntentPolicy | null | undefined): p is PanelIntentPolicy {
  return !!p && p.foreground.length > 0 && p.small.length > 0
    && [...p.foreground, ...p.small].every((m) => typeof m === 'string' && MODEL.test(m))
    && Number.isSafeInteger(p.maxLaunches) && p.maxLaunches >= 1 && p.maxLaunches <= PANEL_INTENT_MAX_LAUNCHES
    && Number.isSafeInteger(p.windowMs) && p.windowMs >= 60_000 && p.windowMs <= PANEL_INTENT_MAX_WINDOW_MS;
}

/** MUST match index.ts `deriveSandboxId` (and EBuilder's `deriveGuacamoleSandboxId`) exactly. */
export function ownerSandboxId(userId: string, computerId: string): string {
  const base = userId.replace(/[^a-z0-9]/gi, '').slice(0, 16);
  const scope = computerId.replace(/[^a-z0-9]/gi, '').slice(0, 16);
  return `guac-${base}-${scope}`;
}

/** The delivered body: what panel_intent_store.parse_body accepts, and nothing else. */
export function panelIntentDeliveryBody(intent: PanelIntent, mac: string): string {
  return JSON.stringify({ v: 1, intent, mac });
}

/** Deliver an already signed intent on the gw1 control path; the body's sha256 is in the signed path. */
export async function deliverPanelIntent(record: AwsTunnelRecord, zone: string, intent: PanelIntent, mac: string,
  fetchFn: FetchLike, nowSeconds: number): Promise<Response> {
  const key = decodeControlKey(record.controlKey);
  if (!key) throw new Error('gw_invalid_binding');
  const body = panelIntentDeliveryBody(intent, mac);
  if (new TextEncoder().encode(body).length > MAX_PANEL_INTENT_DELIVERY_BYTES) throw new Error('panel_intent_too_large');
  const host = awsOriginHostname(record.sandboxId, record.generation, record.leaseEpoch, zone);
  const path = `${PANEL_INTENT_CONTROL_PREFIX}${await sha256Hex(body)}`;
  const header = await signGatewayHeader(key, record, 'POST', path, nowSeconds);
  return fetchFn(`https://${host}${path}`, {
    method: 'POST',
    headers: { [AWS_GATEWAY_HEADER]: header, 'content-type': 'application/json' },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
}

type Outcome = 'intent_delivered' | 'bad_request' | 'unauthorized' | 'not_owner' | 'binding_mismatch' | 'model_not_offered'
  | 'panel_intent_unavailable';

const reply = (status: number, outcome: Outcome, extra: Record<string, unknown> = {}) => Response.json(
  { ok: outcome === 'intent_delivered', outcome, ...extra }, { status, headers: { 'cache-control': 'no-store' } });

async function readBounded(request: Request, limit: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { void reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return bytes;
}

/** Called after awsControlTarget (index.ts). Rechecks the v2 token itself over the exact body. */
export async function handleAwsPanelIntent(request: Request, target: { record: AwsTunnelRecord; zone: string },
  secrets: string[], fetchFn: FetchLike, policy: PanelIntentPolicy | null, nowMs = Date.now()): Promise<Response> {
  try {
    const r = target.record;
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.search || url.pathname !== `/sandbox/${r.sandboxId}/panel-intent`) {
      return reply(400, 'bad_request');
    }
    if (!validPolicy(policy)) return reply(503, 'panel_intent_unavailable');
    const bytes = await readBounded(request, MAX_PANEL_INTENT_REQUEST_BYTES);
    if (!bytes) return reply(400, 'bad_request');
    const auth = await verifyPreviewTokenV2(request.headers.get('x-ezil-auth'), secrets,
      { method: 'POST', path: url.pathname, body: bytes }, nowMs);
    if (!auth.ok) return reply(401, 'unauthorized');
    const c = auth.claims;
    if (c.provider !== 'aws-ec2' || c.sandboxId !== r.sandboxId || c.computerId !== r.computerId
      || c.generation !== r.generation || c.leaseEpoch !== r.leaseEpoch || !r.originVerified) return reply(409, 'binding_mismatch');
    if (!UUID.test(c.userId) || ownerSandboxId(c.userId, c.computerId) !== r.sandboxId) return reply(403, 'not_owner');
    let input: unknown;
    try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { return reply(400, 'bad_request'); }
    const b = input as { operationId?: unknown; models?: { foreground?: unknown; small?: unknown } } | null;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).sort().join(',') !== 'models,operationId'
      || typeof b.operationId !== 'string' || !UUID.test(b.operationId)
      || !b.models || typeof b.models !== 'object' || Array.isArray(b.models)
      || Object.keys(b.models).sort().join(',') !== 'foreground,small') return reply(400, 'bad_request');
    const { foreground, small } = b.models;
    if (typeof foreground !== 'string' || typeof small !== 'string' || foreground === small
      || !policy.foreground.includes(foreground) || !policy.small.includes(small)) return reply(403, 'model_not_offered');
    // The boot comes from the host itself, never from the caller.
    const status = await readAwsDesktopStatus(r, target.zone, fetchFn, Math.floor(nowMs / 1000));
    if (!status.bootId) return reply(503, 'panel_intent_unavailable');
    const intent: PanelIntent = {
      v: 1, operationId: b.operationId, ownerUserId: c.userId, computerId: r.computerId, generation: r.generation,
      leaseEpoch: r.leaseEpoch, bootId: status.bootId, models: { foreground, small }, maxLaunches: policy.maxLaunches,
      notBefore: nowMs, notAfter: nowMs + policy.windowMs,
    };
    if (panelIntentShapeError(intent)) return reply(503, 'panel_intent_unavailable');
    const mac = await signPanelIntentForRecord(r.controlKey, intent);
    const response = await deliverPanelIntent(r, target.zone, intent, mac, fetchFn, Math.floor(nowMs / 1000));
    const stored = await response.json() as { ok?: unknown; state?: unknown; operationId?: unknown; notAfter?: unknown } | null;
    if (!response.ok || stored?.ok !== true || !['stored', 'unchanged'].includes(String(stored.state))
      || stored.operationId !== intent.operationId || stored.notAfter !== intent.notAfter) {
      return reply(503, 'panel_intent_unavailable');
    }
    return reply(201, 'intent_delivered', { operationId: intent.operationId, notAfter: intent.notAfter });
  } catch {
    return reply(503, 'panel_intent_unavailable');
  }
}
