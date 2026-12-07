// node --test worker/claude-code/ezil-skill-seed.test.mjs
// The desktop-start seed of the EZiL Claude Code setup skill (ezil-skill-seed.mjs), against the image's own skill
// folder (worker/claude-code/skills). Older releases (r1-r3, d1: SKILL.md plus the helper; r4, d2: SKILL.md only) are
// synthetic stand-ins registered in an injected release table; the current ones (r5, d3: SKILL.md only) are the real
// image bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASES, readManaged, seed, workspaces } from './ezil-skill-seed.mjs';

const SEED = fileURLToPath(new URL('./ezil-skill-seed.mjs', import.meta.url));
const SOURCE = fileURLToPath(new URL('./skills', import.meta.url));
const CANONICAL = fileURLToPath(new URL('../../skills/ezil-provider-setup', import.meta.url));
const DOCKERFILE = fileURLToPath(new URL('../Dockerfile', import.meta.url));
const EDITOR_STATE = fileURLToPath(new URL('../scripts/editor-state.sh', import.meta.url));
const P = 'ezil-provider-setup', D = 'ezil-claude-code', HELPER = 'ezil-provider-setup.mjs';
// The EZiL CLI's skills/ezil-provider-setup/SKILL.md at 5689e8ecc61a18b8097bfdce1dc6cfeade3f3938 (r4), and d2: published,
// so still recognized and replaced.
const R4_SHA256 = '72e757519551aaa9bf216a3dba4b5c1228cdf6d9024d14caf5ba023e45adb5b4';
const D2_SHA256 = '0d654063b8f98750c2f56c0aff29dc9157c25d4d25bfa0b12520cf8eee406af1';
// r5 (r4 with steps 5-6 pointing the member at Open Claude Code with EZiL and reporting the CLI check and the editor
// panel apart, the stock Codex section restated) and d3.
const R5_SHA256 = 'c6454e055c6112d6e891170242139aa2b6569ed909c7e0030c9958c02beea29b';
const D3_SHA256 = 'cb86d5deaa9bbc90b99a0e530f1837ae182b21dac700b02e034d33a633c39de4';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const standIn = tag => ({ 'SKILL.md': `${tag} skill\n`, [HELPER]: `${tag} helper\n` });
const OLD = standIn('r2');
const STAND_INS = { r1: standIn('r1'), r2: OLD, r3: standIn('r3'), r4: { 'SKILL.md': 'r4 skill\n' }, d1: standIn('d1'),
    d2: { 'SKILL.md': 'd2 skill\n' } };
const pinsOf = files => Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, sha(bytes)]));
const RELEASES_WITH_OLD = {
    [P]: { ...RELEASES[P], r1: pinsOf(STAND_INS.r1), r2: pinsOf(OLD), r3: pinsOf(STAND_INS.r3), r4: pinsOf(STAND_INS.r4) },
    [D]: { ...RELEASES[D], d1: pinsOf(STAND_INS.d1), d2: pinsOf(STAND_INS.d2) },
};
const current = name => ({ 'SKILL.md': readFileSync(join(SOURCE, name, 'SKILL.md')) });
const SUFFIX = '0123456789abcdef';
const UUID_A = '0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a', UUID_B = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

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

test('the image copy is the repository r5 SKILL.md byte for byte, d3 differs only in its name, and both match the seed pins', () => {
    assert.deepEqual(readdirSync(join(SOURCE, P)), ['SKILL.md']);
    assert.deepEqual(readdirSync(join(SOURCE, D)), ['SKILL.md']);
    assert.deepEqual(readdirSync(CANONICAL), ['SKILL.md']);
    const r5 = readFileSync(join(SOURCE, P, 'SKILL.md')), d3 = readFileSync(join(SOURCE, D, 'SKILL.md'));
    assert.deepEqual(r5, readFileSync(join(CANONICAL, 'SKILL.md')));
    assert.equal(sha(r5), R5_SHA256);
    assert.equal(sha(d3), D3_SHA256);
    assert.equal(d3.toString(), r5.toString().replace(/^---\nname: ezil-provider-setup\n/, '---\nname: ezil-claude-code\n'));
    assert.notEqual(d3.toString(), r5.toString());
    assert.deepEqual(RELEASES[P][RELEASES[P].current], { 'SKILL.md': R5_SHA256 });
    assert.deepEqual(RELEASES[D][RELEASES[D].current], { 'SKILL.md': D3_SHA256 });
    assert.deepEqual([RELEASES[P].current, RELEASES[D].current], ['r5', 'd3']);
    const files = readManaged(SOURCE);
    assert.deepEqual(Object.keys(files[P]), ['SKILL.md']);
    assert.deepEqual(Object.keys(files[D]), ['SKILL.md']);
    // r1-r3 and d1 are the two-file layout, so an exact copy of one is replaced and its helper dropped; the EZiL CLI's
    // r4 and its d2 are one file each and stay published, so an exact copy of either is replaced too.
    for (const key of ['r1', 'r2', 'r3']) assert.deepEqual(Object.keys(RELEASES[P][key]), ['SKILL.md', HELPER], key);
    assert.deepEqual(Object.keys(RELEASES[D].d1), ['SKILL.md', HELPER]);
    assert.deepEqual(RELEASES[P].r4, { 'SKILL.md': R4_SHA256 });
    assert.deepEqual(RELEASES[D].d2, { 'SKILL.md': D2_SHA256 });
});

test('the Dockerfile pins exactly the current release files of both names', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    const pinned = [...dockerfile.matchAll(/^ {4}([0-9a-f]{64}) \/usr\/local\/lib\/ezil\/skills\/([a-z-]+)\/([A-Za-z.-]+) \\$/gm)]
        .map(([, hash, name, file]) => `${name}/${file} ${hash}`).sort();
    const expected = [P, D].flatMap(name => Object.entries(RELEASES[name][RELEASES[name].current]).map(([file, hash]) => `${name}/${file} ${hash}`)).sort();
    assert.deepEqual(pinned, expected);
    assert.ok(dockerfile.includes(`test "$(find /usr/local/lib/ezil/skills -type f | wc -l)" = ${expected.length}\n`));
    assert.equal(expected.length, 2);
});

test('an image copy that still carries the r3 helper refuses the run', () => {
    const fx = fixture();
    try {
        const source = join(fx.dir, 'source');
        cpSync(SOURCE, source, { recursive: true });
        writeFileSync(join(source, P, HELPER), 'old helper\n');
        assert.throws(() => fx.run({ source }), /do not match their pins/);
    } finally { fx.done(); }
});

test('without --workspace only HOME is written: the distinct entry is installed, and a second start changes nothing', () => {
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

test('with --workspace: exact earlier releases in the folder, a sub-folder checkout and HOME are backed up and replaced; nothing else moves', () => {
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
        assert.ok(results.every(result => result.status !== 'upgraded' || (result.from === 'r2' && result.release === 'r5')));
        for (const skill of copies) {
            assert.deepEqual(read(skill), current(P), skill);
            assert.ok(!existsSync(join(skill, HELPER)), `${skill}: the r2 helper is gone`);
        }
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
            [{ event: 'ezil_skill_seed', target: join(fx.home, '.copilot/skills', D), status: 'installed', release: 'd3' }]);
        const opted = spawnSync(process.execPath, [SEED, '--source', SOURCE, '--home', fx.home, '--workspace', fx.workspace], { encoding: 'utf8' });
        assert.equal(opted.status, 0);
        assert.ok(opted.stdout.includes('"status":"customized"'));
        const bad = spawnSync(process.execPath, [SEED, '--workspace', fx.workspace], { encoding: 'utf8' });
        assert.equal(bad.status, 1);
        assert.match(JSON.parse(bad.stdout).error, /^usage:/);
    } finally { fx.done(); }
});

test('r1, r2, r3 and r4 become r5 in the folder, a sub-folder, an Open-in-OS checkout, its clone and HOME; any helper goes and each backup keeps the old files', () => {
    const fx = fixture();
    try {
        const copies = {
            [join(fx.workspace, '.github/skills', P)]: 'r2',
            [join(fx.workspace, 'notes/.agents/skills', P)]: 'r1',
            [join(fx.workspace, 'projects', UUID_A, '.github/skills', P)]: 'r3',
            [join(fx.workspace, 'projects', UUID_A, 'repository/.claude/skills', P)]: 'r1',
            [join(fx.workspace, 'projects', UUID_B, 'repository/.github/skills', P)]: 'r2',
            [join(fx.workspace, 'projects', UUID_B, '.agents/skills', P)]: 'r4',
            [join(fx.home, '.copilot/skills', P)]: 'r3',
            [join(fx.home, '.agents/skills', P)]: 'r4',
        };
        for (const [skill, key] of Object.entries(copies)) place(skill, STAND_INS[key]);
        const results = fx.run({ workspace: fx.workspace });
        for (const [skill, key] of Object.entries(copies)) {
            assert.deepEqual(results.find(result => result.target === skill), { target: skill, status: 'upgraded', from: key, release: 'r5' });
            assert.deepEqual(readdirSync(skill), ['SKILL.md'], skill);
            assert.deepEqual(read(skill), current(P), skill);
            assert.deepEqual(leftovers(dirname(dirname(skill))), [], skill);
        }
        const backups = kept(fx.home);
        assert.equal(backups.length, Object.keys(copies).length, 'one backup per replaced copy');
        for (const name of backups) {
            const [, key] = name.match(/^ezil-provider-setup-(r[1234])-20261206T070000Z-[0-9a-f]{16}$/);
            assert.deepEqual(text(join(fx.home, '.ezil-skill-backups', name)), STAND_INS[key], name);
        }
        assert.deepEqual(backups.map(name => name.split('-')[3]).sort(), Object.values(copies).sort());
        assert.deepEqual(journals(fx.home), []);
        const after = tree(fx.dir);
        assert.ok(fx.run({ workspace: fx.workspace }).every(result => result.status === 'current'));
        assert.deepEqual(tree(fx.dir), after, 'a second start writes nothing');
    } finally { fx.done(); }
});

for (const key of ['d1', 'd2']) {
    test(`an exact ${key} distinct entry is backed up and replaced by d3, dropping any helper`, () => {
        const fx = fixture();
        try {
            const skill = join(fx.home, '.copilot/skills', D);
            place(skill, STAND_INS[key]);
            assert.deepEqual(fx.run(), [{ target: skill, status: 'upgraded', from: key, release: 'd3' }]);
            assert.deepEqual(read(skill), current(D));
            const [backup, ...more] = kept(fx.home);
            assert.deepEqual(more, []);
            assert.match(backup, new RegExp(`^ezil-claude-code-${key}-20261206T070000Z-[0-9a-f]{16}$`));
            assert.deepEqual(text(join(fx.home, '.ezil-skill-backups', backup)), STAND_INS[key]);
        } finally { fx.done(); }
    });
}

test('an edited r2, an extra or missing file, and a link anywhere in the path are left exactly as they are', () => {
    const fx = fixture();
    try {
        const skills = join(fx.workspace, 'projects', UUID_A, 'repository/.github/skills');
        const edited = join(fx.workspace, '.github/skills', P);
        place(edited, { ...OLD, 'SKILL.md': `${OLD['SKILL.md']} ` });
        const extra = join(fx.workspace, '.agents/skills', P);
        place(extra, { ...OLD, 'notes.txt': 'mine\n' });
        const missing = join(fx.workspace, '.claude/skills', P);
        place(missing, { 'SKILL.md': OLD['SKILL.md'] });
        // The current SKILL.md next to an old helper is not a release either.
        const mixed = join(skills, P);
        place(mixed, { 'SKILL.md': current(P)['SKILL.md'], [HELPER]: OLD[HELPER] });
        // A linked skill folder, a linked member file, a linked projects folder and a linked checkout.
        const elsewhere = join(fx.dir, 'elsewhere');
        place(join(elsewhere, 'skill'), OLD);
        place(join(elsewhere, 'projects', UUID_B, '.github/skills', P), OLD);
        place(join(elsewhere, 'checkout/.github/skills', P), OLD);
        const linkedSkill = join(fx.workspace, 'notes/.github/skills', P);
        mkdirSync(dirname(linkedSkill), { recursive: true });
        symlinkSync(join(elsewhere, 'skill'), linkedSkill);
        const linkedFile = join(fx.workspace, 'notes/.agents/skills', P);
        place(linkedFile, { [HELPER]: OLD[HELPER] });
        symlinkSync(join(elsewhere, 'skill', 'SKILL.md'), join(linkedFile, 'SKILL.md'));
        const other = join(fx.dir, 'other');
        mkdirSync(other);
        symlinkSync(join(elsewhere, 'projects'), join(other, 'projects'));
        symlinkSync(join(elsewhere, 'checkout'), join(fx.workspace, 'projects', UUID_B));
        const before = { workspace: tree(fx.workspace), elsewhere: tree(elsewhere), other: tree(other) };
        const results = [...fx.run({ workspace: fx.workspace }), ...fx.run({ workspace: other })];
        for (const skill of [edited, extra, missing, mixed, linkedSkill, linkedFile]) {
            assert.ok(results.some(result => result.status === 'customized' && result.target === skill), skill);
        }
        assert.ok(results.every(result => ['customized', 'installed', 'current'].includes(result.status)), JSON.stringify(results));
        assert.deepEqual({ workspace: tree(fx.workspace), elsewhere: tree(elsewhere), other: tree(other) }, before);
        assert.deepEqual(kept(fx.home), []);
    } finally { fx.done(); }
});

test('the workspace scan covers the folder, its direct sub-folders and projects/<uuid>/<name> only, real folders only, at most 64', () => {
    const fx = fixture();
    try {
        const root = fx.workspace, projects = join(root, 'projects');
        for (const dir of ['alpha', '.hidden', `projects/${UUID_A}/repository/deeper`, `projects/${UUID_A}/.cache`, `projects/${UUID_B}`,
            'projects/not-a-uuid/repository', `projects/${UUID_A.toUpperCase()}/repository`]) mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(join(projects, UUID_A, 'file'), '');
        symlinkSync(join(root, 'alpha'), join(projects, UUID_A, 'linked'));
        assert.deepEqual(workspaces(root), [root, join(root, 'alpha'), projects, join(projects, UUID_A), join(projects, UUID_A, 'repository'), join(projects, UUID_B)]);
        // Exact releases outside those bases are never touched.
        const outside = [join(projects, 'not-a-uuid/repository/.github/skills', P), join(projects, UUID_A, 'repository/deeper/.github/skills', P),
            join(projects, UUID_A, '.cache/.github/skills', P), join(projects, UUID_A.toUpperCase(), 'repository/.github/skills', P)];
        for (const skill of outside) place(skill, OLD);
        fx.run({ workspace: root });
        for (const skill of outside) assert.deepEqual(text(skill), OLD, skill);
        // The cap holds across both levels.
        for (let i = 0; i < 70; i++) mkdirSync(join(root, `child-${String(i).padStart(2, '0')}`));
        const capped = workspaces(root);
        assert.equal(capped.length, 64);
        assert.equal(capped[0], root);
        assert.equal(workspaces(root, 70).length, 70);
        assert.ok(workspaces(root, 80).includes(join(projects, UUID_A, 'repository')));
        assert.deepEqual(workspaces(join(root, 'missing')), []);
    } finally { fx.done(); }
});

test('editor-state.sh replaces exact releases in the opened folder by default; EZIL_SKILL_SEED_WORKSPACE=off leaves it alone', () => {
    const fx = fixture();
    try {
        const skill = join(fx.workspace, 'projects', UUID_A, '.github/skills', P);
        place(skill, OLD);
        // Stands in for the image's seed: the real module, with the image's skill folder and the stand-in release table.
        const wrapper = join(fx.dir, 'seed-wrapper.mjs'), argsLog = join(fx.dir, 'args.json');
        writeFileSync(wrapper, [
            "import { writeFileSync } from 'node:fs';",
            'const { seed } = await import(process.env.SEED_MODULE);',
            'const args = process.argv.slice(2);',
            'writeFileSync(process.env.SEED_ARGS, JSON.stringify(args));',
            'const options = {};',
            'for (let i = 0; i < args.length; i += 2) options[args[i].slice(2)] = args[i + 1];',
            "seed({ ...options, source: process.env.SEED_SOURCE, releases: JSON.parse(process.env.SEED_RELEASES), now: new Date('2026-12-06T07:00:00Z') });",
            ''].join('\n'));
        // editor-state.sh runs `node` from PATH. Under bun, process.execPath is bun, so find the real node first.
        const probe = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
        assert.equal(probe.status, 0, `node must be on PATH: ${probe.error ?? probe.stderr}`);
        const node = probe.stdout.trim();
        assert.ok(node.startsWith('/') && existsSync(node), node);
        const start = (flag, seedPath = wrapper) => spawnSync('bash', ['-c', '. "$1"\nezil_editor_seed_skills "$2" "$3" "$4"', 'seed-test', EDITOR_STATE, fx.workspace, fx.home, seedPath], {
            encoding: 'utf8',
            env: {
                PATH: `${dirname(node)}:/usr/bin:/bin`, SEED_MODULE: new URL('./ezil-skill-seed.mjs', import.meta.url).href, SEED_ARGS: argsLog,
                SEED_SOURCE: SOURCE, SEED_RELEASES: JSON.stringify(RELEASES_WITH_OLD), ...(flag === undefined ? {} : { EZIL_SKILL_SEED_WORKSPACE: flag }),
            },
        });
        const before = tree(fx.workspace);
        const off = start('off');
        assert.equal(off.status, 0, off.stderr);
        assert.deepEqual(JSON.parse(readFileSync(argsLog, 'utf8')), ['--home', fx.home]);
        assert.deepEqual(tree(fx.workspace), before);
        assert.deepEqual(kept(fx.home), []);
        const byDefault = start(undefined);
        assert.equal(byDefault.status, 0, byDefault.stderr);
        assert.deepEqual(JSON.parse(readFileSync(argsLog, 'utf8')), ['--home', fx.home, '--workspace', fx.workspace]);
        assert.deepEqual(read(skill), current(P));
        assert.equal(kept(fx.home).length, 1);
        assert.equal(start('on').status, 0);
        assert.deepEqual(JSON.parse(readFileSync(argsLog, 'utf8')), ['--home', fx.home, '--workspace', fx.workspace]);
        // A missing or failing seed never stops the desktop.
        const missing = start(undefined, join(fx.dir, 'no-such-seed.mjs'));
        assert.deepEqual([missing.status, missing.stdout], [0, '']);
        const failing = join(fx.dir, 'failing-seed.mjs');
        writeFileSync(failing, 'process.exit(3);\n');
        const failed = start(undefined, failing);
        assert.equal(failed.status, 0);
        assert.match(failed.stdout, /the EZiL skill seed did not finish \(exit 3\)/);
    } finally { fx.done(); }
});
