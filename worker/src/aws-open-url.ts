/**
 * `POST /sandbox/:name/focus {app:'chromium', url}` for an AWS computer: open a local dev link in the
 * computer's own visible Chromium, in a new foreground tab, and raise it (the Cloudflare twin is
 * index.ts `handleFocus` + `./loopback-link.ts`).
 *
 *   * No `url` (or a body that is not a JSON object): `focus_unsupported`, 404, with no host call,
 *     exactly the answer AWS gave before this module.
 *   * A `url` is checked with the shared loopback rules in AWS mode (`checkLoopbackUrl` with no
 *     provider extras: 3000 is the owner's dev server here, not the sandbox SDK's port), then its
 *     canonical href with the host's own anchored pattern (`hostAcceptsOpenUrl`, the twin of
 *     infra/host-agent desktop.py `open_url_valid`; both run `./aws-open-url.vectors.json`). A
 *     refusal is a 400 before any host call.
 *   * The host must advertise `browserOpenUrl: true` on its GW-5 `desktop` status. An older host
 *     (older AMI) does not, and stays `focus_unsupported`: the status read is then the only call.
 *   * Delivery is `POST /__ezil/control/open-url/<sha256(body)>` with the gw1 header, body
 *     `{"v":1,"url":href}`; the body's sha256 is in the signed path, as for `ice` and `panel-intent`.
 *     The host re-checks the URL, PUTs it to the browser's loopback CDP `/json/new` (strictly
 *     percent-encoded, argv only) and runs `neko-switch-app.sh chromium`.
 *
 * Answers: 200 `{ok:true, sandboxId, app:'chromium', opened:true}`; 502 `browser_open_failed` (the tab did not
 * open, the host could not be asked, or it answered anything unexpected) or `focus_switch_failed`
 * (opened, not raised). Host detail is never forwarded.
 */
import { AWS_GATEWAY_HEADER, awsOriginHostname, decodeControlKey, signGatewayHeader, type AwsTunnelRecord, type FetchLike } from './aws-origin';
import { DESKTOP_STATUS_PATH, sha256Hex } from './aws-ice';
import { checkLoopbackUrl, LOOPBACK_RESERVED_PORTS, LOOPBACK_URL_MAX_LENGTH, type LoopbackUrlCheck } from './loopback-link';
import { validateFocusApp } from './sandbox-control';

export const OPEN_URL_CONTROL_PREFIX = '/__ezil/control/open-url/';
/** The host's limit for the delivered body (edge.py MAX_OPEN_URL_BODY). */
export const MAX_OPEN_URL_DELIVERY_BYTES = 4096;
/**
 * The app gives the whole focus call 15 s. The capability read is short; the host's own work is at
 * most ~7 s (curl 2 s inside a 4 s exec, the raise 3 s) behind its 10 s agent socket.
 */
export const AWS_OPEN_URL_PROBE_TIMEOUT_MS = 3_000;
export const AWS_OPEN_URL_DELIVERY_TIMEOUT_MS = 11_000;

/**
 * The host's check of a canonical href (desktop.py OPEN_URL_RE): scheme, exact loopback host, an
 * explicit port, then path/query/fragment from RFC 3986's printable set (`[]` included: `?ids[]=1`).
 * Anything the WHATWG serializer leaves literal outside that set (a backtick, `{}|^` in the query) is refused.
 */
export const AWS_OPEN_URL_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):([1-9][0-9]{3,4})\/(?!\/)[A-Za-z0-9\-._~!$&'()*+,;=:@%[\]/]*(?:\?[A-Za-z0-9\-._~!$&'()*+,;=:@%[\]/?]*)?(?:#[A-Za-z0-9\-._~!$&'()*+,;=:@%[\]/?#]*)?$/;

export function hostAcceptsOpenUrl(href: string): boolean {
  if (typeof href !== 'string' || href.length > LOOPBACK_URL_MAX_LENGTH) return false;
  const m = AWS_OPEN_URL_RE.exec(href);
  if (!m) return false;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535 && !LOOPBACK_RESERVED_PORTS.includes(port);
}

/** The AWS check: the shared loopback rules (3000 allowed), then the host's own pattern on the href. */
export function checkAwsLoopbackUrl(raw: unknown): LoopbackUrlCheck {
  const checked = checkLoopbackUrl(raw);
  if (!checked.ok) return checked;
  return hostAcceptsOpenUrl(checked.href) ? checked : { ok: false, error: 'invalid_url' };
}

export function openUrlDeliveryBody(href: string): string {
  return JSON.stringify({ v: 1, url: href });
}

function origin(record: AwsTunnelRecord, zone: string): { host: string; key: Uint8Array } {
  const key = decodeControlKey(record.controlKey);
  if (!key) throw new Error('gw_invalid_binding');
  return { host: awsOriginHostname(record.sandboxId, record.generation, record.leaseEpoch, zone), key };
}

/**
 * GW-5 `desktop` status: does this host take the `open-url` op? Throws when the host cannot be read. `signal`, when
 * given, replaces the timeout: the caller bounds the read itself (aws-origin.ts, the workbench's link bridge gate).
 */
export async function awsHostOpensUrls(record: AwsTunnelRecord, zone: string, fetchFn: FetchLike, nowSeconds: number,
  timeoutMs = AWS_OPEN_URL_PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
  const { host, key } = origin(record, zone);
  const header = await signGatewayHeader(key, record, 'GET', DESKTOP_STATUS_PATH, nowSeconds);
  const res = await fetchFn(`https://${host}${DESKTOP_STATUS_PATH}`, {
    method: 'GET', headers: { [AWS_GATEWAY_HEADER]: header }, redirect: 'manual', signal: signal ?? AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('aws_desktop_unreachable');
  const d = await res.json() as { ok?: unknown; browserOpenUrl?: unknown } | null;
  if (!d || d.ok !== true) throw new Error('aws_desktop_unreachable');
  return d.browserOpenUrl === true;
}

/** Deliver a checked href on the gw1 control path; the body's sha256 is in the signed path. */
export async function deliverAwsOpenUrl(record: AwsTunnelRecord, zone: string, href: string, fetchFn: FetchLike,
  nowSeconds: number): Promise<Response> {
  const { host, key } = origin(record, zone);
  const body = openUrlDeliveryBody(href);
  if (new TextEncoder().encode(body).length > MAX_OPEN_URL_DELIVERY_BYTES) throw new Error('open_url_too_large');
  const path = `${OPEN_URL_CONTROL_PREFIX}${await sha256Hex(body)}`;
  const header = await signGatewayHeader(key, record, 'POST', path, nowSeconds);
  return fetchFn(`https://${host}${path}`, {
    method: 'POST',
    headers: { [AWS_GATEWAY_HEADER]: header, 'content-type': 'application/json' },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(AWS_OPEN_URL_DELIVERY_TIMEOUT_MS),
  });
}

export type AwsFocusAnswer = { status: number; body: Record<string, unknown> };
const UNSUPPORTED: AwsFocusAnswer = { status: 404, body: { ok: false, error: 'focus_unsupported' } };

/** The AWS branch of the focus route, after awsControlTarget. index.ts renders the answer with its `json`. */
export async function awsFocus(request: Request, target: { record: AwsTunnelRecord; zone: string }, fetchFn: FetchLike,
  nowMs = Date.now()): Promise<AwsFocusAnswer> {
  let body: unknown;
  try {
    const raw = await request.text();
    body = raw.trim() === '' ? {} : JSON.parse(raw);
  } catch {
    return UNSUPPORTED;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return UNSUPPORTED;
  const record = body as Record<string, unknown>;
  if (record.url === undefined) return UNSUPPORTED;
  const validated = validateFocusApp(record.app);
  if (!validated.ok) return { status: 400, body: { ok: false, error: validated.error } };
  const { app } = validated;
  const sandboxId = target.record.sandboxId;
  const fail = (status: number, error: string): AwsFocusAnswer => ({ status, body: { ok: false, sandboxId, app, error } });
  if (app !== 'chromium') return fail(400, 'invalid_url');
  const checked = checkAwsLoopbackUrl(record.url);
  if (!checked.ok) return fail(400, checked.error);

  const nowSeconds = Math.floor(nowMs / 1000);
  try {
    if (!await awsHostOpensUrls(target.record, target.zone, fetchFn, nowSeconds)) return UNSUPPORTED;
  } catch {
    return fail(502, 'browser_open_failed');
  }
  let res: Response;
  try {
    res = await deliverAwsOpenUrl(target.record, target.zone, checked.href, fetchFn, nowSeconds);
  } catch {
    return fail(502, 'browser_open_failed');
  }
  const status = res.status;
  const answer = await res.json().then((v) => v as { ok?: unknown; error?: unknown } | null, () => null);
  // `opened`: the app minimizes Code only on it, so an older Worker's url-blind `{ok:true}` is never taken for a tab.
  if (status === 200 && answer?.ok === true) return { status: 200, body: { ok: true, sandboxId, app, opened: true } };
  if (status === 409 && answer?.error === 'focus_switch_failed') return fail(502, 'focus_switch_failed');
  // The host's twin refused what this check accepted (the edge's 400 or the agent's 409): a parity bug, reported as the URL's.
  if ((status === 400 || status === 409) && answer?.error === 'open_url_invalid') return fail(400, 'invalid_url');
  return fail(502, 'browser_open_failed');
}
