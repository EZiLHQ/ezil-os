import { describe, expect, it } from 'bun:test';
import { handleAwsBrowserHost } from './aws-origin';
import { mintPreviewCookie } from './hmac';
import vectors from './aws-gateway.vectors.json';

// The AWS Code workbench carries the link bridge in refusal-only mode: AWS has no Browser link route, so a clicked
// local link is consumed with a notice instead of reaching code-server's default external tab (code-link-bridge.ts).
const sid = 'guac-user-computer';
const base = `https://aws-8443-${sid}-aws.preview.example.org`;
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
    codeShellOrigins: ['https://os-staging.ezil.work'], nowMs: () => Date.now(), lookup: async () => record,
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }) };
  return (await handleAwsBrowserHost(req, new URL(req.url), d))!;
}

describe('AWS Code workbench: the link bridge is injected refusal-only', () => {
  it('the workbench document gets one link bridge in refuse mode, reporting to the shell origin only', async () => {
    const html = await (await serve(base + '/?folder=/workspace')).text();
    expect(html.split('data-ezil-link-bridge').length - 1).toBe(1);
    expect(html).toContain('refuse=true');
    expect(html).not.toContain('refuse=false');
    expect(html).toContain(JSON.stringify(['https://os-staging.ezil.work']));
    expect(html).toContain('x()');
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
