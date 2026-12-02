import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { CLOUDFLARE_WAKE_DISPATCHED } from '../agent-session/control-store';
import { editorAdmissionOf, MAX_RESULT_TEXT, NO_EDITOR_ANSWER, OPERATIONS, runOperation, type OperationDeps } from './operations';

const COMPUTER = '00000000-0000-4000-8000-0000000000c1';
const SESSION = '00000000-0000-4000-8000-0000000000s1'.replace('s', 'a');
const OPERATION = '00000000-0000-4000-8000-0000000000o1'.replace('o', 'b');
const KEY = '00000000-0000-4000-8000-0000000000k1'.replace('k', 'd');
const NOW = '2026-12-01T22:00:00.000Z';
/** The model object of a chat answer that neither asked for nor learned a model. */
const NO_MODEL = { requested: null, actual: null, requestedLabel: null, actualLabel: null, engine: null };

function deps(answers: Record<string, unknown>, overrides: Partial<OperationDeps> = {}) {
    const call = vi.fn(async (procedure: string) => {
        const answer = answers[procedure];
        if (answer instanceof Error) throw answer;
        if (answer === undefined) throw Object.assign(new Error('unexpected'), { code: 'INTERNAL_SERVER_ERROR' });
        return typeof answer === 'function' ? (answer as () => unknown)() : answer;
    });
    const value: OperationDeps = {
        call, osOrigin: 'https://os-staging.ezil.work', now: () => new Date(NOW),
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
            'browser.type', 'computer.ensure', 'computer.start', 'computer.status', 'editor.chat.close', 'editor.chat.configure',
            'editor.chat.open', 'editor.chat.result', 'editor.chat.send', 'editor.status']);
        expect(Object.entries(OPERATIONS).filter(([, spec]) => spec.mutating).map(([name]) => name).sort())
            .toEqual(['browser.click', 'browser.navigate', 'browser.type', 'computer.ensure', 'computer.start', 'editor.chat.close',
                'editor.chat.configure', 'editor.chat.open', 'editor.chat.send']);
        expect(OPERATIONS['editor.chat.send'].input.safeParse({ sessionId: SESSION, text: 'x', path: '/api/trpc/x' }).success).toBe(false);
    });

    it('forwards only an explicit editor request to computer.start, beside (never inside) the procedure input', async () => {
        const { value, call } = deps({ 'computer.start': { computerId: COMPUTER, status: 'running', reason: null } });
        expect(await runOperation('computer.start', { computerId: COMPUTER }, KEY, value))
            .toEqual({ status: 200, body: { computerId: COMPUTER, status: 'running', reason: null, statusAt: NOW } });
        expect(call).toHaveBeenLastCalledWith('computer.start', 'mutation', { computerId: COMPUTER, idempotencyKey: KEY });
        expect(await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, value))
            .toEqual({ status: 200, body: { computerId: COMPUTER, status: 'running', reason: null, editorAdmission: 'admitted', statusAt: NOW } });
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
        // The answer path masks the Cloudflare wake reason; its flag, not the reply's reason, decides the admission.
        for (const [row, expected] of [[{ status: 'starting', reason: null, wakeDispatched: true }, 'admitted'],
            [{ status: 'starting', reason: null }, 'pending']] as const) {
            const { value } = deps({ 'computer.start': { computerId: COMPUTER, ...row } });
            expect((await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, value)).body)
                .toEqual({ computerId: COMPUTER, status: 'starting', reason: null, editorAdmission: expected, statusAt: NOW });
        }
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

    it('projects only the latest known, stamped opening milestone from the owned progress read', async () => {
        const { value, call } = deps({ 'computer.get': { id: COMPUTER, name: 'Computer' }, 'computer.progress': {
            stage: 'mounting', operation: 'opening', milestones: [
                { key: 'files_attached', at: NOW }, { key: 'requested', at: NOW },
                { key: 'desktop_ready', at: null }, { key: 'provider_private_message', at: NOW },
            ], expectedSeconds: 240, hardware: { instanceType: 'private-type' },
        } });
        expect((await runOperation('computer.status', { computerId: COMPUTER }, null, value)).body).toEqual({
            computer: { id: COMPUTER, name: 'Computer' }, stage: 'mounting', progress: { openingMilestone: 'files_attached' },
        });
        expect(call.mock.calls.map(([procedure]) => procedure)).toEqual(['computer.get', 'computer.progress']);
    });

    it('forwards measured transfer bytes only while the owner progress reports a valid transfer fraction', async () => {
        for (const [raw, expected] of [
            [{ operation: 'migration', bytes: { transferred: 5, total: 20 }, percent: 25 }, { transfer: { bytesTransferred: 5, bytesTotal: 20 } }],
            [{ operation: 'moving', bytes: { transferred: 0, total: 20 }, percent: 0 }, { transfer: { bytesTransferred: 0, bytesTotal: 20 } }],
            [{ operation: 'opening', bytes: { transferred: 5, total: 20 }, percent: 25 }, undefined],
            [{ operation: 'migration', bytes: { transferred: 0, total: 0 }, percent: null }, undefined],
            [{ operation: 'migration', bytes: { transferred: 22, total: 20 }, percent: 100 }, undefined],
            [{ operation: 'migration', bytes: { transferred: 5, total: 20 }, percent: 85 }, undefined],
            [{ operation: 'moving', bytes: { transferred: 5, total: 20 }, percent: null }, undefined],
            [{ operation: 'migration', bytes: { transferred: 5, total: 20 }, percent: 25, paused: true }, undefined],
            [{ operation: 'opening', milestones: [{ key: 'requested', at: NOW }], needsOperator: true }, undefined],
        ] as const) {
            const { value } = deps({ 'computer.get': { id: COMPUTER, name: 'Computer' }, 'computer.progress': { stage: 'recorded', ...raw } });
            const result = await runOperation('computer.status', { computerId: COMPUTER }, null, value);
            expect(result.body).toEqual({ computer: { id: COMPUTER, name: 'Computer' }, stage: 'recorded', ...(expected && { progress: expected }) });
        }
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

describe('AI credential hooks (the route renews the builder\'s own computer\'s credential)', () => {
    const hooks = () => ({
        afterEditorStart: vi.fn((_computerId: string) => undefined),
        afterEditorStatus: vi.fn((_computerId: string, _ready: boolean) => undefined),
        afterChatOpen: vi.fn((_computerId: string) => undefined),
        beforeSend: vi.fn(async (_sessionId: string): Promise<void> => undefined),
        afterChatResult: vi.fn((_sessionId: string) => undefined),
    });
    const HOOKS = ['afterEditorStart', 'afterEditorStatus', 'afterChatOpen', 'beforeSend', 'afterChatResult'] as const;
    const sendAnswer = { 'agentSession.send': { id: OPERATION, status: 'queued', reason: null } };
    const sendInput = { sessionId: SESSION, text: 'hi' };

    it('editor.chat.send awaits beforeSend(sessionId) before dispatching the send', async () => {
        const aiCredential = hooks();
        let release!: () => void;
        aiCredential.beforeSend.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
        const { value, call } = deps(sendAnswer, { aiCredential });
        const sending = runOperation('editor.chat.send', sendInput, KEY, value);
        await vi.waitFor(() => expect(aiCredential.beforeSend).toHaveBeenCalledExactlyOnceWith(SESSION));
        // Still renewing: nothing is dispatched yet (the route, not this op, bounds the wait).
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(call).not.toHaveBeenCalled();
        release();
        expect(await sending).toEqual({ status: 200, body: { operationId: OPERATION, status: 'queued', reason: null, model: NO_MODEL, statusAt: NOW } });
        expect(aiCredential.beforeSend.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[0]!);
        expect(call).toHaveBeenCalledExactlyOnceWith('agentSession.send', 'mutation', { sessionId: SESSION, text: 'hi', idempotencyKey: KEY });
    });

    it('a beforeSend that rejects or throws synchronously changes neither the reply nor the error mapping', async () => {
        const plain = await runOperation('editor.chat.send', sendInput, KEY, deps(sendAnswer).value);
        for (const failing of [async () => { throw new Error('renewal failed'); }, () => { throw new Error('sync'); }]) {
            const aiCredential = { ...hooks(), beforeSend: vi.fn(failing as (sessionId: string) => Promise<void>) };
            expect(await runOperation('editor.chat.send', sendInput, KEY, deps(sendAnswer, { aiCredential }).value)).toEqual(plain);
            for (const [code, status] of [['NOT_FOUND', 404], ['CONFLICT', 409], ['INTERNAL_SERVER_ERROR', 503]] as const) {
                const refused = deps({ 'agentSession.send': trpcError(code) }, { aiCredential });
                await expect(runOperation('editor.chat.send', sendInput, KEY, refused.value)).rejects.toMatchObject({ status });
            }
        }
    });

    it('an explicit editor start that is running or starting tells afterEditorStart its row\'s computer, once, after the call', async () => {
        for (const status of ['running', 'starting']) {
            const aiCredential = hooks();
            const { value, call } = deps({ 'computer.start': { computerId: COMPUTER, status, reason: null } }, { aiCredential });
            await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, value);
            expect(aiCredential.afterEditorStart).toHaveBeenCalledExactlyOnceWith(COMPUTER);
            expect(call.mock.invocationCallOrder[0]).toBeLessThan(aiCredential.afterEditorStart.mock.invocationCallOrder[0]!);
        }
        const cases: [Record<string, unknown>, Record<string, unknown>][] = [
            [{ 'computer.start': { computerId: COMPUTER, status: 'failed', reason: 'editor_default_computer_required' } }, { computerId: COMPUTER, forEditor: true }],
            [{ 'computer.start': { computerId: COMPUTER, status: 'stopped', reason: null } }, { computerId: COMPUTER, forEditor: true }],
            [{ 'computer.start': trpcError('NOT_FOUND') }, { computerId: COMPUTER, forEditor: true }],
            [{ 'computer.start': { computerId: COMPUTER, status: 'running', reason: null } }, { computerId: COMPUTER }],
        ];
        for (const [answers, input] of cases) {
            const aiCredential = hooks();
            await runOperation('computer.start', input, KEY, deps(answers, { aiCredential }).value).catch(() => undefined);
            expect(aiCredential.afterEditorStart).not.toHaveBeenCalled();
        }
        const answers = { 'computer.start': { computerId: COMPUTER, status: 'running', reason: null } };
        const throwing = { ...hooks(), afterEditorStart: vi.fn(() => { throw new Error('hook'); }) };
        expect(await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, deps(answers, { aiCredential: throwing }).value))
            .toEqual(await runOperation('computer.start', { computerId: COMPUTER, forEditor: true }, KEY, deps(answers).value));
    });

    it('editor.status tells afterEditorStatus(computerId, ready) only for a connected editor, after agentSession.models', async () => {
        const stale = 'The editor on this computer has not reported its models recently, so EZiL OS cannot list them.';
        for (const [catalog, ready] of [[{ catalog: 'available', observedAt: 'x', models: [] }, true],
            [{ catalog: 'unavailable', reason: stale, observedAt: 'x', models: [] }, false]] as const) {
            const aiCredential = hooks();
            const { value, call } = deps({ 'agentSession.models': catalog }, { aiCredential });
            const reply = await runOperation('editor.status', { computerId: COMPUTER }, null, value);
            expect(aiCredential.afterEditorStatus).toHaveBeenCalledExactlyOnceWith(COMPUTER, ready);
            expect(call.mock.invocationCallOrder[0]).toBeLessThan(aiCredential.afterEditorStatus.mock.invocationCallOrder[0]!);
            expect(reply).toEqual(await runOperation('editor.status', { computerId: COMPUTER }, null, deps({ 'agentSession.models': catalog }).value));
        }
        const none = hooks();
        await runOperation('editor.status', { computerId: COMPUTER }, null, deps({ 'agentSession.models': { catalog: 'unavailable', observedAt: 'x', models: [],
            reason: `${NO_EDITOR_ANSWER}, so EZiL OS cannot list the models this account may use.` } }, { aiCredential: none }).value);
        await expect(runOperation('editor.status', { computerId: COMPUTER }, null,
            deps({ 'agentSession.models': trpcError('NOT_FOUND') }, { aiCredential: none }).value)).rejects.toMatchObject({ status: 404 });
        expect(none.afterEditorStatus).not.toHaveBeenCalled();
        const throwing = { ...hooks(), afterEditorStatus: vi.fn(() => { throw new Error('hook'); }) };
        const catalog = { 'agentSession.models': { catalog: 'available', observedAt: 'x', models: [] } };
        expect(await runOperation('editor.status', { computerId: COMPUTER }, null, deps(catalog, { aiCredential: throwing }).value))
            .toEqual(await runOperation('editor.status', { computerId: COMPUTER }, null, deps(catalog).value));
    });

    it('no other op calls a hook, and each reply is the same with or without them', async () => {
        const answers = {
            'computer.getOrCreateDefault': { computer: { id: COMPUTER, name: 'Computer' }, created: false },
            'computer.get': { id: COMPUTER, name: 'Computer' }, 'computer.progress': { stage: 'unavailable' },
            'agentSession.create': { sessionId: SESSION, status: 'open', reason: null, expiresAt: null },
            'agentSession.operation': { id: OPERATION, sessionId: SESSION, kind: 'send', status: 'completed', replyText: 'done' },
            'agentSession.close': { status: 'closed', reason: null },
            'agentSession.configure': { id: KEY, kind: 'configure', status: 'uncertain', reason: 'in_progress', sessionId: SESSION, computerId: COMPUTER,
                expiresAt: null, requested: { model: 'm', effort: null }, effective: null },
            'agentSession.models': { catalog: 'unavailable', observedAt: NOW, models: [], reason: 'x' },
        };
        const browserSessionId = 'p'.repeat(43);
        const ops: [Parameters<typeof runOperation>[0], Record<string, unknown>, string | null][] = [
            ['computer.ensure', {}, KEY], ['computer.status', { computerId: COMPUTER }, null], ['editor.chat.open', { computerId: COMPUTER }, KEY],
            ['editor.chat.result', { sessionId: SESSION, operationId: OPERATION }, null], ['editor.chat.close', { sessionId: SESSION }, KEY],
            ['editor.chat.configure', { sessionId: SESSION, model: 'm' }, KEY],
            ['browser.navigate', { computerId: COMPUTER, url: 'https://universe-staging.ezil.work/builder/profile-builder' }, KEY],
            ['browser.observe', { computerId: COMPUTER }, null], ['browser.click', { computerId: COMPUTER, browserSessionId, ref: 'e1' }, KEY],
            ['browser.type', { computerId: COMPUTER, browserSessionId, ref: 'e1', text: 'x' }, KEY],
            ['browser.screenshot', { computerId: COMPUTER, browserSessionId }, null],
        ];
        for (const [op, input, key] of ops) {
            const aiCredential = hooks();
            const hooked = await runOperation(op, input, key, deps(answers, { aiCredential }).value);
            expect(JSON.stringify(hooked), op).toBe(JSON.stringify(await runOperation(op, input, key, deps(answers).value)));
            for (const hook of HOOKS) expect(aiCredential[hook], `${op} ${hook}`).not.toHaveBeenCalled();
        }
    });

    it('editor.chat.open tells afterChatOpen(computerId) for a chat the editor accepted or applied, after agentSession.create', async () => {
        for (const status of ['accepted', 'applied']) {
            const aiCredential = hooks();
            const answers = { 'agentSession.create': { sessionId: SESSION, status, reason: null, expiresAt: null } };
            const { value, call } = deps(answers, { aiCredential });
            const reply = await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, value);
            expect(aiCredential.afterChatOpen).toHaveBeenCalledExactlyOnceWith(COMPUTER);
            expect(call.mock.invocationCallOrder[0]).toBeLessThan(aiCredential.afterChatOpen.mock.invocationCallOrder[0]!);
            expect(reply).toEqual(await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, deps(answers).value));
            for (const hook of HOOKS.filter(h => h !== 'afterChatOpen')) expect(aiCredential[hook]).not.toHaveBeenCalled();
        }
        // No editor took it, or the computer is not the builder's own: nothing to renew.
        for (const answer of [...['disconnected', 'rejected', 'failed', 'expired', 'uncertain'].map(status => ({ sessionId: null, status, reason: 'x', expiresAt: null })),
            trpcError('NOT_FOUND')]) {
            const aiCredential = hooks();
            await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, deps({ 'agentSession.create': answer }, { aiCredential }).value).catch(() => undefined);
            expect(aiCredential.afterChatOpen).not.toHaveBeenCalled();
        }
        const answers = { 'agentSession.create': { sessionId: SESSION, status: 'accepted', reason: null, expiresAt: null } };
        const throwing = { ...hooks(), afterChatOpen: vi.fn(() => { throw new Error('hook'); }) };
        expect(await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, deps(answers, { aiCredential: throwing }).value))
            .toEqual(await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, deps(answers).value));
    });

    it('editor.chat.result tells afterChatResult(sessionId) only for a non-final send of that session, after agentSession.operation', async () => {
        const input = { sessionId: SESSION, operationId: OPERATION };
        const answer = (status: string, extra: Record<string, unknown> = {}) =>
            ({ 'agentSession.operation': { id: OPERATION, sessionId: SESSION, kind: 'send', status, replyText: null, ...extra } });
        for (const status of ['queued', 'queued_disconnected', 'accepted', 'running', 'cancel_requested']) {
            const aiCredential = hooks();
            const { value, call } = deps(answer(status), { aiCredential });
            const reply = await runOperation('editor.chat.result', input, null, value);
            expect(aiCredential.afterChatResult).toHaveBeenCalledExactlyOnceWith(SESSION);
            expect(call.mock.invocationCallOrder[0]).toBeLessThan(aiCredential.afterChatResult.mock.invocationCallOrder[0]!);
            expect(reply).toEqual(await runOperation('editor.chat.result', input, null, deps(answer(status)).value));
        }
        const answers: Record<string, unknown>[] = [
            ...['completed', 'finished_unverified', 'failed', 'rejected', 'refused_allowance', 'expired', 'cancelled', 'uncertain'].map(status => answer(status)),
            // Another session's operation, or a cancel: the op's own not_found.
            answer('running', { sessionId: '00000000-0000-4000-8000-0000000000e1' }), answer('running', { kind: 'cancel' }),
            { 'agentSession.operation': trpcError('NOT_FOUND') },
        ];
        for (const answered of answers) {
            const aiCredential = hooks();
            await runOperation('editor.chat.result', input, null, deps(answered, { aiCredential }).value).catch(() => undefined);
            expect(aiCredential.afterChatResult, JSON.stringify(answered)).not.toHaveBeenCalled();
        }
        const throwing = { ...hooks(), afterChatResult: vi.fn(() => { throw new Error('hook'); }) };
        expect(await runOperation('editor.chat.result', input, null, deps(answer('running'), { aiCredential: throwing }).value))
            .toEqual(await runOperation('editor.chat.result', input, null, deps(answer('running')).value));
    });
});

describe('The requested Code model (Profile Assistant to Code: accepted only if offered, reported, never a silent fallback)', () => {
    const QWEN = 'ezil/qwen.qwen3-coder-next';
    const KIMI = 'ezil/us.moonshotai.kimi-k3';
    const CATALOG = { catalog: 'available', observedAt: NOW, models: [
        { id: QWEN, label: 'Qwen3 Coder Next', engine: 'ezil-chat', efforts: [], defaultEffort: null, configuredEffort: null },
        { id: KIMI, label: 'Kimi K3 (no streaming)', engine: 'ezil-chat', efforts: [], defaultEffort: null, configuredEffort: null },
    ] };
    const OFFERED = [{ id: QWEN, label: 'Qwen3 Coder Next', engine: 'ezil-chat' }, { id: KIMI, label: 'Kimi K3 (no streaming)', engine: 'ezil-chat' }];
    const UNAVAILABLE = { catalog: 'unavailable', observedAt: NOW, models: [], reason: 'The editor on this computer has not reported its models yet, so EZiL OS cannot list them.' };
    const qwen = { requested: QWEN, actual: QWEN, requestedLabel: 'Qwen3 Coder Next', actualLabel: 'Qwen3 Coder Next', engine: 'ezil-chat' };
    const created = (status: string, reason: string | null, effective: string | null) => ({ id: KEY, kind: 'create', status, reason,
        sessionId: status === 'applied' ? SESSION : null, computerId: COMPUTER, expiresAt: null,
        requested: { model: null, effort: null }, effective: status === 'applied' ? { model: effective, effort: null, observedAt: NOW, source: 'runtime' } : null });
    const settings = (model: string | null) => ({ sessionId: SESSION, computerId: COMPUTER, status: 'idle', bridge: 'connected',
        settings: model === null ? null : { model, effort: null, effortSupported: false, observedAt: NOW, source: 'runtime' } });
    const send = (selectedModelId?: string) => ({ id: OPERATION, sessionId: SESSION, kind: 'send', status: 'queued', ...(selectedModelId ? { selectedModelId } : {}) });
    const operation = (status: string, selectedModelId?: string) => ({ id: OPERATION, sessionId: SESSION, kind: 'send', status, replyText: 'hello',
        ...(selectedModelId ? { selectedModelId } : {}) });
    const session = { id: SESSION, computerId: COMPUTER };

    it('takes an optional catalog id on open, send and result, never free text', () => {
        for (const [op, base] of [['editor.chat.open', { computerId: COMPUTER }], ['editor.chat.send', { sessionId: SESSION, text: 'hi' }],
            ['editor.chat.result', { sessionId: SESSION, operationId: OPERATION }]] as const) {
            const input = OPERATIONS[op].input;
            expect(input.safeParse(base).success).toBe(true);
            expect(input.safeParse({ ...base, model: QWEN }).success).toBe(true);
            for (const model of ['', 'x'.repeat(257), 'a\nb', 'a‮b', 7, null]) expect(input.safeParse({ ...base, model }).success).toBe(false);
        }
    });

    it('opens with the requested model only through agentSession.create, which refuses one the editor does not offer', async () => {
        const { value, call } = deps({ 'agentSession.create': created('applied', 'ephemeral_until_first_send', QWEN), 'agentSession.models': CATALOG });
        expect(await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, value)).toEqual({ status: 200, body: {
            sessionId: SESSION, status: 'applied', reason: 'ephemeral_until_first_send', expiresAt: null, model: qwen } });
        expect(call).toHaveBeenCalledWith('agentSession.create', 'mutation', { computerId: COMPUTER, model: QWEN, idempotencyKey: KEY });
        // Accepted, not yet applied: nothing is known about the editor's model yet.
        const accepted = deps({ 'agentSession.create': created('accepted', null, null), 'agentSession.models': CATALOG });
        expect((await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, accepted.value)).body)
            .toMatchObject({ status: 'accepted', model: { ...qwen, actual: null, actualLabel: null, engine: null } });
        // No model asked: the editor's default, and the reply still says which model that is.
        const plain = deps({ 'agentSession.create': created('applied', null, KIMI), 'agentSession.models': CATALOG });
        expect((await runOperation('editor.chat.open', { computerId: COMPUTER }, KEY, plain.value)).body).toMatchObject({
            model: { requested: null, actual: KIMI, requestedLabel: null, actualLabel: 'Kimi K3 (no streaming)', engine: 'ezil-chat' } });
        expect(plain.call).toHaveBeenCalledWith('agentSession.create', 'mutation', { computerId: COMPUTER, idempotencyKey: KEY });
    });

    it('answers a model the editor does not offer with model_unavailable and the offered list, never a fallback chat', async () => {
        const aiCredential = { afterEditorStart: vi.fn(), afterEditorStatus: vi.fn(), afterChatOpen: vi.fn(), beforeSend: vi.fn(async () => undefined), afterChatResult: vi.fn() };
        const { value } = deps({ 'agentSession.create': created('rejected', 'model_not_offered', null), 'agentSession.models': CATALOG }, { aiCredential });
        expect(await runOperation('editor.chat.open', { computerId: COMPUTER, model: 'ezil/claude-code' }, KEY, value)).toEqual({ status: 409, body: {
            error: { code: 'model_unavailable', retryable: false, reason: 'model_not_offered', requested: 'ezil/claude-code', available: OFFERED } } });
        // The catalog is not in yet (or stale): a new key may succeed shortly; the list says nothing it cannot prove.
        const pending = deps({ 'agentSession.create': created('rejected', 'catalog_unavailable', null), 'agentSession.models': UNAVAILABLE }, { aiCredential });
        expect(await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, pending.value)).toEqual({ status: 409, body: {
            error: { code: 'model_unavailable', retryable: true, reason: 'catalog_unavailable', requested: QWEN, available: [] } } });
        // A failed catalog read never hides the refusal.
        const broken = deps({ 'agentSession.create': created('rejected', 'model_not_offered', null) }, { aiCredential });
        expect((await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, broken.value)).body)
            .toMatchObject({ error: { code: 'model_unavailable', available: [] } });
        expect(aiCredential.afterChatOpen).not.toHaveBeenCalled();
        // Any other answer is the create's own, as before.
        const other = deps({ 'agentSession.create': created('rejected', 'editor_controls_unsupported', null) });
        expect(await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, other.value)).toMatchObject({
            status: 200, body: { status: 'rejected', reason: 'editor_controls_unsupported', model: { requested: QWEN, actual: null } } });
    });

    it('never answers an applied chat on another (or an unreported) model as opened', async () => {
        for (const effective of [KIMI, null]) {
            const aiCredential = { afterEditorStart: vi.fn(), afterEditorStatus: vi.fn(), afterChatOpen: vi.fn(), beforeSend: vi.fn(async () => undefined), afterChatResult: vi.fn() };
            const { value } = deps({ 'agentSession.create': created('applied', null, effective), 'agentSession.models': CATALOG }, { aiCredential });
            expect(await runOperation('editor.chat.open', { computerId: COMPUTER, model: QWEN }, KEY, value)).toEqual({ status: 409, body: {
                error: { code: 'model_mismatch', retryable: false, requested: QWEN, actual: effective, sessionId: SESSION } } });
            expect(aiCredential.afterChatOpen).not.toHaveBeenCalled();
        }
    });

    it('sends only while the editor reports the requested model on that pane, and sends nothing otherwise', async () => {
        const { value, call } = deps({ 'agentSession.settings': settings(QWEN), 'agentSession.send': send(QWEN), 'agentSession.models': CATALOG });
        expect(await runOperation('editor.chat.send', { sessionId: SESSION, text: 'hi', model: QWEN }, KEY, value)).toEqual({ status: 200, body: {
            operationId: OPERATION, status: 'queued', reason: null, model: qwen, statusAt: NOW } });
        expect(call.mock.calls.map(([procedure]) => procedure)).toEqual(['agentSession.settings', 'agentSession.send', 'agentSession.models']);
        expect(call).toHaveBeenCalledWith('agentSession.send', 'mutation', { sessionId: SESSION, text: 'hi', idempotencyKey: KEY });
        for (const [current, code, retryable] of [[KIMI, 'model_mismatch', false], [null, 'model_unverified', true]] as const) {
            const beforeSend = vi.fn(async () => undefined);
            const refused = deps({ 'agentSession.settings': settings(current), 'agentSession.send': send(QWEN) },
                { aiCredential: { afterEditorStart: vi.fn(), afterEditorStatus: vi.fn(), afterChatOpen: vi.fn(), beforeSend, afterChatResult: vi.fn() } });
            expect(await runOperation('editor.chat.send', { sessionId: SESSION, text: 'hi', model: QWEN }, KEY, refused.value)).toEqual({ status: 409, body: {
                error: { code, retryable, requested: QWEN, actual: current } } });
            expect(refused.call.mock.calls.map(([procedure]) => procedure)).toEqual(['agentSession.settings']);
            expect(beforeSend).not.toHaveBeenCalled();
        }
        // Without a requested model nothing extra is read before the send; the editor's report is still returned.
        const plain = deps({ 'agentSession.send': send(KIMI), 'agentSession.get': session, 'agentSession.models': CATALOG });
        expect((await runOperation('editor.chat.send', { sessionId: SESSION, text: 'hi' }, KEY, plain.value)).body).toMatchObject({
            model: { requested: null, actual: KIMI, actualLabel: 'Kimi K3 (no streaming)', engine: 'ezil-chat' } });
        expect(plain.call.mock.calls[0]![0]).toBe('agentSession.send');
    });

    it('never shows a reply as the requested model\'s unless the editor reported that model for the send', async () => {
        const input = { sessionId: SESSION, operationId: OPERATION, model: QWEN };
        const matched = deps({ 'agentSession.operation': operation('completed', QWEN), 'agentSession.get': session, 'agentSession.models': CATALOG });
        expect(await runOperation('editor.chat.result', input, null, matched.value)).toEqual({ status: 200, body: {
            status: 'completed', final: true, reason: null, text: 'hello', model: qwen, statusAt: NOW } });
        for (const [status, selected, final] of [['completed', KIMI, true], ['running', KIMI, false], ['completed', undefined, true],
            ['finished_unverified', undefined, true], ['failed', undefined, true], ['cancelled', undefined, true]] as const) {
            const afterChatResult = vi.fn();
            const { value } = deps({ 'agentSession.operation': operation(status, selected), 'agentSession.get': session, 'agentSession.models': CATALOG },
                { aiCredential: { afterEditorStart: vi.fn(), afterEditorStatus: vi.fn(), afterChatOpen: vi.fn(), beforeSend: vi.fn(async () => undefined), afterChatResult } });
            expect(await runOperation('editor.chat.result', input, null, value)).toEqual({ status: 409, body: {
                error: { code: 'model_mismatch', retryable: false, requested: QWEN, actual: selected ?? null, status, final } } });
            expect(afterChatResult).not.toHaveBeenCalled();
        }
        // Not taken by the editor yet, or ended before it ran: no model to report, and the send's own status stands.
        for (const status of ['queued', 'accepted', 'expired', 'rejected']) {
            const { value } = deps({ 'agentSession.operation': operation(status), 'agentSession.get': session, 'agentSession.models': CATALOG });
            expect(await runOperation('editor.chat.result', input, null, value)).toMatchObject({ status: 200,
                body: { status, model: { requested: QWEN, actual: null, requestedLabel: 'Qwen3 Coder Next', actualLabel: null, engine: null } } });
        }
        // No model asked: the editor's report is returned as is, labelled from the catalog it attests now (null once it is not).
        const plain = deps({ 'agentSession.operation': operation('completed', KIMI), 'agentSession.get': session, 'agentSession.models': UNAVAILABLE });
        expect((await runOperation('editor.chat.result', { sessionId: SESSION, operationId: OPERATION }, null, plain.value)).body).toMatchObject({
            text: 'hello', model: { requested: null, actual: KIMI, requestedLabel: null, actualLabel: null, engine: null } });
    });

    describe('editor.chat.configure: a model selected on the same chat after its no-model open', () => {
        const configured = (status: string, reason: string | null, effective: string | null, withEffective = status === 'applied') => ({
            id: KEY, kind: 'configure', status, reason, sessionId: SESSION, computerId: COMPUTER, updatedAt: NOW, expiresAt: null,
            requested: { model: QWEN, effort: null },
            effective: withEffective ? { model: effective, effort: null, observedAt: NOW, source: 'runtime' } : null });
        const input = { sessionId: SESSION, model: QWEN };
        /** Only the configure and the catalog labels: never a settings read, close, create, cancel or send. */
        const onlyConfigure = (call: ReturnType<typeof deps>['call']) =>
            expect(call.mock.calls.map(([procedure]) => procedure).filter(p => p !== 'agentSession.configure' && p !== 'agentSession.models')).toEqual([]);

        it('takes exactly a session and a catalog id: no effort, key or free text', () => {
            const schema = OPERATIONS['editor.chat.configure'].input;
            expect(schema.safeParse(input).success).toBe(true);
            for (const bad of [{ sessionId: SESSION }, { model: QWEN }, { ...input, effort: 'high' }, { ...input, idempotencyKey: KEY },
                { ...input, computerId: COMPUTER }, { ...input, sessionId: 'not-a-uuid' }]) expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
            for (const model of ['', 'x'.repeat(257), 'a\nb', 'a‮b', 7, null]) expect(schema.safeParse({ ...input, model }).success).toBe(false);
        });

        it('applies only when the editor read back exactly the selected model on that session', async () => {
            const { value, call } = deps({ 'agentSession.configure': configured('applied', null, QWEN), 'agentSession.models': CATALOG });
            expect(await runOperation('editor.chat.configure', input, KEY, value)).toEqual({ status: 200, body: {
                sessionId: SESSION, status: 'applied', reason: null, model: qwen } });
            expect(call).toHaveBeenCalledWith('agentSession.configure', 'mutation', { sessionId: SESSION, model: QWEN, idempotencyKey: KEY });
            expect(call.mock.calls.map(([procedure]) => procedure)).toEqual(['agentSession.configure', 'agentSession.models']);
        });

        it('never answers an applied change on another (or an unreported) model as applied', async () => {
            // Both final for the key: an applied row never gains a read-back later, so neither is retryable.
            for (const [effective, code, retryable] of [[KIMI, 'model_mismatch', false], [null, 'model_unverified', false]] as const) {
                const { value, call } = deps({ 'agentSession.configure': configured('applied', null, effective), 'agentSession.models': CATALOG });
                expect(await runOperation('editor.chat.configure', input, KEY, value)).toEqual({ status: 409, body: {
                    error: { code, retryable, requested: QWEN, actual: effective, sessionId: SESSION } } });
                expect(call.mock.calls.map(([procedure]) => procedure)).toEqual(['agentSession.configure']);
            }
        });

        it('answers a model the editor does not attest with model_unavailable and the offered list', async () => {
            const { value } = deps({ 'agentSession.configure': configured('rejected', 'model_not_offered', null), 'agentSession.models': CATALOG });
            expect(await runOperation('editor.chat.configure', { sessionId: SESSION, model: 'ezil/claude-code' }, KEY, value)).toEqual({ status: 409, body: {
                error: { code: 'model_unavailable', retryable: false, reason: 'model_not_offered', requested: 'ezil/claude-code', available: OFFERED } } });
            const pending = deps({ 'agentSession.configure': configured('rejected', 'catalog_unavailable', null), 'agentSession.models': UNAVAILABLE });
            expect(await runOperation('editor.chat.configure', input, KEY, pending.value)).toEqual({ status: 409, body: {
                error: { code: 'model_unavailable', retryable: true, reason: 'catalog_unavailable', requested: QWEN, available: [] } } });
            const broken = deps({ 'agentSession.configure': configured('rejected', 'catalog_unavailable', null) });
            expect((await runOperation('editor.chat.configure', input, KEY, broken.value)).body)
                .toMatchObject({ error: { code: 'model_unavailable', available: [] } });
            for (const d of [pending, broken]) onlyConfigure(d.call);
        });

        it('reports no model for a change in flight or refused, and never reads the selection back from the request', async () => {
            for (const [status, reason] of [['uncertain', 'in_progress'], ['uncertain', 'no_report_in_time'], ['uncertain', 'owner_changed'],
                ['busy', 'session_running'], ['disconnected', 'no_connected_editor'], ['rejected', 'session_not_open'],
                ['rejected', 'session_state_unknown'], ['rejected', 'editor_controls_unsupported'], ['failed', 'deadline_passed']] as const) {
                // A stored effective on a row that is not applied is ignored too.
                const { value, call } = deps({ 'agentSession.configure': configured(status, reason, QWEN, true), 'agentSession.models': CATALOG });
                expect(await runOperation('editor.chat.configure', input, KEY, value), `${status} ${reason}`).toEqual({ status: 200, body: {
                    sessionId: SESSION, status, reason, model: { requested: QWEN, actual: null, requestedLabel: 'Qwen3 Coder Next', actualLabel: null, engine: null } } });
                onlyConfigure(call);
            }
        });

        it('replays the same key as agentSession.configure stores it, and keeps its ownership and conflict refusals', async () => {
            // The same key and input read the stored row as it stands now: in flight first, then the editor's applied read-back.
            const rows = [configured('uncertain', 'in_progress', null), configured('applied', null, QWEN)];
            const { value, call } = deps({ 'agentSession.configure': () => rows.shift(), 'agentSession.models': CATALOG });
            expect((await runOperation('editor.chat.configure', input, KEY, value)).body).toMatchObject({ status: 'uncertain', model: { actual: null } });
            expect((await runOperation('editor.chat.configure', input, KEY, value)).body).toMatchObject({ status: 'applied', model: qwen });
            expect(call.mock.calls.filter(([procedure]) => procedure === 'agentSession.configure')).toHaveLength(2);
            for (const n of [1, 3]) {
                expect(call).toHaveBeenNthCalledWith(n, 'agentSession.configure', 'mutation', { sessionId: SESSION, model: QWEN, idempotencyKey: KEY });
            }
            // An applied row without a read-back is terminal: every replay of the key is the same non-retryable refusal.
            const unread = deps({ 'agentSession.configure': configured('applied', null, null), 'agentSession.models': CATALOG });
            for (let replay = 0; replay < 2; replay += 1) {
                expect(await runOperation('editor.chat.configure', input, KEY, unread.value)).toEqual({ status: 409, body: {
                    error: { code: 'model_unverified', retryable: false, requested: QWEN, actual: null, sessionId: SESSION } } });
            }
            // Another builder's (or a missing) session, the same key with another model, and the switch off.
            for (const [code, status, error] of [['NOT_FOUND', 404, 'not_found'], ['CONFLICT', 409, 'idempotency_conflict'],
                ['UNAUTHORIZED', 501, 'op_unavailable'], ['INTERNAL_SERVER_ERROR', 503, 'unavailable']] as const) {
                const refused = deps({ 'agentSession.configure': trpcError(code) });
                await expect(runOperation('editor.chat.configure', input, KEY, refused.value)).rejects.toMatchObject({ status, code: error });
                expect(refused.call.mock.calls.map(([procedure]) => procedure)).toEqual(['agentSession.configure']);
            }
        });
    });

    it('lists what the builder may ask for on editor.status: the attested catalog, or nothing', async () => {
        expect((await runOperation('editor.status', { computerId: COMPUTER }, null, deps({ 'agentSession.models': CATALOG }).value)).body)
            .toMatchObject({ ready: true, models: OFFERED });
        expect((await runOperation('editor.status', { computerId: COMPUTER }, null, deps({ 'agentSession.models': UNAVAILABLE }).value)).body)
            .toMatchObject({ ready: false, reason: UNAVAILABLE.reason, models: [] });
    });
});
