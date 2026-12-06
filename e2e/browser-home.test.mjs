// Real-Chromium check of the native browser landing page (worker/assets/browser-home.html):
// "Open a new tab" must open a tab on click and on Enter/Space, and must be a focusable button.
// Run: PLAYWRIGHT_REQUIRE_DIR=/opt/ezil-testkit/node_modules node --test e2e/browser-home.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../worker/assets/browser-home.html');
let browser, context;

before(async () => {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    const require = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT_REQUIRE_DIR || 'node_modules'), 'probe.cjs'));
    ({ chromium } = require('playwright'));
  }
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: ['--no-sandbox'],
  });
});
after(async () => { await browser?.close(); });

async function openHome() {
  context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(pathToFileURL(home).href);
  return page;
}

test('landing keeps its title contract and no longer shows the fake Desktop Ready pill', async () => {
  const page = await openHome();
  assert.equal(await page.title(), 'EZiL OS Browser');
  assert.equal(await page.getByText(/desktop ready/i).count(), 0);
  const button = page.getByRole('button', { name: 'Open a new tab' });
  assert.equal(await button.count(), 1);
  assert.equal(await button.evaluate(el => el.tagName), 'BUTTON');
  await context.close();
});

// The new tab is a clean blank tab, not a duplicate splash, and the home tab stays as it was.
async function assertOpenedBlankTab(page, tab) {
  await tab.waitForLoadState();
  assert.equal(tab.url(), 'about:blank');
  assert.equal(context.pages().length, 2);
  assert.equal(page.isClosed(), false);
  assert.equal(page.url(), pathToFileURL(home).href);
  assert.equal(await page.title(), 'EZiL OS Browser');
}

test('click opens a blank new tab', async () => {
  const page = await openHome();
  const [tab] = await Promise.all([
    context.waitForEvent('page', { timeout: 5000 }),
    page.getByRole('button', { name: 'Open a new tab' }).click(),
  ]);
  await assertOpenedBlankTab(page, tab);
  await context.close();
});

for (const key of ['Enter', 'Space']) {
  test(`${key} on the focused button opens a blank new tab, with a visible focus ring`, async () => {
    const page = await openHome();
    await page.keyboard.press('Tab');
    const button = page.getByRole('button', { name: 'Open a new tab' });
    assert.equal(await button.evaluate(el => el === document.activeElement), true, 'first Tab stop is the button');
    assert.notEqual(await button.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
    const [tab] = await Promise.all([
      context.waitForEvent('page', { timeout: 5000 }),
      page.keyboard.press(key),
    ]);
    await assertOpenedBlankTab(page, tab);
    await context.close();
  });
}
