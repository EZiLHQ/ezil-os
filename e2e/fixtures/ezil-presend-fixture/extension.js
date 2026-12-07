// EZiL QA fixture, NOT a product extension and never a build input (README.md). On its one command it asks the real
// EZiL Models provider for one GPT-6.1 Sol request whose only message is empty. The Responses builder refuses that
// before anything is sent or charged (local_request_empty), so the real chain runs: ezil-models failure record ->
// `_ezil.appFailure` -> workbench -> diagnostic bridge -> shell -> telemetry `ai_presend_failed` -> incident scanner.
// Bounded: activated only by its command, a modal confirmation, at most one request per window, no retry, no storage,
// no telemetry of its own. Contract: extensions/ezil-models/tests/app-failure-transport.test.ts "presend QA fixture".
'use strict';
const vscode = require('vscode');

/** Labelled fixture input, not a workbench id: ezil-models records it as the failure's vscodeRequestId. */
const FIXTURE_REQUEST_ID = 'f1f1f1f1-0000-4000-8000-0000000000a1';
const SOL = /(^|\/)gpt-6\.1-sol$/;

function activate (context) {
    const output = vscode.window.createOutputChannel('EZiL QA presend fixture');
    let used = false;
    const line = text => output.appendLine(`${new Date().toISOString()} ${text}`);
    context.subscriptions.push(output, vscode.commands.registerCommand('ezilQa.inducePresendFailure', async () => {
        output.show(true);
        if (used) { line('ALREADY RAN in this window: nothing sent. Reload the window to run again.'); return; }
        const models = (await vscode.lm.selectChatModels({ vendor: 'ezil' })).filter(model => SOL.test(model.id));
        if (models.length !== 1) { line(`ABORT: expected exactly one EZiL GPT-6.1 Sol model, found ${models.length}. Nothing sent.`); return; }
        const [model] = models;
        const go = await vscode.window.showWarningMessage(`EZiL QA fixture: ask ${model.id} for one EMPTY request. EZiL refuses it before `
            + 'sending, nothing is charged, and one operator alert is queued on this deployment.', { modal: true }, 'Induce once');
        if (go !== 'Induce once') { line('Cancelled: nothing sent.'); return; }
        used = true;
        const cancel = new vscode.CancellationTokenSource();
        line(`START model=${model.id} fixtureRequestId=${FIXTURE_REQUEST_ID}`);
        try {
            const response = await model.sendRequest([vscode.LanguageModelChatMessage.User('')],
                { modelOptions: { _capturingTokenCorrelationId: FIXTURE_REQUEST_ID } }, cancel.token);
            for await (const _ of response.text) {
                cancel.cancel();
                line('UNEXPECTED: the request was answered, so it was sent. Stop and report; do not run again.');
                return;
            }
            line('UNEXPECTED: no answer and no refusal. Stop and report.');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            line(/Nothing was sent or charged/.test(message)
                ? 'REFUSED BEFORE SENDING (expected). Copy the matching JSON line from Output > EZiL Models (error_code, client_request_id).'
                : `REFUSED, but not by EZiL's pre-send refusal (consent declined or another error): ${message.slice(0, 200)}`);
        } finally { cancel.dispose(); }
    }));
}

module.exports = { activate, deactivate () {}, FIXTURE_REQUEST_ID };
