/**
 * Browse the authenticated catalog on desktop and phone. Mutating the reviewed
 * Xournal++ install is opt-in on an explicitly selected staging QA computer.
 * Opt in with EZIL_E2E_APP_STORE_INSTALL=1, EZIL_E2E_APP_STORE_ISOLATED_ACCOUNT=1,
 * the staging EZIL_E2E_APP, and the dedicated account's EZIL_E2E_COMPUTER_ID.
 * Exit 2 means the deployment check could not run.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { signIn } from './sign-in.mjs';
import { APP as app, configureAppContext } from './deployed-target.mjs';
import { verifySelectedComputer } from './isolated-computer.mjs';

const installSmoke = process.env.EZIL_E2E_APP_STORE_INSTALL === '1';
const computerId = process.env.EZIL_E2E_COMPUTER_ID;
if (installSmoke && (!['https://os-staging.ezil.work', 'https://ezil-os-staging.vercel.app'].includes(app)
    || !computerId || process.env.EZIL_E2E_APP_STORE_ISOLATED_ACCOUNT !== '1')) {
    console.error('Staging install requires EZIL_E2E_APP set to the staging origin, EZIL_E2E_COMPUTER_ID, and EZIL_E2E_APP_STORE_ISOLATED_ACCOUNT=1 for a dedicated QA account.');
    process.exit(2);
}
const email = process.env.EZIL_E2E_EMAIL;
const password = process.env.EZIL_E2E_PASSWORD;
if (!email || !password) {
    console.error('SKIP: EZIL_E2E_EMAIL and EZIL_E2E_PASSWORD are required.');
    process.exit(2);
}

let chromium;
try { ({ chromium } = await import('playwright')); } catch {
    const dir = process.env.PLAYWRIGHT_REQUIRE_DIR;
    if (dir) {
        try {
            ({ chromium } = createRequire(path.join(path.resolve(dir), 'noop.js'))('playwright'));
        } catch { /* Report the missing runner dependency below. */ }
    }
}
if (!chromium) {
    console.error('SKIP: Playwright is required to test the deployed App Store.');
    process.exit(2);
}

const screenshotDir = process.env.EZIL_E2E_SCREENSHOT_DIR;
const shapes = [
    { name: 'desktop', viewport: { width: 1440, height: 900 }, mobile: false },
    { name: 'phone', viewport: { width: 390, height: 844 }, mobile: true },
];

const browser = await chromium.launch();
try {
    for (const shape of shapes) {
        const context = await browser.newContext({
            viewport: shape.viewport,
            ...(shape.mobile ? {
                hasTouch: true,
                isMobile: true,
                deviceScaleFactor: 3,
                userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
            } : {}),
        });
        try {
            await configureAppContext(context);
            const page = await context.newPage();
            const errors = [];
            const failedRequests = [];
            page.on('pageerror', error => errors.push(error.message));
            page.on('response', response => {
                if (response.status() >= 400) {
                    const url = new URL(response.url());
                    failedRequests.push(`${response.status()} ${url.pathname}`);
                }
            });

            try {
                await signIn(page, { email, password, app, destination: '/os' });
                await page.goto(new URL('/os', app).toString(), { waitUntil: 'domcontentloaded' });

                const dock = page.locator('.taskbar-item[data-app="app-store"]');
                await dock.waitFor({ timeout: 45_000 });
            } catch (error) {
                // Keep public CI logs free of account content and URL query strings.
                const state = await page.evaluate(() => ({
                    path: location.pathname,
                    shell: Boolean(document.querySelector('.taskbar')),
                    dockItems: document.querySelectorAll('.taskbar-item').length,
                    storeItems: document.querySelectorAll('.taskbar-item[data-app="app-store"]').length,
                    lockScreen: Boolean(document.querySelector('.ezil-lock')),
                    invitedPage: location.pathname.startsWith('/auth/invited'),
                    title: document.title.slice(0, 80),
                })).catch(() => null);
                const safeErrors = errors.map(message => message
                    .replace(/https?:\/\/[^\s)]+/g, '[url]')
                    .replace(/[A-Za-z0-9_=-]{32,}/g, '[opaque]')
                    .slice(0, 180));
                console.error(`Production ${shape.name} boot state: ${JSON.stringify(state)}, page errors: ${JSON.stringify(safeErrors)}, failed requests: ${JSON.stringify(failedRequests.slice(0, 10))}`);
                throw error;
            }

            const dock = page.locator('.taskbar-item[data-app="app-store"]');
            assert.equal(await page.locator('.window[data-app="desktop"]').count(), 0);
            await dock.click();

            const store = page.locator('.window[data-app="app-store"]');
            await store.getByRole('heading', { name: 'Discover', exact: true }).waitFor();
            // On a phone the window covers the dock; there is no second visible
            // dock target until the window closes. Desktop can test focusing it.
            if (!shape.mobile) await dock.click();
            assert.equal(await store.count(), 1, 'the store must have one window');
            assert.ok(await store.locator('[data-catalog-app]').count() >= 1);

            if (screenshotDir) {
                await fs.mkdir(screenshotDir, { recursive: true });
                await page.screenshot({ path: path.join(screenshotDir, `app-store-${shape.name}.png`) });
            }

            // During rolling deployment the read-only production smoke can reach the
            // old built-in catalog. The staging install scenario requires the new API.
            const supportsInstalls = await page.evaluate(() => window.ezil.session.payload()?.appsEnabled === true);
            if (!supportsInstalls) {
                assert.ok(!installSmoke, 'Deploy the install-enabled shell to the staging target before running the install smoke.');
                await store.getByRole('searchbox', { name: 'Search apps' }).fill('Settings');
                await store.getByRole('button', { name: 'Details for Settings', exact: true }).click();
                await store.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
                assert.deepEqual(errors, [], 'the App Store must not throw in the browser');
                console.log(`PASS ${shape.name}: built-in catalog on legacy deployment (install capability absent)`);
                continue;
            }
            await store.getByRole('searchbox', { name: 'Search apps' }).fill('xournal');
            await store.locator('[data-catalog-app="installed-xournalpp"]').waitFor();
            assert.equal(await store.locator('[data-catalog-app]').count(), 1);
            assert.match(await store.innerText(), /Reviewed/);
            await store.getByRole('button', { name: 'Details for Xournal++' }).click();
            assert.equal(await store.getByRole('heading', { name: 'Xournal++', exact: true }).count(), 1);
            assert.match(await store.innerText(), /Xournal\+\+ Team/);
            assert.equal(await store.getByRole('link', { name: 'View source repository' }).getAttribute('href'), 'https://github.com/xournalpp/xournalpp');
            assert.equal(await page.locator('.window[data-app="desktop"]').count(), 0);
            assert.deepEqual(errors, [], 'the App Store must not throw in the browser');
            console.log(`PASS ${shape.name}: authenticated OS boots, App Store opens, search and reviewed Xournal++ details work`);
        } finally {
            await context.close();
        }
    }
    if (installSmoke) await verifyInstallAcrossSessions(browser);
} catch (error) {
    const safeMessage = String(error?.message ?? error).replace(/https?:\/\/[^\s)]+/g, '[url]')
        .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, '[computer]');
    console.error(`FAIL deployed App Store: ${safeMessage}`);
    process.exitCode = 1;
} finally {
    await browser.close();
}

// Each login gets a fresh cookie jar and an empty browser store. Scope every
// read and mutation to the computer explicitly reserved for this test.
async function stagingStore (context) {
    await configureAppContext(context);
    const page = await context.newPage();
    await signIn(page, { app, email, password, destination: '/os' });
    await page.goto(new URL('/app/app-store?computer=' + encodeURIComponent(computerId), app).href, { waitUntil: 'domcontentloaded' });
    await verifySelectedComputer(page, { computerId, required: true });
    const store = page.locator('.window[data-app="app-store"]');
    await store.getByRole('button', { name: 'Details for Xournal++', exact: true }).click();
    return { page, store };
}

async function installRecord (page) {
    return page.evaluate(async id => {
        const input = encodeURIComponent(JSON.stringify({ json: { computerId: id } }));
        const response = await fetch('/api/trpc/apps.status?input=' + input, { cache: 'no-store' });
        const records = (await response.json()).result?.data?.json;
        if (!response.ok || !Array.isArray(records)) throw new Error('Could not read the staging install table.');
        const record = records.find(r => r.appId === 'xournalpp');
        return record ? { state: record.state, reviewed: record.reviewed, version: record.version } : null;
    }, computerId);
}

async function verifyInstallAcrossSessions (browser) {
    const timeout = 520_000; // An action on stopped compute can include a desktop boot plus the install.
    let context = await browser.newContext();
    // Pin cleanup to this checkout's reviewed manifest, and only enable it
    // after an authoritative absence check on the isolated computer.
    const catalog = JSON.parse(await fs.readFile(new URL('../sdk/src/catalog.json', import.meta.url), 'utf8'));
    const version = catalog.find(item => item.id === 'xournalpp').version;
    let attempted = false;
    try {
        const first = await stagingStore(context);
        assert.ok((await installRecord(first.page)) === null, 'Staging computer already has a Xournal++ record. Choose an unused QA computer.');
        await first.store.getByText(`Xournal++ Team · ${version}`, { exact: true }).waitFor();
        const install = first.store.getByRole('button', { name: 'Install Xournal++', exact: true });
        await install.click();
        attempted = true;
        await first.store.getByRole('button', { name: 'Open Xournal++', exact: true }).waitFor({ timeout });
        const created = await installRecord(first.page);
        assert.ok(created?.state === 'installed' && created.reviewed && created.version === version, 'Expected a reviewed installation record');
        await context.close();

        context = await browser.newContext();
        const next = await stagingStore(context);
        await next.store.getByRole('button', { name: /^Your apps/ }).click();
        await next.store.locator('[data-catalog-app="installed-xournalpp"]').waitFor();
        await next.page.locator('.taskbar-item[data-app="installed-xournalpp"]').waitFor({ state: 'attached' });
        await next.store.getByRole('button', { name: 'Open Xournal++', exact: true }).click();
        const desktop = next.page.locator('.window[data-app="desktop"].ezil-fullbleed');
        await desktop.waitFor({ timeout });
        assert.ok(await desktop.getAttribute('data-ezil-computer-id') === computerId, 'App opened on a different computer.');
    } finally {
        await context.close();
        if (attempted) {
            const cleanup = await browser.newContext();
            try {
                const { page, store } = await stagingStore(cleanup);
                const record = await installRecord(page);
                if (record) {
                    assert.ok(record.reviewed && record.version === version && ['installed', 'failed'].includes(record.state),
                        'Installation changed or is in progress. Refusing to remove it.');
                    await store.getByRole('button', { name: 'Uninstall Xournal++', exact: true }).click();
                    await store.getByRole('button', { name: 'Install Xournal++', exact: true }).waitFor({ timeout });
                    assert.ok((await installRecord(page)) === null, 'Uninstall left a record in the staging install table.');
                    assert.equal(await page.locator('.taskbar-item[data-app="installed-xournalpp"]').count(), 0);
                }
            } finally { await cleanup.close(); }
        }
    }
    console.log('PASS staging install, fresh browser login, desktop launch, and uninstall');
}
