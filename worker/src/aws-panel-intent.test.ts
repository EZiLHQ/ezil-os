/**
 * Owner-attested panel intent route (aws-panel-intent.ts). Synthetic only: the host is the REAL
 * Python edge verifier and intent store (edge.verify_gw + panel_intent_store.deliver, run with
 * python3 -I against a scratch runDir), so a delivered intent proves the gw1 header, the signed
 * body digest, the body shape and the pi1 MAC agree across languages. No network, no secrets.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vectors from './aws-gateway.vectors.json';
import { decodeControlKey, verifyGatewayHeader, type AwsTunnelRecord, type FetchLike } from './aws-origin';
import {
  handleAwsPanelIntent, ownerSandboxId, PANEL_INTENT_CONTROL_PREFIX, panelIntentPolicyFromEnv, type PanelIntentPolicy,
} from './aws-panel-intent';
import { mintPreviewTokenV2 } from './hmac';

const HOST_LIB = join(import.meta.dir, '..', '..', 'infra', 'host-agent', 'lib');
const NOW = 1_800_000_000_000;
const SECRET = 'panel-intent-test-secret';
const OWNER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_USER = 'cccccccc-dddd-4eee-8fff-000000000000';
const COMPUTER = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const BOOT = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const OP = '11111111-2222-4333-8444-555555555555';
const FG = 'claude-opus-5-5', SMALL = 'claude-haiku-5-5';
const record: AwsTunnelRecord = {
  computerId: COMPUTER, sandboxId: ownerSandboxId(OWNER, COMPUTER), generation: 3, leaseEpoch: 7,
  instanceId: 'i-0123456789abcdef0', region: 'ap-south-1', publicIp: '13.200.1.2', tunnelId: 't', dnsRecordId: 'd', hostname: '',
  controlKey: vectors.controlKeyBase64, createdAt: NOW, originVerified: true,
};
const target = { record, zone: 'origin.example.net' };
const policy: PanelIntentPolicy = { foreground: [FG], small: [SMALL], maxLaunches: 4, windowMs: 900_000 };
const path = `/sandbox/${record.sandboxId}/panel-intent`;
const goodBody = JSON.stringify({ operationId: OP, models: { foreground: FG, small: SMALL } });
const RUN_DIRS: string[] = [];
afterAll(() => { for (const d of RUN_DIRS) rmSync(d, { recursive: true, force: true }); });

// The host: verify gw1 for this lease, the body's sha256 against the signed path, then store with
// the real panel_intent_store under the real control key, this host's binding and boot.
const PY = String.raw`
import base64, hashlib, json, sys
sys.path.insert(0, sys.argv[1])
from ezil_host import edge, panel_intent_store
from ezil_host.fsops import Refused
req = json.load(sys.stdin)
key = base64.b64decode(req["keyB64"])
lease = req["lease"]
ok, err = edge.verify_gw(req["gw"], key, lease, "POST", req["path"], req["nowS"])
if not ok:
    print(json.dumps({"status": 401, "body": {"ok": False, "error": err}})); sys.exit()
m = edge.PANEL_INTENT_RE.fullmatch(req["path"])
body = req["body"].encode()
if not m or hashlib.sha256(body).hexdigest() != m.group(1):
    print(json.dumps({"status": 400, "body": {"ok": False, "error": "panel_intent_digest_mismatch"}})); sys.exit()
try:
    out = panel_intent_store.deliver(req["runDir"], key, {**lease, "bootId": req["bootId"]}, body, req["nowMs"])
    stored = panel_intent_store.load(req["runDir"])
    print(json.dumps({"status": 200, "body": {"ok": True, **out}, "stored": stored}))
except Refused as e:
    print(json.dumps({"status": 409, "body": {"ok": False, "error": e.code}}))
`;

interface HostCall { path: string; body: string; gw: string | null; stored?: [Record<string, unknown>, string] | null; status: number }

function host(opts: { tamper?: (body: string) => string; keyB64?: string; bootId?: string; reply?: () => Response } = {}) {
  const runDir = mkdtempSync(join(tmpdir(), 'ezil-panel-intent-route-'));
  RUN_DIRS.push(runDir);
  const calls: HostCall[] = [];
  let statusReads = 0;
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    expect(u.hostname).toBe(`c-${record.sandboxId}-g3-e7.${target.zone}`);
    expect(init.redirect).toBe('manual');
    const gw = new Headers(init.headers).get('x-ezil-gw');
    if (u.pathname === '/__ezil/control/desktop') {
      statusReads++;
      expect(await verifyGatewayHeader(gw, decodeControlKey(record.controlKey)!, record, 'GET', u.pathname,
        Math.floor(NOW / 1000))).toEqual({ ok: true });
      return Response.json({ ok: true, desktop: 'running', ice: 'applied', configured: true, expiresAt: null, bootId: BOOT });
    }
    expect(u.pathname.startsWith(PANEL_INTENT_CONTROL_PREFIX)).toBe(true);
    expect(init.method).toBe('POST');
    if (opts.reply) return opts.reply();
    const body = (opts.tamper ?? ((b: string) => b))(String(init.body));
    const r = spawnSync('python3', ['-I', '-c', PY, HOST_LIB], {
      input: JSON.stringify({ keyB64: opts.keyB64 ?? vectors.controlKeyBase64, gw, path: u.pathname, body, runDir,
        lease: { computerId: COMPUTER, generation: 3, leaseEpoch: 7 }, bootId: opts.bootId ?? BOOT,
        nowS: Math.floor(NOW / 1000), nowMs: NOW }),
      encoding: 'utf8',
    });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout) as { status: number; body: Record<string, unknown>; stored?: [Record<string, unknown>, string] | null };
    calls.push({ path: u.pathname, body, gw, stored: out.stored, status: out.status });
    return Response.json(out.body, { status: out.status });
  };
  return { fetchFn, calls, statusReads: () => statusReads };
}

async function request(raw = goodBody, claims: Record<string, unknown> = {}, pathname = path, method = 'POST',
  secret = SECRET): Promise<Request> {
  const token = await mintPreviewTokenV2(secret, { ts: NOW, sandboxId: record.sandboxId, computerId: COMPUTER, userId: OWNER,
    provider: 'aws-ec2', store: '', generation: 3, leaseEpoch: 7, ...claims }, { method, path: pathname, body: raw });
  return new Request(`https://worker.example${pathname}`, { method, headers: { 'x-ezil-auth': token },
    ...(method === 'GET' ? {} : { body: raw }) });
}

const noFetch: FetchLike = async () => { throw new Error('unexpected host call'); };
const run = (req: Request, fetchFn: FetchLike = noFetch, p: PanelIntentPolicy | null = policy, t = target) =>
  handleAwsPanelIntent(req, t, [SECRET], fetchFn, p, NOW);

describe('owner-attested panel intent delivery', () => {
  it('signs, delivers and the real host verifies and stores the intent; the MAC never reaches the caller', async () => {
    const h = host();
    const res = await run(await request(), h.fetchFn);
    expect(res.status).toBe(201);
    const out = await res.json() as Record<string, unknown>;
    expect(out).toEqual({ ok: true, outcome: 'intent_delivered', operationId: OP, notAfter: NOW + policy.windowMs });
    expect(h.statusReads()).toBe(1);
    expect(h.calls).toHaveLength(1);
    const [stored, mac] = h.calls[0]!.stored!;
    expect(stored).toEqual({
      v: 1, operationId: OP, ownerUserId: OWNER, computerId: COMPUTER, generation: 3, leaseEpoch: 7, bootId: BOOT,
      models: { foreground: FG, small: SMALL }, maxLaunches: policy.maxLaunches, notBefore: NOW, notAfter: NOW + policy.windowMs,
    });
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(out)).not.toContain(mac);
    // The delivered body's sha256 is the signed path's digest, and the gw1 header covers that path.
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(h.calls[0]!.body)));
    expect(h.calls[0]!.path).toBe(PANEL_INTENT_CONTROL_PREFIX + [...digest].map((x) => x.toString(16).padStart(2, '0')).join(''));
    expect(await verifyGatewayHeader(h.calls[0]!.gw, decodeControlKey(record.controlKey)!, record, 'POST', h.calls[0]!.path,
      Math.floor(NOW / 1000))).toEqual({ ok: true });
  });

  it('unauthenticated, tampered or foreign-request tokens never reach the host', async () => {
    let calls = 0;
    const count: FetchLike = async () => { calls++; return Response.json({}); };
    expect((await run(new Request(`https://worker.example${path}`, { method: 'POST', body: goodBody }), count)).status).toBe(401);
    const bad = await request(); bad.headers.set('x-ezil-auth', 'v2.bad.' + '0'.repeat(64));
    expect((await run(bad, count)).status).toBe(401);
    expect((await run(await request(goodBody, {}, path, 'POST', 'another-secret'), count)).status).toBe(401);
    expect((await handleAwsPanelIntent(await request(), target, [], count, policy, NOW)).status).toBe(401);
    // A token minted for another body (another operation or models) does not authorize this one.
    const swapped = await request(JSON.stringify({ operationId: OP, models: { foreground: FG, small: FG } }));
    const forged = new Request(swapped.url, { method: 'POST', headers: swapped.headers, body: goodBody });
    expect((await run(forged, count)).status).toBe(401);
    expect(calls).toBe(0);
  });

  it.each([{ provider: 'cloudflare' }, { generation: 4 }, { leaseEpoch: 8 }, { computerId: '1c8e7f3b-2d4a-4b6c-9d8e-1f2a3b4c5d6e' },
    { sandboxId: 'guac-foreign-foreign' }])('a token for another binding is refused: %j', async (claims) => {
    expect((await run(await request(goodBody, claims))).status).toBe(409);
  });

  it('an unverified origin is refused', async () => {
    expect((await run(await request(), noFetch, policy, { ...target, record: { ...record, originVerified: false } })).status).toBe(409);
  });

  it('a validly signed token whose user does not own the sandbox is refused before any host call', async () => {
    const other = await run(await request(goodBody, { userId: OTHER_USER }));
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ ok: false, outcome: 'not_owner' });
    expect((await run(await request(goodBody, { userId: 'test' }))).status).toBe(403);
  });

  it('models outside the panel allowlist are refused before any host call', async () => {
    for (const models of [{ foreground: 'claude-fable-5-1', small: SMALL }, { foreground: FG, small: 'claude-opus-5-5' },
      { foreground: FG, small: FG }, { foreground: 'gpt-5', small: SMALL }, { foreground: 7, small: SMALL }]) {
      const res = await run(await request(JSON.stringify({ operationId: OP, models })));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, outcome: 'model_not_offered' });
    }
  });

  it('the caller cannot choose the owner, binding, boot, budget or window', async () => {
    for (const extra of [{ ownerUserId: OTHER_USER }, { bootId: BOOT }, { maxLaunches: 64 }, { notAfter: NOW + 3_600_000 },
      { computerId: COMPUTER }, { generation: 3 }]) {
      const res = await run(await request(JSON.stringify({ operationId: OP, models: { foreground: FG, small: SMALL }, ...extra })));
      expect(res.status).toBe(400);
    }
  });

  it.each(['', 'not json', '[]', '{}', JSON.stringify({ operationId: 'nope', models: { foreground: FG, small: SMALL } }),
    JSON.stringify({ operationId: OP, models: { foreground: FG } }), JSON.stringify({ operationId: OP, models: [FG, SMALL] }),
    'x'.repeat(513)])('a malformed or oversized body is refused: %s', async (raw) => {
    expect((await run(await request(raw))).status).toBe(400);
  });

  it('wrong method, path or query is refused', async () => {
    for (const [p, m] of [[path, 'GET'], [`${path}?operationId=${OP}`, 'POST'], ['/sandbox/guac-foreign-foreign/panel-intent', 'POST']]) {
      expect((await run(await request(goodBody, {}, p!, m!))).status).toBe(400);
    }
  });

  it('the real host refuses a tampered delivery or a wrong key, and the caller sees a redacted failure', async () => {
    const tamper = host({ tamper: (b) => b.replace('"maxLaunches":4', '"maxLaunches":64') });
    const res = await run(await request(), tamper.fetchFn);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, outcome: 'panel_intent_unavailable' });
    expect(tamper.calls[0]!.status).toBe(400); // digest mismatch: the host refuses before parsing
    const wrongKey = host({ keyB64: btoa(String.fromCharCode(...new Uint8Array(32).fill(0x78))) });
    expect((await run(await request(), wrongKey.fetchFn)).status).toBe(503);
    expect(wrongKey.calls[0]!.status).toBe(401); // gw1 under another key
    const otherBoot = host({ bootId: '7a2d3e4f-5b6c-4d7e-9f80-1b2c3d4e5f60' });
    expect((await run(await request(), otherBoot.fetchFn)).status).toBe(503);
    expect(otherBoot.calls[0]!.status).toBe(409); // a host that rebooted refuses the stale boot
  });

  it('a replayed request for the same operation cannot re-sign or extend it', async () => {
    const h = host();
    expect((await run(await request(), h.fetchFn)).status).toBe(201);
    // Same operation, re-signed at a later time: the host keeps one intent per operation.
    const later = await handleAwsPanelIntent(await request(), target, [SECRET], h.fetchFn, policy, NOW + 1000);
    expect(later.status).toBe(503);
    expect(h.calls[1]!.status).toBe(409);
  });

  it('only an exact host acknowledgment is success; every other answer is redacted', async () => {
    for (const reply of [() => Response.json({ ok: false, error: 'LEAK' }, { status: 409 }),
      () => Response.json({ ok: true, state: 'stored', operationId: OP, notAfter: 1 }),
      () => Response.json({ ok: true, state: 'stored', operationId: '22222222-3333-4444-8555-666666666666', notAfter: NOW + policy.windowMs }),
      () => Response.json({ ok: true, state: 'queued', operationId: OP, notAfter: NOW + policy.windowMs }),
      () => new Response('LEAK'), () => { throw new Error('LEAK'); }]) {
      const res = await run(await request(), host({ reply }).fetchFn);
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain('LEAK');
    }
  });

  it('a host without a boot id or an unreachable host is refused', async () => {
    const noBoot: FetchLike = async () => Response.json({ ok: true, desktop: 'absent', ice: 'none', configured: false, expiresAt: null });
    expect((await run(await request(), noBoot)).status).toBe(503);
    expect((await run(await request(), async () => { throw new Error('down'); })).status).toBe(503);
  });

  it('the route is off without a valid policy', async () => {
    expect((await run(await request(), noFetch, null)).status).toBe(503);
    expect(panelIntentPolicyFromEnv({})).toBeNull();
    expect(panelIntentPolicyFromEnv({ PANEL_INTENT_FOREGROUND_MODELS: FG })).toBeNull();
    expect(panelIntentPolicyFromEnv({ PANEL_INTENT_FOREGROUND_MODELS: 'gpt-5', PANEL_INTENT_SMALL_MODELS: SMALL })).toBeNull();
    expect(panelIntentPolicyFromEnv({ PANEL_INTENT_FOREGROUND_MODELS: ` ${FG} ,`, PANEL_INTENT_SMALL_MODELS: SMALL }))
      .toEqual({ foreground: [FG], small: [SMALL], maxLaunches: 8, windowMs: 1_800_000 });
  });

  it('ownerSandboxId is exactly index.ts deriveSandboxId', () => {
    // Pinned against the index.ts source (no evaluation): if deriveSandboxId changes, this fails.
    const source = readFileSync(join(import.meta.dir, 'index.ts'), 'utf8');
    const m = /function deriveSandboxId\(userId: string, scopeId\?: string\): string \{([\s\S]*?)\n\}/.exec(source);
    expect(m).not.toBeNull();
    expect(m![1]!.trim().split('\n').map((l) => l.trim())).toEqual([
      "const base = userId.replace(/[^a-z0-9]/gi, '').slice(0, 16);",
      "const project = (scopeId ?? 'default').replace(/[^a-z0-9]/gi, '').slice(0, 16);",
      'return `guac-${base}-${project}`;',
    ]);
    for (const [u, c, want] of [[OWNER, COMPUTER, 'guac-aaaaaaaabbbb4ccc-0b0b0b0b0b0b4b0b'],
      ['ABC-def_123', 'x.y-z', 'guac-ABCdef123-xyz'], ['a'.repeat(40), 'b'.repeat(40), `guac-${'a'.repeat(16)}-${'b'.repeat(16)}`]]) {
      expect(ownerSandboxId(u!, c!)).toBe(want!);
    }
  });
});
