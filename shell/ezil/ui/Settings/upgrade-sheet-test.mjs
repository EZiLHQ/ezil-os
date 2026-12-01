import { v3CopyForAudit, honestyBans } from './billing-copy-test-helpers.mjs';
// upgrade-sheet-test.mjs — EZiL-authored. Like the Settings harness, this
// drives DOM controls in jsdom with no transport. Bundle the real modules
// so fake Stripe and a deterministic clock exercise every race.
import { summaryV3 } from './billing-v3-fixtures.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { build } = require(require.resolve('esbuild', { paths: [path.resolve(here, '../../../../app')] }));
const source = (await build({
    stdin: { contents: "import * as checkout from './upgrade-sheet.js'; window.sheetApi = checkout;", resolveDir: here },
    bundle: true, write: false, format: 'iife', target: 'es2022',
})).outputFiles[0].text;
const css = fs.readFileSync(new URL('./upgrade-sheet.css', import.meta.url), 'utf8');
const embedded = { mode: 'embedded', sessionId: 'cs_test', clientSecret: 'test_client_secret', publishableKey: 'pk_test' };
const pack = { sku: 'ai_pack_10_v1', aiCredits: 2000, totalCents: 1000, currency: 'usd' };
const topupSession = { sessionId: embedded.sessionId, clientSecret: embedded.clientSecret, publishableKey: embedded.publishableKey };
const standard = { enabled: true, version: 2, plan: { sku: 'standard_monthly_v2' } };
const sizes = [
    { code: 'std-2', vcpu: 2, memoryGiB: 8, weight: 1 },
    { code: 'cmp-4', vcpu: 4, memoryGiB: 16, weight: 2 },
    { code: 'cmp-8', vcpu: 8, memoryGiB: 32, weight: 4 },
];
const offer = { sku: 'standard_monthly_v2', family: 'standard', priceCents: 2300, currency: 'usd', interval: 'month', allowanceStdSeconds: 63 * 3600, sizes: ['std-2'], overage: null };
const computeOffer = { ...offer, sku: 'compute_monthly_v2', family: 'compute', priceCents: 12345, allowanceStdSeconds: 510 * 3600, sizes: sizes.map(size => size.code), overage: { centsPerStdHour: 30, defaultCapCents: 2500, maxCapCents: 10000 } };
const banned = /faster|instant|unlimited|priority|gpu|heavy\s+use|gpt|claude|gemini|llama|memory\s+is\s+kept|memory\s+survives|processes\s+keep\s+running|ai\s+included|includes\s+ai|compute\s+hours|standard-hour/i;
const free = { enabled: true, version: 2, plan: { sku: 'free_v2' } };
const settle = async () => { for ( let i = 0; i < 20; i++ ) await Promise.resolve(); };
const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
const stripeModalURL = (kind = 'linked-accounts') => kind === 'embedded-checkout-modal'
    ? `https://js.stripe.com/v3/embedded-checkout-modal-${'a'.repeat(40)}.html?locale=en#test`
    : `https://js.stripe.com/v3/${kind}-inner-${'a'.repeat(32)}.html?locale=en#test`;
const providerPortal = (h, src = stripeModalURL()) => {
    const root = h.document.createElement('div');
    const iframe = h.document.createElement('iframe');
    iframe.src = src;
    iframe.title = 'Simulated Stripe provider modal';
    root.append(iframe);
    h.document.body.append(root);
    return { root, iframe };
};

function harness () {
    const dom = new JSDOM('<!doctype html><body><button id="opener">Subscribe to Standard</button><main id="container"></main></body>', {
        runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/os',
    });
    const { window } = dom;
    const document = window.document;
    let time = 0;
    let nextId = 0;
    const timers = new Map();
    window.setTimeout = (callback, delay) => {
        const id = ++nextId;
        timers.set(id, { at: time + delay, callback });
        return id;
    };
    window.clearTimeout = id => timers.delete(id);
    const tick = async ms => {
        const end = time + ms;
        await settle();
        for (;;) {
            const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
            if ( ! next || next[1].at > end ) break;
            time = next[1].at;
            timers.delete(next[0]);
            next[1].callback();
            await settle();
        }
        time = end;
        await settle();
    };
    window.eval(source);
    const rendered = [];
    const observer = new window.MutationObserver(() => {
        const sheet = document.querySelector('[data-role="upgrade-sheet"]');
        if ( sheet ) rendered.push(sheet.textContent);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const calls = [];
    const opens = [];
    window.open = (...args) => { opens.push(args); return null; };
    let complete;
    let destroyed = 0;
    let mounted = 0;
    let loaded = 0;
    let done = 0;
    let closed = 0;
    const h = {
        dom, window, document, timers, tick, calls, opens, rendered, v3: false,
        q: selector => document.querySelector(selector),
        text: () => document.querySelector('[data-role="upgrade-sheet"]')?.textContent ?? '',
        create: async () => embedded,
        status: async () => 'complete',
        // Top-ups: the session's state plus its fulfilment; credited only when a test says so.
        topup: async () => ({ ...(await h.status()), fulfillment: 'processing', credits: null }),
        summary: async () => standard,
        get mounted () { return mounted; },
        get destroyed () { return destroyed; },
        get loaded () { return loaded; },
        get done () { return done; },
        get closed () { return closed; },
        complete: () => complete(),
        count: method => calls.filter(call => call.method === method).length,
        click: selector => {
            const element = document.querySelector(selector);
            assert.ok(element, `click target exists: ${selector}`);
            element.click();
        },
        key: (key, shiftKey = false) => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })),
    };
    const instance = {
        mount: selector => {
            mounted++;
            assert.equal(selector, '#ezil-embedded-checkout');
            assert.ok(h.q(selector), 'real Stripe target exists when mounted');
            const iframe = document.createElement('iframe');
            iframe.title = 'Secure payment form';
            h.q(selector).append(iframe);
        },
        destroy: () => { destroyed++; },
    };
    h.instance = instance;
    h.stripe = {
        initEmbeddedCheckout: async ({ fetchClientSecret, onComplete }) => {
            assert.equal(await fetchClientSecret(), embedded.clientSecret);
            complete = onComplete;
            return instance;
        },
    };
    h.loadStripe = async key => { loaded++; assert.equal(key, embedded.publishableKey); return h.stripe; };
    h.trpc = {
        mutate: async (method, input) => { calls.push({ method, input }); return h.create(); },
        query: async (method, input) => {
            calls.push({ method, input });
            return method === 'billing.checkoutStatus' ? h.status() : method === 'billing.topupStatus' ? h.topup() : h.summary();
        },
    };
    h.open = (options = {}) => {
        h.handle = window.sheetApi.openUpgradeSheet({
            container: h.q('#container'), sku: offer.sku, offer, sizes, trpc: h.trpc,
            onDone: () => { done++; }, onClose: () => { closed++; }, loadStripe: h.loadStripe, now: () => time, ...options,
        });
        return h.handle;
    };
    h.cleanup = () => { h.handle?.close(); window.close(); };
    h.q('#opener').focus();
    return h;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('page-level sheet escapes Settings geometry and restores page scrolling on close', async h => {
    const container = h.q('#container');
    container.style.cssText = 'width: 760px; height: 560px; position: static; overflow: hidden;';
    const originalStyle = container.getAttribute('style');
    h.document.body.style.overflow = 'auto';
    h.open();
    await settle();
    const sheet = h.q('[data-role="upgrade-sheet"]');
    const backdrop = sheet.parentElement;
    assert.equal(backdrop.parentElement, h.document.body, 'body owns the backdrop and its dialog');
    assert.equal(container.contains(sheet), false, 'positive ownership is document.body above');
    assert.equal(container.getAttribute('style'), originalStyle);
    assert.equal(h.document.body.style.overflow, 'hidden');
    assert.ok(container.hasAttribute('inert'));
    assert.equal(h.mounted, 1);
    h.handle.close();
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'page-level dialog existed above');
    assert.equal(h.document.body.style.overflow, 'auto');
    assert.equal(container.hasAttribute('inert'), false, 'container was inert while the dialog was open');
    assert.equal(h.destroyed, 1);
});

test('backdrop dismisses idle checkout but preserves confirmation until it finishes', async h => {
    h.summary = async () => free;
    h.open();
    await settle();
    const first = h.q('[data-role="upgrade-sheet"]');
    h.click('.ezil-upgrade-payment');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), first, 'clicks inside the dialog keep it open');
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'the same idle dialog closes on its backdrop');
    assert.equal(h.destroyed, 1);
    h.open();
    await settle();
    h.complete();
    const confirming = h.q('[data-role="upgrade-sheet"]');
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), confirming, 'onComplete protects even the pending status read');
    await settle();
    assert.match(h.text(), /Payment confirmation is pending/);
    assert.ok(h.timers.size > 0);
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), confirming, 'receipt verification also keeps the dialog open');
    assert.equal(h.destroyed, 1, 'only the earlier idle checkout was destroyed');
    h.summary = async () => standard;
    await h.tick(1500);
    assert.ok(h.q('[data-role="upgrade-success"]'));
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'finished confirmation permits backdrop dismissal');
    assert.equal(h.destroyed, 2);
    assert.equal(h.timers.size, 0, 'verification timers existed above');
});

test('redirect polling allows dismissal before completion and protects confirmation until timeout', async h => {
    h.create = async () => ({ mode: 'redirect', sessionId: 'cs_redirect', url: 'https://checkout.stripe.com/test' });
    h.status = async () => ({ status: 'pending' });
    h.open();
    await settle();
    assert.match(h.text(), /Finish in the new tab/);
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'pending hosted checkout was visible above');
    h.status = async () => ({ status: 'complete' });
    h.summary = async () => free;
    h.open();
    await settle();
    assert.match(h.text(), /Payment confirmation is pending/);
    const sheet = h.q('[data-role="upgrade-sheet"]');
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), sheet);
    await h.tick(60000);
    assert.match(h.text(), /Payment confirmation is pending\. Bank payments can take a few days/);
    assert.doesNotMatch(h.text(), /Payment received|You're on/);
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'timeout releases the protected dialog above');
});

test('viewport width controls the compact class at 760px and resize cleanup releases its listener', async h => {
    h.window.innerWidth = 390;
    h.open();
    const backdrop = h.q('.ezil-upgrade-backdrop');
    const summary = h.q('details');
    assert.ok(backdrop.classList.contains('is-compact'));
    assert.equal(summary.open, false, 'desktop expansion is the positive control below');
    assert.equal(h.q('.ezil-upgrade-compact-title').textContent, 'EZiL Standard · $23/month · before applicable tax');
    assert.equal(h.q('.ezil-upgrade-compact-title').hidden, false);
    h.window.innerWidth = 760;
    h.window.dispatchEvent(new h.window.Event('resize'));
    assert.equal(backdrop.classList.contains('is-compact'), false, '390px applied the compact class above');
    assert.equal(summary.open, true);
    assert.equal(h.q('.ezil-upgrade-compact-title').hidden, true, 'compact title was visible above');
    h.window.innerWidth = 759;
    h.window.dispatchEvent(new h.window.Event('resize'));
    assert.ok(backdrop.classList.contains('is-compact'));
    h.handle.close();
    h.window.innerWidth = 1280;
    h.window.dispatchEvent(new h.window.Event('resize'));
    assert.ok(backdrop.classList.contains('is-compact'), 'released listener cannot update the detached backdrop; live resize did above');
    h.open();
    assert.equal(h.q('details').open, true);
    assert.equal(h.q('.ezil-upgrade-backdrop').classList.contains('is-compact'), false, 'the fresh desktop sheet differs from the compact sheet above');
});

test('embedded payment verifies status, waits for the webhook, then Done refreshes and closes', async h => {
    let summaries = 0;
    h.create = async () => ({ ok: true, data: embedded });
    h.summary = async () => ({ ok: true, data: ++summaries === 1 ? free : standard });
    h.open();
    assert.equal(h.q('[role="dialog"]').getAttribute('aria-modal'), 'true');
    await settle();
    assert.equal(h.mounted, 1);
    assert.equal(h.calls[0].method, 'billing.createCheckout');
    assert.equal(h.calls[0].input.sku, 'standard_monthly_v2');
    h.complete();
    assert.match(h.text(), /Confirming your payment…/);
    await settle();
    assert.equal(h.count('billing.checkoutStatus'), 1);
    assert.equal(h.calls.find(call => call.method === 'billing.checkoutStatus').input.sessionId, 'cs_test');
    assert.equal(h.q('[data-role="upgrade-success"]'), null, 'free summary cannot grant Standard; positive control after webhook below');
    assert.ok(h.timers.size > 0, 'confirmation has scheduled its next read and deadline');
    await h.tick(1500);
    assert.ok(h.q('[data-role="upgrade-success"]'));
    assert.match(h.text(), /You're on EZiL Standard/);
    assert.match(h.text(), /63 standard-hours each billing period/);
    assert.ok(h.q('[data-action="done"]'));
    h.click('[data-action="done"]');
    assert.equal(h.done, 1);
    assert.equal(h.destroyed, 1);
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null, 'positive dialog control above');
    assert.equal(h.timers.size, 0, 'confirmation scheduled timers before success');
    assert.equal(h.document.activeElement, h.q('#opener'));
});

test('double open shares one pending checkout; closing and reopening starts a fresh session', async h => {
    const pending = deferred();
    h.create = () => pending.promise;
    const first = h.open();
    assert.equal(h.open(), first);
    assert.equal(h.count('billing.createCheckout'), 1);
    first.close();
    pending.resolve(embedded);
    await settle();
    assert.equal(h.loaded, 0, 'closed response must not load Stripe; reopened positive control below');
    h.create = async () => embedded;
    h.open();
    await settle();
    assert.equal(h.count('billing.createCheckout'), 2);
    assert.equal(h.loaded, 1);
    assert.equal(h.mounted, 1);
});

test('close during confirmation destroys checkout and cancels every polling timer', async h => {
    h.status = async () => ({ status: 'pending' });
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.equal(h.count('billing.checkoutStatus'), 1);
    assert.equal(h.timers.size, 2, 'poll and deadline are both active');
    h.click('[data-action="close-sheet"]');
    assert.equal(h.destroyed, 1);
    assert.equal(h.timers.size, 0);
    await h.tick(60000);
    assert.equal(h.count('billing.checkoutStatus'), 1, 'positive query above must not recur after close');
    assert.equal(h.document.activeElement, h.q('#opener'));
});

test('late Stripe initialization is destroyed without mounting into a reopened sheet', async h => {
    const initialization = deferred();
    h.stripe.initEmbeddedCheckout = () => initialization.promise;
    h.open();
    await settle();
    h.handle.close();
    initialization.resolve(h.instance);
    await settle();
    assert.equal(h.destroyed, 1);
    assert.equal(h.mounted, 0, 'late closed initialization must not mount; next open is positive control');
    h.stripe.initEmbeddedCheckout = async () => h.instance;
    h.open();
    await settle();
    assert.equal(h.mounted, 1);
});

test('current Stripe.js createEmbeddedCheckoutPage is preferred over the legacy initializer', async h => {
    let legacyCalls = 0;
    h.stripe.initEmbeddedCheckout = async () => { legacyCalls++; return h.instance; };
    h.stripe.createEmbeddedCheckoutPage = async ({ fetchClientSecret }) => {
        assert.ok(await fetchClientSecret());
        return h.instance;
    };
    h.open();
    await settle();
    assert.equal(h.mounted, 1, 'the new initializer mounts the form');
    assert.equal(legacyCalls, 0, 'legacy initializer is only a fallback (positive control: every other test uses it alone)');
});

test('Stripe load failure retries the loader without creating another checkout', async h => {
    let attempts = 0;
    h.open({ loadStripe: async () => { if ( ++attempts === 1 ) throw new Error('offline'); return h.stripe; } });
    await settle();
    assert.match(h.text(), /Couldn't load the secure payment form — Try again/);
    assert.equal(h.mounted, 0, 'failed load cannot mount; Retry below does mount');
    h.click('[data-action="retry"]');
    await settle();
    assert.equal(attempts, 2);
    assert.equal(h.mounted, 1);
    assert.equal(h.count('billing.createCheckout'), 1);
});

for ( const kind of ['linked-accounts', 'universal-link-modal', 'embedded-checkout-modal'] ) {
    test(`simulated ${kind} portal closes back into the same embedded checkout before payment`, async h => {
        h.status = async () => ({ status: 'pending', paymentStatus: 'unpaid' });
        h.summary = async () => free;
        h.open();
        await settle();
        const sheet = h.q('[data-role="upgrade-sheet"]');
        const embeddedFrame = h.q('#ezil-embedded-checkout iframe');
        embeddedFrame.focus();
        const portal = providerPortal(h, stripeModalURL(kind));
        await settle();
        assert.equal(h.document.activeElement, portal.iframe, 'the simulated provider receives focus');
        assert.equal(sheet.getAttribute('aria-modal'), 'false');
        assert.ok(sheet.hasAttribute('inert'));
        assert.equal(portal.root.hasAttribute('inert'), false);
        const escape = new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        portal.iframe.dispatchEvent(escape);
        assert.equal(escape.defaultPrevented, false, 'provider Escape is not intercepted by the parent sheet');
        assert.equal(h.q('[data-role="upgrade-sheet"]'), sheet);
        assert.equal(h.closed, 0);
        // Simulated provider teardown after Bank → Success → Agree and continue.
        // No Stripe cross-origin content is read or driven by this fixture.
        portal.root.remove();
        await settle();
        assert.equal(sheet.getAttribute('aria-modal'), 'true');
        assert.equal(sheet.hasAttribute('inert'), false);
        assert.equal(h.document.activeElement, embeddedFrame);
        await h.tick(4000);
        assert.equal(h.q('#ezil-embedded-checkout iframe'), embeddedFrame);
        assert.equal(h.q('#ezil-embedded-checkout').hidden, false);
        assert.equal(h.q('[data-role="upgrade-success"]'), null, 'bank-link success is not checkout payment');
        assert.equal(h.count('billing.summary'), 0);
        assert.equal(h.count('billing.createCheckout'), 1);
        assert.equal(h.mounted, 1);
        assert.equal(h.destroyed, 0);
        h.status = async () => ({ status: 'complete', paymentStatus: 'paid' });
        h.complete();
        await settle();
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        h.summary = async () => standard;
        await h.tick(1500);
        assert.ok(h.q('[data-role="upgrade-success"]'));
        assert.equal(h.count('billing.createCheckout'), 1);
    });
}

test('Stripe loader can preload a hidden Link portal and show it later without losing ownership', async h => {
    let portal;
    h.open({ loadStripe: async () => {
        portal = providerPortal(h, stripeModalURL('universal-link-modal'));
        portal.root.hidden = true;
        return h.stripe;
    } });
    await settle();
    const sheet = h.q('[data-role="upgrade-sheet"]');
    const embeddedFrame = h.q('#ezil-embedded-checkout iframe');
    embeddedFrame.focus();
    assert.equal(sheet.getAttribute('aria-modal'), 'true', 'a hidden preload does not suspend the sheet');
    portal.root.hidden = false;
    await settle();
    assert.equal(portal.root.hasAttribute('inert'), false);
    assert.equal(sheet.getAttribute('aria-modal'), 'false');
    assert.equal(h.document.activeElement, portal.iframe);
    portal.root.hidden = true;
    await settle();
    assert.equal(sheet.getAttribute('aria-modal'), 'true');
    assert.equal(h.document.activeElement, embeddedFrame);
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.mounted, 1);
    assert.equal(h.destroyed, 0);
});

test('Stripe mount can preload its embedded modal with hidden visibility and later continue the same checkout', async h => {
    let portal;
    const mount = h.instance.mount;
    h.instance.mount = selector => {
        portal = providerPortal(h, stripeModalURL('embedded-checkout-modal'));
        portal.iframe.name = 'embedded-checkout-modals';
        portal.root.style.cssText = 'visibility: hidden; opacity: 0;';
        mount(selector);
    };
    h.open();
    await settle();
    const sheet = h.q('[data-role="upgrade-sheet"]');
    const embeddedFrame = h.q('#ezil-embedded-checkout iframe');
    embeddedFrame.focus();
    assert.equal(sheet.getAttribute('aria-modal'), 'true');
    portal.root.style.cssText = 'visibility: visible; opacity: 1;';
    await settle();
    assert.equal(portal.root.hasAttribute('inert'), false);
    assert.equal(sheet.getAttribute('aria-modal'), 'false');
    assert.equal(h.document.activeElement, portal.iframe);
    portal.root.style.cssText = 'visibility: hidden; opacity: 0;';
    await settle();
    assert.equal(sheet.getAttribute('aria-modal'), 'true');
    assert.equal(h.document.activeElement, embeddedFrame);
    assert.equal(h.q('#ezil-embedded-checkout iframe'), embeddedFrame);
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.mounted, 1);
    assert.equal(h.destroyed, 0);
});

test('the card 3-D Secure challenge frame (both hashes seen in the public Stripe.js asset) is exempt like the other modal families; fingerprint and other 3DS families are not', async h => {
    h.open();
    await settle();
    const sheet = h.q('[data-role="upgrade-sheet"]');
    for ( const hash of ['83d79dd1848b8340a7352627866559b5', '1f5879f0ae81e95dfa2ef27073cf759c'] ) {
        const portal = providerPortal(h, `https://js.stripe.com/v3/three-ds-2-challenge-${hash}.html?locale=en#test`);
        await settle();
        assert.equal(portal.root.hasAttribute('inert'), false, hash);
        assert.equal(sheet.getAttribute('aria-modal'), 'false', hash);
        assert.equal(h.document.activeElement, portal.iframe, hash);
        portal.root.remove();
        await settle();
        assert.equal(sheet.getAttribute('aria-modal'), 'true', hash);
        assert.equal(sheet.hasAttribute('inert'), false, hash);
    }
    for ( const family of ['three-ds-2-fingerprint', 'standalone-3ds-challenge', 'standalone-3ds-fingerprinting', 'authorize-with-url-inner'] ) {
        const portal = providerPortal(h, `https://js.stripe.com/v3/${family}-${'a'.repeat(32)}.html`);
        await settle();
        assert.ok(portal.root.hasAttribute('inert'), family);
        assert.equal(sheet.getAttribute('aria-modal'), 'true', family);
        portal.root.remove();
        await settle();
    }
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.destroyed, 0);
});

test('Stripe portal matcher requires the exact trusted origin and known modal path, without srcdoc', async h => {
    h.open();
    await settle();
    const valid = stripeModalURL();
    const rejected = [
        valid.replace('https:', 'http:'),
        valid.replace('js.stripe.com', 'js.stripe.com.evil.test'),
        valid.replace('js.stripe.com', 'evil.test'),
        valid.replace('js.stripe.com', 'js.stripe.com:444'),
        valid.replace('js.stripe.com', 'user:password@js.stripe.com'),
        valid.replace('/v3/', '/v2/'),
        valid.replace('linked-accounts', 'some-other-frame'),
        valid.replace('a'.repeat(32), 'a'.repeat(31)),
        valid.replace('a'.repeat(32), 'z'.repeat(32)),
        stripeModalURL('embedded-checkout-modal').replace('a'.repeat(40), 'a'.repeat(39)),
        stripeModalURL('embedded-checkout-modal').replace('a'.repeat(40), 'a'.repeat(41)),
        stripeModalURL('embedded-checkout-modal').replace('a'.repeat(40), 'a'.repeat(42)),
        stripeModalURL('embedded-checkout-modal').replace('embedded-checkout-modal-', 'embedded-checkout-modal-extra-'),
        'https://js.stripe.com/v3',
        'https://hooks.stripe.com/three-d-secure',
        // The 3-D Secure challenge family is exact too: a hidden fingerprint frame must never take modal focus, and the hash is 32 lowercase hex.
        `https://js.stripe.com/v3/three-ds-2-fingerprint-${'a'.repeat(32)}.html`,
        `https://js.stripe.com/v3/three-ds-2-challenge-${'a'.repeat(31)}.html`,
        `https://js.stripe.com/v3/three-ds-2-challenge-${'a'.repeat(33)}.html`,
        `https://js.stripe.com/v3/three-ds-2-challenge-${'z'.repeat(32)}.html`,
        `https://js.stripe.com/v3/three-ds-2-challenge-modal-${'a'.repeat(32)}.html`,
        'about:blank',
        'data:text/html,Stripe',
    ];
    for ( const src of rejected ) {
        const portal = providerPortal(h, src);
        portal.root.className = '__PrivateStripeElement stripe-modal';
        await settle();
        assert.ok(portal.root.hasAttribute('inert'), src);
        assert.equal(h.q('[data-role="upgrade-sheet"]').getAttribute('aria-modal'), 'true', src);
        portal.root.remove();
        await settle();
    }
    const forged = providerPortal(h, valid);
    forged.iframe.setAttribute('srcdoc', '<p>Unrelated content</p>');
    await settle();
    assert.ok(forged.root.hasAttribute('inert'));
    forged.root.remove();
    const accepted = providerPortal(h, valid);
    await settle();
    assert.equal(accepted.root.hasAttribute('inert'), false, 'exact URL is the positive control');
    assert.equal(h.document.activeElement, accepted.iframe);
    accepted.iframe.src = 'https://unrelated.example.test';
    await settle();
    assert.ok(accepted.root.hasAttribute('inert'), 'changing ownership revokes the exception');
    assert.equal(h.q('[data-role="upgrade-sheet"]').getAttribute('aria-modal'), 'true');
    accepted.iframe.src = valid;
    await settle();
    assert.equal(h.document.activeElement, accepted.iframe);
    accepted.iframe.setAttribute('srcdoc', '<p>Changed ownership</p>');
    await settle();
    assert.ok(accepted.root.hasAttribute('inert'), 'srcdoc appearing on an active frame revokes the exception');
    assert.equal(h.q('[data-role="upgrade-sheet"]').getAttribute('aria-modal'), 'true');
});

for ( const phase of ['initialization', 'mount'] ) {
    test(`failed Stripe ${phase} releases provider ownership; Retry reuses the checkout session`, async h => {
        let portal;
        const initialize = h.stripe.initEmbeddedCheckout;
        const mount = h.instance.mount;
        if ( phase === 'initialization' ) h.stripe.initEmbeddedCheckout = async () => {
            portal = providerPortal(h);
            throw new Error('Simulated initialization failure');
        };
        else h.instance.mount = () => {
            portal = providerPortal(h);
            throw new Error('Simulated mount failure');
        };
        h.open();
        await settle();
        assert.match(h.text(), /Couldn't load the secure payment form/);
        assert.ok(portal.root.hasAttribute('inert'), 'failed provider no longer bypasses the billing trap');
        assert.equal(h.q('[data-role="upgrade-sheet"]').getAttribute('aria-modal'), 'true');
        h.stripe.initEmbeddedCheckout = initialize;
        h.instance.mount = mount;
        h.click('[data-action="retry"]');
        await settle();
        assert.equal(h.mounted, 1);
        assert.equal(h.count('billing.createCheckout'), 1);
        assert.ok(portal.root.hasAttribute('inert'), 'old provider root is not adopted on Retry');
        const next = providerPortal(h);
        await settle();
        assert.equal(next.root.hasAttribute('inert'), false);
        assert.equal(h.document.activeElement, next.iframe);
        h.handle.close();
        assert.equal(h.closed, 0, 'provider hide must run before checkout destruction');
        assert.ok(h.q('[data-role="upgrade-sheet"]'));
        next.root.remove();
        await h.tick(0);
        assert.equal(h.closed, 1);
        assert.equal(h.document.activeElement, h.q('#opener'));
    });
}

test('closing during a simulated provider modal waits for provider tabindex and scroll restoration', async h => {
    const opener = h.q('#opener');
    opener.setAttribute('tabindex', '3');
    h.document.body.style.overflow = 'auto';
    h.status = async () => ({ status: 'pending', paymentStatus: 'unpaid' });
    h.open();
    await settle();
    const handle = h.handle;
    const sheet = h.q('[data-role="upgrade-sheet"]');
    const embeddedFrame = h.q('#ezil-embedded-checkout iframe');
    embeddedFrame.focus();
    const portal = providerPortal(h, stripeModalURL('embedded-checkout-modal'));
    // Simulate only the SDK's documented parent-page modal side effects. No
    // Stripe cross-origin DOM is accessed or driven by this test.
    opener.setAttribute('tabindex', '-1');
    h.document.body.style.overflow = 'clip';
    await settle();
    const destroy = h.instance.destroy;
    h.instance.destroy = () => {
        assert.equal(portal.root.hidden, true, 'provider hide finishes before destroy');
        assert.equal(opener.getAttribute('tabindex'), '3', 'provider restores its own tab stops');
        assert.equal(h.document.body.style.overflow, 'hidden', 'provider restores the sheet scroll lock before sheet disposal');
        destroy();
    };
    handle.close();
    handle.close();
    assert.equal(h.closed, 0);
    assert.equal(h.destroyed, 0);
    assert.equal(h.q('[data-role="upgrade-sheet"]'), sheet);
    assert.equal(h.open(), handle, 'pending close keeps the document checkout reservation');
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.mounted, 1);
    portal.root.hidden = true;
    // The provider hide routine restores scroll synchronously and schedules its
    // tabindex restoration before the sheet's queued destruction task.
    h.document.body.style.overflow = 'hidden';
    h.window.setTimeout(() => opener.setAttribute('tabindex', '3'), 0);
    await h.tick(0);
    assert.equal(h.closed, 1);
    assert.equal(h.destroyed, 1);
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null);
    assert.equal(h.document.body.style.overflow, 'auto');
    assert.equal(opener.getAttribute('tabindex'), '3');
    assert.equal(opener.hasAttribute('inert'), false);
    assert.equal(h.document.activeElement, opener);
    assert.equal(h.timers.size, 0);
    handle.close();
    assert.equal(h.closed, 1);
    assert.equal(h.destroyed, 1);
});

test('redirect checkout opens a safe new tab and polls pending → complete every 1.5 seconds', async h => {
    h.create = async () => ({ mode: 'redirect', sessionId: 'cs_redirect', url: 'https://checkout.stripe.com/test' });
    let polls = 0;
    h.status = async () => ({ status: ++polls === 1 ? 'pending' : 'complete' });
    h.open();
    await settle();
    assert.deepEqual(h.opens, [['https://checkout.stripe.com/test', '_blank', 'noopener']]);
    assert.match(h.text(), /Finish in the new tab/);
    assert.equal(h.count('billing.checkoutStatus'), 1);
    assert.equal(h.count('billing.summary'), 0, 'pending checkout cannot fetch grants; complete control below');
    await h.tick(1499);
    assert.equal(h.count('billing.checkoutStatus'), 1);
    await h.tick(1);
    assert.equal(h.count('billing.checkoutStatus'), 2);
    assert.equal(h.count('billing.summary'), 1);
    assert.ok(h.q('[data-role="upgrade-success"]'));
});

test('summary that never grants Standard gets the honest timeout, not a success claim', async h => {
    h.summary = async () => free;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.ok(h.timers.size > 0);
    await h.tick(59999);
    assert.match(h.text(), /Payment confirmation is pending/);
    await h.tick(1);
    assert.match(h.text(), /Payment confirmation is pending\. Bank payments can take a few days/);
    assert.match(h.text(), /Check Settings → Billing for updates/);
    assert.doesNotMatch(h.text(), /Payment received|You're on/);
    assert.equal(h.q('[data-role="upgrade-success"]'), null, 'a timely Standard response supplies the success control below');
    assert.equal(h.timers.size, 0, 'deadline was active above');
    const reads = h.count('billing.summary');
    await h.tick(60000);
    assert.equal(h.count('billing.summary'), reads, 'positive summary reads stop at the deadline');
    h.handle.close();
    h.summary = async () => standard;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.ok(h.q('[data-role="upgrade-success"]'), 'a timely Standard summary does produce success');
});

test('hung status and late summary cannot outrun the total deadline', async h => {
    const pending = deferred();
    h.status = () => pending.promise;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.equal(h.count('billing.checkoutStatus'), 1);
    await h.tick(60000);
    assert.match(h.text(), /We could not confirm your payment yet/);
    pending.resolve({ status: 'complete' });
    await settle();
    assert.equal(h.count('billing.summary'), 0, 'late status cannot restart polling; timely status reads summary below');
    h.handle.close();
    h.status = async () => ({ status: 'complete' });
    const summary = deferred();
    h.summary = () => summary.promise;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.equal(h.count('billing.summary'), 1);
    await h.tick(60000);
    summary.resolve(standard);
    await settle();
    assert.match(h.text(), /Payment confirmation is pending/);
    assert.doesNotMatch(h.text(), /Payment received|You're on/);
    assert.equal(h.q('[data-role="upgrade-success"]'), null, 'timely Standard response succeeds in the control below');
    h.handle.close();
    h.summary = async () => standard;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.ok(h.q('[data-role="upgrade-success"]'));
});

test('createCheckout errors are escaped inline and Retry creates a working session', async h => {
    let attempts = 0;
    h.create = async () => ++attempts === 1 ? { ok: false, message: '<img src=x onerror=alert(1)> unavailable' } : embedded;
    h.open();
    await settle();
    assert.match(h.text(), /Could not reach billing. Try again./);
    assert.equal(h.q('[data-role="checkout-state"] img'), null, 'unrecognized server errors map to safe fallback copy');
    assert.equal(h.q('[data-action="retry"]').textContent, 'Retry');
    h.click('[data-action="retry"]');
    await settle();
    assert.equal(h.count('billing.createCheckout'), 2);
    assert.equal(h.mounted, 1);
});

test('focus is trapped in both directions, ESC restores focus and background interactivity', async h => {
    h.create = async () => { throw new Error('Checkout unavailable.'); };
    h.open();
    await settle();
    const close = h.q('[data-action="close-sheet"]');
    const retry = h.q('[data-action="retry"]');
    assert.equal(h.document.activeElement, close);
    assert.ok(h.q('#opener').hasAttribute('inert'));
    h.key('Tab', true);
    assert.equal(h.document.activeElement, retry);
    h.key('Tab');
    assert.equal(h.document.activeElement, close);
    h.q('#opener').focus();
    assert.equal(h.document.activeElement, close);
    h.q('[data-focus-edge="start"]').focus();
    assert.equal(h.document.activeElement, retry);
    h.q('[data-focus-edge="end"]').focus();
    assert.equal(h.document.activeElement, close);
    h.key('Escape');
    assert.equal(h.q('[role="dialog"]'), null, 'dialog existed and accepted focus above');
    assert.equal(h.document.activeElement, h.q('#opener'));
    assert.equal(h.q('#opener').hasAttribute('inert'), false, 'inert was set above');
});

test('removing the Settings container performs the same cleanup as close', async h => {
    h.summary = async () => free;
    h.open();
    await settle();
    h.complete();
    await settle();
    assert.ok(h.timers.size > 0);
    h.q('#container').remove();
    await settle();
    assert.equal(h.destroyed, 1);
    assert.equal(h.timers.size, 0, 'live confirmation timers existed above');
    assert.equal(h.document.activeElement, h.q('#opener'));
});

test('deep-link parsing consumes only billing intent and preserves other parameters', async h => {
    const parse = search => JSON.parse(JSON.stringify(h.window.sheetApi.parseBillingDeepLink(search)));
    assert.deepEqual(parse('?settings=billing&upgrade=pro&view=files&view=recent'), {
        initialTab: 'billing', openUpgrade: true, search: '?view=files&view=recent',
    });
    assert.deepEqual(parse('?settings=billing'), { initialTab: 'billing', openUpgrade: false, search: '' });
    assert.equal(parse('?settings=account&upgrade=pro'), null, 'matching billing intent accepted above');
    assert.equal(parse('?upgrade=pro'), null, 'upgrade requires matching billing intent above');
    assert.equal(parse('?settings=billing&upgrade=team').openUpgrade, false, 'pro is accepted above');
    assert.equal(parse('?settings=%62illing&upgrade=%70ro').openUpgrade, true);
});

test('Premium benefits link (benefit=premium) only asks Billing to focus the activation: it never arms a purchase', async h => {
    const parse = search => JSON.parse(JSON.stringify(h.window.sheetApi.parseBillingDeepLink(search)));
    assert.deepEqual(parse('?settings=billing&benefit=premium&view=files'), {
        initialTab: 'billing', openUpgrade: false, search: '?view=files', focusBenefit: true,
    });
    assert.equal(parse('?settings=billing&benefit=premium').openUpgrade, false, 'never the paid Standard → Premium sheet');
    assert.equal(parse('?settings=billing&benefit=other').focusBenefit, undefined);
    assert.equal(parse('?settings=billing&benefit=other').search, '', 'the key is consumed, whatever its value');
    assert.equal(parse('?settings=account&benefit=premium'), null, 'billing intent required');
    // The paid upgrade link is unchanged.
    assert.equal(parse('?settings=billing&upgrade=premium').openUpgrade, 'premium_monthly_v3');
    assert.equal(parse('?settings=billing&upgrade=premium').focusBenefit, undefined);
});

test('promoter-link parsing carries one canonical alias, keeps it in the address bar, and marks a repeated or malformed one invalid', async h => {
    const parse = search => JSON.parse(JSON.stringify(h.window.sheetApi.parseBillingDeepLink(search)));
    assert.deepEqual(parse('?settings=billing&coupon=MidHun&view=files'), { initialTab: 'billing', openUpgrade: false, search: '?coupon=MidHun&view=files', couponAlias: 'midhun' });
    assert.equal(parse('?settings=billing&coupon=ab').couponAlias, 'ab');
    for ( const bad of ['?settings=billing&coupon=a&coupon=b', '?settings=billing&coupon=bad%20alias', '?settings=billing&coupon=', '?settings=billing&coupon=a', '?settings=billing&coupon=mid_hun',
        `?settings=billing&coupon=${'x'.repeat(33)}`, '?settings=billing&coupon_entry=invalid',
        '?settings=billing&coupon_entry=unavailable', '?settings=billing&coupon_entry=unknown', '?settings=billing&coupon_entry=', '?settings=billing&coupon_entry', '?settings=billing&coupon_entry=invalid&coupon_entry=x'] ) {
        const parsed = parse(bad);
        assert.equal(parsed.couponInvalid, true, bad);
        assert.equal(parsed.couponAlias, undefined, bad);
        assert.ok(!parsed.search.includes('coupon_entry'), 'the one-shot flag is consumed');
    }
    assert.equal(parse('?settings=billing').couponAlias, undefined);
    assert.equal(parse('?settings=billing').couponInvalid, undefined);
    assert.equal(parse('?coupon=midhun'), null, 'a coupon alone is not a billing link');
});

test('AI credits deep-link cleanup preserves unrelated query parameters', async h => {
    const parse = search => JSON.parse(JSON.stringify(h.window.sheetApi.parseBillingDeepLink(search)));
    assert.deepEqual(parse('?settings=billing&section=ai-credits&view=files&view=recent'), {
        initialTab: 'billing', openUpgrade: false, search: '?view=files&view=recent',
    });
    assert.equal(parse('?settings=billing&section=ai-credits&reason=insufficient_credits&view=files').search, '?view=files');
    assert.equal(parse('?settings=billing&section=ai-credits&reason=other').search, '?reason=other', 'only the recovery hint goes');
    assert.equal(parse('?settings=billing&reason=insufficient_credits').search, '?reason=insufficient_credits', 'not without its section');
    assert.equal(parse('?settings=billing&section=unknown').search, '?section=unknown');
    assert.equal(parse('?settings=account&section=ai-credits'), null);
});

test('AI pack checkout uses the exact SKU and mode-free embedded response with one-time copy', async h => {
    h.create = async () => ({ ok: true, data: topupSession });
    const first = h.open({ sku: pack.sku, pack, offer: undefined, sizes: undefined });
    const same = h.open({ sku: pack.sku, pack, offer: undefined, sizes: undefined });
    await settle();
    assert.equal(same, first);
    assert.equal(h.count('billing.createTopupCheckout'), 1);
    assert.equal(h.count('billing.createCheckout'), 0);
    assert.equal(JSON.stringify(h.calls[0].input), JSON.stringify({ sku: pack.sku }));
    assert.equal(h.mounted, 1);
    assert.match(h.text(), /Add AI credits/);
    assert.match(h.text(), /2,000 AI credits/);
    assert.match(h.text(), /One-time payment/);
    assert.equal(h.q('[data-role="price"]').textContent, '$10');
    assert.doesNotMatch(h.text(), /Subscribe|\/month|Renews|standard-hours/);
    assert.equal(h.opens.length, 0);
    h.handle.close();
    assert.equal(h.document.activeElement, h.q('#opener'));
    assert.equal(h.destroyed, 1);
});

// Synthetic fixtures only: a fake session, fake receipts and a fake balance for a fixture user.
const credited = { status: 'complete', paymentStatus: 'paid', fulfillment: 'credited', credits: pack.aiCredits };
const withAccount = (remainingMicro, userId = 'fixture-user') => {
    const summary = summaryV3();
    summary.ai.account = { userId, remainingMicro, totalMicro: remainingMicro, labelled: false, grants: [] };
    return summary;
};
for ( const paymentStatus of ['paid', 'no_payment_required', 'unpaid', null] ) {
    test(`AI pack with ${paymentStatus} is never credited by payment alone: only a delivered receipt finishes`, async h => {
        h.create = async () => topupSession;
        h.status = async () => ({ status: 'complete', paymentStatus, sku: pack.sku });
        h.topup = async () => ({ status: 'complete', paymentStatus, fulfillment: paymentStatus === 'paid' ? 'processing' : 'awaiting_payment', credits: null });
        h.summary = async () => summaryV3();
        h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
        assert.equal(h.calls.find(call => call.method === 'billing.topupStatus').input.sessionId, topupSession.sessionId);
        assert.equal(h.count('billing.summary'), 0, 'no balance refresh before the receipt is delivered');
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        assert.doesNotMatch(h.text(), /You're on|credits added|Your plan updates/);
        assert.match(h.text(), paymentStatus === 'paid' ? /Payment received\. Adding your AI credits/
            : paymentStatus === 'unpaid' ? /Bank payments can take a few days\. Your AI credits update after payment is confirmed/
            : /Your AI credits update after payment is confirmed/);
        await h.tick(60000);
        if ( paymentStatus === 'paid' ) {
            assert.match(h.text(), /Payment received, but we couldn't confirm your AI credits yet\. You don't need to pay again\./);
            assert.doesNotMatch(h.text(), /Adding your AI credits|credits added/);
        } else assert.match(h.text(), /Check Settings → Billing for updates/);
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        h.click('[data-action="return-to-billing"]');
        assert.equal(h.count('billing.createTopupCheckout'), 1);
        assert.equal(h.done, 1);
        assert.equal(h.closed, 1);
        assert.equal(h.document.activeElement, h.q('#opener'));
    });
}

test('AI pack: processing → credited refreshes the balance once and shows the signed-in person\'s new balance', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => ({ status: 'complete', paymentStatus: 'paid', fulfillment: 'processing', credits: null });
    h.summary = async () => withAccount('4718550000');
    h.open({ sku: pack.sku, pack, userId: 'fixture-user' }); await settle(); h.complete(); await settle();
    assert.match(h.text(), /Payment received\. Adding your AI credits…/);
    assert.equal(h.count('billing.summary'), 0);
    h.topup = async () => credited;
    await h.tick(1500);
    assert.ok(h.q('[data-role="upgrade-success"]'));
    assert.match(h.text(), /2,000 AI credits added/);
    assert.equal(h.q('[data-role="topup-new-balance"]').textContent, 'Your balance is now 4,718 credits.');
    assert.equal(h.count('billing.summary'), 1);
    assert.equal(h.document.activeElement, h.q('[data-action="done"]'));
    h.click('[data-action="done"]');
    assert.equal(h.done, 1);
    assert.equal(h.count('billing.createTopupCheckout'), 1, 'one checkout, one grant');
});

test('AI pack success never shows another person\'s balance', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => credited;
    h.summary = async () => withAccount('999000000', 'someone-else');
    h.open({ sku: pack.sku, pack, userId: 'fixture-user' }); await settle(); h.complete(); await settle();
    assert.ok(h.q('[data-role="upgrade-success"]'));
    assert.equal(h.q('[data-role="topup-new-balance"]').textContent, 'Check your AI credits in Billing.');
    assert.doesNotMatch(h.text(), /999/);
});

test('AI pack: paid but not credited by the 60 s deadline promises no credits and says not to pay again', async h => {
    // A webhook can park a paid top-up before any receipt exists (QA M1); the server still reports processing.
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => ({ status: 'complete', paymentStatus: 'paid', fulfillment: 'processing', credits: null });
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    assert.match(h.text(), /Payment received\. Adding your AI credits…/, 'before the deadline the receipt may still be delivered');
    await h.tick(59999);
    assert.match(h.text(), /Adding your AI credits…/);
    await h.tick(1);
    const copy = h.q('[data-role="checkout-state"] p').textContent;
    assert.equal(copy, "Payment received, but we couldn't confirm your AI credits yet. You don't need to pay again. Check Settings → Billing for your balance, and contact support if the credits don't appear.");
    assert.doesNotMatch(h.text(), /Adding your AI credits|credits added|couldn't be added automatically/, 'no promise and no inferred review outcome');
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.equal(h.q('[data-action="retry"]'), null, 'never offers another payment');
    assert.equal(h.timers.size, 0, 'polling stops at the deadline');
    const reads = h.count('billing.topupStatus');
    await h.tick(60000);
    assert.equal(h.count('billing.topupStatus'), reads);
    assert.equal(h.count('billing.summary'), 0);
    h.click('[data-action="return-to-billing"]');
    assert.equal(h.done, 1);
    assert.equal(h.count('billing.createTopupCheckout'), 1);
});

test('AI pack: a delivery that needs review says so and never claims credits or asks to pay again', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => ({ status: 'complete', paymentStatus: 'paid', fulfillment: 'review', credits: null });
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.match(h.text(), /couldn't be added automatically\. You don't need to pay again/);
    assert.equal(h.timers.size, 0, 'no polling after the review answer');
    assert.equal(h.count('billing.summary'), 0);
    h.click('[data-action="return-to-billing"]');
    assert.equal(h.done, 1);
});

test('AI pack: an expired session is a failed checkout with nothing charged; unknown fulfilment keeps waiting', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => ({ status: 'complete', paymentStatus: 'paid', fulfillment: 'surprise', credits: 5 });
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    assert.equal(h.q('[data-role="upgrade-success"]'), null, 'an unknown fulfilment is not credited');
    h.topup = async () => ({ status: 'expired', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment', credits: null });
    await h.tick(1500);
    assert.match(h.text(), /This checkout expired before payment, so you were not charged/);
    assert.equal(h.timers.size, 0);
});

test('AI pack: closing before payment finishes reports a cancel once; closing after success does not', async h => {
    let cancels = 0;
    h.create = async () => topupSession;
    h.open({ sku: pack.sku, pack, onCancel: () => { cancels++; } }); await settle();
    h.handle.close();
    assert.equal(cancels, 1);
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => credited;
    h.summary = async () => summaryV3();
    h.open({ sku: pack.sku, pack, onCancel: () => { cancels++; } }); await settle(); h.complete(); await settle();
    assert.ok(h.q('[data-role="upgrade-success"]'));
    h.click('[data-action="done"]');
    assert.equal(cancels, 1);
});

// Hosted staging run, 2026-11-26: the dialog said "Your balance is now …", × closed it, and Billing kept the old
// balance. Once the server has credited a top-up, every way out of the dialog asks Billing for one re-read.
const paidTopup = fulfillment => ({ status: 'complete', paymentStatus: 'paid', fulfillment, credits: null });
const LEAVE = {
    '×': h => h.click('[data-action="close-sheet"]'),
    Escape: h => h.key('Escape'),
    'the backdrop': h => h.click('.ezil-upgrade-backdrop'),
    Done: h => h.click('[data-action="done"]'),
};
for ( const [way, leave] of Object.entries(LEAVE) ) {
    test(`AI pack: a credited top-up left by ${way} asks Billing to re-read exactly once`, async h => {
        const pending = [];
        let cancels = 0;
        h.create = async () => topupSession;
        h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
        h.topup = async () => credited;
        h.summary = async () => withAccount('4718550000');
        h.open({ sku: pack.sku, pack, userId: 'fixture-user', onUnconfirmed: value => pending.push(value), onCancel: () => { cancels++; } });
        await settle(); h.complete(); await settle();
        assert.equal(h.q('[data-role="topup-new-balance"]').textContent, 'Your balance is now 4,718 credits.');
        assert.equal(h.q('[data-action="done"]').textContent, 'Done');
        assert.equal(h.done, 0, 'nothing is asked of Billing while the dialog is open');
        leave(h);
        assert.equal(h.q('[data-role="upgrade-sheet"]'), null, `${way} closes the dialog`);
        assert.equal(h.done, 1);
        h.handle.close(); h.handle.close();
        await h.tick(60000);
        assert.equal(h.done, 1, 'a repeated close and elapsed time ask nothing more');
        assert.equal(h.closed, 1);
        assert.equal(pending.length, 0, 'a credited top-up is never handed to the watch');
        assert.equal(cancels, 0);
        assert.equal(h.destroyed, 1);
        assert.equal(h.timers.size, 0);
        assert.equal(h.document.activeElement, h.q('#opener'));
    });
}

test('AI pack: credited while the dialog is still reading the balance, × asks Billing to re-read once', async h => {
    const read = deferred();
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => credited;
    h.summary = () => read.promise;
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.match(h.text(), /Payment received\. Adding your AI credits…/);
    h.click('[data-action="close-sheet"]');
    assert.equal(h.done, 1);
    read.resolve(summaryV3()); await settle(); await h.tick(60000);
    assert.equal(h.done, 1, 'the late balance read changes nothing');
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null);
    assert.equal(h.closed, 1);
});

for ( const way of ['×', 'Back to Billing'] ) {
    test(`AI pack: credited but the balance unreadable until the deadline, ${way} asks Billing to re-read once`, async h => {
        const pending = [];
        h.create = async () => topupSession;
        h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
        h.topup = async () => credited;
        h.summary = async () => { throw new Error('offline'); };
        h.open({ sku: pack.sku, pack, onUnconfirmed: value => pending.push(value) }); await settle(); h.complete(); await h.tick(60000);
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        assert.match(h.text(), /Check Settings → Billing for updates/);
        h.click(way === '×' ? '[data-action="close-sheet"]' : '[data-action="return-to-billing"]');
        h.handle.close();
        assert.equal(h.done, 1);
        assert.equal(h.closed, 1);
        assert.equal(pending.length, 0);
    });
}

// What the fix leaves alone: no credit, no re-read on dismissal. The watch (`onUnconfirmed`) still owns an open session.
for ( const [name, topup, handoff, wait] of [
    ['before payment', null, [{ sessionId: topupSession.sessionId, paid: false }], 0],
    ['a bank payment still unpaid', { status: 'complete', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment', credits: null }, [{ sessionId: topupSession.sessionId, paid: false }], 0],
    ['paid and processing', paidTopup('processing'), [{ sessionId: topupSession.sessionId, paid: true }], 0],
    ['paid and past the deadline', paidTopup('processing'), [{ sessionId: topupSession.sessionId, paid: true }], 60000],
    ['in review', paidTopup('review'), [], 0],
    ['expired', { status: 'expired', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment', credits: null }, [], 0],
] ) {
    for ( const way of ['×', 'Escape'] ) {
        test(`AI pack ${name}: ${way} asks for no Billing re-read`, async h => {
            const pending = [];
            let cancels = 0;
            h.create = async () => topupSession;
            if ( topup ) h.topup = async () => topup;
            h.open({ sku: pack.sku, pack, onUnconfirmed: value => pending.push(value), onCancel: () => { cancels++; } });
            await settle();
            if ( topup ) { h.complete(); await settle(); }
            if ( wait ) await h.tick(wait);
            LEAVE[way](h);
            assert.equal(h.q('[data-role="upgrade-sheet"]'), null);
            assert.equal(h.done, 0);
            assert.equal(h.count('billing.summary'), 0);
            assert.deepEqual(JSON.parse(JSON.stringify(pending)), handoff);
            assert.equal(cancels, topup ? 0 : 1);
            assert.equal(h.closed, 1);
        });
    }
}

test('plan checkout is outside the top-up fix: × after success asks nothing, Done asks once', async h => {
    h.summary = async () => standard;
    h.open(); await settle(); h.complete(); await settle();
    assert.match(h.text(), /You're on EZiL Standard/);
    h.click('[data-action="close-sheet"]');
    assert.equal(h.done, 0);
    assert.equal(h.closed, 1);
    h.open(); await settle(); h.complete(); await settle();
    h.click('[data-action="done"]'); h.handle.close();
    assert.equal(h.done, 1);
    assert.equal(h.closed, 2);
});

for ( const way of ['×', 'Done'] ) {
    test(`AI pack: an onDone that closes the sheet itself or throws, on ${way}, is asked once and teardown completes`, async h => {
        let asked = 0;
        h.create = async () => topupSession;
        h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
        h.topup = async () => credited;
        h.summary = async () => summaryV3();
        h.open({ sku: pack.sku, pack, onDone: () => { asked++; h.handle.close(); throw new Error('callback failed'); } });
        await settle(); h.complete(); await settle();
        assert.ok(h.q('[data-role="upgrade-success"]'));
        // Done's own click handler rethrows after closing (as before); jsdom reports it without stopping teardown.
        h.window.addEventListener('error', event => event.preventDefault());
        LEAVE[way](h);
        h.handle.close();
        assert.equal(asked, 1);
        assert.equal(h.closed, 1);
        assert.equal(h.destroyed, 1);
        assert.equal(h.timers.size, 0);
        assert.equal(h.q('[data-role="upgrade-sheet"]'), null);
    });
}

for ( const timeout of [false, true] ) {
    test(`AI pack onUnconfirmed: paid processing hands off once on ${timeout ? 'deadline + Back to Billing' : 'close'}`, async h => {
        const pending = [];
        let cancels = 0;
        h.create = async () => topupSession;
        h.topup = async () => ({ status: 'complete', paymentStatus: 'paid', fulfillment: 'processing' });
        h.open({ sku: pack.sku, pack, onUnconfirmed: value => pending.push(value), onCancel: () => { cancels++; } });
        await settle(); h.complete(); await settle();
        if ( timeout ) { await h.tick(60000); h.click('[data-action="return-to-billing"]'); }
        else h.click('[data-action="close-sheet"]');
        h.handle.close();
        assert.deepEqual(JSON.parse(JSON.stringify(pending)), [{ sessionId: topupSession.sessionId, paid: true }]);
        assert.equal(cancels, 0);
        assert.equal(h.closed, 1);
        assert.equal(h.timers.size, 0);
    });
}
test('AI pack: a credited top-up without a usable server count never shows the quoted pack as delivered', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => ({ ...credited, credits: null });
    h.summary = async () => summaryV3();
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    const success = h.q('[data-role="upgrade-success"]');
    assert.ok(success);
    assert.match(success.textContent, /AI credits added/);
    assert.doesNotMatch(success.textContent, new RegExp(pack.aiCredits.toLocaleString('en-US') + ' AI credits added'));
});

test('AI pack onUnconfirmed: unpaid close preserves the once-only onCancel callback', async h => {
    const pending = [];
    let cancels = 0;
    h.create = async () => topupSession;
    h.open({ sku: pack.sku, pack, onUnconfirmed: value => pending.push(value), onCancel: () => { cancels++; } });
    await settle(); h.handle.close(); h.handle.close();
    assert.deepEqual(JSON.parse(JSON.stringify(pending)), [{ sessionId: topupSession.sessionId, paid: false }]);
    assert.equal(cancels, 1);
});
for ( const terminal of ['credited', 'review', 'expired', 'creation failed'] ) {
    test(`AI pack onUnconfirmed: no handoff after ${terminal}`, async h => {
        const pending = [];
        h.create = async () => terminal === 'creation failed' ? { ok: false, message: 'stripe_unavailable' } : topupSession;
        h.topup = async () => ({ status: terminal === 'expired' ? 'expired' : 'complete', paymentStatus: 'paid', fulfillment: terminal, credits: pack.aiCredits });
        h.summary = async () => summaryV3();
        h.open({ sku: pack.sku, pack, onUnconfirmed: value => pending.push(value) }); await settle();
        if ( terminal !== 'creation failed' ) { h.complete(); await settle(); }
        if ( terminal === 'credited' ) assert.ok(h.q('[data-role="upgrade-success"]'));
        if ( terminal === 'review' ) assert.equal(h.q('[data-role="checkout-state"] p').textContent, h.window.sheetApi.TOPUP_REVIEW_COPY);
        h.handle.close(); h.handle.close();
        assert.equal(pending.length, 0);
    });
}
test('AI pack onUnconfirmed: expiry observed by the open form is terminal', async h => {
    let pending = 0;
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'expired', paymentStatus: 'unpaid' });
    h.open({ sku: pack.sku, pack, onUnconfirmed: () => { pending++; } }); await settle();
    await h.tick(4000); h.handle.close();
    assert.equal(pending, 0);
});
test('AI pack onUnconfirmed: a throwing callback cannot interrupt teardown', async h => {
    let pending = 0;
    h.create = async () => topupSession;
    h.open({ sku: pack.sku, pack, onUnconfirmed: () => { pending++; throw new Error('callback failed'); } });
    await settle(); h.handle.close(); h.handle.close();
    assert.equal(pending, 1);
    assert.equal(h.closed, 1);
    assert.equal(h.destroyed, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.q('[data-role="upgrade-sheet"]'), null);
});

test('a quoted custom top-up sends exactly its quoted input, once, and shows its own credits and discount', async h => {
    h.create = async () => topupSession;
    const custom = { sku: 'ai_custom_v2', aiCredits: 500, totalCents: 5000, creditCents: 5000, discountPercent: 0, currency: 'usd',
        checkout: { customAmountCents: 5000, expectedTotalCents: 5000, expectedCredits: 500 } };
    h.open({ sku: custom.sku, pack: custom }); h.open({ sku: custom.sku, pack: custom }); await settle();
    assert.equal(h.count('billing.createTopupCheckout'), 1);
    assert.equal(JSON.stringify(h.calls.find(call => call.method === 'billing.createTopupCheckout').input), JSON.stringify(custom.checkout));
    assert.match(h.text(), /500 AI credits/);
    assert.equal(h.q('[data-role="price"]').textContent, '$50');
    assert.doesNotMatch(h.text(), /% off/);
    h.handle.close();
    const discounted = { sku: 'ai_pack_fixture', aiCredits: 1000, totalCents: 8000, creditCents: 10000, discountPercent: 20, currency: 'usd',
        checkout: { sku: 'ai_pack_fixture', expectedTotalCents: 8000, expectedCredits: 1000 } };
    h.open({ sku: discounted.sku, pack: discounted }); await settle();
    assert.match(h.text(), /1,000 AI credits/);
    assert.match(h.text(), /Includes 20% off/);
    assert.equal(h.q('[data-role="price"]').textContent, '$80');
});

test('AI pack retries loading the same checkout and provider portals retain focus ownership', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => credited;
    h.summary = async () => summaryV3();
    let attempts = 0;
    h.open({ sku: pack.sku, pack, loadStripe: async key => {
        if ( ++attempts === 1 ) throw new Error('offline');
        return h.loadStripe(key);
    } });
    await settle(); h.click('[data-action="retry"]'); await settle();
    assert.equal(h.count('billing.createTopupCheckout'), 1);
    assert.equal(h.mounted, 1);
    const sheet = h.q('[data-role="upgrade-sheet"]');
    const embeddedFrame = h.q('#ezil-embedded-checkout iframe');
    embeddedFrame.focus();
    const portal = providerPortal(h); await settle();
    assert.equal(h.document.activeElement, portal.iframe);
    assert.ok(sheet.hasAttribute('inert'));
    portal.root.remove(); await settle();
    assert.equal(h.document.activeElement, embeddedFrame);
    assert.equal(sheet.hasAttribute('inert'), false);
    await h.tick(4000);
    assert.ok(h.q('[data-role="upgrade-success"]'), 'session watcher confirms a pack without onComplete');
    h.click('[data-action="done"]');
    assert.equal(h.document.activeElement, h.q('#opener'));
    assert.equal(h.timers.size, 0);
});

test('AI pack confirmation waits for a successful summary read and can settle after bank processing', async h => {
    h.create = async () => topupSession;
    h.status = async () => ({ status: 'complete', paymentStatus: 'unpaid', sku: pack.sku });
    h.topup = async () => ({ status: 'complete', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment', credits: null });
    h.summary = async () => summaryV3();
    h.open({ sku: pack.sku, pack }); await settle(); h.complete(); await settle();
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid', sku: pack.sku });
    h.topup = async () => credited;
    h.summary = async () => { throw new Error('offline'); };
    await h.tick(1500); assert.equal(h.q('[data-role="upgrade-success"]'), null);
    h.summary = async () => summaryV3();
    await h.tick(1500); assert.ok(h.q('[data-role="upgrade-success"]'));
    assert.equal(h.count('billing.createTopupCheckout'), 1);
});

test('default loader is single-flight, times out in 15 seconds and retries without a new session', async h => {
    h.open({ loadStripe: h.window.sheetApi.defaultLoadStripe });
    await settle();
    const firstScript = h.q('script[src="https://js.stripe.com/v3"]');
    assert.ok(firstScript);
    h.open();
    assert.equal(h.document.querySelectorAll('script').length, 1);
    assert.equal(h.timers.size, 1);
    await h.tick(14999);
    assert.match(h.text(), /Loading the secure payment form/);
    await h.tick(1);
    assert.match(h.text(), /Couldn't load the secure payment form/);
    assert.equal(h.q('script'), null, 'timed-out script existed above');
    h.click('[data-action="retry"]');
    await settle();
    assert.ok(h.q('script'));
    h.window.Stripe = key => { assert.equal(key, embedded.publishableKey); return h.stripe; };
    h.q('script').dispatchEvent(new h.window.Event('load'));
    await settle();
    assert.equal(h.mounted, 1);
    assert.equal(h.count('billing.createCheckout'), 1);
    // The loader's 15 s timer is gone; the one remaining timer is the session watcher.
    assert.equal(h.timers.size, 1, 'loader timer existed above; only the session watcher remains');
});

test('a completed session is noticed even when Stripe never calls onComplete', async h => {
    h.open();
    await settle();
    assert.equal(h.mounted, 1);
    assert.equal(h.count('billing.checkoutStatus'), 0, 'positive control: nothing polled before the first watch tick');
    h.status = async () => ({ status: 'complete' });
    await h.tick(4000);
    await settle();
    assert.ok(h.count('billing.checkoutStatus') >= 1, 'the watcher asked the server about the session');
    assert.match(h.text(), /You're on EZiL Standard/);
});

test('completed unpaid bank session stays pending until the webhook-backed plan changes', async h => {
    h.status = async () => ({ status: 'complete', paymentStatus: 'unpaid' });
    h.summary = async () => free;
    h.open();
    await settle();
    await h.tick(4000);
    assert.match(h.text(), /Your payment is processing\. Bank payments can take a few days/);
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.equal(h.done, 0);
    const summaryReads = h.count('billing.summary');
    await h.tick(3000);
    assert.ok(h.count('billing.summary') > summaryReads, 'pending bank confirmation keeps checking the authoritative plan');
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.mounted, 1);
    assert.equal(h.destroyed, 0);
    assert.ok(h.rendered.every(text => !/Payment received|You're on/.test(text)));
    h.status = async () => ({ status: 'complete', paymentStatus: 'paid' });
    await h.tick(1500);
    assert.match(h.text(), /Payment received\. Waiting for your plan to update/);
    assert.equal(h.q('[data-role="upgrade-success"]'), null, 'receipt alone still waits for the webhook-backed purchased plan');
    h.summary = async () => standard;
    await h.tick(1500);
    assert.match(h.text(), /You're on EZiL Standard/);
    assert.equal(h.done, 0, 'refresh is reserved for Done, after the server confirms the purchased SKU');
});

for ( const paymentStatus of ['paid', 'no_payment_required', 'unpaid', null, undefined, 'PAID', 'unexpected'] ) {
    test(`checkout completion with paymentStatus=${paymentStatus} uses honest copy and waits for the plan`, async h => {
        h.status = async () => ({ ok: true, data: { status: 'complete', paymentStatus } });
        h.summary = async () => free;
        h.open();
        await settle();
        h.complete();
        await settle();
        if ( paymentStatus === 'paid' ) assert.match(h.text(), /Payment received\. Waiting for your plan to update/);
        else {
            assert.doesNotMatch(h.text(), /Payment received/);
            if ( paymentStatus === 'no_payment_required' ) assert.match(h.text(), /No payment is required\. Waiting for your plan to update/);
            else if ( paymentStatus === 'unpaid' ) assert.match(h.text(), /Your payment is processing\. Bank payments can take a few days/);
            else assert.match(h.text(), /Payment confirmation is pending/);
        }
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        assert.equal(h.q('[data-action="retry"]'), null, 'processing never offers another payment');
        assert.equal(h.done, 0);
        const back = h.q('[data-action="return-to-billing"]');
        assert.equal(back.textContent, 'Back to Billing');
        await h.tick(1500);
        assert.equal(h.q('[data-action="return-to-billing"]'), back, 'polling retains the pending action and focus target');
        await h.tick(58500);
        assert.match(h.text(), /Check Settings → Billing for updates/);
        assert.equal(h.q('[data-role="upgrade-success"]'), null);
        h.click('[data-action="return-to-billing"]');
        assert.equal(h.done, 1);
        assert.equal(h.closed, 1);
        assert.equal(h.destroyed, 1);
        assert.equal(h.count('billing.createCheckout'), 1);
        assert.equal(h.timers.size, 0);
    });
}

test('Back to Billing while bank processing is pending refreshes and closes without another payment', async h => {
    h.status = async () => ({ status: 'complete', paymentStatus: 'unpaid' });
    h.summary = async () => free;
    h.open();
    await settle();
    h.complete();
    await settle();
    h.click('[data-action="return-to-billing"]');
    assert.equal(h.done, 1);
    assert.equal(h.closed, 1);
    assert.equal(h.destroyed, 1);
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
});

test('onComplete alone never grants the plan or claims payment received', async h => {
    h.status = async () => ({ status: 'pending' });
    h.open();
    await settle();
    h.complete();
    h.complete();
    await h.tick(60000);
    assert.match(h.text(), /We could not confirm your payment yet/);
    assert.equal(h.count('billing.summary'), 0, 'an incomplete checkout cannot advance to plan confirmation');
    assert.equal(h.count('billing.createCheckout'), 1);
    assert.equal(h.mounted, 1);
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.equal(h.done, 0);
    assert.ok(h.rendered.every(text => !/Payment received|You're on/.test(text)));
});

test('closing while the default script loads cancels its timeout', async h => {
    h.open({ loadStripe: h.window.sheetApi.defaultLoadStripe });
    await settle();
    assert.ok(h.q('script'));
    assert.equal(h.timers.size, 1);
    h.handle.close();
    await settle();
    assert.equal(h.timers.size, 0);
    assert.equal(h.q('script'), null, 'script was inserted above');
});

test('a successful Stripe download is reused on the next fresh session', async h => {
    h.open({ loadStripe: h.window.sheetApi.defaultLoadStripe });
    await settle();
    const script = h.q('script');
    assert.ok(script);
    h.window.Stripe = () => h.stripe;
    script.dispatchEvent(new h.window.Event('load'));
    await settle();
    assert.equal(h.mounted, 1);
    h.handle.close();
    h.open({ loadStripe: h.window.sheetApi.defaultLoadStripe });
    await settle();
    assert.equal(h.count('billing.createCheckout'), 2);
    assert.equal(h.mounted, 2);
    assert.equal(h.document.querySelectorAll('script').length, 1);
    assert.equal(h.q('script'), script);
});

test('breakpoint changes collapse the summary and their listener is released on close', async h => {
    let listener;
    let removed;
    h.window.matchMedia = () => ({
        matches: false,
        addEventListener: (name, fn) => { assert.equal(name, 'change'); listener = fn; },
        removeEventListener: (name, fn) => { assert.equal(name, 'change'); removed = fn; },
    });
    h.open();
    assert.equal(h.q('details').open, true);
    listener({ matches: true });
    assert.equal(h.q('details').open, false, 'expanded desktop summary above is the positive control');
    listener({ matches: false });
    assert.equal(h.q('details').open, true);
    h.handle.close();
    assert.equal(removed, listener);
});

test('design text and button colours meet WCAG AA contrast', async () => {
    const luminance = hex => {
        const channels = hex.match(/[a-f\d]{2}/gi).map(value => parseInt(value, 16) / 255)
            .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
    for ( const [ink, background] of [['f5f5f4', '0d1118'], ['9aa3ad', '0d1118'], ['9aa3ad', '141a23'], ['04060c', '00adb5']] ) {
        assert.ok(css.includes(`#${ink}`) && css.includes(`#${background}`), 'tested palette is present in the shipped stylesheet');
        assert.ok(contrast(ink, background) >= 4.5, `${ink} on ${background} meets AA`);
    }
});

test('redirect schemes are checked before opening; HTTPS is the positive control', async h => {
    h.create = async () => ({ mode: 'redirect', sessionId: 'cs_test', url: 'javascript:alert(1)' });
    h.open();
    await settle();
    assert.match(h.text(), /Could not open the secure checkout/);
    assert.equal(h.opens.length, 0, 'unsafe scheme blocked; valid HTTPS below opens');
    h.create = async () => ({ mode: 'redirect', sessionId: 'cs_test', url: 'https://checkout.stripe.com/test' });
    h.click('[data-action="retry"]');
    await settle();
    assert.equal(h.opens.length, 1);
});

test('copy keeps gated allowances honest and every control has a name', async h => {
    Object.defineProperty(h.window, 'innerWidth', { value: 390 });
    h.summary = async () => standard;
    h.open();
    await settle();
    assert.equal(h.q('details').open, false, 'mobile summary collapses; desktop control follows');
    assert.match(h.text(), /USD · before applicable tax/);
    assert.match(h.text(), /63 standard-hours each billing period/);
    h.complete();
    await settle();
    const success = h.q('[data-role="upgrade-success"]');
    assert.ok(success);
    assert.match(success.textContent, /63 standard-hours each billing period/);
    assert.doesNotMatch(h.text().replace(/standard-hours?/gi, ''), banned, 'positive rendered price, allowances and success asserted above');
    for ( const control of h.document.querySelectorAll('button, summary, iframe') ) {
        assert.ok(control.getAttribute('aria-label') || control.getAttribute('title') || control.textContent.trim());
    }
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /:focus-visible/);
    h.handle.close();
    Object.defineProperty(h.window, 'innerWidth', { value: 1280 });
    h.open();
    assert.equal(h.q('details').open, true);
});

test('Standard and Compute checkout copy comes from the offer and sizes', async h => {
    h.open();
    await settle();
    assert.match(h.text(), /Subscribe to EZiL Standard/);
    assert.match(h.text(), /\$23 \/month/);
    assert.match(h.text(), /63 standard-hours each billing period/);
    assert.match(h.text(), /2 vCPU · 8 GiB computer/);
    assert.doesNotMatch(h.text(), /Optional usage|\$20|\$3 AI|storage|Same standard computer/);
    h.handle.close();
    h.window.innerWidth = 390;
    h.open({ sku: computeOffer.sku, offer: computeOffer });
    await settle();
    assert.match(h.text(), /Subscribe to EZiL Compute/);
    assert.match(h.text(), /2, 4 or 8 vCPU computers, up to 32 GiB/);
    assert.match(h.text(), /Optional usage beyond 510 standard-hours at \$0.30 each — off unless you turn it on/);
    assert.equal(h.q('.ezil-upgrade-compact-title').textContent, 'EZiL Compute · $123.45/month · before applicable tax');
    assert.match(h.text(), /Sessions run up to 6 hours; files and installed tools are kept/);
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.filter(c => c.method === 'billing.createCheckout').map(c => c.input))), [
        { sku: offer.sku }, { sku: computeOffer.sku },
    ]);
});

test('success requires the purchased SKU even when another paid plan is present', async h => {
    h.open({ sku: computeOffer.sku, offer: computeOffer });
    await settle();
    h.complete();
    await settle();
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    h.summary = async () => ({ plan: { id: 'pro' } });
    await h.tick(1500);
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    h.summary = async () => ({ plan: { sku: computeOffer.sku } });
    await h.tick(1500);
    assert.match(h.q('[data-role="upgrade-success"]').textContent, /You're on EZiL Compute/);
    assert.match(h.q('[data-role="upgrade-success"]').textContent, /510 standard-hours each billing period/);
});

test('v3 deep links select Standard and Premium while legacy links remain supported', async h => {
    const parse = h.window.sheetApi.parseBillingDeepLink;
    for ( const [value, expected] of [['standard', 'standard_monthly_v3'], ['premium', 'premium_monthly_v3'], ['compute', computeOffer.sku], ['pro', true], ['other', false], ['__proto__', false], ['constructor', false]] ) {
        const result = parse(`?view=files&settings=billing&upgrade=${value}&view=recent`);
        assert.equal(result.openUpgrade, expected);
        assert.equal(result.search, '?view=files&view=recent');
    }
    assert.equal(h.window.sheetApi.CONFIRM_POLL_MS, 1500);
    assert.equal(h.window.sheetApi.CONFIRM_DEADLINE_MS, 60000);
});

for ( const way of ['Escape', '×', 'backdrop', 'handle', 'Done', 'owner removed', 'backdrop removed'] ) {
    test(`onClose runs once for ${way}`, async h => {
        h.open();
        await settle();
        if ( way === 'Done' ) { h.complete(); await settle(); h.click('[data-action="done"]'); }
        else if ( way === 'Escape' ) h.key('Escape');
        else if ( way === '×' ) h.click('[data-action="close-sheet"]');
        else if ( way === 'backdrop' ) h.click('.ezil-upgrade-backdrop');
        else if ( way === 'owner removed' ) h.q('#container').remove();
        else if ( way === 'backdrop removed' ) h.q('.ezil-upgrade-backdrop').remove();
        else h.handle.close();
        await settle();
        h.handle.close();
        assert.equal(h.closed, 1);
        assert.equal(h.done, way === 'Done' ? 1 : 0);
        assert.equal(h.q('[role="dialog"]'), null);
        assert.equal(h.document.activeElement, h.q('#opener'));
    });
}

test('backdrop does not dismiss an in-flight checkout mutation', async h => {
    const pending = deferred();
    h.create = () => pending.promise;
    h.open();
    h.click('.ezil-upgrade-backdrop');
    assert.ok(h.q('[role="dialog"]'));
    assert.equal(h.closed, 0);
    pending.resolve(embedded);
    await settle();
    h.click('.ezil-upgrade-backdrop');
    assert.equal(h.closed, 1);
});

test('a late summary after close leaves both the old and reopened sheet untouched', async h => {
    const pending = deferred();
    h.summary = () => pending.promise;
    h.open();
    await settle();
    h.complete();
    await settle();
    const old = h.q('[role="dialog"]');
    h.handle.close();
    const oldHTML = old.innerHTML;
    h.open();
    await settle();
    const currentHTML = h.q('[role="dialog"]').innerHTML;
    pending.resolve(standard);
    await settle();
    assert.equal(old.innerHTML, oldHTML);
    assert.equal(h.q('[role="dialog"]').innerHTML, currentHTML);
    assert.equal(h.done, 0);
});

for ( const tier of ['standard', 'premium'] ) test(`v3 ${tier} checkout requires exact purchased SKU before success`, async h => {
    h.v3 = true;
    const summary = summaryV3(tier), offer = summary.catalog.offers.find(offer => offer.sku === summary.plan.sku);
    h.summary = async () => summaryV3('free');
    h.open({ sku: offer.sku, offer, sizes: undefined }); await settle();
    assert.equal(h.mounted, 1); assert.equal(h.calls[0].input.sku, offer.sku);
    // Round 3 (plan §6.4): the four round-3 bullets in plan order, and "What happens next" beside the payment form.
    assert.equal(h.document.querySelectorAll('.ezil-upgrade-allowances li').length, 4);
    assert.match(h.document.querySelector('.ezil-upgrade-allowances li').textContent, tier === 'premium' ? /^Choose 2, 4 or 8 vCPU — up to 32 GB$/ : /^Your own AWS computer · 2 vCPU · 8 GB$/);
    assert.match(h.text(), /What happens next/);
    assert.match(h.text(), new RegExp(`${offer.name} starts after payment and ${tier === 'premium' ? '1,000' : '200'} AI credits are added\\.`));
    assert.doesNotMatch(v3CopyForAudit(h.text()), banned); assert.doesNotMatch(h.text(), honestyBans);
    h.complete(); await settle(); assert.equal(h.q('[data-role="upgrade-success"]'), null);
    // The purchased SKU alone is not access (review U1): no standing, or a standing without paid access, waits.
    h.summary = async () => summary;
    await h.tick(1500); assert.equal(h.q('[data-role="upgrade-success"]'), null);
    for ( const standing of ['free', 'files_on_aws'] ) {
        h.summary = async () => ({ ...summary, computer: { ...summary.computer, standing } });
        await h.tick(1500); assert.equal(h.q('[data-role="upgrade-success"]'), null, standing);
    }
    h.summary = async () => ({ ...summary, computer: { ...summary.computer, standing: 'paid' } });
    await h.tick(1500); assert.match(h.text(), new RegExp(`You're on ${offer.name}`));
    h.click('[data-action="done"]'); assert.equal(h.done, 1); assert.equal(h.destroyed, 1);
});
// Promotion review: a Free user whose files are still on an AWS computer (the hold) gets that computer and its
// volume back (ensure() reuses it), so checkout must not promise the plan's new-computer disk.
for ( const tier of ['standard', 'premium'] ) test(`v3 ${tier} checkout for a held AWS computer keeps its disk, never a new one`, async h => {
    h.v3 = true;
    const free = summaryV3('free'), offer = free.catalog.offers.find(offer => offer.sku === `${tier}_monthly_v3`);
    const newDisk = `${offer.storageGiB} GB disk for your projects`;
    const held = { ...free, computer: { ...free.computer, filesOn: 'aws', standing: 'files_on_aws',
        disk: { provisionedGiB: 50, usedBytes: '1073741824', growsOnSwitch: false } } };
    const bullets = () => [...h.document.querySelectorAll('.ezil-upgrade-allowances li')].map(li => li.textContent);
    const computerLine = () => [...h.document.querySelectorAll('.ezil-billing-next dd')][1]?.textContent;
    h.open({ sku: offer.sku, offer, sizes: undefined, summary: held }); await settle();
    assert.equal(bullets().length, 4);
    assert.ok(bullets().includes('Your computer keeps its 50 GB disk'), bullets().join(' | '));
    assert.ok(! bullets().includes(newDisk));
    assert.equal(computerLine(), tier === 'premium'
        ? 'Your existing AWS computer and its disk are kept. Choose 2, 4 or 8 vCPU in Settings → Computer.'
        : 'Your existing AWS computer and its disk are kept.');
    h.handle.close(); await settle();
    // An unreadable disk size still never promises the plan's figure.
    h.open({ sku: offer.sku, offer, sizes: undefined, summary: { ...held, computer: { ...held.computer, disk: undefined } } }); await settle();
    assert.ok(bullets().includes('Your computer keeps its disk'), bullets().join(' | '));
    h.handle.close(); await settle();
    // Positive control: files on Cloudflare (or no summary) → a new AWS computer with the plan's disk.
    for ( const summary of [{ ...free, computer: { ...free.computer, filesOn: 'cloudflare', disk: { provisionedGiB: null, usedBytes: null, growsOnSwitch: false } } }, undefined] ) {
        h.open({ sku: offer.sku, offer, sizes: undefined, summary }); await settle();
        assert.ok(bullets().includes(newDisk), bullets().join(' | '));
        assert.doesNotMatch(computerLine(), /existing|kept/);
        h.handle.close(); await settle();
    }
});
test('v3 failed checkout creation retries the chosen SKU and unpaid timeout never grants a plan', async h => {
    h.v3 = true;
    const offer = summaryV3().catalog.offers[1];
    h.create = async () => ({ ok: false, message: 'stripe_unavailable' });
    h.open({ sku: offer.sku, offer, sizes: undefined }); await settle();
    assert.match(h.text(), /Payments are unavailable/); assert.equal(h.mounted, 0);
    h.create = async () => embedded; h.click('[data-action="retry"]'); await settle();
    assert.equal(h.calls.at(-1).input.sku, offer.sku); assert.equal(h.mounted, 1);
    h.status = async () => 'open'; h.summary = async () => summaryV3('free');
    h.complete(); await h.tick(60000);
    assert.equal(h.q('[data-role="upgrade-success"]'), null);
    assert.doesNotMatch(h.text(), /You're on Standard/); assert.equal(h.done, 0);
});
let failed = 0;
for ( const { name, fn } of tests ) {
    const h = harness();
    try { await fn(h); await settle(); for ( const state of h.rendered ) { assert.doesNotMatch(state, honestyBans); assert.doesNotMatch(h.v3 ? v3CopyForAudit(state) : state.replace(/standard-hours?/gi, ''), banned); } console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
    finally { h.cleanup(); }
}
console.log(`${tests.length - failed}/${tests.length} upgrade sheet tests passed`);
process.exitCode = failed ? 1 : 0;
