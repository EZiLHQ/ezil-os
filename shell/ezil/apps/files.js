// files.js — EZiL-authored. Not Puter code.
//
// The Files window: browse, open, manage and upload the files of the user's
// computer without a terminal or the full Linux desktop. Added for issue #455.
//
// ── Where the bytes come from ───────────────────────────────────────────────
// Seven routes, `/api/shell/files/{list,stat,get,put,mkdir,move,delete}`, each
// capped before its body is parsed, backed by the `files` procedure — on its own
// router, deliberately not on public `appRouter` — and the v2-signed Worker
// route (`worker/src/files.ts`). This file never names a computer id or a bucket key:
// the server resolves the computer from the signed-in caller, and the Worker
// resolves the two ROOTS. What the browser chooses is which root (`workspace`
// or `home`) and a path RELATIVE to it.
//
// 🔴 `/project-files/*` is deliberately not used. It is a flat R2 key store
// over the shared workspace bucket, scoped to nobody, and a listing of it is
// not a file tree (computer state there is checkpoint archives under
// `<computerId>/…`). The live computer is the only honest source.
//
// ── The caps are the contract, not a limitation to work around ──────────────
// One 64 KiB chunk per get/put call, 8 MiB per file. A file above the cap is
// offered a NAMED refusal ("larger than Files handles"), never a half-written
// upload or a truncated download: the Worker answers 413 and this window shows
// it. Every upload chunk carries its own SHA-256, computed here in the browser,
// so a corrupted chunk is refused before it is written and the UI says so.
//
// ── States ──────────────────────────────────────────────────────────────────
// A computer that is stopped, a refusal from the server, a folder that is
// empty, a permission denial, an oversized file and a file that changed under
// a listing all have their own message. A spinner that outlives its request is
// the failure mode this file is written against: every request either paints a
// result or paints the reason it could not.
//
// ── Boot trace ──────────────────────────────────────────────────────────────
// `owns_boot_trace: true` in `registry.js`: `open()` returns the instant the
// window exists, while the first listing is still in flight. The trace is ended
// here, exactly once, when that first listing reaches a terminal state: `ok`
// when the window shows files OR an honest named state (stopped, refused,
// empty), `error` only when the call itself failed and nothing could be shown.

import UIWindow from '../../src/UI/UIWindow.js';
import { plainFolderPath } from './code-folder.js';

const PHASE = 'ezil-os:files';
/** One get/put chunk, in raw bytes. Mirrors `FILES_CHUNK_BYTES` in `worker/src/files.ts`. */
const CHUNK_BYTES = 64 * 1024;
/** The largest file Files reads or writes. Mirrors `FILES_MAX_FILE_BYTES`. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** How much of a text file is previewed inline (a preview, not a download). */
const TEXT_PREVIEW_BYTES = 128 * 1024;
/** Uploading more than this into the home folder asks first: that layer is smaller. */
const HOME_WARN_BYTES = 2 * 1024 * 1024;
const PAGE_LIMIT = 200;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
const TEXT_EXT = /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|css|scss|sass|less|html?|xml|svg|ya?ml|toml|ini|conf|cfg|sh|bash|zsh|fish|py|rb|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|php|pl|lua|sql|csv|tsv|log|env|gitignore|dockerfile|makefile)$/i;

/** The named refusals this window knows how to explain. Anything else is `files_failed`. */
const REFUSALS = {
    files_unsupported_provider: {
        title: 'Files isn’t on this computer yet',
        body: 'This computer runs on AWS, where Files is not wired up yet. Your Code window and desktop still work.',
    },
    files_runtime_not_running: {
        title: 'Your computer is stopped',
        body: 'Start it to see your files. Nothing was changed.',
        start: true,
    },
    files_permission_denied: {
        title: 'That folder can’t be read',
        body: 'Your computer denied access to it. Try another folder.',
    },
    files_outside_root: {
        title: 'That link points outside your files',
        body: 'Files only opens what stays inside your workspace or home folder, so this link was not followed.',
    },
    files_not_found: {
        title: 'That file is gone',
        body: 'It was moved or removed since the folder was listed.',
        reload: true,
    },
    files_changed: {
        title: 'That file changed while you were looking',
        body: 'Reload the folder and open it again — nothing was written.',
        reload: true,
    },
    files_too_large: {
        title: 'That file is larger than Files handles',
        body: 'Files moves up to 8 MiB per file, in 64 KiB pieces. Open it in Code for anything bigger.',
    },
    files_exists: {
        title: 'That name is already taken',
        body: 'Nothing was overwritten. Pick another name.',
    },
    files_not_a_directory: { title: 'That isn’t a folder', body: 'Nothing was changed.' },
    files_not_a_file: { title: 'That isn’t a file', body: 'Nothing was changed.' },
    files_is_a_directory: { title: 'That’s a folder', body: 'Nothing was changed.' },
    files_parent_missing: { title: 'That folder doesn’t exist', body: 'Create it first, then try again.' },
    files_no_space: { title: 'Your computer is out of space', body: 'Free some space and try again; nothing was written.' },
    files_timeout: { title: 'That took too long', body: 'Your computer did not answer in time. Try again.', reload: true },
    files_invalid_request: { title: 'That name or path isn’t allowed', body: 'Use a plain file or folder name.' },
    files_failed: { title: 'Something went wrong', body: 'Your computer could not complete that. Try again.', reload: true },
};

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const joinPath = (parent, name) => (parent ? `${parent}/${name}` : name);
const parentOf = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const baseName = path => (path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path);
const isPlainName = name => typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\\') && !/[\u0000-\u001f\u007f]/.test(name) && new TextEncoder().encode(name).length <= 255;

function formatSize (bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime (mtime) {
    if (!Number.isFinite(mtime) || mtime <= 0) return '';
    const date = new Date(mtime * 1000);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Bytes → base64, in slices so a 64 KiB chunk never hits an argument limit. */
function toBase64 (bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function fromBase64 (text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function sha256Hex (bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Open the Files window.
 *
 * @param {object} ctx
 * @param {object} ctx.computer   `payload.computer` / the launch's own.
 * @param {object} [ctx.payload]  `window.__EZIL_BOOT__`
 * @param {string} [ctx.icon]     The launching descriptor's icon.
 * @param {string} [ctx.appName]  The launching descriptor's `name` — the title.
 * @param {(folder: string) => void} [ctx.openFolderInCode] Hand a folder to Code.
 * @param {() => void} [ctx.startComputer] Launch the desktop (the Start button).
 * @param {{step: Function, end: Function}} [ctx.trace]
 * @returns {Promise<HTMLElement|null>}
 */
export async function openFilesWindow (ctx = {}) {
    const trace = ctx.trace ?? { step () {}, end () {} };
    const computer = ctx.computer ?? ctx.payload?.computer ?? null;
    if (!computer?.id) {
        console.error(`[${PHASE}] refusing to open: the boot payload carries no computer`);
        trace.step('no_computer');
        trace.end('skipped');
        return null;
    }

    // 🔴 Declared before the window exists: `on_close` fires during teardown and
    // must be able to see them (the same shape `app-store.js` uses).
    let disposed = false;
    let traceEnded = false;
    let load_seq = 0;
    let preview_seq = 0;
    let notice_timer = null;
    let dialog_close = null;
    let object_url = null;
    let loading_more = false;

    /**
     * Window teardown. Nothing in flight may paint after this, the preview blob
     * is revoked here because no other path ever would, and a boot trace that
     * never reached its listing is closed out as `ok`: closing the window is a
     * deliberate stop, not a failed boot.
     */
    function teardown () {
        disposed = true;
        loading_more = false;
        preview_seq += 1;
        clearTimeout(notice_timer);
        if (object_url) { URL.revokeObjectURL(object_url); object_url = null; }
        dialog_close = null;
        endTrace('ok');
    }

    const el_window = await UIWindow({
        title: ctx.appName || 'Files',
        title_tooltip: computer.name ? `${ctx.appName || 'Files'} — ${computer.name}` : (ctx.appName || 'Files'),
        app: 'files',
        icon: ctx.icon,
        width: 940,
        height: 580,
        is_resizable: true,
        show_maximize_button: true,
        single_instance: true,
        show_in_taskbar: true,
        is_droppable: false,
        has_head: true,
        selectable_body: false,
        window_class: 'ezil-files-window',
        body_css: { padding: '0', overflow: 'hidden' },
        on_close: () => { teardown(); },
        body_content: `
            <div class="files">
                <div class="files-roots" role="tablist" aria-label="Where to look">
                    <button type="button" role="tab" data-root="workspace" aria-pressed="true">Workspace</button>
                    <button type="button" role="tab" data-root="home" aria-pressed="false">Home</button>
                    <nav class="files-crumbs" aria-label="Folder path"></nav>
                    <button type="button" class="files-refresh" data-action="refresh" title="Refresh this folder" aria-label="Refresh this folder">⟳</button>
                </div>
                <div class="files-tools">
                    <button type="button" data-action="mkdir">New folder</button>
                    <button type="button" data-action="upload">Upload</button>
                    <label class="files-filter"><input type="search" placeholder="Filter this folder" aria-label="Filter this folder" maxlength="120" autocomplete="off" spellcheck="false"></label>
                    <label class="files-hidden"><input type="checkbox"> Show hidden</label>
                    <label class="files-sort">Sort
                        <select aria-label="Sort this folder">
                            <option value="name">Name</option>
                            <option value="size">Size</option>
                            <option value="modified">Modified</option>
                        </select>
                    </label>
                    <button type="button" class="files-order" data-action="order" aria-label="Sort direction">A–Z</button>
                </div>
                <div class="files-main">
                    <div class="files-list" role="grid" aria-label="Files" tabindex="0"></div>
                    <aside class="files-preview" aria-label="Preview" hidden></aside>
                </div>
                <div class="files-status" role="status" aria-live="polite"></div>
                <div class="files-drop" hidden><div>Drop to upload to <b></b></div></div>
                <div class="files-dialog" role="dialog" aria-modal="true" hidden></div>
                <input class="files-picker" type="file" multiple hidden>
            </div>`,
    });
    if (!el_window) {
        console.error(`[${PHASE}] UIWindow returned nothing`);
        trace.step('no_window');
        trace.end('error');
        return null;
    }

    // 🔴 The app's own root, not `el_window`: `UIWindow` makes the window body a
    // jQuery UI droppable, and that handler stops a `drop` at `.window-body`. A
    // listener on the window above it would never see a drop at all.
    const el_root = el_window.querySelector('.files');
    const el_list = el_window.querySelector('.files-list');
    const el_crumbs = el_window.querySelector('.files-crumbs');
    const el_status = el_window.querySelector('.files-status');
    const el_preview = el_window.querySelector('.files-preview');
    const el_main = el_window.querySelector('.files-main');
    const el_drop = el_window.querySelector('.files-drop');
    const el_dialog = el_window.querySelector('.files-dialog');
    const el_picker = el_window.querySelector('.files-picker');
    const el_filter = el_window.querySelector('.files-filter input');
    const el_hidden = el_window.querySelector('.files-hidden input');
    const el_sort = el_window.querySelector('.files-sort select');
    const el_order = el_window.querySelector('.files-order');

    const state = {
        root: 'workspace',
        path: '',
        entries: [],
        total: 0,
        scanTruncated: false,
        roots: {},
        sort: 'name',
        direction: 'asc',
        showHidden: false,
        filter: '',
        selected: null,
        phase: 'loading',
        refusal: null,
        notice: '',
    };
    const endTrace = outcome => {
        if (traceEnded) return;
        traceEnded = true;
        trace.end(outcome);
    };
    /** Where an entry lives right now: the root and folder its row was painted in. */
    const here = () => ({ root: state.root, folder: state.path });
    const rootPath = () => state.roots[state.root] ?? '';
    const absolute = path => (rootPath() ? `${rootPath()}/${path}` : '');

    const setNotice = (text, { sticky = false } = {}) => {
        state.notice = text;
        el_status.textContent = text;
        clearTimeout(notice_timer);
        if (text && !sticky) notice_timer = setTimeout(() => { if (!disposed && state.notice === text) { state.notice = ''; el_status.textContent = state.phase === 'ready' ? count_line() : ''; } }, 6000);
    };
    const count_line = () => {
        if (state.phase !== 'ready') return '';
        const shown = state.entries.length;
        const more = state.total > shown ? ` of ${state.total}` : '';
        const truncated = state.scanTruncated ? ' (this folder is large — showing the first entries)' : '';
        return `${shown}${more} item${state.total === 1 ? '' : 's'}${truncated}`;
    };

    /**
     * One call to the shell's Files routes. A refusal is a CODE, never a message
     * from the server: `files_outside_root` is shown as this window's own words.
     */
    async function api (op, body) {
        let response;
        try {
            response = await fetch(`/api/shell/files/${op}`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
        } catch {
            return { ok: false, code: 'files_failed' };
        }
        let data = null;
        try { data = await response.json(); } catch { data = null; }
        if (data && data.ok === false && typeof data.error === 'string') return { ok: false, code: data.error };
        // The shell's own envelope (UNAUTHORIZED / NOT_FOUND / PAYLOAD_TOO_LARGE).
        if (data && data.error && typeof data.error.code === 'string') {
            return { ok: false, code: data.error.code === 'PAYLOAD_TOO_LARGE' ? 'files_too_large' : 'files_failed', shell: data.error.code };
        }
        if (!response.ok || !data || data.ok !== true) return { ok: false, code: 'files_failed' };
        return { ok: true, answer: data };
    }

    function renderCrumbs () {
        el_crumbs.innerHTML = '';
        const rootButton = document.createElement('button');
        rootButton.type = 'button';
        rootButton.className = 'files-crumb';
        rootButton.dataset.crumb = '';
        rootButton.textContent = state.root === 'workspace' ? 'Workspace' : 'Home';
        rootButton.addEventListener('click', () => navigate(''));
        el_crumbs.appendChild(rootButton);
        const segments = state.path ? state.path.split('/') : [];
        segments.forEach((segment, index) => {
            const sep = document.createElement('span');
            sep.className = 'files-crumb-sep';
            sep.textContent = '/';
            sep.setAttribute('aria-hidden', 'true');
            el_crumbs.appendChild(sep);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'files-crumb';
            button.dataset.crumb = segments.slice(0, index + 1).join('/');
            button.textContent = segment;
            button.addEventListener('click', () => navigate(button.dataset.crumb));
            el_crumbs.appendChild(button);
        });
    }

    function rowFor (entry) {
        const row = document.createElement('div');
        row.className = 'files-row';
        row.dataset.name = entry.name;
        row.dataset.kind = entry.kind;
        row.tabIndex = 0;
        row.setAttribute('role', 'row');
        const icon = document.createElement('span');
        icon.className = `files-icon files-icon-${entry.outside ? 'link-out' : entry.kind}`;
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = entry.outside ? '⤴' : entry.kind === 'dir' ? '▸' : entry.kind === 'symlink' ? '↗' : '•';
        const name = document.createElement('span');
        name.className = 'files-name';
        name.textContent = entry.name;
        if (entry.outside) name.title = 'This link points outside your workspace and home folder';
        const size = document.createElement('span');
        size.className = 'files-size';
        size.textContent = entry.kind === 'dir' ? '—' : formatSize(entry.size);
        const time = document.createElement('span');
        time.className = 'files-mtime';
        time.textContent = formatTime(entry.mtime);
        row.append(icon, name, size, time);
        if (state.selected === entry.name) row.classList.add('is-selected');
        row.addEventListener('click', () => select(entry));
        row.addEventListener('dblclick', () => openEntry(entry));
        row.addEventListener('keydown', event => {
            if (event.key === 'Enter') { event.preventDefault(); openEntry(entry); }
            else if (event.key === 'F2') { event.preventDefault(); void rename(entry); }
            else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); void removeEntry(entry); }
            else if (event.key === ' ') { event.preventDefault(); select(entry); }
        });
        return row;
    }

    function renderList () {
        el_list.innerHTML = '';
        el_list.setAttribute('aria-busy', state.phase === 'loading' ? 'true' : 'false');
        if (state.phase === 'loading') {
            const loading = document.createElement('div');
            loading.className = 'files-state';
            loading.textContent = 'Loading…';
            el_list.appendChild(loading);
            return;
        }
        if (state.phase === 'refused') {
            const refusal = REFUSALS[state.refusal] ?? REFUSALS.files_failed;
            const box = document.createElement('div');
            box.className = 'files-state files-refusal';
            const title = document.createElement('div');
            title.className = 'files-state-title';
            title.textContent = refusal.title;
            const body = document.createElement('div');
            body.className = 'files-state-body';
            body.textContent = refusal.body;
            box.append(title, body);
            if (refusal.start) {
                const start = document.createElement('button');
                start.type = 'button';
                start.textContent = 'Start your computer';
                start.addEventListener('click', () => { if (typeof ctx.startComputer === 'function') ctx.startComputer(); });
                box.appendChild(start);
            }
            if (refusal.reload) {
                const again = document.createElement('button');
                again.type = 'button';
                again.textContent = 'Try again';
                again.addEventListener('click', () => { void load(); });
                box.appendChild(again);
            }
            el_list.appendChild(box);
            return;
        }
        if (state.entries.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'files-state';
            empty.textContent = state.filter
                ? `Nothing in this folder matches “${state.filter}”.`
                : 'This folder is empty. Drop files here, or use Upload.';
            el_list.appendChild(empty);
            return;
        }
        const frag = document.createDocumentFragment();
        for (const entry of state.entries) frag.appendChild(rowFor(entry));
        el_list.appendChild(frag);
        // A listing is PAGINATED (200 entries a page), so a large folder is
        // usable rather than capped silently: the button says exactly how far
        // through it is, and appends rather than replacing what is on screen.
        if (state.phase === 'ready' && state.entries.length < state.total) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'files-more';
            more.textContent = `Load more (${state.entries.length} of ${state.total})`;
            more.addEventListener('click', () => { void loadMore(); });
            el_list.appendChild(more);
        }
    }

    async function loadMore () {
        if (state.phase !== 'ready' || loading_more) return;
        // 🔴 One page at a time: two quick presses ask for the SAME offset, and
        // both answers would append the same rows.
        loading_more = true;
        try {
            // The page belongs to the folder that asked for it: capture both the
            // folder and the load generation, so a reply that lands after a
            // navigate (or a reload) is discarded instead of appended elsewhere.
            const root = state.root;
            const path = state.path;
            const seq = load_seq;
            const offset = state.entries.length;
            const answer = await api('list', {
                root,
                path,
                offset,
                limit: PAGE_LIMIT,
                sort: state.sort,
                direction: state.direction,
                showHidden: state.showHidden,
                filter: state.filter,
            });
            if (disposed || root !== state.root || path !== state.path || seq !== load_seq) return;
            if (!answer.ok) { setNotice((REFUSALS[answer.code] ?? REFUSALS.files_failed).title, { sticky: true }); return; }
            // A different page landed while this one was in flight: appending now
            // would duplicate or skip rows.
            if (offset !== state.entries.length) return;
            const list = answer.answer;
            state.entries = state.entries.concat(Array.isArray(list.entries) ? list.entries : []);
            state.total = Number.isFinite(list.total) ? list.total : state.entries.length;
            state.scanTruncated = state.scanTruncated || list.scanTruncated === true;
            render();
        } finally {
            loading_more = false;
        }
    }

    function render () {
        el_window.querySelectorAll('[data-root]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.root === state.root)));
        renderCrumbs();
        renderList();
        el_sort.value = state.sort;
        el_order.textContent = state.direction === 'asc' ? 'A–Z' : 'Z–A';
        el_hidden.checked = state.showHidden;
        if (el_filter.value !== state.filter) el_filter.value = state.filter;
        if (!state.notice) el_status.textContent = count_line();
    }

    async function load () {
        if (disposed) return;
        const seq = ++load_seq;
        // A preview still in flight belongs to the folder being left.
        preview_seq += 1;
        state.phase = 'loading';
        state.refusal = null;
        state.selected = null;
        el_preview.hidden = true;
        el_main.classList.remove('has-preview');
        render();
        trace.step('listing');
        const answer = await api('list', {
            root: state.root,
            path: state.path,
            offset: 0,
            limit: PAGE_LIMIT,
            sort: state.sort,
            direction: state.direction,
            showHidden: state.showHidden,
            filter: state.filter,
        });
        if (disposed || seq !== load_seq) return;
        if (!answer.ok) {
            state.phase = 'refused';
            state.refusal = answer.code;
            state.entries = [];
            render();
            // The window is showing a real, named state — that IS content. Only a
            // failed call with nothing to show is a boot error.
            endTrace(answer.code === 'files_failed' || answer.code === 'files_timeout' ? 'error' : 'ok');
            return;
        }
        const list = answer.answer;
        state.entries = Array.isArray(list.entries) ? list.entries : [];
        state.total = Number.isFinite(list.total) ? list.total : state.entries.length;
        state.scanTruncated = list.scanTruncated === true;
        state.roots = { ...state.roots, ...(list.roots && typeof list.roots === 'object' ? list.roots : {}) };
        state.phase = 'ready';
        render();
        endTrace('ok');
    }

    function navigate (path) {
        state.path = path;
        state.selected = null;
        state.filter = '';
        void load();
    }

    async function select (entry) {
        state.selected = entry.name;
        renderList();
        await showPreview(entry);
    }

    /**
     * The preview's action buttons, bound to the root and folder the preview was
     * painted in: a later navigate must never retarget them at another folder.
     */
    function previewButtons (entry, folder, root) {
        const where = { root, folder };
        const actions = document.createElement('div');
        actions.className = 'files-actions';
        const code_folder = entry.kind === 'dir' ? joinPath(folder, entry.name) : parentOf(joinPath(folder, entry.name));
        const code = document.createElement('button');
        code.type = 'button';
        code.textContent = 'Open in Code';
        code.addEventListener('click', () => {
            const target = absolute(code_folder);
            if (!target || plainFolderPath(target) === null) {
                setNotice('Code can’t be opened at this folder yet.');
                return;
            }
            if (typeof ctx.openFolderInCode !== 'function') {
                setNotice('Code isn’t available in this shell.');
                return;
            }
            ctx.openFolderInCode(target);
        });
        actions.appendChild(code);
        if (entry.kind === 'file') {
            const download = document.createElement('button');
            download.type = 'button';
            download.textContent = 'Download';
            download.addEventListener('click', () => { void downloadEntry(entry, where); });
            actions.appendChild(download);
            // 🔴 Distinct names from the functions they call: a `const rename`
            // here and `rename(entry)` in its own handler would call the BUTTON.
            const rename_button = document.createElement('button');
            rename_button.type = 'button';
            rename_button.textContent = 'Rename';
            rename_button.addEventListener('click', () => { void rename(entry, where); });
            actions.appendChild(rename_button);
            const move_button = document.createElement('button');
            move_button.type = 'button';
            move_button.textContent = 'Move';
            move_button.addEventListener('click', () => { void moveEntry(entry, where); });
            actions.appendChild(move_button);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'is-danger';
        remove.textContent = 'Delete';
        remove.addEventListener('click', () => { void removeEntry(entry, where); });
        actions.appendChild(remove);
        return actions;
    }

    async function showPreview (entry) {
        // 🔴 A preview belongs to ONE entry in ONE folder. Capture both and give
        // this call a sequence number, so a response that lands after a navigate
        // (or another selection) is dropped instead of painting stale controls.
        const seq = ++preview_seq;
        const root = state.root;
        const folder = state.path;
        const path = joinPath(folder, entry.name);
        if (object_url) { URL.revokeObjectURL(object_url); object_url = null; }
        el_preview.hidden = false;
        el_main.classList.add('has-preview');
        el_preview.innerHTML = '';
        const head = document.createElement('div');
        head.className = 'files-preview-head';
        head.textContent = entry.name;
        el_preview.appendChild(head);

        if (entry.outside) {
            const note = document.createElement('div');
            note.className = 'files-preview-note';
            note.textContent = REFUSALS.files_outside_root.body;
            el_preview.append(note, previewButtons(entry, folder, root));
            return;
        }
        if (entry.kind === 'dir') {
            const open = document.createElement('button');
            open.type = 'button';
            open.textContent = 'Open folder';
            open.addEventListener('click', () => navigate(path));
            const actions = document.createElement('div');
            actions.className = 'files-actions';
            actions.appendChild(open);
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'is-danger';
            del.textContent = 'Delete';
            del.addEventListener('click', () => { void removeEntry(entry, { root, folder }); });
            actions.appendChild(del);
            el_preview.appendChild(actions);
            return;
        }

        const stat = await api('stat', { root, path, sha256: false });
        if (disposed || seq !== preview_seq) return;
        if (!stat.ok) {
            const note = document.createElement('div');
            note.className = 'files-preview-note';
            note.textContent = (REFUSALS[stat.code] ?? REFUSALS.files_failed).body;
            el_preview.append(note, previewButtons(entry, folder, root));
            return;
        }
        const info = document.createElement('div');
        info.className = 'files-preview-meta';
        info.textContent = `${formatSize(stat.answer.size)} · ${formatTime(stat.answer.mtime)}`;
        el_preview.appendChild(info);

        if (entry.kind === 'file' && IMAGE_EXT.test(entry.name) && stat.answer.size <= MAX_FILE_BYTES) {
            const bytes = await readAll(path, stat.answer.size, root);
            if (disposed || seq !== preview_seq) return;
            if (bytes.ok) {
                const blob = new Blob([bytes.bytes], { type: 'application/octet-stream' });
                object_url = URL.createObjectURL(blob);
                const image = document.createElement('img');
                image.className = 'files-preview-image';
                image.alt = entry.name;
                image.src = object_url;
                el_preview.appendChild(image);
            } else {
                const note = document.createElement('div');
                note.className = 'files-preview-note';
                note.textContent = (REFUSALS[bytes.code] ?? REFUSALS.files_failed).body;
                el_preview.appendChild(note);
            }
        } else if (entry.kind === 'file' && (TEXT_EXT.test(entry.name) || stat.answer.size <= TEXT_PREVIEW_BYTES) && stat.answer.size <= TEXT_PREVIEW_BYTES) {
            const bytes = await readAll(path, stat.answer.size, root);
            if (disposed || seq !== preview_seq) return;
            if (bytes.ok) {
                const pre = document.createElement('pre');
                pre.className = 'files-preview-text';
                pre.textContent = new TextDecoder('utf-8', { fatal: false }).decode(bytes.bytes);
                el_preview.appendChild(pre);
            } else {
                const note = document.createElement('div');
                note.className = 'files-preview-note';
                note.textContent = (REFUSALS[bytes.code] ?? REFUSALS.files_failed).body;
                el_preview.appendChild(note);
            }
        } else if (entry.kind === 'file' && stat.answer.size > MAX_FILE_BYTES) {
            const note = document.createElement('div');
            note.className = 'files-preview-note';
            note.textContent = REFUSALS.files_too_large.body;
            el_preview.appendChild(note);
        } else {
            const note = document.createElement('div');
            note.className = 'files-preview-note';
            note.textContent = 'No preview for this kind of file. Open it in Code, or download it.';
            el_preview.appendChild(note);
        }
        el_preview.appendChild(previewButtons(entry, folder, root));
    }

    /**
     * Read a whole file in 64 KiB chunks, from ONE root and ONE version of the
     * file. A listing's `size` can be stale, and a file can be rewritten between
     * chunks with the same byte length: both would hand back bytes that are not
     * the file the person asked for, so `size` and the file's version must hold
     * throughout. The version is `mtimeNs` — the Worker's nanosecond stamp, as
     * digits — because a whole-second `mtime` does not move when a file is
     * rewritten inside the same second; `mtime` is the fallback for a Worker
     * that predates the stamp.
     */
    async function readAll (path, size, root = state.root) {
        if (size > MAX_FILE_BYTES) return { ok: false, code: 'files_too_large' };
        const parts = [];
        let offset = 0;
        let version = null;
        // A listing's zero is still ONE question — the empty read. Without it a
        // file that grew since the listing would download as zero bytes, with no
        // request made and no size to compare against.
        while (offset < size || version === null) {
            const want = Math.min(CHUNK_BYTES, Math.max(size - offset, 1));
            const answer = await api('get', { root, path, offset, length: want });
            if (!answer.ok) return { ok: false, code: answer.code };
            if (answer.answer.size !== size) return { ok: false, code: 'files_changed' };
            // The Worker clamps a read to the end of the file: an empty file
            // answers length 0 to a one-byte request, and that is the only
            // length a zero-byte read may come back with.
            if (answer.answer.length !== Math.min(want, size - offset)) return { ok: false, code: 'files_changed' };
            const stamp = answer.answer.mtimeNs ?? answer.answer.mtime;
            if (version === null) version = stamp;
            else if (stamp !== version) return { ok: false, code: 'files_changed' };
            parts.push(fromBase64(answer.answer.content));
            offset += answer.answer.length;
        }
        const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
        let at = 0;
        for (const part of parts) { bytes.set(part, at); at += part.length; }
        return { ok: true, bytes };
    }

    async function downloadEntry (entry, where = here()) {
        const path = joinPath(where.folder, entry.name);
        setNotice(`Preparing ${entry.name}…`);
        const bytes = await readAll(path, entry.size, where.root);
        if (disposed) return;
        if (!bytes.ok) { setNotice((REFUSALS[bytes.code] ?? REFUSALS.files_failed).title); return; }
        const blob = new Blob([bytes.bytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = entry.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        setNotice(`Downloaded ${entry.name}.`);
    }

    // ── dialogs ─────────────────────────────────────────────────────────────
    function closeDialog (value) {
        el_dialog.hidden = true;
        el_dialog.innerHTML = '';
        const done = dialog_close;
        dialog_close = null;
        if (done) done(value);
    }

    function openDialog ({ title, body, fields = [], confirm, danger = false }) {
        // One dialog at a time. Files stays interactive behind the panel, so a
        // second action would otherwise overwrite the only resolver: the first
        // operation would wait forever with its prompt silently gone. Replacing
        // the panel CANCELS what it held, exactly as Escape would.
        if (dialog_close) closeDialog(null);
        return new Promise(resolve => {
            el_dialog.innerHTML = '';
            el_dialog.hidden = false;
            const heading = document.createElement('div');
            heading.className = 'files-dialog-title';
            heading.textContent = title;
            el_dialog.appendChild(heading);
            if (body) {
                const text = document.createElement('div');
                text.className = 'files-dialog-body';
                text.textContent = body;
                el_dialog.appendChild(text);
            }
            const inputs = fields.map(field => {
                const label = document.createElement('label');
                label.className = 'files-dialog-field';
                label.textContent = field.label;
                const input = document.createElement('input');
                input.type = 'text';
                input.value = field.value ?? '';
                input.maxLength = field.maxLength ?? 255;
                input.spellcheck = false;
                input.autocomplete = 'off';
                label.appendChild(input);
                el_dialog.appendChild(label);
                return input;
            });
            const actions = document.createElement('div');
            actions.className = 'files-actions';
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.textContent = 'Cancel';
            cancel.addEventListener('click', () => closeDialog(null));
            const ok = document.createElement('button');
            ok.type = 'button';
            ok.className = danger ? 'is-danger' : 'is-primary';
            ok.textContent = confirm;
            ok.addEventListener('click', () => {
                if (fields.length) closeDialog(inputs[0].value.trim());
                else closeDialog(true);
            });
            actions.append(cancel, ok);
            el_dialog.appendChild(actions);
            el_dialog.onkeydown = event => {
                if (event.key === 'Escape') { event.preventDefault(); closeDialog(null); }
                else if (event.key === 'Enter') { event.preventDefault(); ok.click(); }
            };
            dialog_close = resolve;
            if (inputs[0]) { inputs[0].focus(); inputs[0].select(); } else ok.focus();
        });
    }

    const confirmDialog = ({ title, body, confirm = 'Delete', danger = false }) => openDialog({ title, body, confirm, danger });

    // ── operations ──────────────────────────────────────────────────────────
    async function report (answer, success) {
        if (answer.ok) { setNotice(success); await load(); return true; }
        const refusal = REFUSALS[answer.code] ?? REFUSALS.files_failed;
        setNotice(refusal.title, { sticky: true });
        return false;
    }

    // 🔴 Every operation below captures root, folder and target BEFORE it opens a
    // dialog. Files stays interactive behind the dialog, so reading `state` after
    // the await would let a navigate retarget the confirmed action.
    async function newFolder () {
        const where = here();
        const name = await openDialog({ title: 'New folder', body: `In ${where.folder || (where.root === 'workspace' ? 'Workspace' : 'Home')}`, fields: [{ label: 'Name', value: '' }], confirm: 'Create' });
        if (name === null) return;
        if (!isPlainName(name)) { setNotice('Use a plain folder name — no slashes, no “..”.'); return; }
        const answer = await api('mkdir', { root: where.root, path: joinPath(where.folder, name) });
        await report(answer, `Created ${name}.`);
    }

    async function rename (entry, where = here()) {
        const name = await openDialog({ title: 'Rename', body: entry.name, fields: [{ label: 'New name', value: entry.name }], confirm: 'Rename' });
        if (name === null || name === entry.name) return;
        if (!isPlainName(name)) { setNotice('Use a plain file name — no slashes, no “..”.'); return; }
        const answer = await api('move', {
            root: where.root,
            from: joinPath(where.folder, entry.name),
            to: joinPath(where.folder, name),
            toRoot: where.root,
        });
        await report(answer, `Renamed to ${name}.`);
    }

    async function moveEntry (entry, where = here()) {
        const destination = await openDialog({ title: 'Move', body: `Where should “${entry.name}” go?`, fields: [{ label: 'Folder (relative to this root; empty is the root)', value: where.folder }], confirm: 'Move' });
        if (destination === null) return;
        const cleaned = destination.replace(/^\/+|\/+$/g, '');
        if (cleaned !== '' && cleaned.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
            setNotice('That folder path isn’t allowed.');
            return;
        }
        const answer = await api('move', {
            root: where.root,
            from: joinPath(where.folder, entry.name),
            to: joinPath(cleaned, entry.name),
            toRoot: where.root,
        });
        await report(answer, `Moved ${entry.name}.`);
    }

    async function removeEntry (entry, where = here()) {
        const root = where.root;
        const path = joinPath(where.folder, entry.name);
        const ok = await confirmDialog({
            title: `Delete “${entry.name}”?`,
            body: entry.kind === 'dir' ? 'The folder and everything inside it will be removed. This cannot be undone.' : 'This cannot be undone.',
            confirm: 'Delete', danger: true,
        });
        if (ok !== true) return;
        const answer = await api('delete', { root, path });
        // Only the view the confirmation was opened in may drop its preview.
        if (answer.ok && state.root === root && state.path === where.folder) {
            el_preview.hidden = true;
            el_main.classList.remove('has-preview');
            state.selected = null;
        }
        await report(answer, `Deleted ${entry.name}.`);
    }

    /** Open a row: a folder navigates, a file previews, a link is refused visibly. */
    function openEntry (entry) {
        if (entry.outside) { setNotice(REFUSALS.files_outside_root.title); return; }
        if (entry.kind === 'dir') { navigate(joinPath(state.path, entry.name)); return; }
        void select(entry);
    }

    // ── upload ──────────────────────────────────────────────────────────────
    /**
     * The name an upload is written under before it is published: hidden, short,
     * and never the destination. `isPlainName` already keeps the segment within
     * 255 bytes; the slice keeps the staged name inside that too.
     */
    /** UTF-8 length of one code point, for the byte budget below. */
    const pointBytes = point => {
        const code = point.codePointAt(0);
        if (code < 0x80) return 1;
        if (code < 0x800) return 2;
        return code < 0x10000 ? 3 : 4;
    };

    /**
     * The hidden name an upload is staged under, built from the destination's
     * own. Code point by code point and within a BYTE budget: a slice of UTF-16
     * units can cut a surrogate pair in half, which is a path the Worker must
     * refuse, and a name of emoji is four bytes per character — 120 of them
     * would not fit in the 255-byte segment the destination itself may use.
     * 200 leaves room for `.upload-xxxxxx.part` and the `.old` copy beside it.
     */
    const stagedName = name => {
        let base = '.';
        let bytes = 1;
        for (const point of name) {
            const size = pointBytes(point);
            if (bytes + size > 200) break;
            base += point;
            bytes += size;
        }
        return `${base}.upload-${Math.random().toString(36).slice(2, 8)}.part`;
    };

    /**
     * Publish a fully written staged file as `path`. The destination changes
     * only once every chunk is on disk: a replacement is moved aside first and
     * put back if the publish fails, so a failed upload can neither leave a
     * half-written file looking finished nor destroy what was already there.
     */
    async function publishUpload (root, staged, path, replacing) {
        if (!replacing) {
            const moved = await api('move', { root, from: staged, to: path, toRoot: root });
            return moved.ok ? null : moved.code;
        }
        // The copy moved aside stays in the destination's OWN folder: a bare
        // name here would land it in the root, a folder away, and leave the
        // stray there if the app died before deleting it.
        const kept = `${staged}.old`;
        const aside = await api('move', { root, from: path, to: kept, toRoot: root });
        if (!aside.ok) return aside.code;
        const moved = await api('move', { root, from: staged, to: path, toRoot: root });
        if (!moved.ok) {
            await api('move', { root, from: kept, to: path, toRoot: root });
            return moved.code;
        }
        await api('delete', { root, path: kept });
        return null;
    }

    async function uploadFiles (fileList) {
        const files = [...fileList].filter(file => file && isPlainName(file.name));
        if (!files.length) { setNotice('No upload: a file name with a slash or a control character is not allowed.'); return; }
        // The bytes belong to the folder the drop landed in: a navigate or a
        // root switch mid-upload must not redirect them into another one.
        const root = state.root;
        const folder = state.path;
        if (root === 'home') {
            const large = files.filter(file => file.size > HOME_WARN_BYTES);
            if (large.length) {
                const proceed = await confirmDialog({
                    title: 'Upload into your home folder?',
                    body: `Your home folder is saved with your computer's system layer, which is smaller than the workspace. ${large.map(file => `“${file.name}”`).join(', ')} ${large.length === 1 ? 'is' : 'are'} over ${formatSize(HOME_WARN_BYTES)}. Uploading to Workspace is safer for large files.`,
                    confirm: 'Upload here',
                });
                if (proceed !== true) return;
            }
        }
        // 🔴 A name that is already here means REPLACING it, so ask before a
        // single byte is written. A reload cannot answer this: the folder may
        // hold more than one page, and the answer has to be about this upload.
        const uploadable = [];
        const replaceList = [];
        for (const file of files) {
            const probe = await api('stat', { root, path: joinPath(folder, file.name) });
            if (disposed) return;
            if (probe.ok && probe.answer.kind === 'dir') {
                setNotice(`“${file.name}” is a folder here, so nothing was written to it.`, { sticky: true });
                continue;
            }
            if (probe.ok) replaceList.push(file);
            uploadable.push(file);
        }
        if (replaceList.length) {
            const names = replaceList.map(file => `“${file.name}”`).join(', ');
            const proceed = await confirmDialog({
                title: replaceList.length === 1 ? `Replace ${names}?` : 'Replace existing files?',
                body: `${names} ${replaceList.length === 1 ? 'is' : 'are'} already here, and replacing ${replaceList.length === 1 ? 'it' : 'them'} cannot be undone.`,
                confirm: 'Replace',
            });
            if (proceed !== true) { setNotice('Nothing was replaced.'); return; }
        }
        let uploaded = 0;
        for (const file of uploadable) {
            if (file.size > MAX_FILE_BYTES) {
                setNotice(`“${file.name}” is ${formatSize(file.size)} — Files handles up to ${formatSize(MAX_FILE_BYTES)}. Nothing was written.`, { sticky: true });
                continue;
            }
            const path = joinPath(folder, file.name);
            // Every chunk lands in the staged copy; the destination is only
            // touched by `publishUpload` once the whole file has been written.
            const staged = joinPath(folder, stagedName(file.name));
            let offset = 0;
            let first = true;
            let failed = null;
            if (file.size === 0) {
                const answer = await api('put', { root, path: staged, mode: 'create', content: '', sha256: EMPTY_SHA256 });
                if (!answer.ok) failed = answer.code;
            }
            while (!failed && offset < file.size) {
                const slice = file.slice(offset, Math.min(offset + CHUNK_BYTES, file.size));
                const bytes = new Uint8Array(await slice.arrayBuffer());
                const digest = await sha256Hex(bytes);
                setNotice(`Uploading ${file.name} — ${Math.round((offset / file.size) * 100)}%`, { sticky: true });
                const answer = await api('put', {
                    root,
                    path: staged,
                    mode: first ? 'create' : 'append',
                    content: toBase64(bytes),
                    sha256: digest,
                });
                if (!answer.ok) { failed = answer.code; break; }
                offset += bytes.length;
                first = false;
            }
            if (!failed) failed = await publishUpload(root, staged, path, replaceList.includes(file));
            if (failed) {
                // Best effort: a staged file that never got published must not
                // stay behind as a half-finished file the person did not ask for.
                await api('delete', { root, path: staged });
                setNotice(`${REFUSALS[failed]?.title ?? REFUSALS.files_failed.title} (${file.name})`, { sticky: true });
            } else {
                uploaded += 1;
            }
        }
        if (uploaded) setNotice(`Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}.`);
        await load();
    }

    async function pickFiles () {
        el_picker.value = '';
        el_picker.click();
    }

    // ── wiring ──────────────────────────────────────────────────────────────
    const on = (selector, event, handler) => {
        el_window.querySelectorAll(selector).forEach(node => node.addEventListener(event, handler));
    };
    on('[data-root]', 'click', event => {
        const root = event.currentTarget.dataset.root;
        if (root === state.root) return;
        state.root = root;
        state.path = '';
        state.filter = '';
        state.selected = null;
        el_preview.hidden = true;
        void load();
    });
    on('[data-action="refresh"]', 'click', () => { void load(); });
    on('[data-action="mkdir"]', 'click', () => { void newFolder(); });
    on('[data-action="upload"]', 'click', () => { void pickFiles(); });
    on('[data-action="order"]', 'click', () => {
        state.direction = state.direction === 'asc' ? 'desc' : 'asc';
        void load();
    });
    el_sort.addEventListener('change', () => { state.sort = el_sort.value; void load(); });
    el_hidden.addEventListener('change', () => { state.showHidden = el_hidden.checked; void load(); });
    let filter_timer = null;
    el_filter.addEventListener('input', () => {
        clearTimeout(filter_timer);
        filter_timer = setTimeout(() => { state.filter = el_filter.value.trim(); void load(); }, 180);
    });
    el_picker.addEventListener('change', () => { void uploadFiles(el_picker.files); });

    // Drag and drop, bounded to this window's own subtree.
    let drag_depth = 0;
    el_root.addEventListener('dragenter', event => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        drag_depth += 1;
        el_drop.hidden = false;
        el_drop.querySelector('b').textContent = state.path || (state.root === 'workspace' ? 'Workspace' : 'Home');
    });
    el_root.addEventListener('dragover', event => {
        if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
    });
    el_root.addEventListener('dragleave', () => {
        drag_depth = Math.max(0, drag_depth - 1);
        if (drag_depth === 0) el_drop.hidden = true;
    });
    el_root.addEventListener('drop', event => {
        if (!event.dataTransfer?.files?.length) return;
        event.preventDefault();
        drag_depth = 0;
        el_drop.hidden = true;
        void uploadFiles(event.dataTransfer.files);
    });

    void load();
    return el_window;
}
