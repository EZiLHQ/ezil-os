import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { injectCodeBillingBridge } from './code-billing-bridge';
import { LINK_BRIDGE_MARKER, codeLinkBridgeScript, injectCodeLinkBridge } from './code-link-bridge';

const SHELL = 'https://os-staging.ezil.work';
const CODE = 'https://code-abc.preview-staging.ezil.work';
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
const hello = { type: 'ezil.code.link.hello', v: 1, nonce: NONCE };
type Posted = { message: Record<string, unknown>; origin: string };

function run({ framed = true, origins = [SHELL], mode = 'route' as 'route' | 'refuse', code = CODE }: { framed?: boolean; origins?: string[]; mode?: 'route' | 'refuse'; code?: string } = {}) {
  let now = 0;
  const posted: Posted[] = [];
  const opened: unknown[][] = [];
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const parent = { postMessage(message: Record<string, unknown>, origin: string) { posted.push({ message: structuredClone(message), origin }); } };
  const activation = { isActive: true };
  const window: Record<string, any> = {
    parent, location: new URL(code + '/?folder=/home/user'), navigator: { userActivation: activation },
    open(...args: unknown[]) { opened.push(args); return 'native'; },
    addEventListener(type: string, fn: (event: any) => void) { (listeners[type] ??= []).push(fn); },
  };
  if (!framed) window.parent = window;
  runInNewContext(codeLinkBridgeScript(origins, mode), { window, URL, Date: { now: () => now } });
  const message = (data: unknown = hello, over: Record<string, unknown> = {}) => {
    for (const fn of listeners.message ?? []) fn({ source: parent, origin: SHELL, data, ...over });
  };
  const links = () => posted.filter(p => p.message.type === 'ezil.code.link').map(p => p.message.url);
  return { window, posted, opened, links, message, activation, advance: (ms: number) => { now += ms; } };
}

describe('link bridge: Code hands user-clicked links to the EZiL OS shell that frames it', () => {
  it('is inert outside a frame or without pinned origins', () => {
    for (const options of [{ framed: false }, { origins: [] }]) {
      const b = run(options); b.message();
      expect(b.window.open('https://example.com/')).toBe('native');
      expect(b.posted).toEqual([]);
    }
  });

  it('answers only a well-formed hello from the parent at a pinned origin', () => {
    for (const [data, over] of [
      [hello, { source: {} }], [hello, { origin: 'https://other.ezil.work' }], [{ ...hello, extra: 1 }],
      [{ ...hello, v: 2 }], [{ ...hello, type: 'ezil.code.billing.hello' }], [{ ...hello, nonce: 'short' }], [null],
    ] as Array<[unknown, Record<string, unknown>?]>) {
      const b = run(); b.message(data, over);
      expect(b.posted).toEqual([]);
      expect(b.window.open('https://example.com/')).toBe('native');
    }
    const b = run(); b.message();
    expect(b.posted).toEqual([{ message: { type: 'ezil.code.link.ready', v: 1, nonce: NONCE }, origin: SHELL }]);
  });

  it('hands over local and workbench-proxy links with every URL component, only on user activation', () => {
    const b = run(); b.message();
    expect(b.window.open('http://localhost:5173/app/?x=1#y', '_blank', 'noopener')).toBeNull();
    expect(b.window.open('http://127.0.0.1:8000/')).toBeNull();
    expect(b.window.open('http://[::1]:3002/v6')).toBeNull();
    expect(b.window.open(CODE + '/proxy/3002/users/7?tab=a#top')).toBeNull();
    expect(b.window.open(CODE + '/proxy/3002')).toBeNull();
    expect(b.window.open(CODE + '/absproxy/4200/x?y=1#z')).toBeNull();
    expect(b.links()).toEqual([
      'http://localhost:5173/app/?x=1#y', 'http://127.0.0.1:8000/', 'http://[::1]:3002/v6',
      'http://localhost:3002/users/7?tab=a#top', 'http://localhost:3002/', 'http://localhost:4200/absproxy/4200/x?y=1#z',
    ]);
    expect(b.posted.every(p => p.origin === SHELL)).toBe(true);
    expect(b.opened).toEqual([]);
    b.activation.isActive = false;
    expect(b.window.open('http://localhost:3002/')).toBe('native');
  });

  it('reads a proxy link on a loopback Code origin as the port it stands for, not as the Code port', () => {
    const local = 'http://127.0.0.1:8443';
    const b = run({ code: local }); b.message();
    expect(b.window.open(local + '/proxy/3002/items?x=1#f')).toBeNull();
    expect(b.window.open(local + '/')).toBeNull();
    expect(b.links()).toEqual(['http://localhost:3002/items?x=1#f', 'http://127.0.0.1:8443/']);
  });

  it('leaves other sites (credentials included), other schemes and other Code paths to the native opener', () => {
    const b = run(); b.message();
    for (const url of ['https://example.com/docs?q=1#part', 'https://u:p@example.com/', 'http://localhost.example.com:3002/',
      'mailto:a@example.com', 'vscode://file/x', CODE + '/stable-123/static/x']) {
      expect(b.window.open(url)).toBe('native');
    }
    expect(b.links()).toEqual([]);
  });

  it('consumes a credential-bearing local link or a malformed proxy port as `invalid:`, with no credential sent', () => {
    const b = run(); b.message();
    for (const url of ['http://u:p@localhost:3002/', CODE + '/proxy/0/', CODE + '/proxy/70000/', CODE + '/proxy/x/',
      'http://localhost:3002/' + 'a'.repeat(2048)]) {
      expect(b.window.open(url)).toBeNull();
    }
    expect(b.links()).toEqual(Array(5).fill('invalid:'));
    expect(JSON.stringify(b.posted)).not.toContain('u:p');
    // Over the rate limit a local link is still consumed: dropped, never sent to an external tab.
    for (let i = 0; i < 4; i++) b.window.open('http://localhost:3002/' + i);
    expect(b.window.open('http://localhost:3002/over')).toBeNull();
    expect(b.links()).not.toContain('http://localhost:3002/over');
    expect(b.opened).toEqual([]);
    b.advance(60_001);
    expect(b.window.open('http://localhost:3002/later')).toBeNull();
    expect(b.links().at(-1)).toBe('http://localhost:3002/later');
  });

  it('refuse mode (AWS) consumes every local link, before or after the handshake, sends no URL and leaves other sites', () => {
    const b = run({ mode: 'refuse' });
    expect(b.window.open('http://localhost:3002/a?b#c')).toBeNull();
    expect(b.posted).toEqual([]);
    b.message();
    for (const url of [CODE + '/proxy/3002/x?y#z', 'http://localhost:5173/', 'http://u:p@127.0.0.1:3002/']) expect(b.window.open(url)).toBeNull();
    expect(b.posted.filter(p => p.message.type === 'ezil.code.link.unsupported'))
      .toEqual(Array(3).fill({ message: { type: 'ezil.code.link.unsupported', v: 1, nonce: NONCE }, origin: SHELL }));
    expect(JSON.stringify(b.posted)).not.toContain('localhost');
    expect(b.opened).toEqual([]);
    for (const url of ['https://example.com/docs', 'mailto:a@example.com', CODE + '/stable-123/static/x']) expect(b.window.open(url)).toBe('native');
    b.activation.isActive = false;
    expect(b.window.open('http://localhost:3002/')).toBe('native');
    const html = '<html><head><meta charset="utf-8"><script nonce="abc12345">x()</script></head></html>';
    expect(injectCodeLinkBridge(html, [SHELL], 'refuse')).toContain('refuse=true');
    expect(injectCodeLinkBridge(html, [SHELL])).toContain('refuse=false');
  });

  it('injects once, after charset, with the document nonce, beside the billing bridge', () => {
    const html = '<!doctype html><html><head><meta charset="utf-8"><script nonce="abc12345">x()</script></head></html>';
    const once = injectCodeLinkBridge(injectCodeBillingBridge(html, [SHELL]), [SHELL]);
    expect(once.match(new RegExp(LINK_BRIDGE_MARKER, 'g'))?.length).toBe(1);
    expect(once).toContain(`<script nonce="abc12345" ${LINK_BRIDGE_MARKER}="1">`);
    expect(injectCodeLinkBridge(once, [SHELL])).toBe(once);
    expect(injectCodeLinkBridge(html, [])).toBe(html);
    expect(injectCodeLinkBridge('<html><head></head></html>', [SHELL])).toBe('<html><head></head></html>');
  });
});
