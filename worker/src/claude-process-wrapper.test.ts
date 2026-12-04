/**
 * Official Claude Code on a noexec extensions dir: the image-owned process wrapper
 * runs the pinned CLI and never the profile's program, editor-state.sh sets the
 * machine-scoped wrapper setting only where the extensions dir is noexec, and the
 * Dockerfile pins the same version the wrapper names.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const worker = join(import.meta.dir, '..');
const wrapperSource = readFileSync(join(worker, 'claude-code', 'claude-process-wrapper.sh'), 'utf8');
const VERSION = '2.1.334';
const PINNED = `/usr/local/lib/ezil/claude-code/${VERSION}/claude`;
const AWS_EXTENSIONS = '/var/lib/ezil-profiles/code-server-extensions';
// An Open VSX gallery install keeps the platform in the folder name; `--install-extension <file.vsix>` does not.
type Layout = 'gallery' | 'direct';
const LAYOUTS: Layout[] = ['gallery', 'direct'];
const bundledUnder = (dir: string, version = VERSION, layout: Layout = 'gallery') =>
    `${dir}/anthropic.claude-code-${version}${layout === 'gallery' ? '-linux-x64' : ''}/resources/native-binary/claude`;

function executable(path: string, body: string) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, 0o755);
}

// The shipped wrapper with only its pinned path redirected to a recording fixture.
function wrapperFixture() {
    const root = mkdtempSync(join(tmpdir(), 'claude-wrapper-'));
    const record = join(root, 'pinned-argv');
    const profileRan = join(root, 'profile-ran');
    const pinned = join(root, 'image', 'claude');
    executable(pinned, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nprintf '%s\\n' "\${EZIL_AI_BASE_URL-unset}" >> '${record}'\nexit 7\n`);
    expect(wrapperSource).toContain(`pinned=${PINNED}\n`);
    const wrapper = join(root, 'wrapper');
    executable(wrapper, wrapperSource.replace(`pinned=${PINNED}\n`, `pinned=${pinned}\n`));
    const extensions = join(root, 'extensions');
    const profileProgram = `#!/bin/sh\ntouch '${profileRan}'\n`;
    for (const layout of LAYOUTS) {
        executable(bundledUnder(extensions, VERSION, layout), profileProgram);
        executable(bundledUnder(extensions, '2.1.340', layout), profileProgram);
    }
    const run = (args: string[], env: Record<string, string | undefined> = { CODE_SERVER_EXTENSIONS_DIR: extensions }) =>
        spawnSync(wrapper, args, { encoding: 'utf8', env: { PATH: process.env.PATH, EZIL_AI_BASE_URL: 'https://gateway.example', ...env } });
    const recorded = () => existsSync(record) ? readFileSync(record, 'utf8').trimEnd().split('\n') : null;
    return { root, extensions, run, recorded, profileRan: () => existsSync(profileRan) };
}

describe('claude-process-wrapper', () => {
    for (const layout of LAYOUTS) {
        it(`drops the recognized ${layout} bundled path and execs the pinned CLI with the remaining args and env`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(f.extensions, VERSION, layout), '--output-format', 'stream-json', '--model', 'a b']);
                expect(result.status).toBe(7);
                expect(f.recorded()).toEqual(['--output-format', 'stream-json', '--model', 'a b', 'https://gateway.example']);
                expect(f.profileRan()).toBe(false);
            } finally { rmSync(f.root, { recursive: true }); }
        });

        it(`recognizes the ${layout} AWS profile path when the extensions dir is not in the environment`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(AWS_EXTENSIONS, VERSION, layout), '--version'], {});
                expect(result.status).toBe(7);
                expect(f.recorded()).toEqual(['--version', 'https://gateway.example']);
            } finally { rmSync(f.root, { recursive: true }); }
        });

        it(`refuses another ${layout} extension version without running either program`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(f.extensions, '2.1.340', layout), '--version']);
                expect(result.status).toBe(126);
                expect(result.stderr).toContain(`the installed extension is anthropic.claude-code-2.1.340${layout === 'gallery' ? '-linux-x64' : ''}.`);
                expect(result.stderr).toContain(`choose Install Specific Version, pick ${VERSION}, and turn off Auto Update for it`);
                expect(f.recorded()).toBeNull();
                expect(f.profileRan()).toBe(false);
            } finally { rmSync(f.root, { recursive: true }); }
        });

        it(`refuses the ${layout} path of the pinned version under another extensions root`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(join(f.root, 'elsewhere'), VERSION, layout)]);
                expect(result.status).toBe(126);
                expect(f.recorded()).toBeNull();
                expect(f.profileRan()).toBe(false);
            } finally { rmSync(f.root, { recursive: true }); }
        });
    }

    it('explains a recognized launch before the host has bound the verified CLI, running nothing', () => {
        const f = wrapperFixture();
        try {
            rmSync(join(f.root, 'image', 'claude'));
            for (const layout of LAYOUTS) {
                const result = f.run([bundledUnder(f.extensions, VERSION, layout), '--version']);
                expect(result.status).toBe(126);
                expect(result.stderr).toContain(`Claude Code ${VERSION} is installed but this computer has not enabled it yet. Restart the computer`);
            }
            expect(f.profileRan()).toBe(false);
        } finally { rmSync(f.root, { recursive: true }); }
    });

    it('refuses the pinned version built for another platform', () => {
        const f = wrapperFixture();
        try {
            const result = f.run([`${f.extensions}/anthropic.claude-code-${VERSION}-darwin-arm64/resources/native-binary/claude`]);
            expect(result.status).toBe(126);
            expect(result.stderr).toContain(`the installed extension is anthropic.claude-code-${VERSION}-darwin-arm64.`);
            expect(f.recorded()).toBeNull();
        } finally { rmSync(f.root, { recursive: true }); }
    });

    it('refuses a look-alike path, a bare flag and no arguments', () => {
        const f = wrapperFixture();
        try {
            const lookAlikes = LAYOUTS.map((layout) => bundledUnder(`${f.extensions}/../extensions`, VERSION, layout));
            for (const args of [...lookAlikes.map((path) => [path]), ['--version'], []]) {
                const result = f.run(args);
                expect(result.status).toBe(126);
                expect(result.stderr).toContain('EZiL: Claude Code cannot start here');
                expect(result.stderr).not.toContain('--version');
            }
            expect(f.recorded()).toBeNull();
            expect(f.profileRan()).toBe(false);
        } finally { rmSync(f.root, { recursive: true }); }
    });
});

// Seeds through the shipped helper; findmnt is shimmed to report the mount options.
function seedFixture(options: string | null, { wrapperExists = true, extensionsLeaf = true } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'claude-seed-'));
    const userData = join(root, 'user');
    const workspace = join(root, 'workspace');
    const extensions = join(root, 'profiles', 'code-server-extensions');
    mkdirSync(join(workspace, '.ezil'), { recursive: true });
    mkdirSync(extensionsLeaf ? extensions : join(root, 'profiles'), { recursive: true });
    const wrapper = join(root, 'image', 'claude-process-wrapper');
    if (wrapperExists) executable(wrapper, '#!/bin/sh\nexit 0\n');
    const probed = join(root, 'findmnt-target');
    const findmnt = options === null
        ? 'findmnt() { return 1; }'
        : `findmnt() { printf '%s\\n' "$5" > '${probed}'; printf '%s\\n' '${options}'; }`;
    const result = spawnSync('bash', ['-c',
        `set -euo pipefail\nflock() { return 0; }\n${findmnt}\n. "$1"\nEZIL_CLAUDE_PROCESS_WRAPPER="$4"\nexport CODE_SERVER_EXTENSIONS_DIR="$5"\nezil_editor_prepare "$2" "$3"`,
        'bash', join(worker, 'scripts', 'editor-state.sh'), userData, workspace, wrapper, extensions], { encoding: 'utf8' });
    const machine = JSON.parse(readFileSync(join(userData, 'Machine', 'settings.json'), 'utf8'));
    const probedPath = existsSync(probed) ? readFileSync(probed, 'utf8').trim() : null;
    rmSync(root, { recursive: true });
    return { result, machine, wrapper, extensions, root, probedPath };
}

describe('editor-state seeds the Claude Code process wrapper', () => {
    it('sets the machine-scoped wrapper when the extensions dir is noexec', () => {
        const s = seedFixture('rw,nosuid,nodev,noexec,relatime');
        expect(s.result.status).toBe(0);
        expect(s.machine['claudeCode.claudeProcessWrapper']).toBe(s.wrapper);
        expect(s.probedPath).toBe(s.extensions);
        expect(s.machine['chat.utilityModel']).toBe('ezil/ezil/gemini-3.8-flash');
    });

    it('probes the nearest existing directory before the extensions dir exists', () => {
        const s = seedFixture('rw,noexec', { extensionsLeaf: false });
        expect(s.result.status).toBe(0);
        expect(s.probedPath).toBe(join(s.root, 'profiles'));
        expect(s.machine['claudeCode.claudeProcessWrapper']).toBe(s.wrapper);
    });

    it('leaves the vendor default where the extensions dir can execute, findmnt fails or the image has no wrapper', () => {
        for (const s of [
            seedFixture('rw,nosuid,nodev,relatime'),
            seedFixture('rw,noexecute-not-an-option'),
            seedFixture(null),
            seedFixture('rw,noexec', { wrapperExists: false }),
        ]) {
            expect(s.result.status).toBe(0);
            expect(Object.hasOwn(s.machine, 'claudeCode.claudeProcessWrapper')).toBe(false);
        }
    });
});

// Join Docker continuations and drop comments so documentation cannot stand in for an instruction.
const instructions = readFileSync(join(worker, 'Dockerfile'), 'utf8')
    .replace(/^\s*#.*$/gm, '')
    .replace(/\\\r?\n\s*/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

describe('worker/Dockerfile ships the wrapper, never the vendor program', () => {
    const arg = (name: string) => instructions.find((line) => line.startsWith(`ARG ${name}=`))?.slice(`ARG ${name}=`.length);
    const install = instructions.filter((line) => /^RUN\s/.test(line) && line.includes('/usr/local/lib/ezil/claude-process-wrapper'));
    const hostCli = readFileSync(join(worker, '..', 'infra', 'host-agent', 'lib', 'ezil_host', 'vendor_cli.py'), 'utf8');

    it('keeps the version the same in the image, the wrapper and the host provisioner', () => {
        expect(arg('CLAUDE_CODE_VERSION')).toBe(VERSION);
        expect(wrapperSource).toContain(`\nversion=${VERSION}\n`);
        expect(hostCli).toContain(`\nVERSION = "${VERSION}"\n`);
        expect(hostCli).toContain(`\nCONTAINER_DIR = f"/usr/local/lib/ezil/claude-code/{VERSION}"\n`);
        expect(hostCli).toContain('\nSHA256 = "38f89b5acce0c658cd0145adb53b27bcd26fa046f068d858f2df98c9f0467b05"\n');
    });

    it('neither downloads nor installs the vendor program, and checks the pinned path is left for the host bind', () => {
        const all = instructions.join('\n');
        expect(all).not.toContain('claude-code.vsix');
        expect(all).not.toContain('open-vsx.org/api/Anthropic');
        expect(all).not.toContain('native-binary/claude');
        expect(install).toHaveLength(1);
        const run = install[0]!;
        expect(run).toContain('chmod 0755 /usr/local/lib/ezil/claude-process-wrapper');
        expect(run).toContain('grep -qx "pinned=/usr/local/lib/ezil/claude-code/${CLAUDE_CODE_VERSION}/claude" /usr/local/lib/ezil/claude-process-wrapper');
        expect(run).toContain('test ! -e "/usr/local/lib/ezil/claude-code/${CLAUDE_CODE_VERSION}/claude"');
        expect(run).toContain('command -v findmnt');
    });

    it('installs the wrapper at the path editor-state.sh seeds, in the final stage before the image manifest', () => {
        const editorState = readFileSync(join(worker, 'scripts', 'editor-state.sh'), 'utf8');
        expect(editorState).toContain('\nEZIL_CLAUDE_PROCESS_WRAPPER=/usr/local/lib/ezil/claude-process-wrapper\n');
        const copy = instructions.indexOf('COPY claude-code/claude-process-wrapper.sh /usr/local/lib/ezil/claude-process-wrapper');
        const finalStage = instructions.findLastIndex((line) => /^FROM\s/.test(line));
        const manifest = instructions.findIndex((line) => /^RUN python3 .*\/ezil-image-manifest\.py\b/.test(line));
        expect(copy).toBeGreaterThan(finalStage);
        expect(instructions.indexOf(install[0]!)).toBeGreaterThan(copy);
        expect(manifest).toBeGreaterThan(instructions.indexOf(install[0]!));
    });
});
