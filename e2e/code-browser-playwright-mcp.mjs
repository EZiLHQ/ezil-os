// Run: node e2e/code-browser-playwright-mcp.mjs /usr/bin/google-chrome [evidence.json]
//      (or EZIL_TEST_CHROMIUM=<chrome> node e2e/code-browser-playwright-mcp.mjs)
//
// EZiL Browser's Playwright MCP tools compared with the official Playwright MCP, end to end on one machine.
//
//   EZiL:      Code's `ezil-browser` stdio adapter, bundled as worker/ezil-models/build-vsix.sh bundles it → the real
//              sidecar HTTP server on 127.0.0.1:9223 with a boot capability → the official implementation hosted by the
//              sidecar (worker/sidecar/mcp-playwright.mjs) → a guarded context of the desktop's own Chrome ("EZiL").
//   Reference: the pinned official `@playwright/mcp` CLI from the sidecar's own node_modules, attached over CDP to a
//              second Chrome from the same binary (so neither side downloads or launches Playwright's own Chromium).
//
// The same scenario runs on both over stdio JSON-RPC; tool lists and every step's text are compared after replacing
// the fixture origin, output file links and timings. Then the EZiL-only guarantees: the same Chrome, refusals, owner
// denial and the user's own profile left intact across a Chrome restart. Only the fixture pages are synthetic.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.argv[2] ?? process.env.EZIL_TEST_CHROMIUM;
const EVIDENCE = process.argv[3];
assert.ok(CHROME, 'name a Chrome binary (argv or EZIL_TEST_CHROMIUM); a missing browser is a failed run, never a skip');
const sidecar = file => pathToFileURL(path.join(root, 'worker/sidecar', file)).href;
const { createSidecarServer } = await import(sidecar('server.mjs'));
const { BrowserSurface } = await import(sidecar('browser.mjs'));
const { createMcpPlaywright } = await import(sidecar('mcp-playwright.mjs'));
const { playwrightMcpToolNames, playwrightMcpTools, PLAYWRIGHT_MCP_STRIPPED, PLAYWRIGHT_MCP_PIN } =
    await import(pathToFileURL(path.join(root, 'app/src/server/browser-tools/playwright-mcp.js')).href);
const upstreamCli = path.join(root, 'worker/sidecar/node_modules/@playwright/mcp/cli.js');

const work = await mkdtemp(path.join(tmpdir(), 'ezil-pw-mcp-'));
const cleanups = [() => rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })];
const evidence = { pin: PLAYWRIGHT_MCP_PIN, tools: {}, compared: [], steps: [], deltas: [] };
const step = (name, detail = {}) => { evidence.steps.push({ name, ...detail }); console.log('ok -', name); };

async function listen (handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

/** One Chrome from the given binary with its own profile directory; returns its CDP URL and a stop function. */
async function openChrome (profile) {
    const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-component-update', '--no-first-run', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    const stop = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        if (!await Promise.race([done.then(() => true), delay(5000).then(() => false)])) { child.kill('SIGKILL'); await done; }
    };
    stop.exited = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
    cleanups.push(stop);
    await rm(path.join(profile, 'DevToolsActivePort'), { force: true });
    for (let i = 0; i < 100; i++) {
        try { return { pid: child.pid, cdpUrl: 'http://127.0.0.1:' + Number.parseInt(await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10), stop }; }
        catch { await delay(100); }
    }
    throw new Error('Chrome did not open its DevTools port');
}

/** A JSON-RPC client over a stdio MCP server, as an MCP host runs it. */
function stdioClient (command, args, env) {
    const child = spawn(command, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['pipe', 'pipe', 'inherit'], cwd: work });
    cleanups.push(() => { child.stdin.end(); child.kill(); });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.id !== undefined) { waiting.get(message.id)?.(message); waiting.delete(message.id); }
    });
    let next = 1;
    const rpc = (method, params) => new Promise(resolve => {
        const id = next++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
    const init = async () => {
        const reply = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return reply.result;
    };
    const call = async (name, args = {}) => {
        const reply = await rpc('tools/call', { name, arguments: args });
        if (reply.error) return { rpcError: reply.error.code, text: '', images: 0, isError: true };
        const content = reply.result.content ?? [];
        return {
            isError: reply.result.isError === true,
            text: content.filter(part => part.type === 'text').map(part => part.text).join('\n'),
            images: content.filter(part => part.type === 'image').length,
        };
    };
    return { child, rpc, init, call };
}

/** The comparable form of a step's text: the origin, output-file links, timings and request ids made neutral. */
function normal (text, origin) {
    return text.split(origin).join('ORIGIN')
        .replace(/\]\([^)]*\.playwright-mcp[^)]*\)/g, '](FILE)')
        .replace(/\]\([^)]*\/(page|console|network)-[^)]*\)/g, '](FILE)')
        .replace(/'[^']*\.playwright-mcp\/[^']*'/g, "'FILE'")
        .replace(/'[^']*(page|console|network)-\d{4}-[^']*'/g, "'FILE'")
        // Output files: EZiL writes them to the session's private directory, the reference to its --output-dir.
        .replace(/\S*(console|page|network)-\d{4}-\d\d-\d\dT[\d-]+Z\.(log|png|jpeg|yml)/g, 'FILE')
        .replace(/\b\d+(\.\d+)?\s?ms\b/g, 'Nms')
        // Ref numbering: after browser_close EZiL starts a fresh context (e1, e2 …); upstream keeps its context and
        // prefixes later pages' refs with their frame (f1e2 …). Both are accepted by the tools that take them.
        .replace(/\[ref=(f\d+)?e\d+\]/g, '[ref=eN]')
        // Which element has focus depends on the window, not the tool: EZiL's session page is a fresh focused tab, the
        // reference reuses its Chrome's first tab.
        .replace(/ \[active\]/g, '');
}
const refOf = (text, pattern) => new RegExp(pattern.source + ' \\[ref=(e\\d+)\\]').exec(text)?.[1];

/**
 * The command lines naming `needle` among this run's own descendants (both servers and both Chromes are its children).
 * Other processes on a shared host, such as another user's Playwright, are not this run's.
 */
function descendantsRunning (needle) {
    const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')
        .map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
        .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }));
    const parent = new Map(rows.map(row => [row.pid, row.ppid]));
    const ours = pid => { for (let p = pid; p > 1; p = parent.get(p) ?? 0) if (p === process.pid) return true; return false; };
    return rows.filter(row => row.args.includes(needle) && ours(row.pid)).map(row => row.args);
}

try {
    // 1. The adapter, bundled as the VSIX bundles it.
    const adapter = path.join(work, 'browser-mcp-server.js');
    execFileSync(process.env.EZIL_BUN ?? 'bun', ['build', path.join(root, 'extensions/ezil-models/src/browser-mcp-server.ts'),
        '--target=node', '--format=cjs', '--outfile=' + adapter], { stdio: 'inherit' });

    // 2. The fixture project page, and an origin it must never reach.
    const elsewhere = { hits: 0 };
    const other = await listen((_req, res) => { elsewhere.hits += 1; res.end('<title>Other</title>'); });
    const fixture = await listen((req, res) => {
        const url = new URL(req.url, 'http://fixture');
        if (url.pathname === '/api/ping') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"pong":true}'); }
        if (url.pathname === '/redirect') return res.writeHead(302, { location: other.origin + '/landing' }).end();
        res.writeHead(200, { 'content-type': 'text/html' });
        if (url.pathname === '/next') return res.end('<!doctype html><title>Next</title><h1>Second page</h1>');
        if (url.pathname === '/escape') return res.end('<!doctype html><title>Escape</title><a href="' + other.origin + '/x">Leave</a>'
            + '<button onclick="window.open(\'' + other.origin + '/popup\')">Popup</button>');
        res.end(`<!doctype html><title>EZiL fixture</title>
<h1>Project preview</h1>
<p id="status">Idle</p>
<button type="button" onclick="document.getElementById('status').textContent='Marked done'">Mark done</button>
<label>Name <input id="name"></label>
<label>Size <select id="size"><option>Small</option><option>Large</option></select></label>
<button type="button" onmouseover="document.getElementById('status').textContent='Hovered'">Hover me</button>
<button type="button" onclick="document.getElementById('status').textContent=confirm('Proceed?')?'Confirmed':'Declined'">Ask</button>
<button type="button" onclick="setTimeout(()=>{document.getElementById('status').textContent='Ready later'},300)">Later</button>
<div role="button" aria-label="Drag source" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','moved')">Drag source</div>
<div role="region" aria-label="Drop zone" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='Dropped '+event.dataTransfer.getData('text/plain')">Drop here</div>
<p id="theme">light</p>
<a href="/next">Next page</a>
<script>console.log('fixture loaded'); fetch('/api/ping');
const dark = matchMedia('(prefers-color-scheme: dark)');
const theme = () => { document.getElementById('theme').textContent = dark.matches ? 'Theme dark' : 'Theme light'; };
theme(); dark.addEventListener('change', theme);</script>`);
    });

    // 3. EZiL: Chrome with the user's own state in its persistent profile, the sidecar on 9223 with a boot capability.
    const profile = path.join(work, 'ezil-profile');
    let ezil = await openChrome(profile);
    const surface = new BrowserSurface(ezil.cdpUrl);
    const browser = await surface.connect();
    const owner = browser.contexts()[0];
    const [ownerTab] = owner.pages();
    await owner.addCookies([{ name: 'sid', value: 'owner-secret', url: fixture.origin, expires: Math.floor(Date.now() / 1000) + 3600 }]);
    await ownerTab.goto(fixture.origin + '/next');
    await ownerTab.evaluate(() => localStorage.setItem('owner-note', 'kept'));
    const capability = randomBytes(32).toString('base64url');
    const playwright = createMcpPlaywright(surface, { allowedOrigins: fixture.origin });
    cleanups.push(() => playwright.closeAll());
    const server = createSidecarServer(surface, { codeBrowserOpenToken: capability, codeBrowserSessions: true, playwrightMcp: playwright });
    server.listen(9223, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const env = { EZIL_CODE_BROWSER_MCP: 'on', EZIL_CODE_BROWSER_MCP_TOKEN: capability };
    const code = stdioClient(process.execPath, [adapter], env);
    const info = await code.init();
    assert.equal(info.serverInfo.name, 'ezil-browser');

    // 4. Reference: the official server attached to its own Chrome from the same binary.
    const reference = await openChrome(path.join(work, 'reference-profile'));
    const official = stdioClient(process.execPath, [upstreamCli, '--cdp-endpoint', reference.cdpUrl, '--output-dir', path.join(work, 'reference-out')], {});
    const officialInfo = await official.init();
    evidence.reference = officialInfo.serverInfo;
    assert.equal(officialInfo.serverInfo.version, PLAYWRIGHT_MCP_PIN.coreVersion);

    // 5. Tool lists: EZiL lists exactly the served upstream definitions (scoped ones minus their stripped properties).
    const listed = (await code.rpc('tools/list')).result.tools;
    const officialListed = (await official.rpc('tools/list')).result.tools;
    assert.deepEqual(listed.map(tool => tool.name), ['browser_open_url', ...playwrightMcpToolNames()]);
    const officialByName = new Map(officialListed.map(tool => [tool.name, tool]));
    for (const tool of listed.slice(1)) {
        const upstream = officialByName.get(tool.name);
        assert.ok(upstream, tool.name + ' is not an official default tool');
        const removed = PLAYWRIGHT_MCP_STRIPPED[tool.name] ?? [];
        const expected = structuredClone(upstream);
        for (const key of removed) delete expected.inputSchema.properties[key];
        if (expected.inputSchema.required) expected.inputSchema.required = expected.inputSchema.required.filter(key => !removed.includes(key));
        assert.deepEqual(tool, expected, tool.name + ' differs from the official definition');
    }
    assert.deepEqual(listed.slice(1), playwrightMcpTools());
    evidence.tools = {
        ezil: listed.map(tool => tool.name),
        officialDefault: officialListed.map(tool => tool.name),
        notServed: officialListed.map(tool => tool.name).filter(name => !listed.some(tool => tool.name === name)),
    };
    step('lists the official tool names, schemas and annotations', { served: listed.length - 1, officialDefault: officialListed.length });

    // 6. The same scenario on both. Each step's text is compared after normalisation.
    // Chrome's own count of browser contexts: the lane connects on its own, so this connection's view isn't enough.
    const cdp = await browser.newBrowserCDPSession();
    const contextIds = async () => (await cdp.send('Target.getBrowserContexts')).browserContextIds;
    const contextsBefore = (await contextIds()).length;
    const scenario = async (client) => {
        const out = [];
        const run = async (name, args) => { const result = await client.call(name, args); out.push({ name, args, ...result }); return result; };
        await run('browser_navigate', { url: fixture.origin + '/' });
        const snap = await run('browser_snapshot', {});
        const refs = {
            mark: refOf(snap.text, /button "Mark done"/), name: refOf(snap.text, /textbox "Name"/),
            size: refOf(snap.text, /combobox "Size"/), hover: refOf(snap.text, /button "Hover me"/),
            ask: refOf(snap.text, /button "Ask"/), later: refOf(snap.text, /button "Later"/),
            source: refOf(snap.text, /button "Drag source"/), zone: refOf(snap.text, /region "Drop zone"/),
        };
        await run('browser_click', { element: 'Mark done button', target: refs.mark });
        await run('browser_type', { element: 'Name textbox', target: refs.name, text: 'Ada' });
        await run('browser_press_key', { key: 'Tab' });
        await run('browser_select_option', { element: 'Size', target: refs.size, values: ['Large'] });
        await run('browser_hover', { element: 'Hover me button', target: refs.hover });
        await run('browser_click', { element: 'Ask button', target: refs.ask });
        await run('browser_handle_dialog', { accept: true });
        await run('browser_click', { element: 'Later button', target: refs.later });
        await run('browser_wait_for', { text: 'Ready later' });
        await run('browser_resize', { width: 900, height: 700 });
        await run('browser_take_screenshot', { type: 'png', scale: 'css' });
        await run('browser_console_messages', { level: 'info' });
        await run('browser_network_requests', { static: false });
        await run('browser_network_request', { index: 1, part: 'response-body' });
        await run('browser_fill_form', { fields: [
            { name: 'Name', type: 'textbox', target: refs.name, value: 'Grace' },
            { name: 'Size', type: 'combobox', target: refs.size, value: 'Small' },
        ] });
        await run('browser_drag', { startElement: 'Drag source', startTarget: refs.source, endElement: 'Drop zone', endTarget: refs.zone });
        await run('browser_emulate_media', { colorScheme: 'dark' });
        await run('browser_wait_for', { text: 'Theme dark' });
        await run('browser_snapshot', {});
        await run('browser_find', { text: 'Second' });
        await run('browser_tabs', { action: 'new', url: fixture.origin + '/next' });
        await run('browser_tabs', { action: 'list' });
        await run('browser_tabs', { action: 'select', index: 0 });
        await run('browser_tabs', { action: 'close', index: 1 });
        await run('browser_navigate', { url: fixture.origin + '/next' });
        await run('browser_navigate_back', {});
        await run('browser_close', {});
        await run('browser_navigate', { url: fixture.origin + '/next' });
        await run('browser_snapshot', {});
        await run('browser_close', {});
        return out;
    };
    const ezilRun = await scenario(code);
    const officialRun = await scenario(official);
    assert.equal(ezilRun.length, officialRun.length);
    let identical = 0;
    for (let i = 0; i < ezilRun.length; i++) {
        const mine = ezilRun[i];
        const theirs = officialRun[i];
        const same = normal(mine.text, fixture.origin) === normal(theirs.text, fixture.origin)
            && mine.isError === theirs.isError && mine.images === theirs.images;
        if (same) identical += 1;
        else evidence.deltas.push({ step: i, tool: mine.name, ezil: normal(mine.text, fixture.origin), official: normal(theirs.text, fixture.origin) });
        assert.equal(mine.isError, false, `${mine.name} failed on EZiL: ${mine.text}`);
        assert.equal(mine.isError, theirs.isError, `${mine.name}: error state differs`);
        assert.equal(mine.images, theirs.images, `${mine.name}: image parts differ`);
        evidence.compared.push({ tool: mine.name, identical: same });
    }
    const ezilSnapshot = ezilRun[1].text;
    assert.match(ezilSnapshot, /button "Mark done" \[ref=e\d+\]/);
    assert.equal(normal(ezilSnapshot, fixture.origin), normal(officialRun[1].text, fixture.origin), 'snapshot differs from the official one');
    assert.equal(ezilRun.find(entry => entry.name === 'browser_take_screenshot').images, 1);
    assert.deepEqual(evidence.deltas, [], 'EZiL answered differently from the official server');
    step('runs the same scenario as the official server', { steps: ezilRun.length, identicalText: identical, textDeltas: evidence.deltas.length });
    // Behaviour checks that don't depend on wording.
    assert.match(ezilRun.find(entry => entry.name === 'browser_wait_for').text, /Ready later/);
    assert.match(ezilRun.find(entry => entry.name === 'browser_network_requests').text, /api\/ping/);
    assert.match(ezilRun.find(entry => entry.name === 'browser_console_messages').text, /fixture loaded/);
    // Request 1 is the document itself; its body comes back through the session's proxy.
    assert.match(ezilRun.find(entry => entry.name === 'browser_network_request').text, /<h1>Project preview<\/h1>/);
    const afterForm = ezilRun.find((entry, index) => entry.name === 'browser_snapshot' && ezilRun[index - 1]?.name === 'browser_wait_for'
        && ezilRun[index - 2]?.name === 'browser_emulate_media').text;
    assert.match(afterForm, /textbox "Name" \[ref=e\d+\]: Grace/);
    assert.match(afterForm, /Dropped moved/);
    assert.match(afterForm, /Theme dark/);
    assert.equal((await contextIds()).length, contextsBefore, 'browser_close left a session context behind');
    step('click, type, keys, select, hover, dialog, wait, resize, screenshot, console, network list and body, fill form, drag, media, tabs, back, close and relaunch work');

    // 6b. browser_close is a queue barrier: a call held in flight, a navigate queued behind it, then close. The queued
    //     navigate is answered without running, so nothing reopens the session.
    await code.call('browser_navigate', { url: fixture.origin + '/' });
    assert.equal((await contextIds()).length, contextsBefore + 1);
    const heldWait = code.call('browser_wait_for', { time: 3 });
    const queuedNavigate = code.call('browser_navigate', { url: fixture.origin + '/next?queued=1' });
    await delay(500);
    const barrierClose = await code.call('browser_close', {});
    const [heldResult, queuedResult] = await Promise.all([heldWait, queuedNavigate]);
    assert.equal(barrierClose.isError, false, barrierClose.text);
    assert.equal(queuedResult.isError, true);
    assert.equal(queuedResult.text, '### Error\nbrowser_close ended this EZiL Browser session before the call ran.');
    await delay(1500);
    assert.equal((await contextIds()).length, contextsBefore, 'a call queued before browser_close reopened the browser');
    const { targetInfos: afterBarrier } = await cdp.send('Target.getTargets');
    assert.ok(!afterBarrier.some(target => target.url.includes('queued=1')), 'the queued navigate ran');
    step('browser_close is a queue barrier: held call + queued navigate + close does not reopen', { held: heldResult.text.split('\n')[0] });

    // 7. The same Chrome: an EZiL session's page is a target of the desktop Chrome's own CDP endpoint.
    await code.call('browser_navigate', { url: fixture.origin + '/next?from=ezil' });
    const ids = await contextIds();
    assert.equal(ids.length, contextsBefore + 1);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sessionPage = targetInfos.find(target => target.type === 'page' && target.url === fixture.origin + '/next?from=ezil');
    assert.ok(sessionPage, 'the session page is not a target of the desktop Chrome');
    assert.ok(ids.includes(sessionPage.browserContextId), 'the session page is outside a separate context');
    const { cookies: sessionCookies } = await cdp.send('Storage.getCookies', { browserContextId: sessionPage.browserContextId });
    assert.deepEqual(sessionCookies, [], 'the session context sees the user\'s cookies');
    const targets = targetInfos;
    const msPlaywright = path.join(process.env.HOME ?? '/root', '.cache/ms-playwright');
    assert.deepEqual(descendantsRunning(msPlaywright), [], 'a Playwright-managed browser is running');
    step('drives the desktop\'s own Chrome: the session page is its CDP target, no managed Chromium', { targets: targets.length });

    // 8. Refusals: unserved tools, stripped arguments, other origins, redirects and popups out.
    const refused = async (name, args) => { const result = await code.call(name, args); assert.equal(result.isError, true, name + ' was not refused'); return result.text; };
    await refused('browser_evaluate', { function: '() => document.cookie' });
    await refused('browser_run_code_unsafe', { code: 'process.exit(1)' });
    await refused('browser_file_upload', { paths: ['/etc/passwd'] });
    await refused('browser_snapshot', { filename: '/tmp/x.yml' });
    await refused('browser_tabs', { action: 'new', isolatedContext: 'other' });
    await refused('browser_navigate', { url: other.origin + '/' });
    await refused('browser_navigate', { url: 'file:///etc/passwd' });
    await refused('browser_navigate', { url: fixture.origin + '/redirect' });
    await code.call('browser_navigate', { url: fixture.origin + '/escape' });
    const escape = await code.call('browser_snapshot', {});
    await code.call('browser_click', { element: 'Leave', target: refOf(escape.text, /link "Leave"/) });
    await code.call('browser_click', { element: 'Popup', target: refOf(escape.text, /button "Popup"/) });
    await delay(300);
    assert.equal(elsewhere.hits, 0, 'the session reached another origin');
    step('refuses unserved tools, file arguments, other origins, redirects, links and popups out', { otherOriginHits: elsewhere.hits });

    // 9. Owner denial: another capability holder is refused; another connection of the same owner has its own session.
    const stranger = stdioClient(process.execPath, [adapter], { ...env, EZIL_CODE_BROWSER_MCP_TOKEN: randomBytes(32).toString('base64url') });
    await stranger.init();
    const strangerList = (await stranger.rpc('tools/list')).result.tools.map(tool => tool.name);
    assert.ok(!strangerList.includes('browser_snapshot'), 'a wrong capability discovered the session tools');
    assert.equal((await stranger.call('browser_snapshot', {})).isError, true);
    const sibling = stdioClient(process.execPath, [adapter], env);
    await sibling.init();
    await sibling.rpc('tools/list');
    const siblingView = await sibling.call('browser_snapshot', {});
    assert.doesNotMatch(siblingView.text, /Escape|Leave/, 'another connection reached this connection\'s page');
    const denied = await fetch('http://127.0.0.1:9223/internal/code/browser/mcp/call', {
        method: 'POST', headers: { authorization: 'Bearer ' + capability, 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ requestId: crypto.randomUUID(), connectionId: 'A'.repeat(22), name: 'browser_snapshot', arguments: {} }),
    });
    assert.equal(denied.status, 401);
    step('denies other owners, browser origins and other connections', { strangerTools: strangerList.length });

    // 10. The user's own profile: untouched by the sessions, and still there after Chrome restarts.
    await code.call('browser_close', {});
    assert.equal((await contextIds()).length, contextsBefore);
    assert.equal((await owner.cookies(fixture.origin)).find(cookie => cookie.name === 'sid')?.value, 'owner-secret');
    assert.equal(await ownerTab.evaluate(() => localStorage.getItem('owner-note')), 'kept');
    await playwright.closeAll();
    // A clean shutdown, as the desktop's own Chrome gets: Chrome writes its cookie store out on Browser.close.
    await cdp.send('Browser.close').catch(() => undefined);
    assert.deepEqual(await Promise.race([ezil.stop.exited, delay(10_000).then(() => null)]), { code: 0, signal: null }, 'Chrome did not shut down cleanly');
    await browser.close().catch(() => undefined);
    await ezil.stop();
    ezil = await openChrome(profile);
    const { chromium } = await import(pathToFileURL(path.join(root, 'worker/sidecar/node_modules/playwright-core/index.mjs')).href);
    const reopened = await chromium.connectOverCDP(ezil.cdpUrl);
    const kept = reopened.contexts()[0];
    assert.equal((await kept.cookies(fixture.origin)).find(cookie => cookie.name === 'sid')?.value, 'owner-secret');
    const page = kept.pages()[0] ?? await kept.newPage();
    await page.goto(fixture.origin + '/next');
    assert.equal(await page.evaluate(() => localStorage.getItem('owner-note')), 'kept');
    await reopened.close();
    const leftovers = (await readdir(work)).filter(name => name === '.playwright-mcp');
    assert.deepEqual(leftovers, [], 'EZiL wrote output into the client working directory');
    step('retains the user\'s own profile (cookie and localStorage) across sessions and a Chrome restart');

    evidence.result = 'pass';
    console.log(JSON.stringify(evidence));
    if (EVIDENCE) await writeFile(EVIDENCE, JSON.stringify(evidence, null, 2));
} finally {
    for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch(() => undefined);
}
