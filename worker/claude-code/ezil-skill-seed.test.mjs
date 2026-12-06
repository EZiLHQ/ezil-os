// node --test worker/claude-code/ezil-skill-seed.test.mjs
// The desktop-start seed of the EZiL Claude Code setup skill (ezil-skill-seed.mjs), against the image's own skill
// folder (worker/claude-code/skills). Older releases are synthetic stand-ins registered in an injected release table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASES, readManaged, seed } from './ezil-skill-seed.mjs';

const SEED = fileURLToPath(new URL('./ezil-skill-seed.mjs', import.meta.url));
const SOURCE = fileURLToPath(new URL('./skills', import.meta.url));
const CANONICAL = fileURLToPath(new URL('../../skills/ezil-provider-setup', import.meta.url));
const P = 'ezil-provider-setup', D = 'ezil-claude-code', HELPER = 'ezil-provider-setup.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const OLD = { 'SKILL.md': 'old skill\n', [HELPER]: 'old helper\n' };
const RELEASES_WITH_OLD = { ...RELEASES, [P]: { ...RELEASES[P], r2: { 'SKILL.md': sha(OLD['SKILL.md']), [HELPER]: sha(OLD[HELPER]) } } };
const current = name => Object.fromEntries(['SKILL.md', HELPER].map(file => [file, readFileSync(join(SOURCE, name === D && file === HELPER ? P : name, file))]));
const SUFFIX = '0123456789abcdef';

function fixture () {
    const dir = mkdtempSync(join(tmpdir(), 'ezil-skill-seed-test-'));
    const workspace = join(dir, 'project'), home = join(dir, 'home');
    mkdirSync(workspace);
    mkdirSync(home);
    writeFileSync(join(workspace, 'README.md'), 'owner project\n');
    mkdirSync(join(workspace, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(workspace, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    mkdirSync(join(workspace, '.github', 'skills', 'other-skill'), { recursive: true });
    writeFileSync(join(workspace, '.github', 'skills', 'other-skill', 'SKILL.md'), '---\nname: other-skill\n---\n');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{"personal":true}');
    writeFileSync(join(home, '.claude.json'), '{"personal":true}');
    const run = (more = {}) => seed({ source: SOURCE, home, releases: RELEASES_WITH_OLD, now: new Date('2026-12-06T07:00:00Z'), ...more });
    return { dir, workspace, home, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function place (skill, files) {
    mkdirSync(skill, { recursive: true });
    for (const [file, bytes] of Object.entries(files)) writeFileSync(join(skill, file), bytes);
}

const read = skill => Object.fromEntries(readdirSync(skill).sort().map(file => [file, readFileSync(join(skill, file))]));
const text = skill => Object.fromEntries(Object.entries(read(skill)).map(([file, bytes]) => [file, bytes.toString()]));

/** Every path under `root` (links not followed) with its bytes or link target, minus `skip` prefixes. */
function tree (root, skip = []) {
    const out = {};
    const walk = at => {
        for (const name of readdirSync(at).sort()) {
            const path = join(at, name), rel = relative(root, path), stat = lstatSync(path);
            if (skip.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
            if (stat.isSymbolicLink()) out[rel] = `-> ${readlinkSync(path)}`;
            else if (stat.isDirectory()) { out[`${rel}/`] = stat.mode & 0o777; walk(path); }
            else out[rel] = sha(readFileSync(path));
        }
    };
    walk(root);
    return out;
}

const leftovers = dir => existsSync(dir) ? readdirSync(dir).filter(name => /\.(stage|previous)-/.test(name)) : [];
const statuses = results => results.map(result => `${result.status} ${result.target}`).sort();
const journals = home => readdirSync(join(home, '.ezil-skill-backups')).filter(name => name.startsWith('journal-'));
const kept = home => readdirSync(join(home, '.ezil-skill-backups')).filter(name => name !== 'seed.lock' && !name.startsWith('journal-'));

test('the image copy is the published r3 byte for byte and matches the seed pins', () => {
    for (const file of ['SKILL.md', HELPER]) assert.deepEqual(readFileSync(join(SOURCE, P, file)), readFileSync(join(CANONICAL, file)), file);
    assert.deepEqual(readdirSync(join(SOURCE, P)).sort(), ['SKILL.md', HELPER]);
    assert.deepEqual(readdirSync(join(SOURCE, D)), ['SKILL.md']);
    const files = readManaged(SOURCE);
    assert.equal(sha(files[P][HELPER]), RELEASES[P].r3[HELPER]);
    assert.match(files[D]['SKILL.md'].toString(), /^---\nname: ezil-claude-code\n/);
    assert.match(files[P]['SKILL.md'].toString(), /^---\nname: ezil-provider-setup\n/);
});

test('by default only HOME is written: the distinct entry is installed, and a second start changes nothing', () => {
    const fx = fixture();
    try {
        place(join(fx.workspace, '.github/skills', P), OLD);
        const workspaceBefore = tree(fx.workspace);
        assert.deepEqual(statuses(fx.run()), [`installed ${join(fx.home, '.copilot/skills', D)}`]);
        assert.deepEqual(read(join(fx.home, '.copilot/skills', D)), current(D));
        assert.ok(!existsSync(join(fx.home, '.copilot/skills', P)), 'no second copy of the same skill under its own name');
        assert.deepEqual(tree(fx.workspace), workspaceBefore, 'the opened folder is not written without the opt-in');
        assert.deepEqual(readdirSync(join(fx.home, '.ezil-skill-backups')), ['seed.lock']);
        assert.equal(lstatSync(join(fx.home, '.ezil-skill-backups', 'seed.lock')).mode & 0o777, 0o600);
        const after = tree(fx.dir);
        assert.deepEqual(statuses(fx.run()), [`current ${join(fx.home, '.copilot/skills', D)}`]);
        assert.deepEqual(tree(fx.dir), after);
    } finally { fx.done(); }
});

test('opted in: exact earlier releases in the folder, a sub-folder checkout and HOME are backed up and replaced; nothing else moves', () => {
    const fx = fixture();
    try {
        const copies = [join(fx.workspace, '.github/skills', P), join(fx.workspace, 'checkout/.claude/skills', P), join(fx.home, '.agents/skills', P)];
        for (const skill of copies) place(skill, OLD);
        // The personal Claude folder is never written, even when it holds an exact earlier release.
        place(join(fx.home, '.claude/skills', P), OLD);
        const personal = tree(join(fx.home, '.claude'));
        const workspaceBefore = tree(fx.workspace, ['.github/skills/ezil-provider-setup', 'checkout/.claude/skills/ezil-provider-setup']);
        const homeBefore = tree(fx.home, ['.agents/skills/ezil-provider-setup']);
        const results = fx.run({ workspace: fx.workspace });
        assert.deepEqual(statuses(results), [...copies.map(skill => `upgraded ${skill}`), `installed ${join(fx.home, '.copilot/skills', D)}`].sort());
        assert.ok(results.every(result => result.status !== 'upgraded' || (result.from === 'r2' && result.release === 'r3')));
        for (const skill of copies) assert.deepEqual(read(skill), current(P), skill);
        const backups = kept(fx.home);
        assert.equal(backups.length, 3, 'one backup per replaced copy');
        assert.deepEqual(journals(fx.home), []);
        for (const name of backups) {
            assert.match(name, /^ezil-provider-setup-r2-20261206T070000Z-[0-9a-f]{16}$/);
            assert.deepEqual(text(join(fx.home, '.ezil-skill-backups', name)), OLD);
        }
        assert.equal(lstatSync(join(fx.home, '.ezil-skill-backups')).mode & 0o777, 0o700);
        assert.deepEqual(tree(fx.workspace, ['.github/skills/ezil-provider-setup', 'checkout/.claude/skills/ezil-provider-setup']), workspaceBefore);
        assert.deepEqual(tree(fx.home, ['.agents/skills/ezil-provider-setup', '.ezil-skill-backups', '.copilot']), homeBefore);
        assert.deepEqual(tree(join(fx.home, '.claude')), personal);
        for (const owner of [join(fx.workspace, '.github'), join(fx.workspace, 'checkout/.claude'), join(fx.home, '.agents')]) {
            assert.deepEqual(leftovers(owner), [], owner);
        }
        const after = tree(fx.dir);
        assert.ok(fx.run({ workspace: fx.workspace }).every(result => result.status === 'current'));
        assert.deepEqual(tree(fx.dir), after, 'a second start writes nothing');
    } finally { fx.done(); }
});

test('an edited copy is never touched, opted in or not; the distinct entry keeps the current skill reachable', () => {
    const fx = fixture();
    try {
        const edited = join(fx.workspace, '.github/skills', P);
        place(edited, { ...OLD, 'notes.txt': 'mine\n' });
        const extra = join(fx.home, '.agents/skills', P);
        place(extra, { 'SKILL.md': 'edited\n', [HELPER]: OLD[HELPER] });
        const before = { edited: tree(edited), extra: tree(extra) };
        assert.deepEqual(statuses(fx.run({ workspace: fx.workspace })),
            [`customized ${edited}`, `customized ${extra}`, `installed ${join(fx.home, '.copilot/skills', D)}`].sort());
        assert.deepEqual(tree(edited), before.edited);
        assert.deepEqual(tree(extra), before.extra);
        assert.deepEqual(read(join(fx.home, '.copilot/skills', D)), current(D));
        assert.deepEqual(kept(fx.home), []);
        // An edited distinct entry is left alone too.
        writeFileSync(join(fx.home, '.copilot/skills', D, 'SKILL.md'), 'mine\n');
        assert.ok(fx.run().some(result => result.status === 'customized' && result.target === join(fx.home, '.copilot/skills', D)));
        assert.equal(readFileSync(join(fx.home, '.copilot/skills', D, 'SKILL.md'), 'utf8'), 'mine\n');
    } finally { fx.done(); }
});

test('a linked .github, skills or backup folder is never written through', () => {
    const fx = fixture();
    try {
        const elsewhere = join(fx.dir, 'elsewhere');
        place(join(elsewhere, 'skills', P), OLD);
        const target = tree(elsewhere);
        rmSync(join(fx.workspace, '.github'), { recursive: true });
        symlinkSync(elsewhere, join(fx.workspace, '.github'));
        const results = fx.run({ workspace: fx.workspace });
        assert.ok(results.some(result => result.status === 'customized' && result.target === join(fx.workspace, '.github/skills', P)));
        assert.deepEqual(tree(elsewhere), target);
        mkdirSync(join(fx.home, 'real-skills'));
        mkdirSync(join(fx.home, '.agents'));
        symlinkSync(join(fx.home, 'real-skills'), join(fx.home, '.agents', 'skills'));
        fx.run();
        assert.deepEqual(readdirSync(join(fx.home, 'real-skills')), []);
        // A linked ~/.copilot: nothing is created inside its target, not even an empty skills folder.
        const copilot = join(fx.dir, 'copilot-elsewhere');
        mkdirSync(copilot);
        rmSync(join(fx.home, '.copilot'), { recursive: true, force: true });
        symlinkSync(copilot, join(fx.home, '.copilot'));
        assert.ok(fx.run().some(result => result.status === 'customized' && result.target === join(fx.home, '.copilot/skills', D)));
        assert.deepEqual(readdirSync(copilot), []);
        // A backup folder that is a link, or writable by others, refuses the whole run before anything is written.
        const other = fixture();
        try {
            place(join(other.home, '.claude/skills', P), OLD);
            mkdirSync(join(other.dir, 'outside'));
            symlinkSync(join(other.dir, 'outside'), join(other.home, '.ezil-skill-backups'));
            const before = tree(other.dir);
            assert.throws(() => other.run(), /not a private directory/);
            assert.deepEqual(tree(other.dir), before);
            rmSync(join(other.home, '.ezil-skill-backups'));
            mkdirSync(join(other.home, '.ezil-skill-backups'));
            chmodSync(join(other.home, '.ezil-skill-backups'), 0o777);
            assert.throws(() => other.run(), /not a private directory/);
        } finally { other.done(); }
    } finally { fx.done(); }
});

test('a failed swap restores the earlier copy exactly, leaves no second copy or journal; the next start completes it', () => {
    const fx = fixture();
    try {
        const skill = join(fx.workspace, '.github/skills', P);
        place(skill, OLD);
        const before = tree(join(fx.workspace, '.github'));
        let calls = 0;
        const failing = (from, to) => { if (++calls === 2) throw Object.assign(new Error('EIO'), { code: 'EIO' }); renameSync(from, to); };
        const failed = fx.run({ workspace: fx.workspace, rename: failing }).find(result => result.target === skill);
        assert.deepEqual(failed, { target: skill, status: 'failed', error: 'EIO' });
        assert.deepEqual(tree(join(fx.workspace, '.github')), before);
        assert.deepEqual(readdirSync(join(fx.workspace, '.github', 'skills')).sort(), [P, 'other-skill']);
        assert.deepEqual(journals(fx.home), []);
        assert.equal(fx.run({ workspace: fx.workspace }).find(result => result.target === skill).status, 'upgraded');
        assert.deepEqual(read(skill), current(P));
    } finally { fx.done(); }
});

test('a swap that cannot even be undone keeps its journal, and the next start puts the copy back from it', () => {
    const fx = fixture();
    try {
        const skill = join(fx.workspace, '.github/skills', P);
        place(skill, OLD);
        let calls = 0;
        const broken = (from, to) => { if (++calls >= 2) throw Object.assign(new Error('EIO'), { code: 'EIO' }); renameSync(from, to); };
        assert.equal(fx.run({ workspace: fx.workspace, rename: broken }).find(result => result.target === skill).status, 'failed');
        assert.ok(!existsSync(skill), 'the copy is still set aside');
        assert.equal(journals(fx.home).length, 1);
        const results = fx.run({ workspace: fx.workspace });
        assert.ok(results.some(result => result.status === 'repaired' && result.target === skill));
        assert.ok(results.some(result => result.status === 'upgraded' && result.target === skill));
        assert.deepEqual(read(skill), current(P));
        assert.deepEqual(leftovers(join(fx.workspace, '.github')), []);
        assert.deepEqual(journals(fx.home), []);
    } finally { fx.done(); }
});

test('after an interruption only journaled, provably own folders are removed; anything else by that name is kept', () => {
    const fx = fixture();
    try {
        const owner = join(fx.workspace, '.github'), skill = join(owner, 'skills', P);
        mkdirSync(join(owner, 'skills'), { recursive: true });
        mkdirSync(join(fx.home, '.ezil-skill-backups'), { mode: 0o700 });
        // The interrupted transaction: the copy set aside, half of the new files staged, and its journal.
        place(join(owner, `.${P}.previous-${SUFFIX}`), OLD);
        place(join(owner, `.${P}.stage-${SUFFIX}`), { 'SKILL.md': current(P)['SKILL.md'].subarray(0, 40) });
        writeFileSync(join(fx.home, '.ezil-skill-backups', `journal-${SUFFIX}.json`), JSON.stringify({
            name: P, skill, stage: join(owner, `.${P}.stage-${SUFFIX}`), aside: join(owner, `.${P}.previous-${SUFFIX}`) }));
        // Folders with the same naming pattern but no journal are not this updater's to remove.
        const foreign = [join(owner, `.${P}.previous-fedcba9876543210`), join(owner, `.${P}.stage-00000000000000aa`)];
        for (const dir of foreign) place(dir, { 'SKILL.md': 'someone else\n' });
        const results = fx.run({ workspace: fx.workspace });
        assert.ok(results.some(result => result.status === 'repaired' && result.target === skill));
        assert.equal(results.find(result => result.status === 'upgraded')?.target, skill);
        assert.deepEqual(read(skill), current(P));
        assert.deepEqual(leftovers(owner).sort(), foreign.map(dir => dir.slice(owner.length + 1)).sort());
        for (const dir of foreign) assert.deepEqual(text(dir), { 'SKILL.md': 'someone else\n' });
        assert.deepEqual(journals(fx.home), []);
        // A journaled staging folder holding anything that is not this updater's partial write is kept and reported.
        const odd = join(owner, `.${P}.stage-1111111111111111`);
        place(odd, { 'SKILL.md': 'not ours\n' });
        writeFileSync(join(fx.home, '.ezil-skill-backups', 'journal-1111111111111111.json'), JSON.stringify({
            name: P, skill, stage: odd, aside: join(owner, `.${P}.previous-1111111111111111`) }));
        assert.ok(fx.run({ workspace: fx.workspace }).some(result => result.status === 'retained' && result.target === skill));
        assert.deepEqual(text(odd), { 'SKILL.md': 'not ours\n' });
        assert.equal(journals(fx.home).length, 1);
    } finally { fx.done(); }
});

test('while another process holds the profile lock a seed skips, leaving an active journal and its folders alone', async () => {
    const fx = fixture();
    try {
        fx.run();
        const owner = join(fx.home, '.copilot'), skill = join(owner, 'skills', P);
        // The holder's transaction in flight: its copy set aside, its journal written.
        place(join(owner, `.${P}.previous-${SUFFIX}`), OLD);
        writeFileSync(join(fx.home, '.ezil-skill-backups', `journal-${SUFFIX}.json`), JSON.stringify({
            name: P, skill, stage: join(owner, `.${P}.stage-${SUFFIX}`), aside: join(owner, `.${P}.previous-${SUFFIX}`) }));
        const before = tree(fx.dir);
        const holder = spawn('flock', ['--exclusive', '--close', join(fx.home, '.ezil-skill-backups', 'seed.lock'), '-c', 'echo held; exec sleep 60'],
            { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
        try {
            await once(holder.stdout, 'data');
            assert.deepEqual(fx.run({ workspace: fx.workspace }), [{ target: fx.home, status: 'skipped', reason: 'another seed is running for this profile' }]);
            assert.deepEqual(tree(fx.dir), before);
        } finally {
            process.kill(-holder.pid, 'SIGKILL');
            await once(holder, 'exit');
        }
        // The holder died without releasing anything: the lock is free again and its journal is repaired.
        const results = fx.run();
        assert.ok(results.some(result => result.status === 'repaired' && result.target === skill));
        assert.ok(results.some(result => result.status === 'upgraded' && result.target === skill));
        assert.deepEqual(read(skill), current(P));
        assert.deepEqual(journals(fx.home), []);
    } finally { fx.done(); }
});

test('overlapping seeds in separate processes never leave a missing, partial or doubled copy', async () => {
    for (let round = 0; round < 5; round++) {
        const fx = fixture();
        try {
            const copies = [join(fx.workspace, '.github/skills', P), join(fx.workspace, 'checkout/.claude/skills', P), join(fx.home, '.copilot/skills', P)];
            for (const skill of copies) place(skill, OLD);
            const driver = join(fx.dir, 'driver.mjs');
            writeFileSync(driver, 'const [module, options] = process.argv.slice(2);\nconst { seed } = await import(module);\n'
                + 'const parsed = JSON.parse(options);\nconsole.log(JSON.stringify(seed({ ...parsed, now: new Date(parsed.now) })));\n');
            const options = JSON.stringify({ source: SOURCE, home: fx.home, workspace: fx.workspace, releases: RELEASES_WITH_OLD, now: '2026-12-06T07:00:00Z' });
            const runs = await Promise.all(Array.from({ length: 6 }, async () => {
                const child = spawn(process.execPath, [driver, new URL('./ezil-skill-seed.mjs', import.meta.url).href, options], { stdio: ['ignore', 'pipe', 'pipe'] });
                let out = '';
                child.stdout.on('data', chunk => { out += chunk; });
                const [code] = await once(child, 'exit');
                assert.equal(code, 0);
                return JSON.parse(out);
            }));
            assert.ok(runs.some(results => results.some(result => result.status === 'upgraded')), `round ${round}: someone did the work`);
            for (const results of runs) {
                assert.ok(results.every(result => ['skipped', 'upgraded', 'installed', 'current'].includes(result.status)), JSON.stringify(results));
            }
            for (const skill of copies) assert.deepEqual(read(skill), current(P), `round ${round}: ${skill}`);
            assert.deepEqual(read(join(fx.home, '.copilot/skills', D)), current(D));
            assert.equal(kept(fx.home).length, copies.length, `round ${round}: each copy backed up exactly once`);
            assert.deepEqual(journals(fx.home), []);
            for (const owner of [join(fx.workspace, '.github'), join(fx.workspace, 'checkout/.claude'), join(fx.home, '.copilot')]) {
                assert.deepEqual(leftovers(owner), [], owner);
            }
            assert.deepEqual(readdirSync(join(fx.home, '.copilot/skills')).sort(), [D, P]);
        } finally { fx.done(); }
    }
});

test('an image copy that does not match its pins refuses the whole run before anything is written', () => {
    const fx = fixture();
    try {
        place(join(fx.workspace, '.github/skills', P), OLD);
        const source = join(fx.dir, 'source');
        cpSync(SOURCE, source, { recursive: true });
        writeFileSync(join(source, P, 'SKILL.md'), 'tampered\n');
        const before = { workspace: tree(fx.workspace), home: tree(fx.home) };
        assert.throws(() => fx.run({ source, workspace: fx.workspace }), /do not match their pins/);
        assert.deepEqual({ workspace: tree(fx.workspace), home: tree(fx.home) }, before);
    } finally { fx.done(); }
});

test('hidden sub-folders are not scanned', () => {
    const fx = fixture();
    try {
        const hidden = join(fx.workspace, '.cache/.github/skills', P);
        place(hidden, OLD);
        fx.run({ workspace: fx.workspace });
        assert.deepEqual(text(hidden), OLD);
    } finally { fx.done(); }
});

test('the command line prints one JSON line per copy, refuses bad arguments, and is HOME-only without --workspace', () => {
    const fx = fixture();
    try {
        place(join(fx.workspace, '.github/skills', P), { 'SKILL.md': 'edited\n', [HELPER]: 'edited\n' });
        const ok = spawnSync(process.execPath, [SEED, '--source', SOURCE, '--home', fx.home], { encoding: 'utf8' });
        assert.equal(ok.status, 0, ok.stdout);
        assert.deepEqual(ok.stdout.trim().split('\n').map(line => JSON.parse(line)),
            [{ event: 'ezil_skill_seed', target: join(fx.home, '.copilot/skills', D), status: 'installed', release: 'd1' }]);
        const opted = spawnSync(process.execPath, [SEED, '--source', SOURCE, '--home', fx.home, '--workspace', fx.workspace], { encoding: 'utf8' });
        assert.equal(opted.status, 0);
        assert.ok(opted.stdout.includes('"status":"customized"'));
        const bad = spawnSync(process.execPath, [SEED, '--workspace', fx.workspace], { encoding: 'utf8' });
        assert.equal(bad.status, 1);
        assert.match(JSON.parse(bad.stdout).error, /^usage:/);
    } finally { fx.done(); }
});
