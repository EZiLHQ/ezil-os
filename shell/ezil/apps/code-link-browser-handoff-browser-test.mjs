// Real built shell + real Chromium: a localhost link the user clicks in Code opens in THIS computer's Browser app.
// Two local origins as in production: the OS shell (the built bundle, its /api/shell routes answered here, the Browser's
// stream a fixture page) and the Code editor (a workbench document carrying the actual link bridge from
// worker/src/code-link-bridge.ts under a nonce CSP, `route` as preview-bridge.ts injects it on Cloudflare; its buttons
// call `window.open(url, '_blank', 'noopener')` as VS Code's opener does). Every request the browser makes is routed:
// those two loopback origins pass, `/api/shell/focus` is answered by the route itself, and everything else is aborted,
// so no real network, auth, computer, provider or credential is ever reached.
// Run: env EZIL_SHELL_OUT_DIR=<built shell> node shell/ezil/apps/code-link-browser-handoff-browser-test.mjs
// Exits 2 (skip) when Playwright or the built bundle is missing, never 0.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(path.join(process.env.PLAYWRIGHT_REQUIRE_DIR || '/opt/ezil-testkit', 'noop.js'));
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.log('SKIP playwright not resolvable'); process.exit(2); }
const { LINK_NOTICE } = await import('./loopback-link.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const assets = process.env.EZIL_SHELL_OUT_DIR || path.join(root, 'app/public/os');
for (const f of ['bundle.min.js', 'bundle.min.css', 'icons.js']) {
    if (!existsSync(path.join(assets, f))) { console.log(`SKIP missing ${f} in ${assets}`); process.exit(2); }
}
const computerId = '11111111-1111-4111-8111-111111111111';
const otherComputerId = '22222222-2222-4222-8222-222222222222';
const NONCE = 'fixtureNonce1234';
const focusCalls = [];
let focusReply = { ok: true, app: 'chromium', correlationId: 'fixture' };
let editorLoads = 0;

// The Browser's stream: reports decoded frames so its window goes live, as code-full-view-browser-test.mjs does.
const streamPage = '<!doctype html><html><body style="margin:0;background:#14484c"><script>let n=0;setInterval(()=>{n++;'
    + 'parent.postMessage({source:"ezil-mobile",type:"stream_vitals",attempt:new URL(location.href).searchParams.get("ezilAttempt"),'
    + 'vitals:{connectionState:"connected",framesDecoded:n,bytesReceived:n*100,width:1280,height:720}},location.origin)},100)</script></body></html>';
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
    if (url.pathname === '/api/shell/desktop') {
        if (url.searchParams.get('confirm') === 'frame') { json({ ok: true, confirmed: true, status: 200 }); return; }
        if (url.searchParams.get('confirm') === 'display') { json({ ok: true, display: 'live' }); return; }
        json(req.method === 'POST' ? { ok: true, guacamoleUrl: `${shellOrigin}/frame?desktop=1`, frame: { confirmed: true } } : { ok: true, guacamoleRunning: true });
        return;
    }
    if (url.pathname.startsWith('/api/')) { json({ ok: true }); return; }
    if (url.pathname === '/frame') { res.setHeader('content-type', 'text/html'); res.end(streamPage); return; }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/os/bundle.min.css"></head><body><div id="ezil-os-root"></div><script src="/os/icons.js"></script><script src="/os/bundle.min.js"></script></body></html>');
});

const LINKS = {
    raw: 'http://localhost:3000/a?b=1#c',
    // An ordinary dev-server port (Vite preview), raw: no proxy config in the editor.
    raw4173: 'http://localhost:4173/',
    wrapped: '__CODE__/proxy/3000/items?x=1#frag',
    reserved: 'http://localhost:9222/json',
    external: 'https://example.com/docs',
    otherproxy: 'http://other-host.fixture.test/proxy/3000/',
};
const workbenchPage = `<!doctype html><html><head><meta charset="utf-8"><script nonce="${NONCE}">window.__workbench=1</script></head><body>`
    // Top of the editor: a windowed Code restored over a full-bleed Browser has its frame overhang the window's foot
    // by the head's height (measured: frame 680px in a 680px window, before any link is clicked), so a control drawn
    // there is under the Browser. That shell geometry is outside this test.
    + '<input id="draft" aria-label="unsaved buffer"><div style="margin:8px">'
    + Object.entries(LINKS).map(([id, url]) => `<button id="${id}" data-url="${url}">${id}</button>`).join('')
    + '</div>'
    + `<script nonce="${NONCE}">for (const b of document.querySelectorAll("button")) b.addEventListener("click", () => {`
    + 'window.__opened = window.open(b.dataset.url.replace("__CODE__", location.origin), "_blank", "noopener"); });</script></body></html>';
let workbench = '';
/** Requests for code-server's own port proxy (path and query, as the editor origin received them). */
const proxyRequests = [];
const editor = createServer((req, res) => {
    const url = new URL(req.url, editorOrigin);
    if (url.pathname === '/preview-bootstrap') { res.writeHead(302, { location: '/?folder=/workspace' }); res.end(); return; }
    // The app behind code-server's /proxy/3000/, as the fallback tab loads it: an inert page (a zero-byte 404 would leave
    // the tab on Chromium's error page, not at this address).
    if (url.pathname === '/proxy/3000/a') {
        proxyRequests.push(req.url);
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Proxied app</title><p>fixture app</p>'); return;
    }
    if (url.pathname === '/') {
        editorLoads++;
        res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': `script-src 'nonce-${NONCE}'` });
        res.end(workbench); return;
    }
    res.writeHead(404); res.end();
});
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', r));
await listen(shell); await listen(editor);
const shellOrigin = `http://127.0.0.1:${shell.address().port}`;
const editorOrigin = `http://127.0.0.1:${editor.address().port}`;
{
    const script = `import { injectCodeLinkBridge } from ${JSON.stringify(path.join(root, 'worker/src/code-link-bridge.ts'))};`
        + `process.stdout.write(injectCodeLinkBridge(${JSON.stringify(workbenchPage)}, [${JSON.stringify(shellOrigin)}]));`;
    workbench = execFileSync(process.env.EZIL_BUN ?? 'bun', ['-e', script], { encoding: 'utf8' });
    // One bridge for both providers: the injected script is the real one, and it has no refusal-only mode left.
    assert.ok(workbench.includes('data-ezil-link-bridge="1"') && ! /refuse/.test(workbench), 'the actual bridge is injected');
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const CODE = '.window[data-app="code"]';
const BROWSER = '.window[data-app="desktop"]';

/** `popupBlocked`: the shell document's own window.open answers null, as a browser blocking the popup does. */
async function boot ({ popupBlocked = false } = {}) {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    if (popupBlocked) await context.addInitScript(shellOrigin => {
        if (location.origin === shellOrigin && window === window.top) window.open = () => null;
    }, shellOrigin);
    const blocked = [];
    const newPages = [];
    await context.route('**/*', route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === shellOrigin && url.pathname === '/api/shell/focus') {
            focusCalls.push(request.postDataJSON());
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(focusReply) });
        }
        if (url.origin === shellOrigin || url.origin === editorOrigin) return route.continue();
        blocked.push(url.href);
        return route.abort('blockedbyclient');
    });
    await context.addInitScript(({ computerId }) => {
        window.__EZIL_BOOT__ = { user: { id: '33333333-3333-4333-8333-333333333333', email: 'fixture@example.test' },
            computer: { id: computerId, name: 'Fixture computer', slot: 1 }, apps: [{ id: 'desktop' }],
            desktopState: { provider: 'cloudflare-guacamole', configured: true, hasHmacSecret: true, status: 'idle',
                endpoints: { session: '/api/shell/session', desktop: '/api/shell/desktop', focus: '/api/shell/focus' },
                ui: { floatingControls: false, feedbackScreenshots: false } } };
        history.replaceState({ ...history.state, __NA: true }, '', location.href);
    }, { computerId });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    context.on('page', p => newPages.push(p));
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${shellOrigin}/app/code?computer=${computerId}`);
    const code = page.frameLocator(`${CODE} .window-app-iframe`);
    await code.locator('#raw').waitFor({ state: 'visible' });
    await page.waitForFunction(sel => document.querySelector(`${sel} .ezil-app-spinner`)?.hidden === true, CODE);
    // The bridge has answered the shell's hello once the frame has loaded; give the round trip a beat.
    await page.waitForTimeout(300);
    return { context, page, code, blocked, newPages, errors };
}
const minimized = (page, sel) => page.evaluate(s => ['1', 'true'].includes(document.querySelector(s)?.getAttribute('data-is_minimized')), sel);
const waitMinimized = (page, sel, want) => page.waitForFunction(({ s, want }) =>
    ['1', 'true'].includes(document.querySelector(s)?.getAttribute('data-is_minimized')) === want, { s: sel, want });
async function focusCode (page) {
    if (await page.locator(`${CODE}.window-active`).count()) return;
    await page.evaluate(sel => window.$(sel).focusWindow(), CODE);
    await page.waitForFunction(sel => document.querySelector(sel)?.classList.contains('window-active'), CODE);
}
/** Back from the taskbar, as the dock does: the registry's single-instance launch of Code. */
async function restoreCode (page, view) {
    await page.evaluate(async (view) => {
        const p = window.__EZIL_BOOT__;
        await window.ezil.registry.launch('code', { payload: p, computer: p.computer, desktopState: p.desktopState, ...(view ? { view } : {}) });
    }, view);
    await waitMinimized(page, CODE, false);
    await page.waitForTimeout(450); // the restore's own geometry settle, and the receiver's rate gap
    await focusCode(page);
}
const clickLink = async (page, code, id) => { await focusCode(page); await code.locator('#' + id).click(); };
const waitNotice = (page, reason) => page.waitForFunction(({ sel, text }) =>
    document.querySelector(`${sel} .ezil-code-link-notice`)?.textContent === text
    && !document.querySelector(`${sel} .ezil-code-link-notice`).hidden, { sel: CODE, text: LINK_NOTICE[reason] });
/** Code's frame, its src, its document and an unsaved value, read for "nothing about Code changed". */
const codeState = page => page.evaluate(sel => {
    const frame = document.querySelector(`${sel} .window-app-iframe`);
    return { marker: frame.dataset.fixtureMarker ?? null, src: frame.getAttribute('src'),
        sameDocument: window.__codeDoc === frame.contentDocument, windows: document.querySelectorAll(sel).length };
}, CODE);
async function markCode (page, code) {
    await code.locator('#draft').fill('unsaved words');
    await page.evaluate(sel => {
        const frame = document.querySelector(`${sel} .window-app-iframe`);
        frame.dataset.fixtureMarker = 'same-node';
        window.__codeDoc = frame.contentDocument;
    }, CODE);
    return codeState(page);
}

try {
    for (const view of ['full', 'window']) {
        // ── Accepted links: focus for THIS computer, Browser opens, Code minimised and intact ───────────────────────
        const { context, page, code, blocked, newPages, errors } = await boot();
        if (view === 'window') await restoreCode(page, 'window');
        assert.equal(await page.locator(`${CODE}.ezil-fullbleed`).count(), view === 'full' ? 1 : 0, `Code is in ${view} view`);
        const before = await markCode(page, code);
        assert.equal(await page.locator(BROWSER).count(), 0, 'no Browser window before the click');
        const loads = editorLoads;
        const focusBefore = focusCalls.length;

        await clickLink(page, code, 'raw');
        await page.waitForSelector(BROWSER);
        await waitMinimized(page, CODE, true);
        await page.waitForFunction(sel => document.querySelector(sel)?.classList.contains('window-active'), BROWSER);
        assert.deepEqual(focusCalls.slice(focusBefore), [{ computerId, app: 'chromium', url: LINKS.raw }]);
        assert.equal(await page.locator(BROWSER).getAttribute('data-ezil-computer-id'), computerId);
        assert.equal(await minimized(page, BROWSER), false);
        assert.deepEqual(await codeState(page), before, 'the same Code iframe node, src and document');
        assert.equal(editorLoads, loads, 'the editor document was not reloaded');
        assert.equal(await code.locator('#draft').inputValue(), 'unsaved words');
        assert.equal(await code.locator('#raw').evaluate(() => window.__opened), null, 'the bridge consumed window.open');
        pass(`[${view}] raw ${LINKS.raw}: one focus {computerId, chromium, url}; Browser open + active for the same computer; Code minimised, same frame, unsaved value kept`);

        await restoreCode(page);
        await clickLink(page, code, 'wrapped');
        await waitMinimized(page, CODE, true);
        assert.deepEqual(focusCalls.slice(focusBefore + 1), [{ computerId, app: 'chromium', url: 'http://localhost:3000/items?x=1#frag' }]);
        assert.equal(await page.locator(BROWSER).count(), 1, 'the single Browser window, raised again');
        assert.equal(await page.locator(BROWSER).getAttribute('data-ezil-computer-id'), computerId);
        assert.deepEqual(await codeState(page), before);
        assert.equal(editorLoads, loads);
        assert.equal(await code.locator('#draft').inputValue(), 'unsaved words');
        pass(`[${view}] code-server-wrapped <code origin>/proxy/3000/items?x=1#frag hands localhost:3000 with path, query and fragment to the same Browser`);

        await restoreCode(page);
        await clickLink(page, code, 'raw4173');
        await waitMinimized(page, CODE, true);
        assert.deepEqual(focusCalls.slice(focusBefore + 2), [{ computerId, app: 'chromium', url: LINKS.raw4173 }]);
        assert.equal(await page.locator(BROWSER).count(), 1, 'the single Browser window, raised again');
        assert.equal(await page.locator(BROWSER).getAttribute('data-ezil-computer-id'), computerId);
        assert.deepEqual(await codeState(page), before);
        assert.equal(editorLoads, loads);
        assert.equal(await code.locator('#draft').inputValue(), 'unsaved words');
        pass(`[${view}] raw ${LINKS.raw4173} (an ordinary dev port, no proxy config): one focus with that url, the same Browser, Code minimised and intact`);

        await restoreCode(page);
        const focusMid = focusCalls.length;
        await clickLink(page, code, 'reserved');
        await waitNotice(page, 'reserved_port');
        assert.equal(await minimized(page, CODE), false);
        assert.equal(focusCalls.length, focusMid, 'a reserved port never reaches focus');
        pass(`[${view}] reserved port: "${LINK_NOTICE.reserved_port}", no focus call, Code stays`);
        assert.deepEqual(newPages, [], 'no popup, tab or window for a routed or refused link');
        assert.deepEqual(blocked, [], 'nothing left the two fixture origins');

        // ── Not routed: external sites and another host's /proxy/3000 keep the native opener ────────────────────────
        for (const id of ['external', 'otherproxy']) {
            await page.waitForTimeout(450);
            const pagesBefore = newPages.length;
            await clickLink(page, code, id);
            for (let i = 0; i < 50 && newPages.length === pagesBefore; i++) await page.waitForTimeout(100);
            assert.equal(newPages.length, pagesBefore + 1, `${id}: the native window.open ran (one new page)`);
            const popup = newPages.at(-1);
            for (let i = 0; i < 50 && !blocked.includes(LINKS[id]); i++) await page.waitForTimeout(100);
            assert.ok(blocked.includes(LINKS[id]), `${id}: its navigation was the native one (aborted by the fixture route)`);
            await popup.close();
            assert.equal(focusCalls.length, focusMid, `${id}: no focus call`);
            assert.equal(await minimized(page, CODE), false);
        }
        pass(`[${view}] https://example.com/docs and another host's /proxy/3000/ keep the native opener: no focus, no hand-off`);
        assert.deepEqual(errors, []);
        await context.close();
    }

    // ── Refused by the server: focus_unsupported opens Code's own /proxy/<port>/ tab, as before the bridge ──────────
    {
        const { context, page, code, blocked, newPages, errors } = await boot();
        const before = await markCode(page, code);
        focusReply = { ok: false, app: 'chromium', error: 'focus_unsupported', correlationId: 'fixture' };
        const focusBefore = focusCalls.length, proxyBefore = proxyRequests.length;
        await clickLink(page, code, 'raw');
        for (let i = 0; i < 50 && newPages.length === 0; i++) await page.waitForTimeout(100);
        assert.equal(newPages.length, 1, 'one new tab');
        const tab = newPages[0];
        await tab.waitForLoadState('load');
        assert.equal(tab.url(), `${editorOrigin}/proxy/3000/a?b=1#c`, 'Code\'s proxy address: the link\'s port, path, query and fragment');
        assert.deepEqual(proxyRequests.slice(proxyBefore), ['/proxy/3000/a?b=1'], 'the editor origin served that path and query once');
        assert.equal(await tab.evaluate(() => window.opener), null, 'the tab has no opener');
        await page.waitForTimeout(500);
        assert.deepEqual(focusCalls.slice(focusBefore), [{ computerId, app: 'chromium', url: LINKS.raw }], 'one focus, for this computer and link');
        assert.equal(await page.locator(BROWSER).count(), 0, 'no Browser window opened');
        assert.equal(await minimized(page, CODE), false);
        assert.deepEqual(await codeState(page), before);
        assert.equal(await code.locator('#draft').inputValue(), 'unsaved words');
        assert.equal(await page.locator(`${CODE} .ezil-code-link-notice:not([hidden])`).count(), 0, 'no notice when the tab opened');
        assert.equal(newPages.length, 1);
        assert.deepEqual(blocked, []);
        assert.deepEqual(errors, []);
        focusReply = { ok: true, app: 'chromium', correlationId: 'fixture' };
        pass(`focus_unsupported: one tab at <code origin>/proxy/3000/a?b=1#c with no opener, one focus, no Browser, Code unchanged, no notice`);
        await context.close();
    }

    // ── focus_unsupported with the popup blocked: the notice says so, Code stays in front, nothing opens ───────────
    {
        const { context, page, code, blocked, newPages, errors } = await boot({ popupBlocked: true });
        const before = await markCode(page, code);
        focusReply = { ok: false, app: 'chromium', error: 'focus_unsupported', correlationId: 'fixture' };
        const focusBefore = focusCalls.length, proxyBefore = proxyRequests.length;
        await clickLink(page, code, 'raw');
        await waitNotice(page, 'unsupported_provider');
        await page.waitForTimeout(500);
        assert.deepEqual(focusCalls.slice(focusBefore), [{ computerId, app: 'chromium', url: LINKS.raw }]);
        assert.equal(await page.locator(BROWSER).count(), 0, 'no Browser window opened');
        assert.equal(await minimized(page, CODE), false);
        assert.equal(await page.locator(`${CODE}.window-active`).count(), 1, 'Code stays in front');
        assert.equal(await page.locator(`${CODE} .ezil-code-link-notice`).getAttribute('role'), 'status');
        assert.deepEqual(await codeState(page), before);
        assert.deepEqual(newPages, []);
        assert.deepEqual(proxyRequests.slice(proxyBefore), [], 'no proxy request');
        assert.deepEqual(blocked, []);
        assert.deepEqual(errors, []);
        focusReply = { ok: true, app: 'chromium', correlationId: 'fixture' };
        pass(`focus_unsupported, popup blocked: "${LINK_NOTICE.unsupported_provider}" (role=status), Code in front, no Browser, no tab`);
        await context.close();
    }

    // ── Wrong computer: an open Browser for another computer is never retargeted ──────────────────────────────────
    {
        const { context, page, code, blocked, newPages } = await boot();
        await page.evaluate(async other => {
            const p = window.__EZIL_BOOT__;
            await window.ezil.registry.launch('desktop', { payload: p, computer: { id: other, name: 'Other', slot: 2 }, desktopState: p.desktopState });
        }, otherComputerId);
        await page.waitForSelector(BROWSER);
        await restoreCode(page);
        const focusBefore = focusCalls.length;
        await clickLink(page, code, 'raw');
        await waitNotice(page, 'wrong_computer');
        await page.waitForTimeout(500);
        assert.equal(focusCalls.length, focusBefore, 'no focus call for a link the open Browser cannot show');
        assert.equal(await page.locator(BROWSER).getAttribute('data-ezil-computer-id'), otherComputerId);
        assert.equal(await minimized(page, CODE), false);
        assert.deepEqual(newPages, []);
        assert.deepEqual(blocked, []);
        pass(`wrong computer: "${LINK_NOTICE.wrong_computer}", no focus, the other computer's Browser untouched, Code stays`);
        await context.close();
    }
    console.log(`code-link-browser-handoff-browser-test: ${passed} checks passed`);
} finally {
    await browser.close();
    await Promise.all([shell, editor].map(s => new Promise(r => s.close(r))));
}
