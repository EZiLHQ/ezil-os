/**
 * The AWS open-url check and its host twin (infra/host-agent desktop.py open_url_valid), pinned by one
 * vector file both suites read, plus the capability gate's failure paths with an inert fake fetch.
 */
import { describe, expect, it } from 'bun:test';
import vectors from './aws-open-url.vectors.json';
import gw from './aws-gateway.vectors.json';
import { awsFocus, awsHostOpensUrls, checkAwsLoopbackUrl, hostAcceptsOpenUrl, openUrlDeliveryBody, OPEN_URL_CONTROL_PREFIX } from './aws-open-url';
import { checkCloudflareLoopbackUrl, percentEncodeStrict } from './loopback-link';
import { decodeControlKey, verifyGatewayHeader, type AwsTunnelRecord } from './aws-origin';
import { sha256Hex } from './aws-ice';

const CID = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const SID = 'guac-u0a0a0a0a0a0a0a0-0b0b0b0b0b0b4b0b';
const ZONE = 'origin.ezil.work';
const record = { computerId: CID, sandboxId: SID, generation: 1, leaseEpoch: 2, controlKey: gw.controlKeyBase64, originVerified: true } as unknown as AwsTunnelRecord;
const target = { record, zone: ZONE };

describe('shared vectors (host twin parity)', () => {
  it.each(vectors.accept)('accepts %p unchanged', (href) => {
    expect(hostAcceptsOpenUrl(href)).toBe(true);
    expect(checkAwsLoopbackUrl(href)).toEqual({ ok: true, href });
  });

  it.each(vectors.refuse)('the host pattern refuses %p, and whatever the Worker accepts the host accepts', (raw) => {
    expect(hostAcceptsOpenUrl(raw)).toBe(false);
    const checked = checkAwsLoopbackUrl(raw);
    if (checked.ok) expect(hostAcceptsOpenUrl(checked.href)).toBe(true);
  });

  it.each(vectors.encode)('percent-encodes %p strictly', (input, out) => {
    expect(percentEncodeStrict(input)).toBe(out);
  });

  it('hostile hosts, credentials, reserved ports and unsafe characters are refused by the Worker check itself', () => {
    for (const raw of ['http://localhost.evil.com:3000/', 'http://127.0.0.1.nip.io:3000/', 'http://169.254.169.254:3000/',
      'http://user:pw@localhost:3000/', 'http://localhost:3000@evil.com/', 'http://localhost:3000/?q=`id`',
      'http://localhost:3000/?q={x}', 'http://localhost:3000/?q=a^b', 'http://localhost:3000/a\nb', 'http://localhost/']) {
      expect(checkAwsLoopbackUrl(raw).ok).toBe(false);
    }
    for (const port of [4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631]) {
      expect(checkAwsLoopbackUrl(`http://localhost:${port}/`)).toEqual({ ok: false, error: 'reserved_port' });
    }
  });

  it('3000 is the owner\'s dev server on AWS but the SDK\'s port on Cloudflare', () => {
    expect(checkAwsLoopbackUrl('http://localhost:3000/')).toEqual({ ok: true, href: 'http://localhost:3000/' });
    expect(checkCloudflareLoopbackUrl('http://localhost:3000/')).toEqual({ ok: false, error: 'reserved_port' });
    expect(checkAwsLoopbackUrl('http://localhost:3002/').ok).toBe(true);
  });

  it('4173, a second ordinary dev port (no proxy config), is accepted on AWS and Cloudflare alike', () => {
    expect(checkAwsLoopbackUrl('http://localhost:4173/')).toEqual({ ok: true, href: 'http://localhost:4173/' });
    expect(hostAcceptsOpenUrl('http://127.0.0.1:4173/a?b=1#c')).toBe(true);
    expect(checkCloudflareLoopbackUrl('http://localhost:4173/')).toEqual({ ok: true, href: 'http://localhost:4173/' });
  });

  it('bounds the length at 2048', () => {
    const base = 'http://localhost:3000/';
    expect(hostAcceptsOpenUrl(base + 'a'.repeat(2048 - base.length))).toBe(true);
    expect(hostAcceptsOpenUrl(base + 'a'.repeat(2049 - base.length))).toBe(false);
  });
});

function fakeFetch(answers: { status?: Response | Error; open?: Response | Error }) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const bad: string[] = [];
  const fn = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    calls.push({ url: input, method, body: typeof init.body === 'string' ? init.body : undefined });
    const v = await verifyGatewayHeader(new Headers(init.headers).get('x-ezil-gw'), decodeControlKey(gw.controlKeyBase64)!,
      { computerId: CID, generation: 1, leaseEpoch: 2 }, method, url.pathname, Math.floor(Date.now() / 1000));
    if (!v.ok) bad.push(`gw ${url.pathname}`);
    const a = url.pathname === '/__ezil/control/desktop' ? answers.status : answers.open;
    if (a instanceof Error) throw a;
    return a ?? new Response('{}', { status: 500 });
  };
  return { fn, calls, bad };
}
const ok = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
const focus = (body: unknown) => new Request('https://api.ezil.work/x', { method: 'POST', body: JSON.stringify(body) });

describe('awsFocus', () => {
  it('opens on an advertising host with one signed delivery whose digest is in the path', async () => {
    const f = fakeFetch({ status: ok({ ok: true, browserOpenUrl: true }), open: ok({ ok: true }) });
    const a = await awsFocus(focus({ app: 'chromium', url: 'http://localhost:3000/x' }), target, f.fn);
    // `opened: true`: what the app requires before it takes a focus with a url as a tab (an older Worker never says it).
    expect(a).toEqual({ status: 200, body: { ok: true, sandboxId: SID, app: 'chromium', opened: true } });
    const body = openUrlDeliveryBody('http://localhost:3000/x');
    expect(f.calls.map((c) => [c.method, new URL(c.url).pathname, c.body])).toEqual([
      ['GET', '/__ezil/control/desktop', undefined],
      ['POST', `${OPEN_URL_CONTROL_PREFIX}${await sha256Hex(body)}`, body],
    ]);
    expect(new URL(f.calls[0].url).hostname).toBe(`c-${SID}-g1-e2.${ZONE}`);
    expect(f.bad).toEqual([]);
  });

  it('an unreadable status or a failed delivery is browser_open_failed; no capability is focus_unsupported', async () => {
    const url = 'http://localhost:3000/x';
    for (const status of [new Error('net'), ok({ ok: false }, 503), ok({ ok: false }), new Response('nope')]) {
      const f = fakeFetch({ status, open: ok({ ok: true }) });
      expect((await awsFocus(focus({ app: 'chromium', url }), target, f.fn)).body.error).toBe('browser_open_failed');
      expect(f.calls.filter((c) => c.method === 'POST')).toEqual([]);
    }
    const f = fakeFetch({ status: ok({ ok: true, browserOpenUrl: 'true' }), open: ok({ ok: true }) });
    expect(await awsFocus(focus({ app: 'chromium', url }), target, f.fn)).toEqual({ status: 404, body: { ok: false, error: 'focus_unsupported' } });
    expect(f.calls.length).toBe(1);
    const g = fakeFetch({ status: ok({ ok: true, browserOpenUrl: true }), open: new Error('timeout') });
    expect((await awsFocus(focus({ app: 'chromium', url }), target, g.fn)).body.error).toBe('browser_open_failed');
  });

  it('awsHostOpensUrls reads only an exact boolean true', async () => {
    for (const [v, want] of [[true, true], [false, false], [1, false], ['true', false], [undefined, false]] as const) {
      const f = fakeFetch({ status: ok({ ok: true, browserOpenUrl: v }) });
      expect(await awsHostOpensUrls(record, ZONE, f.fn, Math.floor(Date.now() / 1000))).toBe(want);
    }
  });
});
