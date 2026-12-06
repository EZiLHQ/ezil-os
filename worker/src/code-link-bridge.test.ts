import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { injectCodeBillingBridge } from './code-billing-bridge';
import { LINK_BRIDGE_MARKER, LINK_MAX_LENGTH, codeLinkBridgeScript, injectCodeLinkBridge } from './code-link-bridge';

const SHELL = 'https://os-staging.ezil.work';
const CODE = 'https://code-abc.preview-staging.ezil.work';
const OTHER_CODE = 'https://code-xyz.preview-staging.ezil.work';
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
const hello = { type: 'ezil.code.link.hello', v: 1, nonce: NONCE };
type Posted = { message: Record<string, unknown>; origin: string };

function run({ framed = true, origins = [SHELL], code = CODE }: { framed?: boolean; origins?: string[]; code?: string } = {}) {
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
  runInNewContext(codeLinkBridgeScript(origins), { window, URL, Date: { now: () => now } });
  const message = (data: unknown = hello, over: Record<string, unknown> = {}) => {
    for (const fn of listeners.message ?? []) fn({ source: parent, origin: SHELL, data, ...over });
  };
  const links = () => posted.filter(p => p.message.type === 'ezil.code.link').map(p => p.message.url);
  return { window, posted, opened, links, message, activation, advance: (ms: number) => { now += ms; } };
}

describe('link bridge: Code hands user-clicked loopback links to the EZiL OS shell that frames it', () => {
  it('is inert outside a frame or without pinned origins', () => {
    for (const options of [{ framed: false }, { origins: [] }]) {
      const b = run(options); b.message();
      expect(b.window.open('http://localhost:3000/')).toBe('native');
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
      expect(b.window.open('http://localhost:3000/')).toBe('native');
    }
    const b = run(); b.message();
    expect(b.posted).toEqual([{ message: { type: 'ezil.code.link.ready', v: 1, nonce: NONCE }, origin: SHELL }]);
  });

  it('hands over this workbench\'s own proxy links as the loopback address they stand for', () => {
    const b = run(); b.message();
    expect(b.window.open(CODE + '/proxy/3000/a?b=1#c', '_blank', 'noopener')).toBeNull();
    expect(b.window.open(CODE + '/proxy/3000')).toBeNull();
    expect(b.window.open('/proxy/3000/rel?x#y')).toBeNull();
    // code-server's absproxy does not strip its prefix: the app is served at the full path.
    expect(b.window.open(CODE + '/absproxy/5173/x')).toBeNull();
    expect(b.window.open(new URL(CODE + '/absproxy/5173/x?y=1#z'))).toBeNull();
    expect(b.links()).toEqual([
      'http://localhost:3000/a?b=1#c', 'http://localhost:3000/', 'http://localhost:3000/rel?x#y',
      'http://localhost:5173/absproxy/5173/x', 'http://localhost:5173/absproxy/5173/x?y=1#z',
    ]);
    expect(b.posted.filter(p => p.message.type === 'ezil.code.link')
      .every(p => p.origin === SHELL && p.message.nonce === NONCE && p.message.v === 1 && Object.keys(p.message).length === 4)).toBe(true);
    expect(b.opened).toEqual([]);
  });

  it('passes direct loopback links through with scheme, host, port, path, query and fragment exact', () => {
    const b = run(); b.message();
    for (const url of ['http://127.0.0.1:8000/p?q#h', 'https://localhost:8443/s/t?u=1&v=2#w', 'http://[::1]:4000/',
      'http://localhost:5173/app/?x=1#y']) {
      expect(b.window.open(url)).toBeNull();
    }
    expect(b.links()).toEqual(['http://127.0.0.1:8000/p?q#h', 'https://localhost:8443/s/t?u=1&v=2#w', 'http://[::1]:4000/',
      'http://localhost:5173/app/?x=1#y']);
    expect(b.opened).toEqual([]);
  });

  it('reads a proxy link on a loopback Code origin as the port it stands for, not as the Code port', () => {
    const local = 'http://127.0.0.1:8443';
    const b = run({ code: local }); b.message();
    expect(b.window.open(local + '/proxy/3002/items?x=1#f')).toBeNull();
    expect(b.window.open(local + '/')).toBeNull();
    expect(b.links()).toEqual(['http://localhost:3002/items?x=1#f', 'http://127.0.0.1:8443/']);
  });

  it('leaves another host\'s proxy paths, other sites, other schemes and other Code paths to the native opener, untouched', () => {
    const b = run(); b.message();
    const urls = [OTHER_CODE + '/proxy/3000/', OTHER_CODE + '/absproxy/5173/x', 'https://example.com', 'https://example.com/docs?q=1#part',
      'https://u:p@example.com/', 'http://localhost.example.com:3002/', 'http://10.0.0.2:3000/', 'mailto:a@example.com', 'vscode://file/x',
      CODE + '/stable-123/static/x', CODE + '/proxyx/3000/'];
    for (const url of urls) expect(b.window.open(url, '_blank', 'noopener')).toBe('native');
    expect(b.opened).toEqual(urls.map(url => [url, '_blank', 'noopener']));
    expect(b.links()).toEqual([]);
  });

  it('consumes a credential-bearing local link, a malformed proxy port or an over-long address as `invalid:`', () => {
    const b = run(); b.message();
    const exact = 'http://localhost:3000/' + 'a'.repeat(LINK_MAX_LENGTH - 'http://localhost:3000/'.length);
    expect(exact.length).toBe(2048);
    for (const url of ['http://u:p@localhost:3002/', 'http://u@127.0.0.1:3002/', CODE.replace('https://', 'https://u:p@') + '/proxy/3000/',
      CODE + '/proxy/0/', CODE + '/proxy/70000/', CODE + '/proxy/x/', exact + 'a', CODE + '/proxy/3000/' + 'a'.repeat(2048)]) {
      expect(b.window.open(url)).toBeNull();
    }
    expect(b.links()).toEqual(Array(8).fill('invalid:'));
    expect(JSON.stringify(b.posted)).not.toContain('u:p');
    expect(JSON.stringify(b.posted)).not.toContain('u@');
    b.advance(60_001);
    expect(b.window.open(exact)).toBeNull();
    expect(b.links().at(-1)).toBe(exact);
    expect(b.opened).toEqual([]);
  });

  it('without user activation or before the handshake, the native opener runs (programmatic opens keep the proxy)', () => {
    const b = run();
    for (const url of ['http://localhost:3000/', CODE + '/proxy/3000/a']) expect(b.window.open(url)).toBe('native');
    b.message();
    b.activation.isActive = false;
    for (const url of ['http://localhost:3000/', CODE + '/proxy/3000/a']) expect(b.window.open(url)).toBe('native');
    expect(b.opened).toEqual([['http://localhost:3000/'], [CODE + '/proxy/3000/a'], ['http://localhost:3000/'], [CODE + '/proxy/3000/a']]);
    expect(b.links()).toEqual([]);
    const none = run(); none.message();
    none.window.navigator = {};
    expect(none.window.open('http://localhost:3000/')).toBe('native');
  });

  it('keeps the rate limit: over it a local link is consumed and dropped, never opened in a tab', () => {
    const b = run(); b.message(); // the ready reply is post 1 of 10
    for (let i = 0; i < 9; i++) expect(b.window.open('http://localhost:3000/' + i)).toBeNull();
    expect(b.window.open('http://localhost:3000/over')).toBeNull();
    expect(b.links()).toHaveLength(9);
    expect(b.links()).not.toContain('http://localhost:3000/over');
    expect(b.opened).toEqual([]);
    expect(b.window.open('https://example.com/')).toBe('native');
    b.advance(60_001);
    expect(b.window.open('http://localhost:3000/later')).toBeNull();
    expect(b.links().at(-1)).toBe('http://localhost:3000/later');
  });

  it('injects once, after charset, with the document nonce, beside the billing bridge; one mode only', () => {
    const html = '<!doctype html><html><head><meta charset="utf-8"><script nonce="abc12345">x()</script></head></html>';
    const once = injectCodeLinkBridge(injectCodeBillingBridge(html, [SHELL]), [SHELL]);
    expect(once.match(new RegExp(LINK_BRIDGE_MARKER, 'g'))?.length).toBe(1);
    expect(once).toContain(`<script nonce="abc12345" ${LINK_BRIDGE_MARKER}="1">`);
    expect(once).not.toContain('refuse');
    expect(once).not.toContain('ezil.code.link.unsupported');
    expect(injectCodeLinkBridge(once, [SHELL])).toBe(once);
    expect(injectCodeLinkBridge(html, [])).toBe(html);
    expect(injectCodeLinkBridge('<html><head></head></html>', [SHELL])).toBe('<html><head></head></html>');
  });
});
