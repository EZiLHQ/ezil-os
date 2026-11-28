/**
 * AWS computers: per-epoch Cloudflare tunnels, created and deleted ONLY by this Worker
 * (GATEWAY-CONTRACT-v1 GW-1; C-6 steps 5-6). The Worker alone holds the Cloudflare API
 * token; the app asks through `POST|DELETE /internal/aws/tunnels` with a v2 token whose
 * claims must name exactly the body's computer and epoch.
 *
 * State lives in one `AwsTunnelRegistry` Durable Object per sandbox (single writer). It
 * keeps only the newest epoch's record, and deletes an older epoch's tunnel, connections
 * and DNS record BEFORE creating the next one (fence-first). Operations inside one object
 * are serialized with an in-memory chain, because a Durable Object's input gate opens
 * during outbound fetches to the Cloudflare API.
 *
 * Nothing here logs or returns the control key or the API token; the tunnel token is
 * returned exactly once, to the create call. A failed create, fence or removal logs one
 * bounded `[aws-tunnels] <event>` line (the failing leg and the client's `cf_api_*` code)
 * and returns that code as `detail`, so a refused Cloudflare token is visible in the logs.
 * A verified connector found gone (`connector_lost`), found again (`connector_restored`) and
 * a record destroyed with a cause (`tunnel_destroyed`) each log one line of ids and codes.
 */
import {
  AWS_CONNECTOR_RECHECK_MS,
  AWS_EDGE_PORT_DEFAULT,
  awsOriginHostname,
  decodeControlKey,
  isComputerId,
  isAwsOriginFresh,
  isRoutableSandboxId,
  resolveAwsOriginZone,
  type AwsConnectorCheck,
  type AwsConnectorState,
  type AwsTunnelDestroyCause,
  type AwsTunnelRecord,
  type FetchLike,
} from './aws-origin';
import type { PreviewTokenV2Claims } from './hmac';

export class TunnelApiError extends Error {}

export interface CloudflareTunnelApi {
  createTunnel(name: string): Promise<{ id: string }>;
  /** The live (not deleted) tunnel with exactly this name, or null. Recovers an id whose create response was lost. */
  findTunnelByName(name: string): Promise<{ id: string } | null>;
  getTunnelToken(id: string): Promise<string>;
  putTunnelIngress(id: string, hostname: string, service: string): Promise<void>;
  createDnsCname(hostname: string, target: string): Promise<{ id: string }>;
  /** The CNAME with exactly this name, or null. Recovers an id whose create response was lost. */
  findDnsCname(hostname: string): Promise<{ id: string; content: string } | null>;
  deleteDnsRecord(id: string): Promise<void>;
  deleteTunnel(id: string): Promise<void>;
  /** Origin IPs of the tunnel's active connector connections. */
  listConnectorOrigins(id: string): Promise<string[]>;
}

/** The Cloudflare REST implementation. Errors carry only the HTTP status, never a body or token. */
export function createCloudflareTunnelApi(cfg: { accountId: string; zoneId: string; apiToken: string; fetch: FetchLike }): CloudflareTunnelApi {
  const base = 'https://api.cloudflare.com/client/v4';
  const call = async (method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<unknown> => {
    let res: Response;
    try {
      res = await cfg.fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${cfg.apiToken}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new TunnelApiError('cf_api_transport');
    }
    if (okStatuses.includes(res.status)) return null;
    let parsed: { success?: boolean; result?: unknown } | null = null;
    try {
      parsed = (await res.json()) as { success?: boolean; result?: unknown };
    } catch {
      parsed = null;
    }
    if (!res.ok || !parsed || parsed.success !== true) throw new TunnelApiError(`cf_api_${res.status}`);
    return parsed.result;
  };
  const acct = `/accounts/${encodeURIComponent(cfg.accountId)}/cfd_tunnel`;
  return {
    async createTunnel(name) {
      const r = (await call('POST', acct, { name, config_src: 'cloudflare' })) as { id?: unknown };
      if (typeof r?.id !== 'string' || !r.id) throw new TunnelApiError('cf_api_bad_result');
      return { id: r.id };
    },
    async findTunnelByName(name) {
      const r = await call('GET', `${acct}?name=${encodeURIComponent(name)}&is_deleted=false`);
      const hits = (Array.isArray(r) ? r : []).filter((t) => (t as { name?: unknown }).name === name
        && !(t as { deleted_at?: unknown }).deleted_at && typeof (t as { id?: unknown }).id === 'string');
      if (hits.length > 1) throw new TunnelApiError('cf_api_duplicate_tunnel');
      return hits.length === 1 ? { id: (hits[0] as { id: string }).id } : null;
    },
    async getTunnelToken(id) {
      const r = await call('GET', `${acct}/${encodeURIComponent(id)}/token`);
      if (typeof r !== 'string' || r.length < 16) throw new TunnelApiError('cf_api_bad_result');
      return r;
    },
    async putTunnelIngress(id, hostname, service) {
      await call('PUT', `${acct}/${encodeURIComponent(id)}/configurations`, {
        config: { ingress: [{ hostname, service }, { service: 'http_status:404' }] },
      });
    },
    async createDnsCname(hostname, target) {
      const r = (await call('POST', `/zones/${encodeURIComponent(cfg.zoneId)}/dns_records`, {
        type: 'CNAME', name: hostname, content: target, proxied: true,
      })) as { id?: unknown };
      if (typeof r?.id !== 'string' || !r.id) throw new TunnelApiError('cf_api_bad_result');
      return { id: r.id };
    },
    async findDnsCname(hostname) {
      const r = await call('GET', `/zones/${encodeURIComponent(cfg.zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`);
      const hits = (Array.isArray(r) ? r : []).filter((d) => (d as { name?: unknown }).name === hostname
        && typeof (d as { id?: unknown }).id === 'string' && typeof (d as { content?: unknown }).content === 'string');
      if (hits.length > 1) throw new TunnelApiError('cf_api_duplicate_dns');
      return hits.length === 1 ? { id: (hits[0] as { id: string }).id, content: (hits[0] as { content: string }).content } : null;
    },
    async deleteDnsRecord(id) {
      await call('DELETE', `/zones/${encodeURIComponent(cfg.zoneId)}/dns_records/${encodeURIComponent(id)}`, undefined, [404]);
    },
    async deleteTunnel(id) {
      // Connections first: a tunnel with live connectors cannot be deleted.
      await call('DELETE', `${acct}/${encodeURIComponent(id)}/connections`, undefined, [404]);
      await call('DELETE', `${acct}/${encodeURIComponent(id)}`, undefined, [404]);
    },
    async listConnectorOrigins(id) {
      const r = await call('GET', `${acct}/${encodeURIComponent(id)}/connections`);
      const origins: string[] = [];
      for (const connector of Array.isArray(r) ? r : []) {
        for (const conn of Array.isArray((connector as { conns?: unknown }).conns) ? (connector as { conns: unknown[] }).conns : []) {
          const ip = (conn as { origin_ip?: unknown }).origin_ip;
          if (typeof ip === 'string') origins.push(ip);
        }
      }
      return origins;
    },
  };
}

/** The subset of DurableObjectStorage the registry uses. */
export interface TunnelStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

const RECORD_KEY = 'tunnel';
const FENCE_KEY = 'fenced_epoch';
/**
 * The last record a removal (`app_remove`) or a connector from another address (`mismatch_destroy`) destroyed, written
 * with its fence before any teardown, so a later open can say which (aws-origin.ts `handleAwsPreview`). The fence-first
 * replacement by the next epoch's create writes none: that epoch's own record answers for it. Ids only.
 */
const TOMBSTONE_KEY = 'destroyed';
interface Tombstone { cause: AwsTunnelDestroyCause; computerId: string; generation: number; leaseEpoch: number; at: number }
/**
 * Written BEFORE a create's first Cloudflare call and deleted once the record is stored. The
 * tunnel name and hostname are deterministic for (sandbox, generation, epoch), so a retry, a
 * removal or the next epoch can find by NAME whatever a create left behind when its response
 * was lost, and adopt or delete it.
 */
const PENDING_KEY = 'pending_create';
interface PendingCreate { computerId: string; sandboxId: string; generation: number; leaseEpoch: number; tunnelName: string; hostname: string }
export const tunnelNameFor = (sandboxId: string, generation: number, leaseEpoch: number) => `ezil-c-${sandboxId}-g${generation}-e${leaseEpoch}`;
const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const CREATE_KEYS = 'computerId,controlKey,generation,instanceId,leaseEpoch,publicIp,region,sandboxId';
const CREATE_REPLAY_KEYS = 'computerId,controlKey,generation,instanceId,leaseEpoch,publicIp,region,replay,sandboxId';
const DELETE_KEYS = 'computerId,generation,leaseEpoch';

export interface TunnelCreateBody {
  computerId: string;
  sandboxId: string;
  generation: number;
  leaseEpoch: number;
  instanceId: string;
  region: string;
  publicIp: string;
  controlKey: string;
  /** Read-only replay of this epoch's completed create (see `create`). */
  replay?: true;
}

export interface TunnelDeleteBody {
  computerId: string;
  generation: number;
  leaseEpoch: number;
}

export type TunnelResult = { status: number; body: Record<string, unknown> };

const fail = (status: number, error: string): TunnelResult => ({ status, body: { ok: false, error } });

/** Which step of a create, fence or removal failed (logged with the failure's code). */
export type TunnelLeg = 'fence' | 'cleanup' | 'find' | 'create' | 'ingress' | 'dns' | 'token' | 'store';

/**
 * A failure's bounded code: the Cloudflare client's own (`cf_api_<status>`, `cf_api_bad_result`,
 * `cf_api_duplicate_*`, `cf_api_transport`), which never carries a body or token, else `unexpected`.
 */
export function tunnelErrorCode(err: unknown): string {
  return err instanceof TunnelApiError && /^cf_api_[a-z0-9_]{1,32}$/.test(err.message) ? err.message : 'unexpected';
}

type LogSubject = { computerId: string; generation: number; leaseEpoch: number };
const logSubject = (r: LogSubject): LogSubject => ({ computerId: r.computerId, generation: r.generation, leaseEpoch: r.leaseEpoch });

/**
 * One bounded line, e.g. `[aws-tunnels] create_failed { leg: 'create', code: 'cf_api_403', computerId, generation, leaseEpoch }`.
 * Only claims-verified ids and the code: never the control key, a token, a hostname, an address or a body.
 */
function logTunnelFailure(event: 'create_failed' | 'fence_failed' | 'remove_failed' | 'origin_fence_failed', leg: TunnelLeg, code: string, s: LogSubject): void {
  console.warn(`[aws-tunnels] ${event}`, { leg, code, computerId: s.computerId, generation: s.generation, leaseEpoch: s.leaseEpoch });
}

/** Log the failure, and answer `error` with the same bounded code as `detail` (the app logs it too). */
function failLogged(status: number, error: string, event: 'create_failed' | 'fence_failed' | 'remove_failed', leg: TunnelLeg, err: unknown, s: LogSubject): TunnelResult {
  const code = tunnelErrorCode(err);
  logTunnelFailure(event, leg, code, s);
  return { status, body: { ok: false, error, detail: code } };
}

function isEpoch(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

/** A public, unicast IPv4 address (the instance's public IP in a public subnet). */
export function isPublicIpv4(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((x, i) => x > 255 || String(x) !== m[i + 1])) return false;
  const [a, b] = o as [number, number, number, number];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
}

function parseStrict(text: string, keys: string): Record<string, unknown> | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return Object.keys(v).sort().join(',') === keys ? (v as Record<string, unknown>) : null;
}

export function parseCreateBody(text: string): TunnelCreateBody | null {
  const b = parseStrict(text, CREATE_KEYS) ?? parseStrict(text, CREATE_REPLAY_KEYS);
  if (!b || ('replay' in b && b.replay !== true)) return null;
  const ok = isComputerId(b.computerId) && isRoutableSandboxId(b.sandboxId) && isEpoch(b.generation) && isEpoch(b.leaseEpoch)
    && typeof b.instanceId === 'string' && INSTANCE_ID.test(b.instanceId) && typeof b.region === 'string' && REGION.test(b.region)
    && isPublicIpv4(b.publicIp) && decodeControlKey(b.controlKey) !== null;
  return ok ? (b as unknown as TunnelCreateBody) : null;
}

export function parseDeleteBody(text: string): TunnelDeleteBody | null {
  const b = parseStrict(text, DELETE_KEYS);
  if (!b) return null;
  return isComputerId(b.computerId) && isEpoch(b.generation) && isEpoch(b.leaseEpoch) ? (b as unknown as TunnelDeleteBody) : null;
}

/** The v2 claims must name exactly this computer and epoch, for an AWS computer. */
function claimsMatch(c: PreviewTokenV2Claims, b: { computerId: string; generation: number; leaseEpoch: number; sandboxId?: string }): boolean {
  return c.provider === 'aws-ec2' && c.computerId === b.computerId && c.generation === b.generation && c.leaseEpoch === b.leaseEpoch
    && (b.sandboxId === undefined || c.sandboxId === b.sandboxId);
}

/** How long after a tunnel's create an exact replay may still read its token: the enrollment nonce's lifetime. */
export const TUNNEL_REPLAY_WINDOW_MS = 10 * 60_000;

/** Same computer, sandbox, epoch, instance and address, and the same control key (constant time). */
function isExactReplay(existing: AwsTunnelRecord, body: TunnelCreateBody): boolean {
  if (existing.computerId !== body.computerId || existing.sandboxId !== body.sandboxId || existing.generation !== body.generation
    || existing.leaseEpoch !== body.leaseEpoch || existing.instanceId !== body.instanceId || existing.region !== body.region
    || existing.publicIp !== body.publicIp) return false;
  const a = new TextEncoder().encode(existing.controlKey);
  const b = new TextEncoder().encode(body.controlKey);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export interface AwsTunnelServiceDeps {
  api: CloudflareTunnelApi | null;
  storage: TunnelStorage;
  zone: string | null;
  edgePort?: number;
  nowMs?: () => number;
}

export function createAwsTunnelService(deps: AwsTunnelServiceDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const edgePort = deps.edgePort ?? AWS_EDGE_PORT_DEFAULT;
  const now = deps.nowMs ?? Date.now;
  // Per-object, per-tunnel backoff for browser requests before first verification.
  let browserCheckFailure: { tunnelId: string; lastCheckFailedAt: number } | null = null;
  // The last connector list (any caller), so a failed open's recheck (`connectorState`) lists at most once per
  // AWS_CONNECTOR_RECHECK_MS per tunnel: the same API token serves every computer's tunnel creates.
  let lastCheck: { tunnelId: string; at: number; check: AwsConnectorCheck } | null = null;

  async function fencedEpoch(): Promise<number> {
    return (await deps.storage.get<number>(FENCE_KEY)) ?? 0;
  }

  async function fenceThrough(epoch: number): Promise<void> {
    const previous = await fencedEpoch();
    if (epoch > previous) await deps.storage.put(FENCE_KEY, epoch);
  }

  async function liveRecord(): Promise<AwsTunnelRecord | null> {
    const rec = (await deps.storage.get<AwsTunnelRecord>(RECORD_KEY)) ?? null;
    return rec && rec.leaseEpoch > await fencedEpoch() ? rec : null;
  }

  /** Persist the fence (and, with a cause, the tombstone) before teardown; retain both after removing the tunnel record. */
  async function destroy(api: CloudflareTunnelApi, rec: AwsTunnelRecord, cause?: AwsTunnelDestroyCause): Promise<void> {
    await fenceThrough(rec.leaseEpoch);
    if (cause) {
      const subject = logSubject(rec);
      await deps.storage.put<Tombstone>(TOMBSTONE_KEY, { cause, ...subject, at: now() });
      console.log('[aws-tunnels] tunnel_destroyed', { cause, ...subject });
    }
    await api.deleteDnsRecord(rec.dnsRecordId);
    await api.deleteTunnel(rec.tunnelId);
    await deps.storage.delete(RECORD_KEY);
  }

  /** Delete, by name, whatever an unfinished create left behind; then forget it. */
  async function cleanupPending(api: CloudflareTunnelApi, pending: PendingCreate): Promise<void> {
    const dns = await api.findDnsCname(pending.hostname);
    if (dns) await api.deleteDnsRecord(dns.id);
    const tunnel = await api.findTunnelByName(pending.tunnelName);
    if (tunnel) await api.deleteTunnel(tunnel.id);
    await deps.storage.delete(PENDING_KEY);
  }

  /** This epoch's tunnel: adopt the one a lost create response left (same deterministic name), else create. */
  async function ensureTunnel(api: CloudflareTunnelApi, name: string, at: { leg: TunnelLeg }): Promise<string> {
    at.leg = 'find';
    const found = await api.findTunnelByName(name);
    if (found) return found.id;
    at.leg = 'create';
    try {
      return (await api.createTunnel(name)).id;
    } catch (err) {
      // Ambiguous: Cloudflare may have committed the create before the response was lost.
      const after = await api.findTunnelByName(name).catch(() => null);
      if (after) return after.id;
      throw err;
    }
  }

  /** This epoch's CNAME: adopt one already pointing at the tunnel; replace one pointing elsewhere. */
  async function ensureDns(api: CloudflareTunnelApi, hostname: string, target: string): Promise<string> {
    const found = await api.findDnsCname(hostname);
    if (found && found.content === target) return found.id;
    // The hostname is this sandbox+generation+epoch's own name: a record pointing elsewhere is an
    // orphan of a rolled-back attempt for this same epoch, never another computer's.
    if (found) await api.deleteDnsRecord(found.id);
    try {
      return (await api.createDnsCname(hostname, target)).id;
    } catch (err) {
      const after = await api.findDnsCname(hostname).catch(() => null);
      if (after && after.content === target) return after.id;
      throw err;
    }
  }

  /**
   * List the connector now and act on it: only the instance's address verifies (and clears a recorded loss); another
   * address destroys the record; an EMPTY list for a VERIFIED record records when its connector was first found gone
   * (`connectorLostAt`, kept until it verifies again). A failed list proves nothing either way and changes nothing.
   */
  async function checkConnector(api: CloudflareTunnelApi, rec: AwsTunnelRecord): Promise<AwsConnectorCheck> {
    const checkedAt = now();
    const origins = await api.listConnectorOrigins(rec.tunnelId).catch(() => null);
    const check: AwsConnectorCheck = !origins ? 'error' : origins.length === 0 ? 'empty'
      : origins.every((ip) => ip === rec.publicIp) ? 'verified' : 'mismatch';
    lastCheck = { tunnelId: rec.tunnelId, at: checkedAt, check };
    // The record holds the control key, AI nonce, address and hostname: only its ids reach the log.
    const subject = logSubject(rec);
    if (check === 'verified') {
      const { connectorLostAt, ...kept } = rec;
      await deps.storage.put(RECORD_KEY, { ...kept, originVerified: true, originVerifiedAt: checkedAt });
      if (connectorLostAt !== undefined) console.log('[aws-tunnels] connector_restored', { ...subject, lostForMs: checkedAt - connectorLostAt });
    } else if (check === 'mismatch') {
      await destroy(api, rec, 'mismatch_destroy').catch((err: unknown) => logTunnelFailure('origin_fence_failed', 'fence', tunnelErrorCode(err), subject));
    } else if (check === 'empty' && rec.originVerified && rec.connectorLostAt === undefined) {
      await deps.storage.put(RECORD_KEY, { ...rec, connectorLostAt: checkedAt });
      console.warn('[aws-tunnels] connector_lost', subject);
    }
    return check;
  }

  async function verifyOrigin(rec: AwsTunnelRecord): Promise<'verified' | 'mismatch' | 'not_connected'> {
    if (!deps.api) return 'not_connected';
    if (isAwsOriginFresh(rec, now())) return 'verified';
    const check = await checkConnector(deps.api, rec);
    return check === 'verified' || check === 'mismatch' ? check : 'not_connected';
  }

  return {
    // Internal Worker RPC only. Serialize against fencing and concurrent desktop opens;
    // retries for one host boot must deliver the same token to the running container.
    aiNonce: (generation: number, leaseEpoch: number, bootId: string): Promise<string | null> => serial(async () => {
      if (!/^[0-9a-f-]{36}$/.test(bootId)) return null;
      const rec = await liveRecord();
      if (!rec || rec.generation !== generation || rec.leaseEpoch !== leaseEpoch) return null;
      if (rec.aiBootId === bootId && rec.aiProxyNonce) return rec.aiProxyNonce;
      const nonce = crypto.randomUUID();
      await deps.storage.put(RECORD_KEY, { ...rec, aiBootId: bootId, aiProxyNonce: nonce });
      return nonce;
    }),
    // Internal Worker RPC only. The config push to the RUNNING desktop of this host boot (the
    // host applies it only by restarting the desktop, so the open path pushes it once and then
    // waits: aws-ice.ts ensureAwsDesktopConfig). Compare-and-set: it applies only while the
    // record still shows the push the caller read (`expectAt`, that push's time; null for none),
    // so of overlapping asks exactly one claims the push. No `expiresAt` claims it (the push is
    // in flight); an `expiresAt` records the config the host holds (its expiry identifies it);
    // `release` drops a claim whose push failed. Answers the record's new time (0 once
    // released), null when refused. Same epoch checks as aiNonce.
    restartPush: (generation: number, leaseEpoch: number, bootId: string, expectAt: number | null,
      next: { expiresAt?: number; release?: boolean } = {}): Promise<number | null> => serial(async () => {
      if (!/^[0-9a-f-]{36}$/.test(bootId) || (expectAt !== null && (!Number.isSafeInteger(expectAt) || expectAt < 0))) return null;
      if (next.expiresAt !== undefined && (!Number.isSafeInteger(next.expiresAt) || next.expiresAt <= 0)) return null;
      const rec = await liveRecord();
      if (!rec || rec.generation !== generation || rec.leaseEpoch !== leaseEpoch) return null;
      const current = rec.restartPushBootId === bootId && typeof rec.restartPushAt === 'number' ? rec.restartPushAt : null;
      if (current !== expectAt) return null;
      const out: AwsTunnelRecord = { ...rec };
      delete out.restartPushBootId;
      delete out.restartPushExpiresAt;
      delete out.restartPushAt;
      if (next.release === true) {
        await deps.storage.put(RECORD_KEY, out);
        return 0;
      }
      const at = now();
      await deps.storage.put(RECORD_KEY, { ...out, restartPushBootId: bootId, restartPushAt: at,
        ...(next.expiresAt === undefined ? {} : { restartPushExpiresAt: next.expiresAt }) });
      return at;
    }),
    // Keep unverified records available to the open path's explicit verdict check.
    get: (): Promise<AwsTunnelRecord | null> => serial(async () => {
      const rec = await liveRecord();
      if (!rec || !rec.originVerified) return rec;
      return await verifyOrigin(rec) === 'verified' ? liveRecord() : null;
    }),

    getForBrowser: (): Promise<AwsTunnelRecord | null> => serial(async () => {
      const rec = await liveRecord();
      if (!rec) return null;
      if (!rec.originVerified && browserCheckFailure?.tunnelId === rec.tunnelId
        && now() - browserCheckFailure.lastCheckFailedAt < 10_000) return null;
      // This current-epoch record was created only by an app-authorized, claims-matched
      // create. First verification only checks connector origin IPs (non-empty, all equal
      // to rec.publicIp), the same check the open path performs.
      const verdict = await verifyOrigin(rec);
      browserCheckFailure = verdict === 'not_connected' && !rec.originVerified
        ? { tunnelId: rec.tunnelId, lastCheckFailedAt: now() } : null;
      return verdict === 'verified' ? liveRecord() : null;
    }),

    create: (claims: PreviewTokenV2Claims | undefined, text: string): Promise<TunnelResult> => serial(async () => {
      const body = parseCreateBody(text);
      if (!body) return fail(400, 'tunnel_request_invalid');
      if (!claims || !claimsMatch(claims, body)) return fail(401, 'tunnel_claims_mismatch');
      if (body.leaseEpoch <= await fencedEpoch()) return fail(409, 'stale_epoch');
      if (!deps.api || !deps.zone) return fail(503, 'tunnel_api_not_configured');
      const api = deps.api;
      const existing = (await deps.storage.get<AwsTunnelRecord>(RECORD_KEY)) ?? null;
      if (body.replay) {
        // Read-only replay of THIS epoch's completed create: the app re-derives the same control key
        // when a host retries an enrollment whose 200 was lost. Only the exact record, key included,
        // inside the window, gets the SAME tunnel's token; a replay never creates or replaces anything.
        // No record for THIS epoch at all (its create never completed): 404, so the app may create it.
        // A record that is not this exact key/instance/address, or is past the window: 409, final.
        if (!existing || existing.leaseEpoch !== body.leaseEpoch || existing.generation !== body.generation) {
          return fail(404, 'tunnel_absent');
        }
        if (!isExactReplay(existing, body) || now() - existing.createdAt > TUNNEL_REPLAY_WINDOW_MS) {
          return fail(409, 'tunnel_replay_refused');
        }
        try {
          return { status: 200, body: { tunnelToken: await api.getTunnelToken(existing.tunnelId) } };
        } catch (err) {
          return failLogged(502, 'tunnel_create_failed', 'create_failed', 'token', err, body);
        }
      }
      if (existing) {
        if (existing.leaseEpoch > body.leaseEpoch || (existing.leaseEpoch === body.leaseEpoch && existing.generation !== body.generation)) {
          return fail(409, 'stale_epoch');
        }
        if (existing.leaseEpoch === body.leaseEpoch) return fail(409, 'tunnel_exists');
        try {
          await destroy(api, existing); // fence-first: the older epoch is gone before the next exists
        } catch (err) {
          return failLogged(502, 'tunnel_fence_failed', 'fence_failed', 'fence', err, body);
        }
      }
      const hostname = awsOriginHostname(body.sandboxId, body.generation, body.leaseEpoch, deps.zone);
      const pending: PendingCreate = {
        computerId: body.computerId, sandboxId: body.sandboxId, generation: body.generation, leaseEpoch: body.leaseEpoch,
        tunnelName: tunnelNameFor(body.sandboxId, body.generation, body.leaseEpoch), hostname,
      };
      // The step in flight, for the failure log only.
      const at: { leg: TunnelLeg } = { leg: 'store' };
      try {
        // An older epoch's unfinished create: fence-first, delete its leftovers before this one exists.
        const prior = (await deps.storage.get<PendingCreate>(PENDING_KEY)) ?? null;
        if (prior && (prior.leaseEpoch !== pending.leaseEpoch || prior.generation !== pending.generation || prior.computerId !== pending.computerId)) {
          if (prior.leaseEpoch > pending.leaseEpoch) return fail(409, 'stale_epoch');
          at.leg = 'cleanup';
          await cleanupPending(api, prior);
        }
        // Before the first Cloudflare call, so a lost response is always recoverable by name.
        at.leg = 'store';
        await deps.storage.put(PENDING_KEY, pending);
        const tunnelId = await ensureTunnel(api, pending.tunnelName, at);
        // Drain every leg before returning or releasing the serial queue: a failed
        // sibling must not let removal/new-epoch cleanup overtake an outstanding write.
        // Defer invocation too, so a synchronous throw cannot bypass the barrier.
        const [ingress, dns, token] = await Promise.allSettled([
          Promise.resolve().then(() => api.putTunnelIngress(tunnelId, hostname, `http://127.0.0.1:${edgePort}`)),
          Promise.resolve().then(() => ensureDns(api, hostname, `${tunnelId}.cfargotunnel.com`)),
          Promise.resolve().then(() => api.getTunnelToken(tunnelId)),
        ]);
        if (ingress.status === 'rejected') { at.leg = 'ingress'; throw ingress.reason; }
        if (dns.status === 'rejected') { at.leg = 'dns'; throw dns.reason; }
        if (token.status === 'rejected') { at.leg = 'token'; throw token.reason; }
        const dnsRecordId = dns.value;
        const tunnelToken = token.value;
        const record: AwsTunnelRecord = {
          computerId: body.computerId, sandboxId: body.sandboxId, generation: body.generation, leaseEpoch: body.leaseEpoch,
          instanceId: body.instanceId, region: body.region, publicIp: body.publicIp, tunnelId, dnsRecordId, hostname,
          controlKey: body.controlKey, createdAt: now(), originVerified: false,
        };
        at.leg = 'store';
        await deps.storage.put(RECORD_KEY, record);
        await deps.storage.delete(PENDING_KEY);
        return { status: 200, body: { tunnelToken } };
      } catch (err) {
        // No blind rollback: an id whose response was lost cannot be deleted by id anyway. The pending
        // marker stays, so a retry ADOPTS by name, and a removal or the next epoch deletes by name.
        return failLogged(502, 'tunnel_create_failed', 'create_failed', at.leg, err, body);
      }
    }),

    remove: (claims: PreviewTokenV2Claims | undefined, text: string): Promise<TunnelResult> => serial(async () => {
      const body = parseDeleteBody(text);
      if (!body) return fail(400, 'tunnel_request_invalid');
      if (!claims || !claimsMatch(claims, body)) return fail(401, 'tunnel_claims_mismatch');
      const existing = (await deps.storage.get<AwsTunnelRecord>(RECORD_KEY)) ?? null;
      if (existing && (existing.computerId !== body.computerId || existing.leaseEpoch > body.leaseEpoch)) {
        return { status: 200, body: { deleted: false } };
      }
      let leg: TunnelLeg = 'fence';
      try {
        await fenceThrough(body.leaseEpoch);
        const pending = (await deps.storage.get<PendingCreate>(PENDING_KEY)) ?? null;
        const cleanable = pending && pending.computerId === body.computerId && pending.leaseEpoch <= body.leaseEpoch;
        if (!existing && !cleanable) return { status: 200, body: { deleted: false } };
        if (!deps.api) return fail(503, 'tunnel_api_not_configured');
        if (existing) await destroy(deps.api, existing, 'app_remove');
        leg = 'cleanup';
        if (cleanable) await cleanupPending(deps.api, pending);
      } catch (err) {
        return failLogged(502, 'tunnel_fence_failed', 'remove_failed', leg, err, body);
      }
      return { status: 200, body: { deleted: true } };
    }),

    /** C-6 step 5: the connector must come from the instance's public address. */
    verifyOrigin: (): Promise<'verified' | 'mismatch' | 'not_connected'> => serial(async () => {
      const rec = await liveRecord();
      return rec ? verifyOrigin(rec) : 'not_connected';
    }),

    /**
     * Internal Worker RPC, for a FAILED open only (aws-origin.ts `handleAwsPreview`): this sandbox's account. The live
     * record's connector is listed again past the verification TTL (the host's status not answering behind a fresh
     * verification is how a lost connector first shows), reusing any list under AWS_CONNECTOR_RECHECK_MS old for the
     * same tunnel. Ids and closed codes only.
     */
    connectorState: (): Promise<AwsConnectorState> => serial(async () => {
      const before = await liveRecord();
      let check: AwsConnectorCheck = 'error';
      if (before && deps.api) {
        const at = now();
        const recent = lastCheck !== null && lastCheck.tunnelId === before.tunnelId && lastCheck.at <= at
          && at - lastCheck.at < AWS_CONNECTOR_RECHECK_MS;
        check = recent ? lastCheck!.check : await checkConnector(deps.api, before);
      }
      const rec = await liveRecord();
      const tomb = (await deps.storage.get<Tombstone>(TOMBSTONE_KEY)) ?? null;
      const at = now();
      return {
        live: rec ? {
          ...logSubject(rec), check,
          ...(rec.connectorLostAt === undefined ? {} : { lostForMs: Math.max(0, at - rec.connectorLostAt) }),
        } : null,
        ...(tomb ? { destroyed: { cause: tomb.cause, ...logSubject(tomb) } } : {}),
      };
    }),
  };
}

export interface AwsTunnelEnv {
  AWS_ORIGIN_ZONE?: string;
  AWS_ORIGIN_ZONE_ALLOWLIST?: string;
  AWS_EDGE_PORT?: string;
  AWS_TUNNEL_CF_ACCOUNT_ID?: string;
  AWS_TUNNEL_CF_ZONE_ID?: string;
  AWS_TUNNEL_CF_API_TOKEN?: string;
}

/** Internal protocol between the Worker and its registry object (never exposed to clients). */
export const REGISTRY_PATHS = { create: '/create', remove: '/remove', get: '/get', getForBrowser: '/get-for-browser', verifyOrigin: '/verify-origin', aiNonce: '/ai-nonce', restartPush: '/restart-push', connectorState: '/connector-state' } as const;

/**
 * One per sandbox (`idFromName(sandboxId)`). Classic Durable Object `fetch` interface, so
 * it needs no `cloudflare:workers` import; bound as `AWS_TUNNELS` (see the index hook).
 */
export class AwsTunnelRegistry {
  private readonly service: ReturnType<typeof createAwsTunnelService>;

  constructor(
    state: { storage: TunnelStorage },
    env: AwsTunnelEnv,
    fetchFn: FetchLike = (u, i) => fetch(u, i),
    resolveZone: (env: AwsTunnelEnv) => string | null = resolveAwsOriginZone,
    nowMs: () => number = Date.now,
  ) {
    const configured = env.AWS_TUNNEL_CF_ACCOUNT_ID && env.AWS_TUNNEL_CF_ZONE_ID && env.AWS_TUNNEL_CF_API_TOKEN;
    const port = Number(env.AWS_EDGE_PORT ?? AWS_EDGE_PORT_DEFAULT);
    this.service = createAwsTunnelService({
      api: configured
        ? createCloudflareTunnelApi({ accountId: env.AWS_TUNNEL_CF_ACCOUNT_ID!, zoneId: env.AWS_TUNNEL_CF_ZONE_ID!, apiToken: env.AWS_TUNNEL_CF_API_TOKEN!, fetch: fetchFn })
        : null,
      storage: state.storage,
      zone: resolveZone(env),
      nowMs,
      edgePort: Number.isSafeInteger(port) && port > 1024 && port < 65536 ? port : AWS_EDGE_PORT_DEFAULT,
    });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const reply = (r: TunnelResult) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    if (request.method === 'POST' && path === REGISTRY_PATHS.aiNonce) {
      const b = await request.json() as { generation: number; leaseEpoch: number; bootId: string };
      const nonce = await this.service.aiNonce(b.generation, b.leaseEpoch, b.bootId);
      return reply({ status: nonce ? 200 : 409, body: { nonce } });
    }
    if (request.method === 'POST' && path === REGISTRY_PATHS.restartPush) {
      const b = await request.json() as { generation: number; leaseEpoch: number; bootId: string; expectAt?: number | null; expiresAt?: number; release?: boolean };
      const at = await this.service.restartPush(b.generation, b.leaseEpoch, b.bootId, b.expectAt ?? null,
        { expiresAt: b.expiresAt, release: b.release === true });
      return reply({ status: at === null ? 409 : 200, body: { at } });
    }
    if (request.method === 'GET' && path === REGISTRY_PATHS.get) {
      return new Response(JSON.stringify({ record: await this.service.get() }), { headers: { 'content-type': 'application/json' } });
    }
    if (request.method === 'GET' && path === REGISTRY_PATHS.getForBrowser) {
      return new Response(JSON.stringify({ record: await this.service.getForBrowser() }), { headers: { 'content-type': 'application/json' } });
    }
    if (request.method === 'POST' && path === REGISTRY_PATHS.verifyOrigin) {
      return new Response(JSON.stringify({ verdict: await this.service.verifyOrigin() }), { headers: { 'content-type': 'application/json' } });
    }
    if (request.method === 'POST' && path === REGISTRY_PATHS.connectorState) {
      return new Response(JSON.stringify({ state: await this.service.connectorState() }), { headers: { 'content-type': 'application/json' } });
    }
    if (request.method === 'POST' && (path === REGISTRY_PATHS.create || path === REGISTRY_PATHS.remove)) {
      let envelope: { claims?: PreviewTokenV2Claims; body?: string };
      try {
        envelope = (await request.json()) as { claims?: PreviewTokenV2Claims; body?: string };
      } catch {
        return reply(fail(400, 'tunnel_request_invalid'));
      }
      const text = typeof envelope.body === 'string' ? envelope.body : '';
      return reply(path === REGISTRY_PATHS.create ? await this.service.create(envelope.claims, text) : await this.service.remove(envelope.claims, text));
    }
    return reply(fail(404, 'not_found'));
  }
}

/** A registry stub: anything with a `fetch` (the DO stub in production, the object itself in tests). */
export type RegistryFor = (sandboxId: string) => { fetch(request: Request): Promise<Response> };

/**
 * `POST|DELETE /internal/aws/tunnels`. `claims` are the v2 claims the Worker's pre-check
 * already verified against this exact body; none means 401. The registry is the one
 * for the claims' sandbox, so a body naming another sandbox fails `claimsMatch` there.
 */
export async function routeAwsTunnels(method: string, claims: PreviewTokenV2Claims | undefined, bodyText: string, registryFor: RegistryFor): Promise<Response> {
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (method !== 'POST' && method !== 'DELETE') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!claims) return json({ ok: false, error: 'hmac_v2_required' }, 401);
  if (claims.provider !== 'aws-ec2' || !isRoutableSandboxId(claims.sandboxId)) return json({ ok: false, error: 'tunnel_claims_mismatch' }, 401);
  const path = method === 'POST' ? REGISTRY_PATHS.create : REGISTRY_PATHS.remove;
  return registryFor(claims.sandboxId).fetch(new Request(`https://aws-tunnels${path}`, {
    method: 'POST',
    body: JSON.stringify({ claims, body: bodyText }),
    headers: { 'content-type': 'application/json' },
  }));
}

export async function lookupAwsTunnel(registryFor: RegistryFor, sandboxId: string): Promise<AwsTunnelRecord | null> {
  return lookupRecord(registryFor, sandboxId, REGISTRY_PATHS.get);
}

/** Browser forwarding requires a fresh verified record, including on the first request. */
export async function lookupAwsTunnelForBrowser(registryFor: RegistryFor, sandboxId: string): Promise<AwsTunnelRecord | null> {
  return lookupRecord(registryFor, sandboxId, REGISTRY_PATHS.getForBrowser);
}

async function lookupRecord(registryFor: RegistryFor, sandboxId: string, path: string): Promise<AwsTunnelRecord | null> {
  if (!isRoutableSandboxId(sandboxId)) return null;
  const res = await registryFor(sandboxId).fetch(new Request(`https://aws-tunnels${path}`));
  if (!res.ok) return null;
  const { record } = (await res.json()) as { record: AwsTunnelRecord | null };
  return record && record.sandboxId === sandboxId ? record : null;
}

/** A failed open's account of this sandbox (the registry's `connectorState`); null when the registry does not answer. */
export async function readAwsConnectorState(registryFor: RegistryFor, sandboxId: string): Promise<AwsConnectorState | null> {
  if (!isRoutableSandboxId(sandboxId)) return null;
  const res = await registryFor(sandboxId).fetch(new Request(`https://aws-tunnels${REGISTRY_PATHS.connectorState}`, { method: 'POST' }));
  if (!res.ok) return null;
  const { state } = (await res.json()) as { state?: AwsConnectorState | null };
  return state ?? null;
}

export async function verifyAwsTunnelOrigin(registryFor: RegistryFor, sandboxId: string): Promise<'verified' | 'mismatch' | 'not_connected'> {
  const res = await registryFor(sandboxId).fetch(new Request(`https://aws-tunnels${REGISTRY_PATHS.verifyOrigin}`, { method: 'POST' }));
  if (!res.ok) return 'not_connected';
  const { verdict } = (await res.json()) as { verdict: 'verified' | 'mismatch' | 'not_connected' };
  return verdict;
}
