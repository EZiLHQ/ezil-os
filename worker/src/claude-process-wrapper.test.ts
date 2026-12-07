/**
 * Official Claude Code on a noexec extensions dir: the image-owned process wrapper
 * runs the pinned CLI and never the profile's program, editor-state.sh sets the
 * machine-scoped wrapper setting only where the extensions dir is noexec, and the
 * Dockerfile pins the same version the wrapper names.
 */
import { describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const worker = join(import.meta.dir, '..');
const wrapperSource = readFileSync(join(worker, 'claude-code', 'claude-process-wrapper.sh'), 'utf8');
const VERSION = '2.1.334';
const PINNED = `/usr/local/lib/ezil/claude-code/${VERSION}/claude`;
// The second official version the wrapper accepts: the one auto-update put on persisted profiles.
const ALSO = '2.1.337';
const ALSO_PINNED = `/usr/local/lib/ezil/claude-code/${ALSO}/claude`;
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

// The desktop's EZiL boot credentials: present in the extension host's env, never passed to the CLI.
const BOOT_ENV = {
    EZIL_AI_BASE_URL: 'https://gateway.example',
    EZIL_AI_PROXY_TOKEN: 'a'.repeat(64),
    EZIL_EDITOR_BRIDGE_TOKEN: 'b'.repeat(64),
    EZIL_PROFILE_EDITOR_BOOT_TOKEN: 'c'.repeat(64),
};
// What the recording CLI saw of them, then of the user's own variable (kept).
const CLI_ENV_SEEN = 'env:unset|unset|unset|unset|user-own';

// The shipped wrapper with only its pinned path redirected to a recording fixture.
function wrapperFixture() {
    const root = mkdtempSync(join(tmpdir(), 'claude-wrapper-'));
    const record = join(root, 'pinned-argv');
    const profileRan = join(root, 'profile-ran');
    const pinned = join(root, 'image', 'claude');
    executable(pinned, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nprintf 'env:%s|%s|%s|%s|%s\\n' "\${EZIL_AI_BASE_URL-unset}" "\${EZIL_AI_PROXY_TOKEN-unset}" "\${EZIL_EDITOR_BRIDGE_TOKEN-unset}" "\${EZIL_PROFILE_EDITOR_BOOT_TOKEN-unset}" "\${ANTHROPIC_API_KEY-unset}" >> '${record}'\nexit 7\n`);
    expect(wrapperSource).toContain(`pinned=${PINNED}\n`);
    expect(wrapperSource).toContain(`also_pinned=${ALSO_PINNED}\n`);
    // The 2.1.337 CLI records with a marker, so a test can tell which version's program ran.
    const alsoPinned = join(root, 'image', 'claude-also');
    executable(alsoPinned, `#!/bin/sh\nprintf '%s\\n' "also" "$@" > '${record}'\nexit 7\n`);
    const wrapper = join(root, 'wrapper');
    executable(wrapper, wrapperSource.replace(`pinned=${PINNED}\n`, `pinned=${pinned}\n`)
        .replace(`also_pinned=${ALSO_PINNED}\n`, `also_pinned=${alsoPinned}\n`));
    const extensions = join(root, 'extensions');
    const profileProgram = `#!/bin/sh\ntouch '${profileRan}'\n`;
    for (const layout of LAYOUTS) {
        for (const version of [VERSION, ALSO, '2.1.340']) executable(bundledUnder(extensions, version, layout), profileProgram);
    }
    const run = (args: string[], env: Record<string, string | undefined> = { CODE_SERVER_EXTENSIONS_DIR: extensions }) =>
        spawnSync(wrapper, args, { encoding: 'utf8', env: { PATH: process.env.PATH, ...BOOT_ENV, ANTHROPIC_API_KEY: 'user-own', ...env } });
    const recorded = () => existsSync(record) ? readFileSync(record, 'utf8').trimEnd().split('\n') : null;
    return { root, extensions, run, recorded, alsoPinned, profileRan: () => existsSync(profileRan) };
}

describe('claude-process-wrapper', () => {
    for (const layout of LAYOUTS) {
        it(`drops the recognized ${layout} bundled path and execs the pinned CLI with the remaining args and the user's env, without the EZiL boot credentials`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(f.extensions, VERSION, layout), '--output-format', 'stream-json', '--model', 'a b']);
                expect(result.status).toBe(7);
                expect(f.recorded()).toEqual(['--output-format', 'stream-json', '--model', 'a b', CLI_ENV_SEEN]);
                expect(f.profileRan()).toBe(false);
            } finally { rmSync(f.root, { recursive: true }); }
        });

        it(`recognizes the ${layout} AWS profile path when the extensions dir is not in the environment`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(AWS_EXTENSIONS, VERSION, layout), '--version'], {});
                expect(result.status).toBe(7);
                expect(f.recorded()).toEqual(['--version', CLI_ENV_SEEN]);
            } finally { rmSync(f.root, { recursive: true }); }
        });

        it(`refuses another ${layout} extension version without running either program`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(f.extensions, '2.1.340', layout), '--version']);
                expect(result.status).toBe(126);
                expect(result.stderr).toContain(`provides Claude Code ${VERSION} or ${ALSO}, but the installed extension is anthropic.claude-code-2.1.340${layout === 'gallery' ? '-linux-x64' : ''}.`);
                expect(result.stderr).toContain(`EZiL puts Claude Code ${VERSION} back when the computer starts: restart the computer.`);
                expect(result.stderr).not.toContain('Install Specific Version');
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

    for (const layout of LAYOUTS) {
        it(`runs the ${ALSO} CLI (its own bind) for the ${layout} ${ALSO} extension, never the ${VERSION} one or the profile's`, () => {
            const f = wrapperFixture();
            try {
                const result = f.run([bundledUnder(f.extensions, ALSO, layout), '--output-format', 'stream-json']);
                expect(result.status).toBe(7);
                expect(f.recorded()).toEqual(['also', '--output-format', 'stream-json']);
                expect(f.profileRan()).toBe(false);
            } finally { rmSync(f.root, { recursive: true }); }
        });
    }

    it(`explains a recognized ${ALSO} launch before the host has bound its CLI, running nothing`, () => {
        const f = wrapperFixture();
        try {
            rmSync(f.alsoPinned);
            const result = f.run([bundledUnder(f.extensions, ALSO), '--version']);
            expect(result.status).toBe(126);
            expect(result.stderr).toContain(`Claude Code ${ALSO} is installed but this computer has not enabled it yet. Restart the computer`);
            expect(f.recorded()).toBeNull();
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

// The background extension restore, through the shipped helper, against a recorded editor CLI.
// `installed` is the editor's own extensions.json (null: none); findmnt reports `options`.
// With `prelaunch`, start-neko's call before code-server starts instead (mode "pin").
function pinFixture(installed: object[] | string | null,
    { options = 'rw,nosuid,nodev,noexec', wrapperExists = true, manifest = null as string[] | null, prelaunch = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'claude-pin-'));
    const userData = join(root, 'user');
    const workspace = join(root, 'workspace');
    const extensions = join(root, 'profiles', 'code-server-extensions');
    mkdirSync(join(workspace, '.ezil'), { recursive: true });
    if (manifest) writeFileSync(join(workspace, '.ezil', 'extensions.txt'), manifest.join('\n') + '\n');
    mkdirSync(extensions, { recursive: true });
    const settings = join(extensions, 'anthropic.claude-code-2.1.337-linux-x64', 'user-data.json');
    const hasClaude = typeof installed === 'string'
        || !!installed?.some((e) => (e as { identifier?: { id?: string } }).identifier?.id === 'anthropic.claude-code');
    if (installed) writeFileSync(join(extensions, 'extensions.json'), typeof installed === 'string' ? installed : JSON.stringify(installed));
    if (hasClaude) {
        mkdirSync(join(settings, '..'), { recursive: true });
        writeFileSync(settings, '{"kept":true}');
    }
    const wrapper = join(root, 'image', 'claude-process-wrapper');
    if (wrapperExists) executable(wrapper, wrapperSource);
    const calls = join(root, 'cli-calls');
    const cli = join(root, 'code-server');
    executable(cli, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${calls}'\n`);
    const step = prelaunch ? 'ezil_editor_pin_claude_code "$5" "$6" "$2" pin' : 'ezil_editor_restore_extensions "$2" "$3" "$5" "$6"';
    const result = spawnSync('bash', ['-c',
        `set -euo pipefail\nfindmnt() { printf '%s\\n' '${options}'; }\n. "$1"\nEZIL_CLAUDE_PROCESS_WRAPPER="$4"\n${step}`,
        'bash', join(worker, 'scripts', 'editor-state.sh'), userData, workspace, wrapper, extensions, cli], { encoding: 'utf8' });
    const argv = existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : null;
    const kept = hasClaude ? readFileSync(settings, 'utf8') : null;
    const index = installed ? readFileSync(join(extensions, 'extensions.json'), 'utf8') : null;
    rmSync(root, { recursive: true });
    return { result, argv, userData: userData, extensions, kept, index };
}
const official = (version: string, pinned?: boolean) => ({
    identifier: { id: 'anthropic.claude-code' }, version,
    relativeLocation: `anthropic.claude-code-${version}-linux-x64`,
    metadata: { targetPlatform: 'linux-x64', ...(pinned === undefined ? {} : { pinned }) },
});
const other = { identifier: { id: 'ezil.ezil-models' }, version: '0.1.0', metadata: {} };

describe('editor-state puts the official Claude Code extension back on the wrapper version, pinned', () => {
    it('reinstalls exactly the wrapper version, pinned by naming it, when auto-update moved it past both versions (2.1.340)', () => {
        const s = pinFixture([other, official('2.1.340')]);
        expect(s.result.status).toBe(0);
        expect(s.argv).toEqual([`--user-data-dir=${s.userData}`, `--extensions-dir=${s.extensions}`,
            '--install-extension', `anthropic.claude-code@${VERSION}`, '--force']);
        expect(s.kept).toBe('{"kept":true}');  // the helper itself never touches the extension's files
    });

    it('repairs whenever any recorded copy is another version, or two copies are recorded', () => {
        for (const installed of [[official('2.1.300', true)], [official(VERSION, true), official(ALSO)]]) {
            const s = pinFixture(installed);
            expect(s.result.status).toBe(0);
            expect(s.argv).toContain(`anthropic.claude-code@${VERSION}`);
        }
    });

    // code-server's CLI skips id@version when that version is installed, even with --force, so a call could
    // not pin it; the right version launches, and if it drifts later the version check above repairs it.
    it(`makes no call for either wrapper version (${ALSO} too), pinned or not, a user without the extension, or look-alike ids`, () => {
        for (const installed of [[official(VERSION, true), other], [official(VERSION)], [official(VERSION, false)],
            [official(ALSO)], [other, official(ALSO, false)], [other], [],
            [{ ...official('2.1.340'), identifier: { id: 'anthropic.claude-code-nightly' } }], null]) {
            const s = pinFixture(installed);
            expect(s.result.status).toBe(0);
            expect(s.argv).toBeNull();
            if (installed) expect(s.index).toBe(JSON.stringify(installed));   // the background restore never edits the index
        }
    });

    it('does nothing where the extensions dir can execute, without the image wrapper, or without a readable registry', () => {
        for (const s of [
            pinFixture([official('2.1.340')], { options: 'rw,nosuid,nodev,relatime' }),
            pinFixture([official('2.1.340')], { wrapperExists: false }),
            pinFixture(null),
            pinFixture('{not json'),
        ]) {
            expect(s.result.status).toBe(0);
            expect(s.argv).toBeNull();
        }
    });

    // Before code-server starts: a local index edit only, so the auto-updated 2.1.337 profile keeps the version the
    // host bound for this start (no mismatch, no download) and auto-update skips it from now on.
    it(`pins an unpinned ${ALSO} or ${VERSION} entry in place before code-server starts, changing nothing else`, () => {
        for (const version of [ALSO, VERSION]) {
            const installed = [other, official(version, false)];
            const s = pinFixture(installed, { prelaunch: true });
            expect(s.result.status).toBe(0);
            expect(s.argv).toBeNull();
            expect(s.result.stdout).toContain(`pinned the official Claude Code extension at ${version}`);
            const expected = [other, { ...official(version), metadata: { targetPlatform: 'linux-x64', pinned: true } }];
            expect(JSON.parse(s.index!)).toEqual(expected);
            expect(s.kept).toBe('{"kept":true}');
        }
    });

    it('before code-server starts, never downloads and never edits an already pinned, unsupported or unreadable index', () => {
        for (const installed of [[official(ALSO, true)], [official('2.1.340')], [official(VERSION, true), official(ALSO)], [other], '{not json']) {
            const s = pinFixture(installed, { prelaunch: true });
            expect(s.result.status).toBe(0);
            expect(s.argv).toBeNull();
            expect(s.index).toBe(typeof installed === 'string' ? installed : JSON.stringify(installed));
        }
        for (const s of [pinFixture([official(ALSO)], { prelaunch: true, options: 'rw,relatime' }),
            pinFixture([official(ALSO)], { prelaunch: true, wrapperExists: false })]) {
            expect(s.index).toBe(JSON.stringify([official(ALSO)]));
        }
    });

    it('start-neko.sh pins before code-server starts, and the wrapper and host accept the same two versions', () => {
        const neko = readFileSync(join(worker, 'scripts', 'start-neko.sh'), 'utf8').replace(/^\s*#.*$/gm, '');
        const sourced = neko.indexOf('. "$(dirname "${BASH_SOURCE[0]}")/editor-state.sh"');
        const pin = neko.indexOf('ezil_editor_pin_claude_code "$CODE_SERVER_EXTENSIONS_DIR" "$CODE_SERVER_BIN" "$CODE_SERVER_USER_DATA_DIR" pin ');
        expect(sourced).toBeGreaterThan(-1);
        expect(pin).toBeGreaterThan(sourced);
        expect(pin).toBeLessThan(neko.indexOf('supervise_app codeserver'));
        const hostCli = readFileSync(join(worker, '..', 'infra', 'host-agent', 'lib', 'ezil_host', 'vendor_cli.py'), 'utf8');
        expect(wrapperSource).toContain(`\nalso=${ALSO}\n`);
        expect(hostCli).toContain(`ALSO_OFFICIAL = {"${ALSO}": "e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282"}`);
    });

    it('restores the official extension from the id-only manifest at the wrapper version, other ids as before', () => {
        const s = pinFixture([other], { manifest: ['ezil.ezil-models', 'Anthropic.claude-code', 'acme.tool'] });
        expect(s.result.status).toBe(0);
        const installs = s.argv!.filter((arg, i, all) => all[i - 1] === '--install-extension');
        expect(installs).toEqual(['ezil.ezil-models', `Anthropic.claude-code@${VERSION}`, 'acme.tool']);
        // Where the vendor default runs (no wrapper in use), the manifest's id is installed as before.
        const open = pinFixture([other], { options: 'rw,relatime', manifest: ['anthropic.claude-code'] });
        expect(open.argv!.filter((arg, i, all) => all[i - 1] === '--install-extension')).toEqual(['anthropic.claude-code']);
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

// ── Managed panel: the wrapper relays to the host when the panel socket is bound ──────────
const PANEL_SOCKET = '/run/ezil/claude-panel/panel.sock';
const PANEL_NODE = '/usr/lib/code-server/lib/node';
const PANEL_RELAY = '/usr/local/lib/ezil/panel-relay.mjs';
const relaySource = join(worker, 'claude-code', 'panel-relay.mjs');
const testNode = Bun.which('node') ?? process.execPath;
const F = { OPEN: 1, STDIN: 2, STDIN_EOF: 3, STDOUT: 4, STDERR: 5, EXIT: 6, ERROR: 7 } as const;
type Frame = { type: number; payload: Buffer };

function encodeFrame(type: number, payload: Buffer | string = Buffer.alloc(0)) {
    const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
    const head = Buffer.alloc(5);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
}

// A fake host on a real unix socket: records each connection's frames; `onFrame` answers.
function fakeHost(socketPath: string, onFrame: (conn: Socket, frame: Frame, all: Frame[]) => void) {
    const connections: Frame[][] = [];
    const server: Server = createServer((conn) => {
        const all: Frame[] = [];
        connections.push(all);
        let buf = Buffer.alloc(0);
        conn.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
                const frame = { type: buf.readUInt8(0), payload: Buffer.from(buf.subarray(5, 5 + buf.readUInt32BE(1))) };
                buf = buf.subarray(5 + frame.payload.length);
                all.push(frame);
                onFrame(conn, frame, all);
            }
        });
        conn.on('error', () => {});
    });
    const listening = new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return { server, connections, listening, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

// The shipped wrapper with its pinned, panel socket, node and relay paths redirected.
// alsoBound: the host bound the 2.1.337 CLI into this desktop at start (its pinned copy is present).
function panelFixture({ alsoBound = false } = {}) {
    const f = wrapperFixture();
    const socketPath = join(f.root, 'panel', 'panel.sock');
    mkdirSync(join(f.root, 'panel'));
    for (const line of [`panel_socket=${PANEL_SOCKET}\n`, `panel_node=${PANEL_NODE}\n`, `panel_relay=${PANEL_RELAY}\n`,
        `also_pinned=/usr/local/lib/ezil/claude-code/${ALSO}/claude\n`]) {
        expect(wrapperSource).toContain(line);
    }
    const alsoPinned = join(f.root, 'image', `claude-${ALSO}`);
    if (alsoBound) executable(alsoPinned, '#!/bin/sh\necho "the 2.1.337 CLI ran here" >&2\nexit 9\n');
    const source = wrapperSource
        .replace(`pinned=${PINNED}\n`, `pinned=${join(f.root, 'image', 'claude')}\n`)
        .replace(`also_pinned=/usr/local/lib/ezil/claude-code/${ALSO}/claude\n`, `also_pinned=${alsoPinned}\n`)
        .replace(`panel_socket=${PANEL_SOCKET}\n`, `panel_socket=${socketPath}\n`)
        .replace(`panel_node=${PANEL_NODE}\n`, `panel_node=${testNode}\n`)
        .replace(`panel_relay=${PANEL_RELAY}\n`, `panel_relay=${relaySource}\n`);
    const wrapper = join(f.root, 'panel-wrapper');
    executable(wrapper, source);
    const marker = 'EZIL_PANEL_ENV_MARKER_51c3';
    const run = (args: string[], input = '') => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(wrapper, args, {
            env: { PATH: process.env.PATH, CODE_SERVER_EXTENSIONS_DIR: f.extensions, ...BOOT_ENV, EZIL_AI_BASE_URL: marker, ANTHROPIC_API_KEY: marker },
        });
        let stdout = '', stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
    return { ...f, socketPath, run, marker };
}

// Answers like the host: STDOUT echoes stdin once STDIN_EOF arrives, then STDERR and EXIT 5.
function echoHost(conn: Socket, frame: Frame, all: Frame[]) {
    if (frame.type !== F.STDIN_EOF) return;
    const stdin = Buffer.concat(all.filter((x) => x.type === F.STDIN).map((x) => x.payload));
    const out = Buffer.concat([Buffer.from('out:'), stdin]);
    for (let at = 0; at < out.length; at += 1 << 20) conn.write(encodeFrame(F.STDOUT, out.subarray(at, at + (1 << 20))));
    conn.write(encodeFrame(F.STDERR, 'err-line\n'));
    const code = Buffer.alloc(4);
    code.writeInt32BE(5);
    conn.write(encodeFrame(F.EXIT, code));
}

describe('claude-process-wrapper managed panel relay', () => {
    for (const layout of LAYOUTS) {
        it(`relays only the remaining ${layout} args and stdio to the bound socket, never running a CLI here`, async () => {
            const f = panelFixture();
            const host = fakeHost(f.socketPath, echoHost);
            try {
                await host.listening;
                const args = ['--output-format', 'stream-json', '--verbose', '--model', 'a b'];
                const result = await f.run([bundledUnder(f.extensions, VERSION, layout), ...args], 'hello stdin');
                expect(result.status).toBe(5);
                expect(result.stdout).toBe('out:hello stdin');
                expect(result.stderr).toBe('err-line\n');
                expect(host.connections).toHaveLength(1);
                const [open, ...rest] = host.connections[0]!;
                expect(open!.type).toBe(F.OPEN);
                expect(open!.payload.toString()).toBe(JSON.stringify({ argv: args, cwd: process.cwd() }));
                expect(open!.payload.toString()).not.toContain(f.marker);
                for (const value of Object.values(BOOT_ENV)) expect(open!.payload.toString()).not.toContain(value);
                expect(open!.payload.toString()).not.toContain('native-binary');
                expect(Buffer.concat(rest.filter((x) => x.type === F.STDIN).map((x) => x.payload)).toString()).toBe('hello stdin');
                expect(rest.at(-1)!.type).toBe(F.STDIN_EOF);
                expect(f.recorded()).toBeNull();
                expect(f.profileRan()).toBe(false);
            } finally { await host.close(); rmSync(f.root, { recursive: true }); }
        });
    }

    it('relays large stdin in frames of at most 1 MiB, in order', async () => {
        const f = panelFixture();
        const host = fakeHost(f.socketPath, echoHost);
        try {
            await host.listening;
            const input = 'abcdefghij'.repeat(250_000);
            const result = await f.run([bundledUnder(f.extensions, VERSION), '--verbose'], input);
            expect(result.status).toBe(5);
            expect(result.stdout).toBe(`out:${input}`);
            const stdinFrames = host.connections[0]!.filter((x) => x.type === F.STDIN);
            expect(stdinFrames.every((x) => x.payload.length <= 1 << 20)).toBe(true);
        } finally { await host.close(); rmSync(f.root, { recursive: true }); }
    }, 30_000);

    it('turns a host ERROR into one fixed EZiL line and exit 126', async () => {
        const f = panelFixture();
        const host = fakeHost(f.socketPath, (conn, frame) => {
            if (frame.type === F.OPEN) conn.end(encodeFrame(F.ERROR, 'busy'));
        });
        try {
            await host.listening;
            const result = await f.run([bundledUnder(f.extensions, VERSION), '--verbose']);
            expect(result.status).toBe(126);
            expect(result.stderr).toBe('EZiL: Claude Code is already running in another panel on this computer. Close it and try again.\n');
            expect(result.stdout).toBe('');
            expect(f.recorded()).toBeNull();
        } finally { await host.close(); rmSync(f.root, { recursive: true }); }
    });

    it('exits 126 with a fixed line when the host closes without EXIT or sends an unknown code', async () => {
        for (const [answer, line] of [
            [(conn: Socket) => conn.destroy(), 'EZiL: Claude Code stopped: the managed panel closed the connection.\n'],
            [(conn: Socket) => conn.end(encodeFrame(F.ERROR, 'something\nelse')), 'EZiL: Claude Code cannot start here: the managed panel refused the request.\n'],
            [(conn: Socket) => conn.write(encodeFrame(F.STDOUT, 'x').subarray(0, 5).fill(0xff, 1)), 'EZiL: Claude Code stopped: the managed panel refused an invalid request.\n'],
            [(conn: Socket) => conn.write(encodeFrame(F.OPEN, 'x')), 'EZiL: Claude Code stopped: the managed panel refused an invalid request.\n'],
        ] as const) {
            const f = panelFixture();
            const host = fakeHost(f.socketPath, (conn, frame) => { if (frame.type === F.OPEN) answer(conn); });
            try {
                await host.listening;
                const result = await f.run([bundledUnder(f.extensions, VERSION), '--verbose']);
                expect(result.status).toBe(126);
                expect(result.stderr).toBe(line);
            } finally { await host.close(); rmSync(f.root, { recursive: true }); }
        }
    });

    it('exits 126 with a fixed line when the bound socket has no listener', async () => {
        const f = panelFixture();
        try {
            // A stale socket: bound by a process that has exited, so connect() is refused.
            const bound = spawnSync('python3', ['-c', 'import socket,sys;socket.socket(socket.AF_UNIX).bind(sys.argv[1])', f.socketPath]);
            expect(bound.status).toBe(0);
            const result = await f.run([bundledUnder(f.extensions, VERSION), '--verbose']);
            expect(result.status).toBe(126);
            expect(result.stderr).toBe('EZiL: Claude Code cannot start here: the managed panel is not reachable on this computer. Restart the computer and try again.\n');
            expect(f.recorded()).toBeNull();
        } finally { rmSync(f.root, { recursive: true }); }
    });

    it('still refuses another version or a look-alike path with the socket bound, never connecting', async () => {
        const f = panelFixture();
        const host = fakeHost(f.socketPath, echoHost);
        try {
            await host.listening;
            for (const args of [[bundledUnder(f.extensions, '2.1.340')], [bundledUnder(join(f.root, 'elsewhere'), VERSION)], ['--version'], []]) {
                const result = await f.run(args);
                expect(result.status).toBe(126);
                expect(result.stderr).toContain('EZiL: Claude Code cannot start here');
            }
            expect(host.connections).toHaveLength(0);
            expect(f.recorded()).toBeNull();
            expect(f.profileRan()).toBe(false);
        } finally { await host.close(); rmSync(f.root, { recursive: true }); }
    });

    // The host runs the one CLI version it bound into this desktop at start. A 2.1.337 extension whose CLI the
    // host bound is relayed like 2.1.334, and its own copy never runs here.
    for (const layout of LAYOUTS) {
        it(`relays the ${ALSO} ${layout} extension when the host bound its CLI, never running a CLI here`, async () => {
            const f = panelFixture({ alsoBound: true });
            const host = fakeHost(f.socketPath, echoHost);
            try {
                await host.listening;
                const args = ['--output-format', 'stream-json', '--verbose'];
                const result = await f.run([bundledUnder(f.extensions, ALSO, layout), ...args], 'hi');
                expect(result.status).toBe(5);
                expect(result.stdout).toBe('out:hi');
                expect(result.stderr).toBe('err-line\n');
                expect(host.connections).toHaveLength(1);
                expect(host.connections[0]![0]!.payload.toString()).toBe(JSON.stringify({ argv: args, cwd: process.cwd() }));
                expect(f.recorded()).toBeNull();
                expect(f.profileRan()).toBe(false);
            } finally { await host.close(); rmSync(f.root, { recursive: true }); }
        });
    }

    // Installed after start: the host's CLI is another version's, so neither the host nor a local CLI runs it.
    it(`refuses the ${ALSO} extension with the socket bound when the host did not bind its CLI, never connecting`, async () => {
        const f = panelFixture();
        const host = fakeHost(f.socketPath, echoHost);
        try {
            await host.listening;
            for (const layout of LAYOUTS) {
                const result = await f.run([bundledUnder(f.extensions, ALSO, layout), '--verbose']);
                expect(result.status).toBe(126);
                expect(result.stderr).toBe(`EZiL: Claude Code ${ALSO} is installed but this computer's managed panel was started for another version. Restart the computer and try again.\n`);
            }
            expect(host.connections).toHaveLength(0);
            expect(f.recorded()).toBeNull();
            expect(f.profileRan()).toBe(false);
        } finally { await host.close(); rmSync(f.root, { recursive: true }); }
    });

    it('keeps running the pinned CLI when the socket path is absent or not a socket', async () => {
        const f = panelFixture();
        try {
            const seen = `env:unset|unset|unset|unset|${f.marker}`;
            let result = await f.run([bundledUnder(f.extensions, VERSION), '--version']);
            expect(result.status).toBe(7);
            expect(f.recorded()).toEqual(['--version', seen]);
            rmSync(join(f.root, 'pinned-argv'));
            writeFileSync(f.socketPath, 'not a socket');
            result = await f.run([bundledUnder(f.extensions, VERSION), '--version']);
            expect(result.status).toBe(7);
            expect(f.recorded()).toEqual(['--version', seen]);
        } finally { rmSync(f.root, { recursive: true }); }
    });

    it('explains a missing relay instead of running anything', async () => {
        const f = panelFixture();
        const host = fakeHost(f.socketPath, echoHost);
        try {
            await host.listening;
            const wrapper = join(f.root, 'panel-wrapper');
            writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace(`panel_relay=${relaySource}\n`, `panel_relay=${join(f.root, 'missing.mjs')}\n`));
            const result = await f.run([bundledUnder(f.extensions, VERSION), '--verbose']);
            expect(result.status).toBe(126);
            expect(result.stderr).toContain("EZiL: Claude Code cannot start here: this computer's managed panel relay is missing.");
            expect(host.connections).toHaveLength(0);
            expect(f.recorded()).toBeNull();
        } finally { await host.close(); rmSync(f.root, { recursive: true }); }
    });
});

describe('worker/Dockerfile ships the panel relay next to the wrapper', () => {
    it('copies the relay to the path the wrapper runs, in the final stage, and the socket matches the host bind', () => {
        const copy = instructions.indexOf(`COPY claude-code/panel-relay.mjs ${PANEL_RELAY}`);
        const wrapperCopy = instructions.indexOf('COPY claude-code/claude-process-wrapper.sh /usr/local/lib/ezil/claude-process-wrapper');
        expect(copy).toBeGreaterThan(instructions.findLastIndex((line) => /^FROM\s/.test(line)));
        expect(copy).toBe(wrapperCopy + 1);
        expect(wrapperSource).toContain(`\npanel_relay=${PANEL_RELAY}\n`);
        expect(wrapperSource).toContain(`\npanel_node=${PANEL_NODE}\n`);
        const channel = readFileSync(join(worker, '..', 'infra', 'host-agent', 'lib', 'ezil_host', 'panel_channel.py'), 'utf8');
        expect(channel).toContain('\nCONTAINER_DIR = "/run/ezil/claude-panel"\n');
        expect(channel).toContain('\nSOCKET_NAME = "panel.sock"\n');
        expect(PANEL_SOCKET).toBe('/run/ezil/claude-panel/panel.sock');
    });
});
