// premium-benefits-chip-test.mjs — EZiL-authored. The Code/Browser "Upgrade" chip (premium-benefits-chip.js) in jsdom,
// bundled from source with a fake same-origin tRPC: it shows only on the server's 'eligible', hides on Billing's
// answer ('active' or none), asks the server once per document, never shows in an assignment desktop or an embed, and
// its click only calls the caller's `open` (Settings → Billing) — no request, no activation.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { build } = require(require.resolve('esbuild', { paths: [path.resolve(here, '../../../app')] }));
const source = (await build({
    stdin: { contents: "import * as chip from './premium-benefits-chip.js'; window.chipApi = chip;", resolveDir: here },
    bundle: true, write: false, format: 'iife', target: 'es2022',
})).outputFiles[0].text;

function harness ({ state = 'eligible', billing = true, href = 'https://os.example/os', embedded = false } = {}) {
    const dom = new JSDOM('<!doctype html><body></body>', { url: href, runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    const requests = [];
    window.__EZIL_BOOT__ = { user: { id: 'u' }, features: billing ? { billing: true } : {} };
    if ( embedded ) window.is_embedded = true;
    window.fetch = async (url, init) => {
        requests.push({ url: String(url), method: init?.method ?? 'GET' });
        return { ok: true, status: 200, json: async () => ({ result: { data: { json: { state } } } }) };
    };
    window.eval(source);
    const win = () => {
        const el = window.document.createElement('div');
        el.className = 'window ezil-full-view-host';
        el.innerHTML = '<div class="window-head"><span class="window-head-title"></span><span class="window-action-btn window-close-btn"></span></div><div class="window-body"></div>';
        window.document.body.append(el);
        return el;
    };
    return { window, requests, win, api: window.chipApi };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('eligible: one chip in the head after the window controls and one in the strip, asked once per document', async () => {
    const h = harness();
    const opened = [];
    const one = h.api.attach_premium_benefits_chip(h.win(), { open: () => opened.push('billing') });
    const two = h.api.attach_premium_benefits_chip(h.win(), { open: () => opened.push('billing') });
    await settle();
    assert.equal(h.requests.length, 1, 'one state read for two windows');
    assert.match(h.requests[0].url, /\/api\/trpc\/billing\.premiumBenefitsState/);
    assert.equal(h.requests[0].method, 'GET');
    for ( const placed of [one, two] ) {
        assert.equal(placed.head.hidden, false);
        assert.equal(placed.strip.hidden, false);
        assert.equal(placed.head.previousElementSibling.classList.contains('window-close-btn'), true, 'right after the window controls');
        assert.equal(placed.head.textContent, h.api.CHIP_LABEL);
        assert.match(placed.head.getAttribute('aria-label'), /Premium benefits/);
    }
    one.strip.click();
    assert.deepEqual(opened, ['billing']);
    assert.equal(h.requests.length, 1, 'a click asks the server nothing: Billing activates, the chip never does');
});

test('Billing\'s answer drives every chip: active or no block hides them all; eligible shows them again', async () => {
    const h = harness();
    const placed = h.api.attach_premium_benefits_chip(h.win(), { open: () => {} });
    await settle();
    h.window.dispatchEvent(new h.window.CustomEvent(h.api.PREMIUM_BENEFITS_EVENT, { detail: { state: 'active' } }));
    assert.equal(placed.head.hidden, true);
    assert.equal(placed.strip.hidden, true);
    h.window.dispatchEvent(new h.window.CustomEvent(h.api.PREMIUM_BENEFITS_EVENT, { detail: { state: 'eligible' } }));
    assert.equal(placed.head.hidden, false);
    h.window.dispatchEvent(new h.window.CustomEvent(h.api.PREMIUM_BENEFITS_EVENT, { detail: { state: null } }));
    assert.equal(placed.strip.hidden, true, 'switch off: nothing to offer');
});

test('hidden when the server offers nothing, active, or billing is off (no request then)', async () => {
    for ( const state of [null, 'active'] ) {
        const h = harness({ state });
        const placed = h.api.attach_premium_benefits_chip(h.win(), { open: () => {} });
        await settle();
        assert.equal(placed.head.hidden, true, String(state));
        assert.equal(placed.strip.hidden, true, String(state));
    }
    const off = harness({ billing: false });
    const placed = off.api.attach_premium_benefits_chip(off.win(), { open: () => {} });
    await settle();
    assert.equal(off.requests.length, 0);
    assert.equal(placed.head.hidden, true);
});

test('no chip in an embedded shell or without an opener', async () => {
    const embedded = harness({ embedded: true });
    assert.equal(embedded.api.attach_premium_benefits_chip(embedded.win(), { open: () => {} }), null);
    const h = harness();
    assert.equal(h.api.attach_premium_benefits_chip(h.win(), {}), null);
    await settle();
    assert.equal(embedded.requests.length + h.requests.length, 0);
});

let failed = 0;
for ( const { name, fn } of tests ) {
    try {
        await fn();
        console.log(`ok - ${name}`);
    } catch ( err ) {
        failed++;
        console.error(`not ok - ${name}\n${err.stack}`);
    }
}
if ( failed ) process.exit(1);
console.log(`premium-benefits-chip: ${tests.length} passed`);
