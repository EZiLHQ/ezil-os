#!/usr/bin/env node
// Desktop start, before code-server opens: keeps the EZiL Claude Code setup skill current from the copy in this image
// (/usr/local/lib/ezil/skills, byte-pinned at build and again here). It never runs the skill and sends nothing.
//
// Code 1.141 reads skills from <folder>/{.agents,.github,.claude}/skills and ~/{.agents,.copilot,.claude}/skills, and a
// workspace copy of a name hides the user one. So, in HOME (never the personal ~/.claude):
//   - the current skill is kept under the distinct name ezil-claude-code in ~/.copilot/skills, which no copy named
//     ezil-provider-setup can hide;
//   - a copy of ezil-provider-setup in ~/.agents or ~/.copilot whose files are exactly a published release (r1, r2, r3:
//     SKILL.md and ezil-provider-setup.mjs; r4: SKILL.md only) is backed up under ~/.ezil-skill-backups and replaced by
//     the current one (r5: SKILL.md only, which runs the EZiL CLI's `ezil setup claude` and then points the member at
//     Open Claude Code with EZiL for the editor panel; a replacement of r1-r3 drops the old helper file).
// With --workspace (editor-state.sh passes it unless EZIL_SKILL_SEED_WORKSPACE=off), the same exact-release replacement
// also covers the opened folder, its direct sub-folders and the Open-in-OS checkouts <folder>/projects/<uuid> and their
// direct sub-folders. Nothing is ever installed there. Any other copy (edited, extra or missing files, a link) is left
// exactly as it is.
//
// Each replacement is a journaled transaction: the journal in ~/.ezil-skill-backups names the staging and set-aside
// folders it allocated next to skills/ (never inside, so Code never sees two copies). A later start repairs an
// interrupted one from its journal only, and removes a folder only when its contents prove it is that transaction's.
// The whole run holds an flock on ~/.ezil-skill-backups/seed.lock; a second seed for the same HOME skips.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PRIMARY = 'ezil-provider-setup';
const DISTINCT = 'ezil-claude-code';
const HELPER = 'ezil-provider-setup.mjs';
const MAX_FILE = 256 * 1024;
const JOURNAL = /^journal-([0-9a-f]{16})\.json$/;
// Open-in-OS checkouts live at <folder>/projects/<repositoryId> (worker/src/repo-open.ts), a lowercase UUID.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const release = (skill, helper) => helper === undefined ? { 'SKILL.md': skill } : { 'SKILL.md': skill, [HELPER]: helper };
const R3_HELPER = 'a1c38e8303899ff06f32579d6bd2c1b9f738645e90d8ce8b2dd65f9758cd1374';
/**
 * Every published release of each name, by member SHA-256: a release is exactly these files, no more and no fewer.
 * `current` is the one this image installs. r4 is the EZiL CLI's skills/ezil-provider-setup/SKILL.md at 5689e8ec; r5 is
 * r4 with steps 5-6 pointing the member at Open Claude Code with EZiL for the editor panel and reporting the CLI check and
 * the panel apart, and the stock Codex section restated.
 * Each d is the same bytes as its r with only the frontmatter name changed to ezil-claude-code (d2 = r4, d3 = r5).
 */
export const RELEASES = {
    [PRIMARY]: {
        current: 'r5',
        r1: release('d8546980c8a5199e5fa380bf190e89f6e4162ce223e8099d2838e790b5e9d440', '174c793ef64b7dba51917c9282d512cdc195c141d480f32ca58137b44c821d45'),
        r2: release('d8546980c8a5199e5fa380bf190e89f6e4162ce223e8099d2838e790b5e9d440', '60396976d86e9455a1a52f3fed17fa29248337ad50cc73e04ffca2a2393a298a'),
        r3: release('2f00eecfa599df5cc13f8cf0fcc6ef2ee17e4cf34e61725c3b513d9f9c6b3590', R3_HELPER),
        r4: release('72e757519551aaa9bf216a3dba4b5c1228cdf6d9024d14caf5ba023e45adb5b4'),
        r5: release('c6454e055c6112d6e891170242139aa2b6569ed909c7e0030c9958c02beea29b'),
    },
    [DISTINCT]: {
        current: 'd3',
        d1: release('77706383e1c1767f36136e4324e1fe204ce1c55e3e7f233f1c6a8a28e0b3920d', R3_HELPER),
        d2: release('0d654063b8f98750c2f56c0aff29dc9157c25d4d25bfa0b12520cf8eee406af1'),
        d3: release('cb86d5deaa9bbc90b99a0e530f1837ae182b21dac700b02e034d33a633c39de4'),
    },
};
const sameFiles = (a, b) => a.length === b.length && [...a].sort().every((file, i) => file === [...b].sort()[i]);
const WORKSPACE_OWNERS = ['.agents', '.github', '.claude'];
// Never ~/.claude: that is the member's personal Claude, which also reads its skills folder.
const USER_OWNERS = ['.agents', '.copilot'];

/** The current files of both names from the image, exactly the current release's set, each checked against its pin. */
export function readManaged(source, releases = RELEASES) {
    const files = {};
    for (const name of [PRIMARY, DISTINCT]) {
        const pins = releases[name][releases[name].current];
        if (!sameFiles(readdirSync(join(source, name)), Object.keys(pins))) throw new Error(`the image's ${name} files do not match their pins`);
        files[name] = {};
        for (const file of Object.keys(pins)) {
            files[name][file] = readFileSync(join(source, name, file));
            if (files[name][file].length > MAX_FILE || sha(files[name][file]) !== pins[file]) throw new Error(`the image's ${name} files do not match their pins`);
        }
    }
    return files;
}

const lstatOrNull = path => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const realDirectory = path => lstatOrNull(path)?.isDirectory() === true;

/**
 * The release an installed copy is (its files are exactly that release's set, each byte-identical), 'customized' for
 * anything else, or null when there is none. `files` lists what a backup of it has to keep.
 */
export function classify(skill, releases) {
    const stat = lstatOrNull(skill);
    if (stat === null) return null;
    if (!stat.isDirectory()) return { release: 'customized' };
    const entries = readdirSync(skill).sort();
    const candidates = Object.keys(releases).filter(key => key !== 'current' && sameFiles(Object.keys(releases[key]), entries));
    if (candidates.length === 0) return { release: 'customized' };
    const hashes = {};
    for (const file of entries) {
        const entry = lstatSync(join(skill, file));
        if (!entry.isFile() || entry.size > MAX_FILE) return { release: 'customized' };
        hashes[file] = sha(readFileSync(join(skill, file)));
    }
    const match = candidates.find(key => entries.every(file => releases[key][file] === hashes[file]));
    if (match === undefined) return { release: 'customized' };
    return { release: match, files: entries, mode: stat.mode & 0o777, fileMode: lstatSync(join(skill, 'SKILL.md')).mode & 0o777 };
}

function writeDurable(path, bytes, mode) {
    const fd = openSync(path, 'wx', mode);
    try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

/** ~/.ezil-skill-backups: created private, and used only when it is a real directory of this user that nobody else can write. */
export function backupDirectory(home) {
    const dir = join(home, '.ezil-skill-backups');
    if (!realDirectory(home)) throw new Error('HOME is not a real directory');
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) throw new Error('~/.ezil-skill-backups is not a private directory');
    return dir;
}

/**
 * One seed per profile at a time. flock(1) locks the open file description it inherits as fd 3, which this process
 * keeps, so the lock lasts until `release` or this process exits and a crashed seed never leaves it behind. Returns
 * null when another seed holds it.
 */
export function lockProfile(backups) {
    const fd = openSync(join(backups, 'seed.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    let held = false;
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error('the seed lock is not a private file');
        const taken = spawnSync('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
        if (taken.status === 75) return null;
        if (taken.status !== 0) throw new Error('could not take the seed lock');
        held = true;
        return { release: () => closeSync(fd) };
    } finally {
        if (!held) closeSync(fd);
    }
}

/** A staging folder holds only this transaction's writes: current release files that are the start of the managed bytes. */
function ownStage(stage, files) {
    return readdirSync(stage).every(file => {
        const stat = lstatSync(join(stage, file));
        return Object.hasOwn(files, file) && stat.isFile() && stat.size <= files[file].length
            && readFileSync(join(stage, file)).equals(files[file].subarray(0, stat.size));
    });
}

/** Finish or undo the transactions an earlier start left behind, from their journals; keep whatever is not provably theirs. */
export function recover(backups, files, { releases = RELEASES, rename = renameSync } = {}) {
    const results = [];
    for (const entry of readdirSync(backups).filter(name => JOURNAL.test(name)).sort()) {
        const journal = join(backups, entry), suffix = entry.match(JOURNAL)[1];
        let record;
        try { record = lstatSync(journal).isFile() ? JSON.parse(readFileSync(journal, 'utf8')) : null; } catch { record = null; }
        const name = record?.name, skill = record?.skill, parent = typeof skill === 'string' ? dirname(dirname(skill)) : '';
        if (![PRIMARY, DISTINCT].includes(name) || typeof skill !== 'string' || basename(skill) !== name || basename(dirname(skill)) !== 'skills'
            || record.stage !== join(parent, `.${name}.stage-${suffix}`) || record.aside !== join(parent, `.${name}.previous-${suffix}`)) {
            results.push({ target: journal, status: 'retained', reason: 'unreadable journal' });
            continue;
        }
        let kept = false;
        try {
            if (lstatOrNull(skill) === null && realDirectory(record.aside)) rename(record.aside, skill);
            if (realDirectory(record.aside)) {
                // The swap finished: the set-aside folder is the replaced release, already backed up.
                if (Object.hasOwn(releases[name], classify(record.aside, releases[name]).release)) rmSync(record.aside, { recursive: true, force: true });
                else kept = true;
            }
            if (realDirectory(record.stage)) {
                if (ownStage(record.stage, files[name])) rmSync(record.stage, { recursive: true, force: true });
                else kept = true;
            }
        } catch { kept = true; }
        if (kept || lstatOrNull(record.aside) || lstatOrNull(record.stage)) results.push({ target: skill, status: 'retained', reason: 'interrupted update kept for review' });
        else { rmSync(journal, { force: true }); results.push({ target: skill, status: 'repaired' }); }
    }
    return results;
}

/** Bring `<base>/<owner>/skills/<name>` to the current release; install it only when asked and absent. */
export function updateCopy(base, owner, name, files, { releases = RELEASES, backups, install = false, rename = renameSync, stamp = '' }) {
    const parent = join(base, owner), skills = join(parent, 'skills'), skill = join(skills, name);
    const known = releases[name], current = known.current;
    const result = status => ({ target: skill, status });
    try {
        if (!realDirectory(base)) return result('absent');
        // A link or file where a folder belongs is the member's arrangement: never written through, and each level is
        // checked before anything is created below it.
        const linked = () => lstatOrNull(skill) === null && !install ? result('absent') : result('customized');
        if (install && lstatOrNull(parent) === null) mkdirSync(parent, { mode: 0o755 });
        const parentStat = lstatOrNull(parent);
        if (parentStat === null) return result('absent');
        if (!parentStat.isDirectory() || realpathSync(parent) !== join(realpathSync(base), owner)) return linked();
        if (install && lstatOrNull(skills) === null) mkdirSync(skills, { mode: 0o755 });
        const skillsStat = lstatOrNull(skills);
        if (skillsStat === null) return result('absent');
        if (!skillsStat.isDirectory() || realpathSync(skills) !== join(realpathSync(base), owner, 'skills')) return linked();
        const found = classify(skill, known);
        if (found === null && !install) return result('absent');
        if (found?.release === current) return { ...result('current'), release: current };
        if (found?.release === 'customized') return result('customized');
        const suffix = randomBytes(8).toString('hex');
        const stage = join(parent, `.${name}.stage-${suffix}`), aside = join(parent, `.${name}.previous-${suffix}`);
        const journal = join(backups, `journal-${suffix}.json`);
        writeDurable(journal, JSON.stringify({ name, skill, stage, aside }), 0o600);
        let consistent = true;
        try {
            if (found !== null) {
                // The replaced release is kept outside every skills folder; without a backup nothing is replaced.
                const kept = join(backups, `${name}-${found.release}-${stamp}-${suffix}`);
                mkdirSync(kept, { mode: 0o700 });
                for (const file of found.files) writeDurable(join(kept, file), readFileSync(join(skill, file)), 0o600);
            }
            // Exactly the current release's files: a member file an older release had and this one does not (the r1-r3
            // helper) leaves with the set-aside folder.
            mkdirSync(stage, { mode: found?.mode ?? 0o755 });
            for (const file of Object.keys(files)) writeDurable(join(stage, file), files[file], found?.fileMode ?? 0o644);
            if (found === null) {
                rename(stage, skill);
                return { ...result('installed'), release: current };
            }
            rename(skill, aside);
            try { rename(stage, skill); } catch (error) {
                try { rename(aside, skill); } catch { consistent = false; }
                throw error;
            }
            rmSync(aside, { recursive: true, force: true });
            return { ...result('upgraded'), from: found.release, release: current };
        } finally {
            // Only this transaction's own folders; with the copy out of place the journal stays for the next start.
            rmSync(stage, { recursive: true, force: true });
            if (consistent) rmSync(journal, { force: true });
        }
    } catch (error) {
        return { ...result('failed'), error: error?.code ?? 'error' };
    }
}

/** Direct, non-hidden sub-folders that are real directories (never a link), sorted. */
const subfolders = dir => readdirSync(dir).filter(name => !name.startsWith('.')).sort().map(name => join(dir, name)).filter(realDirectory);

/**
 * The folder Code opens, its direct non-hidden sub-folders, and each Open-in-OS checkout <folder>/projects/<uuid> with
 * its direct non-hidden sub-folders (such as the clone at <uuid>/repository). Every level is a real directory, never a
 * link, and the total is capped.
 */
export function workspaces(root, limit = 64) {
    if (!root || !realDirectory(root)) return [];
    const bases = [root, ...subfolders(root)];
    const projects = join(root, 'projects');
    if (realDirectory(projects)) {
        for (const checkout of subfolders(projects).filter(path => UUID.test(basename(path)))) {
            if (bases.length >= limit) break;
            bases.push(checkout, ...subfolders(checkout));
        }
    }
    return [...new Set(bases)].slice(0, limit);
}

export function seed({ source = '/usr/local/lib/ezil/skills', workspace, home, releases = RELEASES, rename = renameSync, now = new Date() }) {
    const files = readManaged(source, releases);
    const backups = backupDirectory(home);
    // The whole recover-and-write run holds the profile's lock; a concurrent seed leaves everything, journals included, alone.
    const lock = lockProfile(backups);
    if (lock === null) return [{ target: home, status: 'skipped', reason: 'another seed is running for this profile' }];
    try {
        const results = recover(backups, files, { releases, rename });
        const options = { releases, rename, backups, stamp: now.toISOString().replace(/[-:]|\.\d+/g, '') };
        for (const base of workspaces(workspace)) for (const owner of WORKSPACE_OWNERS) results.push(updateCopy(base, owner, PRIMARY, files[PRIMARY], options));
        for (const owner of USER_OWNERS) results.push(updateCopy(home, owner, PRIMARY, files[PRIMARY], options));
        results.push(updateCopy(home, '.copilot', DISTINCT, files[DISTINCT], { ...options, install: true }));
        return results.filter(result => result.status !== 'absent');
    } finally {
        lock.release();
    }
}

function options(args) {
    const parsed = {};
    for (let i = 0; i < args.length; i += 2) {
        const key = { '--workspace': 'workspace', '--home': 'home', '--source': 'source' }[args[i]];
        if (!key || args[i + 1] === undefined || key in parsed) throw new Error('usage: ezil-skill-seed.mjs --home DIR [--workspace DIR] [--source DIR]');
        parsed[key] = args[i + 1];
    }
    if (!parsed.home) throw new Error('usage: ezil-skill-seed.mjs --home DIR [--workspace DIR] [--source DIR]');
    return parsed;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    try {
        const results = seed(options(process.argv.slice(2)));
        for (const result of results) console.log(JSON.stringify({ event: 'ezil_skill_seed', ...result }));
        process.exitCode = results.some(result => result.status === 'failed') ? 1 : 0;
    } catch (error) {
        console.log(JSON.stringify({ event: 'ezil_skill_seed', status: 'refused', error: error instanceof Error ? error.message : 'failed' }));
        process.exitCode = 1;
    }
}
