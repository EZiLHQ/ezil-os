// settings-test.mjs — EZiL-authored. End-to-end harness for the Settings window.
//
// Run:  node shell/ezil/ui/Settings/settings-test.mjs
//       (after shell/build-shell.sh — it tests the BUILT bundle, not the source)
//
// ── Why this exists, in the project's own words ─────────────────────────────
// This repository's documented, repeated failure mode is not wrong code — it
// is right code with wrong COVERAGE. Three verification rounds in a row
// declared success and were wrong: the harness omitted React; then an
// untested entry path; then a soft navigation. Every time the diff was
// correct and the test did not exercise the thing that broke.
//
// So this file does not check that the Settings module exports the right
// symbols. It loads the SHIPPED bundle into a DOM, boots it, and drives the
// window the way a person does — click a tab, click Delete, close the window
// and open it again — asserting the four things that, if they silently
// stopped being true, would leave a user with two broken computers and no way
// to delete either:
//
//   1. `resolve()` actually RETURNS Settings for a realistic boot payload.
//      The round-1 implementation was complete, built cleanly and passed the
//      shell's own smoke test while being filtered out of every real boot,
//      because `SHELL_APPS` (server-side) lists only `desktop`. Nothing
//      caught it. This check is that hole, closed.
//   2. The full-bleed desktop window's control drawer carries a Settings
//      button, positioned before Close and INSIDE the tray's clip — the only
//      way back once `enter_fullpage_mode` has hidden the taskbar.
//   3. Delete closes the desktop window BEFORE `computer.delete` is sent.
//      Asserted on ORDER, observed at the moment the request goes out, not on
//      the end state — the end state looks identical either way, and the
//      difference is whether the user watches their OS die mid-frame.
//   4. Closing Settings and reopening it leaves every button working.
//
// jsdom is not a browser: no layout, no real network, no cross-origin frames.
// This proves construction, wiring and ORDERING. It cannot prove anything
// about pixels — see the report for what still needs a real browser.

import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanCopy } from '../../../../e2e/billing-e2e-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const OS = process.env.EZIL_SHELL_OUT_DIR || path.resolve(here, '../../../../app/public/os');

for ( const f of ['icons.js', 'bundle.min.js', 'bundle.min.css'] ) {
    if ( ! fs.existsSync(path.join(OS, f)) ) {
        console.error(`missing ${path.join(OS, f)} — run shell/build-shell.sh first`);
        process.exit(2);
    }
}

const checks = [];
const push = (name, pass, detail = '') => {
    checks.push({ name, pass: !! pass, detail });
    return !! pass;
};

const dom = new JSDOM(
    `<!doctype html><html><head><style>${fs.readFileSync(`${OS}/bundle.min.css`, 'utf8')}</style></head>
     <body><div class="desktop"></div></body></html>`,
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://ezil.local/os' },
);
const { window } = dom;
const uncaught = [];
window.addEventListener('error', e => uncaught.push(`window error: ${e.message}`));
window.onerror = (m) => uncaught.push(`onerror: ${m}`);
if ( ! window.crypto?.getRandomValues ) {
    window.crypto = {
        getRandomValues: (a) => { for ( let i = 0; i < a.length; i++ ) a[i] = (Math.random() * 256) | 0; return a; },
    };
}

// ── the stubbed server ──────────────────────────────────────────────────────
// Records every request in order, so the DELETE ORDERING check has something
// to compare the DOM against at the exact moment the request leaves.
const calls = [];
let listRows = [];
let progressState = 'RUNNING';
window.fetch = async (url, opts = {}) => {
    const u = String(url);
    const rec = { url: u, method: opts.method ?? 'GET', at: calls.length, domAtCall: {} };
    // Snapshot the DOM AS THE REQUEST GOES OUT. This is the whole delete-order
    // assertion: after the fact, both orderings look the same.
    rec.domAtCall.desktopWindows = window.document.querySelectorAll('.window[data-app="desktop"]').length;
    // 🔴 Same snapshot for Preview/Code — the app-name-selector defect
    // (`DESKTOP_SELECTOR`-only closing) is invisible to a check that only
    // ever counts `data-app="desktop"`. Section 5d below is the regression:
    // it fails if a future edit reintroduces an app-name-keyed selector for
    // the delete/switch close, because these three counts would stop
    // dropping to zero together.
    rec.domAtCall.previewWindows = window.document.querySelectorAll('.window[data-app="preview"]').length;
    rec.domAtCall.codeWindows = window.document.querySelectorAll('.window[data-app="code"]').length;
    calls.push(rec);

    const json = (body, status = 200) => ({
        ok: status < 400, status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    });

    if ( u.includes('/api/trpc/computer.list') ) return json({ result: { data: { json: listRows } } });
    if ( u.includes('/api/trpc/computer.delete') ) {
        const id = JSON.parse(opts.body ?? '{}').json?.id;
        listRows = listRows.filter(c => c.id !== id);
        return json({ result: { data: { json: { id } } } });
    }
    if ( u.includes('/api/trpc/computer.create') ) {
        const row = { id: 'c-new', name: 'New computer', slot: 2, createdAt: new Date().toISOString(), lastOpenedAt: null };
        listRows = [...listRows, row];
        return json({ result: { data: { json: row } } });
    }
    // Round 3: the Computer tab reads the live state of its one computer.
    if ( u.includes('/api/trpc/computer.progress') ) {
        const id = JSON.parse(decodeURIComponent(u.split('input=')[1] ?? '%7B%7D')).json?.computerId;
        return json({ result: { data: { json: { version: 2, computerId: id, operation: 'none', lifecycleState: progressState,
            needsOperator: false, transition: null, milestones: [], hardware: { instanceType: 'm6i.large', source: 'placement' } } } } });
    }
    if ( u === '/api/shell/stop' || u.endsWith('/api/shell/stop') ) {
        rec.body = JSON.parse(opts.body ?? '{}');
        // D6: the chip flips to Stopping… the moment the user confirms — before the server answers.
        rec.chipAtCall = window.document.querySelector('.window[data-app="settings"] [data-role="computer-chip"]')?.textContent.trim();
        progressState = 'STOPPED';
        return json({ ok: true });
    }
    if ( u.includes('/api/trpc/computer.rename') ) {
        const { id, name } = JSON.parse(opts.body ?? '{}').json ?? {};
        listRows = listRows.map(c => (c.id === id ? { ...c, name } : c));
        return json({ result: { data: { json: { id, name } } } });
    }
    // Anything else (the desktop boot poll) fails cleanly — the window still
    // opens and still attaches its drawer, which is what check 2 needs.
    return json({ error: { json: { message: 'stub', data: { code: 'INTERNAL_SERVER_ERROR' } } } }, 500);
};

function evalOrDie (label, code) {
    try {
        window.eval(code);
    } catch ( e ) {
        console.error(`${label} threw: ${e?.stack ?? e}`);
        process.exit(1);
    }
}
evalOrDie('icons.js', fs.readFileSync(`${OS}/icons.js`, 'utf8'));
evalOrDie('bundle.min.js', fs.readFileSync(`${OS}/bundle.min.js`, 'utf8'));

const ezil = window.ezil;
push('bundle exposes window.ezil', typeof ezil === 'object');
ezil.boot();

const $ = window.$;
const doc = window.document;
const tick = (ms = 0) => new Promise(r => window.setTimeout(r, ms));
/** Give the window's own promise chains room to settle. */
const settle = async (n = 12, ms = 25) => { for ( let i = 0; i < n; i++ ) await tick(ms); };
const q = (sel) => doc.querySelector(sel);
const qa = (sel) => Array.from(doc.querySelectorAll(sel));
const click = (el) => el?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));

// ═══════════════════════════════════════════════════════════════════════════
// 1. REACHABILITY — resolve() must return Settings for a REAL boot payload.
// ═══════════════════════════════════════════════════════════════════════════
// This payload is copied from `SHELL_APPS` in
// `app/src/server/shell/boot-payload.ts` verbatim: an explicit, one-element,
// non-empty array. That is the exact input that silently deleted Settings
// from every boot in round 1.
const REAL_PAYLOAD = {
    // No features key: billing's default-off contract preserves these six
    // tabs. billing-test.mjs pairs this with an enabled, seven-tab boot.
    // `toShellBootUser`'s shape. `<b>` in the name proves the Account tab
    // escapes it rather than rendering markup a user put in their profile.
    user: {
        id: '11111111-2222-3333-4444-555555555555',
        email: 'ada@example.com',
        name: 'Ada <b>Lovelace</b>',
        provider: 'google',
        createdAt: '2026-10-01T18:30:00.000Z',
    },
    apps: [{ id: 'desktop', name: 'Linux Desktop', icon: 'desktop', kind: 'desktop' }],
    computer: { id: 'c-1', name: 'My computer', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null, isNew: false },
    desktopState: {},
};
const resolved = ezil.registry.resolve(REAL_PAYLOAD);
const resolvedIds = resolved.map(a => a.id);
push('resolve() keeps Settings when the server lists only "desktop"',
    resolvedIds.includes('settings'), JSON.stringify(resolvedIds));
push('resolve() still opens the desktop first (boot.js uses apps[0])',
    resolvedIds[0] === 'desktop', resolvedIds[0]);
push('resolve() keeps Preview registered', resolvedIds.includes('preview'));
push('resolve() still hides a HOSTED app the server did not list',
    ezil.registry.resolve({ apps: [] }).map(a => a.id).includes('desktop') === false,
    JSON.stringify(ezil.registry.resolve({ apps: [] }).map(a => a.id)));
push('Settings is pinned to the taskbar',
    resolved.find(a => a.id === 'settings')?.pinned === true);

const ctx = { payload: REAL_PAYLOAD, computer: REAL_PAYLOAD.computer, desktopState: {} };

// ═══════════════════════════════════════════════════════════════════════════
// 2. THE DRAWER BUTTON — the only way back once the taskbar is hidden.
// ═══════════════════════════════════════════════════════════════════════════
await ezil.registry.launch('desktop', ctx);
await settle(4);

const drawer = q('.window[data-app="desktop"] .dashboard-app-drawer');
push('desktop window opened with a control drawer', !! drawer);
const settingsBtn = drawer?.querySelector('.dashboard-app-drawer-settings');
push('🔴 control drawer carries a Settings button', !! settingsBtn);
push('drawer Settings button is labelled for assistive tech',
    settingsBtn?.getAttribute('aria-label') === 'Settings' && settingsBtn?.title === 'Settings');

const btns = Array.from(drawer?.querySelectorAll('.dashboard-app-drawer-btn') ?? []);
const iSettings = btns.findIndex(b => b.classList.contains('dashboard-app-drawer-settings'));
const iClose = btns.findIndex(b => b.classList.contains('dashboard-app-drawer-close'));
push('Settings button sits BEFORE Close, as the actions contract says',
    iSettings >= 0 && iClose >= 0 && iSettings < iClose, `settings@${iSettings} close@${iClose}`);
push('🔴 tray is widened for a third button (or it lands outside overflow:hidden)',
    drawer?.classList.contains('ezil-has-settings-action'));

// Idempotence: relaunching (the "already open, just refocus" path) must not
// add a second button.
await ezil.registry.launch('desktop', ctx);
await settle(2);
push('re-launching the desktop does not duplicate the button',
    (q('.window[data-app="desktop"]')?.querySelectorAll('.dashboard-app-drawer-settings').length ?? 0) === 1);

// ═══════════════════════════════════════════════════════════════════════════
// 3. THE WINDOW ITSELF — opened by the drawer button, as a trapped user would.
// ═══════════════════════════════════════════════════════════════════════════
listRows = [{ id: 'c-1', name: 'My computer', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null }];
click(settingsBtn);
await settle();

const win = q('.window[data-app="settings"]');
push('🔴 clicking the drawer button opens Settings', !! win);
push('Settings window keeps its own head (not full-page chrome)',
    !! win?.querySelector('.window-head'));
push('exactly one Settings window (single_instance)',
    qa('.window[data-app="settings"]').length === 1);

const tabIds = qa('.window[data-app="settings"] .ezil-settings-tab').map(t => t.getAttribute('data-tab'));
// 🔴 The COUNT and the ORDER are both pinned, and both are load-bearing. The
// count is what caught the Dashboard's six tabs coming back; the order is what
// the sidebar renders and what the first-tab default resolves to. `system`
// joined between `computers` and `appearance` — it answers "what is this
// window linked to, and how is that link doing", which belongs next to the
// machine list rather than next to the theme picker.
// `account` joined at the top: EZiL's own profile + Sign out tab
// (`tabs/account.js`), not upstream's Dashboard account page — the Dashboard
// check below still refuses the rest of that set.
push('seven authored tabs', tabIds.length === 7, JSON.stringify(tabIds));
push('tabs are Account / Usage / Computers / System / Appearance / About / Troubleshoot',
    JSON.stringify(tabIds) === JSON.stringify(['account', 'usage', 'computers', 'system', 'appearance', 'about', 'troubleshoot']),
    JSON.stringify(tabIds));
push('no upstream Dashboard tab survived',
    ! tabIds.some(id => ['home', 'apps', 'files', 'security'].includes(id)));
push('Settings opens on Account',
    q('.window[data-app="settings"] .ezil-settings-pane[data-pane="account"]')?.classList.contains('active'));
push('flag-off Settings still loads Computers without requesting billing',
    calls.some(c => c.url.includes('/api/trpc/computer.list'))
    && ! calls.some(c => c.url.includes('/api/trpc/billing.')));
click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="computers"]'));
await settle();

// ── Computer tab (round 3: ONE computer, no slots) ─────────────────────────
// Plan §6.1 / D6: the slot list and every "New computer" control are gone. The
// pane shows "Your computer" with its state, and a manage row (Rename/Delete).
const pane = q('.window[data-app="settings"] [data-pane="computers"]');
const rows = qa('.window[data-app="settings"] .ezil-settings-row');
push('one computer, no slots: a single manage row for the one computer', rows.length === 1, `${rows.length} rows`);
push('🔴 no slot UI anywhere: no slot numbers, no empty slot, no create control',
    ! pane?.querySelector('[data-slot], .ezil-settings-row-empty, .ezil-settings-row-slot, [data-action="create"]')
    && ! /New computer|Empty slot|Up to 2 computers/i.test(pane?.textContent ?? ''), (pane?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 160));
push('the pane is headed "Your computer" for the session computer',
    pane?.querySelector('[data-role="your-computer"] h3')?.textContent.trim() === 'Your computer'
    && pane?.querySelector('[data-role="your-computer"]')?.getAttribute('data-id') === 'c-1');
push('the server state drives the chip (Running) and Open/Stop are offered',
    pane?.querySelector('[data-role="computer-chip"]')?.textContent.trim() === 'Running'
    && !! pane?.querySelector('[data-action="open"]') && !! pane?.querySelector('[data-action="stop"]'));
push('Rename and Delete are present on the manage row',
    !! rows[0]?.querySelector('[data-action="rename"]') && !! rows[0]?.querySelector('[data-action="delete"]'));

// Rename round-trip.
click(rows[0]?.querySelector('[data-action="rename"]'));
await settle(4);
const input = q('.window[data-app="settings"] [data-role="rename-input"]');
push('Rename opens an inline input pre-filled with the name', input?.value === 'My computer');
if ( input ) {
    input.value = 'Renamed box';
    input.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}
await settle();
push('Rename persists and re-renders',
    q('.window[data-app="settings"] .ezil-settings-row')?.textContent.includes('Renamed box'),
    listRows[0]?.name);
push('no computer.create request was ever made from the Computer tab',
    ! calls.some(c => c.url.includes('computer.create')));

// 🔴 BY NAME, NOT BY INDEX. These were `…ezil-settings-tab')[1]` and friends,
// which silently pointed at the wrong tab the moment one was added — every
// pane assertion below then failed for a reason that had nothing to do with
// panes. The sidebar already stamps `data-tab` with the tab's own id, so
// selecting by it says what it means and cannot shift.
const clickTab = (id) => {
    const el = q(`.window[data-app="settings"] .ezil-settings-tab[data-tab="${id}"]`);
    if ( ! el ) throw new Error(`no settings tab named "${id}"`);
    click(el);
};

// ── System tab ─────────────────────────────────────────────────────────────
// Answers the two things Settings could not: what this window is linked to,
// and how that link is doing. The rule the whole tab rests on is that every
// field is MEASURED or ABSENT — a monitor that invents a number is worse than
// no monitor, because it is believed.
clickTab('system');
await settle(4);
{
    const pane = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="system"]');
    push('System pane becomes active', !! pane && pane.classList.contains('active'));

    const host = q('.window[data-app="settings"] .ezil-settings-system');
    const text = host?.textContent ?? '';
    if ( process.env.EZIL_DEBUG_SYSTEM ) {
        console.log('DEBUG host exists:', !!host, 'innerHTML length:', host?.innerHTML?.length ?? -1);
        console.log('DEBUG html head:', (host?.innerHTML ?? '').slice(0, 300));
    }
    push('System tab names the computer this session is linked to',
        text.includes('My computer'), text.slice(0, 140));
    push('…and reports the desktop screen and the stream as separate things',
        /Desktop screen/i.test(text) && /Stream/i.test(text));

    // 🔴 With no desktop window open there is nothing to measure, and the tab
    // must SAY so rather than render zeros. "0 fps" and "not measured" are
    // different claims.
    // 🔴 The property, not one particular sentence. With nothing measured yet
    // the tab must EXPLAIN that — "no stream to measure" when the desktop is
    // closed, "waiting for the first measurement" when it is open but has not
    // reported — and must not render a zero. "0 fps" and "not measured" are
    // different claims, and only one of them is true here.
    push('🔴 before any measurement it explains itself instead of showing zeros',
        /(no stream to measure|waiting for the first measurement|stopped reporting)/i.test(text)
        && ! /\b0 fps\b/.test(text) && ! /\b0 kbit\/s\b/.test(text),
        text.replace(/\s+/g, ' ').slice(-170));
    push('🔴 an unknown value renders as an em dash, never as 0',
        text.includes('—'));
}

// ── Appearance tab ─────────────────────────────────────────────────────────
// A signed-in page: the payload names the account whose keys are used.
window.localStorage.setItem('ezil-os:settings.accent', '"amber"'); // a pre-round-3 shared key, migrated once
window.__EZIL_BOOT__ = REAL_PAYLOAD;
clickTab('appearance');
await settle(4);
push('Appearance pane becomes active',
    q('.window[data-app="settings"] .ezil-settings-pane[data-pane="appearance"]')?.classList.contains('active'));
push('Computers pane deactivates',
    ! q('.window[data-app="settings"] .ezil-settings-pane[data-pane="computers"]')?.classList.contains('active'));
const swatches = qa('.window[data-app="settings"] .ezil-settings-swatch');
push('wallpaper + accent swatches rendered', swatches.length >= 8, `${swatches.length} swatches`);
const wallpaperSwatch = qa('.window[data-app="settings"] [data-wallpaper]')[2];
click(wallpaperSwatch);
await settle(4);
push('picking a wallpaper applies it to the desktop root',
    (q('.desktop')?.style.background ?? '') !== '', q('.desktop')?.style.background?.slice(0, 40));
push('picking a wallpaper persists to localStorage (no server call)',
    JSON.stringify(window.localStorage).includes(wallpaperSwatch?.getAttribute('data-wallpaper')));
push('the old shared accent key was moved to this account once (Amber shows as chosen)',
    q('.window[data-app="settings"] [data-accent].active')?.getAttribute('data-accent') === 'amber'
    && window.localStorage.getItem('ezil-os:settings.accent') === null);
const accentSwatch = qa('.window[data-app="settings"] [data-accent]')[1];
click(accentSwatch);
await settle(4);
push('picking an accent writes the theme tokens',
    doc.documentElement.style.getPropertyValue('--select-hue') !== '',
    doc.documentElement.style.getPropertyValue('--select-hue'));
// Round 3 (§6.7): the exact token values, not just "non-empty" (A5).
push('🔴 Violet sets --ezil-accent and a contrast-safe text colour on <html>',
    accentSwatch?.getAttribute('data-accent') === 'violet'
    && doc.documentElement.style.getPropertyValue('--ezil-accent') === '#7c3bed'
    && doc.documentElement.style.getPropertyValue('--ezil-accent-contrast') === '#ffffff',
    `${doc.documentElement.style.getPropertyValue('--ezil-accent')} / ${doc.documentElement.style.getPropertyValue('--ezil-accent-contrast')}`);
push('appearance is saved per account on this browser, and the pane says so',
    window.localStorage.getItem(`ezil-os:settings.${REAL_PAYLOAD.user.id}.accent`) === '"violet"'
    && window.localStorage.getItem('ezil-os:settings.accent') === null
    && /Saved on this browser\./.test(q('.window[data-app="settings"] [data-pane="appearance"]')?.textContent ?? ''),
    JSON.stringify(Object.keys(window.localStorage)));
delete window.__EZIL_BOOT__;

// ── Account tab — the one place to sign out ───────────────────────────────
{
    const tabs = qa('.window[data-app="settings"] .ezil-settings-tab').map(t => t.getAttribute('data-tab'));
    push('Account is the first item in the Settings sidebar', tabs[0] === 'account', tabs.join(','));
    clickTab('account');
    await settle(4);
    const pane = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="account"]');
    push('Account pane becomes active', pane?.classList.contains('active'));
    const text = pane?.textContent ?? '';
    push('Account shows the signed-in name and email',
        q('[data-role="account-name"]')?.textContent === 'Ada <b>Lovelace</b>'
        && q('[data-role="account-email"]')?.textContent === 'ada@example.com');
    push('🔴 a name with markup is shown as text, never rendered',
        ! pane?.querySelector('.ezil-account-name b'));
    push('Account shows initials and the account id',
        q('.ezil-account-avatar')?.textContent === 'AL'
        && text.includes(REAL_PAYLOAD.user.id));
    // 🔴 The session cannot say reliably HOW the user signed in (the payload
    // here says google; live it said "email and password" after a Google
    // sign-in). No provider claim of any kind is shown.
    push('🔴 Account makes no sign-in-method claim',
        ! /signed in with|sign-in method|email and password|google|github|microsoft/i.test(text)
        && ! pane?.querySelector('.ezil-account-provider'), text.match(/signed in with[^.]*|sign-in method/i)?.[0]);
    push('Account shows when the account was created', /Member since/.test(text) && /2026/.test(text));

    // jsdom does not implement form submission; capture it instead.
    const submitted = [];
    window.HTMLFormElement.prototype.submit = function () {
        submitted.push({ method: this.method, action: this.getAttribute('action'), inBody: doc.body.contains(this) });
    };
    const button = pane?.querySelector('[data-action="sign-out"]');
    push('Account has a Sign out button', button?.textContent === 'Sign out');
    click(button);
    await settle(2);
    push('🔴 Sign out submits a same-origin POST to /auth/signout (a document load)',
        submitted.length === 1 && submitted[0].method === 'post' && submitted[0].action === '/auth/signout'
        && submitted[0].inBody, JSON.stringify(submitted));
    push('…and the button cannot be pressed twice while the page unloads',
        button?.disabled === true);
}

// ── About tab (AGPL §13) ───────────────────────────────────────────────────
clickTab('about');
await settle(4);
const about = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="about"]');
push('About pane becomes active', about?.classList.contains('active'));
const aboutText = about?.textContent ?? '';
push('🔴 About names the licence (AGPL §13)',
    /Affero General\s+Public License/i.test(aboutText) && /AGPL-3\.0/.test(aboutText));
push('🔴 About states the network-use source entitlement (the §13 obligation)',
    /over a\s+network/i.test(aboutText) && /source code/i.test(aboutText));
push('🔴 About offers a way to actually GET the source',
    !! about?.querySelector('a[href^="mailto:"]'));
push('About links the upstream project',
    !! about?.querySelector('a[href*="github.com/HeyPuter/puter"]'));
push('About carries the required Puter trademark sentence',
    /not endorsed by Puter Technologies Inc/.test(aboutText));
push('About shows a version', /Shell version\s*\S/.test(aboutText));

// ── Troubleshoot tab (restart) ───────────────────────────────────────────────
// `window.__EZIL_BOOT__` is never set anywhere above this point in this file
// (`ezil.boot()` ran with none at line ~135; every window since was opened by
// calling `registry.launch(id, ctx)` directly with an explicit `ctx`, which is
// NOT the same thing `session.payload()` reads). So `session.restartEndpoint()`
// is null here for the same reason `desktop-window.js`'s own `focus_endpoint`
// would be: no boot payload published a `restart` key, because none exists yet.
// This is the exact "route not shipped" case the tab must degrade through
// honestly, not a test artefact.
clickTab('troubleshoot');
await settle(4);
const troubleshoot = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]');
push('Troubleshoot pane becomes active', troubleshoot?.classList.contains('active'));
// 🔴 App-code lane A2 (2026-10-30): "Restart desktop" is gone from Troubleshoot —
// heading, copy, button and its handler. Each negative is paired with a positive
// control on the SAME pane, so an empty or unrendered pane cannot pass them.
{
    const text = troubleshoot?.textContent ?? '';
    push('🔴 Troubleshoot no longer offers "Restart desktop" (no text, no [data-action="restart"])',
        ! /Restart desktop/i.test(text) && ! troubleshoot?.querySelector('[data-action="restart"]')
        && ! /Restart this desktop/i.test(text),
        JSON.stringify([...(troubleshoot?.querySelectorAll('[data-action]') ?? [])].map(b => b.dataset.action)));
    push('…positive control: the same pane still renders "Restart computer" and its button',
        /Restart computer/.test(text) && !! troubleshoot?.querySelector('[data-action="restart-computer"]'));
}
let restartBtn = troubleshoot?.querySelector('[data-action="restart-computer"]');
push('🔴 Restart computer is DISABLED when the server has not published the route',
    !! restartBtn?.disabled, `disabled=${restartBtn?.disabled}`);
push('🔴 …and says so honestly, rather than staying silent or guessing a URL',
    /available in this deployment/i.test(troubleshoot?.textContent ?? ''));
push('the tab explains the workspace is not touched',
    /files.*(?:not|are not|aren.t) touched|storage.*not touched/i.test(troubleshoot?.textContent ?? ''));

// Now the OTHER direction: a deployment that HAS published the route. Setting
// `window.__EZIL_BOOT__` is exactly what a real page does before this bundle's
// first line runs; here it is done mid-run to prove the tab reads it LIVE
// (every render, not a value snapshotted at window-open) — the same shape of
// proof `preview-focus-test.mjs` uses for `endpoints.focus`.
window.__EZIL_BOOT__ = { user: { id: 'u-test' }, desktopState: { endpoints: { restart: '/api/shell/restart' } } };
clickTab('about'); // away…
await settle(2);
clickTab('troubleshoot'); // …and back, re-triggering onActivate
await settle(4);
restartBtn = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"] [data-action="restart-computer"]');
push('🔴 …and flips to ENABLED the moment the route is published — no code change, live feature-detection',
    restartBtn && ! restartBtn.disabled, `disabled=${restartBtn?.disabled}`);
push('…and even with the route published there is still no Restart desktop control',
    ! q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"] [data-action="restart"]')
    && ! /Restart desktop/i.test(q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]')?.textContent ?? ''));
{
    // Round 5 (D6): BANNED_COPY is clean on the rendered Troubleshoot pane, not only its constants.
    const text = (q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]')?.textContent ?? '').replace(/\s+/g, ' ');
    const banned = scanCopy(text);
    push('D6: the rendered Troubleshoot pane passes scanCopy', text.length > 200 && banned.length === 0, banned.join(', ') || `${text.length} chars`);
}
// Nothing in Troubleshoot announces a desktop restart any more. The Code and
// Browser windows keep their `ezil:desktop-restarted` listeners (code-test.mjs
// section 5b proves Code's still re-mints on a direct dispatch); this records
// every such event for the rest of this file, which must stay empty.
const restartEvents = [];
window.addEventListener('ezil:desktop-restarted', e => restartEvents.push(e.detail));
// ── Troubleshoot: Restart computer (round 3, plan §6.6) ──────────────────────
// The one restart Troubleshoot offers: stop + start on the same configuration,
// followed through the server's transition. Distinct error codes get distinct
// sentences (never collapsed into "could not be confirmed").
{
    const ts = () => q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]');
    push('Troubleshoot offers Restart computer with its own description, and only that restart',
        ! ts()?.querySelector('[data-action="restart"]') && !! ts()?.querySelector('[data-action="restart-computer"]')
        && ! /Restarts the desktop and its apps/.test(ts()?.textContent ?? '')
        && /Stops your computer and starts it again\. Files stay\. 1–4 minutes\./.test(ts()?.textContent ?? ''));
    const realFetch = window.fetch;
    const bodies = [];
    let answer = { ok: false, errorCode: 'restart_busy', reason: 'busy' }, transition = null;
    window.fetch = async (url, opts = {}) => {
        const u = String(url);
        if ( u.includes('/api/shell/restart') ) {
            bodies.push(JSON.parse(opts.body ?? '{}'));
            return { ok: true, status: 200, json: async () => answer, text: async () => JSON.stringify(answer) };
        }
        if ( u.includes('/api/trpc/computer.progress') ) {
            return { ok: true, status: 200, json: async () => ({ result: { data: { json: { version: 2, operation: 'none', lifecycleState: 'RUNNING', transition } } } }) };
        }
        return realFetch(url, opts);
    };
    const restartComputer = async () => {
        click(ts()?.querySelector('[data-action="restart-computer"]'));
        await settle(2);
        const sheet = q('[role="dialog"][data-sheet="confirm-restart-computer"]');
        restartSheets.push(!! sheet && q('.window-alert-message') === null && sheet.querySelector('[data-action="confirm"]')?.textContent.trim() === 'Restart computer');
        click(sheet?.querySelector('[data-action="confirm"]'));
        await settle(6);
    };
    const restartSheets = [];
    await restartComputer();
    push('Restart computer confirms in the sheet frame (not the legacy alert)', restartSheets.length === 1 && restartSheets[0]);
    push('Restart computer confirms, then POSTs scope "computer" with a request id',
        bodies.length === 1 && bodies[0].scope === 'computer' && /^[A-Za-z0-9_-]{8,64}$/.test(bodies[0].requestId ?? '') && !! bodies[0].computerId,
        JSON.stringify(bodies));
    push('🔴 a busy refusal shows its own reason', /starting, stopping or switching/.test(ts()?.querySelector('[data-role="restart-computer-status"]')?.textContent ?? ''));
    answer = { ok: false, errorCode: 'restart_not_running', reason: 'not_running' };
    await restartComputer();
    push('🔴 …and "not running" a different one', /isn.t running/.test(ts()?.querySelector('[data-role="restart-computer-status"]')?.textContent ?? ''));
    {
        // Staging: the server refuses before any stop when the computer is on an older image. The pane points to the
        // Computer tab's update and announces no transition; the computer keeps running and nothing navigates.
        const transitions = [];
        const onTransition = e => transitions.push(e.detail);
        window.addEventListener('ezil:computer-transition', onTransition);
        answer = { ok: false, errorCode: 'restart_update_required', reason: 'update_required' };
        await restartComputer();
        window.removeEventListener('ezil:computer-transition', onTransition);
        const status = ts()?.querySelector('[data-role="restart-computer-status"]');
        push('🔴 …and "update required" points to the Computer tab\'s update, with no transition announced',
            /needs an update before it can restart/.test(status?.textContent ?? '') && /Computer tab/.test(status?.textContent ?? '')
            && status?.classList.contains('ezil-settings-error') && transitions.length === 0
            && ! ts()?.querySelector('[data-action="restart-computer"]')?.disabled
            && q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]')?.classList.contains('active'),
            JSON.stringify({ text: status?.textContent, transitions }));
    }
    answer = { ok: true, transitionId: 'tr-1', path: 'restart', size: 'std-2' };
    transition = { transitionId: 'tr-1', kind: 'restart', current: 'std-2', target: 'std-2', phase: 'stopping', reason: null, revertAvailable: false };
    await restartComputer();
    push('an accepted restart shows the in-progress state and disables Restart computer',
        /Restarting your computer/.test(ts()?.textContent ?? '') && ts()?.querySelector('[data-action="restart-computer"]')?.disabled);
    transition = { ...transition, phase: 'done' };
    await settle(95, 40);
    push('the server\'s done transition shows the result', /Your computer restarted/.test(ts()?.textContent ?? ''), ts()?.querySelector('[data-role="restart-computer-status"]')?.textContent);
    push('🔴 Restart computer only ever posts scope "computer" and announces no desktop restart',
        bodies.length === 4 && bodies.every(b => b.scope === 'computer') && restartEvents.length === 0,
        JSON.stringify({ scopes: bodies.map(b => b.scope), restartEvents }));
    window.fetch = realFetch;
}
// ── Troubleshoot tab (diagnostic log) ────────────────────────────────────────
// `shell/ezil/log.js` has kept a 200-entry ring of every debug/info/warn/error
// call since it was written, explicitly so a support conversation would not
// depend on the user having had devtools open — and its own header said
// "nothing yet reads" it. These checks are the reader, and the thing they
// actually have to prove is not that a button exists: it is that what the
// button hands the user has been through the redactor, because the ring holds
// RAW console arguments and this is an export path.
//
// The probe is a real code path, not a stub: `registry.launch()` on an unknown
// id writes the id verbatim into the log ring (`no such app: <id>`) AND raises
// a `contract_violation` capture carrying it as `detail`. Handing it a URL
// with a query token therefore seeds BOTH halves of the report with something
// that must not survive.
const LEAKY_ID = 'https://evil.example/steal?tok=SECRET123';
push('probe: launching an unknown app id returns null (the seeding path is real)',
    (await ezil.registry.launch(LEAKY_ID)) === null);
await settle(2);

// Re-render the pane so the counts and the button's enabled state are current.
clickTab('about');
await settle(2);
clickTab('troubleshoot');
await settle(4);

const ts = () => q('.window[data-app="settings"] .ezil-settings-pane[data-pane="troubleshoot"]');
const copyBtn = ts()?.querySelector('[data-action="copy-diagnostics"]');
push('🔴 Troubleshoot offers a way OUT of the log ring buffer at all',
    !! copyBtn, `button=${!! copyBtn}`);
push('…and it is enabled once anything has been recorded',
    copyBtn && ! copyBtn.disabled, `disabled=${copyBtn?.disabled}`);
push('the pane tells the user what the log does and does not carry',
    /replaced before it is copied|not carry your files/i.test(ts()?.textContent ?? ''));

// jsdom has neither `navigator.clipboard` nor `document.execCommand`, which is
// the same state a real browser presents on a non-secure origin or a denied
// permission. The tab must then say so and show the text, NOT claim "Copied".
click(copyBtn);
await settle(6);
const area = ts()?.querySelector('[data-role="diagnostic-text"]');
push('🔴 a clipboard write the page could not make is reported honestly, not as success',
    !! area && ! /^\s*Copied\./m.test(ts()?.textContent ?? ''), `textarea=${!! area}`);
const report = area?.value ?? '';
push('the report has both halves — the console ring AND the recorded events',
    /-- console \(\d+\) --/.test(report) && /-- events \(\d+\) --/.test(report), report.slice(0, 80));
push('the console ring actually reached it (the probe line is there)',
    /no such app/.test(report));
push('the recorded events actually reached it (the probe capture is there)',
    /contract_violation .*ezil-os:apps\/registry#launch .*unknown_app/.test(report));
push('the earlier failed restart is in it too — the api_failure this pane itself raised',
    /api_failure .*ezil-os:settings\/troubleshoot#restart/.test(report));
push('🔴 THE GUARANTEE: neither the URL nor its query token survived into the copied text',
    ! report.includes('evil.example') && ! report.includes('SECRET123'),
    report.includes('evil.example') ? 'LEAKED host' : (report.includes('SECRET123') ? 'LEAKED token' : 'clean'));
push('…and the redaction placeholder is what took its place, so the line is still readable',
    /<url>|<opaque>/.test(report));

delete window.__EZIL_BOOT__;

// ═══════════════════════════════════════════════════════════════════════════
// 4. CLOSE AND REOPEN — the second-open regression (dead buttons).
// ═══════════════════════════════════════════════════════════════════════════
$('.window[data-app="settings"]').close();
await settle();
push('Settings closes', ! q('.window[data-app="settings"]'));

await ezil.registry.launch('settings', ctx);
await settle();
const win2 = q('.window[data-app="settings"]');
push('Settings reopens', !! win2);
push('reopened Settings returns to Account', !!win2?.querySelector('[data-pane="account"].active'));
click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="computers"]'));
await settle();
push('reopened Settings still renders the one computer (no slot rows)',
    qa('.window[data-app="settings"] .ezil-settings-row').length === 1
    && ! q('.window[data-app="settings"] [data-slot]'));
push('reopened Settings does not carry stale edit state',
    ! q('.window[data-app="settings"] [data-role="rename-input"]'));

const callsBeforeRebind = calls.length;
const rowsAfterReopen = qa('.window[data-app="settings"] .ezil-settings-row');
click(rowsAfterReopen[0]?.querySelector('[data-action="rename"]'));
await settle(4);
push('🔴 buttons still work on the SECOND open (delegated handlers rebound)',
    !! q('.window[data-app="settings"] [data-role="rename-input"]'));
click(q('.window[data-app="settings"] [data-action="cancel-rename"]'));
await settle(4);
push('Cancel leaves the row readable again',
    ! q('.window[data-app="settings"] [data-role="rename-input"]')
    && qa('.window[data-app="settings"] .ezil-settings-row').length === 1,
    `${calls.length - callsBeforeRebind} extra server calls`);

// ═══════════════════════════════════════════════════════════════════════════
// 5. 🔴 DELETE CLOSES THE CONTAINER WINDOWS FIRST.
// ═══════════════════════════════════════════════════════════════════════════
// The desktop window opened in section 2 is still streaming computer c-1.
push('a desktop window is open before the delete', qa('.window[data-app="desktop"]').length === 1);

const deleteRow = qa('.window[data-app="settings"] .ezil-settings-row')
    .find(r => r.getAttribute('data-id') === 'c-1');
click(deleteRow?.querySelector('[data-action="delete"]'));
await settle(6);

// The confirmation must be a real dialog, not a silent delete.
const alertEl = q('.window-alert-message') ?? q('.window[data-is-alert] .window-body') ?? q('.window-alert');
push('🔴 Delete asks for confirmation first', !! alertEl);
const alertText = (q('.window-alert-message')?.textContent ?? doc.body.textContent) || '';
push('confirmation uses the shared delete-copy (names the computer)',
    alertText.includes('Renamed box'), alertText.slice(0, 90).replace(/\s+/g, ' '));

const deleteCallsBefore = calls.filter(c => c.url.includes('computer.delete')).length;
push('nothing was deleted before the user confirmed', deleteCallsBefore === 0);

// Confirm.
const confirmBtn = qa('.window .button, .window button').find(b => /delete/i.test(b.textContent ?? '')
    && b.closest('.window')?.querySelector('.window-alert-message'));
push('the confirm button is present', !! confirmBtn, confirmBtn?.textContent?.trim());
click(confirmBtn);
await settle(30, 40);

const deleteCall = calls.find(c => c.url.includes('computer.delete'));
push('computer.delete was sent after confirming', !! deleteCall);
push('🔴 THE GUARANTEE: no desktop window was still mounted when computer.delete went out',
    deleteCall?.domAtCall.desktopWindows === 0,
    `${deleteCall?.domAtCall.desktopWindows} desktop window(s) at request time`);
push('🔴 the desktop window is gone from the document', qa('.window[data-app="desktop"]').length === 0);
push('the deleted computer is gone, and no create control replaces it',
    !! q('.window[data-app="settings"] [data-role="no-computer"]')
    && ! q('.window[data-app="settings"] [data-action="create"]')
    && ! qa('.window[data-app="settings"] .ezil-settings-row').some(r => r.getAttribute('data-id') === 'c-1'));

// ═══════════════════════════════════════════════════════════════════════════
// 5b. …BUT IT MUST NOT CLOSE A DESKTOP IT DID NOT HAVE TO.
// ═══════════════════════════════════════════════════════════════════════════
// Without this, "always close everything" would pass section 5 — and would be
// a different bug: deleting the computer you are not using would kill the one
// you are. The rule is "close unless positively known to be someone else's".
async function reopenSettings () {
    if ( q('.window[data-app="settings"]') ) { $('.window[data-app="settings"]').close(); await settle(6); }
    await ezil.registry.launch('settings', ctx);
    await settle(8);
}
async function confirmTheDialog () {
    const b = qa('.window .button, .window button').find(x => /delete/i.test(x.textContent ?? '')
        && x.closest('.window')?.querySelector('.window-alert-message'));
    click(b);
    await settle(30, 40);
    return !! b;
}

const A = { id: 'c-a', name: 'Alpha', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null };
const B = { id: 'c-b', name: 'Beta', slot: 2, createdAt: new Date().toISOString(), lastOpenedAt: null };
listRows = [A, B];
await ezil.registry.launch('desktop', { ...ctx, computer: A });
await settle(6);
push('a desktop streaming c-a is open', q(`.window[data-app="desktop"][data-ezil-computer-id="c-a"]`) !== null);

await reopenSettings();
const rowB = qa('.window[data-app="settings"] .ezil-settings-row').find(r => r.getAttribute('data-id') === 'c-b');
push('Alpha is "Your computer"; Beta is a read-only older computer with Delete only',
    qa('.window[data-app="settings"] [data-role="your-computer"]')[0]?.getAttribute('data-id') === 'c-a'
    && rowB?.getAttribute('data-role') === 'older-computer'
    && [...(rowB?.querySelectorAll('button') ?? [])].map(b => b.dataset.action).join() === 'delete');
click(rowB?.querySelector('[data-action="delete"]'));
await settle(6);
await confirmTheDialog();
const delB = calls.filter(c => c.url.includes('computer.delete')).pop();
push('deleting the OTHER computer still deletes it', delB?.url.includes('computer.delete') && listRows.length === 1);
push('🔴 …and does NOT close the unrelated desktop window',
    delB?.domAtCall.desktopWindows === 1 && qa('.window[data-app="desktop"]').length === 1,
    `${delB?.domAtCall.desktopWindows} at request time, ${qa('.window[data-app="desktop"]').length} now`);

// ═══════════════════════════════════════════════════════════════════════════
// 5c. UNKNOWN OWNERSHIP MUST FAIL SAFE — the exact round-1 failure mode.
// ═══════════════════════════════════════════════════════════════════════════
// Strip the stamp to simulate a desktop window whose computer cannot be
// determined (a rehydrate boot with no inlined payload, a window opened
// outside `launch`). The old code read a module variable, found it empty, and
// skipped the close entirely. The new rule must close anyway.
q('.window[data-app="desktop"]')?.removeAttribute('data-ezil-computer-id');
push('the open desktop no longer says whose it is',
    ! q('.window[data-app="desktop"]')?.hasAttribute('data-ezil-computer-id'));

await reopenSettings();
const rowA = qa('.window[data-app="settings"] .ezil-settings-row').find(r => r.getAttribute('data-id') === 'c-a');
click(rowA?.querySelector('[data-action="delete"]'));
await settle(6);
await confirmTheDialog();
const delA = calls.filter(c => c.url.includes('computer.delete')).pop();
push('🔴 an un-attributable desktop is closed BEFORE delete (fails safe)',
    delA?.domAtCall.desktopWindows === 0 && qa('.window[data-app="desktop"]').length === 0,
    `${delA?.domAtCall.desktopWindows} at request time`);

// ═══════════════════════════════════════════════════════════════════════════
// 5d. 🔴 THE REGRESSION: DELETE MUST CLOSE PREVIEW AND CODE TOO, NOT JUST
//     THE DESKTOP. This is the exact defect `DESKTOP_SELECTOR`-only closing
//     shipped: Preview/Code are container windows on the same sandbox as the
//     desktop, but a different `data-app`, so an app-name-keyed selector
//     misses them by construction. If `closeSandboxWindows()` in
//     `tabs/computers.js` ever regresses to matching on `data-app` again,
//     THIS is the check that catches it — desktopWindows would still drop to
//     0 while previewWindows/codeWindows do not.
// ═══════════════════════════════════════════════════════════════════════════
const C = { id: 'c-c', name: 'Gamma', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null };
listRows = [C];
await ezil.registry.launch('desktop', { ...ctx, computer: C });
await settle(6);
await ezil.registry.launch('preview', { ...ctx, computer: C });
await settle(6);
await ezil.registry.launch('code', { ...ctx, computer: C });
await settle(6);

push('desktop + preview + code are all open, all stamped for c-c',
    q('.window[data-app="desktop"][data-ezil-computer-id="c-c"]') !== null
    && q('.window[data-app="preview"][data-ezil-computer-id="c-c"]') !== null
    && q('.window[data-app="code"][data-ezil-computer-id="c-c"]') !== null);

await reopenSettings();
const rowC = qa('.window[data-app="settings"] .ezil-settings-row').find(r => r.getAttribute('data-id') === 'c-c');
click(rowC?.querySelector('[data-action="delete"]'));
await settle(6);
await confirmTheDialog();
const delC = calls.filter(c => c.url.includes('computer.delete')).pop();
push('🔴 THE REGRESSION CHECK: desktop, preview AND code were all closed BEFORE computer.delete went out',
    delC?.domAtCall.desktopWindows === 0 && delC?.domAtCall.previewWindows === 0 && delC?.domAtCall.codeWindows === 0,
    `desktop=${delC?.domAtCall.desktopWindows} preview=${delC?.domAtCall.previewWindows} code=${delC?.domAtCall.codeWindows} at request time`);
push('all three are gone from the document afterwards',
    qa('.window[data-app="desktop"]').length === 0
    && qa('.window[data-app="preview"]').length === 0
    && qa('.window[data-app="code"]').length === 0);

// ═══════════════════════════════════════════════════════════════════════════
// 5e. 🔴 STOP CLOSES DESKTOP, PREVIEW AND CODE FIRST (round 3).
//     Stop is the one-computer page's destructive action. Same guarantee as
//     Delete: every sandbox window on the computer leaves the document BEFORE
//     `POST /api/shell/stop` goes out, or its iframe reconnect-loops against
//     a computer that is shutting down.
// ═══════════════════════════════════════════════════════════════════════════
const D = { id: 'c-d', name: 'Delta', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null };
const E = { id: 'c-e', name: 'Epsilon', slot: 2, createdAt: new Date().toISOString(), lastOpenedAt: null };
listRows = [D, E];
progressState = 'RUNNING';
await ezil.registry.launch('desktop', { ...ctx, computer: D });
await settle(6);
await ezil.registry.launch('preview', { ...ctx, computer: D });
await settle(6);
await ezil.registry.launch('code', { ...ctx, computer: D });
await settle(6);
push('before stopping: desktop + preview + code all stream c-d',
    q('.window[data-app="desktop"][data-ezil-computer-id="c-d"]') !== null
    && q('.window[data-app="preview"][data-ezil-computer-id="c-d"]') !== null
    && q('.window[data-app="code"][data-ezil-computer-id="c-d"]') !== null);

await reopenSettings();
click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="computers"]'));
await settle(10);
push('c-d is "Your computer"; c-e is an older computer with no Open or Switch',
    q('.window[data-app="settings"] [data-role="your-computer"]')?.getAttribute('data-id') === 'c-d'
    && q('.window[data-app="settings"] [data-role="older-computer"][data-id="c-e"]') !== null
    && ! q('.window[data-app="settings"] [data-role="older-computer"] [data-action="open"], .window[data-app="settings"] [data-action="switch"]'));
click(q('.window[data-app="settings"] [data-action="stop"]'));
await settle(6);
// Round 5 (D6): the confirmation is the sheet frame (openConfirmSheet), not the legacy UIAlert.
const stopSheet = q('[role="dialog"][data-sheet="confirm-stop"]');
push('Stop asks for confirmation first', /Stop your computer\?/.test(stopSheet?.textContent ?? '') && q('.window-alert-message') === null);
const stopConfirm = stopSheet?.querySelector('[data-action="confirm"]');
click(stopConfirm);
await settle(30, 40);
const stopCall = calls.find(c => c.url.endsWith('/api/shell/stop'));
push('POST /api/shell/stop went out for c-d', stopCall?.method === 'POST' && stopCall?.body?.computerId === 'c-d', JSON.stringify(stopCall?.body));
push('🔴 the chip read "Stopping…" while the stop request was in flight', stopCall?.chipAtCall === 'Stopping…', stopCall?.chipAtCall);
push('🔴 THE GUARANTEE: desktop, preview AND code were closed BEFORE the stop request',
    stopCall?.domAtCall.desktopWindows === 0 && stopCall?.domAtCall.previewWindows === 0 && stopCall?.domAtCall.codeWindows === 0,
    `desktop=${stopCall?.domAtCall.desktopWindows} preview=${stopCall?.domAtCall.previewWindows} code=${stopCall?.domAtCall.codeWindows}`);
push('after the stop the chip reads Stopped from the server state',
    q('.window[data-app="settings"] [data-role="computer-chip"]')?.textContent.trim() === 'Stopped');

// ═══════════════════════════════════════════════════════════════════════════
// 5f. 🔴 CLOSING THE DESKTOP WINDOW DOES NOT CHANGE WHICH COMPUTER YOU ARE ON.
//     Founder-reported 2026-10-02: with the desktop window closed, the
//     computer the session was on was offered a "Switch" button like a
//     stranger's computer. It stays "Your computer" and offers Open desktop.
// ═══════════════════════════════════════════════════════════════════════════
push('setup: no desktop window is open', qa('.window[data-app="desktop"]').length === 0);
await reopenSettings();
click(q('.window[data-app="settings"] .ezil-settings-tab[data-tab="computers"]'));
await settle(10);
push('🔴 with no desktop open, c-d is still "Your computer" and exactly one computer is current',
    qa('.window[data-app="settings"] [data-role="your-computer"]').length === 1
    && q('.window[data-app="settings"] [data-role="your-computer"]')?.getAttribute('data-id') === 'c-d');
click(q('.window[data-app="settings"] [data-role="your-computer"] [data-action="open"]'));
await settle(20, 40);
push('Open desktop relaunches the desktop for c-d',
    q('.window[data-app="desktop"][data-ezil-computer-id="c-d"]') !== null);

// ═══════════════════════════════════════════════════════════════════════════
// 5g. FEEDBACK LIVES IN SETTINGS, NOT ON THE HOME SCREEN (founder, 2026-10-29).
//     With the endpoint published, Settings gains a Feedback tab whose button
//     opens the existing form. jsdom has no top layer: the dialog doubles
//     below exercise lifecycle, not pixels (as `feedback-test.mjs` does).
// ═══════════════════════════════════════════════════════════════════════════
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
window.__EZIL_BOOT__ = { user: { id: '11111111-2222-4333-8444-555555555555' }, desktopState: { endpoints: { feedback: '/api/shell/feedback' } } };
await reopenSettings();
const feedbackTabIds = qa('.window[data-app="settings"] .ezil-settings-tab').map(t => t.getAttribute('data-tab'));
push('with feedback enabled, Settings lists Feedback between About and Troubleshoot',
    JSON.stringify(feedbackTabIds.slice(-3)) === JSON.stringify(['about', 'feedback', 'troubleshoot']), JSON.stringify(feedbackTabIds));
clickTab('feedback');
await settle(2);
const sendFeedback = q('.window[data-app="settings"] .ezil-settings-pane[data-pane="feedback"].active [data-action="send-feedback"]');
push('Settings → Feedback shows a labelled "Send feedback" button', sendFeedback?.textContent.trim() === 'Send feedback');
const callsBeforeFeedback = calls.length;
click(sendFeedback);
await settle(2);
push('🔴 the button opens the existing feedback form, and opening it sends nothing',
    q('dialog.ezil-feedback-dialog h2')?.textContent === 'Send feedback' && calls.length === callsBeforeFeedback);
click(q('dialog.ezil-feedback-dialog [data-action="cancel"]'));
await settle(2);
push('closing the form returns focus to the Settings button',
    ! q('dialog.ezil-feedback-dialog') && doc.activeElement === sendFeedback);
delete window.__EZIL_BOOT__;
await reopenSettings();
push('feedback disabled: no Feedback tab',
    ! q('.window[data-app="settings"] .ezil-settings-tab[data-tab="feedback"]'));

// ═══════════════════════════════════════════════════════════════════════════
// 6. LOCAL CODE ONLY.
// ═══════════════════════════════════════════════════════════════════════════
const offOrigin = calls.filter(c => /^https?:\/\//.test(c.url) && ! (new URL(c.url).hostname === 'ezil.local'));
push('🔴 every request this window made was same-origin', offOrigin.length === 0,
    JSON.stringify(offOrigin.map(c => c.url)));
push('no puter.* or socket.io traffic', ! calls.some(c => /puter\.com|socket\.io/.test(c.url)));
push('no uncaught page errors during the whole run', uncaught.length === 0,
    uncaught.slice(0, 2).join(' | '));

// ── report ──────────────────────────────────────────────────────────────────
let failed = 0;
for ( const c of checks ) {
    if ( ! c.pass ) failed++;
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  [${c.detail}]` : ''}`);
}
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
