// The `ezil-browser` provider's Browser definition: a per-boot version VS Code keys its tool cache on, and the
// one-line notice when an untrusted workspace keeps VS Code from auto-starting it.
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { fakeVscode } from './fixtures/fake-vscode';
import { browserDefinitionVersion } from '../src/browser-mcp-stdio';

mock.module('vscode', () => fakeVscode);
const { BROWSER_UNTRUSTED_NOTICE, registerCodeMcp } = await import('../src/code-mcp');

type Definition = { label: string; command: string; args: string[]; env?: unknown; version?: string };
type Provider = { provideMcpServerDefinitions(): Definition[] };

const restores: (() => void)[] = [];
afterEach(() => { for (const restore of restores.splice(0)) restore(); });

/** Fakes the window in place (see fake-vscode.ts) with the given trust and Code Browser boot environment. */
function window(trusted: boolean, env: { on?: string; token?: string }) {
    const targets = { workspace: fakeVscode.workspace, window: fakeVscode.window, commands: fakeVscode.commands, lm: fakeVscode.lm } as Record<string, Record<string, unknown>>;
    const saved = Object.fromEntries(Object.entries(targets).map(([name, target]) => [name, { ...target }]));
    const previous = { on: process.env.EZIL_CODE_BROWSER_MCP, token: process.env.EZIL_CODE_BROWSER_MCP_TOKEN };
    delete process.env.EZIL_CODE_BROWSER_MCP; delete process.env.EZIL_CODE_BROWSER_MCP_TOKEN;
    if (env.on !== undefined) process.env.EZIL_CODE_BROWSER_MCP = env.on;
    if (env.token !== undefined) process.env.EZIL_CODE_BROWSER_MCP_TOKEN = env.token;
    const providers = new Map<string, Provider>();
    const notices: string[] = [];
    Object.assign(targets.workspace!, { isTrusted: trusted, workspaceFolders: [], onDidChangeWorkspaceFolders: () => ({ dispose() {} }) });
    Object.assign(targets.window!, { showInformationMessage: async (text: string) => { notices.push(text); } });
    Object.assign(targets.commands!, { registerCommand: () => ({ dispose() {} }) });
    Object.assign(targets.lm!, { registerMcpServerDefinitionProvider: (id: string, provider: Provider) => { providers.set(id, provider); return { dispose() {} }; } });
    const context = { subscriptions: [] as { dispose(): void }[], extensionPath: '/ext' };
    restores.push(() => {
        for (const subscription of context.subscriptions.splice(0)) subscription.dispose();
        for (const [name, target] of Object.entries(targets)) {
            for (const key of Object.keys(target)) delete target[key];
            Object.assign(target, saved[name]);
        }
        delete process.env.EZIL_CODE_BROWSER_MCP; delete process.env.EZIL_CODE_BROWSER_MCP_TOKEN;
        if (previous.on !== undefined) process.env.EZIL_CODE_BROWSER_MCP = previous.on;
        if (previous.token !== undefined) process.env.EZIL_CODE_BROWSER_MCP_TOKEN = previous.token;
    });
    registerCodeMcp(context as never);
    return { provider: providers.get('ezil-browser')!, notices };
}

const first = 'A'.repeat(21) + '_' + 'b'.repeat(21);
const second = 'C'.repeat(21) + '-' + 'd'.repeat(21);

describe('EZiL Browser MCP definition', () => {
    test('its version is a per-boot hash of the capability, never the capability, and stable within the boot', () => {
        const boot = window(true, { on: 'on', token: first });
        const definitions = boot.provider.provideMcpServerDefinitions();
        expect(definitions).toHaveLength(1);
        const [definition] = definitions;
        expect(definition).toMatchObject({ label: 'EZiL Browser', command: process.execPath, args: ['/ext/dist/browser-mcp-server.js'], env: undefined });
        expect(definition!.version).toBe(browserDefinitionVersion(first));
        expect(definition!.version).toMatch(/^[A-Za-z0-9_-]{16}$/);
        expect(definition!.version).not.toBe('1');
        // Nothing that crosses to the workbench carries the capability.
        expect(JSON.stringify(definitions)).not.toContain(first);
        expect(first).not.toContain(definition!.version!);
        // Asked again in the same boot, the definition is identical (a changed definition restarts the server).
        expect(boot.provider.provideMcpServerDefinitions()).toEqual(definitions);
        expect(boot.notices).toEqual([]);
        for (const restore of restores.splice(0)) restore();

        // The next boot mints a new capability, so the version differs and VS Code treats its cached tool list as outdated.
        const next = window(true, { on: 'on', token: second });
        const [renewed] = next.provider.provideMcpServerDefinitions();
        expect(renewed!.version).toBe(browserDefinitionVersion(second));
        expect(renewed!.version).not.toBe(definition!.version);
        expect(JSON.stringify(renewed)).not.toContain(second);
    });

    test('no capability, no Browser definition and no notice, trusted or not', () => {
        for (const trusted of [true, false]) {
            for (const env of [{}, { token: first }, { on: 'on' }, { on: 'on', token: first + 'x' }]) {
                const boot = window(trusted, env);
                expect(boot.provider.provideMcpServerDefinitions()).toEqual([]);
                expect(boot.notices).toEqual([]);
                for (const restore of restores.splice(0)) restore();
            }
        }
    });

    test('an untrusted workspace with the capability gets one information notice, and the definition stays offered', async () => {
        const boot = window(false, { on: 'on', token: first });
        for (let i = 0; i < 3; i++) expect(boot.provider.provideMcpServerDefinitions()).toHaveLength(1);
        await Bun.sleep(0);
        expect(boot.notices).toEqual([BROWSER_UNTRUSTED_NOTICE]);
        expect(BROWSER_UNTRUSTED_NOTICE).not.toContain('\n');
        expect(BROWSER_UNTRUSTED_NOTICE).not.toContain(first);
    });
});
