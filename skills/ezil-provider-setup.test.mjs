// node --test skills/ezil-provider-setup.test.mjs
// The portable EZiL provider setup skill (skills/ezil-provider-setup/). Kept outside the skill folder so the folder
// stays exactly the two files a member copies into a project's .github/skills/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eligibleModels, fetchCatalog, launchClaude, managedEnvironment, readRelayKey, setupClaude } from './ezil-provider-setup/ezil-provider-setup.mjs';

const HELPER = fileURLToPath(new URL('./ezil-provider-setup/ezil-provider-setup.mjs', import.meta.url));
const KEY = '0123456789abcdef'.repeat(4);
const HEADER = 'x-ezil-os-included-models';

const row = (id, extra = {}) => ({
    id, object: 'model', owned_by: 'ezil', enabled: true, name: id, max_input_tokens: 272000, max_output_tokens: 64000,
    protocols: ['anthropic-messages'], availability: { state: 'available', reasons: [] },
    capabilities: { streaming: true, tool_calling: true }, ...extra,
});
const catalog = (extra = {}) => ({
    object: 'list', contract: 'ezil.gateway.models.v1', killswitch: false, pause: null, default_model: 'claude-sonnet-5-5',
    data: [
        row('claude-opus-5-5', { name: 'Claude Opus 5.5', max_output_tokens: 128000 }),
        row('claude-sonnet-5-5', { name: 'Claude Sonnet 5.5' }),
        row('claude-haiku-5-5', { name: 'Claude Haiku 5.5', max_output_tokens: 32000 }),
        row('gemini-3.8-flash', { name: 'Gemini 3.8 Flash' }),
        row('gpt-6-astra', { name: 'GPT-6 Astra', protocols: ['openai-responses'] }),
        row('claude-sonnet-5', { name: 'Claude Sonnet 5', availability: { state: 'unavailable', reasons: ['no_entitlement'] } }),
        row('claude-opus-5', { name: 'Claude Opus 5', capabilities: { streaming: false } }),
        row('claude-haiku-4-5', { name: 'Claude Haiku 4.5', enabled: false }),
    ],
    ...extra,
});
const values = result => result.available.map(option => option.value).sort();
const ALL_CLAUDE = ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'];

function scratch () {
    const dir = mkdtempSync(join(tmpdir(), 'ezil-provider-setup-test-'));
    return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function treeDigest (dir) {
    const hash = createHash('sha256');
    const walk = at => {
        for (const name of readdirSync(at).sort()) {
            const path = join(at, name), stat = statSync(path);
            hash.update(`${path}\0${stat.mode}\0`);
            if (stat.isDirectory()) walk(path); else hash.update(readFileSync(path));
        }
    };
    walk(dir);
    return hash.digest('hex');
}

/** A loopback stand-in for the relay's GET /v1/models: checks the relay key, answers with `status` and `headers`. */
async function relayStub (status, headers, body = catalog()) {
    const seen = [];
    const server = createServer((request, response) => {
        seen.push({ method: request.method, url: request.url, key: request.headers['x-api-key'], authorization: request.headers.authorization });
        if (request.headers['x-api-key'] !== KEY) { response.writeHead(401, { 'content-type': 'application/json' }); response.end('{}'); return; }
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { base: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise(resolve => server.close(resolve)) };
}

// ---- the member's catalog ---------------------------------------------------------------------------------------

test('a 200 without the included-models header is a verified every-model plan: every eligible Claude Messages row is offered', () => {
    const result = eligibleModels(catalog(), undefined);
    assert.deepEqual(values(result), ALL_CLAUDE);
    assert.equal(result.defaultModel, 'claude-sonnet-5-5');
});

test('the included-models header narrows the offer to the plan; other protocols and unavailable rows never appear', () => {
    const result = eligibleModels(catalog(), 'gpt-6-astra,claude-haiku-5-5,gemini-3.8-flash,claude-sonnet-5,claude-sonnet-5-5');
    assert.deepEqual(values(result), ['claude-haiku-5-5', 'claude-sonnet-5-5']);
    assert.equal(result.defaultModel, 'claude-sonnet-5-5');
});

test('a Gateway default on another protocol falls back to an offered, entitled Claude row', () => {
    const result = eligibleModels(catalog({ default_model: 'gpt-6-astra' }), undefined);
    assert.ok(ALL_CLAUDE.includes(result.defaultModel));
    const narrowed = eligibleModels(catalog({ default_model: 'claude-opus-5-5' }), 'claude-haiku-5-5');
    assert.equal(narrowed.defaultModel, 'claude-haiku-5-5');
});

test('the output cap is the smaller of 32000 and every offered row\'s cap', () => {
    assert.equal(eligibleModels(catalog(), undefined).outputCap, 32000);
    const small = catalog();
    small.data[1].max_output_tokens = 16384;
    assert.equal(eligibleModels(small, undefined).outputCap, 16384);
    assert.equal(eligibleModels(small, 'claude-opus-5-5').outputCap, 32000);
});

test('an explicit empty header includes no model', () => {
    assert.throws(() => eligibleModels(catalog(), ''));
});

test('a malformed included-models header fails closed', () => {
    for (const header of ['claude-sonnet-5-5,claude-sonnet-5-5', 'Claude-Sonnet-5-5', 'claude-sonnet-5-5, claude-opus-5-5',
        'claude-sonnet-5-5,', Array.from({ length: 17 }, (_, i) => `claude-sonnet-5-${i}`).join(',')]) {
        assert.throws(() => eligibleModels(catalog(), header), undefined, header);
    }
});

test('a plan or catalog with no eligible Claude row offers nothing', () => {
    assert.throws(() => eligibleModels(catalog(), 'gemini-3.8-flash,gpt-6-astra'));
    assert.throws(() => eligibleModels(catalog({ data: [row('claude-sonnet-5-5', { protocols: ['openai-responses'] })] }), undefined));
    const twice = catalog({ data: [row('claude-sonnet-5-5'), row('claude-sonnet-5-5')] });
    assert.throws(() => eligibleModels(twice, undefined));
});

test('a catalog that is not the v1 contract, or is killswitched, is refused', () => {
    assert.throws(() => eligibleModels(catalog({ contract: 'legacy' }), undefined));
    assert.throws(() => eligibleModels(catalog({ killswitch: true }), undefined));
    assert.throws(() => eligibleModels(null, undefined));
});

// ---- reading the catalog through the relay ----------------------------------------------------------------------

test('fetchCatalog reads GET /v1/models with the relay key; an absent header offers every eligible row', async () => {
    const stub = await relayStub(200, {});
    try {
        const result = await fetchCatalog(stub.base, KEY);
        assert.deepEqual(values(result), ALL_CLAUDE);
        assert.deepEqual(stub.seen, [{ method: 'GET', url: '/v1/models', key: KEY, authorization: undefined }]);
    } finally { await stub.close(); }
});

test('fetchCatalog keeps the plan\'s header and refuses an explicit empty one', async () => {
    const narrowed = await relayStub(200, { [HEADER]: 'claude-opus-5-5' });
    try { assert.deepEqual(values(await fetchCatalog(narrowed.base, KEY)), ['claude-opus-5-5']); } finally { await narrowed.close(); }
    const empty = await relayStub(200, { [HEADER]: '' });
    try { await assert.rejects(fetchCatalog(empty.base, KEY)); } finally { await empty.close(); }
});

test('fetchCatalog offers nothing on a refusal: unknown plan (503), wrong key (401), or a body that is not JSON', async () => {
    const unknown = await relayStub(503, {}, { type: 'error', error: { code: 'os_plan_unavailable' } });
    try { await assert.rejects(fetchCatalog(unknown.base, KEY)); } finally { await unknown.close(); }
    const wrongKey = await relayStub(200, {});
    try { await assert.rejects(fetchCatalog(wrongKey.base, 'f'.repeat(64))); } finally { await wrongKey.close(); }
    const garbage = await relayStub(200, {}, 'not json');
    try { await assert.rejects(fetchCatalog(garbage.base, KEY)); } finally { await garbage.close(); }
});

test('fetchCatalog only talks to a loopback relay', () => {
    assert.throws(() => fetchCatalog('https://ai.ezil.work', KEY));
    assert.throws(() => fetchCatalog('http://10.0.0.1:47631', KEY));
    assert.throws(() => fetchCatalog('http://127.0.0.1:18080'));
});

// ---- the per-boot relay key ---------------------------------------------------------------------------------------

test('readRelayKey accepts only this user\'s regular 0600 file of 64 hex characters', () => {
    const { dir, done } = scratch();
    try {
        const good = join(dir, 'relay-key');
        writeFileSync(good, KEY, { mode: 0o600 });
        assert.equal(readRelayKey(good), KEY);
        chmodSync(good, 0o644);
        assert.throws(() => readRelayKey(good));
        chmodSync(good, 0o600);
        const link = join(dir, 'link');
        symlinkSync(good, link);
        assert.throws(() => readRelayKey(link));
        for (const [name, text] of [['short', KEY.slice(1)], ['newline', KEY.slice(1) + '\n'], ['upper', KEY.toUpperCase()]]) {
            writeFileSync(join(dir, name), text, { mode: 0o600 });
            assert.throws(() => readRelayKey(join(dir, name)), undefined, name);
        }
        assert.throws(() => readRelayKey(join(dir, 'missing')));
    } finally { done(); }
});

// ---- the managed child ----------------------------------------------------------------------------------------------

test('the managed child drops vendor auth and provider overrides, keeps HOME and the developer environment', () => {
    const parent = {
        HOME: '/home/member', PATH: '/usr/local/bin:/usr/bin', LANG: 'C.UTF-8', TERM: 'xterm-256color', GIT_EDITOR: 'code --wait',
        NO_PROXY: 'internal.example', HTTPS_PROXY: 'http://proxy.example:3128',
        ANTHROPIC_API_KEY: 'sk-ant-personal', ANTHROPIC_AUTH_TOKEN: 'personal', CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_CUSTOM_HEADERS: 'x: y', CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_MODEL: 'claude-opus-4-8', CLAUDE_CONFIG_DIR: '/home/member/.claude',
        EZIL_AI_PROXY_TOKEN: 'proxy', EZIL_AI_BASE_URL: 'https://code.example/ai/v1',
    };
    const env = managedEnvironment('/var/lib/ezil-profiles/cli/claude', 'claude-sonnet-5-5', 32000, parent);
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'EZIL_AI_PROXY_TOKEN', 'EZIL_AI_BASE_URL']) {
        assert.equal(env[name], undefined, name);
    }
    for (const name of ['HOME', 'PATH', 'LANG', 'TERM', 'GIT_EDITOR', 'HTTPS_PROXY']) assert.equal(env[name], parent[name], name);
    assert.equal(env.CLAUDE_CONFIG_DIR, '/var/lib/ezil-profiles/cli/claude');
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:47631');
    for (const name of ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']) {
        assert.equal(env[name], 'claude-sonnet-5-5', name);
    }
    assert.equal(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, '1');
    assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '32000');
    for (const name of ['NO_PROXY', 'no_proxy']) {
        assert.deepEqual(env[name].split(',').sort(), ['127.0.0.1', 'internal.example', 'localhost'], name);
    }
    assert.equal(parent.ANTHROPIC_API_KEY, 'sk-ant-personal', 'the parent environment is not edited');
});

function launchFixture ({ mounted }) {
    const { dir, done } = scratch();
    const home = join(dir, 'home');
    mkdirSync(join(home, '.claude', 'projects', 'personal'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"personal":true}');
    writeFileSync(join(home, '.claude', 'projects', 'personal', 'session.jsonl'), '{"personal":"history"}\n');
    writeFileSync(join(home, '.claude.json'), '{"personal":true}');
    const mount = join(dir, 'profiles');
    if (mounted) mkdirSync(mount, { mode: 0o755 });
    const calls = [];
    const spawn = (cli, args, options) => {
        const settingsPath = args[args.indexOf('--settings') + 1];
        calls.push({ cli, args, env: options.env, stdio: options.stdio, settingsPath, settings: readFileSync(settingsPath, 'utf8'),
            settingsMode: statSync(settingsPath).mode & 0o777 });
        return { status: 0, signal: null };
    };
    const offer = eligibleModels(catalog(), undefined);
    const run = (request, more = {}) => launchClaude({ command: 'launch', ...offer, ...request },
        { home, mount, env: { HOME: home, PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-personal' }, find: () => '/opt/official/claude', spawn, ...more });
    return { dir, home, mount, calls, offer, run, done };
}

test('launch starts the official CLI on the managed profile with per-launch settings that hold no key', () => {
    const fx = launchFixture({ mounted: true });
    try {
        assert.equal(fx.run({ requested: 'claude-opus-5-5' }), 0);
        const [call] = fx.calls;
        assert.equal(call.cli, '/opt/official/claude');
        assert.deepEqual(call.args.filter(arg => arg !== call.settingsPath),
            ['--setting-sources', 'user', '--settings', '--model', 'claude-opus-5-5']);
        assert.equal(call.stdio, 'inherit');
        const profile = join(fx.mount, 'cli', 'claude');
        assert.equal(call.env.CLAUDE_CONFIG_DIR, profile);
        assert.equal(statSync(profile).mode & 0o777, 0o700);
        assert.equal(statSync(join(fx.mount, 'cli')).mode & 0o777, 0o700);
        assert.equal(call.env.ANTHROPIC_API_KEY, undefined);
        assert.equal(call.env.HOME, fx.home);
        assert.equal(call.settingsMode, 0o600);
        assert.ok(!call.settings.includes(KEY));
        const settings = JSON.parse(call.settings);
        assert.match(settings.apiKeyHelper, /^exec '.+' '.+ezil-provider-setup\.mjs' api-key$/);
        // Stock Claude 2.1.310–2.1.337 picker rows are { model, label? }; availableModelsMatch is managed-only there.
        assert.deepEqual(settings.modelPicker.options.map(option => option.model).sort(), ALL_CLAUDE);
        assert.ok(settings.modelPicker.options.every(option => Object.keys(option).join() === 'model,label'));
        assert.equal(settings.modelPicker.replaceBuiltInOptions, true);
        assert.deepEqual(settings.availableModels.sort(), ALL_CLAUDE);
        assert.equal(settings.enforceAvailableModels, true);
        assert.ok(!('availableModelsMatch' in settings));
        assert.ok(!existsSync(call.settingsPath), 'the per-launch settings are removed when the CLI exits');
        assert.ok(!existsSync(dirname(call.settingsPath)));
    } finally { fx.done(); }
});

test('resume passes the session id; a model the member is not offered never starts the CLI', () => {
    const fx = launchFixture({ mounted: true });
    try {
        const id = '01234567-89ab-cdef-0123-456789abcdef';
        assert.equal(fx.run({ command: 'resume', resume: id }), 0);
        assert.deepEqual(fx.calls[0].args.slice(-4), ['--model', 'claude-sonnet-5-5', '--resume', id]);
        for (const requested of ['gpt-6-astra', 'gemini-3.8-flash', 'claude-sonnet-5']) {
            assert.throws(() => fx.run({ requested }), undefined, requested);
        }
        assert.equal(fx.calls.length, 1);
    } finally { fx.done(); }
});

test('relaunching keeps managed history and never touches the personal profile', () => {
    const fx = launchFixture({ mounted: true });
    try {
        const personal = treeDigest(join(fx.home, '.claude'));
        const personalGlobal = readFileSync(join(fx.home, '.claude.json'), 'utf8');
        fx.run({});
        const profile = join(fx.mount, 'cli', 'claude');
        mkdirSync(join(profile, 'projects', 'managed'), { recursive: true });
        writeFileSync(join(profile, 'projects', 'managed', 'session.jsonl'), '{"managed":"history"}\n');
        writeFileSync(join(profile, '.claude.json'), '{"hasCompletedOnboarding":true}');
        const managed = treeDigest(profile);
        fx.run({ requested: 'claude-haiku-5-5' });
        fx.run({ command: 'resume', resume: '01234567-89ab-cdef-0123-456789abcdef' });
        assert.equal(treeDigest(profile), managed);
        assert.equal(treeDigest(join(fx.home, '.claude')), personal);
        assert.equal(readFileSync(join(fx.home, '.claude.json'), 'utf8'), personalGlobal);
        assert.deepEqual(fx.calls.map(call => call.env.CLAUDE_CONFIG_DIR), [profile, profile, profile]);
    } finally { fx.done(); }
});

test('without the retained profiles mount the managed profile is a private directory in HOME, never ~/.claude', () => {
    const fx = launchFixture({ mounted: false });
    try {
        fx.run({});
        const profile = fx.calls[0].env.CLAUDE_CONFIG_DIR;
        assert.equal(dirname(profile), fx.home);
        assert.notEqual(profile, join(fx.home, '.claude'));
        assert.equal(statSync(profile).mode & 0o777, 0o700);
        assert.ok(!existsSync(fx.mount));
    } finally { fx.done(); }
});

test('a CLI that cannot start is reported, not retried elsewhere', () => {
    const fx = launchFixture({ mounted: true });
    try {
        assert.throws(() => fx.run({}, { spawn: () => ({ error: new Error('ENOENT'), status: null }) }));
        assert.throws(() => fx.run({}, { find: () => { throw new Error('no official claude'); } }));
    } finally { fx.done(); }
});

// ---- setup: one verified managed turn ---------------------------------------------------------------------------------

const resultOf = (result, extra = {}) => ({ status: 0, signal: null,
    stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'not-kept', ...extra }) });

function setupFixture (reply) {
    const fx = launchFixture({ mounted: true });
    const calls = [];
    const spawn = (cli, args, options) => {
        const settingsPath = args[args.indexOf('--settings') + 1];
        calls.push({ cli, args, options, settingsPath, settings: readFileSync(settingsPath, 'utf8'),
            cwdEntries: readdirSync(options.cwd), cwdMode: statSync(options.cwd).mode & 0o777,
            configEntries: readdirSync(options.env.CLAUDE_CONFIG_DIR), configMode: statSync(options.env.CLAUDE_CONFIG_DIR).mode & 0o777 });
        return reply;
    };
    const run = (request = {}) => setupClaude({ ...fx.offer, ...request }, { home: fx.home, mount: fx.mount,
        env: { HOME: fx.home, PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-personal' }, find: () => '/opt/official/claude', spawn, nonce: 'A1B2C3' });
    return { ...fx, calls, run };
}

test('setup runs one tool-free, unsaved stock --bare --print turn in a private empty folder and needs the exact reply', () => {
    const fx = setupFixture(resultOf('EZIL-SETUP-A1B2C3\n'));
    try {
        const personal = treeDigest(join(fx.home, '.claude'));
        assert.deepEqual(fx.run(), { cli: '/opt/official/claude', model: 'claude-sonnet-5-5', reply: 'EZIL-SETUP-A1B2C3' });
        const [call] = fx.calls;
        // Isolation: user settings only, from an empty throwaway config folder, in a private empty working folder.
        assert.deepEqual(call.args.filter(arg => arg !== call.settingsPath), ['--bare', '--print', '--setting-sources', 'user',
            '--output-format', 'json', '--max-turns', '1', '--tools', '', '--permission-prompts', 'none', '--no-session-persistence',
            '--settings', '--model', 'claude-sonnet-5-5', 'Reply with exactly EZIL-SETUP-A1B2C3 and nothing else.']);
        assert.equal(call.options.stdio[0], 'ignore');
        assert.equal(call.options.timeout, 120000);
        assert.deepEqual(call.cwdEntries, []);
        assert.equal(call.cwdMode, 0o700);
        assert.deepEqual(call.configEntries, []);
        assert.equal(call.configMode, 0o700);
        for (const folder of [call.options.cwd, call.options.env.CLAUDE_CONFIG_DIR]) assert.equal(dirname(folder), dirname(call.settingsPath));
        assert.ok(!existsSync(dirname(call.settingsPath)), 'the settings and both private folders are removed afterwards');
        assert.equal(statSync(join(fx.mount, 'cli', 'claude')).mode & 0o777, 0o700, 'the retained managed profile is still prepared');
        assert.equal(call.options.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:47631');
        assert.equal(call.options.env.CLAUDE_CODE_MAX_RETRIES, '2');
        assert.equal(call.options.env.ANTHROPIC_API_KEY, undefined);
        assert.ok(!call.settings.includes(KEY));
        assert.match(JSON.parse(call.settings).apiKeyHelper, /^exec '.+' '.+ezil-provider-setup\.mjs' api-key$/);
        assert.equal(treeDigest(join(fx.home, '.claude')), personal);
        assert.deepEqual(fx.run({ requested: 'claude-haiku-5-5' }).model, 'claude-haiku-5-5');
        assert.throws(() => fx.run({ requested: 'gpt-6-astra' }), /not currently offered/);
        assert.equal(fx.calls.length, 2);
    } finally { fx.done(); }
});

test('setup reports a concrete blocker and never a success unless the exact reply arrives', () => {
    const cases = [
        [resultOf('Sure! EZIL-SETUP-A1B2C3'), /^claude-sonnet-5-5 replied, but not with the requested one-time text\. No reply was verified\.$/],
        [{ ...resultOf('EZIL-SETUP-A1B2C3'), status: 1 }, /Claude Code exited \(1\) without a successful result\. No reply was verified\./],
        [{ ...resultOf('EZIL-SETUP-A1B2C3'), status: null, signal: 'SIGTERM' }, /Claude Code exited \(SIGTERM\) without a successful result/],
        [resultOf('API Error: 403 os_model_not_included', { is_error: true }), /Claude Code reported "API Error: 403 os_model_not_included"\. No reply was verified\./],
        [resultOf(undefined, { subtype: 'error_max_turns', is_error: true }), /Claude Code reported "error_max_turns"/],
        [resultOf(`Invalid API key ${KEY}`, { is_error: true }), /reported "Invalid API key \[redacted\]"/],
        [{ status: 1, signal: null, stdout: 'Error: not JSON' }, /Claude Code exited \(1\) without a successful result\. No reply was verified\./],
        [{ status: null, signal: 'SIGKILL', stdout: '', error: Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
            /did not finish one EZiL turn within 120 s\. No reply was verified\./],
        [{ status: null, signal: null, error: Object.assign(new Error('spawnSync claude ENOENT'), { code: 'ENOENT' }) }, /Could not start the official Claude CLI/],
    ];
    for (const [reply, message] of cases) {
        const fx = setupFixture(reply);
        try {
            assert.throws(() => fx.run(), error => message.test(error.message) && !error.message.includes(KEY) && !error.message.includes('A1B2C3'),
                String(message));
            assert.ok(!existsSync(dirname(fx.calls[0].settingsPath)));
        } finally { fx.done(); }
    }
});

// ---- the command line -----------------------------------------------------------------------------------------------

test('an unknown command or extra arguments print the usage and exit 1', () => {
    for (const args of [['install'], ['setup', 'claude-sonnet-5-5', 'more'], ['list', 'claude-sonnet-5-5']]) {
        const result = spawnSync(process.execPath, [HELPER, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, /Usage on c47: node ezil-provider-setup\.mjs setup \[model\] \|/);
        assert.equal(result.stdout, '');
    }
});

test('launch and resume without a terminal refuse before reading the catalog and say no turn ran', () => {
    for (const args of [['launch'], ['resume', '01234567-89ab-cdef-0123-456789abcdef']]) {
        const result = spawnSync(process.execPath, [HELPER, ...args], { encoding: 'utf8', input: '', env: { PATH: process.env.PATH } });
        assert.equal(result.status, 1, args[0]);
        assert.match(result.stderr, new RegExp(`${args[0]} is interactive and did not start\\..*no managed Claude turn has run`));
        assert.equal(result.stdout, '');
    }
});

test('the key helper prints nothing outside a managed Claude launch', () => {
    const result = spawnSync(process.execPath, [HELPER, 'api-key'], { encoding: 'utf8',
        env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'http://127.0.0.1:47631', EZIL_PROVIDER_LAUNCH_PARENT: String(process.pid) } });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
});
