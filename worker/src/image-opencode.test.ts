/** Static image contract: opencode must be baked in, outside user save quotas. */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// Join Docker continuations so a cache cleanup in a later layer cannot pass.
// Drop comments so documentation cannot stand in for an actual instruction.
const instructions = readFileSync(join(import.meta.dir, '..', 'Dockerfile'), 'utf8')
    .replace(/^\s*#.*$/gm, '')
    .replace(/\\\r?\n\s*/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

function installRun (): string {
    const matches = instructions.filter((line) => /^RUN\s/.test(line) && /\bopencode-ai\b/.test(line));
    expect(matches).toHaveLength(1);
    return matches[0]!;
}

describe('worker/Dockerfile preinstalls opencode', () => {
    it('installs the exact pinned opencode-ai version globally under /usr/local', () => {
        const run = installRun();
        expect(run).toMatch(/^RUN npm install\s[^;&]*\bopencode-ai@1\.19\.0(?=\s|$)/);
        expect(run).toMatch(/\s--global(?=\s|$)/);
        expect(run).toMatch(/\s--prefix \/usr\/local(?=\s|$)/);
    });

    it('installs in the final stage before the npm inventory and image manifest', () => {
        const installIndex = instructions.indexOf(installRun());
        const finalStageIndex = instructions.findLastIndex((line) => /^FROM\s/.test(line));
        const inventoryIndex = instructions.findIndex((line) => /^RUN\s/.test(line)
            && line.includes('> /etc/ezil-image-npm-global.txt'));
        const manifestIndex = instructions.findIndex((line) => /^RUN python3 .*\/ezil-image-manifest\.py\b/.test(line));
        expect(finalStageIndex).toBeGreaterThanOrEqual(0);
        expect(installIndex).toBeGreaterThan(finalStageIndex);
        expect(inventoryIndex).toBeGreaterThan(installIndex);
        expect(manifestIndex).toBeGreaterThan(inventoryIndex);
        expect(instructions[inventoryIndex]).toContain('/usr/local/lib/node_modules/*');
    });

    it('cleans the npm cache after installation in the same RUN', () => {
        const run = installRun();
        expect(run).toMatch(/&&\s+npm cache clean --force(?=\s|$)/);
        expect(run.indexOf('npm cache clean --force')).toBeGreaterThan(run.indexOf('opencode-ai@'));
    });

    it('checks the executable and PATH in login and non-login shells during the build', () => {
        const run = installRun();
        expect(run).toContain('&& test -x /usr/local/bin/opencode');
        for (const mode of ['-c', '-lc']) {
            expect(run).toContain(`&& bash ${mode} 'test "$(command -v opencode)" = /usr/local/bin/opencode'`);
        }
    });
});

describe('OpenCode editor extension image', () => {
    const archive = join(import.meta.dir, '..', 'opencode', 'dist', 'sst-dev.opencode-1.0.0.vsix');
    const builtIn = '/usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode';

    it('pins the official MIT VSIX and its identity', () => {
        const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
        expect(digest).toBe('ddec815ab9a4a481b351e1ea297996688a443d9ac02cb21b7d9b423ce315e0c4');
        const manifest = JSON.parse(execFileSync('unzip', ['-p', archive, 'extension/package.json'], { encoding: 'utf8' }));
        expect([manifest.publisher, manifest.name, manifest.version, manifest.license, manifest.main]).toEqual([
            'sst-dev', 'opencode', '1.0.0', 'MIT', './dist/extension.js',
        ]);
        expect(manifest.engines.vscode).toBe('^1.94.0');
        expect(readFileSync(join(import.meta.dir, '..', 'opencode', 'LICENSE'), 'utf8')).toContain('MIT License');
    });

    it('installs the extension after its CLI, as a built-in before image inventory', () => {
        const cli = instructions.indexOf(installRun());
        const copy = instructions.findIndex(line => line === 'COPY opencode/dist/sst-dev.opencode-1.0.0.vsix /tmp/opencode.vsix');
        const license = instructions.findIndex(line => line === 'COPY opencode/LICENSE /tmp/opencode.LICENSE');
        const install = instructions.findIndex(line => /^RUN echo 'ddec815/.test(line));
        const inventory = instructions.findIndex(line => line.includes('> /etc/ezil-image-npm-global.txt'));
        expect(copy).toBeGreaterThan(cli);
        expect(license).toBeGreaterThan(copy);
        expect(install).toBeGreaterThan(license);
        expect(inventory).toBeGreaterThan(install);
        expect(instructions[install]).toContain(`mv /tmp/opencode-extension/extension ${builtIn}`);
        expect(instructions[install]).toContain(`mv /tmp/opencode.LICENSE ${builtIn}/LICENSE.txt`);
        expect(instructions[install]).toContain('sha256sum --check --strict');
    });
});
