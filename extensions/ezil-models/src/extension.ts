import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BRIDGE_COMMAND, ChatBridgeClient, syncUrlFrom } from './chat-bridge-client';
import { sentEffort } from './client';
import { ConfigError, describeConfig, parseModelsConfig, type ResolvedConfig, type ResolvedModel } from './config';
import { accountAvailableIds, forgetGatewayModels, gatewayModels } from './gateway';
import { isAppFailure, type AppFailure } from './failure';
import { CompactionNotice } from './compaction-notice';
import { EZiLAIStatus } from './status';
import { EZiLModelsProvider, type BillingIntent } from './provider';
import { PARTICIPANT_ID, registerNoToolsParticipant } from './participant';
import { registerCodeMcp } from './code-mcp';
import type { Usage } from './types';
import { publishInferenceTrace } from './trace-publisher';
import { hostedInferenceActivity } from './inference-activity';

export const DEFAULT_CONFIG_PATH = '/etc/ezil/models.json';
export const CONFIG_ENV = 'EZIL_MODELS_CONFIG';
/** How often a picker filled without a readable model list tries to read it again. */
export const CATALOG_RECOVERY_MS = 20_000;

export function resolveConfigPath(setting: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
    const fromEnv = env[CONFIG_ENV]?.trim();
    if (fromEnv) return fromEnv;
    const fromSetting = setting?.trim();
    return fromSetting ? fromSetting : DEFAULT_CONFIG_PATH;
}

/** A config warning about a served model's setting (not a skipped provider): its model is still served. */
function isSettingNotice(warning: string): boolean {
    return !warning.startsWith('providers.');
}

/** "2 entries not served, 1 setting ignored", or '' when there is nothing to report. */
function problemSummary(notServed: number, ignored: number): string {
    return [notServed ? `${notServed} entr${notServed === 1 ? 'y' : 'ies'} not served` : '',
        ignored ? `${ignored} setting${ignored === 1 ? '' : 's'} ignored` : ''].filter(Boolean).join(', ');
}

/**
 * Loads the config file, watches it (atomic replaces included) and keeps the last good result: a half-written
 * or invalid file leaves the previously loaded models in place (with `error()` set) so in-flight and new chats
 * keep working while the file is being edited.
 */
export class ConfigStore implements vscode.Disposable {
    private current: ResolvedConfig | undefined;
    private lastText: string | undefined;
    private lastError: string | undefined;
    private watcher: fs.FSWatcher | undefined;
    private debounce: NodeJS.Timeout | undefined;
    private poll: NodeJS.Timeout | undefined;
    private readonly listeners = new Set<() => void>();

    /** `watchFs` is injectable so the reload logic can be tested without depending on the runtime's inotify behaviour. */
    constructor(private configPath: string, private readonly log: (line: string) => void, private readonly watchFs: typeof fs.watch = fs.watch) {}

    get path(): string { return this.configPath; }
    models(): ResolvedModel[] { return this.current?.models ?? []; }
    secrets(): string[] { return this.current?.secrets ?? []; }
    /** Why the file as a whole could not be loaded (unreadable, not JSON, no providers/models). */
    error(): string | undefined { return this.lastError; }
    /** Warnings and errors of the loaded file: skipped providers, ignored settings of served models, invalid entries. */
    problems(): string[] { return this.current ? [...this.current.warnings, ...this.current.errors] : []; }
    /** Warnings about a served model's setting that is not applied; everything else in problems() is not served. */
    notices(): string[] { return this.current ? this.current.warnings.filter(isSettingNotice) : []; }
    onChange(listener: () => void): vscode.Disposable { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; }

    setPath(configPath: string): void {
        if (configPath === this.configPath) return;
        this.configPath = configPath;
        this.current = undefined; // a different file: nothing loaded from it yet
        this.lastText = undefined;
        this.watch();
        this.load();
    }

    /** (Re)loads the file. `ifChanged` skips the parse and the change notification when the bytes are as before. */
    load(ifChanged = false): boolean {
        try {
            const text = fs.readFileSync(this.configPath, 'utf8');
            if (ifChanged && text === this.lastText) return !this.lastError;
            this.lastText = text;
            this.current = parseModelsConfig(text, { source: this.configPath });
            this.lastError = undefined;
            const summary = problemSummary(this.problems().length - this.notices().length, this.notices().length);
            this.log(`[config] loaded ${this.configPath}: ${this.current.models.length} model(s)${summary ? `, ${summary} (see below)` : ''}\n${describeConfig(this.current)}`);
            if (!this.watcher && !this.poll) this.watch(); // the directory may not have existed when watching was first attempted
        } catch (error) {
            if (!(error instanceof ConfigError)) this.lastText = undefined;
            this.lastError = error instanceof ConfigError ? error.message : (error as NodeJS.ErrnoException).code === 'ENOENT' ? `${this.configPath} does not exist.` : `${this.configPath}: ${(error as Error).message}`;
            this.log(`[config] ${this.lastError}${this.current ? ` (keeping the ${this.current.models.length} model(s) loaded before)` : ''}`);
        }
        for (const listener of this.listeners) listener();
        return !this.lastError;
    }

    watch(): void {
        clearInterval(this.poll);
        this.poll = undefined;
        this.watcher?.close();
        this.watcher = undefined;
        const directory = path.dirname(this.configPath);
        try {
            // Watch the directory rather than the file so editors that replace the file (write a temp name, then
            // rename over it) still trigger. Such a replace may surface only as an event for the temp name (Bun
            // reports just `rename models.json.tmp`), so every event in the directory schedules a debounced
            // reload; `load(true)` then does nothing unless the file's bytes actually changed.
            this.watcher = this.watchFs(directory, { persistent: false }, () => {
                clearTimeout(this.debounce);
                this.debounce = setTimeout(() => this.load(true), 250);
            });
            this.watcher.on('error', error => this.log(`[config] watcher error: ${error.message}`));
        } catch (error) {
            this.log(`[config] cannot watch ${directory}: ${(error as Error).message}`);
            // Sandboxed extension hosts can exhaust inotify watches. Poll only this config file.
            if (['EMFILE', 'ENOSPC', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                this.poll = setInterval(() => this.load(true), 1000);
                this.poll.unref();
            }
        }
    }

    dispose(): void {
        clearTimeout(this.debounce);
        clearInterval(this.poll);
        this.watcher?.close();
        this.listeners.clear();
    }
}

export type UsageRecord = Usage & { requests: number; elapsedMs: number };

export class UsageTracker {
    readonly perModel = new Map<string, UsageRecord>();
    record(model: ResolvedModel, usage: Usage, elapsedMs: number): UsageRecord {
        const record = this.perModel.get(model.id) ?? { requests: 0, elapsedMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        record.requests += 1; record.elapsedMs += elapsedMs;
        record.inputTokens += usage.inputTokens; record.outputTokens += usage.outputTokens;
        // A total is unknown if any constituent request did not report that counter.
        for (const key of ['cacheReadTokens', 'cacheWriteTokens'] as const) {
            record[key] = record[key] === undefined || usage[key] === undefined ? undefined : record[key] + usage[key];
        }
        this.perModel.set(model.id, record);
        return record;
    }
    report(): string {
        if (!this.perModel.size) return 'No requests yet.';
        const lines = ['model            requests   input   output  cache_read  cache_write   avg_ms'];
        for (const [id, record] of this.perModel) {
            lines.push(`${id.padEnd(16)} ${String(record.requests).padStart(8)} ${String(record.inputTokens).padStart(7)} ${String(record.outputTokens).padStart(8)} ${String(record.cacheReadTokens ?? 'unknown').padStart(11)} ${String(record.cacheWriteTokens ?? 'unknown').padStart(12)} ${String(Math.round(record.elapsedMs / record.requests)).padStart(8)}`);
        }
        return lines.join('\n');
    }
}

export const CONFIG_TEMPLATE = {
    "providers": {
        "ezil": {
            "type": "ezil-gateway",
            "baseUrl": "{env:EZIL_AI_BASE_URL}",
            "apiKey": "{env:EZIL_AI_PROXY_TOKEN}"
        }
    },
    "models": [
        {
            "id": "qwen.qwen3-coder-next",
            "model": "qwen.qwen3-coder-next",
            "name": "Qwen3 Coder Next",
            "provider": "ezil",
            "family": "qwen",
            "default": true,
            "roles": [
                "default",
                "plan",
                "utility",
                "utilitySmall"
            ],
            "stream": true,
            "maxInputTokens": 131072,
            "maxOutputTokens": 8192,
            "capabilities": {
                "toolCalling": true,
                "imageInput": false
            }
        },
        {
            "id": "us.moonshotai.kimi-k3",
            "model": "us.moonshotai.kimi-k3",
            "name": "Kimi K3 (no streaming)",
            "provider": "ezil",
            "family": "kimi",
            "stream": false,
            "maxInputTokens": 131072,
            "maxOutputTokens": 4096,
            "capabilities": {
                "toolCalling": true,
                "imageInput": false
            }
        }
    ]
};

/**
 * The VS Code settings that pin EZiL models into Copilot Chat's plan/utility slots. Not `chat.defaultModel`: VS Code
 * 1.141 puts a configured default over the user's remembered model in every new or reloaded empty chat, so a picked
 * model would not stick. The first model comes from the config's `default` model (the provider's declared default).
 */
export function settingsSnippet(models: readonly ResolvedModel[]): Record<string, unknown> {
    const byRole = (role: ResolvedModel['roles'][number]) => models.find(model => model.roles.includes(role));
    const snippet: Record<string, unknown> = { 'chat.allowAnonymousAccess': true, 'chat.byokUtilityModelDefault': 'mainAgent' };
    const plan = byRole('plan'); if (plan) snippet['chat.planAgent.defaultModel'] = plan.id;
    const utility = byRole('utility'); if (utility) snippet['chat.utilityModel'] = `ezil/${utility.id}`;
    const small = byRole('utilitySmall'); if (small) snippet['chat.utilitySmallModel'] = `ezil/${small.id}`;
    return snippet;
}

/** Older workbenches may not register this command. Neither dispatch nor its rejection affects a turn. */
export function sendAppFailure(record: unknown): void {
    try {
        if (isAppFailure(record)) void Promise.resolve(vscode.commands.executeCommand('_ezil.appFailure', record)).catch(() => {});
    } catch { /* Diagnostics are optional and never logged. */ }
}

const BILLING_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BILLING_ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BILLING_RESETS_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$/;

/**
 * Ask the EZiL OS window around Code to open its billing dialog, through the workbench's `_ezil.billingIntent`
 * (patch-copilot-chat.sh `billing-intent`, forwarded by the Worker's billing bridge). True only when the OS
 * took it; false in a Code outside an OS window, an older workbench, or for anything malformed. Never throws.
 */
export async function sendBillingIntent(intent: BillingIntent): Promise<boolean> {
    try {
        if (intent.reason !== 'credits_exhausted' && intent.reason !== 'model_locked' && intent.reason !== 'window_limit') return false;
        const record: Record<string, string> = { reason: intent.reason };
        if (typeof intent.requestId === 'string' && BILLING_UUID.test(intent.requestId)) record.requestId = intent.requestId;
        if (typeof intent.model === 'string' && BILLING_ALIAS.test(intent.model)) record.model = intent.model;
        if (intent.reason === 'window_limit' && typeof intent.resetsAt === 'string' && BILLING_RESETS_AT.test(intent.resetsAt)) record.resetsAt = intent.resetsAt;
        return (await vscode.commands.executeCommand('_ezil.billingIntent', record)) === true;
    } catch {
        return false;
    }
}

/** Only a definite activation config failure calls this builder; no config or error text enters the record. */
export function appStartFailure(): AppFailure {
    return { eventId: randomUUID(), source: 'ezil_chat', operation: 'app_start', category: 'app_startup',
        code: 'app_start_failed', stage: 'startup', outcome: 'failed' };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    registerCodeMcp(context);
    const output = vscode.window.createOutputChannel('EZiL Models');
    const log = (line: string) => output.appendLine(line.startsWith('{') ? line : `${new Date().toISOString()} ${line}`);
    const settings = () => vscode.workspace.getConfiguration('ezilModels');
    const store = new ConfigStore(resolveConfigPath(settings().get<string>('configPath')), log);
    const usage = new UsageTracker();
    const aiStatus = new EZiLAIStatus(() => store.models().find(model => model.provider.type === 'ezil-gateway')?.provider);
    const compaction = new CompactionNotice(log);
    const provider = new EZiLModelsProvider({
        models: () => store.models(),
        configError: () => store.error(),
        secrets: () => store.secrets(),
        logRequests: () => settings().get<boolean>('logRequests') === true,
        log,
        inferenceDiagnostic: record => publishInferenceTrace(record, (command, clean) => vscode.commands.executeCommand(command, clean)),
        beginInferenceActivity: hostedInferenceActivity,
        appFailure: sendAppFailure,
        billingIntent: sendBillingIntent,
        recordUsage: (model, used, elapsedMs) => {
            usage.record(model, used, elapsedMs);
            if (model.provider.type !== 'ezil-gateway') log(`[usage] ${model.id} input=${used.inputTokens} output=${used.outputTokens} cache_read=${used.cacheReadTokens} cache_write=${used.cacheWriteTokens} ${elapsedMs}ms`);
        },
        requestFinished: model => { if (model.provider.type === 'ezil-gateway') { void aiStatus.refresh(); provider.refreshIfCatalogChanged(); } },
        compacted: (model, info, finished) => compaction.show(model.name, info, finished),
    });
    context.subscriptions.push(output, store, provider, aiStatus, compaction);
    context.subscriptions.push(store.onChange(() => { provider.refresh(); void aiStatus.refresh(); }));
    store.watch();
    if (!store.load()) sendAppFailure(appStartFailure());
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('ezil', provider));
    // VS Code 1.141 subscribes to model changes at registration and does not enumerate models
    // then; the change fired by the load above was missed, so announce the models once more.
    provider.refresh();
    // Re-read an unread or globally paused catalog until it recovers; no inference and no polling for a healthy catalog.
    const recover = setInterval(() => { void provider.recoverCatalog(); }, CATALOG_RECOVERY_MS);
    recover.unref?.();
    context.subscriptions.push({ dispose: () => clearInterval(recover) });
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('ezilModels.configPath')) store.setPath(resolveConfigPath(settings().get<string>('configPath')));
    }));

    const openConfig = async () => {
        if (!fs.existsSync(store.path)) {
            const create = await vscode.window.showWarningMessage(`EZiL Models: ${store.path} does not exist.`, 'Create from template', 'Show output');
            if (create === 'Show output') { output.show(); return; }
            if (create !== 'Create from template') return;
            try {
                fs.mkdirSync(path.dirname(store.path), { recursive: true });
                fs.writeFileSync(store.path, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
            } catch (error) {
                void vscode.window.showErrorMessage(`EZiL Models: cannot create ${store.path} (${(error as Error).message}). Set ezilModels.configPath or ${CONFIG_ENV} to a writable location.`);
                return;
            }
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(store.path));
        await vscode.window.showTextDocument(document);
    };
    const reload = () => {
        forgetGatewayModels();
        const ok = store.load();
        const summary = problemSummary(store.problems().length - store.notices().length, store.notices().length);
        void (ok
            ? summary
                ? vscode.window.showWarningMessage(`EZiL Models: loaded ${store.models().length} model(s) from ${store.path}; ${summary}.`, 'Show output').then(choice => { if (choice) output.show(); })
                : vscode.window.showInformationMessage(`EZiL Models: loaded ${store.models().length} model(s) from ${store.path}.`)
            : vscode.window.showErrorMessage(`EZiL Models: ${store.error()}`, 'Show output').then(choice => { if (choice) output.show(); }));
    };
    const showCredits = () => {
        // The panel just opened: read the model list fresh too (contract §1), and re-list if it changed. A failed read
        // keeps the last catalog: unknown is not unavailable.
        const gateway = store.models().find(model => model.provider.type === 'ezil-gateway')?.provider;
        if (gateway) void gatewayModels(gateway, fetch, Date.now(), undefined, true).then(() => provider.refreshIfCatalogChanged());
        return aiStatus.show();
    };
    const showUsage = () => { log(`[usage report]\n${usage.report()}`); output.show(); };
    const manage = async () => {
        type Item = vscode.QuickPickItem & { action?: () => void | Promise<void> };
        const items: Item[] = [
            { label: '$(go-to-file) Open config file', description: store.path, action: openConfig },
            { label: '$(refresh) Reload config', description: store.error() ? 'last load failed' : `${store.models().length} model(s)`, action: reload },
            { label: '$(credit-card) Show AI credits', action: showCredits },
            { label: '$(graph) Show token usage', action: showUsage },
            { label: '$(clippy) Copy settings snippet', description: 'plan / utility models for the configured roles', action: async () => { await vscode.env.clipboard.writeText(JSON.stringify(settingsSnippet(store.models()), null, 2)); void vscode.window.showInformationMessage('EZiL Models: settings snippet copied to the clipboard.'); } },
        ];
        if (store.error()) items.push({ label: '$(error) Config error', detail: store.error(), action: () => output.show() });
        for (const problem of store.problems()) items.push({ label: `$(warning) ${problem.startsWith('providers.') && problem.includes(' skipped ') ? 'Provider skipped' : store.notices().includes(problem) ? 'Setting ignored' : 'Invalid entry'}`, detail: problem, action: () => output.show() });
        if (store.models().length) items.push({ label: 'Models', kind: vscode.QuickPickItemKind.Separator });
        for (const model of store.models()) {
            items.push({
                label: `${model.default ? '$(star-full) ' : ''}${model.name}`,
                description: `${model.id} -> ${model.providerName}/${model.model}`,
                detail: `${model.provider.type} · in ${model.maxInputTokens} / out ${model.maxOutputTokens}${model.thinking ? ` · thinking ${model.thinking.type}${model.thinking.effort ? `/${model.thinking.effort}` : ''}` : ''}${model.cache.enabled ? ` · cache ${model.cache.ttl}` : ''}${model.roles.length ? ` · roles ${model.roles.join(', ')}` : ''}`,
                action: () => { void vscode.window.showInformationMessage(`EZiL Models: mark ${model.name} "default": true in the config to make it the first model; a model picked in Chat stays picked.`); },
            });
        }
        const picked = await vscode.window.showQuickPick(items, { title: 'EZiL Models', placeHolder: 'Manage the EZiL model provider' });
        await picked?.action?.();
    };
    context.subscriptions.push(
        vscode.commands.registerCommand('_ezil-models.inferenceDiagnostics', () => provider.inferenceTrace.snapshot()),
        vscode.commands.registerCommand('ezil-models.manage', manage),
        vscode.commands.registerCommand('ezil-models.reload', reload),
        vscode.commands.registerCommand('ezil-models.showCredits', showCredits),
        vscode.commands.registerCommand('ezil-models.showStatus', showCredits),
        vscode.commands.registerCommand('ezil-models.showUsage', showUsage),
        vscode.commands.registerCommand('ezil-models.openConfig', openConfig),
        vscode.commands.registerCommand('ezil-models.compactionInfo', () => compaction.explain()),
        // Run by the workbench's `picker-locked-select` patch when a plan-locked model is chosen (never in the palette: `_`).
        vscode.commands.registerCommand('_ezil-models.lockedModel', (id: unknown) => provider.lockedModelChosen(id)),
    );
    // `@ezil`: plain questions to the selected EZiL model without tools (participant.ts). Registered last and
    // guarded, so a host without chat participants still gets every command above.
    let participant = 'none';
    try {
        context.subscriptions.push(registerNoToolsParticipant());
        participant = PARTICIPANT_ID;
    } catch (error) {
        log(`[activate] @ezil participant not registered: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A normal Code window uses the owner preference. The private staging window can also
    // use a live, computer-scoped Profile Assistant request. Each window keeps its own lease.
    const bridgeSync = syncUrlFrom(process.env.EZIL_AI_BASE_URL);
    // The bridge's own boot token (Worker editor-bridge.ts), never the AI proxy token.
    const bridgeToken = process.env.EZIL_EDITOR_BRIDGE_TOKEN ?? '';
    const profileToken = process.env.EZIL_PROFILE_EDITOR_BOOT_TOKEN || '';
    const profileRequestAllowed = () => {
        if (!/^[0-9a-f]{64}$/.test(profileToken)) return false;
        const prefs = vscode.workspace.getConfiguration('ezil');
        for (const key of ['chatBridge.enabled', 'chatBridge.unattended']) {
            const value = prefs.inspect<boolean>(key);
            if (value?.globalValue === false || value?.workspaceValue === false || value?.workspaceFolderValue === false) return false;
        }
        try {
            const receipt = path.join(process.env.EZIL_UNATTENDED_WORKBENCH_DIR || '/run/ezil-unattended-workbench', 'profile-request-expires');
            const expiry = Number(fs.readFileSync(receipt, 'utf8'));
            return Number.isSafeInteger(expiry) && expiry > Date.now();
        } catch { return false; }
    };
    const attendedEnabled = () => /^[0-9a-f]{64}$/.test(bridgeToken) && vscode.workspace.getConfiguration('ezil').get('chatBridge.enabled') === true;
    let chatBridge = 'off';
    if (bridgeSync && (attendedEnabled() || profileRequestAllowed())) {
        const client = new ChatBridgeClient({
            syncUrl: bridgeSync, token: bridgeToken, ownerId: `ext.${randomUUID()}`, log,
            execute: (request) => Promise.resolve(vscode.commands.executeCommand(BRIDGE_COMMAND, request)),
            fetch: (url, init) => fetch(url, init),
            beginReceipt: (owner, operationId, resource) => {
                const allowed = () => vscode.workspace.getConfiguration('ezil').get('chatBridge.qaReceipts') === true;
                const url = new URL(bridgeSync);
                if (typeof owner !== 'string' || !owner.startsWith('unattended.') || !allowed()
                    || url.protocol !== 'https:' || !(url.hostname.endsWith('-code.ezil.work')
                        || /^aws-8443-guac-[a-f0-9]{16}-[a-f0-9]{16}-aws\.ezil\.work$/.test(url.hostname))) return undefined;
                return provider.beginBridgeReceipt(operationId, resource, line => { if (allowed()) log(line); });
            },
            ensureAgent: async () => {
                const agent = vscode.extensions.getExtension('GitHub.copilot-chat');
                if (!agent) return false;
                if (!agent.isActive) await agent.activate();
                return agent.isActive;
            },
            // Which of its own picker models the EZiL Gateway allows this computer's account to use, from a fresh
            // `/v1/models` read with the computer's AI token (never the static config, an older read or the request).
            availableIds: (ids) => accountAvailableIds(store.models(), ids, fetch),
            // Consent to the private unattended workbench (docs/UNATTENDED-CODE.md), read on every round so withdrawing it takes
            // effect in that window at once; a window a person opened never consults it.
            bridgeEnabled: attendedEnabled,
            profileRequest: { token: profileToken, allowed: profileRequestAllowed },
            unattendedAllowed: () => vscode.workspace.getConfiguration('ezil').get('chatBridge.unattended') === true,
            // The effort this extension really sends for its own model (none through the Gateway), read-only.
            effortOf: (modelId) => {
                const model = store.models().find((candidate) => candidate.id === modelId);
                return model ? sentEffort(model) : null;
            },
        });
        client.start();
        context.subscriptions.push({ dispose: () => client.stop() });
        chatBridge = 'on';
    }
    log(`[activate] config path ${store.path}${process.env[CONFIG_ENV] ? ` (from ${CONFIG_ENV})` : ''}; proposals: languageModelThinkingPart=${'LanguageModelThinkingPart' in vscode} languageModelSystem=${(vscode.LanguageModelChatMessageRole as unknown as Record<string, unknown>).System === 3}; participant=${participant}; chatBridge=${chatBridge}`);
}

export function deactivate(): void {}
