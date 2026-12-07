// node --test skills/ezil-provider-setup.test.mjs
// The portable EZiL provider setup skill (skills/ezil-provider-setup/). Kept outside the skill folder so the folder
// stays exactly what a member copies into a project's .github/skills/.
//
// From r4 the skill is one file, SKILL.md. r4 is the EZiL CLI's (skills/ezil-provider-setup/SKILL.md at
// 5689e8ecc61a18b8097bfdce1dc6cfeade3f3938): it runs the CLI's own `ezil setup claude`, which embeds and tests what the
// r1-r3 helper (ezil-provider-setup.mjs) did. r5 is r4 with steps 5-6 sending an editor-panel request to the owner's own
// Open Claude Code with EZiL action and reporting the CLI check and the editor panel apart, and the stock Codex section
// restated. This repository keeps only the published bytes and checks them here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SKILL = fileURLToPath(new URL('./ezil-provider-setup', import.meta.url));
const R5_SHA256 = 'c6454e055c6112d6e891170242139aa2b6569ed909c7e0030c9958c02beea29b';
// `git hash-object` of the same bytes.
const R5_GIT_BLOB = '5131798c2ed34fde4ba5db9ed4e0c18215367514';

test('the skill folder is exactly the r5 SKILL.md', () => {
    assert.deepEqual(readdirSync(SKILL), ['SKILL.md']);
    const bytes = readFileSync(`${SKILL}/SKILL.md`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), R5_SHA256);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), R5_GIT_BLOB);
});

test('r5 dispatches setup to the EZiL CLI with a private result file and never to a bundled helper', () => {
    const text = readFileSync(`${SKILL}/SKILL.md`, 'utf8');
    assert.match(text, /^---\nname: ezil-provider-setup\ndescription: Set up Claude Code with EZiL\. /);
    assert.ok(text.includes('`mktemp -d`'));
    assert.ok(text.includes('`ezil setup claude --json --result-file <folder>/result.json`'));
    assert.ok(text.includes('`/run/ezil/bin/ezil`'));
    assert.ok(!text.includes('ezil-provider-setup.mjs'));
});

test('r5 sends the editor panel to the owner\'s own Open Claude Code with EZiL click and never reports the CLI check as panel setup', () => {
    const text = readFileSync(`${SKILL}/SKILL.md`, 'utf8');
    // Status-gated: the host's per-boot panel socket says whether the member's choice is already live.
    assert.ok(text.includes('`test -S /run/ezil/claude-panel/panel.sock && echo on || echo off`'));
    assert.ok(text.includes('**Open Claude Code with EZiL**'));
    assert.ok(text.includes('Never start it for them: do not call EZiL OS or its API for it and do not click anything.'));
    assert.ok(!text.includes('/api/shell/claude-panel-intent'), 'the skill never names the intent route');
    // The two results stay apart; the panel is verified only by a reply in the panel.
    assert.ok(text.includes('- **CLI check:** the result from step 4.'));
    assert.ok(text.includes('- **Editor panel:** not verified yet. It works only once a reply appears in the Claude Code panel itself'));
    assert.ok(!text.includes('whole setup'));
    assert.ok(!/panel uses the member’s own Anthropic sign-in/.test(text));
    assert.ok(!/This is not the Claude Code extension panel/.test(text));
    assert.ok(text.includes('Never ask the member to sign in to Anthropic or to provide an API key'));
    // Managed Codex is not offered yet, and no Codex socket path is named.
    assert.ok(text.includes('is not offered on this computer yet'));
    assert.ok(!/codex[^\n]*\.sock/i.test(text));
});
