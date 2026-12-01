import { describe, expect, it, vi } from 'vitest';

import { handleBrowserObserve } from '../browser-observe/receiver';
import { BROWSER_STATUS_RETRY_MS } from './browser-status';
import { OPERATIONS, runOperation, type OperationDeps, type ReceiverReply } from './operations';

const COMPUTER = '00000000-0000-4000-8000-0000000000c1';
const PROBE = { action: { kind: 'check_browser_readiness' } };
const READY: ReceiverReply = { status: 200, body: { ok: true, observed: 'browser_ready' } };
const NOT_READY: ReceiverReply = { status: 409, body: { ok: false, error: 'browser_not_ready' } };

function deps(probe: ReceiverReply | Error, progress: unknown = { stage: 'running' }) {
    const call = vi.fn(async (procedure: string) => {
        if (procedure !== 'computer.progress') throw Object.assign(new Error('unexpected'), { code: 'INTERNAL_SERVER_ERROR' });
        if (progress instanceof Error) throw progress;
        return progress;
    });
    const browserProfileOpen = vi.fn(async () => {
        if (probe instanceof Error) throw probe;
        return probe;
    });
    const never = vi.fn(async () => { throw new Error('browser.status never opens or observes a page'); });
    const value: OperationDeps = { call, osOrigin: 'https://os-staging.ezil.work', browserProfileOpen, browserOpen: never, browserObserve: never };
    return { value, call, browserProfileOpen, never };
}

describe('browser.status', () => {
    it('is a read: no Idempotency-Key, computerId only', () => {
        const spec = OPERATIONS['browser.status'];
        expect(spec.mutating).toBe(false);
        expect(spec.input.safeParse({ computerId: COMPUTER }).success).toBe(true);
        for (const extra of [{}, { computerId: 'not-a-uuid' }, { computerId: COMPUTER, url: 'https://example.com/' },
            { computerId: COMPUTER, browserSessionId: 'a'.repeat(43) }, { computerId: COMPUTER, start: true }]) {
            expect(spec.input.safeParse(extra).success).toBe(false);
        }
    });

    it('reports ready only on the sidecar\'s own closed answer, and then offers the tools', async () => {
        const { value, call, browserProfileOpen, never } = deps(READY);
        const reply = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
            computerId: COMPUTER, ready: true, readiness: 'ready', tools: 'available',
            milestones: { stage: 'running', browser: 'ready' }, observedAt: expect.any(String), retryAfterMs: null,
        });
        // Recorded progress only, then exactly one closed probe: nothing starts, wakes or opens a page.
        expect(call.mock.calls).toEqual([['computer.progress', 'query', { computerId: COMPUTER }]]);
        expect(browserProfileOpen.mock.calls).toEqual([[COMPUTER, PROBE]]);
        expect(never).not.toHaveBeenCalled();
    });

    it('keeps the tools unavailable while the browser is observed not ready', async () => {
        const reply = await runOperation('browser.status', { computerId: COMPUTER }, null, deps(NOT_READY).value);
        expect(reply.body).toMatchObject({ ready: false, readiness: 'not_ready', tools: 'unavailable',
            milestones: { stage: 'running', browser: 'not_ready' }, retryAfterMs: BROWSER_STATUS_RETRY_MS });
    });

    it('never invents a percent or a stage: a Cloudflare computer records none, and recorded numbers are not echoed', async () => {
        const reply = await runOperation('browser.status', { computerId: COMPUTER }, null,
            deps(NOT_READY, { stage: null, percent: 60, etaSeconds: 30 }).value);
        expect(reply.body).toMatchObject({ milestones: { stage: 'unavailable', browser: 'not_ready' } });
        expect(JSON.stringify(reply.body)).not.toMatch(/percent|eta/i);
    });

    it('says unobserved, never not ready, when nothing answered: the browser ops\' own refusals stay the gate', async () => {
        for (const probe of [
            { status: 503, body: { ok: false, error: 'browser_unavailable' } },
            { status: 409, body: { ok: false, error: 'browser_session_stale' } },
            { status: 404, body: { ok: false, error: 'browser_not_found' } },
            { status: 200, body: { ok: true, observed: 'profile_builder' } },
            { status: 409, body: { ok: true, error: 'browser_not_ready' } },
            new Error('private transport detail'),
        ]) {
            const reply = await runOperation('browser.status', { computerId: COMPUTER }, null, deps(probe).value);
            expect(reply.status).toBe(200);
            expect(reply.body).toMatchObject({ ready: false, readiness: 'unobserved', tools: 'unverified',
                milestones: { browser: 'unavailable' }, retryAfterMs: BROWSER_STATUS_RETRY_MS });
            expect(JSON.stringify(reply.body)).not.toContain('private');
        }
    });

    it('an older desktop image (today\'s sidecar answer to an unknown kind) reads unobserved through the real receiver', async () => {
        const builder = { userId: 'owner-test', clientId: 'https://universe-staging.ezil.work' };
        const target = { sandboxId: 'sandbox-test', binding: 'a'.repeat(64) };
        const observe = vi.fn(async () => ({ ok: false, error: 'browser_invalid_request' }));
        const receiver = async (computerId: string, input: unknown): Promise<ReceiverReply> => {
            const response = await handleBrowserObserve(new Request(`https://os-staging.ezil.work/api/mcp/browser-sessions/${computerId}/observe`, {
                method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json' },
            }), { enabled: false, profileOpen: true, now: Date.now, verify: async () => builder, target: async () => target, observe });
            return { status: response.status, body: await response.json() };
        };
        const { value } = deps(READY);
        const reply = await runOperation('browser.status', { computerId: COMPUTER }, null, { ...value, browserProfileOpen: receiver });
        expect(observe).toHaveBeenCalledWith(builder, COMPUTER, target, PROBE);
        expect(reply.body).toMatchObject({ readiness: 'unobserved', tools: 'unverified', milestones: { browser: 'unavailable' } });
    });

    it('a computer that is not the builder\'s reads not_found, with no probe', async () => {
        const { value, browserProfileOpen } = deps(READY, Object.assign(new Error('Computer not found'), { code: 'NOT_FOUND' }));
        await expect(runOperation('browser.status', { computerId: COMPUTER }, null, value)).rejects.toMatchObject({ status: 404, code: 'not_found' });
        expect(browserProfileOpen).not.toHaveBeenCalled();
    });

    it('is safe to repeat: each call is an independent read with the same answer for the same state', async () => {
        const { value, browserProfileOpen } = deps(NOT_READY);
        const first = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        const second = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        expect({ ...first.body as object, observedAt: null }).toEqual({ ...second.body as object, observedAt: null });
        expect(browserProfileOpen).toHaveBeenCalledTimes(2);
    });
});
