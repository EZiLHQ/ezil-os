// Run: EZIL_TEST_CHROMIUM=/usr/bin/google-chrome TMPDIR=<short dir> node e2e/browser-tools-shared.mjs [--out <evidence.json>] [--screenshot <panel.png>]
//
// Both entry points of the shared `ezil-browser-tools/1` Browser tools on one machine, into ONE sidecar session service
// on one real Chrome, against the WS2 fixture A page (the exact pinned bytes of /ezil-browser-fixture/v2/a.html):
//
//   - Code: the `ezil-browser` stdio adapter bundled as the VSIX bundles it, over the loopback boot capability.
//   - The EZiL Browser app: the real panel module (`shell/ezil/apps/browser-tools.js`), bundled and mounted in a page
//     and clicked through with Playwright. Its `POST /api/shell/browser-tools` is a local stand-in for the OS route,
//     the Worker and the AWS host edge: it uses the shared contract's dispatch and receipt check and relays exactly
//     the bytes the edge relays (`{binding, browserTool}` on the sidecar's observe path with the Worker capability).
//     The OS route, the Worker and the edge are proven by their own tests; hosted proof is the release window's.
//
// Only the fixture origin is local; no model, account or network is used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.EZIL_TEST_CHROMIUM;
assert.ok(CHROME, 'EZIL_TEST_CHROMIUM must name a Chrome binary; a missing browser is a failed run, never a skip');
const arg = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const sidecar = file => pathToFileURL(path.join(root, 'worker/sidecar', file)).href;
const { APP_BROWSER_LANE, createSidecarServer } = await import(sidecar('server.mjs'));
const { BrowserSurface } = await import(sidecar('browser.mjs'));
const { createMcpBrowserSession } = await import(sidecar('mcp-browser-session.mjs'));
const { createMcpBrowserOpen } = await import(sidecar('mcp-browser-open.mjs'));
const { OBSERVE_PATH } = await import(sidecar('mcp-observation.mjs'));
const { chromium } = await import(sidecar('node_modules/playwright-core/index.mjs'));
const contract = await import(pathToFileURL(path.join(root, 'app/src/server/browser-tools/contract.js')).href);

// /ezil-browser-fixture/v2/a.html, byte for byte (.receipts/fixture-v2-html-20261205 pins 251 B, sha256 931ae7b5…c8e4).
const FIXTURE_A = '<!doctype html><html><head><meta charset="utf-8"><title>WS2 fixture A</title></head><body><h1>WS2 fixture page A</h1>'
    + '<button type="button" onclick="document.title=\'WS2 fixture A done\'">Mark done</button> <a href="b.html">Go to page B</a></body></html>';
assert.equal(createHash('sha256').update(FIXTURE_A).digest('hex'), '931ae7b5be9bc45cfc72133d1752bfee8dcf736b127e6f3ea0506bc3a0a3c8e4');

const work = await mkdtemp(path.join(tmpdir(), 'ezil-tools-'));
const cleanups = [() => rm(work, { recursive: true, force: true })];
const evidence = { result: 'fail', contract: contract.BROWSER_TOOLS_CONTRACT_VERSION, fixtureSha256: '931ae7b5…c8e4', steps: [] };
const step = (name, detail = {}) => { evidence.steps.push({ name, ...detail }); console.log('ok -', name); };

async function listen (handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
    return 'http://127.0.0.1:' + server.address().port;
}
const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
const json = (res, status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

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
    return { rpc, tool };
}

try {
    // 1. The two clients, bundled from source as they ship: the stdio adapter (VSIX) and the panel (shell bundle).
    const bun = process.env.EZIL_BUN ?? 'bun';
    const adapter = path.join(work, 'browser-mcp-server.js');
    execFileSync(bun, ['build', path.join(root, 'extensions/ezil-models/src/browser-mcp-server.ts'), '--target=node', '--format=cjs',
        '--outfile=' + adapter], { stdio: 'inherit' });
    const entry = path.join(work, 'panel-entry.js');
    await writeFile(entry, `import { createBrowserTools, mountBrowserToolsPanel } from ${JSON.stringify(path.join(root, 'shell/ezil/apps/browser-tools.js'))};\n`
        + 'const panel = mountBrowserToolsPanel(document.querySelector(".window-body"), createBrowserTools({ endpoint: "/api/shell/browser-tools", '
        + 'computerId: "22222222-2222-4222-8222-222222222222" }));\nwindow.__browserTools = panel;\npanel.toggle();\n');
    const panelBundle = path.join(work, 'panel.js');
    execFileSync(bun, ['build', entry, '--target=browser', '--format=iife', '--outfile=' + panelBundle], { stdio: 'inherit' });

    // 2. The fixture origin, one Chrome, and ONE session service behind the sidecar on its fixed port.
    const fixture = await listen((req, res) => {
        if (req.url === '/ezil-browser-fixture/v2/a.html') return res.writeHead(200, { 'content-type': 'text/html' }).end(FIXTURE_A);
        res.writeHead(404).end();
    });
    const fixtureUrl = fixture + '/ezil-browser-fixture/v2/a.html';
    const surface = new BrowserSurface(await openChrome());
    const browser = await surface.connect();
    const service = createMcpBrowserSession(surface, { allowedOrigins: fixture, lanes: { app: APP_BROWSER_LANE } });
    cleanups.push(() => service.closeAll());
    const codeToken = randomBytes(32).toString('base64url');
    const workerToken = randomBytes(32).toString('base64url');
    const server = createSidecarServer(surface, {
        codeBrowserOpenToken: codeToken, workerBrowserOpenToken: workerToken, codeBrowserSessions: true, appBrowserTools: true,
        browserSession: service, browserOpen: createMcpBrowserOpen(surface, { allowedOrigins: fixture }),
    });
    server.listen(9223, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

    // 3. The app's route stand-in: the shared dispatch, the 6 s channel cap, and the edge's exact relay.
    const binding = createHash('sha256').update(JSON.stringify(['ezil-shell-browser-tools-v1', 'local-login', 'local-owner', 'local-computer'])).digest('hex');
    const relay = (value, as = binding) => fetch('http://127.0.0.1:9223' + OBSERVE_PATH, {
        method: 'POST', headers: { authorization: 'Bearer ' + workerToken, 'content-type': 'application/json' },
        body: JSON.stringify({ binding: as, browserTool: value }),
    });
    const receipts = [];
    const os = await listen(async (req, res) => {
        if (req.method === 'GET' && req.url === '/') {
            return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><head><meta charset="utf-8">'
                + '<link rel="stylesheet" href="/ezil-shell.css"></head><body style="margin:0;background:#111">'
                + '<div class="window-body" style="position:relative;width:820px;height:560px"></div><script src="/panel.js"></script></body></html>');
        }
        if (req.url === '/panel.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(panelBundle));
        if (req.url === '/ezil-shell.css') {
            return res.writeHead(200, { 'content-type': 'text/css' }).end(await readFile(path.join(root, 'shell/ezil/ui/ezil-shell.css')));
        }
        if (req.method !== 'POST' || req.url !== '/api/shell/browser-tools') return res.writeHead(404).end();
        const request = JSON.parse(await readBody(req));
        if (request.method === 'tools/list') return json(res, 200, { contract: contract.BROWSER_TOOLS_CONTRACT_VERSION, tools: contract.browserTools });
        const parsed = contract.browserToolCall(request.name, request.arguments);
        if (!parsed) return json(res, 400, { error: { code: 'BAD_REQUEST' } });
        const timeoutMs = typeof parsed.body.timeoutMs === 'number' ? Math.min(parsed.body.timeoutMs, 6000) : undefined;
        const call = timeoutMs === undefined ? parsed : { ...parsed, timeoutMs, body: { ...parsed.body, timeoutMs } };
        const answer = await relay({ operation: call.operation, requestId: request.requestId, ...call.body });
        const result = answer.status === 200 ? contract.browserToolReceipt(await answer.json(), request.requestId, call) : undefined;
        receipts.push({ name: request.name, result });
        return json(res, 200, { result: result ?? { ok: false, runId: request.requestId, error: 'browser_unavailable', stage: 'runtime', retryable: true } });
    });

    // 4. Code: discovery and the fixture through the stdio adapter, keeping its session open.
    const code = startAdapter(adapter, codeToken);
    await code.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    const listed = (await code.rpc('tools/list')).result.tools.map(tool => tool.name);
    assert.deepEqual(listed, contract.browserTools.map(tool => tool.name));
    const codeLaunch = await code.tool('browser_launch', { url: fixtureUrl });
    assert.equal(codeLaunch.title, 'WS2 fixture A', JSON.stringify(codeLaunch));
    const codeSnapshot = await code.tool('browser_snapshot', { sessionId: codeLaunch.sessionId });
    const markDone = codeSnapshot.elements.find(element => element.label === 'Mark done');
    assert.ok(markDone, JSON.stringify(codeSnapshot));
    assert.equal((await code.tool('browser_click', { sessionId: codeLaunch.sessionId, ref: markDone.ref })).title, 'WS2 fixture A done');
    assert.equal((await code.tool('browser_snapshot', { sessionId: codeLaunch.sessionId })).title, 'WS2 fixture A done');
    step('Code: the first tools/list names the six tools; launch, snapshot, click, snapshot on fixture A', { tools: listed });

    // 5. The Browser app: the mounted panel, clicked through, on the same service while Code's session is open.
    const driver = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    cleanups.push(() => driver.close());
    const page = await (await driver.newContext({ viewport: { width: 820, height: 560 } })).newPage();
    await page.goto(os + '/');
    const tool = name => page.locator(`.ezil-browser-tools-action[data-tool="${name}"]`);
    const status = page.locator('.ezil-browser-tools-status');
    await tool('browser_launch').waitFor();
    assert.deepEqual(await page.locator('.ezil-browser-tools-action').evaluateAll(nodes => nodes.map(node => node.dataset.tool)),
        ['browser_launch', 'browser_open_url', 'browser_navigate', 'browser_snapshot', 'browser_close']);
    await page.fill('.ezil-browser-tools-url', fixtureUrl);
    await tool('browser_launch').click();
    await page.waitForFunction(() => document.querySelector('.ezil-browser-tools-status')?.textContent?.startsWith('WS2 fixture A ·'));
    assert.equal(await tool('browser_launch').isDisabled(), true, 'Launch is not offered while the panel holds a session');
    assert.deepEqual([service.active(), service.active('code'), service.active('app')], [2, 1, 1]);
    step('App panel: Launch on fixture A, on the same session service as Code (one session each)', { status: await status.textContent() });
    await tool('browser_snapshot').click();
    await page.locator('.ezil-browser-tools-click', { hasText: 'Mark done' }).waitFor();
    await page.locator('.ezil-browser-tools-click', { hasText: 'Mark done' }).click();
    await page.waitForFunction(() => document.querySelector('.ezil-browser-tools-status')?.textContent?.startsWith('Clicked. WS2 fixture A done'));
    await tool('browser_snapshot').click();
    await page.waitForFunction(() => document.querySelector('.ezil-browser-tools-status')?.textContent?.startsWith('WS2 fixture A done ·'));
    step('App panel: Read page, Click "Mark done", Read page: "WS2 fixture A" became "WS2 fixture A done"', { status: await status.textContent() });
    if (arg('--screenshot')) await page.locator('.ezil-browser-tools').screenshot({ path: arg('--screenshot') });

    // 6. Each entry reaches only its own session, whatever handle it presents.
    const appSession = receipts.find(entry => entry.name === 'browser_launch').result.sessionId;
    assert.equal((await code.tool('browser_snapshot', { sessionId: appSession })).error, 'browser_session_stale');
    const foreign = await (await relay({ operation: 'snapshot', requestId: crypto.randomUUID(), sessionId: appSession }, 'f'.repeat(64))).json();
    assert.deepEqual([foreign.error, foreign.stage], ['browser_session_stale', 'authorization']);
    const intoCode = await (await relay({ operation: 'snapshot', requestId: crypto.randomUUID(), sessionId: codeLaunch.sessionId })).json();
    assert.equal(intoCode.error, 'browser_session_stale');
    step('Isolation: Code cannot reach the app session, another binding cannot reach it, the app cannot reach Code\'s');

    // 7. End session, then a held session ended by closing the window (the panel's own handle, one browser_close).
    await tool('browser_close').click();
    await page.waitForFunction(() => document.querySelector('.ezil-browser-tools-status')?.textContent === 'Session ended.');
    assert.equal(service.active('app'), 0);
    await tool('browser_launch').click();
    await page.waitForFunction(() => document.querySelector('.ezil-browser-tools-status')?.textContent?.startsWith('WS2 fixture A ·'));
    assert.equal(service.active('app'), 1);
    await page.evaluate(() => window.__browserTools.dispose());
    assert.equal(service.active('app'), 0);
    assert.equal(await page.locator('.ezil-browser-tools').count(), 0);
    step('App panel: End session closes it; closing the window ends a held session with its own handle');

    const closed = await code.tool('browser_close', { sessionId: codeLaunch.sessionId });
    assert.equal(closed.closed, true);
    assert.deepEqual([service.active(), browser.contexts().length], [0, 1]);
    step('Code: close; Chrome holds only its own default context again');
    evidence.result = 'pass';
} finally {
    for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch(() => undefined);
    if (arg('--out')) await writeFile(arg('--out'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(JSON.stringify(evidence));
}
