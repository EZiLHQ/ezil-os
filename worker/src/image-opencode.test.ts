/** Static image contract: opencode must be baked in, outside user save quotas. */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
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

    it('ships the unmodified upstream launcher: the extension carries no provider configuration', () => {
        const extension = execFileSync('unzip', ['-p', archive, 'extension/dist/extension.js'], { encoding: 'utf8' });
        expect(extension).toContain('env:{OPENCODE_CALLER:"vscode"}');
        expect(extension).toContain('t.sendText("opencode")');
        expect(extension).not.toMatch(/EZIL_|ANTHROPIC_|OPENAI_|OPENCODE_CONFIG|baseURL|apiKey/);
    });
});

describe('OpenCode managed EZiL provider and relay image wiring', () => {
    const managedSource = readFileSync(join(import.meta.dir, '..', 'opencode', 'managed', 'opencode.json'), 'utf8');
    const managed = JSON.parse(managedSource);
    const relaySource = readFileSync(join(import.meta.dir, '..', 'opencode', 'ezil-opencode-relay.mjs'), 'utf8');
    const constant = (name: string) => new RegExp(`export const ${name} = (.+);`).exec(relaySource)?.[1];
    const relayPath = '/usr/local/lib/ezil/opencode/ezil-opencode-relay.mjs';
    const wiring = () => {
        const copyRelay = instructions.indexOf(`COPY opencode/ezil-opencode-relay.mjs ${relayPath}`);
        const copyManaged = instructions.indexOf('COPY opencode/managed/opencode.json /etc/opencode/opencode.json');
        const run = instructions.findIndex(line => /^RUN\s/.test(line) && line.includes('/etc/opencode/opencode.jsonc'));
        return { copyRelay, copyManaged, run };
    };

    it('declares only the ezil provider, on the relay, with an explicit Messages package and no file or env reference', () => {
        expect(Object.keys(managed)).toEqual(['$schema', 'provider']);
        expect(managed.$schema).toBe('https://opencode.ai/config.json');
        expect(Object.keys(managed.provider)).toEqual(['ezil']);
        const ezil = managed.provider.ezil;
        expect(ezil.name).toBe('EZiL');
        expect(ezil.npm).toBe('@ai-sdk/anthropic');
        expect(ezil.models).toBeUndefined();
        const keyFile = constant('RELAY_KEY_FILE')?.replaceAll("'", '');
        expect(keyFile).toBe('/run/ezil/opencode/relay-key');
        // A non-secret placeholder the relay refuses; it keeps a person's own ANTHROPIC_API_KEY / OPENAI_API_KEY out of
        // these requests until the relay's catalog replaces it with the key file.
        expect(ezil.options).toEqual({ baseURL: `http://${constant('RELAY_HOST')?.replaceAll("'", '')}:${constant('RELAY_PORT')}/v1`,
            apiKey: 'ezil-relay-not-ready' });
        // OpenCode substitutes {file:...} and {env:...} anywhere in the text, and refuses to start on a missing file: the
        // static file references neither, so OpenCode starts before (or without) the relay key.
        expect(managedSource).not.toContain('{file:');
        expect(managedSource).not.toContain('{env:');
        expect(managedSource).not.toContain(keyFile!);
        expect(managedSource).not.toMatch(/token|EZIL_AI|\.ezil|\/home\/|~\//i);
        for (const key of ['model', 'small_model', 'disabled_providers', 'enabled_providers']) expect(Object.hasOwn(managed, key)).toBe(false);
    });

    it('installs the relay and managed config in the final stage, before the image manifest', () => {
        const { copyRelay, copyManaged, run } = wiring();
        const extension = instructions.findIndex(line => /^RUN echo 'ddec815/.test(line));
        const manifest = instructions.findIndex(line => /^RUN python3 .*\/ezil-image-manifest\.py\b/.test(line));
        expect(copyRelay).toBeGreaterThan(extension);
        expect(copyManaged).toBeGreaterThan(copyRelay);
        expect(run).toBeGreaterThan(copyManaged);
        expect(manifest).toBeGreaterThan(run);
        expect(instructions[run]).toContain(`node --check ${relayPath}`);
        expect(instructions[run]).toContain("unexpected managed OpenCode config");
        // The build refuses any credential reference in the static file: the placeholder only, no {file:}, no {env:}.
        expect(instructions[run]).toContain("p.options.apiKey!=='ezil-relay-not-ready'");
        expect(instructions[run]).toContain("Object.keys(p.options).join()!=='baseURL,apiKey'");
        expect(instructions[run]).toContain('/\\{(env|file):/.test(raw)');
    });

    it('build check accepts the shipped managed config and refuses any other file or env reference', () => {
        const { run } = wiring();
        const check = /node -e "(.+)"$/.exec(instructions[run]!)?.[1]?.replaceAll('\\$', '$');
        expect(check).toBeDefined();
        const verify = (source: string) => spawnSync('node', ['-e', check!.replaceAll("'/etc/opencode/opencode.json'", 'process.argv[1]'), '--', source],
            { encoding: 'utf8', env: { PATH: process.env.PATH } });
        const root = mkdtempSync(join(tmpdir(), 'opencode-managed-'));
        try {
            const write = (name: string, value: string) => { const path = join(root, name); writeFileSync(path, value); return path; };
            expect(verify(write('shipped.json', managedSource)).status).toBe(0);
            const variants = [
                // The relay key file itself: a missing key would stop OpenCode from starting at all.
                managedSource.replace('ezil-relay-not-ready', '{file:/run/ezil/opencode/relay-key}'),
                managedSource.replace('ezil-relay-not-ready', '{file:/root/.ezil-token}'),
                managedSource.replace('ezil-relay-not-ready', '{env:EZIL_AI_PROXY_TOKEN}'),
                managedSource.replace('ezil-relay-not-ready', 'ezil-computer-relay'),
                managedSource.replace('"name": "EZiL"', '"name": "{file:/run/ezil/opencode/relay-key}"'),
                managedSource.replace('"name": "EZiL"', '"name": "{env:HOME}"'),
                managedSource.replace('"baseURL"', '"headers": {"x": "{file:/etc/shadow}"}, "baseURL"'),
            ];
            variants.forEach((source, index) => {
                expect(source).not.toBe(managedSource);
                expect(verify(write(`variant-${index}.json`, source)).status).not.toBe(0);
            });
        } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('links the managed catalog to the file the relay writes, and starts the relay the image installs', () => {
        const { run } = wiring();
        expect(constant('CATALOG_FILE')).toBe("'/run/ezil/opencode/catalog.jsonc'");
        expect(instructions[run]).toContain('ln -s /run/ezil/opencode/catalog.jsonc /etc/opencode/opencode.jsonc');
        const editorState = readFileSync(join(import.meta.dir, '..', 'scripts', 'editor-state.sh'), 'utf8');
        expect(editorState).toContain(`EZIL_OPENCODE_RELAY="\${EZIL_OPENCODE_RELAY:-${relayPath}}"`);
        expect(editorState).toContain('node "$EZIL_OPENCODE_RELAY" --start </dev/null >/dev/null 2>&1 8>&- 9>&-');
    });
});
