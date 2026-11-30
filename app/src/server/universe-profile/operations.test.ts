import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { CLOUDFLARE_WAKE_DISPATCHED } from '../agent-session/control-store';
import { editorAdmissionOf, MAX_RESULT_TEXT, NO_EDITOR_ANSWER, OPERATIONS, runOperation, type OperationDeps } from './operations';

const COMPUTER = '00000000-0000-4000-8000-0000000000c1';
const SESSION = '00000000-0000-4000-8000-0000000000s1'.replace('s', 'a');
const OPERATION = '00000000-0000-4000-8000-0000000000o1'.replace('o', 'b');
const KEY = '00000000-0000-4000-8000-0000000000k1'.replace('k', 'd');

function deps(answers: Record<string, unknown>, overrides: Partial<OperationDeps> = {}) {
    const call = vi.fn(async (procedure: string) => {
        const answer = answers[procedure];
        if (answer instanceof Error) throw answer;
        if (answer === undefined) throw Object.assign(new Error('unexpected'), { code: 'INTERNAL_SERVER_ERROR' });
        return typeof answer === 'function' ? (answer as () => unknown)() : answer;
    });
    const value: OperationDeps = {
        call, osOrigin: 'https://os-staging.ezil.work',
        browserOpen: vi.fn(async () => ({ status: 200, body: { ok: true, runId: KEY, finalUrl: 'https://universe-staging.ezil.work/builder/profile-builder', title: 'Profile', httpStatus: 200, elapsedMs: 10 } })),
        browserProfileOpen: vi.fn(async () => ({ status: 200, body: { ok: true, browserSessionId: 'a'.repeat(43), expiresAt: '2026-11-29T16:00:00.000Z', observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified' } })),
        browserObserve: vi.fn(async () => ({ status: 200, body: { ok: true, browserSessionId: 'a'.repeat(43), expiresAt: '2026-11-29T16:00:00.000Z', observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified' } })),
        ...overrides,
    };
    return { value, call };
}
const trpcError = (code: string) => Object.assign(new Error(code), { code });

describe('Universe profile operations', () => {
    it('lists exactly the agreed ops, and only those that change something require a key', () => {
        expect(Object.keys(OPERATIONS).sort()).toEqual(['browser.click', 'browser.navigate', 'browser.observe', 'browser.screenshot',
            'browser.type', 'computer.ensure', 'computer.start', 'computer.status', 'editor.chat.close', 'editor.chat.open',
            'editor.chat.result', 'editor.chat.send', 'editor.status']);
        expect(Object.entries(OPERATIONS).filter(([, spec]) => spec.mutating).map(([name]) => name).sort())
            .toEqual(['browser.click', 'browser.navigate', 'browser.type', 'computer.ensure', 'computer.start', 'editor.chat.close',
                'editor.chat.open', 'editor.chat.send']);
        expect(OPERATIONS['editor.chat.send'].input.safeParse({ sessionId: SESSION, text: 'x', path: '/api/trpc/x' }).success).toBe(false);
    });

    it('forwards only an explicit editor request to computer.start, beside (never inside) the procedure input', async () => {
        const { value, call } = deps({ 'computer.start': { computerId: COMPUTER, status: 'running', reason: null } });
        expect(await runOperation('computer.start', { computerId: COMPUTER }, KEY, value))
            .toEqual({ status: 200, body: { computerId: COMPUTER, status: 'running', reason: null } });
        expect(call).toHaveBeenLastCalledWith('computer.start', 'mutation', { computerId: COMPUTER, idempotencyKey: KEY });
        expect(await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, value))
            .toEqual({ status: 200, body: { computerId: COMPUTER, status: 'running', reason: null, editorAdmission: 'admitted' } });
        expect(call).toHaveBeenLastCalledWith('computer.start', 'mutation', { computerId: COMPUTER, idempotencyKey: KEY }, { forEditor: true });
        const input = OPERATIONS['computer.start'].input;
        expect(input.safeParse({ computerId: COMPUTER, forEditor: true }).success).toBe(true);
        for (const forEditor of [false, 'true', 1, null]) expect(input.safeParse({ computerId: COMPUTER, forEditor }).success).toBe(false);
    });

    it('reads an explicit editor start as admitted only from a finished admitted row, never from one in flight', async () => {
        const table: [string, string | null, 'admitted' | 'pending' | 'none'][] = [
            ['running', null, 'admitted'],
            ['starting', CLOUDFLARE_WAKE_DISPATCHED, 'admitted'],
            ['starting', null, 'pending'],
            ['starting', 'editor_admission_pending', 'pending'],
            ['starting', 'editor_runtime_upgrade_pending', 'pending'],
            ['failed', 'editor_runtime_upgrade_pending', 'pending'],
            ['running', 'editor_host_unsupported', 'none'],
            ['running', 'editor_owner_restart_required', 'none'],
            ['running', 'editor_admission_refused', 'none'],
            ['running', 'editor_admission_unavailable', 'none'],
            ['running', 'aws_static_editor_targets_only', 'none'],
            ['failed', 'editor_owner_restart_required', 'none'],
            ['failed', 'editor_default_computer_required', 'none'],
            ['failed', 'start_failed', 'none'],
            ['refused_allowance', 'billing_no_plan', 'none'],
        ];
        for (const [status, reason, expected] of table) expect([status, reason, editorAdmissionOf(status, reason)]).toEqual([status, reason, expected]);
        for (const [reason, kind] of [['editor_host_unsupported', 'await_computer_update'], ['editor_runtime_upgrade_pending', 'await_fresh_start'],
            ['editor_owner_restart_required', 'owner_stop_then_start']]) {
            const { value } = deps({ 'computer.start': { computerId: COMPUTER, status: 'running', reason } });
            expect((await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, value)).body).toMatchObject({ reason, nextAction: { kind } });
        }
    });

    it('ensures the default computer through getOrCreateDefault', async () => {
        const { value, call } = deps({ 'computer.getOrCreateDefault': { computer: { id: COMPUTER, name: 'Computer', userId: 'u' }, created: true } });
        expect(await runOperation('computer.ensure', {}, KEY, value)).toEqual({ status: 200, body: { computer: { id: COMPUTER, name: 'Computer' }, created: true } });
        expect(call).toHaveBeenCalledWith('computer.getOrCreateDefault', 'mutation', undefined);
    });

    it('reads status from ownership and the recorded stage only, never a probe', async () => {
        const { value, call } = deps({ 'computer.get': { id: COMPUTER, name: 'Computer' }, 'computer.progress': { stage: 'unavailable', percent: null } });
        expect(await runOperation('computer.status', { computerId: COMPUTER }, null, value))
            .toEqual({ status: 200, body: { computer: { id: COMPUTER, name: 'Computer' }, stage: 'unavailable' } });
        expect(call.mock.calls.map(([procedure]) => procedure)).toEqual(['computer.get', 'computer.progress']);
    });

    it('closes with agentSession.close and reports closed only on the editor\'s readback', async () => {
        const { value, call } = deps({ 'agentSession.close': { status: 'closed', reason: null } });
        expect(await runOperation('editor.chat.close', { sessionId: SESSION }, KEY, value)).toEqual({
            status: 200, body: { sessionId: SESSION, status: 'closed', closed: true, reason: null } });
        expect(call).toHaveBeenCalledWith('agentSession.close', 'mutation', { sessionId: SESSION, idempotencyKey: KEY });
        expect(call.mock.calls.some(([procedure]) => procedure === 'agentSession.cancel')).toBe(false);
        for (const [status, reason] of [['rejected', 'not_open'], ['busy', 'session_running'], ['disconnected', 'no_connected_editor'], ['uncertain', 'no_report_in_time']]) {
            const { value: other } = deps({ 'agentSession.close': { status, reason } });
            expect(await runOperation('editor.chat.close', { sessionId: SESSION }, KEY, other)).toMatchObject({ body: { closed: false, status, reason } });
        }
    });

    it('reports editor readiness only from the editor\'s own report, with the normal next click otherwise', async () => {
        const ready = deps({ 'agentSession.models': { catalog: 'available', observedAt: '2026-11-29T15:00:00.000Z', models: [] } });
        expect((await runOperation('editor.status', { computerId: COMPUTER }, null, ready.value)).body)
            .toMatchObject({ editor: 'connected', ready: true, nextAction: null });
        const idle = deps({ 'agentSession.models': { catalog: 'unavailable', observedAt: 'x', models: [],
            reason: 'No editor is connected on this computer, so EZiL OS cannot list the models this account may use.' } });
        expect((await runOperation('editor.status', { computerId: COMPUTER }, null, idle.value)).body).toMatchObject({
            editor: 'not_connected', ready: false, nextAction: { kind: 'open_code', setting: 'ezil.chatBridge.enabled', url: `https://os-staging.ezil.work/app/code?computer=${COMPUTER}` } });
        // A connected editor whose catalog is stale or attests no model: not ready, but reopening Code is not the fix.
        for (const reason of ['The editor on this computer has not reported its models recently, so EZiL OS cannot list them.',
            'The editor lists the models its picker offers, including ones configured for every account, and does not report which of them …']) {
            const connected = deps({ 'agentSession.models': { catalog: 'unavailable', reason, observedAt: 'x', models: [] } });
            expect((await runOperation('editor.status', { computerId: COMPUTER }, null, connected.value)).body)
                .toMatchObject({ editor: 'connected', ready: false, reason, nextAction: null });
        }
    });

    it('keys "not connected" on control-store\'s exact no-editor answer', () => {
        const source = readFileSync(new URL('../agent-session/control-store.ts', import.meta.url), 'utf8');
        expect(source).toContain(`const GAP_NO_EDITOR = '${NO_EDITOR_ANSWER},`);
        expect(source.indexOf('if (!info.live) return { ok: false, reason: GAP_NO_EDITOR }'))
            .toBeLessThan(source.indexOf('if (info.protocol !== 2) return { ok: false, reason: GAP_PROTOCOL }'));
    });

    it('returns only the result text of that send in that session', async () => {
        const long = 'z'.repeat(MAX_RESULT_TEXT + 5);
        const { value } = deps({
            'agentSession.operation': { id: OPERATION, sessionId: SESSION, kind: 'send', status: 'completed', replyText: long },
        });
        const result = await runOperation('editor.chat.result', { sessionId: SESSION, operationId: OPERATION }, null, value);
        expect(value.call).toHaveBeenCalledWith('agentSession.operation', 'query', { operationId: OPERATION, replyForSession: SESSION });
        expect(value.call).toHaveBeenCalledTimes(1);
        expect(result.body).toMatchObject({ status: 'completed', final: true });
        expect((result.body as { text: string }).text).toHaveLength(MAX_RESULT_TEXT);
        const wrong = deps({ 'agentSession.operation': { id: OPERATION, sessionId: KEY, kind: 'send', status: 'completed' } });
        await expect(runOperation('editor.chat.result', { sessionId: SESSION, operationId: OPERATION }, null, wrong.value)).rejects.toMatchObject({ status: 404 });
        const running = deps({ 'agentSession.operation': { id: OPERATION, sessionId: SESSION, kind: 'send', status: 'running' } });
        expect((await runOperation('editor.chat.result', { sessionId: SESSION, operationId: OPERATION }, null, running.value)).body)
            .toMatchObject({ final: false, text: null });
    });

    it('maps the procedures\' own refusals and never invents success', async () => {
        for (const [code, status, retryable] of [['NOT_FOUND', 404, false], ['CONFLICT', 409, false], ['BAD_REQUEST', 400, false],
            ['UNAUTHORIZED', 501, false], ['FORBIDDEN', 403, false], ['INTERNAL_SERVER_ERROR', 503, true], ['TIMEOUT', 503, true],
            ['UNPROCESSABLE_CONTENT', 500, false]] as const) {
            const { value } = deps({ 'agentSession.send': trpcError(code) });
            await expect(runOperation('editor.chat.send', { sessionId: SESSION, text: 'hi' }, KEY, value)).rejects.toMatchObject({ status, retryable });
        }
        const limit = deps({ 'computer.getOrCreateDefault': Object.assign(new Error('computer_limit_reached'), { code: 'FORBIDDEN' }) });
        await expect(runOperation('computer.ensure', {}, KEY, limit.value))
            .rejects.toMatchObject({ status: 403, code: 'refused', retryable: false, reason: 'computer_limit_reached' });
    });

    it('opens the fixed Profile Builder in the desktop tab and returns its scoped observation handle', async () => {
        const { value } = deps({});
        const url = 'https://universe-staging.ezil.work/builder/profile-builder';
        for (const target of [url, url + '/']) {
            expect(await runOperation('browser.navigate', { computerId: COMPUTER, url: target }, KEY, value))
                .toEqual({ status: 200, body: { status: 'opened', url, title: null, browserSessionId: 'a'.repeat(43),
                    expiresAt: '2026-11-29T16:00:00.000Z', observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified' } });
        }
        expect(value.browserProfileOpen).toHaveBeenCalledWith(COMPUTER, { action: { kind: 'open_profile_builder' }, requestId: KEY });
        expect(value.browserOpen).not.toHaveBeenCalled();
        const signIn = deps({}, { browserProfileOpen: async () => ({ status: 200, body: {
            ok: true, observed: 'interactive_sign_in_required', profileHeadingVisible: false, browserSessionId: 'b'.repeat(43),
            expiresAt: '2026-11-29T16:00:00.000Z', url: 'secret', title: 'private',
        } }) });
        expect((await runOperation('browser.navigate', { computerId: COMPUTER, url }, KEY, signIn.value)).body)
            .toMatchObject({ status: 'opened', url: null, title: null, observed: 'interactive_sign_in_required', universeIdentity: 'unverified' });
    });
    it('keeps other approved staging URLs isolated and refuses unapproved destinations', async () => {
        const { value } = deps({});
        for (const url of ['https://universe-staging.ezil.work/builder/profile-builder?q=x',
            'https://universe-staging.ezil.work/other', 'https://os-staging.ezil.work/']) {
            const out = await runOperation('browser.navigate', { computerId: COMPUTER, url }, KEY, value);
            expect(out.body).toMatchObject({ status: 'opened', mode: 'isolated', httpStatus: 200 });
            expect(out.body).not.toHaveProperty('browserSessionId');
            expect(value.browserOpen).toHaveBeenCalledWith(COMPUTER, { requestId: KEY, url, timeoutMs: 7_000 });
        }
        expect(value.browserProfileOpen).not.toHaveBeenCalled();
        const denied = deps({}, { browserOpen: async () => ({ status: 403, body: { ok: false, runId: KEY, error: 'destination_denied', stage: 'destination', retryable: false } }) });
        expect(await runOperation('browser.navigate', { computerId: COMPUTER, url: 'https://evil.example' }, KEY, denied.value))
            .toEqual({ status: 403, body: { error: { code: 'destination_denied', retryable: false } } });
        expect((await runOperation('browser.observe', { computerId: COMPUTER }, null, value)).body)
            .toMatchObject({ observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified' });
    });
    it('reads a retained Profile Builder handle through the private presenter while preserving detached Cloudflare observe', async () => {
        const { value } = deps({});
        const browserSessionId = 'a'.repeat(43);
        expect((await runOperation('browser.observe', { computerId: COMPUTER, browserSessionId }, null, value)).body)
            .toMatchObject({ observed: 'profile_builder', browserSessionId });
        expect(value.browserProfileOpen).toHaveBeenCalledWith(COMPUTER, { browserSessionId });
        expect(value.browserObserve).not.toHaveBeenCalled();
        await runOperation('browser.observe', { computerId: COMPUTER }, null, value);
        expect(value.browserObserve).toHaveBeenCalledWith(COMPUTER, {});
    });

    it('opens an owner-supplied public URL and binds the next navigation and read to the private tab', async () => {
        const browserSessionId = 'p'.repeat(43);
        const page = { observed: 'public_page', url: 'https://example.com/', title: 'Example Domain',
            text: 'Example text', browserSessionId, expiresAt: '2026-11-29T16:00:00.000Z',
            elements: [{ ref: 'e1', kind: 'link', label: 'More information' }] };
        const browserProfileOpen = vi.fn(async () => ({ status: 200, body: { ok: true, ...page } }));
        const { value } = deps({}, { browserProfileOpen });
        const first = { computerId: COMPUTER, url: 'http://iana.org/domains/reserved?view=brief' };
        expect(await runOperation('browser.navigate', first, KEY, value))
            .toEqual({ status: 200, body: { status: 'opened', ...page } });
        expect(browserProfileOpen).toHaveBeenLastCalledWith(COMPUTER, { action: { kind: 'open_public_url', url: first.url }, requestId: KEY });
        const next = { computerId: COMPUTER, url: 'https://example.com/', browserSessionId };
        await runOperation('browser.navigate', next, KEY, value);
        expect(browserProfileOpen).toHaveBeenLastCalledWith(COMPUTER, { action: { kind: 'open_public_url', url: next.url }, requestId: KEY, browserSessionId });
        expect(await runOperation('browser.observe', { computerId: COMPUTER, browserSessionId, publicPage: true }, null, value))
            .toEqual({ status: 200, body: page });
        expect(browserProfileOpen).toHaveBeenLastCalledWith(COMPUTER, { action: { kind: 'read_public_page' }, browserSessionId });
        expect(value.browserOpen).not.toHaveBeenCalled();
        expect(value.browserObserve).not.toHaveBeenCalled();
        expect(OPERATIONS['browser.observe'].input.safeParse({ computerId: COMPUTER, publicPage: true }).success).toBe(false);
        expect(OPERATIONS['browser.navigate'].input.safeParse({ ...next, url: 'https://os-staging.ezil.work/' }).success).toBe(false);
    });

    it('clicks and types only on the retained public tab by ref and returns the rotated page with its elements', async () => {
        const browserSessionId = 'p'.repeat(43);
        const page = { observed: 'public_page', url: 'https://example.com/search', title: 'Results', text: 'Visible results',
            browserSessionId: 'r'.repeat(43), expiresAt: '2026-11-29T16:00:00.000Z',
            elements: [{ ref: 'e1', kind: 'link', label: 'Back home' }, { ref: 'e2', kind: 'text_input', label: 'Search docs' }] };
        const browserProfileOpen = vi.fn(async () => ({ status: 200, body: { ok: true, ...page } }));
        const { value } = deps({}, { browserProfileOpen });
        expect(await runOperation('browser.click', { computerId: COMPUTER, browserSessionId, ref: 'e1' }, KEY, value))
            .toEqual({ status: 200, body: { status: 'opened', ...page } });
        expect(browserProfileOpen).toHaveBeenLastCalledWith(COMPUTER, {
            action: { kind: 'click_public_element', ref: 'e1' }, requestId: KEY, browserSessionId });
        expect(await runOperation('browser.type', { computerId: COMPUTER, browserSessionId, ref: 'e2', text: 'docs search' }, KEY, value))
            .toEqual({ status: 200, body: { status: 'opened', ...page } });
        expect(browserProfileOpen).toHaveBeenLastCalledWith(COMPUTER, {
            action: { kind: 'type_public_element', ref: 'e2', text: 'docs search' }, requestId: KEY, browserSessionId });
        expect(value.browserOpen).not.toHaveBeenCalled();
        expect(value.browserObserve).not.toHaveBeenCalled();
        for (const [code, status] of [['browser_element_unavailable', 409], ['browser_action_unavailable', 409],
            ['browser_session_stale', 409], ['browser_action_uncertain', 503], ['browser_page_unavailable', 404]] as const) {
            const refused = deps({}, { browserProfileOpen: async () => ({ status, body: { ok: false, error: code } }) });
            expect(await runOperation('browser.click', { computerId: COMPUTER, browserSessionId, ref: 'e9' }, KEY, refused.value))
                .toEqual({ status, body: { error: { code, retryable: false } } });
        }
    });

    it('shows the retained public tab as one masked image without page text and keeps the handle', async () => {
        const browserSessionId = 'p'.repeat(43);
        const shot = { observed: 'public_page', url: 'https://example.com/', title: 'Example Domain', browserSessionId,
            expiresAt: '2026-11-29T16:00:00.000Z', image: { mime: 'image/jpeg', data: '/9j/2Q==' } };
        const browserProfileOpen = vi.fn(async () => ({ status: 200, body: { ok: true, ...shot } }));
        const { value } = deps({}, { browserProfileOpen });
        expect(await runOperation('browser.screenshot', { computerId: COMPUTER, browserSessionId }, null, value))
            .toEqual({ status: 200, body: shot });
        expect(browserProfileOpen).toHaveBeenCalledWith(COMPUTER, { action: { kind: 'capture_public_page' }, browserSessionId });
        const unavailable = deps({}, { browserProfileOpen: async () => ({ status: 503, body: { ok: false, error: 'browser_unavailable' } }) });
        expect(await runOperation('browser.screenshot', { computerId: COMPUTER, browserSessionId }, null, unavailable.value))
            .toEqual({ status: 503, body: { error: { code: 'browser_unavailable', retryable: false } } });
    });

    it('takes only strict public tab element inputs', () => {
        const browserSessionId = 'p'.repeat(43);
        const click = OPERATIONS['browser.click'].input;
        const type = OPERATIONS['browser.type'].input;
        const screenshot = OPERATIONS['browser.screenshot'].input;
        expect(click.safeParse({ computerId: COMPUTER, browserSessionId, ref: 'e16' }).success).toBe(true);
        expect(type.safeParse({ computerId: COMPUTER, browserSessionId, ref: 'e1', text: 'x'.repeat(80) }).success).toBe(true);
        expect(screenshot.safeParse({ computerId: COMPUTER, browserSessionId }).success).toBe(true);
        for (const input of [{ computerId: COMPUTER, ref: 'e1' }, { computerId: COMPUTER, browserSessionId, ref: 'e1', url: 'https://example.com/' },
            ...['e0', 'e17', 'e01', 'a'.repeat(22), '#search', 'button'].map(ref => ({ computerId: COMPUTER, browserSessionId, ref })),
            { computerId: COMPUTER, browserSessionId, ref: 'e1', text: 'x' }]) {
            expect(click.safeParse(input).success, JSON.stringify(input)).toBe(false);
        }
        for (const text of ['', 'x'.repeat(81), 'line\nbreak', '<script>', 'a/b', undefined]) {
            expect(type.safeParse({ computerId: COMPUTER, browserSessionId, ref: 'e1', text }).success).toBe(false);
        }
        for (const input of [{ computerId: COMPUTER }, { computerId: COMPUTER, browserSessionId, ref: 'e1' },
            { computerId: COMPUTER, browserSessionId, fullPage: true }]) expect(screenshot.safeParse(input).success).toBe(false);
    });

    it.each(['http://localhost/', 'https://127.0.0.1/', 'http://169.254.169.254/', 'http://[::1]/',
        'https://foo.internal/', 'https://api.ezil.work/', 'https://example.com:8443/', 'https://@example.com/',
        'file:///etc/passwd', 'https://user:pass@example.com/'])('refuses %s before calling a receiver', async url => {
        const { value } = deps({});
        expect(await runOperation('browser.navigate', { computerId: COMPUTER, url }, KEY, value))
            .toEqual({ status: 403, body: { error: { code: 'destination_denied', retryable: false } } });
        expect(value.browserOpen).not.toHaveBeenCalled();
        expect(value.browserProfileOpen).not.toHaveBeenCalled();
    });

});
