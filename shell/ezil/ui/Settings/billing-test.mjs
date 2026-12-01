import { v3CopyForAudit, honestyBans } from './billing-copy-test-helpers.mjs';
// Billing v2: real shell + tRPC client, jsdom, fake fetch and injected sheets.
import { summaryV3, trialSummaryV3 } from './billing-v3-fixtures.mjs';
import { reverseMove } from '../reverse-move-fixtures.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, 'settings.css'), 'utf8');
// jsdom cannot compute container queries or color-mix; inspect the authored
// declarations and calculate WCAG contrast from the actual window tokens.
function cssRule (selector, last = false, property) {
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, selectors, body]) => selectors.split(',').some(value => value.trim() === selector)
            && (! property || body.includes(`${property}:`)));
    const rule = last ? rules.at(-1) : rules[0];
    assert.ok(rule, `CSS rule exists: ${selector}`);
    return Object.fromEntries(rule[2].split(';').filter(value => value.trim()).map(value => {
        const colon = value.indexOf(':');
        return [value.slice(0, colon).trim(), value.slice(colon + 1).trim()];
    }));
}
const tokens = cssRule('.ezil-settings-window');
function rgb (value) {
    // `var(--name)` or `var(--name, fallback)`: round 3's --accent is `var(--ezil-accent, #00adb5)`.
    const variable = value.match(/^var\((--[\w-]+)(?:,\s*(.+))?\)$/);
    if ( variable ) return rgb(tokens[variable[1]] ?? variable[2]);
    const mix = value.match(/^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/);
    if ( mix ) {
        const front = rgb(mix[1]), back = rgb(mix[3]), alpha = Number(mix[2]) / 100;
        return front.map((channel, i) => channel * alpha + back[i] * (1 - alpha));
    }
    assert.match(value, /^#[\da-f]{6}$/i);
    return value.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
}
function luminance (color) {
    return rgb(color).map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
        .reduce((sum, channel, i) => sum + channel * [0.2126, 0.7152, 0.0722][i], 0);
}
const { build } = require(require.resolve('esbuild', { paths: [path.resolve(here, '../../../../app')] }));
const out = process.env.EZIL_SHELL_OUT_DIR || path.resolve(here, '../../../../app/public/os');
const dom = new JSDOM('<!doctype html><body><div class="desktop"></div></body>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/os',
});
const { window } = dom;
const calls = [], errors = [], opened = [], sheets = [];
window.addEventListener('error', event => errors.push(event.message));
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
window.open = (...args) => opened.push(args);
let now = Date.parse('2026-10-18T12:00:00Z');
window.Date.now = () => now;
// Only the Billing interval is virtual; the rest of the shell retains real timers.
const intervals = new Map();
let intervalID = 100000;
const originalInterval = window.setInterval.bind(window), originalClear = window.clearInterval.bind(window);
window.setInterval = (fn, ms, ...args) => {
    if ( ms !== 30000 ) return originalInterval(fn, ms, ...args);
    const id = ++intervalID;
    intervals.set(id, fn);
    return id;
};
window.clearInterval = id => { intervals.delete(id); originalClear(id); };
const copy = value => JSON.parse(JSON.stringify(value));
const reply = data => ({ ok: true, status: 200, json: async () => ({ result: { data: { json: copy(data) } } }) });
const failure = (message, code = 'BAD_REQUEST') => ({ ok: false, status: 400, json: async () => ({ error: { json: { message, data: { code } } } }) });
const END = '2026-11-01T00:00:00Z';
const TERMS = 'overage-v2-2026-10-18';
function v2 (family = 'compute', freeHours = 2) {
    const free = family === 'free', compute = family === 'compute';
    const allowance = (free ? freeHours : compute ? 500 : family === 'standard' ? 60 : 20) * 3600;
    const allowedSizes = free ? ['free-cf'] : compute ? ['std-2', 'cmp-4', 'cmp-8'] : ['std-2'];
    return {
        enabled: true, version: 2,
        plan: {
            sku: free ? freeHours === 8 ? 'free_v1_legacy' : 'free_v2' : compute ? 'compute_monthly_v2' : family === 'standard' ? 'standard_monthly_v2' : 'pro_monthly_v1',
            family, status: free ? 'free' : 'active', periodStart: '2026-10-01T00:00:00Z', periodEnd: END,
            renewsAt: free ? null : END, cancelsAt: null, scheduledChange: null, pendingUpgrade: null, paymentIssue: null,
        },
        compute: {
            allowanceStdSeconds: allowance, usedStdSeconds: 4501, remainingStdSeconds: allowance - 4501, resetsAt: END, state: 'ok',
            remainingActualSecondsBySize: Object.fromEntries(allowedSizes.map((code, index) => [code, Math.floor((allowance - 4501) / 2 ** index)])),
            allowedSizes, selectedSize: allowedSizes[0],
            session: { maxSeconds: 21600, warnSeconds: [900, 300], idleSleepSeconds: 600, activeDeadline: null },
        },
        overage: compute ? { available: true, enabled: false, centsPerStdHour: 25, capCents: 2500, defaultCapCents: 2500, maxCapCents: 10000, accruedCents: 0, termsVersion: TERMS, acceptedVersion: null, acceptedAt: null, pausedReason: null } : null,
        estimate: { nextChargeAt: free ? null : END, subscriptionCents: free ? null : compute ? 10000 : 2000, accruedOverageCents: 0, worstCaseOverageCents: 2500, currency: 'usd', taxNote: 'before_tax' },
        storage: { usedBytes: '1610612736', capBytes: '2147483648', measuredAt: '2026-10-18T11:58:00Z', state: 'ok' }, // 1.5 of 2 GiB
        ai: { state: 'unavailable', trialMicro: '0', includedMicro: '0', purchasedMicro: '0', includedExpiresAt: null },
        actions: { checkout: free, portal: !free, upgrade: family === 'standard', downgrade: compute, cancel: !free, overage: compute, selectSize: compute },
        catalog: {
            version: 2,
            offers: [
                { sku: 'standard_monthly_v2', family: 'standard', priceCents: 2000, currency: 'usd', interval: 'month', allowanceStdSeconds: 216000, sizes: ['std-2'], overage: null },
                { sku: 'compute_monthly_v2', family: 'compute', priceCents: 10000, currency: 'usd', interval: 'month', allowanceStdSeconds: 1800000, sizes: ['std-2', 'cmp-4', 'cmp-8'], overage: { centsPerStdHour: 25, defaultCapCents: 2500, maxCapCents: 10000 } },
            ],
            sizes: [
                { code: 'free-cf', vcpu: 2, memoryGiB: 6, weight: 1 },
                { code: 'std-2', vcpu: 2, memoryGiB: 8, weight: 1 },
                { code: 'cmp-4', vcpu: 4, memoryGiB: 16, weight: 2 },
                { code: 'cmp-8', vcpu: 8, memoryGiB: 32, weight: 4 },
            ],
        },
    };
}
function invoice (kind = 'subscription', created = '2026-10-14T12:00:00Z', status = 'open') {
    return { id: 'in_test', number: null, status, kind, amountPaidCents: 1200, amountDueCents: 2345, currency: 'usd', created, url: `https://invoice.example.test/${kind}`, description: null };
}
let summary = v2(), history = [];
let getSummary = () => reply(summary), getHistory = () => reply(history), getUsage = () => failure('unavailable');
let getTopupStatus = () => reply({ status: 'complete', paymentStatus: 'paid', fulfillment: 'processing' });
let mutation = () => reply({ url: 'https://billing.example.test/session' });
// The read-only availability check (billing.trialOffer). `availableOffer` answers available+eligible for the asked offer.
const OFFER_FINGERPRINT = 'a'.repeat(64);
const availableOffer = call => reply({ available: true, eligible: true, offer: { coupon: call.input?.coupon ?? null, fingerprint: OFFER_FINGERPRINT } });
// Default: the free month is not available (public switch off), so plain paid-path cases show only paid actions.
let getTrialOffer = () => failure('trial_offer_unavailable');
window.fetch = async (url, options = {}) => {
    const queryInput = new URL(String(url), 'https://example.test').searchParams.get('input');
    const call = { url: String(url), method: options.method, input: options.body ? JSON.parse(options.body).json : queryInput ? JSON.parse(queryInput).json : undefined };
    calls.push(call);
    if ( call.url.includes('/api/trpc/billing.summary') ) return getSummary();
    if ( call.url.includes('/api/trpc/billing.history') ) return getHistory();
    if ( call.url.includes('/api/trpc/billing.usage') ) return getUsage();
    if ( call.url.includes('/api/trpc/billing.topupStatus') ) return getTopupStatus(call);
    if ( call.url.includes('/api/trpc/billing.trialOffer') ) return getTrialOffer(call);
    if ( call.url.includes('/api/trpc/billing.') ) return mutation(call);
    if ( call.url.includes('/api/trpc/computer.list') ) return reply([]);
    return failure('Stubbed endpoint');
};
const bundled = await build({
    stdin: {
        contents: "import './shell/ezil/boot.js'; import * as billing from './shell/ezil/ui/Settings/tabs/billing.js'; import * as format from './shell/ezil/ui/Settings/billing-format.js'; import * as computersTab from './shell/ezil/ui/Settings/tabs/computers.js'; import { parseBillingDeepLink, TOPUP_REVIEW_COPY, TOPUP_TIMEOUT_COPY } from './shell/ezil/ui/Settings/upgrade-sheet.js'; import { settingsAliasSearch, parseAppLink } from './shell/ezil/app-link.js'; window.linkApi = { parseBillingDeepLink, settingsAliasSearch, parseAppLink }; window.topupCopy = { TOPUP_REVIEW_COPY, TOPUP_TIMEOUT_COPY }; window.billing = billing; window.billingFormat = format; window.computersTab = computersTab;",
        resolveDir: path.resolve(here, '../../../..'),
    },
    bundle: true, write: false, format: 'iife', target: 'es2022',

});
window.eval(fs.readFileSync(path.join(out, 'icons.js'), 'utf8'));
window.eval(bundled.outputFiles[0].text);
let openerFailure = false, legacyClose = false, pageCheckout = false;
const opener = kind => options => {
    if ( openerFailure ) throw new Error('unavailable');
    const element = window.document.createElement('div');
    element.dataset.role = kind === 'checkout' ? 'upgrade-sheet' : 'billing-sheet';
    element.dataset.sheet = kind;
    (kind === 'checkout' && pageCheckout ? window.document.body : options.container).append(element);
    const handle = { close () { element.remove(); if ( ! legacyClose ) options.onClose(); } };
    sheets.push({ kind, ...options, handle });
    return handle;
};
window.billing.setUpgradeSheetOpener(opener('checkout'));
window.billing.setBillingSheetOpeners(Object.fromEntries(['upgrade', 'downgrade', 'cancel', 'overage', 'topup'].map(kind => [kind, opener(kind)])));
let topupTime = 0, topupTimerID = 0;
const topupTimers = new Map();
window.billing.setTopupWatchClock({
    later: (fn, ms) => { const id = ++topupTimerID; topupTimers.set(id, { at: topupTime + ms, fn }); return id; },
    cancel: id => topupTimers.delete(id), now: () => topupTime,
});
async function advanceTopup (ms) {
    const end = topupTime + ms;
    for (;;) {
        const next = [...topupTimers].sort((a, b) => a[1].at - b[1].at)[0];
        if ( ! next || next[1].at > end ) break;
        topupTime = next[1].at;
        topupTimers.delete(next[0]);
        next[1].fn();
        await settle();
    }
    topupTime = end;
    await settle();
}
window.ezil.boot();
window.$.fx.off = true;
const payload = { user: { id: 'test-user', name: 'Test user' }, features: { billing: true }, desktopState: {} };
const context = { payload, desktopState: {} };
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const settle = async () => { for ( let i = 0; i < 5; i++ ) await tick(); };
const q = selector => window.document.querySelector(selector);
const qa = selector => [...window.document.querySelectorAll(selector)];
const pane = () => q('[data-pane="billing"]');
const text = () => pane()?.textContent ?? '';
const count = (procedure = 'summary') => calls.filter(call => call.url.includes(`/billing.${procedure}`)).length;
const active = () => q('.ezil-settings-tab.active')?.dataset.tab;
const click = element => { assert.ok(element, 'clicked control exists'); element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); };
const changeSize = code => {
    const input = q(`input[value="${code}"]`);
    assert.ok(input && !input.disabled, 'native radio is enabled');
    input.focus();
    input.checked = true;
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
};
const banned = /faster|instant|unlimited|priority|gpu|heavy\s+use|gpt|claude|gemini|llama|memory\s+is\s+kept|memory\s+survives|processes\s+keep\s+running|ai\s+included|includes\s+ai|compute\s+hours|standard-hour/i;
let audited = 0, groups = 0;
function audit () {
    assert.equal(banned.test(summary.version === 2 ? text().replace(/standard-hours?/gi, '') : v3CopyForAudit(text())), false, 'whole pane passes v2 copy scan');
    for ( const element of qa('[data-pane="billing"] button, [data-pane="billing"] a, [data-pane="billing"] input[type="radio"]') ) {
        assert.ok(element.getAttribute('aria-label') || (element.type === 'radio' ? [...element.labels].map(label => label.textContent).join('').trim() : element.textContent.trim()), 'control has an accessible name');
    }
    assert.ok(qa('.ezil-billing-header .ezil-settings-btn-primary, [data-role="plan-card"] .ezil-settings-btn-primary, [data-role="billing-nudge"] .ezil-settings-btn-primary').length <= 1, 'at most one primary on the main surface');
    // Round 5 (D6): on v3 the WHOLE pane has at most one primary, whatever the state.
    if ( summary?.version === 3 ) assert.ok(qa('[data-pane="billing"] .ezil-settings-btn-primary').length <= 1, 'v3: at most one primary in the pane');
    assert.equal(qa('.ezil-billing-card h3, .ezil-billing-meter h3').length, 0, 'card headings use h4');
    assert.deepEqual(errors, []);
    assert.doesNotMatch(text(), honestyBans);
    audited++;
}
const pass = label => { groups++; console.log(`PASS Billing v2: ${label}`); };
async function open (ctx = { ...context, initialTab: 'billing' }) {
    const old = q('.window[data-app="settings"]');
    if ( old ) { await window.$(old).close(); await settle(); }
    await window.ezil.registry.launch('settings', ctx);
    await settle();
    audit();
}
async function refresh () {
    click(q('[data-tab="account"]'));
    click(q('[data-tab="billing"]'));
    await settle();
    audit();
}
async function closeSheet () { sheets.at(-1).handle.close(); await settle(); }
async function fixture (value = v2()) { summary = value; await refresh(); }
function has (selector, expected = true) { assert.equal(!!q(selector), expected, selector); }
function contains (selector, copy) { assert.ok(q(selector)?.textContent.includes(copy), `${selector} includes ${copy}`); }

try {
    for ( const [status, token, tint] of [
        ['active', '--accent', 18], ['free', '--muted', 0], ['cancels', '--warn', 12],
        ['incomplete', '--warn', 12], ['upgrade_pending', '--warn', 12], ['past_due', '--danger', 12],
    ] ) {
        const rule = cssRule(`.ezil-settings-billing [data-role="plan-status"][data-status="${status}"]`);
        assert.equal(rule.color, status === 'active' ? 'var(--text)' : `var(${token})`);
        assert.equal(rule.background, tint ? `color-mix(in srgb, var(${token}) ${tint}%, var(--surface))` : 'var(--surface-2)');
        const light = luminance(rule.color), dark = luminance(rule.background);
        assert.ok((Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05) >= 4.5, `${status} chip reaches 4.5:1`);
    }
    assert.equal(cssRule('.ezil-settings-billing [data-role="plan-actions"]:empty').display, 'none');
    for ( const selector of ['.ezil-billing-card h4', '.ezil-billing-meter h4', '.ezil-billing-sizes legend'] ) {
        const rule = cssRule(selector);
        assert.equal(rule['font-size'], '16px'); assert.equal(rule['font-weight'], '600');
        assert.equal(rule.color, 'var(--text)'); assert.equal(rule['text-transform'], 'none');
    }
    assert.equal(cssRule('.ezil-billing-session', true)['font-size'], '13px');
    assert.equal(cssRule('.ezil-billing-session', true).color, 'var(--muted)');
    assert.equal(cssRule('.ezil-billing-session [data-role="session-countdown"]').color, 'var(--text)');
    assert.equal(cssRule('.ezil-billing-session [data-role="session-countdown"].ezil-billing-warning').color, 'var(--warn)');
    assert.equal(cssRule('.ezil-billing-invoice time')['white-space'], 'nowrap');
    const pill = cssRule('.ezil-billing-invoice [data-role="invoice-kind"]');
    assert.equal(pill['justify-self'], 'start'); assert.equal(pill.width, 'max-content');
    assert.equal(cssRule('.ezil-billing-invoice', false, 'grid-template-columns')['grid-template-columns'], 'minmax(0, 1fr)');
    assert.equal(cssRule('.ezil-billing-invoice-heading', true).display, 'contents');
    assert.equal(cssRule('.ezil-billing-invoice-details', true).display, 'contents');
    pass('status colour rules and AA contrast, shared card headings, empty actions and responsive invoice/session styles');

    assert.ok(banned.test('unlimited'), 'copy scan positive control');
    for ( const term of window.billingFormat.BANNED_COPY ) assert.ok(banned.test(term));
    const f = window.billingFormat;
    assert.deepEqual(copy(f.BANNED_COPY), ['faster', 'instant', 'unlimited', 'priority', 'gpu', 'heavy use', 'gpt', 'claude', 'gemini', 'llama', 'memory is kept', 'memory survives', 'processes keep running', 'ai included', 'includes ai', 'compute hours', 'standard-hour']);
    assert.equal(f.dollars('900719925474099300'), '$9007199254740993.00');
    assert.equal(f.dollars(2000, { compact: true }), '$20');
    assert.equal(f.dollars(-2050, { compact: true }), '-$20.50');
    assert.equal(f.dateLabel('2026-11-01T23:00:00-05:00'), 'Nov 2');
    assert.equal(f.dateLabel(END, true), 'Nov 1, 2026');
    assert.equal(f.dateLabel(null), '—');
    for ( const [seconds, label] of [[450000, '125 h'], [5459, '1 h 30 m'], [2759, '45 m'], [59, '0 m'], [-1, '0 m']] ) assert.equal(f.durationLabel(seconds), label);
    assert.equal(f.stdHoursLabel(765000), '212.5');
    assert.equal(f.stdHoursLabel(216000), '60');
    assert.equal(f.stdHoursLabel(361, { round: 'up' }), '0.2');
    assert.equal(f.stdHoursLabel(361, { round: 'down' }), '0.1');
    assert.equal(f.sizeLabel(v2().catalog.sizes[3]), '8 vCPU · 32 GiB');
    assert.equal(f.webUrl('http://example.test/pay'), 'http://example.test/pay');
    for ( const url of ['javascript:alert(1)', 'data:text/html,x', '/relative', null] ) assert.throws(() => f.webUrl(url));
    const errorTable = {
        billing_not_configured: "Billing isn't available right now. Try again later.", unknown_sku: "That plan isn't available. Refresh and try again.",
        already_subscribed: 'You already have a plan. Refresh to see it.', not_subscribed: "You don't have a paid plan to change.",
        upgrade_not_allowed: "This plan can't be upgraded right now.", upgrade_pending: 'An upgrade is already waiting for payment.',
        downgrade_not_allowed: "This plan can't switch to Standard right now.", cap_out_of_range: 'Choose a cap between $0 and $100.',
        terms_version_mismatch: 'The overage terms changed. Review them and try again.', size_not_allowed: "That size isn't included in your plan.",
        customer_conflict: "We couldn't match your billing account. Contact support.", stripe_unavailable: 'Payments are unavailable right now. Try again in a few minutes.',
    };
    const fallback = 'Could not reach billing. Try again.';
    for ( const [code, expected] of Object.entries(errorTable) ) { assert.equal(f.errorCopy(code), expected); assert.notEqual(expected, fallback); }
    assert.equal(new Set(Object.keys(errorTable).map(code => f.errorCopy(code))).size, 12);
    for ( const code of ['NETWORK', 'unknown', 'toString', undefined] ) assert.equal(f.errorCopy(code), fallback);
    assert.equal(f.errorCopy('cap_out_of_range', 7500), 'Choose a cap between $0 and $75.');
    // Bundle the real module separately from the tab's injected sheet stubs.
    const sheetBundle = await build({
        stdin: { contents: "import * as sheets from './billing-sheets.js'; window.realBillingSheets = sheets;", resolveDir: here },
        bundle: true, write: false, format: 'iife', target: 'es2022',
    });
    window.eval(sheetBundle.outputFiles[0].text);
    assert.deepEqual(Object.keys(window.realBillingSheets).sort(), ['openComputeUpgradeSheet', 'openDowngradeSheet', 'openCancelSheet', 'openOverageSheet', 'openPlanPickerSheet', 'openSessionEndSheet'].sort());
    for ( const fn of Object.values(window.realBillingSheets) ) assert.equal(typeof fn, 'function');
    pass('shared formatting, 12 distinct error mappings, safe URLs and sheet exports');

    await open();
    assert.deepEqual(qa('.ezil-settings-tab').map(tab => tab.dataset.tab), ['account', 'usage', 'billing', 'computers', 'system', 'appearance', 'about', 'troubleshoot']);
    assert.equal(active(), 'billing');
    assert.equal(count(), 1);
    contains('.ezil-billing-header', 'Plan & usage');
    contains('.ezil-billing-header', 'Your plan, compute and what renews when.');
    assert.equal(q('.ezil-billing-header button').textContent, 'Manage billing');
    assert.equal(q('.ezil-billing-header button').classList.contains('ezil-settings-btn-primary'), false);
    for ( const [family, freeHours, name, price, allowance, chip] of [
        ['free', 8, 'EZiL Free', '$0', '8 h each month · 2 vCPU · 6 GiB', 'Current'],
        ['free', 2, 'EZiL Free', '$0', '2 h each month · 2 vCPU · 6 GiB', 'Current'],
        ['standard', 2, 'EZiL Standard', '$20/month', '60 standard-hours each billing period · 2 vCPU · 8 GiB', 'Active'],
        ['compute', 2, 'EZiL Compute', '$100/month', '500 standard-hours each billing period · 2, 4 or 8 vCPU', 'Active'],
        ['pro_legacy', 2, 'EZiL Pro', '$20/month', '20 standard-hours each billing period · 2 vCPU · 8 GiB', 'Active'],
    ] ) {
        await fixture(v2(family, freeHours));
        assert.equal(q('[data-role="plan-card"]').dataset.family, family);
        assert.equal(q('[data-role="plan-card"] h4').textContent, name);
        assert.equal(q('.ezil-billing-price').textContent, price);
        contains('[data-role="plan-card"]', allowance);
        assert.equal(q('[data-role="plan-status"]').textContent, chip);
        assert.equal(q('[data-role="plan-card"]').textContent.includes('USD · before applicable tax'), family !== 'free');
    }
    contains('[data-role="plan-card"]', 'Your original Pro plan, honoured as sold.');
    summary.estimate.subscriptionCents = 3456;
    await refresh();
    contains('.ezil-billing-price', '$34.56/month');
    for ( const [status, chip] of Object.entries({ free: 'Current', active: 'Active', cancels: 'Cancels Nov 1', past_due: 'Payment failed', incomplete: 'Payment incomplete', upgrade_pending: 'Upgrade pending' }) ) {
        summary = v2(); summary.plan.status = status; summary.plan.cancelsAt = END;
        await refresh();
        assert.equal(q('[data-role="plan-status"]').dataset.status, status);
        assert.equal(q('[data-role="plan-status"]').textContent, chip);
        if ( status === 'active' ) contains('[data-role="plan-card"]', 'Renews Nov 1');
        if ( status === 'cancels' ) {
            contains('[data-role="plan-card"]', 'Your plan ends Nov 1. You can resume before then.');
            has('[data-action="resume"].ezil-settings-btn-primary');
        }
        has('[data-action="resume"]', status === 'cancels');
        has('[data-action="cancel"]', status !== 'cancels');
    }
    summary.plan.scheduledChange = { toSku: 'standard_monthly_v2', effectiveAt: END };
    summary.plan.pendingUpgrade = { toSku: 'compute_monthly_v2', expiresAt: '2026-10-20T00:00:00Z', hostedInvoiceUrl: null };
    await refresh();
    contains('[data-role="plan-card"]', 'Switches to Standard on Nov 1.');
    contains('[data-role="plan-card"]', 'Compute starts once payment is confirmed. This upgrade expires Oct 20.');
    await fixture();
    assert.equal(text().includes('Switches to Standard on'), false);
    assert.equal(text().includes('Compute starts once payment'), false);
    pass('five plan variants, catalog allowances/prices, all status chips and scheduled lines');

    for ( const flag of Object.keys(summary.actions) ) {
        summary = v2();
        for ( const key of Object.keys(summary.actions) ) summary.actions[key] = key === flag;
        await refresh();
        for ( const action of ['checkout', 'portal', 'upgrade', 'downgrade', 'cancel', 'overage'] ) has(`[data-action="${action}"]`, action === flag);
        assert.equal(qa('[data-role="size-selector"] input:not(:disabled)').length, flag === 'selectSize' ? 3 : 0);
        summary.actions[flag] = false;
        await refresh();
        for ( const action of ['checkout', 'portal', 'upgrade', 'downgrade', 'cancel', 'overage'] ) has(`[data-action="${action}"]`, false);
        assert.equal(qa('[data-role="size-selector"] input:not(:disabled)').length, 0);
    }
    summary = v2(); summary.plan.status = 'cancels'; summary.plan.cancelsAt = END;
    summary.actions.upgrade = true;
    await refresh(); has('[data-action="resume"]');
    has('[data-action="resume"].ezil-settings-btn-primary');
    has('[data-role="plan-actions"] [data-action="upgrade"].ezil-settings-btn-primary', false);
    summary.actions.cancel = false; await refresh(); has('[data-action="resume"]', false);
    has('[data-role="plan-actions"] [data-action="upgrade"].ezil-settings-btn-primary');
    pass('every action flag has positive and negative controls');

    summary = v2('free');
    summary.catalog.offers[0].priceCents = 2750;
    summary.catalog.offers[1].priceCents = 12345;
    summary.catalog.offers[1].allowanceStdSeconds = 600 * 3600;
    summary.catalog.offers.reverse();
    await refresh();
    const cards = qa('[data-role="plan-picker"] article');
    assert.ok(q('[data-role="plan-actions"]').matches(':empty'), 'Free plan actions are truly empty for CSS hiding');
    assert.equal(cards.length, 2);
    assert.ok(cards[0].textContent.includes('EZiL Standard'));
    assert.ok(cards[0].textContent.includes('$27.50/month · before tax'));
    assert.ok(cards[0].textContent.includes('60 standard-hours each billing period'));
    assert.ok(cards[0].textContent.includes('2 vCPU · 8 GiB'));
    assert.ok(cards[1].textContent.includes('$123.45/month · before tax'));
    assert.ok(cards[1].textContent.includes('2, 4 or 8 vCPU · up to 32 GiB'));
    assert.ok(cards[1].textContent.includes('Optional usage beyond 600 standard-hours at $0.25 each — off unless you turn it on.'));
    for ( const card of cards ) {
        assert.ok(card.querySelector('.ezil-billing-offer-price strong'));
        assert.equal(card.querySelector('.ezil-billing-offer-price span').textContent, '/month · before tax');
        assert.equal(card.querySelectorAll('.ezil-billing-offer-allowances li').length, 2);
        assert.equal(card.lastElementChild.dataset.action, 'checkout');
    }
    assert.equal(cssRule('.ezil-billing-offer-price strong')['font-size'], '24px');
    assert.ok(parseInt(cssRule('.ezil-billing-offer-allowances').gap, 10) <= 6);
    assert.equal(cssRule('.ezil-billing-offers button')['margin-top'], 'auto');
    assert.equal(qa('[data-role="plan-picker"] .ezil-settings-btn-primary').length, 2);
    for ( const sku of ['standard_monthly_v2', 'compute_monthly_v2'] ) {
        const button = q(`[data-action="checkout"][data-sku="${sku}"]`), before = sheets.length;
        click(button); click(button);
        assert.equal(sheets.length, before + 1);
        const sheet = sheets.at(-1);
        assert.equal(sheet.sku, sku);
        assert.deepEqual(sheet.offer, summary.catalog.offers.find(offer => offer.sku === sku));
        assert.deepEqual(sheet.sizes, summary.catalog.sizes);
        // Promotion review: the checkout sheet reads where the files are (a held AWS computer keeps its disk).
        assert.deepEqual(sheet.summary, summary);
        assert.equal(sheet.container, q('.window[data-app="settings"] .window-body'));
        assert.equal(typeof sheet.trpc.query, 'function');
        assert.equal(typeof sheet.trpc.mutate, 'function');
        assert.equal(typeof sheet.onClose, 'function');
        await closeSheet();
        click(button); assert.equal(sheets.length, before + 2);
        const beforeSummary = count(), beforeHistory = count('history');
        sheets.at(-1).onDone();
        sheets.at(-1).handle.close();
        await settle(); audit();
        assert.equal(count(), beforeSummary + 1);
        assert.equal(count('history'), beforeHistory + 1);
    }
    legacyClose = true;
    for ( const mountOnPage of [false, true] ) {
        pageCheckout = mountOnPage;
        click(q('[data-action="checkout"]')); await closeSheet();
        const afterLegacy = sheets.length;
        click(q('[data-action="checkout"]'));
        assert.equal(sheets.length, afterLegacy + 1, 'v1 removal observer releases pane and page checkout');
        await closeSheet();
    }
    legacyClose = false; pageCheckout = false;
    openerFailure = true; click(q('[data-action="checkout"]'));
    contains('[data-role="billing-action-error"]', 'Could not open billing. Try again.');
    openerFailure = false; click(q('[data-action="checkout"]')); await closeSheet();
    pass('plan picker, DTO checkout options, double-click guard, callbacks and v1 close fallback');

    summary = v2();
    summary.compute.usedStdSeconds = 765001;
    summary.compute.remainingActualSecondsBySize = { 'std-2': 1803599, 'cmp-4': 900359, 'cmp-8': 450359, 'free-cf': 999999 };
    await refresh();
    contains('[data-meter="compute"] .ezil-billing-usage', '212.6');
    contains('[data-meter="compute"]', 'of 500 standard-hours');
    const bar = q('[data-meter="compute"] [role="progressbar"]');
    assert.equal(bar.getAttribute('aria-valuemin'), '0'); assert.equal(bar.getAttribute('aria-valuemax'), '100');
    assert.equal(bar.getAttribute('aria-valuenow'), '42');
    assert.equal(bar.getAttribute('aria-valuetext'), '212.6 of 500 standard-hours');
    contains('[data-meter="compute"]', 'Resets Nov 1 (UTC)');
    contains('[data-role="size-hours"]', 'Included time left');
    contains('[data-role="size-hours"] [data-size="cmp-8"]', '≈ 125 h at 8 vCPU');
    contains('[data-role="size-hours"] [data-size="cmp-4"]', '≈ 250 h at 4 vCPU');
    contains('[data-role="size-hours"] [data-size="std-2"]', '≈ 500 h at 2 vCPU');
    assert.equal(q('[data-role="size-hours"]').textContent, 'Included time left: ≈ 500 h at 2 vCPU · ≈ 250 h at 4 vCPU · ≈ 125 h at 8 vCPU');
    assert.equal(q('[data-role="size-hours"]').tagName, 'P');
    assert.ok(qa('[data-role="size-hours"] [data-size]').every(element => element.tagName === 'SPAN'));
    has('[data-role="size-hours"] ul', false);
    has('[data-role="size-hours"] [data-size="free-cf"]', false);
    contains('[data-meter="compute"]', '1 standard-hour = 1 hour at 2 vCPU.');
    contains('[data-meter="compute"]', '4 vCPU uses 2 per hour; 8 vCPU uses 4 per hour.');
    summary.compute.allowedSizes = ['std-2', 'cmp-8']; await refresh();
    has('[data-role="size-hours"] [data-size="cmp-4"]', false);
    for ( const [seconds, label] of [[59, '0 m'], [2759, '45 m'], [3599, '59 m'], [3600, '1 h'], [7199, '1 h']] ) {
        summary = v2();
        summary.compute.remainingStdSeconds = seconds;
        summary.compute.usedStdSeconds = summary.compute.allowanceStdSeconds - seconds;
        summary.compute.remainingActualSecondsBySize = Object.fromEntries(summary.compute.allowedSizes.map(code =>
            [code, Math.floor(seconds / summary.catalog.sizes.find(size => size.code === code).weight)]));
        await refresh();
        assert.equal(q('[data-role="size-hours"] [data-size="std-2"]').textContent, `≈ ${label} at 2 vCPU`);
        assert.equal(q('input[value="std-2"]').closest('label').querySelector('span > span:last-child').textContent, `≈ ${label} included left`);
    }
    pass('compact included-time line floors minutes below one hour and whole hours in the line and radios');
    summary = v2();
    summary.compute.remainingStdSeconds = 0;
    summary.compute.remainingActualSecondsBySize = { 'std-2': 0, 'cmp-4': 0, 'cmp-8': 0, 'free-cf': 999 };
    for ( const [over, caption] of [[0, 'of 500 standard-hours'], [360000, 'of 500 standard-hours · 100 over'], [360001, 'of 500 standard-hours · 100.1 over']] ) {
        summary.compute.usedStdSeconds = summary.compute.allowanceStdSeconds + over;
        await refresh();
        assert.equal(q('[data-role="size-hours"]').textContent, 'No included time left this period.');
        assert.equal(q('[data-meter="compute"] .ezil-billing-allowance').textContent, caption);
        assert.equal(q('[data-meter="compute"] [role="progressbar"]').getAttribute('aria-valuenow'), '100');
    }
    summary.compute.remainingActualSecondsBySize['std-2'] = 120;
    await refresh();
    contains('[data-role="size-hours"]', 'Included time left: ≈ 2 m at 2 vCPU');
    assert.equal(qa('[data-role="size-hours"] [data-size]').length, 3, 'mixed zero/nonzero sizes remain visible');
    pass('zero included-time message, allowed sizes only and rounded-up over-allowance caption');
    for ( const meter of ['compute', 'storage', 'ai'] ) for ( const state of ['ok', 'low', 'exhausted', 'over_cap', 'unavailable'] ) {
        summary = v2(); summary[meter].state = state;
        await refresh();
        assert.ok(q(`[data-meter="${meter}"]`).classList.contains(`is-${state}`));
        has(`[data-meter="${meter}"] [role="progressbar"]`, state !== 'unavailable');
        has('[data-role="billing-nudge"]', ['low', 'exhausted', 'over_cap'].includes(state));
    }
    for ( const [seconds, value] of [[0, '0'], [3600000, '100']] ) {
        summary = v2(); summary.compute.usedStdSeconds = seconds; await refresh();
        assert.equal(q('[data-meter="compute"] [role="progressbar"]').getAttribute('aria-valuenow'), value);
    }
    await fixture(v2('free', 8));
    contains('[data-meter="compute"]', '1 h 15 m'); contains('[data-meter="compute"]', 'of 8 h');
    has('[data-role="size-hours"] [data-size="free-cf"]');
    pass('compute rounding, accessible meter values, remaining time, allowed sizes and all meter states');

    await fixture();
    const radios = qa('[data-role="size-selector"] input');
    assert.equal(radios.length, 3);
    assert.equal(q('[data-role="size-selector"] legend').textContent, 'Computer size');
    for ( const input of radios ) {
        assert.equal(input.type, 'radio'); assert.equal(input.name, 'ezil-billing-size');
        assert.ok(input.closest('label')); assert.equal(input.tabIndex, 0);
        input.focus(); assert.equal(window.document.activeElement, input);
    }
    contains('[data-role="size-selector"]', 'Uses 1 standard-hour per hour');
    contains('[data-role="size-selector"]', 'Uses 4 standard-hours per hour');
    assert.equal(q('[data-role="size-status"]').getAttribute('aria-live'), 'polite');
    let releaseMutation;
    mutation = () => new Promise(resolve => { releaseMutation = resolve; });
    const beforeSize = count(), originalMeter = q('[data-meter="compute"]');
    changeSize('cmp-8');
    assert.deepEqual(calls.at(-1).input, { size: 'cmp-8' });
    assert.ok(calls.at(-1).url.endsWith('/billing.selectSize'));
    assert.equal(calls.at(-1).method, 'POST');
    contains('[data-role="size-status"]', 'Saving…');
    assert.ok(qa('[data-pane="billing"] button, [data-pane="billing"] input').every(el => el.disabled));
    const pendingCalls = calls.length;
    click(q('[data-action="portal"]')); assert.equal(calls.length, pendingCalls);
    releaseMutation(reply({ selectedSize: 'cmp-8' })); await settle(); audit();
    contains('[data-role="size-status"]', 'Size saved.');
    assert.equal(q('input[value="cmp-8"]').checked, true);
    assert.equal(count(), beforeSize); assert.equal(q('[data-meter="compute"]'), originalMeter);
    click(q('[data-action="overage"]'));
    assert.equal(sheets.at(-1).summary.compute.selectedSize, 'cmp-8'); await closeSheet();
    mutation = () => failure('size_not_allowed', 'BAD_REQUEST');
    changeSize('cmp-4'); await settle(); audit();
    contains('[data-role="size-status"]', "That size isn't included in your plan.");
    assert.equal(q('input[value="cmp-8"]').checked, true); assert.equal(q('input[value="cmp-4"]').checked, false);
    assert.ok(qa('[data-role="size-selector"] input').every(el => !el.disabled));
    const beforeSame = calls.length;
    changeSize('cmp-8'); await settle(); assert.equal(calls.length, beforeSame);
    for ( const [family, name, size] of [['standard', 'EZiL Standard', '2 vCPU · 8 GiB'], ['pro_legacy', 'EZiL Pro', '2 vCPU · 8 GiB'], ['free', 'EZiL Free', '2 vCPU · 6 GiB']] ) {
        for ( const upgrade of [true, false] ) {
            summary = v2(family); summary.actions.upgrade = upgrade; summary.actions.selectSize = true;
            await refresh();
            assert.equal(q('[data-role="size-selector"]').tagName, 'SECTION');
            assert.equal(q('[data-role="size-selector"] h4').textContent, 'Computer size');
            assert.equal(qa('[data-role="size-selector"] input').length, 0);
            contains('[data-role="size-locked"]', size);
            contains('[data-role="size-locked"]', `Included with ${name}`);
            const upgrades = qa('[data-role="size-selector"] [data-action="upgrade"]');
            assert.equal(upgrades.length, Number(upgrade));
            if ( upgrade ) {
                assert.equal(upgrades[0].textContent, 'Upgrade to Compute for 4 or 8 vCPU');
                assert.equal(q('[data-role="size-selector"]').textContent.split('Upgrade to Compute').length, 2, 'upgrade copy appears once');
                click(upgrades[0]); assert.equal(sheets.at(-1).kind, 'upgrade'); await closeSheet();
            }
        }
    }
    await fixture(v2('free'));
    for ( const selector of ['[data-role="plan-card"]', '[data-role="size-selector"]'] ) {
        contains(selector, '2 vCPU · 6 GiB'); assert.doesNotMatch(q(selector).textContent, /8 GiB/);
    }
    // A portal mutation must preserve the static size card.
    summary.actions.portal = true; await refresh();
    mutation = () => reply({ url: 'https://billing.example.test/session' });
    click(q('[data-action="portal"]')); await settle();
    assert.equal(qa('[data-role="size-selector"] input').length, 0);
    contains('[data-role="size-locked"]', 'Included with EZiL Free');
    pass('native size controls, pending lock, successful save without reload, rollback and locked plans');

    summary = v2(); summary.compute.session.activeDeadline = new Date(now + (2 * 3600 + 14 * 60) * 1000).toISOString();
    await refresh();
    assert.equal(q('[data-role="session-note"]').textContent, 'Sessions run up to 6 hours, then your work is saved and the computer restarts. Files and installed tools are kept; running processes start fresh.');
    assert.equal(q('[data-role="session-countdown"]').textContent, 'This session saves and restarts in 2 h 14 m.');
    assert.ok(q('[data-role="session-note"]').closest('.ezil-billing-card'));
    assert.equal(q('[data-role="session-note"]').nextElementSibling, q('[data-role="session-countdown"]'));
    assert.equal(intervals.size, 1);
    assert.equal(q('[data-role="session-countdown"]').classList.contains('ezil-billing-warning'), false);
    const firstTimer = [...intervals.keys()][0];
    now += (2 * 3600 - 60) * 1000;
    [...intervals.values()].forEach(fn => fn());
    contains('[data-role="session-countdown"]', '15 m');
    assert.equal(q('[data-role="session-countdown"]').classList.contains('ezil-billing-warning'), true);
    now += 15 * 60000;
    [...intervals.values()].forEach(fn => fn());
    assert.equal(q('[data-role="session-countdown"]').textContent, 'This session is saving and restarting now.');
    await refresh(); assert.equal(intervals.size, 1); assert.equal(intervals.has(firstTimer), false);
    click(q('[data-tab="account"]')); assert.equal(intervals.size, 0);
    click(q('[data-tab="billing"]')); await settle(); assert.equal(intervals.size, 1);
    await window.$(q('.window[data-app="settings"]')).close(); await settle(); assert.equal(intervals.size, 0);
    await open(); assert.equal(intervals.size, 1);
    summary.compute.session.activeDeadline = null; await refresh();
    has('[data-role="session-countdown"]', false); assert.equal(intervals.size, 0);
    pass('exact session note, 30-second countdown, warning/deadline and timer cleanup');

    await fixture();
    contains('[data-role="overage"]', 'Off. When your 500 standard-hours are used up, your computer saves and pauses until the next period.');
    assert.equal(q('[data-role="overage"]').dataset.enabled, 'false');
    assert.equal(q('[data-role="overage"] button').textContent, 'Turn on…');
    click(q('[data-role="overage"] button')); assert.equal(sheets.at(-1).kind, 'overage'); assert.deepEqual(sheets.at(-1).summary, summary); await closeSheet();
    for ( const family of ['free', 'standard'] ) { await fixture(v2(family)); has('[data-role="overage"]', false); }
    summary = v2(); summary.overage.available = false; await refresh(); has('[data-role="overage"]', false);
    summary = v2(); summary.compute.allowanceStdSeconds = 600000; summary.catalog.offers[1].allowanceStdSeconds = 700 * 3600;
    await refresh(); contains('[data-role="overage"]', 'When your 700 standard-hours');
    summary.overage.enabled = true; summary.overage.accruedCents = 375; summary.overage.acceptedVersion = TERMS; summary.overage.acceptedAt = '2026-10-18T00:00:00Z';
    await refresh();
    assert.equal(q('[data-role="overage"]').dataset.enabled, 'true');
    contains('[data-role="overage"]', 'On · up to $25.00 a period at $0.25 per standard-hour.');
    contains('[data-role="overage"]', 'Accrued this period: $3.75.');
    assert.equal(q('[data-action="overage"]').textContent, 'Change cap');
    click(q('[data-action="overage"]')); assert.deepEqual(sheets.at(-1).summary, summary); await closeSheet();
    assert.equal(text().includes('The overage terms changed.'), false);
    summary.overage.acceptedVersion = 'old'; await refresh();
    contains('[data-role="overage"]', 'The overage terms changed. Review them to keep overage on.');
    assert.equal(q('[data-role="overage"] p.ezil-billing-warning').textContent, 'The overage terms changed. Review them to keep overage on.');
    assert.equal(q('[data-action="overage"]').textContent, 'Review terms');
    click(q('[data-action="overage"]')); assert.equal(sheets.at(-1).kind, 'overage'); await closeSheet();
    for ( const [reason, copy] of [['cap_reached', 'Overage reached your $25.00 cap. Your computer saves and pauses until the next period, or raise the cap.'], ['payment_failed', "Overage is off because a usage invoice wasn't paid."]] ) {
        summary.overage.pausedReason = reason; await refresh();
        assert.equal(q('[data-role="overage-paused"]').dataset.reason, reason);
        assert.equal(q('[data-role="overage-paused"]').textContent, copy);
    }
    summary.overage.pausedReason = null; await refresh(); has('[data-role="overage-paused"]', false);
    let beforeMutationSummary = count(), beforeMutationHistory = count('history');
    mutation = () => reply({ ...summary.overage, enabled: false });
    click(q('[data-action="overage-off"]'));
    const offCall = calls.at(-1);
    assert.ok(offCall.url.endsWith('/billing.setOverage'));
    assert.deepEqual(offCall.input, { enabled: false, capCents: 2500, termsVersion: TERMS });
    await settle(); audit();
    assert.equal(count(), beforeMutationSummary + 1); assert.equal(count('history'), beforeMutationHistory + 1);
    mutation = () => failure('terms_version_mismatch');
    click(q('[data-action="overage-off"]')); await settle();
    contains('[data-role="billing-action-error"]', errorTable.terms_version_mismatch);
    summary.actions.overage = false; await refresh(); has('[data-action="overage-off"]', false); has('[data-action="overage"]', false);
    pass('overage availability, on/off, changed terms, paused reasons, sheet options and exact disable payload');

    summary = v2(); summary.overage.enabled = true; summary.overage.accruedCents = 375;
    summary.estimate = { ...summary.estimate, subscriptionCents: 12345, accruedOverageCents: 375, worstCaseOverageCents: 4200 };
    await refresh();
    contains('[data-role="estimate"]', 'Next charge on Nov 1: $123.45 subscription before tax.');
    contains('[data-role="estimate"]', 'Usage so far: $3.75, billed separately.');
    contains('[data-role="estimate"]', 'At your cap: up to $42.00, billed separately.');
    assert.equal(qa('[data-role="estimate"] p').length, 3);
    for ( const key of ['subscriptionCents', 'nextChargeAt'] ) {
        const original = summary.estimate[key]; summary.estimate[key] = null; await refresh();
        contains('[data-role="estimate"]', 'No upcoming subscription charge.');
        assert.equal(q('[data-role="estimate"]').textContent.includes('Next charge on'), false);
        summary.estimate[key] = original;
    }
    summary.overage.enabled = false; await refresh();
    contains('[data-role="estimate"]', 'Usage so far: $3.75, billed separately.');
    assert.equal(q('[data-role="estimate"]').textContent.includes('At your cap:'), false);
    summary.overage.accruedCents = 0; summary.estimate.accruedOverageCents = 0; await refresh();
    assert.equal(qa('[data-role="estimate"] p').length, 1);
    summary.overage.enabled = true; summary.estimate.worstCaseOverageCents = 0; await refresh();
    contains('[data-role="estimate"]', 'Usage so far: $0.00, billed separately.');
    contains('[data-role="estimate"]', 'At your cap: up to $0.00, billed separately.');
    await fixture(v2('standard')); assert.equal(qa('[data-role="estimate"] p').length, 1);
    await fixture(v2('free')); has('[data-role="estimate"]', false);
    pass('subscription and usage estimates stay separate with conditional lines');

    for ( const kind of ['upgrade', 'downgrade', 'cancel', 'overage'] ) {
        summary = v2(kind === 'upgrade' ? 'standard' : 'compute'); await refresh();
        const button = q(`[data-action="${kind}"]`), before = sheets.length;
        click(button); click(button);
        assert.equal(sheets.length, before + 1);
        const sheet = sheets.at(-1);
        assert.equal(sheet.kind, kind); assert.deepEqual(sheet.summary, summary);
        assert.equal(sheet.container, q('.window-body'));
        assert.equal(typeof sheet.trpc.query, 'function'); assert.equal(typeof sheet.trpc.mutate, 'function');
        assert.equal(typeof sheet.onDone, 'function'); assert.equal(typeof sheet.onClose, 'function');
        // Guard covers different entry points too.
        click(q('[data-action="portal"]')); assert.equal(sheets.length, before + 1);
        await closeSheet(); click(button); assert.equal(sheets.length, before + 2);
        const beforeDone = count(), historyBeforeDone = count('history');
        sheets.at(-1).onDone(); sheets.at(-1).handle.close(); await settle(); audit();
        assert.equal(count(), beforeDone + 1); assert.equal(count('history'), historyBeforeDone + 1);
        openerFailure = true; click(q(`[data-action="${kind}"]`));
        contains('[data-role="billing-action-error"]', 'Could not open billing. Try again.');
        openerFailure = false; click(q(`[data-action="${kind}"]`)); await closeSheet();
    }
    summary = v2(); summary.plan.status = 'cancels'; summary.plan.cancelsAt = END; await refresh();
    mutation = () => reply({ cancelsAt: null });
    beforeMutationSummary = count(); beforeMutationHistory = count('history');
    click(q('[data-action="resume"]'));
    assert.ok(calls.at(-1).url.endsWith('/billing.cancelAtPeriodEnd')); assert.deepEqual(calls.at(-1).input, { cancel: false });
    await settle(); assert.equal(count(), beforeMutationSummary + 1); assert.equal(count('history'), beforeMutationHistory + 1);
    mutation = () => failure('not_subscribed'); click(q('[data-action="resume"]')); await settle();
    contains('[data-role="billing-action-error"]', errorTable.not_subscribed);
    pass('all four sheet ports, guard release after throws, callbacks and resume mutation');

    summary = v2(); summary.compute.state = 'low'; summary.compute.selectedSize = 'cmp-8'; summary.compute.remainingActualSecondsBySize['cmp-8'] = 5400;
    await refresh();
    contains('[data-role="billing-nudge"]', 'Included compute is running low: ≈ 1 h 30 m left at 8 vCPU · 32 GiB.');
    assert.equal(q('[data-role="billing-nudge"] button').textContent, 'Turn on overage…');
    click(q('[data-role="billing-nudge"] button')); assert.equal(sheets.at(-1).kind, 'overage'); await closeSheet();
    summary.actions.upgrade = true; await refresh();
    assert.equal(q('[data-role="billing-nudge"] button').textContent, 'Upgrade to Compute');
    assert.equal(qa('[data-role="billing-nudge"] button').length, 1);
    summary.actions.upgrade = false; summary.overage.enabled = true; await refresh(); has('[data-role="billing-nudge"] button', false);
    summary.overage.enabled = false; summary.actions.overage = false; await refresh(); has('[data-role="billing-nudge"] button', false);
    summary.compute.state = 'exhausted'; await refresh(); contains('[data-role="billing-nudge"]', 'Included compute is used up for this period.');
    await fixture(); has('[data-role="billing-nudge"]', false);
    contains('[data-meter="storage"]', '1.5 GB'); contains('[data-meter="storage"]', 'of 2.0 GB');
    summary.storage.measuredAt = new Date(now - 120000).toISOString(); await refresh(); contains('[data-meter="storage"]', 'Updated 2 min ago');
    // Unmeasured (no time, or the new server's null): no number, no bar, no Full/Almost full state.
    summary.storage.measuredAt = null; await refresh(); contains('[data-meter="storage"]', 'Not measured yet');
    assert.doesNotMatch(q('[data-meter="storage"]').textContent, /1\.5 GB|0\.0 GB/); has('[data-meter="storage"] [role="progressbar"]', false);
    assert.ok(q('[data-meter="storage"]').classList.contains('is-unavailable')); contains('[data-meter="storage"]', '2.0 GB allowance');
    Object.assign(summary.storage, { usedBytes: null, state: 'unavailable' }); await refresh(); contains('[data-meter="storage"]', 'Not measured yet');
    has('[data-meter="storage"] [role="progressbar"]', false); has('[data-role="billing-nudge"]', false);
    // An older server's synthetic "0" with no measurement time is not a measurement either.
    Object.assign(summary.storage, { usedBytes: '0', state: 'ok' }); await refresh(); assert.doesNotMatch(q('[data-meter="storage"]').textContent, /0\.0 GB/);
    // Positive control: a measured zero is shown as measured.
    summary.storage.measuredAt = new Date(now - 120000).toISOString(); await refresh(); contains('[data-meter="storage"]', '0.0 GB'); contains('[data-meter="storage"]', 'of 2.0 GB');
    has('[data-meter="storage"] [role="progressbar"]', true);
    contains('[data-meter="ai"]', 'Coming soon'); contains('[data-meter="ai"]', 'AI assistant coming soon');
    assert.doesNotMatch(q('[data-meter="ai"]').textContent, /\$|credit ready|trial ready/i);
    summary.ai = { state: 'ok', trialMicro: '500000', includedMicro: '3000000', purchasedMicro: '10000000', includedExpiresAt: END };
    await refresh(); contains('[data-meter="ai"]', '$13.50 left'); contains('[data-meter="ai"]', 'Included credit expires Nov 1');
    summary.ai.trialMicro = '90071992547409930000'; summary.ai.includedMicro = '70000'; summary.ai.purchasedMicro = '0';
    summary.storage.usedBytes = '900719925474099399999'; await refresh();
    contains('[data-meter="ai"]', '$90071992547410.00 left'); contains('[data-meter="storage"]', '838860800000.0 GB');
    assert.equal(q('[data-meter="storage"] [role="progressbar"]').getAttribute('aria-valuenow'), '100');
    summary.ai.state = 'unavailable'; await refresh(); assert.doesNotMatch(q('[data-meter="ai"]').textContent, /\$/);
    for ( const [href, label] of [['/pricing', 'Plans'], ['/refunds', 'Refund policy'], ['mailto:contact@ezil.work', 'Support']] ) assert.equal(pane().querySelector(`a[href="${href}"]`).textContent, label);
    pass('attention nudges, one primary action, storage/AI behavior, exact large balances and footer');

    summary = v2(); summary.plan.paymentIssue = 'payment_failed'; await refresh();
    assert.equal(q('[data-role="payment-banner"]').dataset.issue, 'payment_failed');
    assert.equal(q('[data-role="payment-banner"]').getAttribute('role'), 'status');
    contains('[data-role="payment-banner"]', "Your last payment didn't go through. Update your payment method to keep your plan.");
    assert.equal(q('[data-role="payment-banner"] button').textContent, 'Update payment method');
    mutation = () => reply({ url: 'https://billing.example.test/session' });
    click(q('[data-role="payment-banner"] button')); await settle();
    assert.deepEqual(opened.at(-1), ['https://billing.example.test/session', '_blank', 'noopener']);
    assert.ok(calls.at(-1).url.endsWith('/billing.portal')); assert.equal(calls.at(-1).method, 'POST');
    summary.actions.portal = false; await refresh(); has('[data-role="payment-banner"] button', false);
    summary.actions.portal = true; summary.plan.paymentIssue = 'requires_action';
    summary.plan.pendingUpgrade = { toSku: 'compute_monthly_v2', expiresAt: END, hostedInvoiceUrl: 'https://invoice.example.test/pending' };
    // Deliberately unsorted, mixing kinds and statuses; pending upgrade wins first.
    history = [invoice('subscription', '2026-10-10T00:00:00Z'), { ...invoice('overage', '2026-10-25T00:00:00Z'), url: 'https://invoice.example.test/wrong-kind' },
        { ...invoice('subscription', '2026-10-15T00:00:00Z'), url: 'https://invoice.example.test/newest-subscription' },
        { ...invoice('subscription', '2026-10-28T00:00:00Z', 'paid'), url: 'https://invoice.example.test/already-paid' }];
    await refresh();
    contains('[data-role="payment-banner"]', 'Your bank needs you to confirm a payment.');
    assert.equal(q('[data-role="payment-banner"] button').textContent, 'Confirm payment');
    assert.equal(q('[data-role="payment-banner"] button').dataset.kind, 'subscription');
    let beforePortal = count('portal');
    click(q('[data-action="open-invoice"]')); await settle();
    assert.deepEqual(opened.at(-1), ['https://invoice.example.test/pending', '_blank', 'noopener']);
    assert.equal(count('portal'), beforePortal);
    summary.plan.pendingUpgrade.hostedInvoiceUrl = 'javascript:alert(1)'; await refresh();
    click(q('[data-action="open-invoice"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://invoice.example.test/newest-subscription');
    assert.equal(count('portal'), beforePortal);
    summary.plan.pendingUpgrade = null;
    history[2].url = 'javascript:alert(1)'; await refresh();
    click(q('[data-action="open-invoice"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://invoice.example.test/subscription');
    history[0].url = null; await refresh();
    click(q('[data-action="open-invoice"]')); await settle();
    assert.equal(count('portal'), beforePortal + 1); assert.equal(opened.at(-1)[0], 'https://billing.example.test/session');
    summary.plan.paymentIssue = 'overage_unpaid'; summary.plan.pendingUpgrade = { toSku: 'compute_monthly_v2', expiresAt: END, hostedInvoiceUrl: 'https://invoice.example.test/not-usage' };
    history = [{ ...invoice('overage', '2026-10-10T00:00:00Z'), url: 'https://invoice.example.test/old-usage' }, invoice('subscription', '2026-10-29T00:00:00Z'),
        { ...invoice('overage', '2026-10-15T00:00:00Z'), url: 'https://invoice.example.test/new-usage' }, invoice('overage', '2026-10-28T00:00:00Z', 'paid')];
    await refresh();
    assert.equal(q('[data-role="payment-banner"]').dataset.issue, 'overage_unpaid');
    contains('[data-role="payment-banner"]', 'Overage is paused until your usage invoice is paid. Your computer stops at your included allowance; saved files are kept.');
    assert.equal(q('[data-action="open-invoice"]').textContent, 'Pay usage invoice');
    assert.equal(q('[data-action="open-invoice"]').dataset.kind, 'overage');
    beforePortal = count('portal');
    click(q('[data-action="open-invoice"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://invoice.example.test/new-usage'); assert.equal(count('portal'), beforePortal);
    history[2].url = 'javascript:alert(1)'; await refresh();
    click(q('[data-action="open-invoice"]')); await settle(); assert.equal(opened.at(-1)[0], 'https://invoice.example.test/old-usage');
    history[0].url = null; await refresh();
    click(q('[data-action="open-invoice"]')); await settle(); assert.equal(count('portal'), beforePortal + 1);
    summary.actions.portal = false; await refresh();
    const beforeNoPortal = calls.length, beforeNoURL = opened.length;
    click(q('[data-action="open-invoice"]')); await settle();
    assert.equal(calls.length, beforeNoPortal); assert.equal(opened.length, beforeNoURL);
    contains('[data-role="billing-action-error"]', fallback);
    // History resolves after the banner renders: click must use the current history.
    let releaseHistory;
    summary.actions.portal = true;
    getHistory = () => new Promise(resolve => { releaseHistory = resolve; });
    await refresh(); contains('[data-role="invoice-rows"]', 'Loading invoices…');
    releaseHistory(reply([invoice('overage')])); await settle();
    click(q('[data-action="open-invoice"]')); await settle(); assert.equal(opened.at(-1)[0], 'https://invoice.example.test/overage');
    getHistory = () => reply(history);
    summary.plan.paymentIssue = null; await refresh(); has('[data-role="payment-banner"]', false);
    const beforeUnsafe = opened.length;
    mutation = () => new Promise(resolve => { releaseMutation = resolve; });
    const portal = q('[data-action="portal"]'); click(portal);
    assert.ok(qa('[data-pane="billing"] button, [data-pane="billing"] input').every(el => el.disabled));
    const beforeDuplicate = count('portal'); click(portal); assert.equal(count('portal'), beforeDuplicate);
    releaseMutation(reply({ url: 'javascript:alert(1)' })); await settle();
    assert.equal(opened.length, beforeUnsafe); assert.equal(portal.disabled, false);
    contains('[data-role="billing-action-error"]', fallback);
    mutation = () => failure('customer_conflict', 'BAD_REQUEST'); click(portal); await settle();
    contains('[data-role="billing-action-error"]', errorTable.customer_conflict);
    mutation = () => { throw new Error('network down'); }; click(portal); await settle();
    contains('[data-role="billing-action-error"]', fallback);
    // Allow-list, not a deny-list: only https: may ever be opened (javascript:, data:, vbscript: all refused).
    assert.equal(opened.every(([url]) => new URL(url).protocol === 'https:'), true);
    pass('all payment banners, click-time invoice precedence, portal gating and unsafe-URL rejection');

    history = Array.from({ length: 14 }, (_, i) => ({ ...invoice(['subscription', 'overage', 'other'][i % 3], `2026-10-${String(i + 1).padStart(2, '0')}T12:00:00Z`, i === 13 ? 'paid' : 'open'), id: `in_${i}`, description: `Invoice ${i}`, url: `https://invoice.example.test/${i}` }));
    history[13].description = '<img src=x onerror=alert(1)>';
    history[13].amountPaidCents = '900719925474099300';
    summary = v2(); await refresh();
    assert.equal(qa('.ezil-billing-invoice').length, 12); has('[data-role="invoices-empty"]', false);
    contains('.ezil-billing-invoice', 'Oct 14, 2026'); contains('.ezil-billing-invoice', '$9007199254740993.00');
    contains('.ezil-billing-invoice', '<img src=x onerror=alert(1)>'); has('.ezil-billing-invoice img', false);
    assert.equal(qa('.ezil-billing-invoice').at(-1).querySelector('time').textContent, 'Oct 3, 2026');
    assert.ok(qa('.ezil-billing-invoice')[1].textContent.includes('$23.45'), 'open invoice uses due amount');
    assert.equal(q('.ezil-billing-invoice a').target, '_blank'); assert.equal(q('.ezil-billing-invoice a').rel, 'noopener');
    assert.equal(q('.ezil-billing-invoice a').href, 'https://invoice.example.test/13');
    assert.deepEqual([...q('.ezil-billing-invoice-heading').children].map(element => element.tagName), ['TIME', 'SPAN']);
    assert.equal(q('.ezil-billing-invoice-heading [data-role="invoice-kind"]').dataset.kind, 'overage');
    assert.equal(q('.ezil-billing-invoice-description').textContent, '<img src=x onerror=alert(1)>');
    assert.deepEqual([...q('.ezil-billing-invoice-details').children].map(element => element.textContent), ['$9007199254740993.00', 'Paid', 'View ↗']);
    for ( const [kind, label] of [['subscription', 'Subscription'], ['overage', 'Usage'], ['other', 'Other']] ) assert.equal(q(`[data-role="invoice-kind"][data-kind="${kind}"]`).textContent, label);
    history[13].url = 'javascript:alert(1)'; await refresh(); assert.equal(q('.ezil-billing-invoice').querySelector('a'), null); contains('.ezil-billing-invoice', 'Link unavailable');
    for ( const kind of ['subscription', 'overage', 'other'] ) {
        history = [invoice(kind)]; await refresh(); contains('.ezil-billing-invoice', `EZiL ${kind}`);
    }
    getHistory = () => failure('History failed'); await refresh();
    contains('[data-role="invoices"]', "Couldn't load invoices."); assert.equal(qa('[data-meter]').length, 3); has('[data-action="portal"]');
    getHistory = () => reply([]);
    click(q('[data-role="invoices"] [data-action="retry"]')); await settle(); audit();
    contains('[data-role="invoices-empty"]', 'No invoices yet.'); has('[data-role="invoices"] [data-action="retry"]', false);
    history = []; getHistory = () => reply(history);
    pass('invoice kinds, paid/due amounts, newest 12, encoded descriptions, safe links and independent retry');

    for ( const sku of ['standard_monthly_v2', 'compute_monthly_v2'] ) {
        summary = v2('free'); const before = sheets.length;
        await open({ ...context, initialTab: 'billing', openUpgrade: sku });
        assert.equal(sheets.length, before + 1); assert.equal(sheets.at(-1).sku, sku);
        await closeSheet(); await refresh(); assert.equal(sheets.length, before + 1);
    }
    summary = v2('standard'); let beforeAuto = sheets.length;
    await open({ ...context, initialTab: 'billing', openUpgrade: 'compute_monthly_v2' });
    assert.equal(sheets.length, beforeAuto + 1); assert.equal(sheets.at(-1).kind, 'upgrade');
    await closeSheet(); await refresh(); assert.equal(sheets.length, beforeAuto + 1);
    summary = v2('free'); beforeAuto = sheets.length;
    let scrolled = 0;
    window.HTMLElement.prototype.scrollIntoView = function () { if ( this.dataset.role === 'plan-picker' ) scrolled++; };
    await open({ ...context, initialTab: 'billing', openUpgrade: true });
    assert.equal(sheets.length, beforeAuto); assert.equal(scrolled, 1);
    assert.equal(window.document.activeElement, q('[data-role="plan-picker"] button'));
    await refresh(); assert.equal(scrolled, 1);
    for ( const deepLink of [true, 'compute_monthly_v2', 'standard_monthly_v2', 'unknown_sku'] ) {
        summary = v2('free'); summary.actions.checkout = false;
        await open({ ...context, initialTab: 'billing', openUpgrade: deepLink }); assert.equal(sheets.length, beforeAuto);
        summary.actions.checkout = true; await refresh(); assert.equal(sheets.length, beforeAuto, 'first successful load consumes the deep link');
    }
    summary = v2('standard'); summary.actions.upgrade = false;
    await open({ ...context, initialTab: 'billing', openUpgrade: 'compute_monthly_v2' }); assert.equal(sheets.length, beforeAuto);
    summary = v2('free'); getSummary = () => failure('temporary');
    await open({ ...context, initialTab: 'billing', openUpgrade: 'standard_monthly_v2' }); assert.equal(sheets.length, beforeAuto);
    getSummary = () => reply(summary); click(q('[data-action="retry"]')); await settle();
    assert.equal(sheets.length, beforeAuto + 1, 'failed load does not consume deep link'); await closeSheet();
    pass('SKU and legacy deep links, focus, action gating and exactly-once successful activation');

    for ( const unavailable of [{ enabled: false }, { version: 1, enabled: true }] ) {
        await fixture(unavailable); contains('[data-role="billing-body"]', "Billing isn't available yet.");
        assert.equal(qa('[data-meter]').length, 0); has('[data-role="billing-body"] [role="alert"]', false);
    }
    getSummary = () => failure('private server detail'); await refresh();
    contains('[data-role="billing-body"] [role="alert"]', "Couldn't load billing. Try again.");
    assert.equal(text().includes('private server detail'), false);
    let releaseSummary;
    getSummary = () => new Promise(resolve => { releaseSummary = resolve; });
    click(q('[data-action="retry"]'));
    assert.equal(qa('.ezil-billing-skeleton').length, 3); assert.equal(q('[data-role="billing-body"]').getAttribute('aria-busy'), 'true');
    summary = v2(); releaseSummary(reply(summary)); await settle(); audit();
    contains('[data-role="plan-card"]', 'EZiL Compute'); has('.ezil-billing-skeleton', false);
    assert.equal(q('[data-role="billing-body"]').getAttribute('aria-busy'), 'false');
    getSummary = () => reply(summary);
    // Offer allowance/price owns the plan card even when the current meter is prorated.
    summary = v2('standard'); summary.compute.allowanceStdSeconds = 30000; summary.catalog.offers[0].allowanceStdSeconds = 90 * 3600; summary.catalog.offers[0].priceCents = 3000;
    await refresh(); contains('[data-role="plan-card"]', '90 standard-hours each billing period'); contains('.ezil-billing-price', '$30/month');
    pass('disabled/v1 summaries, failed summary retry, loading state and prorated plan-card source');

    // Round 5 (D6): one column — header, one state banner, current plan + Your computer, one usage card,
    // three plan cards, the AI top-up disclosure, invoices, footer. At most one primary per state (audit).
    for ( const tier of ['free', 'standard', 'premium'] ) {
        summary = summaryV3(tier); await open();
        contains('[data-role="plan-card"]', summary.plan.name);
        contains('[data-role="your-computer"]', `${summary.computer.vcpu} vCPU · ${summary.computer.memoryGiB} GB`);
        contains('[data-role="your-computer"]', summary.computer.sessionMaxSeconds === 3600 ? 'Sessions up to 1 hour' : 'Sessions up to 6 hours');
        contains('[data-role="your-computer"] [data-action="computer-tab"]', 'Change configuration ›');
        if ( tier !== 'free' ) {
            contains('[data-role="plan-card"]', `$${tier === 'standard' ? 20 : 100} / month`);
            contains('[data-role="plan-card"]', `Renews on Nov 1, 2026 for $${tier === 'standard' ? 20 : 100}.`);
            contains('[data-role="plan-status"]', 'Active');
            contains('[data-role="your-computer"]', 'AWS (India)');
            contains('.ezil-billing-header [data-action="portal"]', 'Manage payment');
            has('.ezil-billing-header [data-action="portal"].ezil-settings-btn-primary', false);
            contains('.ezil-billing-v3-footer [data-action="cancel"]', 'Cancel plan');
        } else contains('[data-role="plan-card"]', 'Free · no card on file');
        contains('[data-role="fair-use"]', 'Within fair use');
        for ( const selector of ['[role="progressbar"]', '[data-meter]', '[data-role="size-selector"]', '[data-role="overage"]', '[data-role="estimate"]', '[data-role="ai-usage"]'] ) has(selector, false);
        assert.doesNotMatch(text(), /\bcompute\b|standard-hour|instant|unlimited|Next start:/i);
        assert.deepEqual(qa('[data-role="plans"] [data-role="plan-offer"]').map(card => card.dataset.sku), ['free_v3', 'standard_monthly_v3', 'premium_monthly_v3']);
        contains(`[data-role="plan-offer"][data-sku="${summary.plan.sku}"][data-current]`, 'Current plan');
        const primary = qa('[data-pane="billing"] .ezil-settings-btn-primary');
        assert.deepEqual(primary.map(button => button.textContent), tier === 'free' ? ['Upgrade to Standard'] : tier === 'standard' ? ['Upgrade to Premium'] : []);
        const action = tier === 'free' ? '[data-role="plan-actions"] [data-action="checkout"]' : tier === 'standard' ? '[data-role="plan-actions"] [data-action="upgrade"]' : '[data-action="downgrade"]';
        click(q(action));
        if ( tier === 'free' ) {
            assert.equal(sheets.at(-1).kind, 'checkout');
            assert.equal(sheets.at(-1).sku, 'standard_monthly_v3');
        } else assert.equal(sheets.at(-1).kind, tier === 'standard' ? 'upgrade' : 'downgrade');
        await closeSheet();
    }
    // From Free, every higher plan card is a secondary checkout; Premium reaches Standard as a link.
    summary = summaryV3('free'); await refresh();
    assert.deepEqual(qa('[data-role="plan-offer"] [data-action="checkout"]').map(button => [button.dataset.sku, button.textContent, button.classList.contains('ezil-settings-btn-primary')]),
        [['standard_monthly_v3', 'Choose Standard', false], ['premium_monthly_v3', 'Choose Premium', false]]);
    summary = summaryV3('premium'); await refresh();
    contains('[data-role="plan-offer"][data-sku="standard_monthly_v3"] [data-action="downgrade"]', 'Switch to Standard');
    // Round 3 (plan §6.3): the configuration choice lives in Settings → Computer; Billing links there.
    has('[data-role="machine-picker"]', false);
    assert.equal(qa('input[name="ezil-billing-machine"]').length, 0);
    assert.ok(! /Next session's computer/.test(text()));
    for ( const role of ['meter-ai', 'meter-time', 'meter-storage'] ) has(`[data-role="${role}"]`);
    click(q('[data-action="computer-tab"]')); await settle();
    assert.equal(active(), 'computers');
    click(q('.ezil-settings-tab[data-tab="billing"]')); await settle();
    for ( const tier of ['free', 'standard'] ) {
        summary = summaryV3(tier); await refresh();
        has('[data-role="machine-picker"]', false);
        has('[data-action="computer-tab"]');
    }
    // The three rows (D6): every row means "left"; split AI credits, hours at the CURRENT configuration, the real disk.
    summary = summaryV3('premium');
    Object.assign(summary.ai, { included: { granted: 1000, remaining: 812, periodEnd: END }, purchased: { remaining: 500, expiresAt: '2027-01-15T00:00:00Z' }, starter: null, pendingFromRenewal: null });
    summary.computer.disk = { provisionedGiB: 50, usedBytes: null, growsOnSwitch: false };
    getUsage = () => reply({ enabled: true, version: 1, asOf: END, session: {}, storage: {}, period: { unit: 'standard_seconds', remainingStandardSeconds: 1630800, allowanceStandardSeconds: 1800000,
        currentSize: 'cmp-8', currentWeight: 4, remainingHoursAtCurrent: 113, equivalents: [{ size: 'std-2', weight: 1, hours: 453 }, { size: 'cmp-4', weight: 2, hours: 226 }, { size: 'cmp-8', weight: 4, hours: 113 }] } });
    await refresh(); audit();
    contains('[data-role="meter-ai"]', '812 of 1,000 left');
    assert.equal(q('[data-role="meter-ai"] [role="meter"]').getAttribute('aria-valuenow'), '81');
    contains('[data-role="meter-ai"]', '+ 500 purchased · expire Jan 15, 2027');
    contains('[data-role="meter-ai"]', 'Used by EZiL AI in Code and Chat.');
    contains('[data-role="meter-time"]', '113 h left');
    assert.equal(q('[data-role="meter-time"] [role="meter"]').getAttribute('aria-valuenow'), '90');
    contains('[data-role="meter-time"]', 'About 113 hours left at 8 vCPU');
    assert.doesNotMatch(q('[data-role="meter-time"]').textContent, /resets/i, 'the reset date lives in the usage card header');
    contains('[data-role="billing-usage"] .ezil-billing-section-head', 'Resets Nov 1, 2026');
    contains('[data-role="meter-time"]', 'Same as 226 hours at 4 vCPU or 453 hours at 2 vCPU.');
    contains('[data-role="meter-time"]', 'Bigger configurations use your monthly time sooner: 4 vCPU counts double, 8 vCPU counts four times.');
    contains('[data-role="meter-storage"]', '50 GB disk for your projects');
    contains('[data-role="your-computer"]', '50 GB disk');
    contains('[data-role="plans"]', 'Your computer keeps its 50 GB disk when you change plan.');
    assert.equal(calls.filter(call => call.url.includes('/billing.usage')).at(-1)?.url.includes('billing.usage'), true);
    summary.ai.pendingFromRenewal = { credits: 1000, at: END }; summary.ai.included = null; summary.ai.balance = 369; await refresh();
    contains('[data-role="meter-ai"]', '369 of 1,000 left');
    contains('[data-role="meter-ai"]', '1,000 more from Nov 1');
    getUsage = () => failure('unavailable'); summary = summaryV3('free'); summary.computer.disk = { provisionedGiB: null, usedBytes: null }; await refresh(); audit();
    contains('[data-role="meter-storage"]', 'Your files are saved between sessions.');
    assert.doesNotMatch(q('[data-role="meter-storage"]').textContent, /\d+ GB/);
    assert.doesNotMatch(q('[data-role="meter-time"]').textContent, /resets/i);
    contains('[data-role="billing-usage"] .ezil-billing-section-head', 'Resets Nov 1, 2026');
    has('[data-role="meter-time"] [role="meter"]', false);
    pass('D6 one column: plan card, Your computer, three left-meters, plan cards; no machine picker; Change configuration links to Computer');

    // Paid compute policy v1 (founder e713d157): the server's `policy: 'unmetered'` means no hours row, no reset, storage first.
    const usageBefore = getUsage;
    for ( const tier of ['standard', 'premium'] ) {
        summary = summaryV3(tier); summary.fairUse = { ...summary.fairUse, status: 'ok', policy: 'unmetered' };
        summary.computer.disk = { provisionedGiB: 50, usedBytes: null, growsOnSwitch: false };
        getUsage = () => reply({ enabled: true, version: 1, asOf: END, session: {}, storage: {}, period: { unit: 'standard_seconds', remainingStandardSeconds: 0,
            allowanceStandardSeconds: 144000, currentSize: 'std-2', currentWeight: 1, remainingHoursAtCurrent: 0 } });
        await refresh(); audit();
        const meters = qa('[data-role="billing-meters"] > :not([hidden])').map(el => el.dataset.role);
        assert.deepEqual(meters, ['meter-storage', 'meter-ai'], tier);
        assert.equal(q('[data-role="meter-time"]').hidden, true, tier);
        const card = q('[data-role="billing-usage"]').textContent;
        assert.doesNotMatch(card, /Resets|h left|hours left|Computer time|used up|vCPU counts|unlimited/i, tier);
        assert.doesNotMatch(text(), /Computer time is used up/, tier);
        contains('[data-role="billing-usage"] .ezil-billing-section-head', 'Usage');
    }
    // No plan card sells monthly computer hours: each configuration names its session length (Free and paid alike).
    const offers = qa('[data-role="plans"] li[data-size]').map(el => el.textContent).join(' | ');
    assert.ok(offers.length > 0);
    assert.doesNotMatch(offers, /hours a month|monthly time/i, offers);
    assert.match(offers, /4 vCPU · 16 GB Sessions up to 6 hours/, offers);
    // With no reset in the usage card head, the AI credits name their own reset, even on the same day.
    summary.ai = { ...summary.ai, included: { remaining: 500, granted: 1000, periodEnd: summary.fairUse.resetsAt } };
    await refresh();
    assert.equal(summary.fairUse.resetsAt, '2026-11-01T00:00:00Z');
    contains('[data-role="meter-ai"]', 'Resets Nov 1.');
    // Positive control: a metered summary already shows that date in the head, so the AI row does not repeat it.
    delete summary.fairUse.policy; await refresh();
    assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /Resets/);
    getUsage = usageBefore;
    pass('paid compute policy v1: Standard and Premium Billing usage is storage-first with no computer-hours row or reset');

    // Product entitlements v1: a plan an EZiL operator assigned is access, not a payment: no price, renewal or Stripe action.
    for ( const [access, line] of [[{ source: 'operator', ref: 'osg-00000000-0000-4000-8000-000000000001', endsAt: '2026-12-04T12:00:00Z', untilRevoked: false }, 'Your access ends on Dec 4, 2026.'],
        [{ source: 'operator', ref: 'osg-00000000-0000-4000-8000-000000000001', endsAt: null, untilRevoked: true }, 'Your access continues until EZiL ends it.']] ) {
        summary = summaryV3('standard');
        summary.plan = { ...summary.plan, renewal: null, cancelsAt: null, access };
        summary.actions = { ...summary.actions, checkout: false, upgrade: false, downgrade: false, cancel: false };
        await refresh(); audit();
        // An older server's access (no issuedBy) is EZiL's; the card never says "no payment".
        contains('[data-role="plan-card"] .ezil-billing-plan-price', 'Assigned by EZiL');
        assert.equal(q('[data-role="plan-card"] .ezil-billing-plan-price').textContent, 'Assigned by EZiL');
        assert.doesNotMatch(q('[data-role="plan-card"]').textContent, /no payment/i);
        contains('[data-role="plan-card"]', line);
        assert.doesNotMatch(q('[data-role="plan-card"]').textContent, /Renews|\$20 \/ month|Cancel/);
    }
    pass('product entitlements v1: an operator-assigned plan shows as assigned access with its validity, never a price or renewal');

    // Issuing organization: the name the server reports; EZiL when none, blank or not a string; always text, never markup.
    for ( const [issuedBy, line] of [['Acme', 'Assigned by Acme'], ['EZiL', 'Assigned by EZiL'], ['', 'Assigned by EZiL'], ['   ', 'Assigned by EZiL'],
        [null, 'Assigned by EZiL'], [42, 'Assigned by EZiL'], ['<img src=x onerror="window.__issuedByXss=1"> & Co', 'Assigned by <img src=x onerror="window.__issuedByXss=1"> & Co']] ) {
        summary = summaryV3('standard');
        summary.plan = { ...summary.plan, renewal: null, cancelsAt: null,
            access: { source: 'operator', ref: 'osg-00000000-0000-4000-8000-000000000001', endsAt: '2026-12-04T12:00:00Z', untilRevoked: false, issuedBy } };
        summary.actions = { ...summary.actions, checkout: false, upgrade: false, downgrade: false, cancel: false };
        await refresh(); audit();
        assert.equal(q('[data-role="plan-card"] .ezil-billing-plan-price').textContent, line);
        assert.equal(q('[data-role="plan-card"] img'), null, 'an issuing organization name is never markup');
        assert.doesNotMatch(q('[data-role="plan-card"]').textContent, /no payment|Renews|\$20 \/ month/i);
        contains('[data-role="plan-card"]', 'Your access ends on Dec 4, 2026.');
    }
    pass('issuing organization: "Assigned by Acme"; omitted, blank or legacy access is "Assigned by EZiL"; the name is escaped text');

    // Identity credits (`ai.account`): every live grant in the total, exact microcredits, never the catalog.
    {
        const M = credits => { const [whole, fraction = ''] = String(credits).split('.'); return (BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'))).toString(); };
        const worked = { userId: 'test-user', state: 'ok', asOf: '2026-10-26T05:00:00Z', totalMicro: M('1500'), remainingMicro: M('1246.75'), heldMicro: M('0.5'),
            usedMicro: M('252.75'), planBaselineMicro: M('1000'), labelled: true, grants: [
                { kind: 'plan', creditsMicro: M('1000'), remainingMicro: M('746.75'), expiresAt: '2026-11-04T00:00:00Z' },
                { kind: 'added', creditsMicro: M('500'), remainingMicro: M('500'), expiresAt: '2027-06-01T00:00:00Z' }] };
        const unreadable = { ...worked, state: 'unavailable', totalMicro: null, remainingMicro: null, heldMicro: null, usedMicro: null, labelled: false, grants: [] };
        const withAccount = account => { const value = summaryV3('premium'); Object.assign(value.ai, { balance: 1246.75, included: { granted: 1000, remaining: 746.75, periodEnd: END }, account }); return value; };
        const ai = () => q('[data-role="meter-ai"]');
        summary = withAccount(worked); await refresh();
        assert.equal(ai().querySelector('.ezil-billing-meter-value').textContent, '1,246 credits left of 1,500');
        contains('[data-role="meter-ai"] [data-role="ai-details"]', 'Plan 1,000 · Added 500 · Used 252.75 · Reserved 0.5 · Remaining 1,246.75');
        assert.equal(ai().querySelector('[role="meter"]').getAttribute('aria-valuenow'), '83');
        assert.deepEqual(qa('[data-role="ai-details"] span[title]').map(span => span.title), ['1,000 credits', '500 credits', '252.75 credits', '0.5 credits', '1,246.75 credits']);
        contains('[data-role="meter-ai"]', '500 added · expire Jun 1, 2027');
        assert.doesNotMatch(ai().querySelector('.ezil-billing-meter-value').textContent, /of 1,000|746/);
        // Gateway down for the same user: the kept balance, as of its own time; never the catalog.
        summary = withAccount(unreadable); await refresh();
        contains('[data-role="meter-ai"]', '1,246 credits left of 1,500');
        contains('[data-role="meter-ai"]', `Couldn't refresh · as of ${new Date(worked.asOf).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`);
        // A summary the server read for another user is refused, and the kept balance with it.
        summary = withAccount({ ...worked, userId: 'someone-else' }); await refresh();
        has('[data-role="meter-ai"]', false);
        assert.doesNotMatch(text(), /1,246|1,500/);
        contains('[data-role="billing-body"]', "Couldn't load billing");
        summary = withAccount(unreadable); await refresh();
        assert.equal(ai().querySelector('.ezil-billing-meter-value').textContent, '—');
        contains('[data-role="meter-ai"]', "We couldn't read your credits.");
        assert.doesNotMatch(ai().textContent, /1,000|1,246|746/);
        has('[data-role="meter-ai"] [role="meter"]', false);
        // Positive control: an older server (no `account` key) keeps the legacy meter.
        summary = withAccount(worked); delete summary.ai.account; summary.ai.included = { granted: 1000, remaining: 812, periodEnd: END }; await refresh();
        contains('[data-role="meter-ai"]', '812 of 1,000 left');
        // Window focus reloads a pane older than five minutes, not a fresh one.
        summary = withAccount(worked); await refresh();
        const loads = count();
        window.dispatchEvent(new window.Event('focus')); await settle();
        assert.equal(count(), loads);
        // The shell runs in the page's realm: its clock is the page's Date.
        const realNow = window.Date.now; window.Date.now = () => realNow() + 5 * 60 * 1000 + 1000;
        try { window.dispatchEvent(new window.Event('focus')); await settle(); } finally { window.Date.now = realNow; }
        assert.equal(count(), loads + 1);
        contains('[data-role="meter-ai"]', '1,246 credits left of 1,500');
        // The warning is the total's own (at most 10% left), never `ai.state`, which judges the plan bucket alone (the
        // fixture's is 'low'); Premium's "Add AI credits" primary follows the meter. A large added grant is not low:
        assert.equal(ai().classList.contains('is-ok'), true);
        const packs = [{ sku: 'ai_pack_10_v1', aiCredits: 2000, totalCents: 1000, currency: 'usd' }];
        const toned = (account, state) => { const value = withAccount(account); value.ai.state = state; value.actions.topup = true; value.catalog.packs = packs; return value; };
        const primaries = () => qa('[data-pane="billing"] .ezil-settings-btn-primary').map(button => button.textContent);
        summary = toned({ ...worked, totalMicro: M('6000'), remainingMicro: M('5050'), heldMicro: '0', usedMicro: M('950'), grants: [
            { kind: 'plan', creditsMicro: M('1000'), remainingMicro: M('50'), expiresAt: '2026-11-04T00:00:00Z' },
            { kind: 'added', creditsMicro: M('5000'), remainingMicro: M('5000'), expiresAt: '2027-06-01T00:00:00Z' }] }, 'low'); await refresh();
        assert.equal(ai().querySelector('.ezil-billing-meter-value').textContent, '5,050 credits left of 6,000');
        assert.equal(ai().classList.contains('is-ok'), true);
        assert.doesNotMatch(ai().textContent, /Running low/);
        assert.deepEqual(primaries(), []);
        // ...and a nearly spent total is low while the plan bucket is not (500 of 10,000 left).
        summary = toned({ ...worked, totalMicro: M('10000'), remainingMicro: M('500'), heldMicro: '0', usedMicro: M('9500'), grants: [
            { kind: 'plan', creditsMicro: M('1000'), remainingMicro: M('500'), expiresAt: '2026-11-04T00:00:00Z' },
            { kind: 'added', creditsMicro: M('9000'), remainingMicro: '0', expiresAt: '2027-06-01T00:00:00Z' }] }, 'ok'); await refresh();
        assert.equal(ai().classList.contains('is-warn'), true);
        contains('[data-role="meter-ai"]', '! Running low');
        assert.deepEqual(primaries(), ['Add AI credits']);
        // Billing's own reset: the pane re-activated for another signed-in user (B) drops A's kept balance, even a block
        // that does not name its user. The same user keeps it (positive control).
        const userA = payload.user;
        try {
            await open();
            summary = withAccount({ ...worked, userId: null }); await refresh();
            contains('[data-role="meter-ai"]', '1,246 credits left of 1,500');
            summary = withAccount({ ...unreadable, userId: null }); await refresh();
            contains('[data-role="meter-ai"]', '1,246 credits left of 1,500');
            contains('[data-role="meter-ai"]', "Couldn't refresh · as of");
            payload.user = { id: 'user-b', name: 'User B' }; await refresh();
            assert.doesNotMatch(text(), /1,246|1,500/);
            contains('[data-role="meter-ai"]', "We couldn't read your credits.");
            summary = withAccount({ ...unreadable, userId: 'user-b' }); await refresh();
            assert.doesNotMatch(text(), /1,246|1,500/);
        } finally { payload.user = userA; }
        // The shared guard on its own (Usage's lifecycle reaches it; here Billing's reset always runs first): a kept block
        // named for another user is never used, and the same user's is.
        assert.equal(window.billingFormat.accountCredits(null, { previous: worked, userId: 'user-b' }), null);
        assert.equal(window.billingFormat.accountCredits(null, { previous: worked, userId: 'test-user' })?.left, '1,246');
        pass('identity credits: worked example, exact details, kept balance as of its time, foreign-user refusal, no catalog fallback, focus reload, the total\'s own warning, user switch');
    }
    // Hotfix r5 (ACCEPT #3): the smaller-configuration advice only when the plan allows a size with a
    // smaller time weight than the current one. Standard (2 vCPU only) and Premium on 2 vCPU have none.
    // Review: a computer still on a size its plan no longer offers (Standard on 4 vCPU after a downgrade)
    // takes that size's own weight, so the plan's 2 vCPU still counts as smaller.
    for ( const [tier, size, advice] of [['standard', 'std-2', false], ['premium', 'std-2', false], ['premium', 'cmp-4', true], ['premium', 'cmp-8', true], ['standard', 'cmp-4', true]] ) {
        summary = summaryV3(tier); summary.computer.size = size; summary.fairUse.status = 'near'; await refresh();
        contains('[data-role="fair-use"]', '! Running low.');
        assert.equal(/A smaller configuration makes your time last longer\./.test(q('[data-role="fair-use"]').textContent), advice, `${tier} on ${size}`);
    }
    summary = summaryV3(); await refresh();
    for ( const [status, copy] of [['near', '! Running low.'], ['paused', '■ Used up. You can start your computer again on Nov 1.']] ) {
        summary.fairUse.status = status; await refresh(); contains('[data-role="fair-use"]', copy);
    }
    contains('[data-role="fair-use-paused"]', 'Computer time is used up.');
    contains('[data-role="fair-use-paused"] .ezil-settings-btn-primary', 'Upgrade to Premium');
    has('[data-role="plan-actions"] .ezil-settings-btn-primary', false);
    summary.fairUse.status = 'ok';
    summary.plan.status = 'cancels'; summary.plan.cancelsAt = END; await refresh();
    contains('[data-role="cancels-banner"]', 'Your plan ends on Nov 1, 2026');
    contains('[data-role="cancels-banner"]', 'You keep Standard and your computer until then. After that you move to Free. Your files are kept.');
    assert.ok(! /renews/i.test(text()));
    contains('[data-role="cancels-banner"] [data-action="resume"].ezil-settings-btn-primary', 'Resume plan');
    has('.ezil-billing-v3-footer [data-action="cancel"]', false);
    summary.plan.status = 'past_due'; summary.plan.paymentIssue = 'payment_failed'; await refresh();
    contains('[data-role="payment-banner"]', "Your last payment didn't go through");
    contains('[data-role="payment-banner"]', 'Update your payment method to keep Standard and your computer.');
    contains('[data-role="payment-banner"] [data-action="portal"].ezil-settings-btn-primary', 'Update payment method');
    mutation = () => failure('stripe_unavailable'); click(q('[data-role="payment-banner"] [data-action="portal"]')); await settle();
    contains('[data-role="billing-action-error"]', 'Payments are unavailable'); assert.equal(q('[data-role="payment-banner"] [data-action="portal"]').disabled, false);
    mutation = () => reply({ url: 'javascript:alert(1)' }); const previousOpened = opened.length;
    click(q('[data-role="payment-banner"] [data-action="portal"]')); await settle(); assert.equal(opened.length, previousOpened);
    mutation = () => reply({ url: 'https://billing.example.test/v3' }); click(q('[data-role="payment-banner"] [data-action="portal"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://billing.example.test/v3');
    // Upgrade waiting for payment: the banner's Finish payment opens the pending invoice.
    summary = summaryV3(); Object.assign(summary.plan, { status: 'upgrade_pending', pendingUpgrade: { toSku: 'premium_monthly_v3', expiresAt: '2026-10-20T00:00:00Z', hostedInvoiceUrl: 'https://invoice.example.test/pending' } }); await refresh();
    contains('[data-role="upgrade-pending"]', 'Premium starts once payment is confirmed. This link expires Oct 20.');
    click(q('[data-role="upgrade-pending"] [data-action="open-invoice"].ezil-settings-btn-primary')); await settle();
    assert.equal(opened.at(-1)[0], 'https://invoice.example.test/pending');
    has('[data-role="plan-offer"][data-sku="premium_monthly_v3"] [data-action="upgrade"]', false);
    // Round 4 (D16-D18): the standing banners. Dates are UTC; the dead past_due-without-issue branch is gone.
    {
        const GRACE = '2026-11-05T00:00:00Z', ENDS = '2026-11-26T00:00:00Z';
        summary = summaryV3('premium'); Object.assign(summary.plan, { status: 'past_due', paymentIssue: 'payment_failed', graceEndsAt: GRACE });
        Object.assign(summary.computer, { standing: 'grace', filesOn: 'aws', heldSince: null, move: null }); await refresh();
        contains('[data-role="payment-grace"]', "Your payment didn't go through — update it by Nov 5, 2026 to keep your AWS computer.");
        contains('[data-role="payment-grace"] [data-action="portal"]', 'Update payment method');
        has('[data-role="payment-banner"]', false);
        assert.equal(qa('[data-role="payment-grace"], [data-role="payment-banner"]').length, 1, 'one payment banner');
        // In grace the new period's plan credits wait for the payment: never "0 of 0 left" + "more from <renewal>".
        Object.assign(summary.ai, { included: { granted: 0, remaining: 0, periodEnd: END }, pendingFromRenewal: { credits: 1000, at: END }, starter: { remaining: 100 } }); await refresh();
        contains('[data-role="meter-ai"]', '0 of 1,000 this period');
        contains('[data-role="meter-ai"]', 'Added once your payment goes through.');
        contains('[data-role="meter-ai"]', '100 starter credits left');
        assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /0 of 0|more from/);
        Object.assign(summary.ai, { included: { granted: 1000, remaining: 640, periodEnd: END } }); await refresh();
        contains('[data-role="meter-ai"]', '640 of 1,000 left');
        assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /added once your payment/i);
        // The same grace with identity credits (`ai.account`, which this server always sends): the last period's grant
        // in its tail is the total, and this period's still waits for the payment. No live grant: no "of 0", no bar.
        {
            const M = credits => (BigInt(credits) * 1000000n).toString();
            const tail = { userId: 'test-user', state: 'ok', asOf: '2026-10-26T05:00:00Z', totalMicro: M(1000), remainingMicro: M(640), heldMicro: '0', usedMicro: M(360),
                planBaselineMicro: M(1000), labelled: true, grants: [{ kind: 'previous', creditsMicro: M(1000), remainingMicro: M(640), expiresAt: '2026-11-04T00:00:00Z' }] };
            const none = { ...tail, totalMicro: '0', remainingMicro: '0', usedMicro: '0', grants: [] };
            const meterAi = () => q('[data-role="meter-ai"]');
            Object.assign(summary.ai, { included: { granted: 0, remaining: 0, periodEnd: END }, pendingFromRenewal: { credits: 1000, at: END }, starter: null, account: tail }); await refresh();
            assert.equal(meterAi().querySelector('.ezil-billing-meter-value').textContent, '640 credits left of 1,000');
            contains('[data-role="meter-ai"]', '1,000 credits for this period. Added once your payment goes through.');
            assert.doesNotMatch(meterAi().textContent, /more from|of 0\b/);
            summary.ai.account = none; await refresh();
            assert.equal(meterAi().querySelector('.ezil-billing-meter-value').textContent, '0 credits left');
            has('[data-role="meter-ai"] [role="meter"]', false);
            contains('[data-role="meter-ai"]', 'Added once your payment goes through.');
            assert.doesNotMatch(meterAi().textContent, /more from|of 0\b/);
            // Positive control: with no payment issue the renewal is a date again.
            summary.plan.paymentIssue = null; summary.ai.account = tail; await refresh();
            contains('[data-role="meter-ai"]', '1,000 more from');
            assert.doesNotMatch(meterAi().textContent, /added once your payment/i);
        }
        summary = summaryV3('premium'); Object.assign(summary.plan, { status: 'cancels', cancelsAt: ENDS, planEndsAt: ENDS });
        Object.assign(summary.computer, { standing: 'plan_ending', filesOn: 'aws', heldSince: null, move: null }); await refresh();
        contains('[data-role="plan-ending"]', 'Premium ends on Nov 26, 2026. After that your files stay on your AWS computer until they are moved to your Free computer; nothing is deleted.');
        has('[data-role="cancels-banner"]', false);
        contains('[data-role="plan-ending"] [data-action="resume"].ezil-settings-btn-primary', 'Resume plan');
        summary = summaryV3('free'); Object.assign(summary.computer, { standing: 'files_on_aws', filesOn: 'aws', heldSince: null, move: null }); await refresh();
        contains('[data-role="files-held"]', 'Your files are still on your AWS (India) computer. It opens on the Free plan with Free limits; upgrade for sessions up to 6 hours.');
        assert.equal(qa('[data-role="files-held"]').length, 1, 'the hold is said once');
        // Round 6 (R1-11): one provider string; the limit is the session line, and nothing to configure under the hold.
        contains('[data-role="your-computer"]', 'AWS (India)');
        assert.doesNotMatch(q('[data-role="your-computer"]').textContent, /with Free limits|Cloudflare/);
        contains('[data-role="your-computer"]', 'Sessions up to 1 hour on Free');
        contains('[data-role="your-computer"] [data-action="computer-tab"]', 'Computer details ›');
        contains('[data-role="plan-actions"] .ezil-settings-btn-primary', 'Upgrade to Standard');
        // Round 6: the founder's Billing on 10-30 (Free, held std-2, 763 AI credits of which 663 are from the cancelled Premium period).
        Object.assign(summary.computer, { size: 'std-2', vcpu: 2, memoryGiB: 8, disk: { provisionedGiB: 50, usedBytes: null, growsOnSwitch: false } });
        Object.assign(summary.ai, { grant: { amount: 100, per: 'once' }, balance: 763, state: 'ok', included: null, purchased: null, starter: { remaining: 100 },
            previous: { remaining: 663, expiresAt: '2026-11-30T12:00:00Z' }, pendingFromRenewal: null });
        getUsage = () => reply({ enabled: true, version: 1, asOf: END, session: {}, storage: {}, period: { unit: 'standard_seconds', remainingStandardSeconds: 20160,
            allowanceStandardSeconds: 28800, currentSize: 'std-2', currentWeight: 1, remainingHoursAtCurrent: 5, equivalents: [{ size: 'free-cf', weight: 1, hours: 5 }] } });
        await refresh(); audit();
        contains('[data-role="meter-time"]', '5 h left');
        contains('[data-role="meter-time"]', 'About 5 of 8 hours left this month');
        assert.doesNotMatch(q('[data-role="meter-time"]').textContent, /Same as/);
        contains('[data-role="meter-ai"]', '763 left');
        has('[data-role="meter-ai"] [role="meter"]', false);
        contains('[data-role="meter-ai"]', '100 starter credits left');
        contains('[data-role="meter-ai"]', '663 from your previous plan · expire Nov 30, 2026');
        assert.equal((q('[data-role="meter-ai"]').textContent.match(/\b100\b/g) ?? []).length, 1, 'the 100 starter credits are said once');
        // Review: the starter spent beside the previous plan's 663 — "100 credits to start" would explain nothing in this balance.
        Object.assign(summary.ai, { balance: 663, starter: null }); await refresh();
        contains('[data-role="meter-ai"]', '663 from your previous plan');
        assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /credits to start|\b100\b/);
        Object.assign(summary.ai, { balance: 763, starter: { remaining: 100 } }); await refresh();
        contains('[data-role="meter-storage"]', '50 GB disk for your projects');
        contains('[data-role="your-computer"]', '2 vCPU · 8 GB memory · 50 GB disk · AWS (India)');
        assert.doesNotMatch(text(), banned); assert.doesNotMatch(text(), honestyBans); assert.doesNotMatch(text(), /mumbai/i);
        // Round 6 review (R4-02): a held 4 or 8 vCPU computer (placed size `awsSize`) can't open on Free. Billing
        // says so at its own size, in the Computer tab's words, never "opens on the Free plan" or a 1-hour session.
        for ( const [size, vcpu, memoryGiB] of [['cmp-4', 4, 16], ['cmp-8', 8, 32]] ) {
            summary.computer.awsSize = { size, vcpu, memoryGiB }; await refresh(); audit();
            contains('[data-role="files-held"]', `Your files are still on your ${vcpu} vCPU AWS (India) computer. The Free plan can't open it at that size; upgrade to open it again.`);
            assert.equal(q('[data-role="files-held"]').textContent, window.computersTab.heldClosedCopy(size, summary), 'the same words as the Computer tab');
            contains('[data-role="your-computer"]', `${vcpu} vCPU · ${memoryGiB} GB memory · 50 GB disk · AWS (India)`);
            contains('[data-role="your-computer"]', "Can't open on the Free plan at this size");
            for ( const role of ['files-held', 'your-computer'] ) assert.doesNotMatch(q(`[data-role="${role}"]`).textContent, /opens on the Free plan|Sessions up to/);
            assert.doesNotMatch(text(), banned); assert.doesNotMatch(text(), honestyBans); assert.doesNotMatch(text(), /mumbai/i);
        }
        // A held 2 vCPU placement keeps the hold copy.
        summary.computer.awsSize = { size: 'std-2', vcpu: 2, memoryGiB: 8 }; await refresh();
        contains('[data-role="files-held"]', 'It opens on the Free plan with Free limits');
        contains('[data-role="your-computer"]', 'Sessions up to 1 hour on Free');
        delete summary.computer.awsSize;
        getUsage = () => failure('unavailable');
        // After grace the plan block may still describe the unpaid subscription (STANDING-CONTRACT §2).
        summary = summaryV3('premium'); Object.assign(summary.plan, { status: 'past_due', paymentIssue: 'payment_failed' });
        Object.assign(summary.computer, { standing: 'files_on_aws', filesOn: 'aws', heldSince: '2026-11-05T00:00:00Z', move: null }); await refresh();
        has('[data-role="files-held"]'); has('[data-role="payment-grace"]', false);
        assert.doesNotMatch(q('[data-role="your-computer"]').textContent, /Your own computer on AWS/);
        // Round 6 review: past its grace the server rates the computer as Free (summary.ts computePlanV3): the plan block
        // is still Premium, the computer carries Free's session cap, machine choice and opening, and fairUse Free's month.
        const freeComputer = summaryV3('free').computer;
        Object.assign(summary.computer, { size: 'std-2', vcpu: 2, memoryGiB: 8, sessionMaxSeconds: freeComputer.sessionMaxSeconds,
            opening: freeComputer.opening, machineChoice: freeComputer.machineChoice, disk: { provisionedGiB: 50, usedBytes: null, growsOnSwitch: false } });
        summary.fairUse = { status: 'ok', resetsAt: '2026-12-01T00:00:00Z' };
        Object.assign(summary.ai, { previous: { remaining: 200, expiresAt: '2026-11-04T00:00:00Z' } });
        getUsage = () => reply({ enabled: true, version: 1, asOf: END, session: {}, storage: {}, period: { unit: 'standard_seconds', remainingStandardSeconds: 27000,
            allowanceStandardSeconds: 28800, currentSize: 'std-2', currentWeight: 1, remainingHoursAtCurrent: 7, equivalents: [{ size: 'std-2', weight: 1, hours: 7 }] } });
        await refresh(); audit();
        contains('[data-role="meter-time"]', 'About 7 of 8 hours left this month');
        assert.doesNotMatch(q('[data-role="meter-time"]').textContent, /left at 2 vCPU|Same as/);
        contains('[data-role="your-computer"]', '2 vCPU · 8 GB memory · 50 GB disk · AWS (India)');
        contains('[data-role="your-computer"]', 'Sessions up to 1 hour on Free');
        contains('[data-role="billing-usage"]', 'Resets Dec 1, 2026');
        contains('[data-role="files-held"]', 'It opens on the Free plan with Free limits');
        // Earlier credits on a paid plan (this plan's tail or a cancelled plan's): one label true for both.
        contains('[data-role="meter-ai"]', '200 from an earlier billing period');
        assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /previous plan|last billing period/);
        assert.doesNotMatch(text(), banned); assert.doesNotMatch(text(), honestyBans); assert.doesNotMatch(text(), /mumbai/i);
        getUsage = () => failure('unavailable');
        assert.doesNotMatch(text(), /ap-south-1|mumbai|have been moved|were moved|files moved/i);
        // Unknown or missing standing: no standing banner.
        for ( const standing of [undefined, 'moved'] ) {
            summary = summaryV3('free'); summary.computer.standing = standing; await refresh();
            for ( const role of ['payment-grace', 'plan-ending', 'files-held'] ) has(`[data-role="${role}"]`, false);
        }
        // The dead branch: past_due without a payment issue never painted its own banner (summary.ts always sets one).
        summary = summaryV3(); Object.assign(summary.plan, { status: 'past_due', paymentIssue: null }); await refresh();
        has('[data-role="payment-banner"]', false);
        // Billing and Settings → Computer say the same thing (two copies of one function, pinned here).
        const shapes = [
            ['grace', { plan: { graceEndsAt: GRACE }, computer: { filesOn: 'aws' } }], ['grace', { plan: {}, computer: { filesOn: 'cloudflare' } }],
            ['plan_ending', { plan: { name: 'Standard', planEndsAt: ENDS }, computer: { filesOn: 'aws' } }],
            ['plan_ending', { plan: { name: 'Premium', cancelsAt: ENDS }, computer: { filesOn: 'cloudflare' } }], ['plan_ending', { plan: {}, computer: {} }],
            ['files_on_aws', { plan: {}, computer: {} }], ['paid', { plan: {}, computer: {} }], ['free', { plan: {}, computer: {} }],
            ['files_on_aws', { plan: {}, computer: { awsSize: { size: 'cmp-8', vcpu: 8, memoryGiB: 32 } } }],
            ['files_on_aws', { plan: {}, computer: { awsSize: { size: 'std-2', vcpu: 2, memoryGiB: 8 } } }],
            ['files_on_aws', { plan: {}, computer: { awsSize: { size: 'cmp-4', vcpu: 'four' } } }],
        ];
        for ( const [standing, data] of shapes ) {
            const copy = window.billing.standingCopy(standing, data);
            assert.equal(window.computersTab.standingCopy(standing, data), copy, `${standing} copy agrees across tabs`);
            assert.doesNotMatch(copy, banned); assert.doesNotMatch(copy, honestyBans); assert.doesNotMatch(copy, /ap-south-1|mumbai/i);
        }
        pass('Round 4 standing banners: grace, plan ending, files held on AWS; unknown standing unchanged; copy pinned across tabs');
    }
    {
        // Phase B (reverse move contract §6.2): during a move the standing stays files_on_aws and the Billing tab shows
        // 6a's files-held banner ONLY: no move card, no move action, no move sentence (the move lives on the Computer
        // tab). After the commit the standing is free and the banner goes. The banner's words are 6a's, unchanged.
        const held = 'Your files are still on your AWS (India) computer. It opens on the Free plan with Free limits; upgrade for sessions up to 6 hours.';
        const moveWords = /Moving your files|Move my files|move your files|Workspace folder|Step \d of 4|finishing moving|kept for 14 days|kept until|Switching to your Free computer|Stop and move/i;
        for ( const [label, standing, row] of [
            ['before a move', 'files_on_aws', null], ['saving', 'files_on_aws', reverseMove({ stage: 'saving' })],
            ['copying', 'files_on_aws', reverseMove({ stage: 'copying', bytesDone: '120000000', bytesTotal: '400000000' })],
            ['checking', 'files_on_aws', reverseMove({ stage: 'checking' })], ['flipping', 'files_on_aws', reverseMove({ stage: 'flipping' })],
            ['failed_reopened', 'files_on_aws', reverseMove({ stage: 'failed_reopened', reason: 'workspace_too_large', retry: 'now' })],
            ['open blocked', 'files_on_aws', reverseMove({ stage: 'failed_needs_operator', reason: 'flip_stuck', retry: 'no', openBlocked: true })],
            ['committed', 'free', reverseMove({ stage: 'committed', retainUntil: '2026-11-13T10:00:00Z' })],
        ] ) {
            summary = summaryV3('free');
            Object.assign(summary.computer, { standing, filesOn: standing === 'free' ? 'cloudflare' : 'aws', heldSince: null, move: null,
                reverseMove: row, moveAvailable: standing === 'files_on_aws', moveOnOpen: true });
            await refresh(); audit();
            if ( standing === 'files_on_aws' ) {
                assert.equal(q('[data-role="files-held"]')?.textContent, held, `${label}: 6a's banner, exactly`);
                assert.equal(qa('[data-role="files-held"]').length, 1, `${label}: said once`);
            } else has('[data-role="files-held"]', false);
            assert.doesNotMatch(text(), moveWords, `${label}: no move sentence on Billing`);
            assert.equal(qa('[data-pane="billing"] [data-action^="move-"], [data-pane="billing"] [data-role^="move-"]').length, 0, `${label}: no move card or action`);
            assert.doesNotMatch(text(), /mumbai|ap-south-1/i);
        }
        pass('Phase B: the Billing tab during and after a move shows only 6a\'s files-held banner, never the move');
    }
    summary = summaryV3(); history = [invoice()]; getHistory = () => failure('private invoice failure'); await refresh();
    contains('[data-role="invoice-rows"]', "Couldn't load invoices.");
    getHistory = () => reply(history); click(q('[data-role="invoice-rows"] [data-action="retry"]')); await settle();
    has('[data-role="invoice-rows"] a');
    for ( const sku of ['standard_monthly_v3', 'premium_monthly_v3'] ) {
        summary = summaryV3('free'); await open({ ...context, initialTab: 'billing', openUpgrade: sku });
        assert.equal(sheets.at(-1).sku, sku); await closeSheet();
    }
    summary = summaryV3(); await open({ ...context, initialTab: 'billing', openUpgrade: 'premium_monthly_v3' });
    assert.equal(sheets.at(-1).kind, 'upgrade'); await closeSheet();
    summary = summaryV3(); summary.plan.name = '<img src=x onerror=alert(1)>'; await refresh();
    has('[data-role="plan-card"] img', false); contains('[data-role="plan-card"]', '<img');
    for ( const key of Object.keys(summary.actions) ) summary.actions[key] = false;
    await refresh(); assert.equal(qa('[data-role="plan-actions"] button').length, 0); has('[data-action="portal"]', false); has('[data-action="cancel"]', false);
    pass('v3 DTO-only plans, fair-use states, cancellation/payment, invoices, actions, deep links, escaping and failure recovery');

    // Standard trial: every entry from Free opens the checkout sheet in its trial mode (it quotes and confirms the
    // exact end itself, billing-trial-test.mjs); ineligible keeps the paid Standard checkout; Premium is never a trial.
    getTrialOffer = availableOffer; summary = trialSummaryV3('offer'); await open();
    assert.deepEqual(qa('[data-pane="billing"] .ezil-settings-btn-primary').map(button => button.textContent), ['Start your free month']);
    click(q('[data-role="plan-actions"] [data-action="trial"]'));
    assert.deepEqual([sheets.at(-1).kind, sheets.at(-1).sku, sheets.at(-1).trial], ['checkout', 'standard_monthly_v3', true]);
    await closeSheet();
    click(q('[data-role="plan-offer"][data-sku="standard_monthly_v3"] [data-action="trial"]'));
    assert.deepEqual([sheets.at(-1).sku, sheets.at(-1).trial], ['standard_monthly_v3', true]);
    await closeSheet();
    click(q('[data-role="plan-offer"][data-sku="premium_monthly_v3"] [data-action="checkout"]'));
    assert.deepEqual([sheets.at(-1).sku, sheets.at(-1).trial], ['premium_monthly_v3', undefined]);
    await closeSheet();
    // The pricing page's Standard card advertises the free month: its deep link opens it when offered, else Standard.
    await open({ ...context, initialTab: 'billing', openUpgrade: 'standard_monthly_v3' });
    assert.deepEqual([sheets.at(-1).kind, sheets.at(-1).sku, sheets.at(-1).trial], ['checkout', 'standard_monthly_v3', true]); await closeSheet();
    getTrialOffer = () => failure('trial_unavailable'); summary = trialSummaryV3('ineligible'); await open({ ...context, initialTab: 'billing', openUpgrade: 'standard_monthly_v3' });
    assert.deepEqual([sheets.at(-1).kind, sheets.at(-1).sku, sheets.at(-1).trial], ['checkout', 'standard_monthly_v3', undefined]); await closeSheet();
    has('[data-action="trial"]', false);
    contains('[data-role="plan-offer"][data-sku="standard_monthly_v3"] [data-role="trial-ineligible"]', "You've already used your free month.");
    // A trial is cancelled with the same cancelAtPeriodEnd, resumed with the same Resume, never upgraded.
    summary = trialSummaryV3('trialing'); await refresh();
    has('[data-action="upgrade"]', false); has('[data-action="trial"]', false);
    click(q('.ezil-billing-v3-footer [data-action="cancel"]')); assert.equal(sheets.at(-1).kind, 'cancel'); await closeSheet();
    summary = trialSummaryV3('ending'); await refresh();
    mutation = () => reply({ cancelsAt: null });
    click(q('[data-role="trial-ending"] [data-action="resume"]')); await settle();
    assert.deepEqual(calls.filter(call => call.url.includes('/billing.cancelAtPeriodEnd')).at(-1)?.input, { cancel: false });
    summary = trialSummaryV3('payment_failed'); await refresh();
    mutation = () => reply({ url: 'https://billing.example.test/trial-portal' });
    click(q('[data-role="payment-banner"] [data-action="portal"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://billing.example.test/trial-portal');
    // The first charge is being collected: the same portal (secondary), and the server's cancel (its sheet's words
    // are pinned in billing-trial-test.mjs).
    summary = trialSummaryV3('payment_pending'); await refresh();
    click(q('.ezil-billing-v3-footer [data-action="cancel"]')); assert.equal(sheets.at(-1).kind, 'cancel'); await closeSheet();
    mutation = () => reply({ url: 'https://billing.example.test/trial-pending-portal' });
    click(q('[data-role="trial-payment-pending"] [data-action="portal"]')); await settle();
    assert.equal(opened.at(-1)[0], 'https://billing.example.test/trial-pending-portal');
    pass('Standard trial: free-month entries (plan, card, deep link) open the trial checkout; ineligible stays paid; cancel, resume and portal unchanged');

    const packs = [
        { sku: 'ai_pack_10_v1', aiCredits: 2000, totalCents: 1000, currency: 'usd' },
        { sku: 'ai_pack_25_v1', aiCredits: 5000, totalCents: 2500, currency: 'usd' },
    ];
    summary = summaryV3(); summary.ai.balance = 4000; await refresh();
    contains('#ai-credits h4', 'AI credits');
    assert.equal(q('#ai-credits .ezil-billing-meter-value').textContent, '4,000 left');
    // ADV-1: no breakdown from the server, so no invented "plan + extra" split.
    assert.doesNotMatch(q('#ai-credits').textContent, /from your plan|3,800 extra/);
    // Round 6 (R1-10): above the grant there is no denominator, so no bar (it was full by construction).
    has('#ai-credits [role="meter"]', false);
    has('#ai-credits button', false); has('[data-role="ai-topup"]', false);
    summary.catalog.packs = packs; await refresh(); has('[data-role="ai-topup"]', false);
    summary.actions.topup = false; await refresh(); has('[data-role="ai-topup"]', false);
    summary.actions.topup = true; summary.catalog.packs = []; await refresh(); has('[data-role="ai-topup"]', false);
    delete summary.catalog.packs; await refresh(); has('[data-role="ai-topup"]', false);
    summary.catalog.packs = packs;
    for ( const [balance, state, label, tone] of [[0, 'exhausted', '0 of 200 left', 'danger'], [17, 'low', '17 of 200 left', 'warn'], [null, 'unavailable', '—', 'ok']] ) {
        summary.ai.balance = balance; summary.ai.state = state; await refresh();
        contains('#ai-credits .ezil-billing-meter-value', label);
        assert.equal(q('#ai-credits').classList.contains(`is-${tone}`), true);
        has('details[data-role="ai-topup"]', false);
        assert.equal(qa('[data-role="ai-topup"] [data-action="topup"]').length, 1, 'one card entry, not one checkout per pack');
        assert.equal(qa('#ai-credits [data-action="topup"]').length, 1, 'Add credits beside the balance');
        if ( balance === null ) { has('#ai-credits [role="meter"]', false); assert.doesNotMatch(q('#ai-credits').textContent, /1\.000001|Not available|Unavailable/); }
    }
    contains('[data-role="ai-topup"]', '2,000 or 5,000 credits');
    // Every entry opens the same dialog with the live summary; a double click opens one.
    for ( const entry of ['#ai-credits [data-action="topup"]', '[data-role="ai-topup"] [data-action="topup"]'] ) {
        const button = q(entry);
        assert.equal(button.classList.contains('ezil-settings-btn-primary'), false);
        const before = sheets.length;
        click(button); click(button);
        assert.equal(sheets.length, before + 1);
        assert.equal(sheets.at(-1).kind, 'topup');
        assert.deepEqual(sheets.at(-1).summary.catalog.packs, packs);
        assert.equal(sheets.at(-1).userId, 'test-user');
        assert.equal(sheets.at(-1).reason, null);
        await closeSheet();
    }
    // The dialog's hand-off: the server's quote goes to the payment sheet; finishing refreshes Billing.
    click(q('#ai-credits [data-action="topup"]'));
    const quote = { sku: 'ai_custom_v2', aiCredits: 500, totalCents: 5000, creditCents: 5000, discountPercent: 0, currency: 'usd',
        checkout: { customAmountCents: 5000, expectedTotalCents: 5000, expectedCredits: 500 } };
    const dialog = sheets.at(-1); dialog.handle.close();
    dialog.checkout({ pack: quote }); await settle();
    assert.equal(sheets.at(-1).kind, 'checkout');
    assert.deepEqual(sheets.at(-1).pack, quote);
    assert.equal(sheets.at(-1).sku, 'ai_custom_v2');
    assert.equal(sheets.at(-1).userId, 'test-user');
    const reads = count();
    sheets.at(-1).onDone(); await closeSheet();
    assert.equal(count(), reads + 1, 'finishing a top-up refreshes Billing');
    // Closing the payment sheet early says so neutrally (never an error, never "not charged").
    click(q('#ai-credits [data-action="topup"]'));
    const again = sheets.at(-1); again.handle.close(); again.checkout({ pack: quote }); await settle();
    assert.equal(sheets.at(-1).kind, 'checkout');
    sheets.at(-1).onCancel(); contains('[data-role="billing-action-status"]', 'Checkout closed before payment finished');
    assert.equal(q('[data-role="billing-action-error"]').textContent, '');
    await closeSheet();
    const staleButton = q('[data-role="ai-topup"] button');
    const beforeStale = sheets.length;
    summary.actions.topup = false; await refresh(); q('#ai-credits').append(staleButton); click(staleButton);
    assert.equal(sheets.length, beforeStale, 'top-up actions are checked again at click time');
    // Premium with credits running low: the page's one primary opens the same dialog.
    summary = summaryV3('premium'); summary.ai.state = 'low'; summary.actions.topup = true; summary.catalog.packs = packs; await refresh();
    assert.deepEqual(qa('[data-pane="billing"] .ezil-settings-btn-primary').map(button => button.textContent), ['Add AI credits']);
    click(q('[data-action="open-topup"]')); await settle();
    assert.equal(sheets.at(-1).kind, 'topup');
    await closeSheet();
    // Only a custom tariff (an empty Stripe catalog): still one entry, into the dialog.
    summary.catalog.packs = []; summary.catalog.customTopup = { minCents: 1000, maxCents: 1000000, centsPerCredit: 10 }; await refresh();
    contains('[data-role="ai-topup"]', 'Choose any whole-dollar amount');
    click(q('#ai-credits [data-action="topup"]')); assert.equal(sheets.at(-1).kind, 'topup'); await closeSheet();
    // needs_ezil_id (D1): the waiting credits and the EZiL ID link; no top-up and no "Unavailable".
    summary = summaryV3('free'); Object.assign(summary.ai, { enrollment: 'needs_ezil_id', waiting: { credits: 100 }, balance: null, state: 'unavailable' });
    summary.actions.ezilId = '/login?method=ezil-id'; summary.actions.topup = true; summary.catalog.packs = packs; await refresh();
    contains('#ai-credits', '100 credits waiting');
    contains('#ai-credits', 'AI credits activate when you sign in with EZiL ID. Use the same email as this account.');
    assert.equal(q('#ai-credits a[data-action="ezil-id"]').getAttribute('href'), '/login?method=ezil-id');
    has('[data-role="ai-topup"]', false);
    assert.doesNotMatch(text(), /Unavailable|Not available/);
    pass('AI credit row: whole numbers, above-grant split, server states, top-up disclosure, checkout gating, Add AI credits primary and EZiL ID');

    {
        const pendingCopy = 'Payment received. Your AI credits are being added. This page updates when they arrive.';
        const status = () => q('[data-role="billing-action-status"]').textContent;
        const processing = { status: 'complete', paymentStatus: 'paid', fulfillment: 'processing' };
        const credited = { ...processing, fulfillment: 'credited', credits: 2500 };
        summary = summaryV3('premium'); summary.actions.topup = true; summary.catalog.packs = packs;
        summary.ai.account = { userId: 'test-user', remainingMicro: '0', totalMicro: '0', labelled: false, grants: [] };
        await open();
        const handoff = async (paid = true, reload = false) => {
            click(q('#ai-credits [data-action="topup"]'));
            const dialog = sheets.at(-1); dialog.handle.close(); dialog.checkout({ pack: quote });
            assert.equal(sheets.at(-1).kind, 'checkout');
            if ( reload ) sheets.at(-1).onDone();
            if ( ! paid ) sheets.at(-1).onCancel();
            sheets.at(-1).onUnconfirmed({ sessionId: 'cs_pending', paid });
            await closeSheet();
        };
        getTopupStatus = () => reply(processing);
        await handoff(true, true);
        assert.equal(status(), pendingCopy, 'Back to Billing reload retains the handoff status');
        contains('#ai-credits', '0 credits left');
        const before = count(), checks = count('topupStatus');
        await advanceTopup(2999); assert.equal(count('topupStatus'), checks);
        await advanceTopup(1); assert.equal(count('topupStatus'), checks + 1);
        assert.deepEqual(calls.find(call => call.url.includes('/billing.topupStatus')).input, { sessionId: 'cs_pending' });
        assert.equal(count(), before, 'processing never reloads the balance');
        summary.ai.account.remainingMicro = summary.ai.account.totalMicro = '2500000000';
        getTopupStatus = () => reply(credited);
        await advanceTopup(4999); assert.equal(count(), before);
        await advanceTopup(1);
        assert.equal(count(), before + 1, 'credited reloads the summary exactly once');
        contains('#ai-credits', '2,500 credits left');
        assert.equal(status(), '2,500 AI credits added.', 'server credits and success survive the new pane');
        assert.equal(topupTimers.size, 0);
        await advanceTopup(30000); assert.equal(count(), before + 1);
        pass('top-up watch: paid processing → credited reloads the balance once and retains the added-credit status');
        // Credited while the person has another dialog open (seeing no credits, they pressed Add credits again): the
        // open dialog blocks the read, so its close makes it. No balance is left stale behind a dismissed dialog.
        summary.ai.account.remainingMicro = summary.ai.account.totalMicro = '0';
        getTopupStatus = () => reply(processing);
        await handoff(true, true);
        contains('#ai-credits', '0 credits left');
        click(q('#ai-credits [data-action="topup"]'));
        assert.equal(sheets.at(-1).kind, 'topup', 'a second Add credits dialog is open');
        const held = count();
        summary.ai.account.remainingMicro = summary.ai.account.totalMicro = '2500000000';
        getTopupStatus = () => reply(credited);
        await advanceTopup(3000);
        assert.equal(count(), held, 'an open dialog still blocks the read');
        contains('#ai-credits', '0 credits left');
        await closeSheet();
        assert.equal(count(), held + 1, 'closing that dialog reads the credited balance once');
        contains('#ai-credits', '2,500 credits left');
        assert.equal(topupTimers.size, 0);
        pass('top-up watch: credited behind an open dialog re-reads the balance when that dialog closes');

        const times = [];
        getTopupStatus = () => {
            times.push(topupTime);
            if ( times.length === 1 ) return failure('temporary');
            if ( times.length === 2 ) throw new Error('offline');
            return reply(processing);
        };
        await handoff();
        const started = topupTime;
        for ( const delay of [3000, 5000, 8000, 13000, 21000, 30000, 30000] ) {
            await advanceTopup(delay);
            assert.equal(status(), pendingCopy, 'transient failures never imply payment failed');
        }
        assert.deepEqual(times.map(at => at - started), [3000, 8000, 16000, 29000, 50000, 80000, 110000]);
        const beforeReview = count();
        getTopupStatus = () => reply({ ...processing, fulfillment: 'review' });
        window.dispatchEvent(new window.Event('focus')); await settle();
        assert.equal(times.length, 7);
        assert.equal(status(), window.topupCopy.TOPUP_REVIEW_COPY, 'focus checks a watch even on a fresh pane');
        assert.equal(count(), beforeReview);
        assert.equal(topupTimers.size, 0);
        pass('top-up watch: backoff survives failed reads; focus checks immediately and review uses shared copy');

        let finishRead;
        getTopupStatus = () => new Promise(resolve => { finishRead = resolve; });
        await handoff();
        const beforeTimeout = count();
        await advanceTopup(599999);
        assert.equal(status(), pendingCopy);
        await advanceTopup(1);
        assert.equal(status(), window.topupCopy.TOPUP_TIMEOUT_COPY);
        assert.equal(topupTimers.size, 0, 'a stalled read cannot extend the paid deadline');
        finishRead(reply(credited)); await settle();
        assert.equal(count(), beforeTimeout, 'late credit after the bound cannot revive a stopped watch');
        assert.equal(status(), window.topupCopy.TOPUP_TIMEOUT_COPY);
        pass('top-up watch: paid deadline uses shared timeout copy even with a hung read');

        getTopupStatus = () => reply({ status: 'open', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment' });
        await handoff(false);
        const cancelCopy = status(), beforeUnpaid = count();
        assert.match(cancelCopy, /Checkout closed before payment finished/);
        await advanceTopup(59999); assert.equal(status(), cancelCopy);
        await advanceTopup(1);
        assert.equal(topupTimers.size, 0);
        const unpaidChecks = count('topupStatus');
        await advanceTopup(60000);
        assert.equal(count('topupStatus'), unpaidChecks);
        assert.equal(count(), beforeUnpaid);
        assert.equal(status(), cancelCopy);
        await handoff(false);
        await advanceTopup(3000);
        getTopupStatus = () => reply(processing);
        await advanceTopup(5000);
        assert.equal(status(), pendingCopy, 'a complete paid reply starts the paid bound');
        await advanceTopup(599999); assert.equal(status(), pendingCopy);
        await advanceTopup(1); assert.equal(status(), window.topupCopy.TOPUP_TIMEOUT_COPY);
        assert.equal(count(), beforeUnpaid);
        pass('top-up watch: unpaid stops silently at 60 seconds; newly confirmed payment gets ten minutes');

        getTopupStatus = () => reply({ status: 'expired', paymentStatus: 'unpaid', fulfillment: 'awaiting_payment' });
        await handoff(false); await advanceTopup(3000); assert.equal(status(), cancelCopy);
        await handoff(); await advanceTopup(3000); assert.equal(status(), '');
        await handoff(); sheets.at(-1).onCancel(); await advanceTopup(3000);
        assert.equal(status(), cancelCopy, 'expiry clears only status owned by this watch');
        getTopupStatus = () => reply({ ...credited, credits: 2.5 });
        await handoff(); await advanceTopup(3000);
        assert.equal(status(), 'AI credits added.', 'an unusable server count is never replaced by the quoted pack');
        pass('top-up watch: expiry respects status ownership and credited never shows an unconfirmed count');

        getTopupStatus = () => reply(processing);
        await handoff();
        const beforeFocus = count(), oldSummary = copy(summary);
        let finishSummary;
        getSummary = () => new Promise(resolve => { finishSummary = resolve; });
        now += 6 * 60 * 1000;
        window.dispatchEvent(new window.Event('focus')); await settle();
        assert.equal(count(), beforeFocus + 1, 'focus still reloads a pane older than five minutes');
        summary.ai.account.remainingMicro = summary.ai.account.totalMicro = '3000000000';
        getTopupStatus = () => reply(credited);
        window.dispatchEvent(new window.Event('focus')); await settle();
        assert.equal(count(), beforeFocus + 1, 'credit waits for the in-flight summary');
        getSummary = () => reply(summary);
        finishSummary(reply(oldSummary)); await settle();
        assert.equal(count(), beforeFocus + 2, 'credit re-reads after the older summary finishes');
        contains('#ai-credits', '3,000 credits left');
        assert.equal(status(), '2,500 AI credits added.');
        await handoff();
        click(q('[data-tab="account"]')); await settle();
        const inactiveReads = count();
        await advanceTopup(3000);
        assert.equal(count(), inactiveReads, 'an inactive Billing tab waits until activation to reload');
        click(q('[data-tab="billing"]')); await settle();
        assert.equal(count(), inactiveReads + 1);
        assert.equal(status(), '2,500 AI credits added.', 'reactivation does not claim delivered credits are still pending');
        pass('top-up watch: credit during an older summary forces a fresh balance; inactive Billing reloads on activation');

        let finishOld, finishClosed;
        getTopupStatus = () => new Promise(resolve => { finishOld = resolve; });
        await handoff(); await advanceTopup(3000);
        const beforeReplacement = count();
        await handoff();
        finishOld(reply(credited)); await settle();
        assert.equal(count(), beforeReplacement, 'a replaced watch cannot reload Billing');
        assert.equal(status(), pendingCopy);
        getTopupStatus = () => new Promise(resolve => { finishClosed = resolve; });
        await advanceTopup(3000);
        const settings = q('.window[data-app="settings"]');
        await window.$(settings).close(); await settle();
        const afterClose = settings.innerHTML, closedChecks = count('topupStatus');
        assert.equal(topupTimers.size, 0);
        finishClosed(reply(credited)); await advanceTopup(600000);
        window.dispatchEvent(new window.Event('focus')); await settle();
        assert.equal(count('topupStatus'), closedChecks, 'closed Settings never polls again');
        assert.equal(count(), beforeReplacement);
        assert.equal(settings.innerHTML, afterClose, 'late answers never touch the removed window');
        pass('top-up watch: replacement ignores old replies and Settings removal stops polling and DOM writes');
    }

    let creditsScrolled = 0;
    window.HTMLElement.prototype.scrollIntoView = function () { if ( this.id === 'ai-credits' ) creditsScrolled++; };
    window.history.replaceState(null, '', '/os?settings=billing&section=ai-credits&view=files');
    summary = summaryV3(); getSummary = () => failure('temporary'); await open();
    assert.equal(creditsScrolled, 0);
    window.history.replaceState(null, '', '/os?view=files');
    getSummary = () => reply(summary); click(q('[data-action="retry"]')); await settle();
    assert.equal(creditsScrolled, 1);
    assert.equal(window.document.activeElement, q('#ai-credits h4'));
    assert.equal(q('#ai-credits h4').tabIndex, -1);
    await refresh(); assert.equal(creditsScrolled, 1, 'refresh does not steal focus');
    for ( const search of ['?settings=account&section=ai-credits', '?settings=billing&section=unknown', ''] ) {
        window.history.replaceState(null, '', `/os${search}`); await open();
        assert.equal(creditsScrolled, 1, 'only the Billing AI credits deep link focuses the card');
    }
    // The path form (docs/APP-ROUTES.md §1): `/app/settings?tab=billing` is the
    // same link as `/os?settings=billing`, so it opens the card too (positive
    // first). `tab` names Billing only on `/app/settings`, and never against a
    // conflicting `settings`.
    window.history.replaceState(null, '', '/app/settings?tab=billing&section=ai-credits&view=files'); await open();
    assert.equal(creditsScrolled, 2, '/app/settings?tab=billing&section=ai-credits focuses the card');
    assert.equal(window.document.activeElement, q('#ai-credits h4'));
    for ( const url of ['/app/settings?tab=account&section=ai-credits', '/app/settings?tab=billing&section=unknown', '/app/code?tab=billing&section=ai-credits',
        '/os?tab=billing&section=ai-credits', '/app/settings?tab=billing&settings=account&section=ai-credits'] ) {
        window.history.replaceState(null, '', url); await open();
        assert.equal(creditsScrolled, 2, `${url} does not focus the card`);
    }
    pass('AI credits deep-link heading focus survives URL cleanup and a failed summary without refocusing; /app/settings?tab=billing is the same link');

    // Founder regression (4 Nov): the Usage link focused a heading and left the purchase accordion closed far
    // below the viewport. With a top-up available, every Add credits link now opens the dialog itself.
    summary = summaryV3('premium'); summary.actions.topup = true; summary.catalog.packs = packs;
    for ( const [search, reason] of [['?settings=billing&section=ai-credits&reason=insufficient_credits', 'insufficient_credits'],
        ['?settings=billing&section=ai-credits', null], ['?settings=billing&section=ai-credits&reason=rate_limited', null]] ) {
        window.history.replaceState(null, '', `/os${search}`);
        const before = sheets.length; await open();
        assert.equal(sheets.length, before + 1, `${search} opens the dialog`);
        assert.equal(sheets.at(-1).kind, 'topup');
        assert.equal(sheets.at(-1).reason, reason, 'only insufficient_credits frames recovery');
        await closeSheet(); await refresh();
        assert.equal(sheets.length, before + 1, 'the request is consumed once');
    }
    window.history.replaceState(null, '', '/os');
    // Usage → Add credits: an in-window switch to Billing that opens the dialog, never a page navigation.
    await open({ ...context, initialTab: 'usage' });
    const usageLink = q('[data-action="usage-add-credits"]');
    assert.ok(usageLink, 'Usage shows Add credits');
    assert.equal(usageLink.getAttribute('href'), '/os?settings=billing&section=ai-credits', 'the link stays the no-Billing fallback');
    const navigation = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    const beforeUsage = sheets.length;
    usageLink.dispatchEvent(navigation); await settle();
    assert.equal(navigation.defaultPrevented, true, 'no page navigation');
    assert.equal(active(), 'billing');
    assert.equal(sheets.length, beforeUsage + 1);
    assert.equal(sheets.at(-1).kind, 'topup');
    await closeSheet();
    // Twice in a row from Usage: each request opens one dialog; a pending one is not duplicated.
    click(q('[data-tab="usage"]')); await settle();
    q('[data-action="usage-add-credits"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    q('[data-action="usage-add-credits"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await settle();
    assert.equal(sheets.length, beforeUsage + 2);
    await closeSheet();
    // Without a top-up (needs EZiL ID) the same request falls back to the AI credits row, as before.
    summary.actions.topup = false; click(q('[data-tab="usage"]')); await settle();
    window.$(q('.window[data-app="settings"]')).trigger('ezil:billing-topup', [{ reason: 'insufficient_credits' }]); await settle();
    assert.equal(sheets.length, beforeUsage + 2);
    assert.equal(window.document.activeElement, q('#ai-credits h4'));
    pass('Add credits links (Usage, Code recovery deep link) open the top-up dialog directly, once, in this window');

    // Founder 2026-11-09: Free includes Gemini 3.8 Flash only. Code's recovery (its link, or its request through the
    // billing bridge) opens the Standard upgrade on Free and Add credits on a paid plan; a model refusal on a paid plan
    // opens nothing. Each request opens once, never beside an open sheet, and Code's chat is never touched.
    {
        const freeWithTopup = () => { const s = summaryV3('free'); s.actions.topup = true; s.catalog.packs = packs; return s; };
        summary = freeWithTopup();
        window.history.replaceState(null, '', '/os?settings=billing&section=ai-credits&reason=insufficient_credits');
        let before = sheets.length; await open();
        assert.deepEqual([sheets.length - before, sheets.at(-1).kind, sheets.at(-1).sku], [1, 'checkout', 'standard_monthly_v3'], 'Free: the recovery link opens the Standard upgrade');
        await closeSheet(); window.history.replaceState(null, '', '/os');
        const recoveryCases = [
            [freeWithTopup, 'insufficient_credits', ['checkout', 'standard_monthly_v3']], [freeWithTopup, 'model_locked', ['checkout', 'standard_monthly_v3']],
            [() => { const s = summaryV3('standard'); s.actions.topup = true; s.catalog.packs = packs; return s; }, 'insufficient_credits', ['topup', undefined]],
            [() => { const s = summaryV3('premium'); s.actions.topup = true; s.catalog.packs = packs; return s; }, 'insufficient_credits', ['topup', undefined]],
            [() => { const s = summaryV3('premium'); s.actions.topup = true; s.catalog.packs = packs; return s; }, 'model_locked', null],
        ];
        for ( const [make, reason, expected] of recoveryCases ) {
            summary = make(); before = sheets.length;
            await open({ ...context, initialTab: 'billing', billingRecovery: { reason, requestId: '6f1d3a52-9b0e-4c1d-8a7b-2e5f4d3c2b1a' } });
            assert.equal(sheets.length - before, expected ? 1 : 0, `${summary.plan.sku} ${reason}`);
            if ( expected ) {
                assert.deepEqual([sheets.at(-1).kind, sheets.at(-1).sku], expected, `${summary.plan.sku} ${reason}`);
                if ( expected[0] === 'topup' ) assert.equal(sheets.at(-1).reason, 'insufficient_credits');
                await closeSheet();
            }
            // Switching tabs back never replays it.
            click(q('[data-tab="account"]')); click(q('[data-tab="billing"]')); await settle();
            assert.equal(sheets.length - before, expected ? 1 : 0, 'consumed once');
        }
        // Settings already open on another tab: Code's request selects Billing and opens the dialog once; again while it is
        // open opens nothing more (one dialog per failure).
        summary = freeWithTopup();
        await open({ ...context, initialTab: 'usage' });
        before = sheets.length;
        await window.ezil.registry.launch('settings', { ...context, initialTab: 'billing', billingRecovery: { reason: 'model_locked' } }); await settle();
        assert.equal(active(), 'billing');
        assert.deepEqual([sheets.length - before, sheets.at(-1).kind], [1, 'checkout']);
        await window.ezil.registry.launch('settings', { ...context, initialTab: 'billing', billingRecovery: { reason: 'insufficient_credits' } }); await settle();
        assert.equal(sheets.length - before, 1, 'an open sheet is never doubled');
        await closeSheet();
        for ( const bad of [{ reason: 'rate_limited' }, { reason: 'topup' }, 'insufficient_credits', null] ) {
            await window.ezil.registry.launch('settings', { ...context, initialTab: 'billing', billingRecovery: bad }); await settle();
        }
        assert.equal(sheets.length - before, 1, 'only the two recovery reasons open anything');
        // No upgrade to offer (checkout off): a locked pick still lands on the plan card, never on nothing.
        summary = freeWithTopup(); summary.actions.checkout = false;
        await open({ ...context, initialTab: 'billing', billingRecovery: { reason: 'model_locked' } });
        assert.equal(sheets.length - before, 1, 'no sheet without an upgrade');
        assert.ok(q('[data-pane="billing"] [data-role="plan-card"]')?.contains(window.document.activeElement), 'focus lands on the plan');
        // A used-up EZiL AI credit window (`window_limit`) is a plan allowance that no purchase lifts today: on Free and
        // on a paid plan nothing opens; the AI credits row says so, with the reset time when Code had one, and takes focus.
        const future = new Date(now + 90 * 60_000).toISOString(), past = new Date(now - 60_000).toISOString(); // the virtual clock
        for ( const make of [freeWithTopup, () => { const s = summaryV3('standard'); s.actions.topup = true; s.catalog.packs = packs; return s; }] ) {
            for ( const [request, timed] of [[{ reason: 'window_limit', requestId: '6f1d3a52-9b0e-4c1d-8a7b-2e5f4d3c2b1a', resetsAt: future }, true],
                [{ reason: 'window_limit' }, false], [{ reason: 'window_limit', resetsAt: past }, false]] ) {
                summary = make(); before = sheets.length;
                await open({ ...context, initialTab: 'billing', billingRecovery: request });
                const at = `${summary.plan.sku} ${JSON.stringify(request)}`;
                assert.equal(sheets.length - before, 0, `${at}: no sheet`);
                const notes = window.document.querySelectorAll('[data-pane="billing"] #ai-credits [data-role="ai-window-note"]');
                assert.equal(notes.length, 1, `${at}: one note on the AI credits row`);
                assert.match(notes[0].textContent, /Buying credits or changing your plan does not lift this window right now\./, at);
                assert.match(notes[0].textContent, timed ? /used up until \S/ : /can't cover that request\./, at);
                assert.doesNotMatch(notes[0].textContent, /add credits to|to continue|restore|unlock|upgrade to/i, at);
                assert.ok(q('[data-pane="billing"] #ai-credits')?.contains(window.document.activeElement), `${at}: focus on the AI credits row`);
            }
        }
        pass('Code recovery: Free gets the Standard upgrade, a paid plan Add credits, a paid model refusal nothing; once each, never doubled');
        pass('Code recovery: a used-up credit window opens no purchase on any plan; the AI credits row explains it, with its reset time');
    }
    // Round 5 (D6): no operator internals on the user surface, in any AI state.
    summary = summaryV3(); await refresh();
    for ( const role of ['ai-usage', 'ai-limits', 'ai-recent', 'ai-spending'] ) has(`[data-role="${role}"]`, false);
    assert.doesNotMatch(text(), /service ceiling|Held for requests|Requests per minute|Tokens per minute|Recent AI requests|Commitments|charged: /i);
    for ( const state of ['paused_operations', 'paused_reconciliation', 'paused_policy', 'unavailable'] ) {
        summary.ai.spendingState = state; await refresh();
        assert.doesNotMatch(text(), /spending is|paused by operations|reconciled/i);
    }
    // Stale summaries never overwrite a newer one (whole credits on the AI row).
    const old = summaryV3(); old.ai.balance = 123;
    let releaseOld;
    getSummary = () => new Promise(resolve => { releaseOld = resolve; });
    click(q('[data-tab="account"]')); click(q('[data-tab="billing"]')); await settle();
    click(q('[data-tab="account"]'));
    summary = summaryV3(); summary.ai.balance = 7; getSummary = () => reply(summary);
    click(q('[data-tab="billing"]')); await settle();
    releaseOld(reply(old)); await settle();
    contains('[data-role="meter-ai"]', '7 of 200 left');
    assert.doesNotMatch(q('[data-role="meter-ai"]').textContent, /123 of 200/);
    let releaseClosed;
    getSummary = () => new Promise(resolve => { releaseClosed = resolve; });
    click(q('[data-tab="account"]')); click(q('[data-tab="billing"]')); await settle();
    await window.$(q('.window[data-app="settings"]')).close(); await settle();
    getSummary = () => reply(summary); await open(); releaseClosed(reply(old)); await settle();
    contains('[data-role="meter-ai"]', '7 of 200 left');
    pass('no operator AI internals in any spending state; stale and closed-window summaries cannot repaint');
    summary = v2(); history = []; await refresh();

    const billingRequests = () => calls.filter(call => call.url.includes('/billing.')).length;
    for ( const ctx of [
        { payload: { user: payload.user }, initialTab: 'billing' },
        { payload: { ...payload, features: { billing: false } }, initialTab: 'billing' },
        { payload: { ...payload, features: { billing: 'true' } }, initialTab: 'billing' },
        { payload: { features: { billing: true } }, initialTab: 'billing' },
        { ...context, desktopState: { provider: 'native-macos' }, initialTab: 'billing' },
    ] ) {
        const before = billingRequests(); await open(ctx);
        has('[data-tab="billing"]', false); assert.equal(active(), ctx.desktopState?.provider !== 'native-macos' && ctx.payload?.user?.id ? 'account' : 'computers'); assert.equal(billingRequests(), before);
    }
    await open({ ...context, initialTab: 'missing' }); assert.equal(active(), 'account'); has('[data-tab="billing"]');
    const before = count(); click(q('[data-tab="billing"]')); await settle(); assert.equal(count(), before + 1);
    click(q('[data-tab="billing"]')); await settle(); assert.equal(count(), before + 1);
    await open();
    mutation = () => reply({ url: 'https://billing.example.test/reopened' });
    click(q('[data-action="portal"]')); await settle(); assert.equal(opened.at(-1)[0], 'https://billing.example.test/reopened');
    audit();
    assert.ok(count() > 0); assert.deepEqual(errors, []);
    pass('feature flag/native/auth gates, lazy loading and reopened-window bindings');

    // ── The free month: public and promoter link, gated by the server's read-only availability (billing.trialOffer) ──
    {
        const freeWith = (offer) => { const value = summaryV3('free'); if ( offer === null ) delete value.trialOffer; else value.trialOffer = offer;
            return value; };
        const previewOffer = { eligible: true, sku: 'standard_monthly_v3', endsAt: '2026-12-05T03:30:00Z', amountCents: 2000, currency: 'usd' };
        const available = alias => reply({ available: true, eligible: true, offer: { coupon: alias, fingerprint: 'c'.repeat(64) } });
        const asked = () => calls.filter(call => call.url.includes('/api/trpc/billing.trialOffer')).map(call => call.input);
        const trialCtas = () => qa('[data-action="trial"]').length;
        // Visiting a link, signing in and the first Billing render only READ availability: no quote, no checkout, no provider POST.
        const noMutations = () => assert.deepEqual(calls.filter(call => /billing\.(quoteTrial|createCheckout|createTopupCheckout)/.test(call.url) || (call.method && call.method !== 'GET' && ! /billing\.(summary|history|usage)/.test(call.url))
            ).map(call => call.url), [], 'only read-only calls before the person activates the CTA');
        const savedTrialOffer = getTrialOffer;
        const reset = () => { getTrialOffer = savedTrialOffer; calls.length = 0; sheets.length = 0; };
        const link = (alias, extra = {}) => ({ ...context, initialTab: 'billing', ...(alias ? { couponAlias: alias } : {}), ...extra });

        // Public, no link: the read asks for the public offer ({}), and only its available+eligible answer shows a free month.
        reset(); getTrialOffer = call => available(call.input?.coupon ?? null);
        summary = freeWith(previewOffer); await open(); noMutations();
        assert.deepEqual(copy(asked()), [{}]);
        assert.ok(trialCtas() > 0, 'public offer available'); has('[data-role="coupon-notice"]', false);
        // Public switch off (the read refuses): the summary's preview alone promises nothing.
        reset(); getTrialOffer = () => failure('trial_offer_unavailable');
        summary = freeWith(previewOffer); await open(); noMutations();
        assert.equal(trialCtas(), 0, 'public off: no free-month CTA'); has('[data-role="coupon-notice"]', false);
        assert.ok(!/free month/i.test(q('[data-role="plan-offer"][data-sku="standard_monthly_v3"]').textContent), 'no free-month words either');
        // Missing, false or malformed eligibility never enables.
        for ( const bad of [{ available: true, offer: { coupon: null, fingerprint: 'c'.repeat(64) } }, { available: true, eligible: false, offer: { coupon: null, fingerprint: 'c'.repeat(64) } },
            { available: false, eligible: true, offer: { coupon: null, fingerprint: 'c'.repeat(64) } }, { available: true, eligible: true, offer: { coupon: 'other', fingerprint: 'c'.repeat(64) } },
            { available: true, eligible: true, offer: { coupon: null, fingerprint: 'nope' } }, { available: true, eligible: true }] ) {
            reset(); getTrialOffer = () => reply(bad); summary = freeWith(previewOffer); await open(); noMutations();
            assert.equal(trialCtas(), 0, JSON.stringify(bad));
        }
        // A used-trial person keeps the summary's own refusal copy; the availability never overrides it.
        reset(); getTrialOffer = () => failure('trial_unavailable');
        summary = freeWith({ eligible: false, reason: 'trial_used' }); await open(); noMutations();
        assert.equal(trialCtas(), 0); contains('[data-role="plan-offer"][data-sku="standard_monthly_v3"]', "You've already used your free month.");

        // A valid promoter link with a null summary offer: asked with ONLY the alias, CTA enabled, one activation opens one sheet carrying it.
        reset(); getTrialOffer = call => available(call.input?.coupon ?? null);
        summary = freeWith(null); await open(link('midhun')); noMutations();
        assert.deepEqual(copy(asked()), [{ coupon: 'midhun' }], 'never also the public offer');
        assert.ok(trialCtas() > 0); contains('[data-role="coupon-notice"]', 'Your free-month link is ready');
        const cta = q('[data-action="trial"]'); click(cta); click(cta); await settle();
        assert.equal(sheets.filter(sheet => sheet.kind === 'checkout').length, 1, 'a double click opens one sheet');
        assert.equal(sheets.at(-1).coupon, 'midhun'); assert.equal(sheets.at(-1).trial, true); assert.equal(sheets.at(-1).sku, 'standard_monthly_v3');
        await closeSheet();
        // A public sheet carries no coupon.
        reset(); getTrialOffer = call => available(call.input?.coupon ?? null);
        summary = freeWith(previewOffer); await open(); noMutations(); click(q('[data-action="trial"]')); await settle();
        assert.equal(sheets.at(-1).coupon, undefined); assert.equal(sheets.at(-1).trial, true); await closeSheet();

        // Outage: no CTA, a Try again that asks the SAME alias again; unavailable/invalid/refused are explained and final.
        reset(); getTrialOffer = () => failure('stripe_unavailable');
        summary = freeWith(previewOffer); await open(link('midhun')); noMutations();
        assert.equal(trialCtas(), 0); has('[data-role="coupon-notice"][data-state="error"]'); has('[data-action="coupon-retry"]');
        getTrialOffer = call => available(call.input?.coupon ?? null); click(q('[data-action="coupon-retry"]')); await settle();
        assert.deepEqual(copy(asked()), [{ coupon: 'midhun' }, { coupon: 'midhun' }]); assert.ok(trialCtas() > 0);
        for ( const [code, state] of [['trial_offer_unavailable', 'unavailable'], ['trial_offer_invalid', 'invalid'], ['trial_unavailable', 'refused']] ) {
            reset(); getTrialOffer = () => failure(code); summary = freeWith(previewOffer); await open(link('midhun')); noMutations();
            assert.equal(trialCtas(), 0, code); has(`[data-role="coupon-notice"][data-state="${state}"]`); has('[data-action="coupon-retry"]', false);
        }
        // A malformed or repeated address asks nothing and never falls to the public offer.
        reset(); getTrialOffer = () => available(null); summary = freeWith(previewOffer); await open(link(null, { couponInvalid: true })); noMutations();
        assert.deepEqual(asked(), []); assert.equal(trialCtas(), 0); has('[data-role="coupon-notice"][data-state="invalid"]');

        // Delayed availability across a user switch / link change: the late answer for the old context never lands.
        reset(); let releaseOld; getTrialOffer = () => new Promise(resolve => { releaseOld = () => resolve(available('midhun')); });
        summary = freeWith(null);
        await open(link('midhun')); noMutations();
        assert.ok(releaseOld, 'the first read is in flight'); has('[data-action="trial"]', false);
        const $settings = window.$(q('.window[data-app="settings"]'));
        // Another user and another link activate the same window before the first read answers.
        getTrialOffer = call => available(call.input?.coupon ?? null);
        window.billing.default.onActivate($settings, { ...link('other'), payload: { ...payload, user: { id: 'other-user', name: 'Other' } } }); await settle();
        releaseOld(); await settle(); noMutations();
        assert.deepEqual(copy(asked()), [{ coupon: 'midhun' }, { coupon: 'other' }]);
        assert.equal(trialCtas() > 0, true, 'the new context shows its own link');
        click(q('[data-action="trial"]')); await settle();
        assert.equal(sheets.at(-1).coupon, 'other', 'never the old link'); assert.ok(!sheets.some(sheet => sheet.coupon === 'midhun'));
        await closeSheet();
        reset();
    }

    // ── A promoter link never opens the sheet by itself, even with `upgrade=` (the entry opens Billing; the person's own button starts) ──
    {
        const freeWith = () => { const value = summaryV3('free'); value.trialOffer = { eligible: true, sku: 'standard_monthly_v3', endsAt: '2026-12-05T03:30:00Z', amountCents: 2000, currency: 'usd' }; return value; };
        const available = alias => reply({ available: true, eligible: true, offer: { coupon: alias, fingerprint: 'c'.repeat(64) } });
        const goodOffer = call => available(call.input?.coupon ?? null);
        const savedTrialOffer = getTrialOffer;
        const reset = () => { getTrialOffer = savedTrialOffer; calls.length = 0; sheets.length = 0; };
        const paidCalls = () => calls.filter(call => /billing\.(quoteTrial|createCheckout|createTopupCheckout)/.test(call.url)).length;
        // The address as boot reads it: the Settings alias spelling, then the billing link it hands to Billing's ctx
        // (the same spread `boot.js` makes), so the whole query reaches `onActivate`, not only a helper.
        const entry = locationText => {
            const url = new URL(locationText, 'https://example.test');
            const search = window.linkApi.settingsAliasSearch(url);
            assert.equal(window.linkApi.parseAppLink(url, [{ id: 'settings' }])?.id, 'settings', `${locationText} is a Settings link`);
            const { initialTab, openUpgrade, couponAlias, couponInvalid } = window.linkApi.parseBillingDeepLink(search);
            return { ...context, initialTab, openUpgrade: payload.features.billing === true ? openUpgrade : false,
                ...(couponAlias ? { couponAlias } : couponInvalid ? { couponInvalid: true } : {}) };
        };
        const landOnBilling = async (locationText) => {
            await open(entry(locationText));
            assert.equal(active(), 'billing', `${locationText}: Billing is the open tab`);
            assert.equal(sheets.length, 0, `${locationText}: no sheet on entry`);
            assert.equal(paidCalls(), 0, `${locationText}: no quote or checkout on entry`);
        };
        const aliasLinks = ['/os?settings=billing&upgrade=standard&coupon=midhun', '/app/settings?tab=billing&upgrade=standard&coupon=midhun', '/os?settings=billing&coupon=ab&upgrade=standard'];
        const failedLinks = ['/os?settings=billing&upgrade=standard&coupon=bad_alias', '/os?settings=billing&upgrade=standard&coupon=a&coupon=b', '/os?settings=billing&upgrade=standard&coupon_entry=invalid',
            '/os?settings=billing&upgrade=standard&coupon=', `/os?settings=billing&upgrade=standard&coupon=${'x'.repeat(33)}`, '/app/settings?tab=billing&upgrade=standard&coupon_entry=invalid',
            // Any hint with no coupon value is a failed link (unavailable, unknown, empty, repeated), never "no link".
            '/os?settings=billing&upgrade=standard&coupon_entry=unavailable', '/os?settings=billing&upgrade=standard&coupon_entry=unknown', '/os?settings=billing&upgrade=standard&coupon_entry=',
            '/os?settings=billing&upgrade=standard&coupon_entry=invalid&coupon_entry=invalid', '/os?settings=billing&upgrade=standard&coupon_entry', '/app/settings?tab=billing&upgrade=standard&coupon_entry=unavailable'];

        for ( const upgradeKey of ['standard', 'premium', 'compute', 'pro'] ) {
            reset(); getTrialOffer = goodOffer; summary = freeWith();
            await landOnBilling(`/os?settings=billing&upgrade=${upgradeKey}&coupon=midhun`);
        }
        for ( const href of aliasLinks ) {
            // A valid product alias: the free-month button is there, and it is the person's to press.
            reset(); getTrialOffer = goodOffer; summary = freeWith(); await landOnBilling(href);
            assert.ok(qa('[data-action="trial"]').length > 0, `${href}: the button waits for the person`);
        }
        for ( const href of failedLinks ) { reset(); getTrialOffer = goodOffer; summary = freeWith(); await landOnBilling(href); has('[data-role="coupon-notice"][data-state="invalid"]'); has('[data-action="trial"]', false); }
        // In-app: a window already open (a link opened again, or a first summary that failed) takes the same guard.
        const $first = () => window.$(q('.window[data-app="settings"]'));
        for ( const href of [...aliasLinks.slice(0, 1), ...failedLinks.slice(2, 3), ...failedLinks.slice(6, 8)] ) {
            reset(); getTrialOffer = goodOffer; summary = freeWith(); await open();
            window.billing.default.onActivate($first(), entry(href)); await settle();
            assert.equal(sheets.length, 0, `${href}: no sheet in an open window`); assert.equal(paidCalls(), 0, `${href}: no quote or checkout in an open window`);
            // The first summary failed, so nothing was consumed yet: the link arrives, then Billing loads.
            reset(); getTrialOffer = goodOffer; getSummary = () => failure('unavailable'); summary = freeWith(); await open();
            getSummary = () => reply(summary);
            window.billing.default.onActivate($first(), entry(href)); await settle();
            assert.equal(sheets.length, 0, `${href}: no sheet on the later first summary`); assert.equal(paidCalls(), 0);
        }
        // The valid button is focused, never pressed.
        reset(); getTrialOffer = goodOffer; summary = freeWith(); await landOnBilling('/os?settings=billing&upgrade=standard&coupon=midhun');
        assert.equal(window.document.activeElement, q('[data-action="trial"]'), 'the existing free-month button takes focus'); assert.equal(sheets.length, 0);
        // An expired, used or unavailable selection (refused or not available) with `upgrade=standard`: still nothing opens.
        for ( const refusal of [() => failure('trial_offer_unavailable'), () => failure('trial_offer_invalid'), () => failure('trial_unavailable'),
            () => reply({ available: false, eligible: true, offer: null }), () => reply({ available: true, eligible: false, reason: 'trial_used', offer: { coupon: 'midhun', fingerprint: 'c'.repeat(64) } })] ) {
            reset(); getTrialOffer = refusal; summary = freeWith(); await landOnBilling('/os?settings=billing&upgrade=standard&coupon=midhun');
            has('[data-action="trial"]', false);
        }
        // A paid Billing summary reaches the same guard (the Premium/compute upgrade path).
        reset(); getTrialOffer = goodOffer; summary = summaryV3(); await landOnBilling('/os?settings=billing&upgrade=premium&coupon=midhun');

        // One explicit press on the Billing button opens exactly one sheet, for the alias and the free month.
        reset(); getTrialOffer = goodOffer; summary = freeWith(); await landOnBilling('/os?settings=billing&upgrade=standard&coupon=midhun');
        click(q('[data-action="trial"]')); await settle();
        assert.equal(sheets.length, 1); assert.deepEqual([sheets[0].kind, sheets[0].sku, sheets[0].trial, sheets[0].coupon], ['checkout', 'standard_monthly_v3', true, 'midhun']);
        await closeSheet();

        // No coupon at all: the legacy `upgrade=standard` link still opens its sheet by itself, as before.
        reset(); getTrialOffer = goodOffer; summary = freeWith(); await open(entry('/os?settings=billing&upgrade=standard'));
        assert.deepEqual([sheets.length, sheets[0]?.kind, sheets[0]?.sku, sheets[0]?.trial, sheets[0]?.coupon], [1, 'checkout', 'standard_monthly_v3', true, undefined]); await closeSheet();
        reset(); getTrialOffer = () => failure('trial_offer_unavailable'); summary = freeWith(); await open(entry('/app/settings?tab=billing&upgrade=standard'));
        assert.deepEqual([sheets.length, sheets[0]?.kind, sheets[0]?.sku, sheets[0]?.trial], [1, 'checkout', 'standard_monthly_v3', undefined]); await closeSheet();
        reset(); getTrialOffer = goodOffer; summary = summaryV3(); await open(entry('/os?settings=billing&upgrade=premium'));
        assert.equal(sheets.at(-1)?.kind, 'upgrade'); await closeSheet();
        reset();
    }

    // ── The same hold for every address-armed purchase (Add credits, recovery, upgrade), with the REAL address in the window ──
    {
        const paid = () => { const value = summaryV3('premium'); value.actions.topup = true; value.catalog.packs = packs; return value; };
        const freeWith = () => { const value = summaryV3('free'); value.actions.topup = true; value.catalog.packs = packs; value.trialOffer = { eligible: true, sku: 'standard_monthly_v3', endsAt: '2026-12-05T03:30:00Z', amountCents: 2000, currency: 'usd' }; return value; };
        const good = call => reply({ available: true, eligible: true, offer: { coupon: call.input?.coupon ?? null, fingerprint: 'c'.repeat(64) } });
        const savedTrialOffer = getTrialOffer, savedSummary = getSummary;
        const reset = () => { getTrialOffer = savedTrialOffer; getSummary = savedSummary; calls.length = 0; sheets.length = 0; window.history.replaceState({}, '', '/os'); };
        const paidCalls = () => calls.filter(call => /billing\.(quoteTrial|createCheckout|createTopupCheckout)/.test(call.url)).length;
        // As boot does: the address is in the window before Settings launches, and the ctx comes from the parsed link.
        const at = (href) => {
            window.history.replaceState({}, '', href);
            const url = new URL(href, 'https://example.test');
            const { initialTab, openUpgrade, couponAlias, couponInvalid } = window.linkApi.parseBillingDeepLink(window.linkApi.settingsAliasSearch(url));
            return { ...context, initialTab, openUpgrade, ...(couponAlias ? { couponAlias } : couponInvalid ? { couponInvalid: true } : {}) };
        };
        const quiet = (label) => { assert.equal(sheets.length, 0, `${label}: no sheet`); assert.equal(paidCalls(), 0, `${label}: no quote or checkout`); };
        const held = ['coupon=midhun', 'coupon=bad_alias', 'coupon=a&coupon=b', 'coupon=', 'coupon_entry=invalid', 'coupon_entry=unavailable', 'coupon_entry=unknown', 'coupon_entry=', 'coupon_entry=x&coupon_entry=y'];
        const bases = ['/os?settings=billing&section=ai-credits&reason=insufficient_credits', '/os?settings=billing&section=ai-credits', '/os?settings=billing&section=ai-credits&reason=insufficient_credits&upgrade=standard',
            '/app/settings?tab=billing&section=ai-credits&reason=insufficient_credits'];
        for ( const make of [freeWith, () => paid()] ) {
            for ( const base of bases ) for ( const hint of held ) {
                const href = `${base}&${hint}`;
                reset(); getTrialOffer = good; summary = make(); await open(at(href)); quiet(href);
            }
        }
        // A kept window: the person is already on Billing, then the link arrives; and stale intent a plain address armed.
        for ( const href of ['/os?settings=billing&section=ai-credits&reason=insufficient_credits&coupon=midhun', '/os?settings=billing&section=ai-credits&coupon_entry=unknown&upgrade=standard'] ) {
            reset(); getTrialOffer = good; summary = freeWith(); await open(at('/os?settings=billing'));
            window.billing.default.onActivate(window.$(q('.window[data-app="settings"]')), at(href)); await settle(); quiet(`kept ${href}`);
            // Plain address armed (recovery + upgrade), the first summary failed, then the link arrives.
            reset(); getTrialOffer = good; getSummary = () => failure('unavailable'); summary = freeWith();
            await open(at('/os?settings=billing&section=ai-credits&reason=insufficient_credits&upgrade=standard'));
            getSummary = savedSummary;
            window.billing.default.onActivate(window.$(q('.window[data-app="settings"]')), at(href)); await settle(); quiet(`stale ${href}`);
            // Delayed first summary for the plain address answers after the link arrived.
            reset(); getTrialOffer = good; summary = freeWith(); let late;
            getSummary = () => new Promise(resolve => { late = () => resolve(savedSummary()); });
            await open(at('/os?settings=billing&section=ai-credits&reason=insufficient_credits&upgrade=standard'));
            assert.ok(late, 'the first summary is in flight'); getSummary = savedSummary;
            window.billing.default.onActivate(window.$(q('.window[data-app="settings"]')), at(href)); await settle();
            late(); await settle(); quiet(`delayed ${href}`);
        }

        // The ctx may omit the link (the address bar still carries it): the actual address decides, cold and in a kept window.
        const bare = (href) => ({ ...at(href), couponAlias: undefined, couponInvalid: undefined });
        const asked = () => calls.filter(call => call.url.includes('/api/trpc/billing.trialOffer')).map(call => JSON.stringify(call.input));
        for ( const hint of held ) {
            const href = `/os?settings=billing&section=ai-credits&reason=insufficient_credits&upgrade=standard&${hint}`;
            reset(); getTrialOffer = good; summary = freeWith(); await open(bare(href)); quiet(`bare ctx ${hint}`);
            reset(); getTrialOffer = good; summary = freeWith(); await open(at('/os?settings=billing'));
            window.billing.default.onActivate(window.$(q('.window[data-app="settings"]')), bare(href)); await settle(); quiet(`bare kept ${hint}`);
        }
        // A link in the address with no ctx shows and asks for its own offer, never the public one.
        reset(); getTrialOffer = good; summary = freeWith(); await open(bare('/os?settings=billing&coupon=midhun'));
        assert.deepEqual(asked(), ['{"coupon":"midhun"}'], 'the alias in the address is the offer asked for');
        reset(); getTrialOffer = good; summary = freeWith(); await open(bare('/os?settings=billing&coupon_entry=unknown'));
        assert.deepEqual(asked(), [], 'a failed hint never asks for the public offer'); has('[data-role="coupon-notice"][data-state="invalid"]');
        // The selection is retained: a later route with no link in ctx or address (focus, another entry) still arms nothing.
        for ( const first of ['/os?settings=billing&coupon=midhun', '/os?settings=billing&coupon_entry=unavailable'] ) {
            reset(); getTrialOffer = good; summary = freeWith(); await open(at(first));
            const $w = window.$(q('.window[data-app="settings"]'));
            window.history.replaceState({}, '', '/os?settings=billing&section=ai-credits&reason=insufficient_credits&upgrade=standard');
            window.billing.default.onActivate($w, { ...context, initialTab: 'billing', openUpgrade: 'standard_monthly_v3' }); await settle(); quiet(`retained ${first}`);
        }
        // No coupon, no hint: recovery and Add credits arm as before.
        reset(); summary = freeWith(); getTrialOffer = good; await open(at('/os?settings=billing&section=ai-credits&reason=insufficient_credits'));
        assert.equal(sheets.length, 1, 'plain recovery on Free opens its dialog'); await closeSheet();
        reset(); getTrialOffer = good; summary = paid(); await open(at('/os?settings=billing&section=ai-credits&reason=insufficient_credits'));
        assert.equal(sheets.at(-1)?.kind, 'topup'); await closeSheet();
        reset(); getTrialOffer = good; summary = paid(); await open(at('/os?settings=billing&section=ai-credits'));
        assert.equal(sheets.at(-1)?.kind, 'topup'); await closeSheet();
        // Code's own request and the in-window Add credits link still open while a promoter link's context is retained.
        reset(); getTrialOffer = good; summary = paid(); await open(at('/os?settings=billing&coupon=midhun')); quiet('retained link');
        const $kept = window.$(q('.window[data-app="settings"]'));
        window.billing.default.onRelaunch($kept, { billingRecovery: { reason: 'insufficient_credits' } }); await settle();
        assert.equal(sheets.length, 1, 'Code recovery request opens with a link retained'); await closeSheet();
        $kept.trigger('ezil:billing-topup', { reason: null }); await settle();
        assert.equal(sheets.at(-1)?.kind, 'topup', 'the in-window Add credits link opens with a link retained'); await closeSheet();
        reset();
    }
    // Premium benefits on Standard billing (server staging switch): a no-charge activation in place of the paid upgrade,
    // the Standard price kept on the plan card once active, every Upgrade chip told the server's answer, focus only.
    {
        const benefits = state => {
            const s = summaryV3('standard');
            s.premiumBenefits = { state, activatedAt: state === 'active' ? '2026-10-20T00:00:00Z' : null, billingSku: 'standard_monthly_v3',
                priceCents: 2000, currency: 'usd', aiCredits: 1000 };
            s.actions.upgrade = false;
            s.actions.activatePremiumBenefits = state === 'eligible';
            if ( state === 'active' ) {
                const premium = summaryV3('premium');
                Object.assign(s.plan, { sku: 'premium_monthly_v3', name: 'Premium' });
                s.computer.machineChoice = premium.computer.machineChoice;
                s.ai.grant = premium.ai.grant;
            }
            return s;
        };
        const announced = [];
        window.addEventListener('ezil:premium-benefits-changed', event => announced.push(event.detail.state));
        summary = benefits('eligible'); await refresh();
        has('[data-role="premium-benefits"][data-state="eligible"]');
        has('[data-role="plan-card"] [data-action="activatePremiumBenefits"].ezil-settings-btn-primary');
        has('[data-action="upgrade"]', false);
        contains('[data-role="premium-benefits"]', 'No charge today: you keep paying $20 / month.');
        assert.equal(announced.at(-1), 'eligible');
        calls.length = 0;
        const previous = mutation;
        mutation = call => {
            if ( call.url.includes('billing.activatePremiumBenefits') ) summary = benefits('active');
            return reply({ state: 'active', activatedAt: '2026-10-20T00:00:00Z', credits: 'queued' });
        };
        click(q('[data-action="activatePremiumBenefits"]')); await settle(); audit();
        mutation = previous;
        assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => new URL(call.url, 'https://x.test').pathname),
            ['/api/trpc/billing.activatePremiumBenefits'], 'one activation request and no purchase, quote or portal');
        has('[data-role="premium-benefits"][data-state="active"]');
        contains('[data-role="plan-card"] h4', 'Standard with Premium benefits');
        contains('[data-role="plan-card"]', '$20 / month · your Standard price');
        assert.doesNotMatch(q('[data-role="plan-card"]').textContent, /\$100/, 'never the Premium list price');
        has('[data-action="activatePremiumBenefits"]', false);
        assert.equal(announced.at(-1), 'active', 'the chips hide');
        // Switch off on the server: no block, the paid Standard → Premium upgrade is back, the chips hide.
        summary = summaryV3('standard'); await refresh();
        has('[data-role="premium-benefits"]', false);
        has('[data-action="upgrade"]');
        assert.equal(announced.at(-1), null);
        // The chip's launch (focusBenefit): Billing focuses the activation and presses nothing.
        summary = benefits('eligible'); calls.length = 0;
        await open({ ...context, initialTab: 'billing', focusBenefit: true });
        assert.equal(window.document.activeElement?.dataset.action, 'activatePremiumBenefits');
        assert.equal(calls.filter(call => call.method === 'POST').length, 0, 'focus only');
        pass('premium benefits: no-charge activation, Standard price kept, chips told, focus only');
    }
    console.log(`PASS Billing v2: ${groups} groups; ${audited} whole-pane copy/accessibility audits; 0 window errors`);
} finally {
    dom.window.close();
}
