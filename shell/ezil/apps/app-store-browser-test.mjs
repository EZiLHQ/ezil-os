// Real Chromium acceptance for the built bundle. Fixtures isolate the shell;
// they do not establish authentication or hosted runtime readiness.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const os = process.env.EZIL_OS_DIR || path.resolve(here, '../../../app/public/os');
let chromium;
try { ({ chromium } = await import('playwright')); } catch {
    const dir = process.env.PLAYWRIGHT_REQUIRE_DIR;
    if (dir) ({ chromium } = createRequire(path.join(path.resolve(dir), 'noop.js'))('playwright'));
}
if (!chromium || !fs.existsSync(path.join(os, 'bundle.min.js'))) {
    console.error('SKIP: install Playwright and build the shell before running this browser suite.');
    process.exit(2);
}

const assets = Object.fromEntries(['icons.js', 'bundle.min.js', 'bundle.min.css'].map(file => [file, fs.readFileSync(path.join(os, file), 'utf8')]));
const origin = 'https://ezil-store-test.invalid';
const errors = [];
let passed = 0;
let failed = 0;
const browser = await chromium.launch();

async function check (name, run) {
    try { await run(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`); }
}

async function boot ({ apps = [{ id: 'desktop' }], name = 'Test computer', width = 1280, mobile = false, configured = true, checkpointWarning = false, installed = false, statusUnavailable = false, location = '/os', provider = 'cloudflare', computers = [], providers = {}, manifestName = 'Sketch', systemDelay = 0 } = {}) {
    const page = await browser.newPage({
        viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile,
        ...(mobile ? { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1' } : {}),
    });
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    const requests = [];
    const computerId = 'store-test-computer';
    // `computer.systemInfo` is the store's source of truth for install
    // compatibility: the server refuses an install on an AWS computer, so the
    // fixture answers with a provider per computer rather than leaving it blank.
    const providerOf = id => (id === computerId ? provider : providers[id]) ?? null;
    const manifest = {
        id: 'sketch', name: manifestName, version: '1.0.0', publisher: 'Sketch authors',
        license: 'MIT', kind: 'tarball', open: { mode: 'preview', port: 3002 },
        sourceRepository: 'https://github.com/example/sketch', access: 'Reads and writes drawings.',
        installedSize: 512 * 1024,
    };
    const server = { records: installed ? [{ appId: manifest.id, version: manifest.version, manifest, state: 'installed', reviewed: true, error: null }] : [],
        error: null, hold: null, statusUnavailable };
    const ok = (route, data) => route.fulfill({ json: { result: { data: { json: data } } } });
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && ['/os', '/app/app-store'].includes(url.pathname)) {
            return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${assets['bundle.min.css']}</style></head><body><div id="ezil-os-root"></div></body></html>` });
        }
        const body = route.request().postDataJSON()?.json;
        requests.push({ path: url.pathname, method: route.request().method(), body });
        switch (url.pathname) {
            case '/api/trpc/apps.catalog': return ok(route, [manifest]);
            case '/api/trpc/apps.persistenceWarning': return ok(route, { tooLarge: checkpointWarning });
            case '/api/trpc/apps.status':
                if (server.statusUnavailable) return route.fulfill({ status: 503, json: { error: { json: { message: 'unavailable' } } } });
                return ok(route, server.records);
            case '/api/shell/system': {
                const provider = providerOf(url.searchParams.get('computerId'));
                // A real `computer.systemInfo` read takes time, and a refusal
                // can land while it is in flight — `systemDelay` reproduces
                // that ordering deterministically.
                if (systemDelay) await new Promise(resolve => setTimeout(resolve, systemDelay));
                if (!provider) return route.fulfill({ status: 404, json: { ok: false, code: 'NOT_FOUND' } });
                return route.fulfill({ json: { ok: true, info: { provider } } });
            }
            case '/api/shell/desktop':
                if (!['runtime_not_running', 'apps_workspace_not_ready'].includes(server.error)) break;
                server.error = null;
                return route.fulfill({ json: { ok: true, guacamoleUrl: origin + '/viewer' } });
            case '/api/trpc/apps.open': return ok(route, manifest.open);
            case '/api/trpc/apps.install': {
                const reviewed = body.appIdOrManifestUrl === manifest.id;
                const m = reviewed ? manifest : { ...manifest, id: 'private-sketch', name: 'My Sketch' };
                const record = { appId: m.id, manifest: m, version: m.version, reviewed, state: 'installing', error: null };
                server.records = [record];
                if (server.hold) await server.hold;
                if (server.error) {
                    Object.assign(record, { state: 'failed', error: server.error });
                    return route.fulfill({ status: 400, json: { error: { json: { message: record.error, data: { code: 'BAD_REQUEST' } } } } });
                }
                record.state = 'installed';
                return ok(route, record);
            }
            case '/api/trpc/apps.uninstall':
                server.records = [];
                return ok(route, { ok: true });
        }
        if (url.pathname.startsWith('/api/trpc/computer.list')) {
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: computers } } }) });
        }
        if (url.pathname.startsWith('/api/telemetry')) return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
        // Unexpected provider calls fail instead of fabricating a ready app.
        return route.fulfill({ status: 503, contentType: 'application/json', body: '{"ok":false,"errorCode":"not_configured"}' });
    });
    await page.goto(`${origin}${location}`);
    await page.evaluate(payload => { window.__EZIL_BOOT__ = payload; }, {
        user: { id: 'store-test-user', email: 'test@ezil.test' },
        computer: { id: computerId, name, slot: 1, createdAt: '2026-09-23T00:00:00.000Z', isNew: false },
        apps, appsEnabled: true, desktopState: { provider: 'cloudflare-guacamole', configured, hasHmacSecret: configured, status: 'idle', endpoints: { system: '/api/shell/system' } },
    });
    await page.addScriptTag({ content: assets['icons.js'] });
    await page.addScriptTag({ content: assets['bundle.min.js'] });
    await page.locator('.taskbar-item[data-app="app-store"]').waitFor();
    return { page, requests, server, store: page.locator('.window[data-app="app-store"]') };
}

try {
    const { page, store, requests } = await boot({ checkpointWarning: true });
    const dock = page.locator('.taskbar-item[data-app="app-store"]');
    await check('login exposes the pinned store without opening any application', async () => {
        assert.equal(await page.locator('.window').count(), 0);
        assert.equal(await dock.getAttribute('title'), 'App Store');
    });
    await check('an oversized checkpoint has a dismissible notice on the desktop', async () => {
        const warning = page.locator('.ezil-checkpoint-warning');
        await warning.waitFor();
        assert.match(await warning.innerText(), /512 MiB.*outside your workspace/);
        await warning.getByRole('button', { name: 'Dismiss' }).click();
        assert.equal(await warning.count(), 0);
    });
    await dock.click();
    await store.getByRole('heading', { name: 'Discover', exact: true }).waitFor();
    await check('dock opens a real catalog; repeated launch keeps one window', async () => {
        await dock.click();
        assert.equal(await store.count(), 1);
        await store.locator('[data-catalog-app="installed-sketch"]').waitFor();
        assert.equal(await store.locator('[data-catalog-app]').count(), 5);
    });
    await check('search finds the reviewed catalog manifest and shows its install action', async () => {
        await store.getByRole('searchbox', { name: 'Search apps' }).fill('SKETCH');
        assert.deepEqual(await store.locator('[data-catalog-app]').evaluateAll(items => items.map(item => item.dataset.catalogApp)), ['installed-sketch']);
        await store.getByRole('button', { name: 'Details for Sketch' }).click();
        assert.equal(await store.getByRole('heading', { name: 'Sketch', exact: true }).count(), 1);
        assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).count(), 1);
        assert.match(await store.innerText(), /Reads and writes drawings/);
        const source = store.getByRole('link', { name: 'View source repository' });
        assert.equal(await source.getAttribute('href'), 'https://github.com/example/sketch');
        assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
        await store.getByRole('button', { name: 'Back to Discover' }).click();
        assert.equal(await store.getByRole('searchbox').inputValue(), 'SKETCH');
        assert.equal(await store.getByRole('button', { name: 'Details for Sketch' }).evaluate(button => button === document.activeElement), true);
    });
    await check('empty search has a working recovery action', async () => {
        await store.getByRole('searchbox').fill('<script>missing</script>');
        assert.equal(await store.getByRole('heading', { name: 'No apps found' }).count(), 1);
        await store.getByRole('button', { name: 'Clear filters' }).click();
        assert.equal(await store.locator('[data-catalog-app]').count(), 5);
        assert.equal(await store.getByRole('searchbox').inputValue(), '');
    });
    await check('categories and Your apps exclude unrelated or unreleased apps', async () => {
        await store.getByRole('button', { name: 'Development', exact: true }).click();
        assert.deepEqual(await store.locator('[data-catalog-app]').evaluateAll(items => items.map(item => item.dataset.catalogApp)), ['code', 'preview']);
        await store.getByRole('button', { name: 'Your apps 4', exact: true }).click();
        assert.equal(await store.locator('[data-catalog-app]').count(), 4);
        assert.equal(await store.locator('[data-catalog-app="installed-sketch"]').count(), 0);
    });
    await check('browsing the store does not start a computer or install anything', async () => {
        assert.deepEqual(requests.filter(request => request.path.startsWith('/api/') && !request.path.startsWith('/api/telemetry')
            && !(request.method === 'GET' && ['/api/trpc/apps.catalog', '/api/trpc/apps.status', '/api/trpc/apps.persistenceWarning', '/api/shell/system'].includes(request.path))), []);
        assert.deepEqual(await page.locator('.window').evaluateAll(items => items.map(item => item.dataset.app)), ['app-store']);
    });
    await check('Open launches the actual Settings window', async () => {
        await store.getByRole('button', { name: 'Open Settings', exact: true }).click();
        const settings = page.locator('.window[data-app="settings"]');
        await settings.getByRole('button', { name: 'Computer', exact: true }).waitFor();
        assert.equal(await settings.count(), 1);
        await settings.getByRole('button', { name: 'Close', exact: true }).click();
        await settings.waitFor({ state: 'detached' });
    });
    await check('closing keeps the dock entry and launcher reopens the store', async () => {
        await store.getByRole('button', { name: 'Close', exact: true }).click();
        await store.waitFor({ state: 'detached' });
        assert.equal(await dock.count(), 1);
        await page.locator('[title="Start"]').click();
        await page.locator('.context-menu .contextmenu-label').filter({ hasText: /^App Store$/ }).click();
        await store.getByRole('heading', { name: 'Discover', exact: true }).waitFor();
        assert.equal(await store.count(), 1);
    });
    await page.close();

    const gated = await boot({ apps: [], configured: false, name: '<img src=x onerror="window.storeInjection=true">' });
    await gated.page.locator('.taskbar-item[data-app="app-store"]').click();
    await check('catalog respects served apps and escapes the computer name', async () => {
        assert.equal(await gated.store.locator('[data-catalog-app="desktop"]').count(), 0);
        assert.equal(await gated.store.locator('.ezil-store-computer img').count(), 0);
        assert.match(await gated.store.locator('.ezil-store-computer').innerText(), /<img src=x/);
        assert.equal(await gated.page.evaluate(() => window.storeInjection), undefined);
        await gated.store.getByRole('button', { name: 'Details for Code' }).click();
        assert.match(await gated.store.innerText(), /This computer needs to be connected/);
    });
    await gated.page.close();

    for (const [width, mobile] of [[1280, false], [700, false], [390, true]]) {
        const responsive = await boot({ width, mobile });
        await responsive.page.locator('.taskbar-item[data-app="app-store"]').click();
        await check(`store remains usable at ${width}px${mobile ? ' on a phone' : ''}`, async () => {
            await responsive.store.getByRole('button', { name: 'Your apps 4', exact: true }).click();
            await responsive.store.getByRole('button', { name: 'Details for Code' }).click();
            await responsive.store.getByRole('button', { name: 'Back to your apps' }).click();
            const geometry = await responsive.store.evaluate(element => {
                const content = element.querySelector('.ezil-store-content');
                const rect = element.getBoundingClientRect();
                return { fits: content.scrollWidth <= content.clientWidth + 1, left: rect.left, right: rect.right, viewport: innerWidth };
            });
            assert.equal(geometry.fits, true);
            assert.ok(geometry.left >= -1 && geometry.right <= geometry.viewport + 1);
        });
        if (width !== 700) await check(`catalog install lifecycle at ${width}px`, async () => {
            const { page, store, server } = responsive;
            await store.getByRole('button', { name: 'Discover', exact: true }).click();
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            server.error = 'apps_checksum_mismatch';
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.locator('.ezil-store-notice').filter({ hasText: 'apps_checksum_mismatch' }).waitFor();
            server.error = null;
            let release;
            server.hold = new Promise(resolve => { release = resolve; });
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.getByText('Installing…', { exact: true }).waitFor();
            release();
            await store.getByRole('button', { name: 'Open Sketch' }).waitFor();
            const pin = page.locator('.taskbar-item[data-app="installed-sketch"]');
            await pin.waitFor({ state: 'attached' });
            await store.getByRole('button', { name: 'Your apps 5' }).click();
            await store.locator('[data-catalog-app="installed-sketch"]').waitFor();
            if (!mobile) {
                await page.locator('[title="Start"]').click();
                await page.locator('.context-menu .contextmenu-label').filter({ hasText: /^Sketch$/ }).click();
                const preview = page.locator('.window[data-app="preview"]');
                await preview.waitFor();
                assert.deepEqual(responsive.requests.find(request => request.path === '/api/trpc/apps.open').body,
                    { computerId: 'store-test-computer', appId: 'sketch' });
                await preview.getByRole('button', { name: 'Close', exact: true }).click();
            }
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            await store.getByRole('button', { name: 'Uninstall Sketch' }).click();
            await pin.waitFor({ state: 'detached' });
            await store.getByRole('button', { name: 'Your apps 4' }).click();
            assert.equal(await store.locator('[data-catalog-app="installed-sketch"]').count(), 0);
        });
        await responsive.page.close();
    }
    await check('the store waits for authoritative status and recovers with Retry', async () => {
        const { page, store, server, requests } = await boot({ installed: true, statusUnavailable: true });
        try {
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Retry', exact: true }).waitFor();
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).waitFor();
            assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).isDisabled(), true);
            server.statusUnavailable = false;
            await store.getByRole('button', { name: 'Retry', exact: true }).click();
            await store.getByRole('button', { name: 'Open Sketch', exact: true }).waitFor();
            assert.equal(requests.some(request => request.path === '/api/trpc/apps.install'), false);
        } finally { await page.close(); }
    });
    await check('a fresh shell restores installed dock and launcher entries from the computer’s records', async () => {
        const { page, requests } = await boot({ installed: true });
        try {
            await page.locator('.taskbar-item[data-app="installed-sketch"]').waitFor();
            await page.locator('[title="Start"]').click();
            await page.locator('.context-menu .contextmenu-label').filter({ hasText: /^Sketch$/ }).waitFor();
            assert.equal(requests.some(request => request.path === '/api/trpc/apps.open'), false);
        } finally { await page.close(); }
    });
    await check('an installed app’s publisher-supplied name reaches Start as text, never as markup', async () => {
        // The name comes from a manifest a publisher controls, and `label` in
        // `sdk/src/ezil-app.schema.json` only rejects control characters — so
        // this string is reachable through `?app=app-store&manifest=…`. Start
        // used to pass it to `UIContextMenu`'s raw `html`, which would run it
        // in the SIGNED-IN shell origin on every later open.
        const name = '<img src=x onerror="window.storeStartXss=1">';
        const { page } = await boot({ installed: true, manifestName: name });
        try {
            await page.locator('.taskbar-item[data-app="installed-sketch"]').waitFor();
            await page.locator('[title="Start"]').click();
            await page.locator('.context-menu .contextmenu-label').first().waitFor();
            // Asserted on the MENU, not on a text locator: on the pre-fix
            // bundle the payload stops being text at all, so a locator looking
            // for the literal string times out instead of reporting the defect.
            const menu = await page.evaluate(() => [...document.querySelectorAll('.context-menu .contextmenu-label')]
                .map(el => ({ text: el.textContent, elements: el.querySelectorAll('img,script,iframe').length })));
            assert.ok(menu.some(entry => entry.text === name), `the name should be visible as text: ${JSON.stringify(menu)}`);
            assert.deepEqual(menu.filter(entry => entry.elements > 0), []);
            assert.equal(await page.evaluate(() => window.storeStartXss), undefined);
        } finally { await page.close(); }
    });
    for (const reason of ['runtime_not_running', 'apps_workspace_not_ready']) {
        await check(`Install resumes after desktop admission for ${reason}`, async () => {
            const { page, store, server, requests } = await boot();
            try {
                server.error = reason;
                await page.locator('.taskbar-item[data-app="app-store"]').click();
                await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
                await store.getByRole('button', { name: 'Open Sketch', exact: true }).waitFor();
                const actions = requests.map(r => r.path).filter(p => p === '/api/trpc/apps.install' || p === '/api/shell/desktop');
                assert.deepEqual(actions, ['/api/trpc/apps.install', '/api/shell/desktop', '/api/trpc/apps.install']);
            } finally { await page.close(); }
        });
    }
    await check('a computer the server cannot install on says so before Install, and disables it', async () => {
        const { page, store, requests } = await boot({ provider: 'aws-ec2' });
        try {
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            const install = store.getByRole('button', { name: 'Installation unavailable for Sketch', exact: true });
            await install.waitFor();
            assert.equal(await install.isDisabled(), true);
            assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).count(), 0);
            assert.match(await store.innerText(), /App installations aren’t available on Test computer/);
            assert.match(await store.innerText(), /Not available on this computer/);
            // "Before install" means before ANY install attempt: the refusal is
            // answered from the computer's own record, not from a failed click.
            assert.equal(requests.some(request => request.path === '/api/trpc/apps.install'), false);
            // The same computer's public apps are unaffected.
            await store.getByRole('button', { name: 'Back to Discover' }).click();
            assert.equal(await store.getByRole('button', { name: 'Open Settings', exact: true }).isDisabled(), false);
        } finally { await page.close(); }
    });
    await check('an unsupported provider still refuses server-side, and the store then offers a compatible computer', async () => {
        const other = { id: 'other-computer', name: 'Work computer', slot: 2 };
        const { page, store, server, requests } = await boot({ computers: [other], providers: { 'other-computer': 'cloudflare' } });
        try {
            // The shell believes this computer can install (its record says
            // `cloudflare`), so the FIRST refusal has to come from the server.
            server.error = 'apps_unsupported_provider';
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.locator('.ezil-store-status').filter({ hasText: 'apps_unsupported_provider' }).waitFor();
            // 🔴 THE REPORTED BUG: the page behind the banner kept saying
            // "Available to install" and left Install enabled.
            const install = store.getByRole('button', { name: 'Installation unavailable for Sketch', exact: true });
            await install.waitFor();
            assert.equal(await install.isDisabled(), true);
            assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).count(), 0);
            assert.equal((await store.innerText()).includes('Available to install'), false);
            assert.equal(await page.locator('.taskbar-item[data-app="installed-sketch"]').count(), 0);
            assert.equal(requests.filter(request => request.path === '/api/trpc/apps.install').length, 1);
            // A way out: pick a computer that can install, from here.
            await store.getByRole('button', { name: 'Choose a computer' }).click();
            const choose = store.getByRole('button', { name: 'Use Work computer', exact: true });
            await choose.waitFor();
            assert.match(await store.innerText(), /Can install apps/);
            await choose.click();
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).waitFor();
            // 🔴 `waitFor` says the button is on screen, NOT that it is enabled:
            // the store deliberately disables a Linux app until the new
            // computer's `apps.status` has been read (pinned by "the store
            // waits for authoritative status"), so asserting straight away
            // raced that read and went red on a slower runner.
            await page.waitForFunction(() => {
                const button = document.querySelector('.window[data-app="app-store"] .ezil-store-detail-action .ezil-store-open');
                return !!button && !button.disabled;
            });
            assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).isDisabled(), false);
            assert.match(await store.locator('.ezil-store-computer').innerText(), /Work computer/);
            // The switch is the store's, not a second Settings-only path: the
            // next install names the computer the user picked.
            server.error = null;
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.getByRole('button', { name: 'Open Sketch', exact: true }).waitFor();
            assert.deepEqual(requests.filter(request => request.path === '/api/trpc/apps.install').map(request => request.body.computerId),
                ['store-test-computer', 'other-computer']);
        } finally { await page.close(); }
    });
    await check('a provider probe that lands AFTER a refusal cannot re-enable Install', async () => {
        // 🔴 CI caught this ordering, and it is a race, not a path: the probe
        // for this computer is still in flight when the install is refused, so
        // it resolves afterwards and used to overwrite the server's verdict
        // with the record's "cloudflare" — the store went back to offering
        // Install on a computer that had just refused it. The fixture's record
        // deliberately says `cloudflare` so the two answers disagree.
        const { page, store, server } = await boot({ systemDelay: 600 });
        try {
            server.error = 'apps_unsupported_provider';
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.locator('.ezil-store-status').filter({ hasText: 'apps_unsupported_provider' }).waitFor();
            await store.getByRole('button', { name: 'Installation unavailable for Sketch', exact: true }).waitFor();
            await page.waitForTimeout(900); // past the 600ms probe
            const install = store.getByRole('button', { name: 'Installation unavailable for Sketch', exact: true });
            assert.equal(await install.count(), 1);
            assert.equal(await install.isDisabled(), true);
            assert.equal((await store.innerText()).includes('Available to install'), false);
        } finally { await page.close(); }
    });
    await check('a record on a computer that now refuses app work offers neither Open nor Uninstall', async () => {
        // A computer that moves Cloudflare -> AWS keeps its install records, and
        // BOTH `open` and `uninstall` route through the Worker, which refuses an
        // AWS target — so the store used to draw two buttons that could only
        // error, with no way to clear the record.
        const { page, store, requests } = await boot({ installed: true, provider: 'aws-ec2' });
        try {
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Your apps 5', exact: true }).click();
            const card = store.locator('[data-catalog-app="installed-sketch"]');
            await card.waitFor();
            assert.match(await card.innerText(), /Can’t run on this computer/);
            assert.equal(await card.getByRole('button', { name: 'Open Sketch', exact: true }).count(), 0);
            assert.equal(await card.getByRole('button', { name: 'Uninstall Sketch' }).count(), 0);
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            assert.equal(await store.getByRole('button', { name: 'Open Sketch', exact: true }).count(), 0);
            assert.equal(await store.getByRole('button', { name: 'Uninstall Sketch' }).count(), 0);
            assert.match(await store.innerText(), /can’t run on Test computer/);
            assert.match(await store.innerText(), /can’t be opened or removed from here/);
            assert.equal(await store.getByRole('button', { name: 'Install Sketch', exact: true }).count(), 0);
            assert.equal(requests.some(request => ['/api/trpc/apps.open', '/api/trpc/apps.uninstall'].includes(request.path)), false);
        } finally { await page.close(); }
    });
    await check('a failed record on a refused computer offers no Uninstall either', async () => {
        // The P2 on this revision: `stranded` covers an INSTALLED record, but a
        // `failed` one is not stranded — and Uninstall went through the Worker
        // regardless, so it was still rendered and still refused. Every button
        // that ends in `requestAppAction` has to agree, not just the primary.
        const { page, store, server, requests } = await boot();
        try {
            server.error = 'apps_unsupported_provider';
            await page.locator('.taskbar-item[data-app="app-store"]').click();
            await store.getByRole('button', { name: 'Details for Sketch' }).click();
            await store.getByRole('button', { name: 'Install Sketch', exact: true }).click();
            await store.locator('.ezil-store-status').filter({ hasText: 'apps_unsupported_provider' }).waitFor();
            await store.getByRole('button', { name: 'Installation unavailable for Sketch', exact: true }).waitFor();
            assert.equal(await store.getByRole('button', { name: 'Uninstall Sketch' }).count(), 0);
            assert.equal(requests.some(request => request.path === '/api/trpc/apps.uninstall'), false);
        } finally { await page.close(); }
    });
    await check('a publisher link prefills the Unreviewed form and waits for Install', async () => {
        const url = 'https://publisher.example/releases/1.0.0/ezil-app.json';
        const { page, store, requests } = await boot({ location: `/app/app-store?manifest=${encodeURIComponent(url)}` });
        try {
            const input = store.getByLabel('Manifest URL');
            await input.waitFor();
            assert.equal(await input.inputValue(), url);
            assert.match(await store.innerText(), /Unreviewed apps/);
            assert.equal(requests.some(request => request.path === '/api/trpc/apps.install'), false);
            await store.getByRole('button', { name: 'Install from URL' }).click();
            await store.getByRole('heading', { name: 'My Sketch' }).waitFor();
            assert.match(await store.innerText(), /Unreviewed/);
            assert.deepEqual(requests.find(request => request.path === '/api/trpc/apps.install').body,
                { computerId: 'store-test-computer', appIdOrManifestUrl: url });
        } finally {
            await page.close();
        }
    });
    await check('a failed self-hosted install can retry from the computer’s saved pin', async () => {
        const url = 'https://publisher.example/releases/1.0.0/ezil-app.json';
        const { page, store, requests, server } = await boot({ location: `/app/app-store?manifest=${encodeURIComponent(url)}` });
        try {
            server.error = 'apps_download_failed';
            await store.getByRole('button', { name: 'Install from URL' }).click();
            await store.getByRole('button', { name: 'Details for My Sketch' }).click();
            await store.locator('.ezil-store-notice').filter({ hasText: 'apps_download_failed' }).waitFor();
            server.error = null;
            await store.getByRole('button', { name: 'Install My Sketch', exact: true }).click();
            await store.getByRole('button', { name: 'Open My Sketch', exact: true }).waitFor();
            assert.deepEqual(requests.filter(r => r.path === '/api/trpc/apps.install').map(r => r.body.appIdOrManifestUrl),
                [url, 'private-sketch']);
        } finally { await page.close(); }
    });
    await check('no uncaught browser errors', () => assert.deepEqual(errors, []));
} catch (error) {
    failed++;
    console.error(`FAIL browser setup or interaction: ${error.stack}`);
} finally {
    await browser.close();
}
console.log(`\n${passed} pass, ${failed} fail`);
process.exit(failed ? 1 : 0);
