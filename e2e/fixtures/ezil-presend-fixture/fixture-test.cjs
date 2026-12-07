// node --test e2e/fixtures/ezil-presend-fixture/fixture-test.cjs — the fixture against a fake `vscode`, no network.
// The provider side of the same input is pinned by extensions/ezil-models/tests/app-failure-transport.test.ts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function harness ({ models = ['ezil/gpt-6.1-sol', 'ezil/qwen3-coder-next'], confirm = 'Induce once', reply } = {}) {
    const commands = new Map(), lines = [], requests = [], tokens = [];
    const fake = {
        window: {
            createOutputChannel: () => ({ appendLine: line => lines.push(line), show () {}, dispose () {} }),
            showWarningMessage: async (_message, options, ...items) => { assert.equal(options.modal, true); return items.includes(confirm) ? confirm : undefined; },
        },
        commands: { registerCommand: (id, run) => { commands.set(id, run); return { dispose () {} }; } },
        lm: { selectChatModels: async selector => { assert.deepEqual(selector, { vendor: 'ezil' });
            return models.map(id => ({ id, sendRequest: async (messages, options, token) => { requests.push({ id, messages, options }); tokens.push(token);
                return reply ? reply(token) : Promise.reject(new Error('EZiL Models: this request has no conversation to send. Nothing was sent or charged.')); } })); } },
        LanguageModelChatMessage: { User: content => ({ role: 'user', content }) },
        CancellationTokenSource: class { constructor () { this.token = { isCancellationRequested: false }; } cancel () { this.token.isCancellationRequested = true; } dispose () {} },
    };
    const load = Module._load;
    Module._load = function (request, ...rest) { return request === 'vscode' ? fake : load.call(this, request, ...rest); };
    const path = require.resolve('./extension.js');
    delete require.cache[path];
    const fixture = require('./extension.js');
    Module._load = load;
    const context = { subscriptions: [] };
    fixture.activate(context);
    return { fixture, commands, lines, requests, tokens, run: () => commands.get('ezilQa.inducePresendFailure')() };
}

test('activation registers the one command and does nothing else', () => {
    const h = harness();
    assert.deepEqual([...h.commands.keys()], ['ezilQa.inducePresendFailure']);
    assert.equal(h.requests.length, 0); assert.equal(h.lines.length, 0);
});

test('one confirmed run sends exactly one empty Sol request with the labelled fixture id, then never again', async () => {
    const h = harness();
    await h.run();
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0], { id: 'ezil/gpt-6.1-sol', messages: [{ role: 'user', content: '' }],
        options: { modelOptions: { _capturingTokenCorrelationId: h.fixture.FIXTURE_REQUEST_ID } } });
    assert.match(h.fixture.FIXTURE_REQUEST_ID, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.ok(h.lines.some(line => line.includes('REFUSED BEFORE SENDING (expected)')));
    await h.run();
    assert.equal(h.requests.length, 1, 'at most one request per window');
    assert.ok(h.lines.at(-1).includes('ALREADY RAN'));
});

test('no request unless exactly one Sol model is offered and the modal is confirmed', async () => {
    for (const models of [[], ['ezil/qwen3-coder-next'], ['ezil/gpt-6.1-sol', 'other/gpt-6.1-sol'], ['ezil/gpt-6.1-sol-mini']]) {
        const h = harness({ models });
        await h.run();
        assert.equal(h.requests.length, 0, JSON.stringify(models)); assert.match(h.lines.at(-1), /ABORT/);
    }
    const declined = harness({ confirm: 'Something else' });
    await declined.run(); assert.equal(declined.requests.length, 0); assert.match(declined.lines.at(-1), /Cancelled/);
    await declined.run(); assert.equal(declined.requests.length, 0, 'a declined run can be retried, still sending nothing until confirmed');
});

test('an answered request is cancelled at its first part and reported as unexpected; another refusal is named as such', async () => {
    const answered = harness({ reply: async () => ({ text: (async function * () { yield 'a'; yield 'b'; })() }) });
    await answered.run();
    assert.equal(answered.tokens[0].isCancellationRequested, true);
    assert.match(answered.lines.at(-1), /UNEXPECTED: the request was answered/);
    const declined = harness({ reply: async () => { throw new Error('Language model access was not granted.'); } });
    await declined.run();
    assert.match(declined.lines.at(-1), /not by EZiL's pre-send refusal/);
});
