// Real Chromium against the PRODUCTION path: the BUILT shell bundle
// (`app/public/os`, what `/os` serves — run shell/build-shell.sh first, or point
// EZIL_SHELL_OUT_DIR or EZIL_OS_DIR at a build), booted with `endpoints.feedback` published so
// boot.js mounts Feedback itself. Every request is answered by a LOCAL route
// mock: nothing reaches a network and no report is stored anywhere.
//
// Founder, 2026-10-29: no Feedback on the home screen (Settings → Feedback is
// the main entry); while an app is open, a very small icon. Proves what jsdom
// cannot, at a fine-pointer desktop and a coarse-pointer phone:
//   - the empty desktop shows no Feedback control;
//   - the Browser (opened from the dock, full-bleed) and Settings each show ONE
//     icon-only "Send feedback" button: a 20px disc in a 24px target, or a
//     44px target under `pointer: coarse`; on top of the windows (hit-tested),
//     inside the full-bleed control strip, clear of the drawer and of every
//     window's traffic lights;
//   - minimising or closing the last app window hides it again;
//   - Code in full view (app-code lane A2, 2026-10-30; gate G3, 2026-10-31):
//     the icon sits in Code's own, lower strip, vertically centred, outlined,
//     clear of the notch and of the open tray's Show desktop / Restore window /
//     Close (the geometry at four sizes: code-full-view-browser-test.mjs);
//   - clicking it opens the real dialog: native <dialog> focus, the exact
//     request bytes and header, refusals, the draft, and Chromium's own offline
//     emulation followed by its `online` event.
//
// PLAYWRIGHT_REQUIRE_DIR=/path/to/existing/node_modules \
// node shell/ezil/ui/feedback-browser-test.mjs
// PLAYWRIGHT_CHROMIUM_EXECUTABLE may select an already installed Chromium.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
    console.error('SKIP: installed Playwright is unavailable; a DOM simulation cannot prove browser behaviour.');
    process.exit(2);
}

const icons = fs.readFileSync(path.join(OS, 'icons.js'), 'utf8');
const bundle = fs.readFileSync(path.join(OS, 'bundle.min.js'), 'utf8');
const snapdom = fs.readFileSync(path.join(OS, 'vendor', 'snapdom-3.3.4.mjs'), 'utf8');
const css = fs.readFileSync(path.join(OS, 'bundle.min.css'), 'utf8');

const origin = 'https://os-fixture.test';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const COMPUTER = '11111111-1111-4111-8111-111111111111';
const REPORT = '22222222-2222-4222-8222-222222222222';
const ENDPOINTS = { session: '/api/shell/session', desktop: '/api/shell/desktop', focus: '/api/shell/focus',
    feedback: '/api/shell/feedback' };
const boot = { user: { id: ACCOUNT, email: 'fixture@example.test' },
    computer: { id: COMPUTER, name: 'Computer', slot: 1, createdAt: '2026-07-31T00:00:00.000Z', lastOpenedAt: null, isNew: false },
    apps: [{ id: 'desktop', name: 'Browser', icon: 'desktop', kind: 'desktop' }],
    desktopState: { provider: 'cloudflare-guacamole', configured: true, hasHmacSecret: true, status: 'idle',
        // feedbackScreenshotsMax: the several-images mode staging advertises (app boot-payload.ts).
        endpoints: ENDPOINTS, ui: { floatingControls: false, feedbackScreenshots: false, feedbackScreenshotsMax: 5, feedbackReportBundle: true } } };
const page_html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${css}</style></head><body><div id="ezil-os-root"><div id="ezil-os-root-inner"></div></div></body></html>`;
// The streamed desktop: reports decoded frames so the window goes full-bleed.
const stream_html = `<!doctype html><html><body style="margin:0;background:#14484c"><script>
let n = 0;
setInterval(() => { n++; parent.postMessage({ source: 'ezil-mobile', type: 'stream_vitals',
    attempt: new URL(location.href).searchParams.get('ezilAttempt'),
    vitals: { connectionState: 'connected', framesDecoded: n, bytesReceived: n * 100, width: 1280, height: 720 } }, location.origin); }, 100);
</script></body></html>`;

const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
let checks = 0;
async function check (label, run) { await run(); checks++; console.log(`PASS ${label}`); }
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

try {
    for ( const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] ) {
        const touch = viewport.width < 500;
        const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        const posts = [];
        // Upload-first: each staged image PUT, and the order of every feedback write on the wire.
        const puts = [];
        const wire = [];
        // Playwright still fulfils routed requests under setOffline, so the
        // mock fails them exactly as Chromium does offline. navigator.onLine
        // and the `online` event remain Chromium's own.
        let offline = false;
        let offlineAttempts = 0;
        let reply = () => ({ status: 201, body: { id: REPORT, createdAt: '2026-10-28T12:00:00.000Z', screenshotAccepted: false } });
        await context.route('**/*', route => {
            const request = route.request();
            const url = new URL(request.url());
            const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
            if ( url.origin !== origin ) return route.abort('blockedbyclient');
            if ( url.pathname === '/os' ) return route.fulfill({ contentType: 'text/html', body: page_html });
            if ( url.pathname === '/frame' ) return route.fulfill({ contentType: 'text/html', body: stream_html });
            // The window snapshot library the shell loads on first capture (build-shell.sh copies it to /os/vendor/).
            if ( url.pathname === '/os/vendor/snapdom-3.3.4.mjs' ) return route.fulfill({ contentType: 'text/javascript', body: snapdom });
            if ( url.pathname === '/api/shell/feedback' ) {
                if ( request.method() === 'PUT' ) {
                    const sha256 = createHash('sha256').update(request.postDataBuffer() ?? Buffer.alloc(0)).digest('hex');
                    wire.push('PUT');
                    puts.push({ crid: url.searchParams.get('crid'), sha256, contentType: request.headers()['content-type'],
                        account: request.headers()['x-ezil-feedback-account'] });
                    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ sha256, finalized: false }) });
                }
                if ( request.method() === 'POST' ) {
                    if ( offline ) { offlineAttempts++; return route.abort('internetdisconnected'); }
                    wire.push('POST');
                    posts.push({ body: request.postData(), contentType: request.headers()['content-type'],
                        account: request.headers()['x-ezil-feedback-account'] });
                    const { status, body } = reply();
                    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body ?? {}) });
                }
                return json({ reports: [] });
            }
            if ( url.pathname.startsWith('/api/') ) {
                if ( url.searchParams.get('confirm') === 'frame' ) return json({ ok: true, confirmed: true, status: 200 });
                if ( url.searchParams.get('confirm') === 'display' ) return json({ ok: true, display: 'live' });
                if ( url.pathname === ENDPOINTS.desktop ) return json(request.method() === 'POST'
                    ? { ok: true, guacamoleUrl: `${origin}/frame?desktop=1`, frame: { confirmed: true } } : { ok: true, guacamoleRunning: true });
                // The Code window's mint (its default route; not in ENDPOINTS).
                if ( url.pathname === '/api/shell/code-preview-url' ) return json({ ok: true, codePreviewUrl: `${origin}/frame?code=1` });
                return json({ ok: true });
            }
            return route.fulfill({ status: 404, body: '' });
        });
        await page.goto(`${origin}/os`);
        await page.evaluate(payload => { window.__EZIL_BOOT__ = payload; }, boot);
        await page.addScriptTag({ content: icons });
        await page.addScriptTag({ content: bundle });
        await page.evaluate(async () => { await window.ezil.boot(); });
        const tag = `${viewport.width}px`;
        const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
        assert.equal(coarse, touch, 'the emulated pointer is the one this pass is about');
        const chip = page.locator('button.ezil-feedback-chip');
        const dialog = page.locator('dialog.ezil-feedback-dialog');
        const description = page.locator('#ezil-feedback-description');
        const status = page.locator('.ezil-feedback-result');
        // The preview renders only while it is open (the body can be large): open it, wait for the text.
        const preview = async () => {
            const box = page.locator('.ezil-feedback-preview');
            if ( ! await box.evaluate(el => el.open) ) await box.locator('summary').click();
            await page.waitForFunction(() => document.querySelector('.ezil-feedback-preview pre')?.textContent.length > 0);
            return page.locator('.ezil-feedback-preview pre').textContent();
        };
        const openByChip = async () => { await chip.click(); await dialog.waitFor({ state: 'visible' }); };
        const closeDialog = async () => { await page.locator('[data-action="cancel"]').click(); await dialog.waitFor({ state: 'detached' }); };
        const launch = id => page.evaluate(app => { window.$(`.taskbar-item[data-app="${app}"]`).trigger('click'); }, id);
        // The icon, its glyph disc, what is under its centre, and every window
        // control on screen: traffic lights (with their 6px hit pads) and the
        // full-bleed drawer with its buttons.
        const measure = () => page.evaluate(() => {
            const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
            const icon = document.querySelector('button.ezil-feedback-chip');
            const box = rect(icon);
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            const open = [...document.querySelectorAll('.window[data-app]')].filter(w => w.dataset.app
                && ! ['true', '1'].includes(w.getAttribute('data-is_minimized')) && getComputedStyle(w).display !== 'none');
            const controls = open.flatMap(w => [
                ...[...w.querySelectorAll(':scope > .window-head > .window-action-btn')].map(rect)
                    .map(r => ({ x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 })),
                ...[...w.querySelectorAll('.ezil-app-drawer, .ezil-app-drawer button')].map(rect),
                // Code's full-view strip (lane A2): no buttons since gate G3
                // moved them into the drawer's tray (counted above). Still
                // collected, so a control added to the strip is checked too.
                ...[...w.querySelectorAll(':scope > .ezil-full-view-bar button')].map(rect),
            ]).filter(r => r.width > 0 && r.height > 0);
            const strip = document.querySelector('.window.ezil-fullbleed');
            return { box, disc: rect(icon.querySelector('svg')), hitIsIcon: hit?.closest('button') === icon, controls,
                strip: strip ? Number.parseFloat(getComputedStyle(strip).getPropertyValue('--ezil-control-strip-height')) : null,
                label: icon.getAttribute('aria-label'), tooltip: icon.title, text: icon.textContent.trim() };
        });
        const assertTiny = async where => {
            await chip.waitFor({ state: 'visible' });
            const m = await measure();
            assert.equal(await chip.count(), 1, 'one icon');
            assert.deepEqual([m.label, m.tooltip, m.text], ['Send feedback', 'Send feedback', ''], 'icon only, named "Send feedback"');
            assert.ok(m.disc.width <= 20 && m.disc.height <= 20 && m.disc.width >= 16, `a small visual (${JSON.stringify(m.disc)})`);
            if ( coarse ) assert.ok(m.box.width >= 44 && m.box.height >= 44, `a 44px touch target (${JSON.stringify(m.box)})`);
            else assert.ok(m.box.width === 24 && m.box.height === 24, `a compact 24px target (${JSON.stringify(m.box)})`);
            assert.ok(m.hitIsIcon, `${where}: the icon, not the window under it, receives the click`);
            assert.ok(m.box.x + m.box.width <= viewport.width && m.box.y >= 0, 'on screen');
            const hits = m.controls.filter(r => overlaps(m.box, r));
            assert.deepEqual(hits, [], `${where}: clear of every window control`);
            return m;
        };

        await check(`${tag}: the home screen (no app window) shows no Feedback control`, async () => {
            await page.waitForSelector('.taskbar-item[data-app="desktop"]');
            await chip.waitFor({ state: 'attached' });
            assert.equal(await chip.isVisible(), false);
        });

        await check(`${tag}: the Browser, full-bleed, shows one tiny icon in the control strip, clear of the drawer`, async () => {
            await launch('desktop');
            await page.waitForSelector('.window[data-app="desktop"].ezil-fullbleed', { timeout: 30_000 });
            const open = await assertTiny('drawer open');
            assert.ok(open.strip > 0 && open.box.y + open.box.height <= open.strip, `inside the ${open.strip}px strip, not over the stream (${JSON.stringify(open.box)})`);
            await page.locator('.window[data-app="desktop"] .dashboard-app-drawer-toggle').click();
            await page.waitForFunction(() => document.querySelector('.window[data-app="desktop"] .ezil-app-drawer')?.classList.contains('collapsed'));
            await assertTiny('drawer collapsed');
            await openByChip();
            const focused = await page.evaluate(() => ({ id: document.activeElement?.id,
                text: !! document.activeElement?.matches('input, textarea, select, [contenteditable]'),
                inDialog: !! document.activeElement?.closest('dialog.ezil-feedback-dialog') }));
            // A touch device must not start in a text field (the keyboard would cover Send); a mouse keeps the description.
            if ( coarse ) assert.deepEqual([focused.text, focused.inDialog], [false, true], `focus is in the dialog on a non-text element (${JSON.stringify(focused)})`);
            else assert.equal(focused.id, 'ezil-feedback-description', 'focus moves into the dialog');
        });

        await check(`${tag}: the preview is byte-for-byte the request body; JSON content-type; 201 shows thanks`, async () => {
            assert.equal(await page.locator('button[type="submit"]').isDisabled(), false, 'a blank report is sendable: nothing is required');
            assert.equal(await page.locator('[name="category"], [name="steps"], select').count(), 0, 'one description, no questionnaire');
            assert.equal(await page.locator('input[name="diagnostics"]').isChecked(), true, 'diagnostics are selected by default');
            assert.equal(await page.locator('[data-role="server-context-note"], .ezil-feedback-details').count(), 0);
            await description.fill('[synthetic r3] browser test report');
            await page.locator('.ezil-feedback-preview summary').click();
            const shown = await preview();
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(posts.length, 1);
            assert.equal(posts[0].body, shown, 'the visible preview is exactly what was sent');
            assert.match(posts[0].contentType, /^application\/json/);
            const sent = JSON.parse(posts[0].body);
            assert.equal(sent.computerId, COMPUTER);
            assert.equal(sent.description, '[synthetic r3] browser test report');
            assert.equal(sent.category, 'bug');
            assert.ok(sent.diagnostics.session.pageAgeMs >= 0);
            assert.equal(sent.screenshot, null);
            assert.equal(sent.diagnostics.fullbleed, true, 'sent from the full-bleed desktop');
            assert.doesNotMatch(posts[0].body, /fixture@example\.test|33333333-3333/, 'no email and no account id leave the browser');
            assert.equal(await page.locator('[data-capture]').count(), 0, 'screenshots are off');
            await closeDialog();
            assert.equal(await page.evaluate(id => localStorage.getItem(`ezil:feedback:draft:v1:${id}`), ACCOUNT), null, 'a sent report leaves no draft');
            posts.length = 0;
        });

        for ( const [code, copy] of [
            [429, "You've sent several reports this hour — try again later."],
            [413, 'This report is too large. Remove a screenshot and try again.'],
            [415, 'This page could not send the report. Reload EZiL OS and try again.'],
        ] ) await check(`${tag}: ${code} keeps the text, says so and is not retried`, async () => {
            reply = () => ({ status: code, body: { error: 'x' } });
            await openByChip();
            await description.fill(`[synthetic r3] refused ${code}`);
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: copy }).waitFor();
            assert.equal(await description.inputValue(), `[synthetic r3] refused ${code}`);
            assert.equal(posts.length, 1);
            await page.evaluate(() => window.dispatchEvent(new Event('online')));
            await page.waitForTimeout(100);
            assert.equal(posts.length, 1, 'a definitive refusal is never re-sent');
            await description.fill('');
            await closeDialog();
            posts.length = 0;
        });

        await check(`${tag}: the draft survives closing the dialog (Escape) and keeps its request id`, async () => {
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: false } });
            await openByChip();
            await description.fill('[synthetic r3] half-written');
            const id = JSON.parse(await preview()).clientRequestId;
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'detached' });
            await openByChip();
            assert.equal(await description.inputValue(), '[synthetic r3] half-written');
            assert.equal(JSON.parse(await preview()).clientRequestId, id);
            assert.equal(posts.length, 0, 'nothing is sent before Submit');
        });

        await check(`${tag}: offline submit is kept, then sent exactly once on Chromium's own \`online\` event`, async () => {
            const shownId = JSON.parse(await preview()).clientRequestId;
            await page.locator('.ezil-feedback-preview summary').click();
            const shown = await preview();
            await context.setOffline(true); offline = true;
            await page.waitForFunction(() => navigator.onLine === false);
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: "You're offline" }).waitFor();
            assert.equal(posts.length, 0, 'the offline attempt was not delivered');
            assert.equal(offlineAttempts, 1);
            await closeDialog();
            await openByChip();
            assert.equal(await description.inputValue(), '[synthetic r3] half-written', 'the unsent text is still there');
            await closeDialog();
            offline = false; await context.setOffline(false);
            await page.waitForFunction(() => navigator.onLine === true);
            await page.waitForFunction(id => localStorage.getItem(`ezil:feedback:outbox:v1:${id}`) === null, ACCOUNT);
            assert.equal(posts.length, 1, 'exactly one request after reconnecting');
            assert.equal(posts[0].body, shown, 'the queued request is the previewed body, byte for byte');
            assert.equal(JSON.parse(posts[0].body).clientRequestId, shownId, 'same clientRequestId — a replay, never a duplicate');
            await page.evaluate(() => window.dispatchEvent(new Event('online')));
            await page.waitForTimeout(100);
            assert.equal(posts.length, 1);
            posts.length = 0;
        });

        await check(`${tag}: screenshot file is reviewed, redacted, cropped and sent only after Submit`, async () => {
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = true; });
            await openByChip();
            await description.fill('[synthetic] screenshot attachment');
            assert.equal(await page.locator('input[name="screenshot"]').count(), 0, 'no Screenshots checkbox: Attach images and drop are the only image selection');
            assert.equal(await page.locator('.ezil-feedback-image li').count(), 0, 'no image is selected by default');
            assert.equal(await page.locator('input[name="diagnostics"]').isChecked(), true, 'diagnostics are selected by default');
            await page.locator('input[name="diagnostics"]').uncheck();
            assert.equal(await page.locator('.ezil-feedback-image').isVisible(), false, 'no automatic capture');
            const encoded = await page.evaluate(() => {
                const c = document.createElement('canvas'); c.width = 120; c.height = 80;
                const ctx = c.getContext('2d'); ctx.fillStyle = '#3366cc'; ctx.fillRect(0, 0, 120, 80);
                return c.toDataURL('image/png').split(',')[1];
            });
            const file = page.locator('input[name="screenshotFile"]');
            await file.setInputFiles({ name: 'test-private-name.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') });
            await page.locator('.ezil-feedback-image').waitFor({ state: 'visible' });
            assert.match(await page.locator('.ezil-feedback-image li').first().innerText(), /test-private-name\.png/, 'the selected file is listed by name');
            const editor = page.getByRole('dialog', { name: 'Edit screenshot' });
            assert.equal(await editor.count(), 0, 'files attach without a compulsory editor');
            assert.equal(posts.length, 0, 'selecting an image sends nothing');
            await page.locator('[data-capture="edit"]').click();
            await editor.waitFor({ state: 'visible' });
            await editor.locator('[data-action="add"]').click();
            await editor.locator('[data-action="crop"]').click();
            await editor.locator('[data-box="crop"]').press('Shift+ArrowLeft');
            await editor.locator('[data-action="confirm"]').click();
            await editor.waitFor({ state: 'detached' });
            await page.locator('.ezil-feedback-image').waitFor({ state: 'visible' });
            const attached = JSON.parse(await preview()).screenshot;
            assert.ok(attached && ['image/webp', 'image/jpeg'].includes(attached.contentType), 'fresh raster encoding, not original PNG');
            const pixels = await page.evaluate(async image => {
                const bytes = Uint8Array.from(atob(image.dataBase64), c => c.charCodeAt(0));
                const bitmap = await createImageBitmap(new Blob([bytes], { type: image.contentType }));
                const c = document.createElement('canvas'); c.width = bitmap.width; c.height = bitmap.height;
                const ctx = c.getContext('2d'); ctx.drawImage(bitmap, 0, 0);
                const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
                const result = { width: bitmap.width, height: bitmap.height, centre: pixel(60, 40), corner: pixel(2, 2) };
                bitmap.close(); return result;
            }, attached);
            assert.deepEqual([pixels.width, pixels.height], [110, 80], 'keyboard crop changes the encoded dimensions');
            assert.ok(pixels.centre.every(v => v < 20), 'solid black redaction is baked into pixels');
            assert.ok(pixels.corner[2] > 100, 'unredacted pixels remain');
            assert.equal(posts.length, 0, 'editing an image sends nothing');
            assert.doesNotMatch(await preview(), /test-private-name/);
            const finalPreview = await preview();
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: true } });
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(posts.length, 1); assert.equal(posts[0].body, finalPreview);
            assert.equal(JSON.parse(posts[0].body).diagnostics, null);
            await closeDialog(); posts.length = 0;
            await openByChip();
            assert.equal(await page.locator('input[name="screenshot"]').count(), 0);
            assert.equal(await page.locator('.ezil-feedback-image li').count(), 0, 'every form starts with no image: the selection is not remembered');
            assert.equal(JSON.parse(await preview()).screenshot, null);
            await closeDialog();
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = false; });
        });

        await check(`${tag}: compact screenshots form fits initially without scroll or capture; blank Send works`, async () => {
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = true; });
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: true } });
            posts.length = 0; await openByChip();
            assert.equal(await page.locator('.ezil-feedback-image').isVisible(), false);
            assert.equal(await page.locator('[data-capture], .ezil-feedback-capture-options, .ezil-feedback-details').count(), 0);
            assert.equal(await page.locator('.ezil-feedback-preview').evaluate(el => el.open), false);
            assert.equal(await page.locator('input[name="screenshot"]').count(), 0);
            const fit = await page.evaluate(() => {
                const d = document.querySelector('dialog.ezil-feedback-dialog'), r = d.getBoundingClientRect();
                const send = d.querySelector('button[type="submit"]'), b = send.getBoundingClientRect();
                return { width: r.width, height: r.height, scrollHeight: d.scrollHeight, clientHeight: d.clientHeight,
                    fits: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
                    sendVisible: b.top >= r.top && b.bottom <= r.bottom && document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === send,
                    sendHeight: b.height, visibleText: d.innerText.length };
            });
            assert.equal(fit.fits, true, JSON.stringify(fit));
            assert.ok(fit.scrollHeight <= fit.clientHeight + 1, JSON.stringify(fit));
            assert.equal(fit.sendVisible, true); if (coarse) assert.ok(fit.sendHeight >= 44);
            assert.ok(fit.visibleText < 240, `compact initial copy (${fit.visibleText})`);
            console.log(`METRIC ${tag} minimal feedback ${JSON.stringify(fit)}`);
            assert.equal(posts.length, 0);
            await page.locator('button[type="submit"]').click(); await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(JSON.parse(posts[0].body).screenshot, null);
            await closeDialog(); posts.length = 0;
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = false; });
        });

        await check(`${tag}: upload-first: dropped images are PUT in preview order before the refs; a 429 pauses them without auto-retry; an account switch blocks Send`, async () => {
            await page.evaluate(() => { const ui = window.__EZIL_BOOT__.desktopState.ui; ui.feedbackScreenshots = true; ui.feedbackStagedUploads = true; });
            const outbox = `ezil:feedback:outbox:v1:${ACCOUNT}`;
            const OTHER = '44444444-4444-4444-8444-444444444444';
            posts.length = 0; puts.length = 0; wire.length = 0;
            await openByChip();
            await description.fill('[synthetic] staged upload');
            // A real Chromium file drag onto the drop zone: two distinct images.
            const dropped = await page.evaluate(async () => {
                const data = new DataTransfer();
                for ( const [i, color] of ['#cc3333', '#33cc33'].entries() ) {
                    const c = document.createElement('canvas'); c.width = 40 + i; c.height = 30;
                    const ctx = c.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, c.width, c.height);
                    const blob = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
                    data.items.add(new File([blob], `drop-private-${i}.png`, { type: 'image/png' }));
                }
                const zone = document.querySelector('.ezil-feedback-dropzone');
                for ( const type of ['dragenter', 'dragover'] ) zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
                const dragging = document.querySelector('dialog.ezil-feedback-dialog').classList.contains('ezil-feedback-dragging');
                const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
                zone.dispatchEvent(drop);
                return { dragging, prevented: drop.defaultPrevented,
                    after: document.querySelector('dialog.ezil-feedback-dialog').classList.contains('ezil-feedback-dragging') };
            });
            assert.deepEqual(dropped, { dragging: true, prevented: true, after: false }, 'a file drag is intercepted and highlighted, then cleared');
            await page.waitForFunction(() => document.querySelectorAll('[data-role="images"] > li').length === 2
                && ! document.querySelector('button[type="submit"]').disabled);
            assert.equal(posts.length + puts.length, 0, 'dropping and previewing send nothing');
            const shown = JSON.parse(await preview());
            assert.equal(shown.screenshot, null); assert.equal(shown.screenshots, undefined);
            assert.equal(shown.screenshotRefs.length, 2, 'the preview shows the refs the finalize will carry');
            assert.doesNotMatch(JSON.stringify(shown), /drop-private/);
            // A finalize refused with 429: the images were staged first, the report pauses with its raw images kept.
            reply = () => ({ status: 429, body: { error: 'rate_limited' } });
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: 'several reports' }).waitFor();
            assert.deepEqual(wire, ['PUT', 'PUT', 'POST'], 'every image is PUT before the report');
            assert.deepEqual(puts.map(p => p.sha256), shown.screenshotRefs.map(r => r.sha256), 'PUT in preview order, of exactly the previewed bytes');
            assert.ok(puts.every((p, i) => p.account === ACCOUNT && p.crid === shown.clientRequestId
                && p.contentType === shown.screenshotRefs[i].contentType), JSON.stringify(puts));
            const finalize = JSON.parse(posts[0].body);
            assert.deepEqual([finalize.clientRequestId, finalize.screenshotRefs, finalize.screenshot, finalize.screenshots],
                [shown.clientRequestId, shown.screenshotRefs, null, undefined]);
            assert.equal(posts[0].account, ACCOUNT, 'the finalize names the account it was frozen for');
            let queued = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), outbox);
            assert.equal(queued.length, 1); assert.equal(queued[0].paused, true);
            assert.equal(JSON.parse(queued[0].body).screenshots.length, 2, 'the paused entry keeps the raw images locally');
            // Paused: neither reconnecting nor a flush resends it.
            posts.length = 0; puts.length = 0; wire.length = 0;
            await page.evaluate(() => window.dispatchEvent(new Event('online'))); await page.waitForTimeout(300);
            assert.deepEqual(wire, [], 'a paused report never resends by itself');
            // Another account signs in within this page: Send is blocked, nothing is sent, nothing moves to that account.
            await page.evaluate(id => { window.__EZIL_BOOT__.user.id = id; }, OTHER);
            await description.press('End');
            await description.dispatchEvent('input');
            assert.equal(await page.locator('button[type="submit"]').isDisabled(), true, 'Send is disabled for another account');
            await page.evaluate(() => document.querySelector('dialog.ezil-feedback-dialog form').requestSubmit());
            await status.filter({ hasText: 'Your account changed' }).waitFor();
            assert.deepEqual(wire, []);
            assert.deepEqual(await page.evaluate(id => [localStorage.getItem(`ezil:feedback:outbox:v1:${id}`), localStorage.getItem(`ezil:feedback:draft:v1:${id}`)], OTHER),
                [null, null], 'no draft or outbox under the other account');
            // Back on the original account, an explicit Send re-stages and finalizes the SAME ticket.
            await page.evaluate(id => { window.__EZIL_BOOT__.user.id = id; }, ACCOUNT);
            await description.dispatchEvent('input');
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: true, screenshotCount: 2 } });
            await page.locator('button[type="submit"]').click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.deepEqual(wire, ['PUT', 'PUT', 'POST']);
            assert.equal(JSON.parse(posts[0].body).clientRequestId, shown.clientRequestId, 'the paused report keeps its ticket');
            queued = await page.evaluate(key => localStorage.getItem(key), outbox);
            assert.equal(queued, null, 'the confirmed report leaves the outbox');
            await closeDialog(); posts.length = 0; puts.length = 0; wire.length = 0;
            await page.evaluate(() => { const ui = window.__EZIL_BOOT__.desktopState.ui; ui.feedbackScreenshots = false; delete ui.feedbackStagedUploads; });
        });

        await check(`${tag}: selected files are listed with names and Remove; preview and Send carry exactly the current selection`, async () => {
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = true; });
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: true } });
            posts.length = 0; await openByChip();
            const png = async (shade) => page.evaluate(async shade => {
                const c = document.createElement('canvas'); c.width = 160; c.height = 90; const ctx = c.getContext('2d');
                ctx.fillStyle = `rgb(${shade}, 60, 200)`; ctx.fillRect(0, 0, 160, 90); return c.toDataURL('image/png').split(',')[1];
            }, shade);
            const longName = 'a-very-long-synthetic-file-name-that-must-wrap-on-a-phone-1234567890.png';
            const files = [
                { name: longName, mimeType: 'image/png', buffer: Buffer.from(await png(10), 'base64') },
                { name: 'second-synthetic.png', mimeType: 'image/png', buffer: Buffer.from(await png(120), 'base64') },
                { name: 'third-synthetic.png', mimeType: 'image/png', buffer: Buffer.from(await png(230), 'base64') },
            ];
            const rows = page.locator('.ezil-feedback-image li');
            assert.equal(await rows.count(), 0); assert.equal(JSON.parse(await preview()).screenshot, null);
            await page.locator('input[name="screenshotFile"]').setInputFiles(files);
            await page.waitForFunction(() => document.querySelectorAll('.ezil-feedback-image li').length === 3 && !document.querySelector('button[type="submit"]').disabled);
            const text = await page.locator('.ezil-feedback-image').innerText();
            for ( const name of [longName, 'second-synthetic.png', 'third-synthetic.png'] ) assert.ok(text.includes(name), `${name} is listed`);
            const shown = await page.evaluate(() => {
                const d = document.querySelector('dialog.ezil-feedback-dialog'), r = d.getBoundingClientRect();
                const removes = [...d.querySelectorAll('[data-action="remove-screenshot"]')].map(b => { const x = b.getBoundingClientRect(); return { w: x.width, h: x.height, inside: x.left >= r.left && x.right <= r.right }; });
                return { overflowX: d.scrollWidth > d.clientWidth + 1, removes, pageOverflow: document.documentElement.scrollWidth > innerWidth + 1 };
            });
            assert.equal(shown.overflowX, false, JSON.stringify(shown)); assert.equal(shown.pageOverflow, false, JSON.stringify(shown));
            assert.equal(shown.removes.length, 3); assert.ok(shown.removes.every(r => r.inside && r.h >= (coarse ? 36 : 20) && r.w >= 32), JSON.stringify(shown));
            const remove = i => touch ? rows.nth(i).locator('[data-action="remove-screenshot"]').tap() : rows.nth(i).locator('[data-action="remove-screenshot"]').click();
            await remove(0);
            assert.equal(await rows.count(), 2);
            const afterOne = JSON.parse(await preview()); assert.equal(afterOne.screenshots.length, 2, 'preview follows the removal');
            assert.doesNotMatch(await page.locator('.ezil-feedback-image').innerText(), /very-long-synthetic/);
            const send = page.locator('button[type="submit"]');
            if ( touch ) await send.tap(); else await send.click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(posts.length, 1); const sentTwo = JSON.parse(posts[0].body);
            assert.deepEqual(sentTwo.screenshots.map(i => i.dataBase64), afterOne.screenshots.map(i => i.dataBase64), 'Send carries exactly the previewed selection');
            await closeDialog(); posts.length = 0;
            // Remove every file: nothing is previewed or sent.
            await openByChip();
            await page.locator('input[name="screenshotFile"]').setInputFiles(files.slice(1));
            await page.waitForFunction(() => document.querySelectorAll('.ezil-feedback-image li').length === 2 && !document.querySelector('button[type="submit"]').disabled);
            await remove(0); await remove(0);
            assert.equal(await rows.count(), 0); assert.equal(await page.locator('.ezil-feedback-image').isVisible(), false);
            const none = JSON.parse(await preview()); assert.equal(none.screenshot, null); assert.equal(none.screenshots, undefined);
            if ( touch ) await send.tap(); else await send.click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(posts.length, 1); assert.equal(JSON.parse(posts[0].body).screenshot, null); assert.equal(JSON.parse(posts[0].body).screenshots, undefined);
            await closeDialog(); posts.length = 0;
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = false; });
        });

        await check(`${tag}: unchecking Diagnostics with no file attached sends neither: the real POST carries no diagnostics and no image`, async () => {
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = true; });
            reply = () => ({ status: 201, body: { id: REPORT, screenshotAccepted: false } });
            posts.length = 0;
            await openByChip();
            await page.locator('input[name="diagnostics"]').uncheck();
            const shown = await preview();
            assert.equal(JSON.parse(shown).diagnostics, null);
            assert.equal(JSON.parse(shown).screenshot, null);
            const send = page.locator('button[type="submit"]');
            if ( touch ) await send.tap(); else await send.click();
            await status.filter({ hasText: 'Thanks — we got it' }).waitFor();
            assert.equal(posts.length, 1);
            assert.equal(posts[0].body, shown, 'the preview is the POST body');
            const sent = JSON.parse(posts[0].body);
            assert.deepEqual([sent.diagnostics, sent.screenshot, sent.description, sent.category], [null, null, '', 'bug']);
            await closeDialog(); posts.length = 0;
            await page.evaluate(() => { window.__EZIL_BOOT__.desktopState.ui.feedbackScreenshots = false; });
        });

        await check(`${tag}: minimising the Browser (the last app window) hides the icon`, async () => {
            await page.evaluate(() => { document.querySelector('.window[data-app="desktop"]')._ezil_minimise(); });
            await chip.waitFor({ state: 'hidden' });
        });

        await check(`${tag}: Settings shows the icon again, clear of its traffic lights; closing it hides the icon`, async () => {
            await launch('settings');
            await page.waitForSelector('.window[data-app="settings"] .window-close-btn');
            await assertTiny('Settings');
            if ( ! coarse ) {
                // Maximised, the window's head runs under the icon: still clear of the lights.
                await page.locator('.window[data-app="settings"] .window-scale-btn').click();
                await page.waitForFunction(() => document.querySelector('.window[data-app="settings"]').getBoundingClientRect().y === 0);
                const m = await assertTiny('Settings maximised');
                const head = await page.locator('.window[data-app="settings"] > .window-head').boundingBox();
                assert.ok(m.box.y >= head.y && m.box.y + m.box.height <= head.y + head.height, `level with the window head (${JSON.stringify({ box: m.box, head })})`);
            }
            await page.locator('.window[data-app="settings"] > .window-head > .window-close-btn').click();
            await page.waitForSelector('.window[data-app="settings"]', { state: 'detached' });
            await chip.waitFor({ state: 'hidden' });
        });

        await check(`${tag}: Code in full view (the /app/code route) shows one tiny outlined icon centred in its strip, clear of the notch and the open tray; closing Code hides it`, async () => {
            await page.evaluate(async () => {
                const p = window.__EZIL_BOOT__;
                await window.ezil.registry.launch('code', { payload: p, computer: p.computer, desktopState: p.desktopState, view: 'full' });
            });
            await page.waitForSelector('.window[data-app="code"].ezil-fullbleed > .ezil-app-drawer', { state: 'visible' });
            const m = await assertTiny('Code full view');
            assert.ok(m.strip > 0 && m.box.y >= 0 && m.box.y + m.box.height <= m.strip, `inside the ${m.strip}px strip (${JSON.stringify(m.box)})`);
            assert.ok(Math.abs(m.disc.y + m.disc.height / 2 - m.strip / 2) <= 1, `vertically centred in the strip (${JSON.stringify({ disc: m.disc, strip: m.strip })})`);
            const look = await page.evaluate(() => {
                const icon = document.querySelector('button.ezil-feedback-chip');
                return { look: icon.dataset.look ?? null, bg: getComputedStyle(icon.querySelector('svg')).backgroundColor };
            });
            assert.deepEqual(look, { look: 'outline', bg: 'rgba(0, 0, 0, 0)' }, 'the outlined look Code\'s strip declares: a ring, no glass');
            // The window registers the registry's canonical trace; a later Settings visit must not replace it in Code's report.
            const codeTraceId = await page.evaluate(() => document.querySelector('.window[data-app="code"]').ezilFeedbackAppContext?.traceId ?? null);
            assert.match(codeTraceId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'Code registers a canonical per-window trace');
            await launch('settings');
            await page.waitForSelector('.window[data-app="settings"] .window-close-btn', { state: 'attached' });
            await page.evaluate(() => document.querySelector('.window[data-app="settings"] .window-close-btn').click());
            await page.waitForSelector('.window[data-app="settings"]', { state: 'detached' });
            posts.length = 0; puts.length = 0;
            await openByChip();
            const traced = JSON.parse(await preview());
            assert.equal(traced.diagnostics?.traceId, codeTraceId, 'Code\'s report keeps its own trace after Settings');
            assert.equal(traced.screenshot ?? null, null, 'still explicit-only: nothing captured automatically');
            await closeDialog();
            assert.equal(posts.length + puts.length, 0, 'opening and previewing send nothing');
            // The tray open: its title and actions are on screen, and none is under the icon.
            await page.locator('.window[data-app="code"] .dashboard-app-drawer-toggle').focus();
            await page.waitForFunction(() => {
                const d = document.querySelector('.window[data-app="code"] > .ezil-app-drawer');
                return ! d.classList.contains('collapsed') && d.getAnimations({ subtree: true }).length === 0;
            });
            const open = await assertTiny('Code full view, tray open');
            const tray = await page.evaluate(() => [...document.querySelectorAll('.window[data-app="code"] > .ezil-app-drawer .dashboard-app-drawer-btn')]
                .map(b => { const r = b.getBoundingClientRect(); return { label: b.getAttribute('aria-label'), x: r.x, w: r.width }; }));
            assert.deepEqual(tray.map(b => b.label), ['Show desktop', 'Restore window', 'Close'], 'the tray\'s three actions are on screen');
            assert.ok(tray.every(b => b.w > 0 && b.x + b.w <= open.box.x), `every action ends left of the icon (${JSON.stringify({ tray, icon: open.box })})`);
            assert.ok(open.controls.length >= 4, 'the tray and its actions were part of the overlap check');
            await page.locator('.window[data-app="code"] > .ezil-app-drawer .dashboard-app-drawer-close').click();
            await page.waitForSelector('.window[data-app="code"]', { state: 'detached' });
            await chip.waitFor({ state: 'hidden' });
        });

        await check(`${tag}: no page errors`, async () => {
            assert.deepEqual(errors, []);
        });
        await context.close();
    }
    console.log(`\n${checks} feedback browser checks passed (built bundle; local route mock; no network, no stored report).`);
} finally {
    await browser.close();
}
