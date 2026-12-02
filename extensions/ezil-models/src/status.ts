import * as vscode from 'vscode';
import type { ResolvedProvider } from './config';
import { readAIStatus, statusView, newestBalance, type Balance, type AIStatus } from './status-data';
import { blockedNativeEditors } from './native-runtime-status';

/** Gateway status is refreshed at startup, on config changes, after requests, and once a minute. */
export class EZiLAIStatus implements vscode.Disposable {
    private readonly item: vscode.StatusBarItem;
    private readonly timer: ReturnType<typeof setInterval>;
    private state?: AIStatus;
    private request?: AbortController;
    private disposed = false;
    private balanceOwner?: ResolvedProvider;
    private orderedBalance?: Balance;

    constructor(private readonly provider: () => ResolvedProvider | undefined, private readonly doFetch: typeof fetch = fetch, private readonly ui: typeof vscode = vscode) {
        this.item = ui.window.createStatusBarItem('ezil-models.aiStatus', ui.StatusBarAlignment.Right, 101);
        this.item.name = 'EZiL AI';
        this.item.command = 'ezil-models.showStatus';
        this.render();
        this.item.show();
        this.timer = setInterval(() => { void this.refresh(); }, 60_000);
        this.timer.unref?.();
    }

    private render(): void {
        const view = statusView(this.state);
        this.item.text = view.text;
        this.item.tooltip = view.lines.join('\n');
        this.item.accessibilityInformation = { label: view.lines.join('. ') };
    }

    async refresh(): Promise<void> {
        if (this.disposed) return;
        this.request?.abort();
        const request = this.request = new AbortController();
        const configured = this.provider();
        const provider = configured ? { ...configured } : undefined;
        if (this.balanceOwner?.type !== provider?.type || this.balanceOwner?.baseUrl !== provider?.baseUrl || this.balanceOwner?.apiKey !== provider?.apiKey) {
            this.orderedBalance = undefined;
        }
        this.balanceOwner = provider;
        this.state = undefined;
        this.render();
        const state = await readAIStatus(provider, this.doFetch, request.signal);
        if (this.disposed || this.request !== request) return;
        const current = this.provider();
        if (current?.type !== provider?.type || current?.baseUrl !== provider?.baseUrl || current?.apiKey !== provider?.apiKey) return;
        if (state.balance.value) {
            const balance = newestBalance(this.orderedBalance, state.balance.value);
            state.balance = { value: balance };
            if (balance.accounting) this.orderedBalance = balance;
        }
        this.state = state;
        this.render();
    }

    /** Open account status and any confirmed native editor launch issues on this computer. */
    async show(): Promise<void> {
        const [, blocked] = await Promise.all([this.refresh(), blockedNativeEditors(this.ui)]);
        if (this.disposed) return;
        const view = statusView(this.state);
        const items = [...blocked, ...view.lines.slice(1).map(label => ({ label }))];
        const selection = await this.ui.window.showQuickPick(items, { title: 'EZiL AI', placeHolder: 'Credits, effective limits and recent Gateway usage' });
        if (selection && blocked.includes(selection)) await this.ui.commands.executeCommand('workbench.action.chat.open');
    }

    dispose(): void {
        this.disposed = true;
        clearInterval(this.timer);
        this.request?.abort();
        this.item.dispose();
    }
}
