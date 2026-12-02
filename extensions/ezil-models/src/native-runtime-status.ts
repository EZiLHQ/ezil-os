import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import * as path from 'node:path';
import type * as vscode from 'vscode';

const AWS_EXTENSIONS = '/var/lib/ezil-profiles/code-server-extensions';
const NATIVE_EDITORS = [
    { id: 'anthropic.claude-code', name: 'Claude Code', binary: 'resources/native-binary/claude', override: 'claudeCode.claudeProcessWrapper' },
    { id: 'openai.chatgpt', name: 'Codex', binary: 'bin/linux-x86_64/codex', override: 'chatgpt.cliExecutable' },
] as const;

/** Check only installed, recognised bundled programs. No process launch, login or network request. */
export async function blockedNativeEditors(ui: typeof vscode, checkAccess = access): Promise<vscode.QuickPickItem[]> {
    if (process.platform !== 'linux' || process.arch !== 'x64') return [];
    const items: vscode.QuickPickItem[] = [];
    for (const editor of NATIVE_EDITORS) {
        const extension = ui.extensions.getExtension(editor.id);
        if (!extension || path.dirname(extension.extensionPath) !== AWS_EXTENSIONS) continue;
        const override = ui.workspace.getConfiguration().get<unknown>(editor.override);
        if (typeof override === 'string' && override.trim()) continue;
        const executable = path.join(extension.extensionPath, editor.binary);
        try {
            // A missing binary or an inaccessible parent is a different installation problem.
            await checkAccess(executable, constants.F_OK);
        } catch { continue; }
        try {
            await checkAccess(executable, constants.X_OK);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EACCES') continue;
            items.push({
                label: `$(warning) ${editor.name} cannot start from this computer’s profile`,
                detail: 'The installed program lacks permission to run. Select this row to open EZiL Chat.',
            });
        }
    }
    return items;
}
