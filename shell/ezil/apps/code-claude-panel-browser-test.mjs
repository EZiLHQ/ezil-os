// code-claude-panel-browser-test.mjs — EZiL-authored. Layout of "Open Claude Code with EZiL" in a real browser
// (jsdom has no layout; code-test.mjs section 5b-claude proves the wiring):
//   * windowed: the head's button is on screen, inside the head, clear of the traffic lights and the title;
//   * its answer is a notice inside the window body, clear of the right half (the Claude Code panel's side);
//   * full view: the drawer's tray shows the action whole (the tray width follows the button count);
//   * without the published route there is neither.
// Run: PLAYWRIGHT_REQUIRE_DIR=/path/to/node_modules node shell/ezil/apps/code-claude-panel-browser-test.mjs
//      (after shell/build-shell.sh; EZIL_SHOTS_DIR=<dir> also writes screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OS = process.env.EZIL_SHELL_OUT_DIR || process.env.EZIL_OS_DIR || path.resolve(here, '../../../app/public/os');
for ( const f of ['icons.js', 'bundle.min.js', 'bundle.min.css'] ) {
    if ( ! fs.existsSync(path.join(OS, f)) ) {
        console.error(`SKIP: missing ${path.join(OS, f)} — run shell/build-shell.sh first (or set EZIL_SHELL_OUT_DIR).`);
        process.exit(2);
    }
}
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
    if ( process.env.PLAYWRIGHT_REQUIRE_DIR ) {
        const external = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT_REQUIRE_DIR), 'probe.cjs'));
        try { ({ chromium } = external('playwright')); } catch { /* Explicit skip below. */ }
    }
}
if ( ! chromium ) {
    console.error('SKIP: installed Playwright is unavailable; a DOM simulation cannot measure layout.');
    process.exit(2);
}

const icons = fs.readFileSync(path.join(OS, 'icons.js'), 'utf8');
const bundle = fs.readFileSync(path.join(OS, 'bundle.min.js'), 'utf8');
const css = fs.readFileSync(path.join(OS, 'bundle.min.css'), 'utf8');
const SHOTS = process.env.EZIL_SHOTS_DIR || null;

const origin = 'https://code-claude-panel.test';
const COMPUTER = '11111111-1111-4111-8111-111111111111';
const BASE = { session: '/api/shell/session', desktop: '/api/shell/desktop', focus: '/api/shell/focus' };
const boot = (endpoints) => ({ user: { id: '33333333-3333-4333-8333-333333333333', email: 'fixture@example.test' },
    computer: { id: COMPUTER, name: 'Computer', slot: 1, createdAt: '2026-07-31T00:00:00.000Z', lastOpenedAt: null, isNew: false },
    apps: [{ id: 'desktop', name: 'Browser', icon: 'desktop', kind: 'desktop' }],
    desktopState: { provider: 'cloudflare-guacamole', configured: true, hasHmacSecret: true, status: 'idle',
        endpoints, ui: { floatingControls: false, feedbackScreenshots: false } } });
const page_html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style></head><body><div id="ezil-os-root"><div id="ezil-os-root-inner"></div></div></body></html>`;
const editor_html = `<!doctype html><html><head><style>html,body{margin:0;background:#1e1e1e;color:#d4d4d4;font:13px/18px monospace}
</style></head><body><div id="row1">1  const panel = 'right side';</div></body></html>`;
const CODE = '.window[data-app="code"]';

const checks = [];
const push = (name, pass, detail = '') => {
    checks.push({ name, pass: !! pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass || ! detail ? '' : `  [${detail}]`}`);
    return !! pass;
};
const inside = (a, b) => a && b && a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.w <= b.x + b.w + 0.5 && a.y + a.h <= b.y + b.h + 0.5;
const apart = (a, b) => ! a || ! b || a.x + a.w <= b.x + 0.5 || b.x + b.w <= a.x + 0.5 || a.y + a.h <= b.y + 0.5 || b.y + b.h <= a.y + 0.5;

const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });

async function open ({ width, height, coarse = false, endpoints }) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: coarse, isMobile: coarse });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    const posts = [];
    page.on('pageerror', e => errors.push(e.message));
    await context.route('**/*', route => {
        const request = route.request();
        const url = new URL(request.url());
        const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if ( url.origin !== origin ) return route.abort('blockedbyclient');
        if ( url.pathname === '/os' ) return route.fulfill({ contentType: 'text/html', body: page_html });
        if ( url.pathname === '/editor' ) return route.fulfill({ contentType: 'text/html', body: editor_html });
        if ( url.pathname === '/api/shell/claude-panel-intent' ) {
            posts.push(request.postData());
            return json({ ok: true, operationId: '44444444-4444-4444-8444-444444444444', notAfter: Date.parse('2026-12-05T14:32:00Z') });
        }
        if ( url.pathname.startsWith('/api/') ) {
            if ( url.searchParams.get('confirm') === 'frame' ) return json({ ok: true, confirmed: true, status: 200 });
            if ( url.pathname === BASE.desktop ) return json({ ok: true, guacamoleRunning: true });
            if ( url.pathname === '/api/shell/code-preview-url' ) return json({ ok: true, codePreviewUrl: `${origin}/editor?code=1` });
            return json({ ok: true });
        }
        return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${origin}/os`);
    await page.evaluate(payload => { window.__EZIL_BOOT__ = payload; }, boot(endpoints));
    await page.addScriptTag({ content: icons });
    await page.addScriptTag({ content: bundle });
    await page.evaluate(async () => { await window.ezil.boot(); });
    await page.waitForSelector('.taskbar-item[data-app="desktop"]');
    return { context, page, errors, posts };
}

const launchCode = (page, view) => page.evaluate(async (view) => {
    const p = window.__EZIL_BOOT__;
    await window.ezil.registry.launch('code', { payload: p, computer: p.computer, desktopState: p.desktopState, ...(view ? { view } : {}) });
}, view);

const settled = async (page) => {
    await page.waitForFunction(sel => !! document.querySelector(`${sel} .window-app-iframe`)?.contentDocument?.querySelector('#row1'), CODE);
    await page.waitForFunction(sel => { const w = document.querySelector(sel); return w && ! window.$(w).is(':animated') && w.getAnimations().length === 0; }, CODE);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
};

const boxes = page => page.evaluate(sel => {
    const box = el => { if ( ! el ) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    const w = document.querySelector(sel);
    const head = w.querySelector(':scope > .window-head');
    const btn = head?.querySelector('.ezil-code-claude-panel-btn');
    const lights = [...(head?.querySelectorAll(':scope > .window-action-btn') ?? [])].filter(el => el.offsetParent !== null).map(box);
    const title = head?.querySelector('.window-head-title');
    return { window: box(w), head: box(head), btn: box(btn), lights, title: box(title), titleText: title?.textContent ?? '',
        titleClipped: title ? title.scrollWidth > title.clientWidth + 1 : false, body: box(w.querySelector('.window-body')),
        notice: box(w.querySelector('.ezil-code-claude-panel-notice')),
        viewport: { x: 0, y: 0, w: innerWidth, h: innerHeight } };
}, CODE);

const shot = async (page, name) => { if ( SHOTS ) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

// ── windowed, desktop sizes ─────────────────────────────────────────────────
for ( const vp of [{ width: 1440, height: 900 }, { width: 1024, height: 700 }] ) {
    const { context, page, errors, posts } = await open({ ...vp, endpoints: { ...BASE, claudePanelIntent: '/api/shell/claude-panel-intent' } });
    await launchCode(page, 'window');
    await settled(page);
    const b = await boxes(page);
    const tag = `${vp.width}x${vp.height} windowed`;
    push(`${tag}: the head button is on screen and inside the head`, inside(b.btn, b.head) && inside(b.btn, b.viewport), JSON.stringify(b.btn));
    push(`${tag}: the button is clear of the traffic lights and the title`, b.lights.length > 0 && b.lights.every(l => apart(b.btn, l))
        && apart(b.btn, b.title), JSON.stringify({ btn: b.btn, title: b.title }));
    push(`${tag}: the window title stays whole`, b.titleText === 'Code' && ! b.titleClipped, b.titleText);
    await shot(page, `claude-panel-${vp.width}-windowed`);
    await page.click(`${CODE} .ezil-code-claude-panel-btn`);
    await page.waitForSelector(`${CODE} .ezil-code-claude-panel-notice`);
    const a = await boxes(page);
    push(`${tag}: one click posts once`, posts.length === 1 && posts[0] === JSON.stringify({ computerId: COMPUTER }), JSON.stringify(posts));
    push(`${tag}: the notice sits inside the window body, on its left half`,
        inside(a.notice, a.body) && a.notice.x + a.notice.w <= a.body.x + a.body.w * 0.75, JSON.stringify(a.notice));
    await shot(page, `claude-panel-${vp.width}-notice`);
    push(`${tag}: no page errors`, errors.length === 0, errors.join(' | '));
    await context.close();
}

// ── full view: the tray carries the action whole ─────────────────────────────
for ( const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844, coarse: true }] ) {
    const { context, page, errors } = await open({ ...vp, endpoints: { ...BASE, claudePanelIntent: '/api/shell/claude-panel-intent' } });
    await launchCode(page, 'full');
    await settled(page);
    // Focus opens the tray (code-full-view-browser-test.mjs does the same); a click would also toggle it shut.
    await page.focus(`${CODE} > .ezil-app-drawer .dashboard-app-drawer-toggle`);
    await page.waitForFunction(sel => { const d = document.querySelector(`${sel} .ezil-app-drawer`);
        return d && ! d.classList.contains('collapsed') && d.getAnimations({ subtree: true }).length === 0; }, CODE);
    const t = await page.evaluate(sel => {
        const box = el => { if ( ! el ) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
        const d = document.querySelector(`${sel} .ezil-app-drawer`);
        return { clip: box(d.querySelector('.dashboard-app-drawer-clip')), btn: box(d.querySelector('.dashboard-app-drawer-claude-panel')),
            close: box(d.querySelector('.dashboard-app-drawer-close')), count: d.style.getPropertyValue('--btn-count') };
    }, CODE);
    const tag = `${vp.width}x${vp.height} full view`;
    push(`${tag}: the tray shows the action and Close whole`, inside(t.btn, t.clip) && inside(t.close, t.clip) && t.count === '4',
        JSON.stringify(t));
    await shot(page, `claude-panel-${vp.width}-tray`);
    push(`${tag}: no page errors`, errors.length === 0, errors.join(' | '));
    await context.close();
}

// ── phone, windowed: the head still fits ────────────────────────────────────
{
    const { context, page, errors } = await open({ width: 390, height: 844, coarse: true,
        endpoints: { ...BASE, claudePanelIntent: '/api/shell/claude-panel-intent' } });
    await launchCode(page, 'window');
    await settled(page);
    const b = await boxes(page);
    push('390x844 windowed: the head button is on screen, inside the head, clear of the lights',
        inside(b.btn, b.head) && inside(b.btn, b.viewport) && b.lights.every(l => apart(b.btn, l)), JSON.stringify(b));
    await shot(page, 'claude-panel-390-windowed');
    push('390x844 windowed: no page errors', errors.length === 0, errors.join(' | '));
    await context.close();
}

// ── not published: nothing drawn ─────────────────────────────────────────────
{
    const { context, page } = await open({ width: 1440, height: 900, endpoints: BASE });
    await launchCode(page, 'window');
    await settled(page);
    push('without the published route there is no head button and no tray action', await page.evaluate(sel =>
        ! document.querySelector(`${sel} .ezil-code-claude-panel-btn`) && ! document.querySelector(`${sel} .dashboard-app-drawer-claude-panel`), CODE));
    await context.close();
}

await browser.close();
const failed = checks.filter(c => ! c.pass);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
