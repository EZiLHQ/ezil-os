import { describe, expect, it, vi } from 'vitest';
import { handleBrowserObserve } from './receiver';

const computer = '11111111-1111-4111-8111-111111111111';
const path = '/api/mcp/browser-sessions/' + computer + '/observe';
const now = Date.parse('2026-12-01T00:00:00.000Z');
const target = { sandboxId: 'sandbox-test', binding: 'a'.repeat(64) };
const builder = { userId: 'owner-test', clientId: 'https://universe-staging.ezil.work' };
const probe = { action: { kind: 'check_browser_readiness' } };
const raw = JSON.stringify(probe);
const ready = { ok: true, observed: 'browser_ready' };
const notReady = { ok: false, error: 'browser_not_ready' };

function deps(output: unknown = ready) {
    return {
        enabled: false, profileOpen: true, now: () => now,
        verify: vi.fn(async () => builder as typeof builder | null),
        target: vi.fn(async () => target as typeof target | null),
        observe: vi.fn(async () => output),
    };
}
function request(body = raw) {
    return new Request('https://os-staging.ezil.work' + path, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
}

describe('Profile Builder browser readiness probe', () => {
    it('signs the exact bytes as the presenter, checks the owned placement before and after, and passes the closed answer', async () => {
        const d = deps();
        const response = await handleBrowserObserve(request(), d);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual(ready);
        expect(d.verify).toHaveBeenCalledWith(expect.any(Headers), 'EZIL-UNIVERSE-PROFILE-BROWSER/1\nPOST\n' + path + '\n' + raw,
            'universeProfile.openBrowser', '');
        expect(d.target.mock.calls).toEqual([[builder, computer], [builder, computer]]);
        expect(d.observe).toHaveBeenCalledWith(builder, computer, target, probe);
    });

    it('relays each closed not-ready answer as a typed 409', async () => {
        for (const error of ['browser_not_ready', 'browser_desktop_not_running', 'browser_readiness_unsupported']) {
            const response = await handleBrowserObserve(request(), deps({ ok: false, error }));
            expect(response.status).toBe(409);
            expect(await response.json()).toEqual({ ok: false, error });
        }
    });

    it('is unreachable from the generic MCP routes and refuses any extra field before signing', async () => {
        for (const generic of [{ ...deps(), profileOpen: false, enabled: true }, { ...deps(), profileOpen: false, controlEnabled: true }]) {
            expect((await handleBrowserObserve(request(), generic)).status).toBe(400);
            expect(generic.verify).not.toHaveBeenCalled();
        }
        const d = deps();
        for (const extra of [
            { action: { kind: 'check_browser_readiness', url: 'https://example.com/' } },
            { ...probe, requestId: '33333333-3333-4333-8333-333333333333' },
            { ...probe, browserSessionId: 'a'.repeat(43) },
            { ...probe, binding: 'b'.repeat(64) },
        ]) expect((await handleBrowserObserve(request(JSON.stringify(extra)), d)).status).toBe(400);
        expect(d.verify).not.toHaveBeenCalled();
    });

    it('rejects another presenter origin and a foreign computer before any probe', async () => {
        const d = deps();
        d.verify.mockResolvedValueOnce({ ...builder, clientId: 'https://connect-staging.ezil.work' });
        expect((await handleBrowserObserve(request(), d)).status).toBe(401);
        d.verify.mockResolvedValueOnce(null);
        expect((await handleBrowserObserve(request(), d)).status).toBe(401);
        d.target.mockResolvedValueOnce(null);
        expect((await handleBrowserObserve(request(), d)).status).toBe(404);
        expect(d.observe).not.toHaveBeenCalled();
    });

    it('never reports readiness for a placement that changed while it was probed (rebase, move or new boot binding)', async () => {
        for (const output of [ready, notReady]) {
            const d = deps(output);
            d.target.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, binding: 'c'.repeat(64) });
            const moved = await handleBrowserObserve(request(), d);
            expect(moved.status).toBe(409);
            expect(await moved.json()).toEqual({ ok: false, error: 'browser_session_stale' });
            d.target.mockResolvedValueOnce(target).mockResolvedValueOnce(null);
            expect((await handleBrowserObserve(request(), d)).status).toBe(409);
        }
    });

    it('treats every other reply as unavailable: an older sidecar, page data, extra fields or a thrown hop', async () => {
        for (const output of [
            { ok: false, error: 'browser_invalid_request' }, { ok: false, error: 'browser_unavailable' },
            { ...ready, pageUrl: 'https://example.com/' }, { ok: true, observed: 'profile_builder' }, null, 'browser_ready',
        ]) {
            const response = await handleBrowserObserve(request(), deps(output));
            expect(response.status).toBe(503);
            expect(await response.json()).toEqual({ ok: false, error: 'browser_unavailable' });
        }
        const thrown = deps();
        thrown.observe.mockRejectedValueOnce(new Error('private transport detail'));
        expect(await (await handleBrowserObserve(request(), thrown)).json()).toEqual({ ok: false, error: 'browser_unavailable' });
    });
});
