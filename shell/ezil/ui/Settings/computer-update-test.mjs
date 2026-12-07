// computer-update-test.mjs — EZiL-authored. The Computer tab's Update control
// (GET/POST /api/shell/computer-update).
//
// Run:  node shell/ezil/ui/Settings/computer-update-test.mjs
//       Part A imports the SOURCE tab with its imports stubbed (no bundle).
//       Part B drives the BUILT bundle in jsdom (after shell/build-shell.sh;
//       EZIL_SHELL_OUT_DIR picks another build directory) and is skipped with
//       exit 2 only when no bundle exists.
//
// What it pins: the button only for a running computer's `available`; a
// stopped computer's `available` has no Update or sheet, one passive line, and
// Open desktop (its ordinary `intent: 'open'`, which starts the update on the
// server) as the one action; an answer of another shape shows nothing new; the
// progress bar with its percent and plain step; failed → Try again; every
// unavailable reason's line. On the real click path: a running computer confirms
// once, then the server's pre-stop check (a fresh POST) — only `available` +
// `restartRequired` stops it (an unavailable, busy, network-error or malformed
// check stops nothing) — then exactly one stop, the watch until `stopped`, and
// exactly one update POST after it; a double click asks once; a closed window
// stops the 5 s watch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanCopy } from '../../../../e2e/billing-e2e-lib.mjs';
import { summaryV3 } from './billing-v3-fixtures.mjs';
import { honestyBans } from './billing-copy-test-helpers.mjs';
import { MOVE_LIMIT_BYTES } from '../computer-progress.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
const results = [];
async function check (name, fn) {
    try { await fn(); passed++; results.push(`PASS ${name}`); } catch (error) { results.push(`FAIL ${name}: ${error.message}`); }
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const scanned = [];
const scan = html => { scanned.push(html); return html; };

// ── Part A: the source module, pure functions ────────────────────────────────
globalThis.html_encode = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.__cSession = { currentComputer: () => null, payload: () => null };
const moduleUrl = src => `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`;
const src = fs.readFileSync(new URL('./tabs/computers.js', import.meta.url), 'utf8')
    .replace("import { isNative } from '../../../native-runtime.js';", 'const isNative = () => false;')
    .replace("import { deleteComputerCopy } from '../../../../../app/src/app/computers/_lib/delete-copy.ts';", 'const deleteComputerCopy = () => ({});')
    .replace("import UIAlert from '../../../../src/UI/UIAlert.js';", "const UIAlert = async () => 'confirm';")
    .replace("import registry from '../../../apps/registry.js';", 'const registry = { launch: async () => undefined };')
    .replace("import session from '../../../session.js';", 'const session = globalThis.__cSession;')
    .replace("import trpc from '../trpc.js';", 'const trpc = { query: async () => ({ ok: false }), mutate: async () => ({ ok: false }) };')
    .replace("import TabBilling from './billing.js';", 'const TabBilling = { available: () => true };')
    .replace("import { feedback_enabled, open_feedback_dialog } from '../../feedback/feedback.js';", 'const feedback_enabled = () => true, open_feedback_dialog = () => undefined;')
    .replace("import { TRANSITION_EVENT, MOVE_LIMIT_BYTES } from '../../computer-progress.js';", `const TRANSITION_EVENT = 'ezil:computer-transition', MOVE_LIMIT_BYTES = ${MOVE_LIMIT_BYTES};`);
assert.ok(! /^import /m.test(src), 'every import of the tab is stubbed');
const tab = await import(moduleUrl(src));
const { computerModel, computerHtml, updateOf, updateView, confirmCopy, UPDATE_UNAVAILABLE_COPY, UPDATE_DONE_COPY, UPDATE_ON_OPEN_COPY } = tab;

const me = { id: 'c-1', name: 'My computer', slot: 1, createdAt: '2026-10-01T00:00:00Z', lastOpenedAt: null };
const running = (extra = {}) => ({ version: 2, computerId: 'c-1', operation: 'none', lifecycleState: 'RUNNING', needsOperator: false,
    transition: null, milestones: [], hardware: { instanceType: 'm6i.large', source: 'placement' }, ...extra });
const stopped = () => running({ lifecycleState: 'STOPPED', stage: 'stopped' });
const premium = () => ({ ...summaryV3('premium'), computer: { ...summaryV3('premium').computer, disk: { provisionedGiB: 50, usedBytes: null } } });
const answer = (state, extra = {}) => ({ ok: true, computerId: 'c-1', provider: 'aws-ec2', state, restartRequired: false, reason: null, percent: null, stage: null, ...extra });
const rendered = (upd, { prog = running(), updateFlow = null, updateCheck = null } = {}) => {
    const model = computerModel({ computer: me, data: premium(), prog, update: upd ? updateOf(upd, 'c-1') : null, updateFlow, updateCheck });
    return { model, html: scan(computerHtml(model, prog, [])) };
};
// No line says the computer "keeps working": a blocked old computer can't start again until it is updated.
const UNAVAILABLE = {
    cloudflare_current_on_start: 'Your computer gets the latest version each time it starts.',
    update_not_offered: "Your computer needs an update before it can start again, and automatic updates aren't offered for it yet. Send feedback to ask for the update.",
    updates_paused: 'Your computer needs an update before it can start again. Updates are paused right now. Check again later.',
    update_status_unknown: "We couldn't check your computer's update right now.",
    plan_not_eligible: 'Your computer needs an update before it can start again. Updating needs an active Standard or Premium plan.',
    computer_busy: 'Your computer is busy. Check again in a moment.',
    operator_required: 'This update needs help from EZiL. Send feedback from Settings.',
    update_unsupported: "Your computer needs an update before it can start again, and this one can't run automatically yet. Send feedback to ask for the update.",
};
const RECHECK = new Set(['updates_paused', 'update_status_unknown', 'computer_busy']);

await check('updateOf accepts the contract shape and refuses every other one (malformed => unknown)', () => {
    assert.deepEqual(updateOf(answer('available', { restartRequired: true, reason: 'stop_required' }), 'c-1'),
        { computerId: 'c-1', provider: 'aws-ec2', state: 'available', restartRequired: true, reason: 'stop_required', percent: null, stage: null });
    assert.ok(updateOf(answer('updating', { percent: 40, stage: 'starting_computer', provider: 'cloudflare' }), 'c-1'));
    for ( const bad of [null, undefined, 'x', [], {}, { ...answer('available'), ok: false }, { ...answer('available'), computerId: 'c-2' },
        { ...answer('available'), state: 'ready' }, { ...answer('available'), provider: 'gcp' }, { ...answer('available'), restartRequired: 'yes' },
        { ...answer('updating'), percent: '40' }, { ...answer('updating'), percent: 140 }, { ...answer('updating'), stage: 'rebooting' },
        { ...answer('unavailable'), reason: 7 }] ) {
        assert.equal(updateOf(bad, 'c-1'), null, JSON.stringify(bad));
    }
});

await check('the Update button appears only for a running computer the server says has an update (secondary, beside Open desktop)', () => {
    const { html } = rendered(answer('available', { restartRequired: true, reason: 'stop_required' }));
    assert.equal((html.match(/data-action="update"/g) ?? []).length, 1);
    assert.match(html, /<button type="button" class="ezil-settings-btn" data-action="update">Update<\/button>/);
    assert.equal((html.match(/ezil-settings-btn-primary/g) ?? []).length, 1, 'one primary (D6)');
    assert.doesNotMatch(html, /data-role="update-on-open"/);
    for ( const state of ['up_to_date', 'updating', 'unavailable', 'failed'] ) {
        assert.doesNotMatch(rendered(answer(state)).html, /data-action="update"/, state);
    }
    assert.doesNotMatch(rendered(null).html, /data-action="update"/);
    // A malformed answer (or another computer's) is unknown: no button, the tab otherwise unchanged.
    const plain = computerHtml(computerModel({ computer: me, data: premium(), prog: running() }), running(), []);
    assert.equal(rendered({ ...answer('available'), restartRequired: 'true' }).html, plain);
    assert.equal(rendered({ ...answer('available'), computerId: 'c-9' }).html, plain);
});

await check('a stopped computer\'s available update has no Update or sheet: Open desktop installs it, said in one passive line', () => {
    // The server's stopped answer (restartRequired false), a stale running one read while this activation sees STOPPED,
    // and a lifecycle not read yet: Open desktop stays the one primary, enabled; no Update of its own.
    for ( const [label, upd, prog] of [['stopped', answer('available'), stopped()],
        ['stale restartRequired', answer('available', { restartRequired: true, reason: 'stop_required' }), stopped()],
        ['lifecycle unknown', answer('available'), running({ lifecycleState: null })]] ) {
        const { html, model } = rendered(upd, { prog });
        assert.equal(model.updateOnOpen, true, label);
        assert.doesNotMatch(html, /data-action="update"/, label);
        assert.match(html, /<button type="button" class="ezil-settings-btn ezil-settings-btn-primary" data-action="open">Open desktop<\/button>/, label);
        assert.equal((html.match(/ezil-settings-btn-primary/g) ?? []).length, 1, label);
        assert.equal(text(html.match(/<p class="ezil-settings-muted" data-role="update-on-open">([^<]*)<\/p>/)?.[1] ?? ''), UPDATE_ON_OPEN_COPY, label);
        assert.equal(model.busy, false, label);
    }
    assert.equal(UPDATE_ON_OPEN_COPY, 'An update is ready. Open desktop installs it first, which usually takes a few minutes. Your files stay on your disk.');
    // Never claimed for a running computer the server did not ask to restart (the reads disagree: nothing is claimed).
    const disagree = rendered(answer('available'), { prog: running() });
    assert.equal(disagree.model.updateOnOpen, false);
    assert.doesNotMatch(disagree.html, /data-action="update"|data-role="update-on-open"/);
    // Nor for any other state.
    for ( const state of ['up_to_date', 'updating', 'unavailable', 'failed'] )
        assert.doesNotMatch(rendered(answer(state), { prog: stopped() }).html, /data-role="update-on-open"/, state);
});

await check('while an update flow runs: Update, Open desktop and the size switches are disabled; Stop is gone', () => {
    const { html, model } = rendered(answer('available', { restartRequired: true }), { updateFlow: { confirmed: false } });
    assert.equal(model.busy, true);
    assert.match(html, /data-action="update" disabled>Update</);
    assert.match(html, /data-action="open" disabled/);
    assert.doesNotMatch(html, /data-action="stop"/);
    assert.doesNotMatch(html, /data-action="switch-config"(?![^>]*disabled)/);
    const confirmed = rendered(answer('available', { restartRequired: true }), { updateFlow: { confirmed: true }, prog: stopped() });
    assert.equal(confirmed.model.chip.text, 'Updating…');
    // The running computer's own flow keeps its control after its stop, and never turns into the on-open line.
    assert.match(confirmed.html, /data-action="update" disabled>Updating…</);
    assert.doesNotMatch(confirmed.html, /data-role="update-on-open"/);
});

await check('updating: chip, plain step, accessible progressbar with the percent; Open disabled, no Stop', () => {
    const { html, model } = rendered(answer('updating', { percent: 40, stage: 'starting_computer' }));
    assert.equal(model.chip.text, 'Updating…');
    assert.equal(model.chip.state, 'updating');
    assert.match(html, /role="progressbar" aria-label="Update progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40"><span style="width:40%">/);
    assert.match(html, /<p data-role="update-step">Starting the updated computer<\/p>/);
    assert.match(html, /data-action="open" disabled/);
    assert.doesNotMatch(html, /data-action="stop"|data-action="update"/);
    const steps = { saving_files: 'Saving your files', starting_computer: 'Starting the updated computer', checking_computer: 'Checking the computer', opening_code: 'Almost ready' };
    for ( const [stage, words] of Object.entries(steps) ) {
        assert.equal(updateView({ stage, percent: null }).text, words);
        assert.match(rendered(answer('updating', { stage })).html, new RegExp(`data-role="update-step">${words}<`));
    }
    // No percent and no stage: the bar has no position (no aria-valuenow), never an invented one.
    const bare = rendered(answer('updating')).html;
    assert.match(bare, /role="progressbar"[^>]*aria-valuemax="100"><span style="width:0%">/);
    assert.doesNotMatch(bare, /aria-valuenow/);
});

await check('failed: the failure card with Try again (and Send feedback carrying the engine code)', () => {
    const { html } = rendered(answer('failed', { reason: 'engine_snapshot_timeout' }));
    assert.match(text(html), /We couldn't finish updating your computer\. Your files stay on your disk\. Try again Send feedback/);
    assert.match(html, /data-role="update-failed" role="alert"/);
    assert.match(html, /data-action="update-retry">Try again</);
    assert.match(html, /data-action="update-feedback" data-code="engine_snapshot_timeout"/);
});

await check('every unavailable reason renders its own quiet line; an unknown reason and up_to_date render nothing', () => {
    assert.deepEqual(UPDATE_UNAVAILABLE_COPY, UNAVAILABLE);
    for ( const [reason, words] of Object.entries(UNAVAILABLE) ) {
        const { html } = rendered(answer('unavailable', { reason, provider: reason === 'cloudflare_current_on_start' ? 'cloudflare' : 'aws-ec2' }));
        const line = html.match(/<p class="ezil-settings-muted" data-role="update-unavailable">([^<]*)<\/p>/);
        assert.equal(text(line?.[1] ?? ''), words, reason);
        assert.doesNotMatch(html, /data-action="update"/);
        assert.doesNotMatch(text(html), /keeps working/, reason);
        // Only a reason that can change on its own offers the read-only Check again.
        assert.equal(/data-action="update-recheck"/.test(html), RECHECK.has(reason), reason);
    }
    assert.doesNotMatch(rendered(answer('unavailable', { reason: 'something_new' })).html, /data-role="update-/);
    assert.doesNotMatch(rendered(answer('up_to_date')).html, /data-role="update-|Up to date/);
});

await check('the read-only check: checking is a polite neutral status; unknown offers Check again; never an Update', () => {
    const checking = rendered(null, { updateCheck: 'checking' }).html;
    assert.match(checking, /<p class="ezil-settings-muted" data-role="update-checking" role="status" aria-live="polite">Checking for updates…<\/p>/);
    const unknown = rendered(null, { updateCheck: 'unknown' }).html;
    assert.equal(text(unknown.match(/data-role="update-unknown">([^<]*)</)?.[1] ?? ''), "We couldn't check your computer's update right now.");
    assert.match(unknown, /<button type="button" class="ezil-settings-btn" data-action="update-recheck">Check again<\/button>/);
    // A Check again in flight over a known answer: the answer stays, its button says Checking… and is disabled.
    const rechecking = rendered(answer('unavailable', { reason: 'updates_paused' }), { updateCheck: 'checking' }).html;
    assert.match(rechecking, /data-action="update-recheck" disabled>Checking…</);
    assert.match(rendered(answer('unavailable', { reason: 'computer_busy' }), { updateFlow: { confirmed: false } }).html, /data-action="update-recheck" disabled>/);
    for ( const html of [checking, unknown, rechecking] ) assert.doesNotMatch(html, /data-action="update"/);
});

await check('a Check again that confirmed the latest version says so; otherwise up_to_date stays silent', () => {
    const current = rendered(answer('up_to_date'), { updateCheck: 'current' }).html;
    assert.match(current, /data-role="update-current" role="status" aria-live="polite">Your computer is already on the latest version\.</);
    assert.doesNotMatch(current, /data-action="update"/);
    assert.doesNotMatch(rendered(answer('available'), { updateCheck: 'current' }).html, /data-role="update-current"/);
});

await check('the one confirmation: "Restart and update?" for a running computer (a stopped one has none)', () => {
    const restart = confirmCopy('update');
    assert.equal(restart.title, 'Restart and update?');
    assert.equal(restart.confirmLabel, 'Restart and update');
    assert.equal(restart.busyLabel, 'Updating…');
    assert.deepEqual(restart.lines, ['Your computer stops, installs the latest version, and starts again. Open apps close; save your work first.',
        'Your files stay on your disk.', 'This usually takes a few minutes.']);
    assert.notEqual(confirmCopy('update-stopped').title, 'Update your computer?', 'the stopped computer\'s sheet is gone');
    scanned.push(`<p>${restart.title} ${restart.lines.join(' ')}</p>`);
    scanned.push(`<p>${UPDATE_DONE_COPY}</p>`, `<p>${UPDATE_ON_OPEN_COPY}</p>`);
});

await check('every update state passes the copy guards', () => {
    for ( const html of scanned ) {
        assert.doesNotMatch(text(html), honestyBans);
        assert.deepEqual(scanCopy(text(html)), []);
    }
    assert.ok(scanned.length >= 20, `${scanned.length} states scanned`);
});

// ── Part B: the built bundle, the real click path ─────────────────────────────
const OS = process.env.EZIL_SHELL_OUT_DIR || path.resolve(here, '../../../../app/public/os');
const haveBundle = ['icons.js', 'bundle.min.js', 'bundle.min.css'].every(f => fs.existsSync(path.join(OS, f)));
let bundleRan = false;
if ( haveBundle ) {
    bundleRan = true;
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><html><head></head><body><div class="desktop"></div></body></html>',
        { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://ezil.local/os' });
    const { window } = dom;
    const uncaught = [];
    window.addEventListener('error', e => uncaught.push(e.message));
    if ( ! window.crypto?.getRandomValues ) window.crypto = { getRandomValues: a => { for ( let i = 0; i < a.length; i++ ) a[i] = (Math.random() * 256) | 0; return a; } };
    // The 5 s waits (the stop watch, the update watch) run at 30 ms here.
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 30 : ms, ...args);
    const calls = [];
    let progressOf = () => running();
    // GET answers `getReply` (an answer, 'malformed', 'http500' or 'network'); each POST takes the next `postReplies`.
    // `getGate`: while set, a GET waits on it (a read in flight).
    let getReply = 'http500', postReplies = [], stopReply = () => ({ ok: true, terminated: true }), getGate = null;
    const special = (reply, json) => {
        if ( reply === 'network' ) throw new window.TypeError('Failed to fetch');
        if ( reply === 'http500' ) return json({ error: 'boom' }, 500);
        if ( reply === 'malformed' ) return json({ ok: true, computerId: 'c-1', state: 'ready_now' });
        return json(typeof reply === 'function' ? reply() : reply);
    };
    window.fetch = async (url, opts = {}) => {
        const u = String(url);
        const call = { url: u, method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : null, credentials: opts.credentials };
        calls.push(call);
        const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
        const pathname = new URL(u, 'https://ezil.local').pathname;
        if ( pathname === '/api/shell/computer-update' && call.method === 'GET' && getGate ) await getGate;
        // The watch's join POST (`join: true`) never starts anything: the server answers it as the current status.
        if ( pathname === '/api/shell/computer-update' ) return special(call.method === 'POST' && ! call.body?.join ? postReplies.shift() ?? 'http500' : getReply, json);
        if ( u.includes('/api/trpc/computer.list') ) return json({ result: { data: { json: [me] } } });
        if ( u.includes('/api/trpc/billing.summary') ) return json({ result: { data: { json: premium() } } });
        if ( u.includes('/api/trpc/computer.progress') ) { const prog = progressOf(); call.stage = prog.stage ?? null; return json({ result: { data: { json: prog } } }); }
        if ( u.endsWith('/api/shell/stop') ) return json(stopReply());
        return json({ error: { json: { message: 'stub', data: { code: 'INTERNAL_SERVER_ERROR' } } } }, 500);
    };
    window.eval(fs.readFileSync(`${OS}/icons.js`, 'utf8'));
    window.eval(fs.readFileSync(`${OS}/bundle.min.js`, 'utf8'));
    window.ezil.boot();
    const doc = window.document;
    const q = sel => doc.querySelector(sel), qa = sel => [...doc.querySelectorAll(sel)];
    const tick = (ms = 0) => new Promise(r => realSetTimeout(r, ms));
    const settle = async (n = 10, ms = 20) => { for ( let i = 0; i < n; i++ ) await tick(ms); };
    const click = el => el?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const payload = { user: { id: 'u-1', email: 'a@example.com', name: 'A', provider: 'google', createdAt: '2026-10-01T00:00:00Z' },
        apps: [{ id: 'desktop', name: 'Linux Desktop', icon: 'desktop', kind: 'desktop' }], computer: me,
        desktopState: { endpoints: { switch: '/api/shell/switch' } }, features: { billing: true } };
    window.__EZIL_BOOT__ = payload;
    const ctx = { payload, computer: me, desktopState: payload.desktopState };
    const pane = () => q('.window[data-app="settings"] [data-pane="computers"]');
    const role = name => pane()?.querySelector(`[data-role="${name}"]`);
    const updateBtn = () => pane()?.querySelector('[data-role="computer-actions"] [data-action="update"]');
    const sheet = kind => q(`[role="dialog"][data-sheet="confirm-${kind}"]`);
    const reopen = async () => {
        if ( ! q('.window[data-app="settings"]') ) await window.ezil.registry.launch('settings', ctx);
        await settle();
        click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="about"]'));
        await settle(3);
        click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="computers"]'));
        await settle();
    };
    const since = n => calls.slice(n);
    // `posts`: the start/check POSTs a click sends. `gets`: every status read, the GETs and the watch's join POSTs.
    const joins = (from = 0) => since(from).filter(c => c.url === '/api/shell/computer-update' && c.method === 'POST' && c.body?.join === true);
    const posts = (from = 0) => since(from).filter(c => c.url === '/api/shell/computer-update' && c.method === 'POST' && ! c.body?.join);
    const gets = (from = 0) => since(from).filter(c => (c.url.startsWith('/api/shell/computer-update?') && c.method === 'GET')
        || joins().includes(c));
    const stops = (from = 0) => since(from).filter(c => c.url.endsWith('/api/shell/stop'));
    const AVAILABLE_RUNNING = answer('available', { restartRequired: true, reason: 'stop_required' });

    // 1. The status read rides with the activation; anything but the contract's shape shows no button.
    for ( const reply of ['http500', 'network', 'malformed'] ) {
        getReply = reply;
        const from = calls.length;
        await reopen();
        await check(`bundle: a ${reply} status read shows no Update button and the tab still renders`, () => {
            assert.equal(gets(from).length, 1, 'one read per activation');
            assert.equal(gets(from)[0].url, '/api/shell/computer-update?computerId=c-1');
            assert.equal(gets(from)[0].credentials, 'same-origin');
            assert.equal(updateBtn(), null);
            assert.equal(role('computer-chip')?.textContent.trim(), 'Running');
            assert.ok(pane()?.querySelector('[data-action="stop"]'), 'Stop still offered');
            // Nothing is claimed: the neutral line and a read-only Check again.
            assert.equal(role('update-unknown')?.textContent, "We couldn't check your computer's update right now.");
            assert.equal(pane()?.querySelector('[data-action="update-recheck"]')?.textContent, 'Check again');
        });
    }

    // 1b. The first read is a visible polite check; Check again is GET only, and says when the latest is confirmed.
    {
        let open;
        getGate = new Promise(resolve => { open = resolve; });
        getReply = answer('unavailable', { reason: 'updates_paused' });
        await reopen();
        await check('bundle: the first status read shows a polite "Checking for updates…" and no Update until it answers', () => {
            assert.equal(role('update-checking')?.textContent, 'Checking for updates…');
            assert.equal(role('update-checking')?.getAttribute('role'), 'status');
            assert.equal(updateBtn(), null);
        });
        getGate = null; open();
        await settle();
        await check('bundle: a paused answer shows the paused line with Check again (no Update)', () => {
            assert.equal(role('update-unavailable')?.textContent, UNAVAILABLE.updates_paused);
            assert.equal(pane()?.querySelector('[data-action="update-recheck"]')?.disabled, false);
            assert.equal(updateBtn(), null);
        });
        const from = calls.length;
        getGate = new Promise(resolve => { open = resolve; });
        getReply = answer('up_to_date');
        click(pane()?.querySelector('[data-action="update-recheck"]'));
        click(pane()?.querySelector('[data-action="update-recheck"]'));
        await settle(3);
        await check('bundle: Check again (clicked twice) is one GET in flight, its button disabled as Checking…', () => {
            assert.equal(pane()?.querySelector('[data-action="update-recheck"]')?.textContent, 'Checking…');
            assert.equal(pane()?.querySelector('[data-action="update-recheck"]')?.disabled, true);
            assert.equal(gets(from).length, 1);
        });
        getGate = null; open();
        await settle();
        await check('🔴 bundle: Check again never POSTs or stops; a confirmed latest version says so', () => {
            assert.equal(gets(from).length, 1);
            assert.equal(posts(from).length, 0);
            assert.equal(stops(from).length, 0);
            assert.equal(role('update-current')?.textContent, 'Your computer is already on the latest version.');
            assert.equal(updateBtn(), null);
        });
    }
    getReply = AVAILABLE_RUNNING;
    await reopen();
    await check('bundle: available on a running computer shows an enabled Update button', () => {
        assert.equal(updateBtn()?.textContent, 'Update');
        assert.equal(updateBtn()?.disabled, false);
    });

    // 2. The pre-stop check: anything but available + restartRequired stops nothing.
    for ( const [label, reply, expect] of [
        ['unavailable (computer_busy)', answer('unavailable', { reason: 'computer_busy' }), () => assert.equal(role('update-unavailable')?.textContent, UNAVAILABLE.computer_busy)],
        ['unavailable (update_unsupported)', answer('unavailable', { reason: 'update_unsupported' }), () => assert.equal(role('update-unavailable')?.textContent, UNAVAILABLE.update_unsupported)],
        ['a network error', 'network', () => assert.equal(role('computer-notice')?.textContent, "We couldn't start the update. Try again in a moment.")],
        ['a malformed answer', 'malformed', () => assert.equal(role('computer-notice')?.textContent, "We couldn't start the update. Try again in a moment.")],
        ['an HTTP 500', 'http500', () => assert.equal(role('computer-notice')?.textContent, "We couldn't start the update. Try again in a moment.")],
    ] ) {
        getReply = AVAILABLE_RUNNING;
        await reopen();
        const from = calls.length;
        click(updateBtn());
        click(updateBtn());
        await settle(4);
        const restartSheet = sheet('update');
        await check(`bundle: (${label}) Update on a running computer opens one "Restart and update?" sheet, sending nothing yet`, () => {
            assert.ok(restartSheet, 'sheet');
            assert.equal(qa('[role="dialog"][data-sheet^="confirm-"]').length, 1, 'a double click opens one sheet');
            assert.match(restartSheet.textContent, /Restart and update\?/);
            assert.match(restartSheet.textContent, /Your computer stops, installs the latest version, and starts again\. Open apps close; save your work first\./);
            assert.match(restartSheet.textContent, /Your files stay on your disk\./);
            assert.match(restartSheet.textContent, /This usually takes a few minutes\./);
            assert.equal(restartSheet.querySelector('[data-action="confirm"]')?.textContent, 'Restart and update');
            assert.equal(posts(from).length, 0);
            assert.equal(stops(from).length, 0);
        });
        postReplies = [reply];
        if ( reply !== 'network' && typeof reply === 'object' ) getReply = reply; // a later read agrees with the check
        click(restartSheet?.querySelector('[data-action="confirm"]'));
        await settle(15);
        await check(`🔴 bundle: a pre-stop check answering ${label} stops nothing and shows that answer`, () => {
            assert.equal(posts(from).length, 1, 'one check');
            assert.deepEqual(posts(from)[0].body, { computerId: 'c-1' });
            assert.equal(stops(from).length, 0, 'no /api/shell/stop');
            assert.equal(sheet('update'), null, 'the sheet closed');
            assert.equal(role('computer-chip')?.textContent.trim(), 'Running');
            expect();
        });
    }

    // 3. Affirmative: exactly one stop, the watch until stopped, exactly one update POST after it, then progress.
    getReply = AVAILABLE_RUNNING;
    progressOf = () => running();
    await reopen();
    let progressReadsAfterStop = 0;
    stopReply = () => {
        // The stop is acknowledged at once; the computer reports stopping for two reads, then stopped.
        progressOf = () => (++progressReadsAfterStop > 2 ? stopped() : running({ lifecycleState: 'STOPPING', operation: 'stopping', stage: 'stopping' }));
        return { ok: true, terminated: true };
    };
    const from3 = calls.length;
    click(updateBtn());
    await settle(4);
    postReplies = [AVAILABLE_RUNNING, answer('updating', { percent: 20, stage: 'saving_files' })];
    getReply = answer('updating', { percent: 20, stage: 'saving_files' });
    click(sheet('update')?.querySelector('[data-action="confirm"]'));
    for ( let i = 0; i < 100 && posts(from3).length < 2; i++ ) await tick(20);
    await settle(6);
    await check('🔴 bundle: affirmative pre-stop check → exactly one stop, watched until stopped, then exactly one update POST', () => {
        const seq = since(from3).filter(c => c.url === '/api/shell/computer-update' && c.method === 'POST' || c.url.endsWith('/api/shell/stop')
            || c.url.includes('/api/trpc/computer.progress'));
        const check1 = seq.findIndex(c => c.method === 'POST' && c.url === '/api/shell/computer-update');
        const stop = seq.findIndex(c => c.url.endsWith('/api/shell/stop'));
        const update = seq.findLastIndex(c => c.method === 'POST' && c.url === '/api/shell/computer-update');
        assert.equal(posts(from3).length, 2, 'the check and the update');
        assert.equal(stops(from3).length, 1, 'one stop');
        assert.ok(check1 < stop && stop < update, `order check ${check1} < stop ${stop} < update ${update}`);
        const reads = seq.slice(stop + 1, update).filter(c => c.url.includes('computer.progress'));
        assert.ok(reads.length >= 3, `the watch read progress ${reads.length} times`);
        assert.equal(reads.at(-1).stage, 'stopped', 'the update POST left only after a stopped read');
        assert.ok(! reads.slice(0, -1).some(c => c.stage === 'stopped'), 'and not before the first one');
        assert.deepEqual(posts(from3)[1].body, { computerId: 'c-1' });
    });
    await check('bundle: updating shows the chip, the step and a progressbar at 20 %; Open, Stop and Switch are unavailable', () => {
        assert.equal(role('computer-chip')?.textContent.trim(), 'Updating…');
        assert.equal(role('update-step')?.textContent, 'Saving your files');
        const bar = role('update-progress')?.querySelector('[role="progressbar"]');
        assert.equal(bar?.getAttribute('aria-valuenow'), '20');
        assert.equal(pane().querySelector('[data-action="open"]')?.disabled, true);
        assert.equal(pane().querySelector('[data-action="stop"]'), null);
        assert.equal(updateBtn(), null);
        assert.ok(pane().querySelectorAll('[data-action="switch-config"]').length > 0);
        assert.ok([...pane().querySelectorAll('[data-action="switch-config"]')].every(b => b.disabled));
    });
    getReply = answer('updating', { percent: 60, stage: 'checking_computer' });
    await settle(10);
    await check('bundle: the 5 s watch follows the server: 60 %, "Checking the computer"', () => {
        assert.equal(role('update-progress')?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'), '60');
        assert.equal(role('update-step')?.textContent, 'Checking the computer');
    });
    getReply = answer('up_to_date');
    progressOf = () => running();
    await settle(15);
    await check('bundle: up_to_date ends the watch with "Updated. Your computer is on the latest version." and the lifecycle re-read', () => {
        assert.equal(role('update-progress'), null);
        assert.equal(role('computer-notice')?.textContent, 'Updated. Your computer is on the latest version.');
        assert.equal(role('computer-chip')?.textContent.trim(), 'Running');
        assert.equal(pane().querySelector('[data-action="open"]')?.disabled, false);
    });
    const afterDone = gets().length;
    await settle(10);
    await check('bundle: after up_to_date the watch reads nothing more', () => assert.equal(gets().length, afterDone));

    // 4. A stopped computer: no Update and no sheet. Open desktop is its ordinary open (`intent: 'open'`), which the server
    //    answers by starting the update (api/shell/desktop); Settings itself asks the update route nothing.
    progressOf = () => stopped();
    getReply = answer('available');
    Object.assign(payload.desktopState, { provider: 'cloudflare-guacamole', configured: true, hasHmacSecret: true, status: 'idle' });
    await reopen();
    await check('bundle: a stopped computer with an update shows Open desktop and the passive line, no Update', () => {
        assert.equal(updateBtn(), null);
        assert.equal(role('update-on-open')?.textContent, UPDATE_ON_OPEN_COPY);
        assert.equal(pane()?.querySelector('[data-action="open"]')?.disabled, false);
        assert.equal(role('computer-chip')?.textContent.trim(), 'Stopped');
    });
    const from4 = calls.length;
    const desktopOpens = () => since(from4).filter(c => c.url === '/api/shell/desktop' && c.method === 'POST');
    click(pane()?.querySelector('[data-action="open"]'));
    for ( let i = 0; i < 100 && desktopOpens().length === 0; i++ ) await tick(20);
    await check('🔴 bundle: Open desktop is the update\'s one action: an ordinary open, no sheet, no update POST, no stop', () => {
        assert.equal(qa('[role="dialog"][data-sheet^="confirm-"]').length, 0, 'no confirmation');
        assert.ok(q('.window[data-app="desktop"]'), 'the Browser window opened');
        assert.ok(desktopOpens().length >= 1, 'the desktop open');
        assert.equal(desktopOpens()[0].body?.computerId, 'c-1');
        assert.equal(desktopOpens()[0].body?.intent, 'open');
        assert.equal(posts(from4).length, 0, 'no update POST from Settings');
        assert.equal(stops(from4).length, 0);
    });
    window.$('.window[data-app="desktop"]').close();
    await settle(6);

    // 5. The update that open started: the next activation reads it as `updating` and watches that job (joins only); a
    //    closed window stops the watch.
    postReplies = [];
    getReply = answer('updating', { percent: 40, stage: 'starting_computer' });
    await reopen();
    await settle(6);
    await check('bundle: the update the open started shows its progress at 40 %', () => {
        assert.equal(role('update-progress')?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'), '40');
        assert.equal(role('update-step')?.textContent, 'Starting the updated computer');
        assert.equal(updateBtn(), null);
    });
    await check('setup: the watch is reading while the window is open', () => assert.ok(gets(from4).length >= 3, `${gets(from4).length} reads`));
    await check('🔴 bundle: the watch reads by joining (POST { computerId, join: true }), so the server advances the running update; it never starts one', () => {
        assert.ok(joins(from4).length >= 3, `${joins(from4).length} joins`);
        assert.ok(joins(from4).every(c => JSON.stringify(c.body) === JSON.stringify({ computerId: 'c-1', join: true }) && c.credentials === 'same-origin'));
        assert.equal(posts(from4).length, 0, 'no start POST from Settings');
    });
    window.$('.window[data-app="settings"]').close();
    await settle(6);
    const closedAt = gets().length;
    await settle(20);
    await check('🔴 bundle: closing Settings stops the update watch (no read after the close)', () => assert.equal(gets().length, closedAt));

    // 6. Failed → Try again asks again without a confirmation.
    progressOf = () => stopped();
    getReply = answer('failed', { reason: 'engine_boot_timeout' });
    await reopen();
    await check('bundle: a failed update shows its card with Try again', () => {
        assert.match(role('update-failed')?.textContent ?? '', /We couldn't finish updating your computer\. Your files stay on your disk\./);
        assert.ok(role('update-failed')?.querySelector('[data-action="update-retry"]'));
    });
    const from6 = calls.length;
    postReplies = [answer('updating', { percent: 20, stage: 'saving_files' })];
    getReply = answer('updating', { percent: 20, stage: 'saving_files' });
    click(role('update-failed')?.querySelector('[data-action="update-retry"]'));
    await settle(6);
    await check('bundle: Try again POSTs once, with no sheet and no stop, and shows the progress', () => {
        assert.equal(posts(from6).length, 1);
        assert.equal(stops(from6).length, 0);
        assert.equal(qa('[role="dialog"][data-sheet^="confirm-"]').length, 0);
        assert.ok(role('update-progress'));
    });
    window.$('.window[data-app="settings"]').close();
    await settle(6);

    await check('bundle: every request this tab made was same-origin, and no page errors', () => {
        assert.deepEqual(calls.filter(c => /^https?:/.test(c.url) && ! c.url.startsWith('https://ezil.local/')), []);
        assert.deepEqual(uncaught, []);
    });
    dom.window.close();
}

for ( const line of results ) console.log(line);
const failed = results.filter(line => line.startsWith('FAIL')).length;
console.log(`\n${passed}/${results.length} Computer update checks passed${bundleRan ? '' : ' (bundle part SKIPPED: no built bundle)'}; ${scanned.length} states scanned`);
process.exit(failed ? 1 : bundleRan ? 0 : 2);
