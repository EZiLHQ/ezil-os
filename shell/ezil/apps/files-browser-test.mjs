// files-browser-test.mjs — EZiL-authored. Issue #455.
//
// REAL Chromium, because two of the claims Files makes are LAYOUT claims that
// jsdom cannot answer: a phone-width window (full-bleed, no size/date columns,
// no horizontal overflow, a touch-sized row) and a folder with 5,000 entries
// (one 200-row page paints, "Load more" appends the next page, and neither
// stalls the window).
//
// Run:  node shell/ezil/apps/files-browser-test.mjs
//       (after shell/build-shell.sh — it tests the BUILT bundle)
//
// Requires `playwright` (with Chromium) resolvable from this file or from
// $PLAYWRIGHT_REQUIRE_DIR — the same convention as the other browser suites.
// If neither resolves this exits 2 (skip), never 0.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const OS = process.env.EZIL_SHELL_OUT_DIR || path.resolve(here, '../../../app/public/os');
for (const f of ['icons.js', 'bundle.min.js', 'bundle.min.css']) {
    if (!fs.existsSync(path.join(OS, f))) {
        console.error(`missing ${path.join(OS, f)} — run shell/build-shell.sh first`);
        process.exit(2);
    }
}

let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    const dir = process.env.PLAYWRIGHT_REQUIRE_DIR;
    if (dir) {
        try {
            const req = createRequire(path.join(path.resolve(dir), 'noop.js'));
            ({ chromium } = req('playwright'));
        } catch (error) {
            console.error(`playwright not found via PLAYWRIGHT_REQUIRE_DIR=${dir}: ${error?.message ?? error}`);
        }
    }
}
if (!chromium) {
    console.error('playwright is not resolvable from this file or $PLAYWRIGHT_REQUIRE_DIR. Files\' phone-width and '
        + '5,000-entry claims are layout claims, which jsdom cannot measure. Install playwright (with Chromium) and '
        + 're-run. Skipping, not passing.');
    process.exit(2);
}

const checks = [];
const push = (name, pass, detail = '') => {
    checks.push({ name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
    return !!pass;
};

const bundle = fs.readFileSync(`${OS}/bundle.min.js`, 'utf8');
const css = fs.readFileSync(`${OS}/bundle.min.css`, 'utf8');
const HOST = 'https://ezil-files-test.invalid';
// 🔴 The viewport meta is load-bearing: without it a phone context lays out at
// 980px and the 720px container query never applies, so the "phone" context
// would test the desktop layout at a small window.
const DOC = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="desktop"></div></body></html>`;
const PAYLOAD = {
    user: { id: 'u-files-browser' },
    computer: { id: 'c-1', name: 'My computer', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null, isNew: false },
    desktopState: {},
    apps: [{ id: 'files', name: 'Files', icon: 'files', kind: 'local' }],
};

// ── the fake computer: 5,000 files at the workspace root ───────────────────
const ENTRY_COUNT = 5000;
const entries = Array.from({ length: ENTRY_COUNT }, (_, i) => ({
    name: `file-${String(i + 1).padStart(4, '0')}.txt`, kind: 'file', size: 1024 + i, mtime: 1_767_225_600,
}));
entries.push({ name: 'docs', kind: 'dir', size: 0, mtime: 1_767_225_600 });

const filesApi = (body) => {
    if (body.path === '') {
        if (body.filter) return { ok: true, path: '', entries: [], total: 0, offset: 0, scanTruncated: false, roots: { workspace: '/workspace', home: '/root' } };
        const page = entries.slice(body.offset ?? 0, (body.offset ?? 0) + (body.limit ?? 200));
        return { ok: true, path: '', entries: page, total: entries.length, offset: body.offset ?? 0, scanTruncated: false, roots: { workspace: '/workspace', home: '/root' } };
    }
    return { ok: true, path: body.path, entries: [], total: 0, offset: 0, scanTruncated: false, roots: { workspace: '/workspace', home: '/root' } };
};

async function openFiles(page) {
    page.on('pageerror', error => console.log(`  pageerror: ${error}`));
    await page.route('**/*', async route => {
        const url = route.request().url();
        // Compare the ORIGIN, never a prefix: a prefix test would also accept
        // `https://ezil-files-test.invalid.example/…` as this test's own host.
        const origin = new URL(url).origin;
        if (url === `${HOST}/os`) {
            await route.fulfill({ status: 200, contentType: 'text/html', body: DOC });
            return;
        }
        if (url.includes('/api/shell/files/')) {
            const body = JSON.parse(route.request().postData() ?? '{}');
            const op = url.slice(url.lastIndexOf('/') + 1);
            const answer = op === 'list' ? filesApi(body)
                : op === 'stat' ? { ok: true, path: body.path, kind: 'file', size: 2048, mtime: 1_767_225_600, mode: 420, symlink: false }
                    : op === 'get' ? { ok: true, path: body.path, size: 12, mtime: 1_767_225_600, offset: 0, length: 12, sha256: 'a'.repeat(64), content: btoa('hello files\n') }
                        : { ok: true };
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
            return;
        }
        if (url.includes('/api/')) {
            await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
            return;
        }
        if (origin === HOST) {
            await route.fulfill({ status: 404, body: '' });
            return;
        }
        await route.continue();
    });
    await page.goto(`${HOST}/os`, { waitUntil: 'load' });
    await page.evaluate(payload => { window.__EZIL_BOOT__ = payload; }, PAYLOAD);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(async payload => {
        await window.ezil.registry.launch('files', {
            payload,
            computer: payload.computer,
            desktopState: {},
            appName: 'Files',
        });
    }, PAYLOAD);
    await page.waitForSelector('.window[data-app="files"] .files-row', { timeout: 15_000 });
}

const browser = await chromium.launch();
try {
    // ═══════════════════════════════════════════════════════════════════════
    // 1. Desktop: 5,000 entries = one page, a Load more, and a responsive list.
    // ═══════════════════════════════════════════════════════════════════════
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktop.newPage();
    await openFiles(page);

    const windowBox = await page.locator('.window[data-app="files"]').boundingBox();
    push('a 1440x900 desktop puts the Files window fully on screen',
        !!windowBox && windowBox.x >= 0 && windowBox.y >= 0 && windowBox.x + windowBox.width <= 1440 && windowBox.y + windowBox.height <= 900,
        JSON.stringify(windowBox));

    const firstPage = await page.locator('.files-row').count();
    push('a 5,000-entry folder paints exactly one 200-row page', firstPage === 200, `${firstPage} rows`);
    // 5,000 files plus the one folder.
    push('the status says how far through the folder it is',
        /200 of 5001/.test(await page.locator('.files-status').textContent()),
        await page.locator('.files-status').textContent());

    const started = Date.now();
    await page.locator('.files-more').click();
    await page.waitForFunction(() => document.querySelectorAll('.files-row').length === 400, null, { timeout: 5000 });
    const elapsed = Date.now() - started;
    push('Load more appends the next page, and does it without stalling the window', elapsed < 2500, `${elapsed}ms`);
    push('the list scrolls instead of growing the window',
        await page.evaluate(() => {
            const list = document.querySelector('.files-list');
            const body = document.querySelector('.window[data-app="files"] .window-body');
            return list.scrollHeight > list.clientHeight && list.clientHeight <= body.clientHeight;
        }));

    // ═══════════════════════════════════════════════════════════════════════
    // 2. Phone width: full-bleed, no size/date columns, no sideways scroll, a
    //    touch-sized row, and the detail panel stacked rather than side-by-side.
    // ═══════════════════════════════════════════════════════════════════════
    const phone = await browser.newContext({
        viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    const phonePage = await phone.newPage();
    await openFiles(phonePage);

    const phoneBox = await phonePage.locator('.window[data-app="files"]').boundingBox();
    push('at 390px the window is full-bleed', !!phoneBox && phoneBox.width >= 380, JSON.stringify(phoneBox));

    const layout = await phonePage.evaluate(() => {
        const row = document.querySelector('.files-row');
        const size = row.querySelector('.files-size');
        const time = row.querySelector('.files-mtime');
        const list = document.querySelector('.files-list');
        return {
            sizeDisplay: getComputedStyle(size).display,
            timeDisplay: getComputedStyle(time).display,
            rowHeight: row.getBoundingClientRect().height,
            overflow: list.scrollWidth - list.clientWidth,
            listBottom: list.getBoundingClientRect().bottom,
        };
    });
    push('the size column is hidden at phone width', layout.sizeDisplay === 'none', layout.sizeDisplay);
    push('the modified column is hidden at phone width', layout.timeDisplay === 'none', layout.timeDisplay);
    push('a row is a touch target (at least 32px tall)', layout.rowHeight >= 32, `${layout.rowHeight}px`);
    push('the list never scrolls sideways on a phone', layout.overflow <= 1, `${layout.overflow}px overflow`);

    await phonePage.locator('.files-row').first().click();
    await phonePage.waitForSelector('.files-preview:not([hidden])');
    const stacked = await phonePage.evaluate(() => {
        const preview = document.querySelector('.files-preview').getBoundingClientRect();
        const list = document.querySelector('.files-list').getBoundingClientRect();
        return { previewTop: preview.top, listBottom: list.bottom, previewWidth: preview.width, viewport: window.innerWidth };
    });
    push('the preview stacks BELOW the list at phone width, never beside it', stacked.previewTop >= stacked.listBottom - 1,
        JSON.stringify(stacked));
    push('and it stays inside the viewport', stacked.previewWidth <= stacked.viewport, `${stacked.previewWidth}/${stacked.viewport}`);

    await phone.close();
    await desktop.close();
} finally {
    await browser.close();
}

console.log(`\n${checks.filter(check => check.pass).length}/${checks.length} checks passed`);
if (checks.some(check => !check.pass)) {
    console.log('FAILURES:');
    for (const check of checks.filter(item => !item.pass)) console.log(`  - ${check.name}${check.detail ? `  [${check.detail}]` : ''}`);
}
process.exit(checks.some(check => !check.pass) ? 1 : 0);
