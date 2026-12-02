import { constants } from 'node:fs';
import { expect, test } from 'bun:test';
import type * as vscode from 'vscode';
import { blockedNativeEditors } from '../src/native-runtime-status';

const installed = {
    'anthropic.claude-code': 'anthropic.claude-code-2.1.334-linux-x64',
    'openai.chatgpt': 'openai.chatgpt-26.51123.91003-linux-x64',
};
const profiles = '/var/lib/ezil-profiles/code-server-extensions';
const linuxX64Test = test.skipIf(process.platform !== 'linux' || process.arch !== 'x64');
function editor(root: string, override?: string): typeof vscode {
    return {
        extensions: { getExtension: (id: keyof typeof installed) => ({ extensionPath: root + '/' + installed[id] }) },
        workspace: { getConfiguration: () => ({ get: (key: string) => key === override ? '/operator/configured/program' : undefined }) },
    } as unknown as typeof vscode;
}
function fail(code: string): never {
    throw Object.assign(new Error(), { code });
}

linuxX64Test('recognises both installed Linux x64 vendor programs that cannot execute', async () => {
    const checked: string[] = [];
    const items = await blockedNativeEditors(editor(profiles), async (program, mode) => {
        if (mode === constants.X_OK) {
            checked.push(String(program));
            fail('EACCES');
        }
    });
    expect(checked).toEqual([
        profiles + '/anthropic.claude-code-2.1.334-linux-x64/resources/native-binary/claude',
        profiles + '/openai.chatgpt-26.51123.91003-linux-x64/bin/linux-x86_64/codex',
    ]);
    expect(items.map(item => item.label)).toEqual([
        '$(warning) Claude Code cannot start from this computer’s profile',
        '$(warning) Codex cannot start from this computer’s profile',
    ]);
});
linuxX64Test('never attributes missing, executable, overridden or non-profile programs to the AWS runtime', async () => {
    expect(await blockedNativeEditors(editor(profiles), async () => {})).toEqual([]);
    expect(await blockedNativeEditors(editor(profiles), async () => fail('ENOENT'))).toEqual([]);
    expect(await blockedNativeEditors(editor(profiles), async () => fail('EACCES'))).toEqual([]);
    const denied = async (_program: unknown, mode?: number) => { if (mode === constants.X_OK) fail('EACCES'); };
    const items = await blockedNativeEditors(editor(profiles, 'claudeCode.claudeProcessWrapper'), denied);
    expect(items.map(item => item.label)).toEqual(['$(warning) Codex cannot start from this computer’s profile']);
    expect(await blockedNativeEditors(editor(profiles + '-other'), denied)).toEqual([]);
});
