// Real built shell + real Chromium: a link the user clicks in Code shows in the EXISTING Preview window.
// Three local origins as in production: the OS shell (the built bundle, its /api/shell routes answered here), the Code
// editor (a workbench document carrying the actual link bridge from worker/src/code-link-bridge.ts under a nonce CSP,
// `route` as preview-bridge.ts injects it on Cloudflare, `refuse` as aws-origin.ts injects it on AWS; its buttons call
// `window.open(url, '_blank', 'noopener')` as VS Code's opener does) and the app-preview bridge (`/preview-bootstrap`
// with `path`, a 302 to `/preview<path>` carrying pathname and search only, then the dev app). No real auth, computer,
// provider or credential. Run: EZIL_SHELL_OUT_DIR=<built shell> node shell/ezil/apps/code-link-preview-browser-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(path.join(process.env.PLAYWRIGHT_REQUIRE_DIR || '/opt/ezil-testkit', 'noop.js'));
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.log('SKIP playwright not resolvable'); process.exit(2); }
const { LINK_NOTICE } = await import('./preview-target.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const assets = process.env.EZIL_SHELL_OUT_DIR || path.join(root, 'app/public/os');
const computerId = '11111111-1111-4111-8111-111111111111';
const TOKEN = 't=1,v1=fixture';
const NONCE = 'fixtureNonce1234';
let mode = 'route', revoked = false;
const previewMints = [], previewHits = [], confirmed = [];

const shell = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (body, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (url.pathname.startsWith('/os/')) {
        const file = url.pathname.slice(4);
        if (!['bundle.min.js', 'bundle.min.css', 'icons.js'].includes(file)) { res.writeHead(404); res.end(); return; }
        res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(readFileSync(path.join(assets, file))); return;
    }
    if (url.pathname === '/api/shell/code-preview-url') {
        json({ ok: true, codePreviewUrl: `${editorOrigin}/preview-bootstrap?token=fixture&folder=/workspace`, expiresAt: Date.now() + 300_000 }); return;
    }
    if (url.pathname === '/api/shell/preview-url') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const asked = JSON.parse(body || '{}').computerId;
            previewMints.push(asked);
            // The real route answers NOT_FOUND for a computer the caller doesn't own.
            if (revoked || asked !== computerId) { json({ error: { code: 'NOT_FOUND', message: 'Computer not found' } }, 404); return; }
            json({ ok: true, appPreviewUrl: `${previewOrigin}/preview-bootstrap?token=${encodeURIComponent(TOKEN)}` });
        });
        return;
    }
    if (url.pathname === '/api/shell/desktop') {
        if (url.searchParams.get('confirm') === 'frame') confirmed.push(url.searchParams.get('frameUrl'));
        json(url.searchParams.get('confirm') === 'frame' ? { ok: true, confirmed: true, status: 200 } : { ok: true, guacamoleRunning: true }); return;
    }
    if (url.pathname.startsWith('/api/')) { json({ ok: true }); return; }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (url.pathname === '/other') { res.setHeader('content-type', 'text/html'); res.end('<title>Other tab</title><input id="draft">'); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/os/bundle.min.css"></head><body><div id="ezil-os-root"></div><script src="/os/icons.js"></script><script src="/os/bundle.min.js"></script></body></html>');
});

const workbenchPage = `<!doctype html><html><head><meta charset="utf-8"><script nonce="${NONCE}">window.__workbench=1</script></head><body><div style="position:fixed;right:8px;bottom:8px">`
    + '<button id="raw" data-url="http://localhost:3002/users/7?tab=a#top">raw</button>'
    + '<button id="wrapped" data-url="__CODE__/proxy/3002/items?x=1#frag">wrapped</button>'
    + '<button id="reserved" data-url="http://localhost:9222/json">reserved</button>'
    + '<button id="otherport" data-url="http://localhost:5173/">other port</button>'
    + '<button id="credential" data-url="http://user:secret@localhost:3002/">credential</button>'
    + '<button id="badproxy" data-url="__CODE__/proxy/70000/">bad proxy</button></div>'
    + `<script nonce="${NONCE}">for (const b of document.querySelectorAll("button")) b.addEventListener("click", () => {`
    + 'window.__opened = window.open(b.dataset.url.replace("__CODE__", location.origin), "_blank", "noopener"); });</script></body></html>';
const workbench = {};
const editor = createServer((req, res) => {
    const url = new URL(req.url, editorOrigin);
    if (url.pathname === '/preview-bootstrap') { res.writeHead(302, { location: '/?folder=/workspace' }); res.end(); return; }
    if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': `script-src 'nonce-${NONCE}'` });
        res.end(workbench[mode]); return;
    }
    res.writeHead(404); res.end();
});
const preview = createServer((req, res) => {
    const url = new URL(req.url, 'http://preview');
    previewHits.push(url.pathname);
    if (url.pathname === '/preview-bootstrap') {
        if (url.searchParams.get('token') !== TOKEN) { res.writeHead(401); res.end(); return; }
        let dest = url.searchParams.get('path') || '/';
        if (!dest.startsWith('/')) dest = '/' + dest;
        const location = new URL('/preview' + dest, 'http://preview');
        if (location.pathname.startsWith('//')) { res.writeHead(400); res.end(); return; }
        location.searchParams.set('ezil_pv', 'cookie');
        res.writeHead(302, { location: location.pathname + location.search }); res.end(); return;
    }
    if (url.pathname.startsWith('/preview')) {
        url.searchParams.delete('ezil_pv');
        const shown = { path: url.pathname.slice('/preview'.length) || '/', query: url.search };
        res.setHeader('content-type', 'text/html');
        res.end(`<title>Dev app</title><pre id="shown">${JSON.stringify(shown)}</pre><p id="hash"></p>`
            + '<script>document.getElementById("hash").textContent=location.hash</script>');
        return;
    }
    res.writeHead(404); res.end();
});
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', r));
await listen(shell); await listen(editor); await listen(preview);
const shellOrigin = `http://127.0.0.1:${shell.address().port}`;
const editorOrigin = `http://127.0.0.1:${editor.address().port}`;
const previewOrigin = `http://127.0.0.1:${preview.address().port}`;
for (const m of ['route', 'refuse']) {
    const script = `import { injectCodeLinkBridge } from ${JSON.stringify(path.join(root, 'worker/src/code-link-bridge.ts'))};`
        + `process.stdout.write(injectCodeLinkBridge(${JSON.stringify(workbenchPage)}, [${JSON.stringify(shellOrigin)}], ${JSON.stringify(m)}));`;
    workbench[m] = execFileSync(process.env.EZIL_BUN ?? 'bun', ['-e', script], { encoding: 'utf8' });
    assert.ok(workbench[m].includes(`refuse=${m === 'refuse'}`), 'the actual bridge is injected');
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
async function boot (scenarioMode) {
    mode = scenarioMode;
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await context.addInitScript(({ computerId }) => {
        window.__EZIL_BOOT__ = { user: { id: '33333333-3333-4333-8333-333333333333', email: 'fixture@example.test' },
            computer: { id: computerId, name: 'Fixture computer', slot: 1 }, apps: [{ id: 'desktop' }],
            desktopState: { provider: 'cloudflare-guacamole', configured: true, hasHmacSecret: true, status: 'idle', ui: { floatingControls: false, feedbackScreenshots: false } } };
        history.replaceState({ ...history.state, __NA: true }, '', location.href);
    }, { computerId });
    // An unrelated tab the user already has open, with unsaved state of its own.
    const other = await context.newPage();
    await other.goto(shellOrigin + '/other');
    await other.fill('#draft', 'unsaved words');
    const page = await context.newPage();
    const popups = [];
    for (const p of [page, other]) p.on('popup', popup => popups.push(popup.url()));
    await page.goto(`${shellOrigin}/app/code?computer=${computerId}`);
    const code = page.frameLocator('.window[data-app="code"] .window-app-iframe');
    await code.locator('#raw').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.window[data-app="code"] .ezil-app-spinner')?.hidden === true);
    return { context, other, page, popups, code };
}
const previewFrame = page => page.frames().find(f => f.url().startsWith(previewOrigin + '/preview/'));
const shown = async page => JSON.parse(await previewFrame(page).locator('#shown').textContent());
async function waitPreview (page, pathPrefix) {
    for (let i = 0; i < 100; i++) {
        if (previewFrame(page)?.url().startsWith(previewOrigin + pathPrefix)) {
            try { await previewFrame(page).locator('#shown').waitFor({ timeout: 2000 }); return; } catch { /* reloading */ }
        }
        await page.waitForTimeout(100);
    }
    throw new Error('Preview never showed ' + pathPrefix + ' (at ' + previewFrame(page)?.url() + ')');
}
async function openExistingPreview (page) {
    // Code's full view hides the taskbar; boot.js's own Start listener, as preview-focus-test.mjs drives it.
    await page.evaluate(() => window.$('.taskbar-item[data-name="Start"]').trigger('click'));
    await page.locator('.context-menu .context-menu-item', { hasText: 'Preview' }).first().click();
    await waitPreview(page, '/preview/');
    await page.keyboard.press('Escape');
    await page.locator('.window[data-app="preview"] .window-app-iframe').evaluate(el => { el.dataset.existing = 'yes'; });
}
// With Preview in front, a first click on Code only brings it forward (the inactive window's body takes it), as for a user.
async function focusCode (page) {
    if (await page.locator('.window[data-app="code"].window-active').count()) return;
    await page.mouse.click(20, 980);
    await page.waitForFunction(() => document.querySelector('.window[data-app="code"]')?.classList.contains('window-active'));
}
const clickLink = async (page, code, id) => { await focusCode(page); await code.locator('#' + id).click(); };
const noticeText = page => page.locator('.window[data-app="code"] .ezil-code-link-notice').textContent();
const counts = async (context, page) => ({ tabs: context.pages().length, contexts: browser.contexts().length,
    previewWindows: await page.locator('.window[data-app="preview"]').count(), codeWindows: await page.locator('.window[data-app="code"]').count(),
    frames: page.frames().length });

try {
    // ── Cloudflare: raw and code-server-wrapped links show in the existing Preview ──────────────────────────────
    {
        const { context, other, page, popups, code } = await boot('route');
        await openExistingPreview(page);
        assert.deepEqual(await shown(page), { path: '/', query: '' });
        const before = await counts(context, page);
        const mintsBefore = previewMints.length;

        await clickLink(page, code, 'raw');
        await waitPreview(page, '/preview/users/7');
        assert.deepEqual(await shown(page), { path: '/users/7', query: '?tab=a' });
        assert.equal(await previewFrame(page).locator('#hash').textContent(), '#top');
        assert.equal(await page.locator('.window[data-app="preview"] .window-app-iframe').getAttribute('data-existing'), 'yes');
        assert.equal(previewMints.length, mintsBefore + 1, 'one fresh owner-checked mint for the link');
        assert.deepEqual(previewMints.slice(-1), [computerId]);
        pass('raw http://localhost:3002/users/7?tab=a#top shows in the same existing Preview window with path, query and fragment');

        await page.waitForTimeout(450);
        await clickLink(page, code, 'wrapped');
        await waitPreview(page, '/preview/items');
        assert.deepEqual(await shown(page), { path: '/items', query: '?x=1' });
        assert.equal(await previewFrame(page).locator('#hash').textContent(), '#frag');
        assert.equal(await page.locator('.window[data-app="preview"] .window-app-iframe').getAttribute('data-existing'), 'yes');
        pass('code-server-wrapped <code origin>/proxy/3002/items?x=1#frag shows in the same Preview as localhost:3002');

        await page.waitForTimeout(1500); // let Preview's own frame confirmation settle before measuring "untouched"
        const settled = previewFrame(page).url();
        const hits = previewHits.length;
        for (const [id, reason] of [['reserved', 'reserved_port'], ['otherport', 'port_not_previewable'], ['credential', 'malformed'], ['badproxy', 'malformed']]) {
            await page.waitForTimeout(450);
            await clickLink(page, code, id);
            await page.waitForFunction(text => document.querySelector('.window[data-app="code"] .ezil-code-link-notice')?.textContent === text, LINK_NOTICE[reason]);
        }
        assert.equal(previewFrame(page).url(), settled);
        assert.equal(previewHits.length, hits);
        pass('reserved port, another localhost port, a credential and a malformed proxy port: typed notices, Preview untouched');

        assert.deepEqual(await counts(context, page), before);
        assert.deepEqual(popups, []);
        assert.equal(other.url(), shellOrigin + '/other');
        assert.equal(await other.inputValue('#draft'), 'unsaved words');
        assert.equal(await code.locator('#raw').evaluate(() => window.__opened), null);
        assert.ok(confirmed.some(u => u.includes('path=%2Fusers%2F7')), 'Preview asked the server to confirm the link frame');
        pass(`no popup or external tab, no new tab, window or frame (${JSON.stringify(before)}); the other tab keeps its URL and draft`);
        await context.close();
    }

    // ── Ownership: the mint for the link is refused by the server (not this caller's computer) ───────────────
    {
        const { context, other, page, popups, code } = await boot('route');
        await openExistingPreview(page);
        const before = await counts(context, page);
        const hits = previewHits.length, mints = previewMints.length;
        revoked = true;
        await clickLink(page, code, 'raw');
        for (let i = 0; i < 50 && previewMints.length === mints; i++) await page.waitForTimeout(100);
        await page.waitForTimeout(1000);
        assert.deepEqual(previewMints.slice(mints), [computerId], 'the link asked for exactly one owner-checked mint');
        assert.ok(!previewHits.slice(hits).some(p => p.startsWith('/preview')), 'nothing was requested from the dev app');
        assert.ok(!page.frames().some(f => f.url().includes('/preview/users/7')));
        assert.deepEqual(await counts(context, page), before);
        assert.deepEqual(popups, []);
        assert.equal(await other.inputValue('#draft'), 'unsaved words');
        revoked = false;
        pass('a link whose owner-checked mint is refused (NOT_FOUND) navigates nothing and opens no tab');
        await context.close();
    }

    // ── AWS: the same clicks are consumed with a visible unsupported notice; nothing navigates or opens ───────
    {
        const { context, other, page, popups, code } = await boot('refuse');
        await openExistingPreview(page);
        const before = await counts(context, page);
        const at = previewFrame(page).url();
        const mints = previewMints.length, hits = previewHits.length;
        await clickLink(page, code, 'raw');
        await page.waitForFunction(text => document.querySelector('.window[data-app="code"] .ezil-code-link-notice')?.textContent === text, LINK_NOTICE.unsupported_provider);
        await page.waitForTimeout(450);
        await page.locator('.window[data-app="code"] .ezil-code-link-notice').evaluate(el => { el.textContent = ''; });
        await clickLink(page, code, 'wrapped');
        await page.waitForFunction(text => document.querySelector('.window[data-app="code"] .ezil-code-link-notice')?.textContent === text, LINK_NOTICE.unsupported_provider);
        await page.waitForTimeout(300);
        assert.equal(previewFrame(page).url(), at);
        assert.equal(previewMints.length, mints);
        assert.equal(previewHits.length, hits);
        assert.deepEqual(await counts(context, page), before);
        assert.deepEqual(popups, []);
        assert.equal(await code.locator('#raw').evaluate(() => window.__opened), null);
        assert.equal(await other.inputValue('#draft'), 'unsaved words');
        pass('AWS (refusal-only bridge): raw and wrapped clicks show "' + await noticeText(page) + '", no mint, no navigation, no tab');
        await context.close();
    }
    console.log(`code-link-preview-browser-test: ${passed} checks passed`);
} finally {
    await browser.close();
    await Promise.all([shell, editor, preview].map(s => new Promise(r => s.close(r))));
}
