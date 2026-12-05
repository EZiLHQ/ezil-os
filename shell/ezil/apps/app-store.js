// EZiL-authored. Install records and launch authority belong to the server.
import { appErrorMessage, appRecords, hasAppRecords, appRequest, refreshAppRecords, storeAppKey } from './installed.js';
import UIWindow from '../../src/UI/UIWindow.js';
import session from '../session.js';
import trpc from '../ui/Settings/trpc.js';

const UNSUPPORTED_PROVIDER = 'apps_unsupported_provider';

/**
 * 🔴 THE PROVIDERS THE SERVER ITSELF REFUSES. `apps.install` answers
 * `apps_unsupported_provider` for an AWS computer (`app/src/server/apps/worker.ts`,
 * `app/src/server/apps/installations.ts`) while `apps.status` still answers
 * normally — so the store used to draw a detail view saying "Available to
 * install" over a button whose only possible outcome was that refusal, and kept
 * offering it afterwards. Reported on this PR's review.
 *
 * Kept as a DENY list, not an allow list, because it mirrors the server: only a
 * provider the server names is blocked. An unreported provider is NOT a
 * refusal, and guessing one would hide an install that works.
 */
const REFUSED_PROVIDERS = new Set(['aws-ec2']);

const INFORMATION = {
    desktop: {
        category: 'Productivity', computer: true,
        summary: 'A browser that lives on your EZiL computer.',
        description: 'Browse the web in a dedicated window on your computer. Keep your workspace and browsing together inside EZiL-OS.',
        requirements: 'A connected computer with its Browser service configured.',
        access: 'Uses the browser session on your computer. Website accounts and permissions are managed by each website.',
    },
    code: {
        category: 'Development', computer: true,
        summary: 'Your editor, terminal, and projects in one place.',
        description: 'Open your computer’s development environment to edit code, work with projects, and use the integrated terminal.',
        requirements: 'A connected computer with its Code service configured.',
        access: 'Can read and change files in your computer’s development workspace.',
    },
    preview: {
        category: 'Development', computer: true,
        summary: 'See the app you’re building, right beside your code.',
        description: 'Open a running web application from your computer in an EZiL window. Preview uses your existing project and development server.',
        requirements: 'A connected computer and a running, supported web preview.',
        access: 'Displays your project’s web application. Its own data and account permissions still apply.',
    },
    settings: {
        category: 'System',
        summary: 'Make this computer feel like yours.',
        description: 'Manage your computers, personalize the desktop, and find system information and troubleshooting tools.',
        requirements: 'Included with EZiL-OS. No additional setup is needed.',
        access: 'Manages your EZiL computers and desktop preferences through your signed-in account.',
    },
    'secure-browser': {
        category: 'Productivity', opensExternally: true,
        summary: 'Open the native secure browser on your Mac.',
        description: 'Launch the secure browser through the native EZiL desktop integration.',
        requirements: 'The EZiL native macOS application.',
        access: 'Uses the native browser and its website permissions.',
    },
};

const CATEGORIES = ['All apps', 'Linux apps', 'Productivity', 'Development', 'System'];

function linuxApp (manifest, record) {
    return {
        id: storeAppKey(manifest.id), appId: manifest.id, name: manifest.name, category: 'Linux apps',
        summary: `${manifest.publisher} · ${manifest.version}`, access: manifest.access,
        requirements: `Linux x86_64 · ${Math.ceil(manifest.installedSize / (1024 * 1024))} MiB installed`,
        source: manifest.sourceRepository, license: manifest.license, publisher: manifest.publisher,
        reviewed: record?.reviewed ?? true, state: record?.state, error: record?.error,
    };
}

const glyph = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const SEARCH = glyph('<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>');
const GRID = glyph('<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>');
const LIBRARY = glyph('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>');
const ARROW = glyph('<path d="M5 12h14m-5-5 5 5-5 5"/>');

function icon (app) {
    return app.icon
        ? `<img class="ezil-store-icon" src="${html_encode(app.icon)}" alt="" draggable="false">`
        : `<span class="ezil-store-icon ezil-store-monogram" aria-hidden="true">${html_encode(app.name.charAt(0))}</span>`;
}

function badge (app) {
    const label = app.included ? 'Included' : app.reviewed ? 'Reviewed' : 'Unreviewed';
    return `<span class="ezil-store-badge ${label === 'Unreviewed' ? 'ezil-store-badge-unreviewed' : ''}">${label}</span>`;
}

function primaryAction (app, blocked = false) {
    const busy = app.state === 'installing' || app.state === 'removing';
    // `blocked` only ever changes the INSTALL branch: an app that is already
    // openable still opens, and one mid-install keeps showing its progress.
    const label = app.included || app.state === 'installed' ? 'Open'
        : app.state === 'installing' ? 'Installing…' : app.state === 'removing' ? 'Removing…'
            : blocked ? 'Unavailable' : 'Install';
    const name = html_encode(app.name);
    return `<button type="button" class="ezil-store-open" data-action="${label === 'Open' ? 'open' : 'install'}" data-id="${html_encode(app.id)}"
        ${busy || label === 'Unavailable' ? 'disabled' : ''} aria-label="${label === 'Unavailable' ? `Installation unavailable for ${name}` : `${label} ${name}`}">${label}</button>`;
}

function card (app, blocked = false, stranded = false) {
    return `<article class="ezil-store-card" data-catalog-app="${html_encode(app.id)}">
        <div class="ezil-store-card-heading">${icon(app)}<div><h3>${html_encode(app.name)}</h3><span class="ezil-store-category">${app.category}</span></div>${badge(app)}</div>
        <p>${html_encode(app.summary)}${app.state === 'failed' ? `<br>Failed · ${html_encode(appErrorMessage(app.error || 'Installation failed.'))}` : ''}${stranded ? '<br>Can’t run on this computer.' : blocked ? '<br>Can’t be installed on this computer.' : ''}</p>
        <div class="ezil-store-card-actions"><button type="button" class="ezil-store-details" data-action="details" data-id="${html_encode(app.id)}" aria-label="Details for ${html_encode(app.name)}">Details ${ARROW}</button>${stranded ? '' : primaryAction(app, blocked)}</div>
    </article>`;
}

/** Dependencies come from the registry so the store cannot bypass resolve(). */
export async function openAppStoreWindow (ctx = {}) {
    const included = Object.entries(INFORMATION).flatMap(([id, information]) => {
        const app = ctx.apps?.find(item => item.id === id);
        return app ? [{ ...information, id, name: app.name, icon: app.icon, included: true }] : [];
    });
    const enabled = ctx.payload?.appsEnabled === true && ctx.desktopState?.provider !== 'native-macos';
    const categories = enabled ? CATEGORIES : CATEGORIES.filter(category => category !== 'Linux apps');
    const computer = () => ctx.currentComputer?.() ?? ctx.computer;
    let manifests = [];
    const catalog = () => {
        const records = appRecords(computer()?.id);
        const entries = new Map(manifests.map(m => [m.id, linuxApp(m)]));
        for (const record of records) entries.set(record.appId, linuxApp(record.manifest, record));
        return [...included, ...entries.values()];
    };
    const state = { view: 'discover', category: 'All apps', query: '', detail: null, chooser: false, chooserLoaded: false, chooserError: '', computers: [] };
    // computerId -> 'checking' | 'supported' | 'refused' | 'unknown'. Absent
    // means this computer's provider has not been asked yet.
    const support = new Map();
    const events = new AbortController();
    let closed = false;
    let poll;
    const width = Math.min(1080, window.innerWidth - 40);
    const height = Math.min(740, window.innerHeight - 100);
    const el = await UIWindow({
        title: 'App Store', app: 'app-store', icon: ctx.icon,
        width, height, left: `${(window.innerWidth - width) / 2}px`,
        top: `${Math.max(16, (window.innerHeight - height - 64) / 2)}px`,
        is_resizable: true, is_maximized: false, has_head: true,
        single_instance: true, show_in_taskbar: true, is_droppable: false, selectable_body: true,
        window_class: 'ezil-store-window', body_css: { padding: '0', overflow: 'hidden' },
        on_close: () => { closed = true; events.abort(); clearTimeout(poll); },
        body_content: `<div class="ezil-store"><div class="ezil-store-layout">
            <aside class="ezil-store-sidebar">
                <div class="ezil-store-brand"><img src="${html_encode(ctx.icon ?? '')}" alt=""><span>App Store<small>EZiL-OS</small></span></div>
                <nav aria-label="App Store"><button type="button" data-view="discover" aria-pressed="true">${GRID} Discover</button><button type="button" data-view="yours" aria-pressed="false">${LIBRARY} Your apps <span class="ezil-store-nav-count">${included.length}</span></button></nav>

            </aside>
            <div class="ezil-store-main">
                <header class="ezil-store-toolbar"><label class="ezil-store-search">${SEARCH}<input type="search" aria-label="Search apps" placeholder="Search apps" maxlength="120" autocomplete="off" spellcheck="false"><button type="button" data-action="clear" aria-label="Clear search" hidden>×</button></label><span class="ezil-store-computer" title="${html_encode(ctx.computer?.name ?? 'Your computer')}">${LIBRARY}<span>${html_encode(ctx.computer?.name ?? 'Your computer')}</span></span></header>
                <div class="ezil-store-status" role="status" aria-live="polite" hidden><span></span> <button type="button" data-action="retry" hidden>Retry</button></div>
                <div class="ezil-store-content"></div>
            </div>
        </div></div>`,
    });
    if (!el) return null;
    const content = el.querySelector('.ezil-store-content');
    const search = el.querySelector('input[type="search"]');
    const status = el.querySelector('.ezil-store-status');
    const pending = new Set();
    let manifestUrl = ctx.manifestUrl || '';
    let showUrl = !!manifestUrl;

    let statusError = '', catalogError = '', actionError = '';
    function showStatus () {
        if (closed) return;
        const text = [actionError, catalogError, statusError].filter(Boolean).join(' ');
        status.querySelector('span').textContent = text;
        status.querySelector('button').hidden = !(statusError || catalogError);
        status.hidden = !text;
    }
    function message (text) {
        actionError = text;
        showStatus();
    }

    // ── Install compatibility, per computer ─────────────────────────────────
    // Only a KNOWN refusal changes anything. Not asked, in flight, or a
    // provider this shell has never seen all leave Install live, so the
    // server's own answer — never this file's guess — is what refuses.
    const refusedHere = () => support.get(computer()?.id) === 'refused';
    // TWO DIFFERENT STATES, and conflating them put dead buttons on screen:
    //
    // `blocked`   — nothing is INSTALLED here (no record, or a record whose
    //               attempt failed), so the offer to install is withdrawn:
    //               disabled, with the reason and the computer chooser beside
    //               it. A `failed` record is not this — nothing of it runs
    //               here, and a reinstall is exactly what is refused.
    // `stranded`  — the app IS installed here, on a computer that now refuses
    //               app work (it moved provider — `session.js`'s migration
    //               path). BOTH `open` and `uninstall` route through the
    //               Worker (`app/src/server/apps/installations.ts`), so
    //               neither can succeed; offering them drew buttons that could
    //               only error. Offering neither is the honest state until a
    //               server-side discard exists (#479).
    //
    // 🔴 Uninstall is gated on `!refusedHere()` and NOT on `!stranded`: a
    // `failed` record on a refused computer is not "stranded" (nothing of it
    // runs here) but Uninstall still goes through the Worker and is still
    // refused. Every button that ends in `requestAppAction` has to agree.
    const blocked = app => !app.included && refusedHere()
        && !['installed', 'installing', 'removing'].includes(app.state);
    const stranded = app => !app.included && app.state === 'installed' && refusedHere();

    async function probeSupport () {
        const id = computer()?.id;
        if (!enabled || !id || support.has(id) || typeof session.getSystemInfo !== 'function') return;
        support.set(id, 'checking');
        let provider = null;
        try {
            const res = await session.getSystemInfo(id);
            if (res?.ok === true && typeof res.info?.provider === 'string') provider = res.info.provider;
        } catch { /* an unreadable record is not a refusal */ }
        if (closed) return;
        // 🔴 THE SERVER'S VERDICT WINS. This read is asynchronous and can land
        // AFTER a refusal has already been recorded — CI caught exactly that
        // (`systemDelay` in the browser suite reproduces it): a computer whose
        // record still said `cloudflare` had already refused the install, and
        // this line reset the state to 'supported', putting Install back on a
        // computer that had just said no. A refusal is the server's own answer
        // about this computer; the record is only a prediction of it.
        if (support.get(id) === 'refused') return;
        support.set(id, provider === null ? 'unknown' : REFUSED_PROVIDERS.has(provider) ? 'refused' : 'supported');
        render();
    }

    /**
     * The user's other computers, each with its own verdict, read only when the
     * chooser is opened — the store does not probe every computer on every open.
     */
    async function openChooser () {
        state.chooser = true;
        state.chooserError = '';
        render();
        if (state.chooserLoaded) return;
        try {
            const res = await trpc.query('computer.list');
            if (!res.ok) throw new Error(res.code || 'computer_list');
            const others = (Array.isArray(res.data) ? res.data : []).filter(c => c?.id && c.id !== computer()?.id);
            state.computers = await Promise.all(others.map(async (entry) => {
                try {
                    const info = await session.getSystemInfo(entry.id);
                    const provider = info.ok === true ? info.info?.provider : null;
                    return { computer: entry, support: typeof provider === 'string'
                        ? (REFUSED_PROVIDERS.has(provider) ? 'refused' : 'supported') : 'unknown' };
                } catch {
                    return { computer: entry, support: 'unknown' };
                }
            }));
            state.chooserLoaded = true;
        } catch (err) {
            if (closed) return;
            state.chooserError = 'Could not read your computers. ' + appErrorMessage(err);
        }
        if (!closed) render();
    }

    const COMPUTER_VERDICT = {
        supported: 'Can install apps',
        refused: 'Can’t install apps',
        unknown: 'Compatibility unknown',
    };

    function renderChooser () {
        if (state.chooserError) return `<p class="ezil-store-notice">${html_encode(state.chooserError)}</p>`;
        if (!state.chooserLoaded) return '<p class="ezil-store-chooser-note">Reading your computers…</p>';
        if (!state.computers.length) {
            return '<p class="ezil-store-chooser-note">You have no other computer yet. You can add one in Settings, then come back to install this app.</p>';
        }
        return `<ul class="ezil-store-chooser">${state.computers.map(({ computer: entry, support: verdict }) => `<li>
            <span class="ezil-store-chooser-name">${html_encode(entry.name)}</span>
            <span class="ezil-store-chooser-note">${COMPUTER_VERDICT[verdict]}</span>
            <button type="button" class="ezil-store-open" data-action="use-computer" data-computer="${html_encode(entry.id)}"
                ${verdict === 'refused' ? 'disabled' : ''} aria-label="Use ${html_encode(entry.name)}">Use this computer</button></li>`).join('')}</ul>`;
    }

    async function refresh () {
        if (!enabled || closed) return;
        const id = computer()?.id;
        try {
            await refreshAppRecords(id);
        } catch (err) {
            if (!closed && computer()?.id === id) {
                statusError = 'Could not read installed apps. ' + appErrorMessage(err);
                render();
            }
        }
    }

    function schedulePoll () {
        clearTimeout(poll);
        if (appRecords(computer()?.id).some(r => r.state === 'installing' || r.state === 'removing')) {
            poll = setTimeout(async () => {
                await refresh();
                if (!closed) schedulePoll();
            }, 2500);
        }
    }

    function render () {
        el.querySelectorAll('[data-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.view === state.view)));
        el.querySelector('[data-action="clear"]').hidden = !state.query;
        showStatus();
        const canChangeApps = hasAppRecords(computer()?.id) && !statusError;
        const items = catalog();
        el.querySelector('.ezil-store-nav-count').textContent = String(items.filter(a => a.included || a.state === 'installed').length);
        const name = computer()?.name ?? 'Your computer';
        const label = el.querySelector('.ezil-store-computer');
        label.title = name;
        label.querySelector('span').textContent = name;
        const app = items.find(item => item.id === state.detail);
        if (app) {
            const needsSetup = app.computer && ctx.desktopState?.configured !== true && ctx.desktopState?.provider !== 'native-macos';
            const unavailable = blocked(app);
            const isStranded = stranded(app);
            content.innerHTML = `<button type="button" class="ezil-store-back" data-action="back">← Back to ${state.view === 'yours' ? 'your apps' : 'Discover'}</button>
                <div class="ezil-store-detail-heading">${icon(app)}<div>${badge(app)}<h1 tabindex="-1">${html_encode(app.name)}</h1><p>${html_encode(app.summary)}</p></div></div>
                <div class="ezil-store-detail-action">${isStranded ? '' : primaryAction(app, unavailable)}
                    ${!refusedHere() && ['installed', 'failed'].includes(app.state) ? `<button class="ezil-store-details" type="button" data-id="${html_encode(app.id)}" data-action="uninstall" aria-label="Uninstall ${html_encode(app.name)}">Uninstall</button>` : ''}
                    <span>${app.included ? 'Included with EZiL-OS' : unavailable || isStranded ? 'Not available on this computer' : html_encode(app.state || 'Available to install')}</span></div>
                ${isStranded ? `<div class="ezil-store-notice ezil-store-incompatible"><p>${html_encode(app.name)} was installed on a different kind of computer and can’t run on ${html_encode(name)}. It can’t be opened or removed from here.</p></div>` : ''}
                ${unavailable ? `<div class="ezil-store-notice ezil-store-incompatible"><p>App installations aren’t available on ${html_encode(name)}. Choose a computer that can install ${html_encode(app.name)}.</p>
                    ${state.chooser ? renderChooser() : '<button type="button" class="ezil-store-details" data-action="choose-computer">Choose a computer</button>'}</div>` : ''}
                ${app.error ? `<p class="ezil-store-notice">Failed · ${html_encode(appErrorMessage(app.error))}</p>` : ''}
                ${needsSetup ? '<p class="ezil-store-notice">This computer needs to be connected before this app can run. Opening it will show the current setup status.</p>' : ''}
                <dl class="ezil-store-facts"><div><dt>Category</dt><dd>${app.category}</dd></div><div><dt>Publisher</dt><dd>${html_encode(app.publisher || 'EZiL-OS')}</dd></div><div><dt>${app.included ? 'Availability' : 'License'}</dt><dd>${html_encode(app.license || 'Built-in tool')}</dd></div></dl>
                ${app.description ? `<section class="ezil-store-detail-section"><h2>About this app</h2><p>${html_encode(app.description)}</p></section>` : ''}
                <section class="ezil-store-detail-section"><h2>What you need</h2><p>${html_encode(app.requirements)}</p></section>
                <section class="ezil-store-detail-section"><h2>Access &amp; data</h2><p>${html_encode(app.access)}</p></section>
                ${app.source ? `<a class="ezil-store-source" href="${html_encode(app.source)}" target="_blank" rel="noopener noreferrer">View source repository ↗</a>` : ''}`;
        } else {
            const query = state.query.trim().toLocaleLowerCase();
            const apps = items.filter(item => (state.view !== 'yours' || item.included || item.state)
                && (state.category === 'All apps' || state.category === item.category)
                && `${item.name} ${item.category} ${item.summary}`.toLocaleLowerCase().includes(query));
            content.innerHTML = `<div class="ezil-store-page-heading"><h1 tabindex="-1">${state.view === 'yours' ? 'Your apps' : 'Discover'}</h1></div>
                ${enabled && state.view === 'discover' ? `<details class="ezil-store-install-form" ${showUrl ? 'open' : ''}><summary>Install from URL</summary>
                    <form><p>Unreviewed apps run on this computer and can access its files. Install only from a publisher you trust.</p>
                    <label for="ezil-manifest-url">Manifest URL</label><input id="ezil-manifest-url" type="url" required placeholder="https://publisher.example/ezil-app.json" maxlength="2048" value="${html_encode(manifestUrl)}">
                    <button type="submit" class="ezil-store-open" ${pending.has('url') || !canChangeApps || refusedHere() ? 'disabled' : ''}>${pending.has('url') ? 'Installing…' : 'Install from URL'}</button>${refusedHere() ? `<p>App installations aren’t available on ${html_encode(name)}. Choose a computer that can install apps first.</p>` : ''}</form></details>` : ''}
                <div class="ezil-store-categories" role="group" aria-label="App categories">${categories.map(category => `<button type="button" data-category="${category}" aria-pressed="${category === state.category}">${category}</button>`).join('')}</div>
                <div class="ezil-store-section-heading"><h2>${query ? 'Search results' : state.view === 'yours' ? 'Your library' : 'Explore apps'}</h2><span role="status">${apps.length} ${apps.length === 1 ? 'app' : 'apps'}</span></div>
                ${apps.length ? `<div class="ezil-store-grid">${apps.map(app => card(app, blocked(app), stranded(app))).join('')}</div>` : `<div class="ezil-store-empty">${SEARCH}<h2>No apps found</h2><p>Try a different search or category.</p><button type="button" class="ezil-store-open" data-action="reset">Clear filters</button></div>`}`;
        }
        content.querySelectorAll('[data-action="open"],[data-action="install"],[data-action="uninstall"]').forEach(button => {
            if (!canChangeApps && button.dataset.id.startsWith('installed-')) button.disabled = true;
            if (pending.has(button.dataset.id)) {
                button.disabled = true;
                button.textContent = { open: 'Opening…', install: 'Installing…', uninstall: 'Removing…' }[button.dataset.action];
            }
        });
    }

    function goBack () {
        const id = state.detail;
        state.detail = null;
        state.chooser = false;
        render();
        content.querySelector(`[data-action="details"][data-id="${id}"]`)?.focus();
    }

    function changeView (view) {
        Object.assign(state, { view, category: 'All apps', query: '', detail: null, chooser: false });
        search.value = '';
        render();
        content.scrollTop = 0;
        content.querySelector('h1')?.focus();
    }

    search.addEventListener('input', () => {
        state.query = search.value;
        state.detail = null;
        state.chooser = false;
        render();
        content.scrollTop = 0;
    }, { signal: events.signal });

    el.addEventListener('keydown', event => {
        if (event.key === 'Escape' && state.detail && event.target !== search) {
            event.stopPropagation();
            goBack();
        }
    }, { signal: events.signal });

    el.addEventListener('click', async event => {
        const button = event.target.closest('button');
        if (!button || !el.contains(button)) return;
        if (button.dataset.view) return changeView(button.dataset.view);
        if (button.dataset.category) {
            state.category = button.dataset.category;
            render();
            content.querySelector(`[data-category="${state.category}"]`)?.focus();
            return;
        }
        switch (button.dataset.action) {
            case 'retry':
                message('');
                void load();
                void refresh();
                return;
            case 'back': return goBack();
            case 'clear':
            case 'reset':
                state.query = ''; state.category = 'All apps'; state.detail = null; state.chooser = false; search.value = '';
                render(); search.focus(); return;
            case 'details':
                state.detail = button.dataset.id;
                state.chooser = false;
                render(); content.scrollTop = 0; content.querySelector('h1')?.focus(); return;
            case 'choose-computer':
                void openChooser(); return;
            case 'use-computer': {
                // `session.setCurrentComputer` is the SAME mechanism Settings'
                // own switch uses: it dispatches `ezil:current-computer`, which
                // the dock, Code, Preview and this window all follow.
                const target = state.computers.find(entry => entry.computer.id === button.dataset.computer)?.computer;
                if (target) session.setCurrentComputer(target);
                return;
            }
            case 'install':
            case 'uninstall':
            case 'open': {
                const app = catalog().find(item => item.id === button.dataset.id);
                if (app) await act(app, button.dataset.action);
                break;
            }
        }
    }, { signal: events.signal });

    async function act (app, action, url) {
        const id = computer()?.id;
        const key = url ? 'url' : app.id;
        if (pending.has(key) || (!app?.included && (!hasAppRecords(id) || statusError))) return;
        pending.add(key);
        message('');
        render();
        try {
            if (action === 'open') {
                const result = await (app.included ? ctx.launchApp(app.id) : ctx.launchInstalled(app.appId));
                if (!result && !app.opensExternally) throw new Error(`Could not open ${app.name}.`);
            } else if (action === 'install') {
                const record = await appRequest('install', { computerId: id, appIdOrManifestUrl: url || app.appId });
                if (!closed && url && computer()?.id === id) {
                    state.detail = storeAppKey(record.appId);
                    manifestUrl = '';
                }
            } else {
                await appRequest('uninstall', { computerId: id, appId: app.appId });
            }
        } catch (err) {
            if (computer()?.id === id) {
                // The server's own verdict outranks a probe that could not read
                // the provider: once THIS computer refuses, the button stops
                // offering it and the detail view says why.
                if (err?.message === UNSUPPORTED_PROVIDER) support.set(id, 'refused');
                message(appErrorMessage(err));
            }
        } finally {
            if (action !== 'open') {
                try { await refreshAppRecords(id); }
                catch (err) { if (computer()?.id === id) statusError = 'Could not read installed apps. ' + appErrorMessage(err); }
            }
            pending.delete(key);
            if (!closed) render();
        }
    }

    function showLink (link) {
        if (!link.manifestUrl) return;
        manifestUrl = link.manifestUrl;
        showUrl = true;
        changeView('discover');
    }
    el._ezil_relaunch = showLink;
    el.addEventListener('input', event => {
        if (event.target.id === 'ezil-manifest-url') manifestUrl = event.target.value;
    }, { signal: events.signal });
    el.addEventListener('toggle', event => {
        if (event.target.matches?.('.ezil-store-install-form')) showUrl = event.target.open;
    }, { capture: true, signal: events.signal });
    el.addEventListener('submit', event => {
        if (!event.target.closest('.ezil-store-install-form')) return;
        event.preventDefault();
        const url = manifestUrl.trim();
        if (!/^https:\/\//i.test(url)) return message('Enter an HTTPS manifest URL.');
        showUrl = true;
        void act(null, 'install', url);
    }, { signal: events.signal });
    window.addEventListener('ezil:app-records', e => {
        if (computer()?.id === e.detail.computerId) {
            statusError = '';
            render();
            schedulePoll();
        }
    }, { signal: events.signal });
    window.addEventListener('ezil:current-computer', () => {
        statusError = '';
        message('');
        // A chooser pick is a switch, not a departure: keep the page the user
        // was reading so installing continues on the computer they picked.
        if (state.detail) {
            state.chooser = false;
            render();
        } else {
            changeView('discover');
        }
        void refresh();
        void probeSupport();
    }, { signal: events.signal });
    async function load () {
        if (!enabled) return;
        try {
            manifests = await appRequest('catalog');
            catalogError = '';
        } catch (err) {
            catalogError = 'Could not load the catalog. ' + appErrorMessage(err);
        }
        if (!closed) render();
    }
    void load();
    void refresh();
    void probeSupport();
    render();
    return el;
}
