import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BROWSER_STAGING_MCP, BROWSER_STAGING_OS, BROWSER_STAGING_WORKER, PROFILE_BROWSER_ORIGIN } from '../browser-observe/contract';
import { stagingProfileBrowserOpen } from '../browser-observe/staging';
import { BROWSER_STATUS_RETRY_MS, DESKTOP_NOT_RUNNING_RETRY_MS } from './browser-status';
import { OPERATIONS, runOperation, type OperationDeps, type ReceiverReply } from './operations';

const mocks = vi.hoisted(() => ({ profileTarget: vi.fn() }));
vi.mock('../browser-observe/target', () => ({ resolveCloudflareBrowserTarget: vi.fn(), resolveProfileBrowserTarget: mocks.profileTarget }));

const COMPUTER = '00000000-0000-4000-8000-0000000000c1';
const PROBE = { action: { kind: 'check_browser_readiness' } };
const READY: ReceiverReply = { status: 200, body: { ok: true, observed: 'browser_ready' } };
const answer = (error: string): ReceiverReply => ({ status: 409, body: { ok: false, error } });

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
const status = async (value: OperationDeps) => (await runOperation('browser.status', { computerId: COMPUTER }, null, value)).body as Record<string, unknown>;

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

    it('reports ready only on the sidecar\'s own closed answer, and only then offers the tools', async () => {
        const { value, call, browserProfileOpen, never } = deps(READY);
        const reply = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
            computerId: COMPUTER, ready: true, tools: 'available',
            milestones: { stage: 'running', browser: 'ready' }, observedAt: expect.any(String), retryAfterMs: null,
        });
        // Recorded progress only, then exactly one closed probe: nothing starts, wakes or opens a page.
        expect(call.mock.calls).toEqual([['computer.progress', 'query', { computerId: COMPUTER }]]);
        expect(browserProfileOpen.mock.calls).toEqual([[COMPUTER, PROBE]]);
        expect(never).not.toHaveBeenCalled();
    });

    it('keeps the tools unavailable while the desktop or its browser is still coming up, and keeps polling', async () => {
        expect(await status(deps(answer('browser_desktop_not_running')).value)).toMatchObject({ ready: false, tools: 'unavailable',
            milestones: { browser: 'desktop_not_running' }, retryAfterMs: DESKTOP_NOT_RUNNING_RETRY_MS });
        expect(await status(deps(answer('browser_not_ready')).value)).toMatchObject({ ready: false, tools: 'unavailable',
            milestones: { browser: 'not_ready' }, retryAfterMs: BROWSER_STATUS_RETRY_MS });
    });

    it('says unverified only for a host or image that cannot answer, and stops polling it', async () => {
        expect(await status(deps(answer('browser_readiness_unsupported')).value)).toMatchObject({ ready: false, tools: 'unverified',
            milestones: { browser: 'unsupported' }, retryAfterMs: null });
    });

    it('treats every other reply as unavailable (tools stay unavailable), never as ready or unverified', async () => {
        for (const probe of [
            { status: 503, body: { ok: false, error: 'browser_unavailable' } },
            { status: 409, body: { ok: false, error: 'browser_session_stale' } },
            { status: 404, body: { ok: false, error: 'browser_not_found' } },
            { status: 200, body: { ok: true, observed: 'profile_builder' } },
            { status: 200, body: { ok: false, error: 'browser_readiness_unsupported' } },
            { status: 409, body: { ok: true, error: 'browser_not_ready' } },
            { status: 409, body: { ok: false, error: 'toString' } },
            new Error('private transport detail'),
        ]) {
            const body = await status(deps(probe).value);
            expect(body).toMatchObject({ ready: false, tools: 'unavailable', milestones: { browser: 'unavailable' }, retryAfterMs: BROWSER_STATUS_RETRY_MS });
            expect(JSON.stringify(body)).not.toContain('private');
        }
    });

    it('never invents a percent or a stage: a Cloudflare computer records none, and recorded numbers are not echoed', async () => {
        const body = await status(deps(answer('browser_not_ready'), { stage: null, percent: 60, etaSeconds: 30 }).value);
        expect(body).toMatchObject({ milestones: { stage: 'unavailable', browser: 'not_ready' } });
        expect(JSON.stringify(body)).not.toMatch(/percent|eta/i);
    });

    it('a computer that is not the builder\'s reads not_found, with no probe', async () => {
        const { value, browserProfileOpen } = deps(READY, Object.assign(new Error('Computer not found'), { code: 'NOT_FOUND' }));
        await expect(runOperation('browser.status', { computerId: COMPUTER }, null, value)).rejects.toMatchObject({ status: 404, code: 'not_found' });
        expect(browserProfileOpen).not.toHaveBeenCalled();
    });

    it('is safe to repeat: each call is an independent read with the same answer for the same state', async () => {
        const { value, browserProfileOpen } = deps(answer('browser_not_ready'));
        const first = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        const second = await runOperation('browser.status', { computerId: COMPUTER }, null, value);
        expect({ ...first.body as object, observedAt: null }).toEqual({ ...second.body as object, observedAt: null });
        expect(browserProfileOpen).toHaveBeenCalledTimes(2);
    });
});

describe('browser.status through the real staging receiver and Worker hop', () => {
    const principal = { userId: '22222222-2222-4222-8222-222222222222', clientId: PROFILE_BROWSER_ORIGIN };
    const target = { sandboxId: 'guac-2222222222224222-1111111111114111', binding: 'a'.repeat(64) };
    const fetcher = vi.fn<typeof fetch>();
    beforeEach(() => {
        vi.stubEnv('EZIL_DELEGATION_ISSUER', BROWSER_STAGING_MCP);
        vi.stubEnv('EZIL_DELEGATION_AUDIENCE', BROWSER_STAGING_OS);
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', BROWSER_STAGING_WORKER);
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-secret');
        vi.stubEnv('EZIL_DELEGATED_BROWSER_OPEN_URL', 'enabled');
        vi.stubEnv('EZIL_BROWSER_TEST_ALLOWED_ORIGINS', PROFILE_BROWSER_ORIGIN);
        mocks.profileTarget.mockReset().mockResolvedValue(target);
        vi.stubGlobal('fetch', fetcher.mockReset());
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    // The route's own adapter: the presenter was verified, so the receiver's procedure check is all that remains.
    const receiver = async (computerId: string, input: unknown): Promise<ReceiverReply> => {
        const response = await stagingProfileBrowserOpen(new Request(`${BROWSER_STAGING_OS}/api/mcp/browser-sessions/${computerId}/observe`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
        }), async (_headers, _input, procedure) => (procedure === 'universeProfile.openBrowser' ? principal : null));
        return { status: response.status, body: await response.json() };
    };
    const live = () => ({ ...deps(READY).value, browserProfileOpen: receiver });

    it('a boot never offers the tools before ready: Worker 409, then sidecar not ready, then ready', async () => {
        fetcher
            .mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_unavailable' }, { status: 409 }))
            .mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_not_ready' }))
            .mockResolvedValueOnce(Response.json({ ok: true, observed: 'browser_ready' }));
        const seen = [];
        for (let poll = 0; poll < 3; ++poll) {
            const body = await status(live());
            seen.push([(body.milestones as Record<string, unknown>).browser, body.tools]);
        }
        expect(seen).toEqual([['desktop_not_running', 'unavailable'], ['not_ready', 'unavailable'], ['ready', 'available']]);
        const [url, init] = fetcher.mock.calls[0]!;
        expect(String(url)).toBe(BROWSER_STAGING_WORKER + '/sandbox/' + target.sandboxId + '/browser-observe');
        expect(JSON.parse(String(init!.body))).toEqual({ binding: target.binding, ...PROBE });
    });

    it('an AWS host (Worker 400), a switched-off Worker (404) or an older desktop image read unverified', async () => {
        fetcher
            .mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_invalid_request' }, { status: 400 }))
            .mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_unavailable' }, { status: 404 }))
            .mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_invalid_request' }));
        for (let poll = 0; poll < 3; ++poll) {
            expect(await status(live())).toMatchObject({ tools: 'unverified', milestones: { browser: 'unsupported' }, retryAfterMs: null });
        }
    });

    it('an outage or a placement that is gone reads unavailable, not unverified', async () => {
        fetcher.mockResolvedValueOnce(Response.json({ ok: false, error: 'browser_unavailable' }, { status: 503 }));
        expect(await status(live())).toMatchObject({ tools: 'unavailable', milestones: { browser: 'unavailable' } });
        mocks.profileTarget.mockResolvedValueOnce(null);
        expect(await status(live())).toMatchObject({ tools: 'unavailable', milestones: { browser: 'unavailable' } });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
});
