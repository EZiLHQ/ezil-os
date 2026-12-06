// node --test skills/ezil-provider-setup.test.mjs
// The portable EZiL provider setup skill (skills/ezil-provider-setup/). Kept outside the skill folder so the folder
// stays exactly what a member copies into a project's .github/skills/.
//
// From r4 the skill is one file, SKILL.md, owned by the EZiL CLI (skills/ezil-provider-setup/SKILL.md at
// 5689e8ecc61a18b8097bfdce1dc6cfeade3f3938). It runs the CLI's own `ezil setup claude`, which embeds and tests what the
// r1-r3 helper (ezil-provider-setup.mjs) did, so this repository keeps only the published bytes and checks them here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SKILL = fileURLToPath(new URL('./ezil-provider-setup', import.meta.url));
const R4_SHA256 = '72e757519551aaa9bf216a3dba4b5c1228cdf6d9024d14caf5ba023e45adb5b4';
// `git hash-object` of the same bytes: the blob the EZiL CLI commit names for that path.
const R4_GIT_BLOB = '3e249e3f3e02fbd005b3480ff075cbe8dfaee910';

test('the skill folder is exactly the r4 SKILL.md published by the EZiL CLI', () => {
    assert.deepEqual(readdirSync(SKILL), ['SKILL.md']);
    const bytes = readFileSync(`${SKILL}/SKILL.md`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), R4_SHA256);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), R4_GIT_BLOB);
});

test('r4 dispatches setup to the EZiL CLI with a private result file and never to a bundled helper', () => {
    const text = readFileSync(`${SKILL}/SKILL.md`, 'utf8');
    assert.match(text, /^---\nname: ezil-provider-setup\ndescription: Set up Claude Code with EZiL\. /);
    assert.ok(text.includes('`mktemp -d`'));
    assert.ok(text.includes('`ezil setup claude --json --result-file <folder>/result.json`'));
    assert.ok(text.includes('`/run/ezil/bin/ezil`'));
    assert.ok(!text.includes('ezil-provider-setup.mjs'));
});
