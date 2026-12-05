// files-test.mjs — EZiL-authored. Issue #455.
//
// The Files window against the SHIPPED bundle in a DOM (the same rule the other
// `*-test.mjs` suites follow: the committed bundle, not the source in
// isolation). Every call the window makes to `/api/shell/files/*` is served by
// an in-memory fake of the seven routes, so this file proves the window's own
// contract — what it asks for, what it shows, and what it refuses — rather than
// re-testing the Worker (that is `worker/src/files*.test.ts`).
//
// Run:  node shell/ezil/apps/files-test.mjs
//       (after shell/build-shell.sh)
//
// What it covers:
//   1. the app is resolved and reachable (shell_local, pinned, in the Start list)
//   2. a folder lists, hidden files stay hidden until asked, sizes and dates paint
//   3. a folder row navigates; breadcrumbs and a second listing follow
//   4. the filter is applied server-side for THIS folder only
//   5. a text file previews inline; the bytes come from chunked `get`s
//   6. a non-previewable file offers Open in Code and Download
//   7. New folder, Rename, Move and Delete each call their route and reload
//   8. an upload is STAGED: chunked `create`/`append` with a per-chunk SHA-256
//      into a hidden `.…part` name, published with one move once it is whole;
//      replacing an existing file asks first, and the old file is moved aside
//      and restored on failure
//   9. a file above 8 MiB is refused before any `put`, a download of a file
//      that grew since the listing is refused, Delete on a focused row opens
//      the confirmation, and a stale Load more page is discarded
//  10. a stopped computer, an AWS refusal and a hard failure each paint a real
//      state, and the boot trace says `ok` for the first two and `error` for the
//      last — exactly one `boot_summary` per open, either way

import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const OS = process.env.EZIL_SHELL_OUT_DIR || path.resolve(here, '../../../app/public/os');

for (const f of ['icons.js', 'bundle.min.js', 'bundle.min.css']) {
    if (!fs.existsSync(path.join(OS, f))) {
        console.error(`missing ${path.join(OS, f)} — run shell/build-shell.sh first`);
        process.exit(2);
    }
}

const checks = [];
const push = (name, pass, detail = '') => {
    checks.push({ name, pass: !!pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
    return !!pass;
};

const dom = new JSDOM(
    `<!doctype html><html><head><style>${fs.readFileSync(`${OS}/bundle.min.css`, 'utf8')}</style></head>
     <body><div class="desktop"></div></body></html>`,
    { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://ezil.local/os' },
);
const { window } = dom;
// jsdom ships neither WebCrypto's digest nor object URLs; the window needs both.
// jsdom 30 exposes `crypto` as a getter-only property, so it is defined, not assigned.
Object.defineProperty(window, 'crypto', {
    configurable: true,
    value: { getRandomValues: a => webcrypto.getRandomValues(a), subtle: webcrypto.subtle, randomUUID: () => webcrypto.randomUUID() },
});
const objectUrls = [];
const revoked = [];
Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: () => { objectUrls.push('blob:ezil-files-test'); return 'blob:ezil-files-test'; } });
Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: url => revoked.push(url) });
/** Per-op artificial latency, so a navigate can race a request deterministically. */
const delays = { list: 0, stat: 0, get: 0 };
/** When true, each `get` reports a newer mtime: a file rewritten between chunks. */
let mtimeSplit = false;
/** When true, `mtime` stays put and only `mtimeNs` moves: a SAME-second rewrite. */
let mtimeNanoSplit = false;
/** When true, only the first `get` of a read carries `mtimeNs` — a dropped stamp. */
let stampDropped = false;
let mtimeTick = 0;

const settle = (ms = 12) => new Promise(resolve => setTimeout(resolve, ms));
/**
 * Wait for a condition instead of for a fixed number of milliseconds: a CI
 * runner is slower than a laptop, and a test that only passes when a preview
 * painted inside 60 ms is a test of the machine, not of the app.
 */
const until = async (predicate, ms = 2_000) => {
    for (let waited = 0; waited <= ms; waited += 10) {
        if (predicate()) return true;
        await settle(10);
    }
    return predicate();
};
const encode = bytes => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
};
const decode = text => {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};
const utf8 = text => new TextEncoder().encode(text);
const hex = async bytes => [...new Uint8Array(await webcrypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');

// ── the fake computer ───────────────────────────────────────────────────────
// `dirs` is a Map of "<root>:<path>" -> Map(name -> { kind, size, mtime });
// `blobs` is a Map of "<root>:<path>" -> Uint8Array for file contents.
const MTIME = 1_767_225_600; // 2026-01-01T00:00:00Z
let dirs;
let blobs;
const key = (root, p) => `${root}:${p}`;

function seed() {
    dirs = new Map();
    blobs = new Map();
    for (const [root, folders] of Object.entries({
        workspace: ['', 'docs', 'many'],
        home: [''],
    })) {
        for (const folder of folders) dirs.set(key(root, folder), new Map());
    }
    const add = (root, folder, name, entry) => dirs.get(key(root, folder)).set(name, entry);
    add('workspace', '', 'docs', { kind: 'dir', size: 0, mtime: MTIME });
    add('workspace', '', 'many', { kind: 'dir', size: 0, mtime: MTIME });
    for (let i = 0; i < 250; i += 1) add('workspace', 'many', `file-${String(i).padStart(4, '0')}.txt`, { kind: 'file', size: 1, mtime: MTIME });
    add('workspace', '', 'hello.txt', { kind: 'file', size: 11, mtime: MTIME });
    add('workspace', '', '.env', { kind: 'file', size: 5, mtime: MTIME });
    add('workspace', 'docs', 'q1.md', { kind: 'file', size: 5, mtime: MTIME });
    add('workspace', 'docs', 'notes.bin', { kind: 'file', size: 5, mtime: MTIME });
    add('workspace', 'docs', 'pic.png', { kind: 'file', size: 4, mtime: MTIME });
    add('workspace', 'docs', 'blank.txt', { kind: 'file', size: 0, mtime: MTIME });
    add('home', '', 'todo.txt', { kind: 'file', size: 4, mtime: MTIME });
    blobs.set(key('workspace', 'hello.txt'), utf8('hello world'));
    blobs.set(key('workspace', '.env'), utf8('A=1\n'));
    blobs.set(key('workspace', 'docs/q1.md'), utf8('# q1\n'));
    blobs.set(key('workspace', 'docs/notes.bin'), utf8('plain'));
    blobs.set(key('workspace', 'docs/pic.png'), utf8('PNG!'));
    blobs.set(key('workspace', 'docs/blank.txt'), new Uint8Array(0));
    blobs.set(key('home', 'todo.txt'), utf8('todo'));
}
seed();

const calls = [];
const refusals = { list: null, stat: null };
const json = (payload, status = 200) => ({ ok: status < 400, status, json: async () => payload, text: async () => JSON.stringify(payload) });

function listAnswer(root, folder, body) {
    const entries = [...(dirs.get(key(root, folder)) ?? new Map())]
        .map(([name, entry]) => ({ name, ...entry }))
        .filter(entry => body.showHidden === true || !entry.name.startsWith('.'))
        .filter(entry => !body.filter || entry.name.toLowerCase().includes(String(body.filter).toLowerCase()));
    const sort = body.sort === 'size' ? (a, b) => a.size - b.size : body.sort === 'modified' ? (a, b) => a.mtime - b.mtime : (a, b) => a.name.localeCompare(b.name);
    entries.sort(sort);
    if (body.direction === 'desc') entries.reverse();
    return { ok: true, path: folder, entries: entries.slice(body.offset, body.offset + body.limit), total: entries.length, offset: body.offset, scanTruncated: false, roots: { workspace: '/workspace', home: '/root' } };
}

function entryAt(root, p) {
    const folder = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    const name = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
    return dirs.get(key(root, folder))?.get(name) ?? null;
}

window.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('telemetry')) {
        try { sent.push(JSON.parse(opts.body)); } catch { /* not JSON, ignore */ }
        return json({}, 202);
    }
    const match = /^\/api\/shell\/files\/([a-z]+)$/.exec(u);
    if (!match) return json({ ok: false, error: 'files_failed' }, 500);
    const op = match[1];
    const body = JSON.parse(opts.body);
    calls.push({ op, body });
    if (delays[op]) await settle(delays[op]);
    if (refusals[op]) return json({ ok: false, error: refusals[op] }, 409);
    if (op === 'list') return json(listAnswer(body.root, body.path, body));
    if (op === 'stat') {
        const entry = entryAt(body.root, body.path);
        if (!entry) return json({ ok: false, error: 'files_not_found' }, 404);
        return json({ ok: true, path: body.path, kind: entry.kind, size: entry.size, mtime: entry.mtime, mode: 420, symlink: false });
    }
    if (op === 'get') {
        const bytes = blobs.get(key(body.root, body.path));
        if (!bytes) return json({ ok: false, error: 'files_not_found' }, 404);
        const slice = bytes.subarray(body.offset, Math.min(body.offset + body.length, bytes.length));
        if (mtimeSplit || mtimeNanoSplit) mtimeTick += 1;
        const mtime = MTIME + (mtimeSplit ? mtimeTick : 0);
        const carryStamp = !(stampDropped && body.offset > 0);
        // The Worker's version stamp, built as DIGITS on purpose: `mtime * 1e9`
        // is past 2^53, so adding a nanosecond to the float would lose it — the
        // exact reason the Worker sends a string and not a number.
        const mtimeNs = `${mtime}${String(mtimeNanoSplit ? mtimeTick : 0).padStart(9, '0')}`;
        return json({ ok: true, path: body.path, size: bytes.length, mtime, ...(carryStamp ? { mtimeNs } : {}), offset: body.offset, length: slice.length, sha256: await hex(slice), content: encode(slice) });
    }
    if (op === 'put') {
        const k = key(body.root, body.path);
        const chunk = decode(body.content);
        if (body.mode === 'create') blobs.set(k, chunk.slice());
        else {
            const prior = blobs.get(k) ?? new Uint8Array(0);
            const grown = new Uint8Array(prior.length + chunk.length);
            grown.set(prior, 0);
            grown.set(chunk, prior.length);
            blobs.set(k, grown);
        }
        const folder = body.path.includes('/') ? body.path.slice(0, body.path.lastIndexOf('/')) : '';
        const name = body.path.includes('/') ? body.path.slice(body.path.lastIndexOf('/') + 1) : body.path;
        dirs.get(key(body.root, folder))?.set(name, { kind: 'file', size: blobs.get(k).length, mtime: MTIME });
        return json({ ok: true, path: body.path, size: blobs.get(k).length, mtime: MTIME });
    }
    if (op === 'mkdir') {
        dirs.set(key(body.root, body.path), new Map());
        const folder = body.path.includes('/') ? body.path.slice(0, body.path.lastIndexOf('/')) : '';
        const name = body.path.includes('/') ? body.path.slice(body.path.lastIndexOf('/') + 1) : body.path;
        dirs.get(key(body.root, folder))?.set(name, { kind: 'dir', size: 0, mtime: MTIME });
        return json({ ok: true, path: body.path });
    }
    if (op === 'move') {
        const entry = entryAt(body.root, body.from);
        if (!entry) return json({ ok: false, error: 'files_not_found' }, 404);
        const fromFolder = body.from.includes('/') ? body.from.slice(0, body.from.lastIndexOf('/')) : '';
        const fromName = body.from.includes('/') ? body.from.slice(body.from.lastIndexOf('/') + 1) : body.from;
        const toFolder = body.to.includes('/') ? body.to.slice(0, body.to.lastIndexOf('/')) : '';
        const toName = body.to.includes('/') ? body.to.slice(body.to.lastIndexOf('/') + 1) : body.to;
        dirs.get(key(body.root, fromFolder))?.delete(fromName);
        dirs.get(key(body.root, toFolder))?.set(toName, entry);
        const bytes = blobs.get(key(body.root, body.from));
        if (bytes) { blobs.delete(key(body.root, body.from)); blobs.set(key(body.root, body.to), bytes); }
        return json({ ok: true, from: body.from, to: body.to });
    }
    if (op === 'delete') {
        const folder = body.path.includes('/') ? body.path.slice(0, body.path.lastIndexOf('/')) : '';
        const name = body.path.includes('/') ? body.path.slice(body.path.lastIndexOf('/') + 1) : body.path;
        dirs.get(key(body.root, folder))?.delete(name);
        dirs.delete(key(body.root, body.path));
        blobs.delete(key(body.root, body.path));
        return json({ ok: true, path: body.path });
    }
    return json({ ok: false, error: 'files_failed' }, 400);
};

const sent = [];
function bootSummaries(name) {
    return sent.flatMap(batch => batch.events ?? []).filter(event => event.eventClass === 'boot_summary' && event.site === `ezil-os:trace#${name}`);
}
const forceFlush = () => window.dispatchEvent(new window.Event('pagehide'));

window.__EZIL_BOOT__ = {
    user: { id: 'u-files-test' },
    desktopState: { endpoints: { telemetry: 'https://telemetry.invalid/api/shell/telemetry' } },
};
// `icons.js` is not evaluated by the trace harness, but the Start menu renders
// app icons; loading it keeps every reachability assertion honest.
window.eval(fs.readFileSync(`${OS}/bundle.min.js`, 'utf8'));

const computer = { id: 'c-1', name: 'My computer', slot: 1, createdAt: new Date().toISOString(), lastOpenedAt: null, isNew: false };
const client = { payload: window.__EZIL_BOOT__, computer, desktopState: {} };

// ═══════════════════════════════════════════════════════════════════════════
// 1. Reachability: resolved even when the server list omits it, pinned, and in
//    the launcher. A shell-local app is one the server cannot withhold.
// ═══════════════════════════════════════════════════════════════════════════
const resolved = window.ezil.registry.resolve({ apps: [{ id: 'desktop', name: 'Browser', icon: 'desktop', kind: 'desktop' }] });
push('files resolves against a server app list that does NOT include it (shell_local)', resolved.some(app => app.id === 'files'));
const descriptor = window.ezil.registry.getApp('files');
push('the files descriptor is pinned and single-instance', descriptor?.pinned === true && descriptor?.single_instance === true);
push('the files descriptor declares it owns its boot trace', descriptor?.owns_boot_trace === true);
push('the files icon is an inline EZiL SVG data URI', /^data:image\/svg\+xml/.test(descriptor?.icon ?? ''), (descriptor?.icon ?? '').slice(0, 32));

// ═══════════════════════════════════════════════════════════════════════════
// 2. A folder lists: names, sizes, dates; hidden files stay hidden until asked.
// ═══════════════════════════════════════════════════════════════════════════
await window.ezil.registry.launch('files', client);
await settle(40);
let win = window.document.querySelector('.window[data-app="files"]');
push('launching files builds its window', !!win);
push('the window is titled Files', win?.querySelector('.window-head-title')?.textContent?.trim() === 'Files', win?.querySelector('.window-head-title')?.textContent);
const rows = () => [...(win?.querySelectorAll('.files-row') ?? [])].map(row => row.dataset.name);
push('the first listing paints the workspace root', JSON.stringify(rows()) === JSON.stringify(['docs', 'hello.txt', 'many']), JSON.stringify(rows()));
push('.env is hidden until "Show hidden" is on', !rows().includes('.env'));
forceFlush();
await settle(30);
const opens = bootSummaries('files');
push('🔴 exactly one boot_summary for one files open', opens.length === 1, `${opens.length} sent`);
push('the files open reports ok once the first listing painted', opens[0]?.outcome === 'ok', opens[0]?.outcome);
push('the trace carries the listing phase', /(^|,)listing:\d+/.test(opens[0]?.attrs?.phases ?? ''), opens[0]?.attrs?.phases);

win.querySelector('.files-hidden input').checked = true;
win.querySelector('.files-hidden input').dispatchEvent(new window.Event('change'));
await settle(30);
push('Show hidden asks the server for hidden entries and paints .env', rows().includes('.env'), JSON.stringify(rows()));
push('the list request names the root, the folder and the sort', calls.some(call => call.op === 'list' && call.body.root === 'workspace' && call.body.path === '' && call.body.sort === 'name'));

// ═══════════════════════════════════════════════════════════════════════════
// 3. A folder row navigates, and the breadcrumbs follow.
// ═══════════════════════════════════════════════════════════════════════════
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(35);
push('opening a folder lists THAT folder', rows().includes('q1.md') && calls.some(call => call.op === 'list' && call.body.path === 'docs'), JSON.stringify(rows()));
push('breadcrumbs name the workspace root and the folder', [...win.querySelectorAll('.files-crumb')].map(node => node.textContent).join('/') === 'Workspace/docs',
    [...win.querySelectorAll('.files-crumb')].map(node => node.textContent).join('/'));

// 3b. A folder larger than one page: 200 rows, a Load more that says how far
//     through it is, and an append (never a replacement) when it is pressed.
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(35);
win.querySelector('.files-row[data-name="many"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(60);
push('a 250-entry folder paints one 200-row page', rows().length === 200, `${rows().length} rows`);
push('and says it is showing 200 of 250', /200 of 250/.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);
win.querySelector('.files-more').click();
await settle(60);
push('Load more appends the rest instead of replacing the page', rows().length === 250, `${rows().length} rows`);
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(30);
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(35);

// ═══════════════════════════════════════════════════════════════════════════
// 4. The filter is a server-side question about the CURRENT folder.
// ═══════════════════════════════════════════════════════════════════════════
const filter = win.querySelector('.files-filter input');
filter.value = 'q1';
filter.dispatchEvent(new window.Event('input'));
await settle(260);
push('the filter is sent with the current folder', calls.some(call => call.op === 'list' && call.body.path === 'docs' && call.body.filter === 'q1'));
push('the filter narrows the painted rows', JSON.stringify(rows()) === JSON.stringify(['q1.md']), JSON.stringify(rows()));
filter.value = '';
filter.dispatchEvent(new window.Event('input'));
await settle(260);

// ═══════════════════════════════════════════════════════════════════════════
// 5. A text file previews inline, assembled from chunked gets.
// ═══════════════════════════════════════════════════════════════════════════
win.querySelector('.files-row[data-name="q1.md"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(35);
push('a text file previews its content', win.querySelector('.files-preview-text')?.textContent === '# q1\n', JSON.stringify(win.querySelector('.files-preview-text')?.textContent));
push('the preview came from a get of that path', calls.some(call => call.op === 'get' && call.body.path === 'docs/q1.md' && call.body.offset === 0));
push('the preview offers Open in Code and Download', [...win.querySelectorAll('.files-preview .files-actions button')].map(node => node.textContent).includes('Open in Code')
    && [...win.querySelectorAll('.files-preview .files-actions button')].map(node => node.textContent).includes('Download'));

// ═══════════════════════════════════════════════════════════════════════════
// 6. Rename and delete go through the routes, and the folder reloads.
// ═══════════════════════════════════════════════════════════════════════════
const moveButton = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Rename');
moveButton.click();
await settle(10);
const renameInput = win.querySelector('.files-dialog input');
renameInput.value = 'q1-renamed.md';
win.querySelector('.files-dialog .is-primary').click();
await settle(40);
push('Rename issues a move within the same folder', calls.some(call => call.op === 'move' && call.body.from === 'docs/q1.md' && call.body.to === 'docs/q1-renamed.md'));
push('the renamed file is what the reloaded folder shows', rows().includes('q1-renamed.md'), JSON.stringify(rows()));

win.querySelector('.files-row[data-name="q1-renamed.md"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(25);
const deleteButton = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Delete');
deleteButton.click();
await settle(10);
win.querySelector('.files-dialog .is-danger').click();
await settle(40);
push('Delete issues a delete for that path', calls.some(call => call.op === 'delete' && call.body.path === 'docs/q1-renamed.md'));
push('the deleted file is gone from the reloaded folder', !rows().includes('q1-renamed.md'), JSON.stringify(rows()));

// ═══════════════════════════════════════════════════════════════════════════
// 7. New folder goes through mkdir for the CURRENT folder.
// ═══════════════════════════════════════════════════════════════════════════
win.querySelector('[data-action="mkdir"]').click();
await settle(10);
win.querySelector('.files-dialog input').value = 'new-folder';
win.querySelector('.files-dialog .is-primary').click();
await settle(40);
push('New folder issues mkdir under the current folder', calls.some(call => call.op === 'mkdir' && call.body.path === 'docs/new-folder'));
push('the new folder is painted', rows().includes('new-folder'), JSON.stringify(rows()));

// ═══════════════════════════════════════════════════════════════════════════
// 8. An upload: staged, chunked create then append, each chunk proven by its
//    own digest, and published with one move only once it is whole.
// ═══════════════════════════════════════════════════════════════════════════
const dropFile = file => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = { files: [file], types: ['Files'] };
    win.querySelector('.files').dispatchEvent(drop);
};
const big = new Uint8Array(150_000);
for (let i = 0; i < big.length; i += 1) big[i] = (i * 7) % 256;
dropFile(new window.File([big], 'upload.bin', { type: 'application/octet-stream' }));
await settle(250);
const puts = calls.filter(call => call.op === 'put');
const staged = puts[0]?.body.path ?? '';
push('an upload is written to a hidden staged name, never straight to the destination',
    puts.length === 3 && staged !== 'docs/upload.bin' && staged.startsWith('docs/.') && staged.endsWith('.part')
    && puts.every(call => call.body.path === staged), staged);
push('a 150 000-byte upload is three chunks: one create then two appends', puts.length === 3 && puts[0].body.mode === 'create'
    && puts.slice(1).every(call => call.body.mode === 'append'), JSON.stringify(puts.map(call => call.body.mode)));
push('every chunk fits the 64 KiB contract', puts.every(call => decode(call.body.content).length <= 64 * 1024),
    JSON.stringify(puts.map(call => decode(call.body.content).length)));
const expected = [];
for (let offset = 0; offset < big.length; offset += 64 * 1024) expected.push(await hex(big.subarray(offset, Math.min(offset + 64 * 1024, big.length))));
push('🔴 each chunk carries the SHA-256 of exactly the bytes it carries',
    puts.length === expected.length && puts.every((call, index) => call.body.sha256 === expected[index]),
    JSON.stringify(puts.map(call => call.body.sha256.slice(0, 8))));
push('🔴 the staged file is published with a single move, after the last chunk',
    calls.some(call => call.op === 'move' && call.body.from === staged && call.body.to === 'docs/upload.bin'));
const assembled = blobs.get(key('workspace', 'docs/upload.bin'));
let same = assembled?.length === big.length;
if (same) for (let i = 0; i < big.length; i += 1) if (assembled[i] !== big[i]) { same = false; break; }
push('🔴 the fake reassembled exactly the bytes the File held', same === true, `${assembled?.length} bytes`);
push('the uploaded file is painted after the reload', rows().includes('upload.bin'), JSON.stringify(rows()));
push('and no staged file is left in the folder', !rows().some(name => name.includes('.part')), JSON.stringify(rows()));

// 8b. Replacing an existing file asks first. Declining writes nothing; saying
//     yes moves the old file aside, publishes, and only then deletes the copy.
const notesBefore = [...blobs.get(key('workspace', 'docs/notes.bin'))];
const putsBefore = calls.filter(call => call.op === 'put').length;
dropFile(new window.File([utf8('new')], 'notes.bin', { type: 'application/octet-stream' }));
await settle(30);
push('🔴 uploading over an existing file asks before it writes anything',
    !!win.querySelector('.files-dialog') && !win.querySelector('.files-dialog')?.hidden
    && calls.filter(call => call.op === 'put').length === putsBefore, win.querySelector('.files-dialog')?.textContent?.slice(0, 40));
win.querySelectorAll('.files-dialog .files-actions button')[0].click();
await settle(40);
push('declining the replacement writes nothing at all',
    calls.filter(call => call.op === 'put').length === putsBefore
    && JSON.stringify([...blobs.get(key('workspace', 'docs/notes.bin'))]) === JSON.stringify(notesBefore));
push('and says so', /nothing was replaced/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);
dropFile(new window.File([utf8('new')], 'notes.bin', { type: 'application/octet-stream' }));
await settle(30);
win.querySelector('.files-dialog .is-primary').click();
await settle(150);
const replaceCalls = calls.filter(call => call.op === 'put').slice(putsBefore);
const replaceStaged = replaceCalls[0]?.body.path ?? '';
push('a confirmed replacement publishes the staged file over the old one',
    replaceCalls.length === 1 && replaceCalls[0].body.path !== 'docs/notes.bin'
    && calls.some(call => call.op === 'move' && call.body.from === replaceStaged && call.body.to === 'docs/notes.bin'),
    replaceStaged);
push('🔴 the old file was moved aside first and removed only after the publish',
    calls.some(call => call.op === 'move' && call.body.from === 'docs/notes.bin' && /^docs\/\..*\.old$/.test(call.body.to))
    && calls.some(call => call.op === 'delete' && call.body.path.includes('.old')));
push('the replaced file holds the new bytes', new TextDecoder().decode(blobs.get(key('workspace', 'docs/notes.bin'))) === 'new');

// ═══════════════════════════════════════════════════════════════════════════
// 8c. A download refuses a file that grew since the folder was listed, and a
//     Delete key on a focused row opens the confirm dialog (it used to throw).
// ═══════════════════════════════════════════════════════════════════════════
win.querySelector('.files-row[data-name="notes.bin"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(40);
// The listing said 5 bytes; the file is longer now.
blobs.set(key('workspace', 'docs/notes.bin'), utf8('a longer file now'));
dirs.get(key('workspace', 'docs')).set('notes.bin', { kind: 'file', size: 18, mtime: MTIME });
const download = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Download');
download.click();
await settle(60);
push('🔴 a file that grew since the listing is refused, not silently cut short',
    /changed/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);

const keyRow = win.querySelector('.files-row[data-name="notes.bin"]');
keyRow.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await settle(20);
push('🔴 Delete on a focused row opens the confirm dialog instead of throwing',
    !!win.querySelector('.files-dialog .is-danger'), win.querySelector('.files-dialog')?.textContent?.slice(0, 40));
win.querySelectorAll('.files-dialog .files-actions button')[0].click();
await settle(20);

// ═══════════════════════════════════════════════════════════════════════════
// 8d. A Load more reply that lands after a navigate belongs to the folder that
//     asked for it, so it is discarded rather than appended to another one.
// ═══════════════════════════════════════════════════════════════════════════
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(40);
win.querySelector('.files-row[data-name="many"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(70);
win.querySelector('.files-more').click();
// Navigate in the same tick: the page is still in flight.
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(80);
push('🔴 a Load more page for a previous folder is discarded, not appended',
    !rows().some(name => name.startsWith('file-')), JSON.stringify(rows()));
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(40);

// 8e. A double-pressed Load more asks for ONE page, not two.
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(40);
win.querySelector('.files-row[data-name="many"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(70);
const moreButton = win.querySelector('.files-more');
moreButton.click();
moreButton.click();
await settle(150);
push('🔴 a double-pressed Load more appends one page, not two', rows().length === 250, `${rows().length} rows`);
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(40);
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(50);

// 8f. Delete captures its target before the dialog: navigating behind the
//     confirmation cannot retarget what gets deleted.
win.querySelector('.files-row[data-name="notes.bin"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(50);
const deleteRow = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Delete');
deleteRow.click();
await settle(12);
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(45);
win.querySelector('.files-dialog .is-danger').click();
await settle(70);
push('🔴 a Delete confirmed after a navigate removes the row that was named',
    calls.some(call => call.op === 'delete' && call.body.path === 'docs/notes.bin')
    && !calls.some(call => call.op === 'delete' && call.body.path === 'notes.bin'));

// 8g. A file rewritten between chunks is refused, even at the same byte length.
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(40);
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(50);
mtimeSplit = true;
mtimeTick = 0;
win.querySelector('.files-row[data-name="upload.bin"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(45);
const downloadUpload = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Download');
downloadUpload.click();
await settle(90);
push('🔴 a file rewritten between chunks is refused as changed',
    /changed/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);
mtimeSplit = false;
// The same rewrite inside ONE second: `mtime` never moves, only `mtimeNs` does,
// so a download checked against whole seconds would stitch two file versions.
mtimeNanoSplit = true;
mtimeTick = 0;
const downloadAgain = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Download');
(downloadAgain ?? downloadUpload).click();
await settle(90);
push('🔴 a rewrite inside the same second is refused too, not only a new mtime',
    /changed/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);
mtimeNanoSplit = false;

// 8h. Closing the window revokes the preview blob it created.
win.querySelector('.files-row[data-name="pic.png"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
// The blob exists only once the preview has painted: wait for THAT, not for a
// duration, or a slow runner closes the window before there is anything to revoke.
push('a PNG preview paints from its own chunked read', await until(() => !!win.querySelector('.files-preview-image')));
const revokedBefore = revoked.length;
window.$('.window[data-app="files"]').close();
push('🔴 closing Files revokes the preview blob it created', await until(() => revoked.length > revokedBefore), `${revoked.length - revokedBefore} revoked`);
await window.ezil.registry.launch('files', client);
await settle(50);
win = window.document.querySelector('.window[data-app="files"]');
push('a re-opened Files lists again', rows().length > 0, JSON.stringify(rows()));

// 8i. A preview that lands after a navigate is discarded, not painted into the
//     folder the person moved to.
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(50);
delays.stat = 80;
win.querySelector('.files-row[data-name="pic.png"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(10);
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(160);
delays.stat = 0;
push('🔴 a preview that lands after a navigate is discarded',
    win.querySelector('.files-preview')?.hidden === true && !win.querySelector('.files-preview-image'));

// 8j. The listing's ZERO is still one question: a file that was empty when the
//     folder was listed and has grown since is refused, not downloaded empty.
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(50);
win.querySelector('.files-row[data-name="blank.txt"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(40);
// The row said 0 bytes; the file has content now.
blobs.set(key('workspace', 'docs/blank.txt'), utf8('not empty'));
const blankDownload = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Download');
blankDownload.click();
await settle(60);
push('🔴 a file that grew from ZERO since the listing is refused, not downloaded empty',
    /changed/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);

// 8k. A version stamp that disappears mid-read cannot silently weaken the check.
win.querySelector('.files-row[data-name="upload.bin"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(50);
stampDropped = true;
const stampDownload = [...win.querySelectorAll('.files-preview .files-actions button')].find(node => node.textContent === 'Download');
stampDownload.click();
await settle(90);
push('🔴 a later chunk without the nanosecond stamp is refused, not compared on seconds',
    /changed/i.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);
stampDropped = false;

// 8l. A second dialog cancels the first instead of orphaning its operation.
const deletesBefore = calls.filter(call => call.op === 'delete').length;
const dialogRow = win.querySelector('.files-row[data-name="pic.png"]');
dialogRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(30);
dialogRow.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
await settle(20);
// Files stays interactive behind the panel, so a second action opens its own.
win.querySelector('[data-action="mkdir"]').click();
await settle(20);
push('🔴 a second dialog replaces the first, cancelling the prompt it held',
    win.querySelector('.files-dialog .files-dialog-title')?.textContent === 'New folder',
    win.querySelector('.files-dialog')?.textContent?.slice(0, 40));
win.querySelectorAll('.files-dialog .files-actions button')[0].click();
await settle(30);
push('🔴 the replaced delete prompt never fires against the row it named',
    calls.filter(call => call.op === 'delete').length === deletesBefore);
win.querySelector('.files-crumb[data-crumb=""]').click();
await settle(40);

// 8m. A name full of emoji is staged without cutting a surrogate pair in half,
//     and within the byte budget of one path segment.
win.querySelector('.files-row[data-name="docs"]').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
await settle(50);
const emojiName = `${'📁'.repeat(60)}.txt`;
const putsBeforeEmoji = calls.filter(call => call.op === 'put').length;
dropFile(new window.File([utf8('x')], emojiName, { type: 'text/plain' }));
await settle(150);
const emojiPuts = calls.filter(call => call.op === 'put').slice(putsBeforeEmoji);
const emojiStaged = emojiPuts[0]?.body.path ?? '';
push('🔴 a staged name for an emoji filename is well-formed and fits one segment',
    emojiPuts.length === 1 && emojiStaged.isWellFormed()
    && new TextEncoder().encode(emojiStaged.split('/').pop()).length <= 255,
    `${emojiStaged.slice(0, 12)}… ${new TextEncoder().encode(emojiStaged.split('/').pop()).length} bytes`);
push('and it still publishes under the real name, emoji intact',
    calls.some(call => call.op === 'move' && call.body.to === `docs/${emojiName}`));

// ═══════════════════════════════════════════════════════════════════════════
// 9. A file above the cap is refused BEFORE any put (never a half upload).
// ═══════════════════════════════════════════════════════════════════════════
const before = calls.filter(call => call.op === 'put').length;
const huge = new window.File([new Uint8Array(8 * 1024 * 1024 + 1)], 'huge.bin');
const hugeDrop = new window.Event('drop', { bubbles: true, cancelable: true });
hugeDrop.dataTransfer = { files: [huge], types: ['Files'] };
win.querySelector('.files').dispatchEvent(hugeDrop);
await settle(80);
push('🔴 a file over 8 MiB makes no put at all', calls.filter(call => call.op === 'put').length === before);
push('and says why, naming the cap', /8\.0 MB/.test(win.querySelector('.files-status').textContent), win.querySelector('.files-status').textContent);

// ═══════════════════════════════════════════════════════════════════════════
// 10. The refusals: stopped, AWS, hard failure — each a real state, and the
//     trace honest about which of them is a failed boot.
// ═══════════════════════════════════════════════════════════════════════════
async function relaunch(refusal) {
    window.$('.window[data-app="files"]').close();
    await settle(10);
    sent.length = 0;
    calls.length = 0;
    seed();
    refusals.list = refusal;
    await window.ezil.registry.launch('files', client);
    await settle(40);
    forceFlush();
    await settle(30);
    return window.document.querySelector('.window[data-app="files"]');
}

const stopped = await relaunch('files_runtime_not_running');
push('a stopped computer paints its own state', /stopped/i.test(stopped?.querySelector('.files-refusal')?.textContent ?? ''),
    stopped?.querySelector('.files-refusal')?.textContent?.slice(0, 60));
push('and offers Start', [...(stopped?.querySelectorAll('.files-refusal button') ?? [])].some(node => /start/i.test(node.textContent)));
push('a stopped computer is a named state, not a failed boot', bootSummaries('files')[0]?.outcome === 'ok', bootSummaries('files')[0]?.outcome);

const aws = await relaunch('files_unsupported_provider');
push('an AWS computer gets the named refusal, not a hang', /AWS/.test(aws?.querySelector('.files-refusal')?.textContent ?? ''),
    aws?.querySelector('.files-refusal')?.textContent?.slice(0, 60));
push('the AWS refusal is a named state, not a failed boot', bootSummaries('files')[0]?.outcome === 'ok', bootSummaries('files')[0]?.outcome);

const broken = await relaunch('files_failed');
push('a failed listing paints a failure state', /went wrong/i.test(broken?.querySelector('.files-refusal')?.textContent ?? ''),
    broken?.querySelector('.files-refusal')?.textContent?.slice(0, 60));
push('🔴 a failed listing ends the trace as an error, not a false ready', bootSummaries('files')[0]?.outcome === 'error', bootSummaries('files')[0]?.outcome);

refusals.list = null;

console.log(`\n${checks.filter(check => check.pass).length}/${checks.length} checks passed`);
if (checks.some(check => !check.pass)) {
    console.log('FAILURES:');
    for (const check of checks.filter(item => !item.pass)) console.log(`  - ${check.name}${check.detail ? `  [${check.detail}]` : ''}`);
}
process.exit(checks.some(check => !check.pass) ? 1 : 0);
