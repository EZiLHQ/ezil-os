// Run: EZIL_TEST_CHROMIUM=/usr/bin/google-chrome TMPDIR=<short dir> node e2e/code-browser-tools.mjs
//
// Code's built-in EZiL Browser tools end to end on one machine, through the same pieces a Code
// session uses: the stdio adapter bundled exactly as worker/ezil-models/build-vsix.sh bundles it,
// started the way extensions/ezil-models/src/code-mcp.ts defines it (node + adapter, capability
// in the inherited environment), the real sidecar HTTP server on its fixed 127.0.0.1:9223, and a
// real Chrome over CDP. Only the fixture pages are synthetic; no model, account or network is used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.EZIL_TEST_CHROMIUM;
assert.ok(CHROME, 'EZIL_TEST_CHROMIUM must name a Chrome binary; a missing browser is a failed run, never a skip');
const sidecar = file => pathToFileURL(path.join(root, 'worker/sidecar', file)).href;
const { createSidecarServer } = await import(sidecar('server.mjs'));
const { BrowserSurface } = await import(sidecar('browser.mjs'));
const { createMcpBrowserSession } = await import(sidecar('mcp-browser-session.mjs'));
const { createMcpBrowserOpen } = await import(sidecar('mcp-browser-open.mjs'));

const work = await mkdtemp(path.join(tmpdir(), 'ezil-code-browser-'));
const cleanups = [() => rm(work, { recursive: true, force: true })];
const evidence = { tools: [], steps: [] };
const step = (name, detail = {}) => { evidence.steps.push({ name, ...detail }); console.log('ok -', name); };

async function listen (handler, port = 0) {
    const server = createServer(handler);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

async function openChrome () {
    const profile = path.join(work, 'chrome');
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    });
    for (let i = 0; i < 100; i++) {
        try { return 'http://127.0.0.1:' + Number.parseInt(await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10); }
        catch { await delay(100); }
    }
    throw new Error('Chrome did not open its DevTools port');
}

/** A JSON-RPC client over the adapter's stdio, as Code's MCP host runs it. */
function startAdapter (adapter, capability) {
    const child = spawn(process.execPath, [adapter], {
        env: { PATH: process.env.PATH, EZIL_CODE_BROWSER_MCP: 'on', EZIL_CODE_BROWSER_MCP_TOKEN: capability },
        stdio: ['pipe', 'pipe', 'inherit'],
    });
    cleanups.push(() => { child.stdin.end(); child.kill(); });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
    });
    let next = 1;
    const rpc = (method, params) => new Promise(resolve => {
        const id = next++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
    const tool = async (name, args) => {
        const reply = await rpc('tools/call', { name, arguments: args });
        return reply.error ? { rpcError: reply.error.code } : reply.result.structuredContent;
    };
    return { rpc, tool, child };
}

try {
    // 1. The adapter, bundled as the VSIX bundles it.
    const adapter = path.join(work, 'browser-mcp-server.js');
    execFileSync(process.env.EZIL_BUN ?? 'bun', ['build', path.join(root, 'extensions/ezil-models/src/browser-mcp-server.ts'),
        '--target=node', '--format=cjs', '--outfile=' + adapter], { stdio: 'inherit' });

    // 2. Fixtures: the approved synthetic project page, and an origin it must never reach.
    const elsewhere = { hits: 0 };
    const other = await listen((_req, res) => { elsewhere.hits += 1; res.end('<title>Other</title>'); });
    const fixture = await listen((req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/redirect') return res.writeHead(302, { location: other.origin + '/landing' }).end();
        res.writeHead(200, { 'content-type': 'text/html' });
        if (url.pathname === '/next') return res.end('<title>Next</title><p>Second page</p>');
        res.end('<title>EZiL fixture</title><button type="button" onclick="document.title=\'Clicked\'">Mark done</button>'
            + '<a href="/next?q=private#frag">Next page</a>');
    });

    // 3. Chrome, the user's own state in it, and the sidecar on its fixed port with a boot capability.
    const cdpUrl = await openChrome();
    const surface = new BrowserSurface(cdpUrl);
    const browser = await surface.connect();
    const [ownerTab] = browser.contexts()[0].pages();
    await browser.contexts()[0].addCookies([{ name: 'sid', value: 'owner-secret', url: fixture.origin }]);
    await ownerTab.setContent('<title>Owner tab</title>');
    const capability = randomBytes(32).toString('base64url');
    const browserSession = createMcpBrowserSession(surface, { allowedOrigins: fixture.origin });
    cleanups.push(() => browserSession.closeAll());
    const server = createSidecarServer(surface, {
        codeBrowserOpenToken: capability,
        browserOpen: createMcpBrowserOpen(surface, { allowedOrigins: fixture.origin }),
        browserSession,
        codeBrowserSessions: true,
        // A sidecar without the Playwright MCP lane (an older image): Code falls back to these v1 tools.
        // The lane itself is covered by e2e/code-browser-playwright-mcp.mjs.
        codePlaywrightMcp: false,
    });
    server.listen(9223, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const contexts = () => browser.contexts().length;

    // 4. Discovery: the normal stdio MCP handshake and tool list. Off by default: a sidecar started without the
    // session switch serves browser_open_url only, and the adapter lists only that.
    server.close();
    const off = createSidecarServer(surface, { codeBrowserOpenToken: capability, browserSession, codePlaywrightMcp: false });
    off.listen(9223, '127.0.0.1');
    await once(off, 'listening');
    const plain = startAdapter(adapter, capability);
    await plain.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.deepEqual((await plain.rpc('tools/list')).result.tools.map(tool => tool.name), ['browser_open_url']);
    off.closeAllConnections();
    await new Promise(resolve => off.close(resolve));
    step('default off: without the session switch only browser_open_url is discovered');
    server.listen(9223, '127.0.0.1');
    await once(server, 'listening');
    const code = startAdapter(adapter, capability);
    const init = await code.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'ezil-browser');
    const listed = (await code.rpc('tools/list')).result.tools.map(tool => tool.name);
    assert.deepEqual(listed, ['browser_open_url', 'browser_launch', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_close']);
    evidence.tools = listed;
    step('discovers the built-in EZiL Browser tools over stdio', { count: listed.length });

    // 5. Launch an owned isolated session, interact with the fixture, refuse what is not allowed.
    const launched = await code.tool('browser_launch', { url: fixture.origin + '/?from=code#top' });
    assert.equal(launched.ok, true, JSON.stringify(launched));
    assert.equal(launched.finalUrl, fixture.origin + '/');
    assert.equal(contexts(), 2);
    const isolated = browser.contexts().find(context => context !== browser.contexts()[0]);
    assert.deepEqual(await isolated.cookies(), []);
    step('launches a fresh context with no inherited cookies', { contexts: contexts(), httpStatus: launched.httpStatus });

    const { sessionId } = launched;
    const snapshot = await code.tool('browser_snapshot', { sessionId });
    assert.deepEqual(snapshot.elements.map(({ kind, label }) => [kind, label]), [['button', 'Mark done'], ['link', 'Next page']]);
    const clicked = await code.tool('browser_click', { sessionId, ref: snapshot.elements[0].ref });
    assert.equal(clicked.title, 'Clicked');
    const fresh = await code.tool('browser_snapshot', { sessionId });
    const followed = await code.tool('browser_click', { sessionId, ref: fresh.elements[1].ref });
    assert.equal(followed.pageUrl, fixture.origin + '/next');
    step('snapshots and clicks a button and a same-origin link', { elements: snapshot.elements.length, receipt: followed.pageUrl });

    assert.equal((await code.tool('browser_navigate', { sessionId, url: fixture.origin + '/redirect' })).error, 'destination_denied');
    assert.equal((await code.tool('browser_navigate', { sessionId, url: other.origin + '/' })).error, 'destination_denied');
    assert.equal((await code.tool('browser_launch', { url: other.origin + '/' })).error, 'destination_denied');
    assert.equal((await code.tool('browser_launch', { url: 'ftp://127.0.0.1/' })).rpcError, -32602);
    assert.equal((await code.tool('browser_launch', { url: 'http://user:pw@127.0.0.1:1/' })).rpcError, -32602);
    assert.equal((await code.tool('browser_click', { sessionId, ref: 'e1' })).rpcError, -32602);
    assert.equal(elsewhere.hits, 0);
    step('refuses redirects, unapproved origins and malformed URLs', { otherOriginHits: elsewhere.hits });

    // Another Code session's capability can't reach this sidecar, and so never sees the session.
    const stranger = startAdapter(adapter, randomBytes(32).toString('base64url'));
    await stranger.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.equal((await stranger.tool('browser_snapshot', { sessionId })).error, 'browser_unavailable');
    assert.equal((await stranger.tool('browser_close', { sessionId })).error, 'browser_unavailable');
    assert.equal(contexts(), 2);
    step('refuses another capability holder', { contexts: contexts() });

    // 6. Close with verified cleanup; the session is unusable afterwards.
    const closed = await code.tool('browser_close', { sessionId });
    assert.equal(closed.closed, true);
    assert.equal(contexts(), 1);
    assert.equal((await code.tool('browser_snapshot', { sessionId })).error, 'browser_session_stale');
    assert.equal(await ownerTab.title(), 'Owner tab');
    assert.equal((await browser.contexts()[0].cookies(fixture.origin))[0]?.value, 'owner-secret');
    step('closes and removes the context; the owner tab and cookie are untouched', { contexts: contexts() });

    // 7. browser_open_url is unchanged and leaves nothing behind.
    const opened = await code.tool('browser_open_url', { url: fixture.origin + '/next' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(contexts(), 1);
    step('browser_open_url still opens and cleans up', { finalUrl: opened.finalUrl });

    // 8. Stop: when the sidecar's Chrome connection ends (the boot ends), Chrome drops the session's context.
    const left = await code.tool('browser_launch', { url: fixture.origin + '/' });
    assert.equal(left.ok, true);
    assert.equal(contexts(), 2);
    await browser.close();
    const { chromium } = await import(pathToFileURL(path.join(root, 'worker/sidecar/node_modules/playwright-core/index.mjs')).href);
    let after = 0;
    for (let i = 0; i < 20; i++) {
        const check = await chromium.connectOverCDP(cdpUrl);
        after = check.contexts().length;
        await check.close();
        if (after === 1) break;
        await delay(100);
    }
    assert.equal(after, 1);
    step('a stopped sidecar leaves no session context in Chrome', { contexts: after });
    console.log(JSON.stringify({ result: 'pass', ...evidence }));
} finally {
    for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch(() => undefined);
}
