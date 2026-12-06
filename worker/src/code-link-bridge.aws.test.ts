import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { AWS_LINK_BRIDGE_PROBE_WAIT_MS, decodeControlKey, handleAwsBrowserHost, verifyGatewayHeader } from './aws-origin';
import { awsHostOpensUrls } from './aws-open-url';
import { mintPreviewCookie } from './hmac';
import vectors from './aws-gateway.vectors.json';

// The AWS Code workbench carries the same route-mode link bridge as Cloudflare: a clicked local link goes to the shell
// for the computer's Browser instead of reaching code-server's default external tab (code-link-bridge.ts). Only on a
// host whose signed `desktop` status advertises `browserOpenUrl`: an older host keeps code-server's own tab.
const sid = 'guac-user-computer';
const base = `https://aws-8443-${sid}-aws.preview.example.org`;
const SHELL = 'https://os-staging.ezil.work';
const secret = 'local-fixture-only';
const WORKBENCH = '<!DOCTYPE html><html><head><meta charset="utf-8"><script nonce="0f3c1e9a-8b7d-4c2e-9f10-3a5b6c7d8e9f">x()</script></head><body></body></html>';
const record = {
  computerId: '11111111-1111-4111-8111-111111111111', sandboxId: sid, generation: 1, leaseEpoch: 2, instanceId: 'i-0123456789abcdef0',
  region: 'ap-south-1', publicIp: '13.200.1.2', tunnelId: 't-1', dnsRecordId: 'd-1', hostname: `c-${sid}-g1-e2.origin.example.org`,
  controlKey: vectors.controlKeyBase64, createdAt: 1, originVerified: true, originVerifiedAt: Date.now(),
} as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof handleAwsBrowserHost>[2]['lookup']>>>;

const ZONE = 'origin.example.org';
const STATUS = '/__ezil/control/desktop';
/** What the fake host answers its signed `desktop` status with; `hang` never answers (until aborted). */
type Status = Response | Error | 'hang';
const statusOk = (extra: Record<string, unknown>) => new Response(JSON.stringify({ ok: true, desktop: 'running', ...extra }), { status: 200 });

/**
 * One AWS browser request through the real handler, with the real signed status read (`awsHostOpensUrls`) behind
 * `hostOpensUrls`, both on one recording fake host: `status` for its `desktop` status (default: a host that advertises
 * `browserOpenUrl`), `body` for every forwarded `/__p/` path. `document` runs before the document is answered.
 */
async function serveWith (url: string, opts: { status?: Status; body?: string; headers?: Record<string, string>; method?: string;
  waitMs?: number; origins?: string[]; wired?: boolean; document?: () => Promise<void>; statusSeen?: () => void; statusDelayMs?: number } = {}) {
  const cookie = await mintPreviewCookie(secret, sid);
  const req = new Request(url, { method: opts.method ?? 'GET', headers: { ...(opts.headers ?? { 'sec-fetch-dest': 'iframe' }), cookie: `ezil_preview=${cookie}` } });
  const calls: string[] = [];
  const bad: string[] = [];
  let statusSignal: AbortSignal | null | undefined;
  const status = opts.status ?? statusOk({ browserOpenUrl: true });
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    const method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    const gw = await verifyGatewayHeader(new Headers(init.headers).get('x-ezil-gw'), decodeControlKey(vectors.controlKeyBase64)!,
      { computerId: record.computerId, generation: 1, leaseEpoch: 2 }, method, path, Math.floor(Date.now() / 1000));
    if (!gw.ok) bad.push(`${gw.error} ${path}`);
    if (path === STATUS) {
      statusSignal = init.signal;
      opts.statusSeen?.();
      if (opts.statusDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.statusDelayMs));
      if (status === 'hang') return new Promise<Response>(() => {});
      if (status instanceof Error) throw status;
      return status.clone();
    }
    await opts.document?.();
    return new Response(opts.body ?? WORKBENCH, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const d = { routingEnabled: true, zone: ZONE, zoneRoot: 'preview.example.org', secrets: [secret],
    codeShellOrigins: opts.origins ?? [SHELL], nowMs: () => Date.now(), lookup: async () => record, fetch, linkProbeWaitMs: opts.waitMs,
    ...(opts.wired === false ? {} : {
      hostOpensUrls: (r: typeof record, now: number, signal: AbortSignal) => awsHostOpensUrls(r, ZONE, fetch, now, undefined, signal),
    }) };
  const res = (await handleAwsBrowserHost(req, new URL(req.url), d))!;
  // Whether the status read's own signal ended aborted (read after a beat: the read may be issued just after the answer).
  const aborted = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return statusSignal?.aborted === true; };
  return { res, calls, bad, aborted };
}

async function serve (url: string, headers: Record<string, string> = { 'sec-fetch-dest': 'iframe' }, body = WORKBENCH) {
  return (await serveWith(url, { headers, body })).res;
}

const BRIDGES = ['data-ezil-folder-bridge', 'data-ezil-diag-bridge', 'data-ezil-billing-bridge'];
const count = (html: string, marker: string) => html.split(marker).length - 1;

/** Runs the link bridge exactly as served in `html`, framed by the shell, on the AWS workbench origin. */
function runServedBridge (html: string) {
  const script = /<script nonce="[^"]*" data-ezil-link-bridge="1">([\s\S]*?)<\/script>/.exec(html)?.[1];
  expect(script).toBeString();
  const posted: Array<{ message: Record<string, unknown>; origin: string }> = [];
  const opened: unknown[][] = [];
  const listeners: Array<(event: any) => void> = [];
  const parent = { postMessage(message: Record<string, unknown>, origin: string) { posted.push({ message: structuredClone(message), origin }); } };
  const window: Record<string, any> = {
    parent, location: new URL(base + '/?folder=/workspace'), navigator: { userActivation: { isActive: true } },
    open(...args: unknown[]) { opened.push(args); return 'native'; },
    addEventListener(type: string, fn: (event: any) => void) { if (type === 'message') listeners.push(fn); },
  };
  runInNewContext(script!, { window, URL, Date });
  for (const fn of listeners) fn({ source: parent, origin: SHELL, data: { type: 'ezil.code.link.hello', v: 1, nonce: 'B'.repeat(22) } });
  return { window, posted, opened };
}

describe('AWS Code workbench: the link bridge is injected in route mode', () => {
  it('the workbench document gets one link bridge, reporting to the shell origin only, with no refusal mode', async () => {
    const html = await (await serve(base + '/?folder=/workspace')).text();
    expect(html.split('data-ezil-link-bridge').length - 1).toBe(1);
    expect(html).not.toContain('refuse=');
    expect(html).not.toContain('ezil.code.link.unsupported');
    expect(html).toContain(JSON.stringify([SHELL]));
    expect(html).toContain('x()');
  });

  it('the served bridge hands this workbench\'s proxy and loopback links to the shell; other sites open natively', async () => {
    const b = runServedBridge(await (await serve(base + '/?folder=/workspace')).text());
    expect(b.window.open(base + '/proxy/3000/a?b=1#c')).toBeNull();
    expect(b.window.open(base + '/absproxy/5173/x')).toBeNull();
    expect(b.window.open('http://127.0.0.1:8000/p?q#h')).toBeNull();
    expect(b.window.open('https://example.com/')).toBe('native');
    expect(b.window.open('https://aws-8443-other-aws.preview.example.org/proxy/3000/')).toBe('native');
    expect(b.posted.filter(p => p.message.type === 'ezil.code.link')).toEqual([
      'http://localhost:3000/a?b=1#c', 'http://localhost:5173/absproxy/5173/x', 'http://127.0.0.1:8000/p?q#h',
    ].map(url => ({ message: { type: 'ezil.code.link', v: 1, nonce: 'B'.repeat(22), url }, origin: SHELL })));
    expect(b.opened).toEqual([['https://example.com/'], ['https://aws-8443-other-aws.preview.example.org/proxy/3000/']]);
  });

  it('goes exactly where the existing folder bridge goes, and never onto another port', async () => {
    for (const url of [base + '/', base + '/static/x.html', base + '/index.html']) {
      const html = await (await serve(url)).text();
      expect({ url, link: html.includes('data-ezil-link-bridge') }).toEqual({ url, link: html.includes('data-ezil-folder-bridge') });
    }
    const app = await (await serve(base.replace('aws-8443-', 'aws-3002-') + '/')).text();
    expect(app).not.toContain('data-ezil-link-bridge');
    expect(app).not.toContain('data-ezil-folder-bridge');
  });
});

describe('AWS Code workbench: the link bridge only on a host that opens URLs (browserOpenUrl)', () => {
  it('a host that advertises it: the link bridge with the other three, after one signed status read and one forward', async () => {
    const s = await serveWith(base + '/?folder=/workspace');
    const html = await s.res.text();
    expect(s.res.status).toBe(200);
    expect(count(html, 'data-ezil-link-bridge')).toBe(1);
    for (const marker of BRIDGES) expect(count(html, marker)).toBe(1);
    expect(s.calls.toSorted()).toEqual([`GET ${STATUS}`, 'GET /__p/8443/']);
    expect(s.bad).toEqual([]);
  });

  it.each([
    ['no browserOpenUrl (an older AMI)', statusOk({})],
    ['browserOpenUrl false', statusOk({ browserOpenUrl: false })],
    ['browserOpenUrl "true" (not a boolean)', statusOk({ browserOpenUrl: 'true' })],
    ['status ok:false', new Response(JSON.stringify({ ok: false, browserOpenUrl: true }), { status: 200 })],
    ['status 503', new Response(JSON.stringify({ ok: true, browserOpenUrl: true }), { status: 503 })],
    ['status not JSON', new Response('<html>nope</html>', { status: 200 })],
    ['status read throws', new Error('network')],
  ] as Array<[string, Status]>)('an older or unreadable host (%s): no link bridge; folder, diag and billing bridges unchanged', async (_, status) => {
    const s = await serveWith(base + '/?folder=/workspace', { status });
    const html = await s.res.text();
    expect(s.res.status).toBe(200);
    expect(html).not.toContain('data-ezil-link-bridge');
    expect(html).not.toContain('ezil.code.link');
    for (const marker of BRIDGES) expect(count(html, marker)).toBe(1);
    expect(html).toContain('x()');
    expect(s.calls.filter((c) => c === `GET ${STATUS}`)).toHaveLength(1);
    expect(s.bad).toEqual([]);
  });

  it('a status read that does not answer: the document is served without the link bridge once the wait ends, and the read is aborted', async () => {
    const started = Date.now();
    const s = await serveWith(base + '/?folder=/workspace', { status: 'hang', waitMs: 40 });
    const html = await s.res.text();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(html).not.toContain('data-ezil-link-bridge');
    for (const marker of BRIDGES) expect(count(html, marker)).toBe(1);
    expect(await s.aborted()).toBe(true);
  });

  it('the wait is short: AWS_LINK_BRIDGE_PROBE_WAIT_MS is at most 1.5 s', () => {
    expect(AWS_LINK_BRIDGE_PROBE_WAIT_MS).toBeGreaterThan(0);
    expect(AWS_LINK_BRIDGE_PROBE_WAIT_MS).toBeLessThanOrEqual(1_500);
  });

  it('the status read runs alongside the document fetch: code-server is answered only once the read was issued', async () => {
    // A serialized read (document first, then status) would never resolve `seen` while the document is held: the
    // document then fails, and the request gets the recovery page instead of a 200.
    let markSeen!: () => void;
    const seen = new Promise<void>((resolve) => { markSeen = resolve; });
    const s = await serveWith(base + '/?folder=/workspace', {
      statusSeen: () => markSeen(),
      document: () => Promise.race([seen, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('status read not issued')), 500))]),
    });
    expect(s.res.status).toBe(200);
    expect(await s.res.text()).toContain('data-ezil-link-bridge');
  });

  it('the wait is measured from the document being ready, not from the start of the request', async () => {
    // The document takes 300 ms, the status 400 ms from the start; a 250 ms wait from the document still sees it
    // (a wait measured from the start would have ended at 250 ms).
    const s = await serveWith(base + '/?folder=/workspace', {
      statusDelayMs: 400, waitMs: 250, document: () => new Promise((resolve) => setTimeout(resolve, 300)),
    });
    expect(await s.res.text()).toContain('data-ezil-link-bridge');
  });

  it('no status read for anything but the workbench document, nor without shell origins or the wired read', async () => {
    const cases: Array<[string, Parameters<typeof serveWith>[1]]> = [
      [base + '/static/out/x.js', { headers: { 'sec-fetch-dest': 'script' } }],
      [base + '/index.html', {}],
      [base + '/api', { headers: { 'sec-fetch-dest': 'empty' } }],
      [base + '/', { headers: { upgrade: 'websocket', 'sec-fetch-dest': 'iframe' } }],
      [base + '/', { method: 'POST' }],
      [base.replace('aws-8443-', 'aws-3002-') + '/', {}],
      [base + '/?folder=/workspace', { origins: [] }],
      [base + '/?folder=/workspace', { wired: false }],
    ];
    for (const [url, opts] of cases) {
      const s = await serveWith(url, opts);
      expect({ url, opts, calls: s.calls.filter((c) => c.endsWith(STATUS)) }).toEqual({ url, opts, calls: [] });
      expect(await s.res.text()).not.toContain('data-ezil-link-bridge');
    }
    // Positive control: the same harness on the workbench document does read the status.
    expect((await serveWith(base + '/?folder=/workspace')).calls).toContain(`GET ${STATUS}`);
  });

  it('a gateway failure for the document drops the read and serves the recovery page', async () => {
    const s = await serveWith(base + '/?folder=/workspace', { status: 'hang', document: async () => { throw new Error('tunnel down'); } });
    expect(s.res.status).toBe(502);
    expect(await s.res.text()).toContain('ezil:code-origin-unavailable');
    expect(await s.aborted()).toBe(true);
  });
});
