import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { handleAwsBrowserHost } from './aws-origin';
import { mintPreviewCookie } from './hmac';
import vectors from './aws-gateway.vectors.json';

// The AWS Code workbench carries the same route-mode link bridge as Cloudflare: a clicked local link goes to the shell
// for the computer's Browser instead of reaching code-server's default external tab (code-link-bridge.ts).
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

async function serve (url: string, headers: Record<string, string> = { 'sec-fetch-dest': 'iframe' }, body = WORKBENCH) {
  const cookie = await mintPreviewCookie(secret, sid);
  const req = new Request(url, { headers: { ...headers, cookie: `ezil_preview=${cookie}` } });
  const d = { routingEnabled: true, zone: 'origin.example.org', zoneRoot: 'preview.example.org', secrets: [secret],
    codeShellOrigins: [SHELL], nowMs: () => Date.now(), lookup: async () => record,
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }) };
  return (await handleAwsBrowserHost(req, new URL(req.url), d))!;
}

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
