#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const relayBase = 'http://127.0.0.1:47631';
const relayKeyFile = '/run/ezil/opencode/relay-key';
const entry = fileURLToPath(import.meta.url);
const retainedProfiles = '/var/lib/ezil-profiles';
const alias = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const claudeAlias = /^claude-(?:(?:haiku|sonnet|opus)-\d+(?:-[a-z0-9]+)*|\d+(?:-\d+)+)$/;
const claudeLabel = /^Claude\s+(?:(?:Haiku|Sonnet|Opus)\b|\d)[\p{L}\p{N} ._()/-]{0,55}$/iu;
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxOutput = 32000;
const conflictingEnvironment = [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_HTTP_HEADERS',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
    'ANTHROPIC_MODEL', 'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CONFIG_DIR',
    'EZIL_AI_BASE_URL', 'EZIL_AI_PROXY_TOKEN', 'EZIL_EDITOR_BRIDGE_TOKEN',
    'EZIL_PROFILE_EDITOR_BOOT_TOKEN', 'EZIL_CODE_BROWSER_MCP_TOKEN',
];

export function readRelayKey(path = relayKeyFile) {
    let fd;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid() || stat.size !== 64) throw new Error();
        const key = readFileSync(fd, 'utf8');
        if (!/^[0-9a-f]{64}$/.test(key)) throw new Error();
        return key;
    } catch {
        throw new Error('The current Code session has no usable EZiL AI relay key. Open Code from EZiL OS.');
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

export function eligibleModels(catalog, header) {
    if (catalog?.contract !== 'ezil.gateway.models.v1' || !Array.isArray(catalog.data) || catalog.killswitch === true) {
        throw new Error('The EZiL Gateway model catalog is unavailable.');
    }
    // The relay's successful response omits the header for verified every-model plans.
    // A present empty header grants no rows, and malformed restrictions must never widen access.
    if (header !== undefined && typeof header !== 'string') {
        throw new Error('The relay did not confirm the signed-in member’s included models.');
    }
    const included = header === undefined || header === '' ? [] : header.split(',');
    if (included.length > 16 || new Set(included).size !== included.length || !included.every(id => alias.test(id))) {
        throw new Error('The relay did not confirm the signed-in member’s included models.');
    }
    const allowed = header === undefined ? [...new Set(catalog.data.map(row => row?.id))] : included;
    const eligible = [];
    let outputCap = maxOutput;
    for (const id of allowed) {
        if (typeof id !== 'string' || !alias.test(id) || !claudeAlias.test(id)) continue;
        const rows = catalog.data.filter(row => row?.id === id);
        if (rows.length !== 1) continue;
        const [row] = rows;
        if (row.enabled !== true || row.availability?.state !== 'available' || row.protocols?.[0] !== 'anthropic-messages'
            || row.capabilities?.streaming !== true || !Number.isSafeInteger(row.max_output_tokens) || row.max_output_tokens < 1) continue;
        const label = typeof row.name === 'string' && claudeLabel.test(row.name.trim()) ? row.name.trim() : id;
        eligible.push({ value: id, label });
        outputCap = Math.min(outputCap, row.max_output_tokens);
    }
    if (!eligible.length) throw new Error('No qualified Claude Gateway model is currently included for this member.');
    const preferred = eligible.find(model => model.value === catalog.default_model);
    return { available: eligible, defaultModel: (preferred ?? eligible[0]).value, outputCap };
}

export function fetchCatalog(base = relayBase, key) {
    if (base !== relayBase && (key === undefined || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(base))) {
        throw new Error('The EZiL catalog can only use its fixed loopback relay.');
    }
    const localKey = key ?? readRelayKey();
    return new Promise((resolve, reject) => {
        const fail = () => reject(new Error('Could not read the member’s current EZiL Gateway catalog. Open Code from EZiL OS and try again.'));
        const request = get(new URL('/v1/models', base), { agent: false, headers: { 'x-api-key': localKey, accept: 'application/json' } }, response => {
            if (response.statusCode !== 200) { response.resume(); fail(); return; }
            const chunks = [];
            let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                if (size > 2 * 1024 * 1024) { response.destroy(); fail(); return; }
                chunks.push(chunk);
            });
            response.on('error', fail);
            response.on('end', () => {
                try {
                    const catalog = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    resolve(eligibleModels(catalog, response.headers['x-ezil-os-included-models']));
                } catch (error) { reject(error instanceof SyntaxError ? new Error('Invalid EZiL Gateway catalog.') : error); }
            });
        });
        request.setTimeout(5000, () => request.destroy());
        request.on('error', fail);
    });
}

function privateDirectory(directory) {
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
        throw new Error('The managed Claude profile directory must be private and owned by this user.');
    }
    return directory;
}

function configDirectory(home, mount = retainedProfiles) {
    try {
        const stat = lstatSync(mount);
        if (!stat.isDirectory()) throw new Error('The retained EZiL profiles path is not a directory.');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return privateDirectory(join(home, '.ezil-managed-claude'));
    }
    const cli = privateDirectory(join(mount, 'cli'));
    return privateDirectory(join(cli, 'claude'));
}

function findClaude(path) {
    const hostRoot = '/usr/local/lib/ezil/claude-code';
    let hostBindings = [];
    try {
        hostBindings = readdirSync(hostRoot, { withFileTypes: true })
            .filter(item => item.isDirectory() && /^\d+\.\d+\.\d+$/.test(item.name))
            .map(item => item.name).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
            .map(version => join(hostRoot, version, 'claude'));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const candidates = [...(path ?? '').split(':').filter(isAbsolute).map(dir => join(dir, 'claude')), ...hostBindings];
    for (const candidate of candidates) {
        try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch { /* Try the next official installation. */ }
    }
    throw new Error('No official claude CLI is on this terminal’s PATH or EZiL’s verified host path. The Claude Code extension panel is not this managed session. '
        + 'If the official extension is installed, restart the computer so EZiL can bind its verified CLI, or install the official stable CLI, then run setup again.');
}

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function managedEnvironment(config, model, outputCap, processEnv = process.env) {
    const environment = { ...processEnv };
    for (const key of conflictingEnvironment) delete environment[key];
    const noProxy = [...new Set([environment.no_proxy, environment.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean))].join(',');
    environment.NO_PROXY = noProxy;
    environment.no_proxy = noProxy;
    return {
        ...environment,
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: relayBase,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputCap),
        EZIL_PROVIDER_LAUNCH_PARENT: String(process.pid),
    };
}

function managedRun({ requested, available, defaultModel, outputCap }, { home, mount, env, find }, run) {
    const model = requested ?? defaultModel;
    if (!available.some(option => option.value === model)) throw new Error('That model is not currently offered. Run list first.');
    const cli = find(env.PATH);
    const profile = configDirectory(home, mount);
    const transient = mkdtempSync(join(tmpdir(), 'ezil-managed-claude-'));
    try {
        const settings = join(transient, 'settings.json');
        // Stock Claude reads picker rows as { model, label } and honors availableModelsMatch only from managed settings.
        writeFileSync(settings, JSON.stringify({
            apiKeyHelper: `exec ${shellQuote(process.execPath)} ${shellQuote(entry)} api-key`,
            availableModels: available.map(option => option.value),
            enforceAvailableModels: true,
            modelPicker: { options: available.map(({ value, label }) => ({ model: value, label })), replaceBuiltInOptions: true },
            permissions: { defaultMode: 'default' },
        }), { flag: 'wx', mode: 0o600 });
        return run({ cli, model, settings, transient, env: managedEnvironment(profile, model, outputCap, env) });
    } finally {
        rmSync(transient, { recursive: true, force: true });
    }
}

export function launchClaude(offer, {
    home = homedir(), mount = retainedProfiles, env = process.env, find = findClaude, spawn = spawnSync,
} = {}) {
    return managedRun(offer, { home, mount, env, find }, ({ cli, model, settings, env: child }) => {
        const args = ['--setting-sources', 'user', '--settings', settings, '--model', model];
        if (offer.command === 'resume') args.push('--resume', offer.resume);
        const result = spawn(cli, args, { stdio: 'inherit', env: child });
        if (result.error) throw new Error('Could not start the official Claude CLI.');
        return result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
    });
}

// Model or CLI text, quoted on one bounded line with anything token-shaped removed.
const shown = value => JSON.stringify(String(value ?? '').replace(/[\p{Cc}]+/gu, ' ').replace(/[A-Za-z0-9+/_=-]{32,}/g, '[redacted]').trim().slice(0, 200));

export function setupClaude(offer, {
    home = homedir(), mount = retainedProfiles, env = process.env, find = findClaude, spawn = spawnSync,
    nonce = randomBytes(6).toString('hex').toUpperCase(), timeout = 120000,
} = {}) {
    return managedRun(offer, { home, mount, env, find }, ({ cli, model, settings, transient, env: managed }) => {
        const expected = `EZIL-SETUP-${nonce}`;
        // One tool-free, unsaved turn in a private empty folder, reading user settings only from an empty throwaway
        // config folder: no project or ancestor settings, hooks, MCP servers or memory files can change its provider or
        // key, no folder trust is involved, and the retained managed profile and its conversations are left as they were.
        const cwd = join(transient, 'work');
        const config = join(transient, 'config');
        mkdirSync(cwd, { mode: 0o700 });
        mkdirSync(config, { mode: 0o700 });
        const result = spawn(cli, ['--bare', '--print', '--setting-sources', 'user', '--output-format', 'json', '--max-turns', '1',
            '--tools', '', '--permission-prompts', 'none', '--no-session-persistence', '--settings', settings, '--model', model,
            `Reply with exactly ${expected} and nothing else.`], {
            cwd, env: { ...managed, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_MAX_RETRIES: '2' },
            stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
        });
        if (result.error?.code === 'ETIMEDOUT') throw new Error(`Claude Code did not finish one EZiL turn within ${timeout / 1000} s. No reply was verified.`);
        if (result.error) throw new Error('Could not start the official Claude CLI. No reply was verified.');
        let output;
        try { output = JSON.parse(result.stdout); } catch { /* Reported below without the CLI's raw output. */ }
        if (output?.type === 'result' && (output.is_error !== false || output.subtype !== 'success')) {
            throw new Error(`Claude Code reported ${shown(output.result ?? output.subtype)}. No reply was verified.`);
        }
        if (result.status !== 0 || result.signal || output?.type !== 'result') {
            throw new Error(`Claude Code exited (${result.signal ?? result.status}) without a successful result. No reply was verified.`);
        }
        if (typeof output.result !== 'string' || output.result.trim() !== expected) {
            throw new Error(`${model} replied, but not with the requested one-time text. No reply was verified.`);
        }
        return { cli, model, reply: expected };
    });
}

function invokeApiKeyHelper() {
    const parent = process.ppid;
    const launchParent = process.env.EZIL_PROVIDER_LAUNCH_PARENT;
    // The settings' shell execs this helper. Its parent is the CLI launched by this script.
    const stat = readFileSync(`/proc/${parent}/stat`, 'utf8');
    const parentParent = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
    if (process.stdout.isTTY || !/^[1-9][0-9]*$/.test(launchParent ?? '') || parentParent !== launchParent
        || process.env.ANTHROPIC_BASE_URL !== relayBase) throw new Error('The API helper is available only to the managed Claude process.');
    process.stdout.write(readRelayKey());
}

async function main(args) {
    const [command, one, two] = args;
    if (command === 'api-key' && args.length === 1) { invokeApiKeyHelper(); return 0; }
    if (!(['setup', 'list', 'launch', 'resume'].includes(command) && args.length <= 3
        && (command === 'list' ? args.length === 1 : command !== 'resume' ? args.length <= 2 : sessionId.test(one ?? '')))) {
        throw new Error('Usage on c47: node ezil-provider-setup.mjs setup [model] | list | launch [model] | resume SESSION_ID [model]');
    }
    if ((command === 'launch' || command === 'resume') && !(process.stdin.isTTY && process.stdout.isTTY)) {
        throw new Error(`${command} is interactive and did not start. Run it yourself in a Code terminal; no managed Claude turn has run.`);
    }
    const catalog = await fetchCatalog();
    if (command === 'list') {
        for (const model of catalog.available) console.log(`${model.value}\t${model.label}`);
        return 0;
    }
    if (command === 'setup') {
        const verified = setupClaude({ requested: one, ...catalog });
        console.log(`EZiL managed Claude Code is set up: ${verified.model} replied ${verified.reply} through this computer’s EZiL relay.`);
        console.log(`Official Claude CLI: ${verified.cli}`);
        console.log(`EZiL Claude models: ${catalog.available.map(model => model.value).join(', ')}`);
        return 0;
    }
    return launchClaude({ command, requested: command === 'resume' ? two : one, resume: one, ...catalog });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(entry)) {
    try { process.exitCode = await main(process.argv.slice(2)); }
    catch (error) { console.error(`EZiL Claude setup: ${error instanceof Error ? error.message : 'Could not start.'}`); process.exitCode = 1; }
}
