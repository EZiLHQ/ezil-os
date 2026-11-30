import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyPreviewTokenV2 } from '../../../../worker/src/hmac';
import { BROWSER_STAGING_MCP, BROWSER_STAGING_OS, BROWSER_STAGING_WORKER, PROFILE_BROWSER_ORIGIN } from './contract';
import { stagingBrowserObserve, stagingProfileBrowserOpen } from './staging';

const mocks = vi.hoisted(() => ({ target: vi.fn(), profileTarget: vi.fn() }));
vi.mock('./target', () => ({ resolveCloudflareBrowserTarget: mocks.target, resolveProfileBrowserTarget: mocks.profileTarget }));

const computerId = '11111111-1111-4111-8111-111111111111';
const principal = { userId: '22222222-2222-4222-8222-222222222222', clientId: PROFILE_BROWSER_ORIGIN };
const target = { sandboxId: 'guac-2222222222224222-1111111111114111', binding: 'a'.repeat(64) };
const input = { action: { kind: 'open_profile_builder' }, requestId: '33333333-3333-4333-8333-333333333333' };
const fetcher = vi.fn<typeof fetch>();
const verify = vi.fn(async () => principal);
const request = (payload: unknown = input) => new Request(BROWSER_STAGING_OS + '/api/mcp/browser-sessions/' + computerId + '/observe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
});

beforeEach(() => {
    vi.stubEnv('EZIL_DELEGATION_ISSUER', BROWSER_STAGING_MCP);
    vi.stubEnv('EZIL_DELEGATION_AUDIENCE', BROWSER_STAGING_OS);
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', BROWSER_STAGING_WORKER);
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-secret');
    vi.stubEnv('EZIL_DELEGATED_BROWSER_OPEN_URL', 'enabled');
    vi.stubEnv('EZIL_BROWSER_TEST_ALLOWED_ORIGINS', PROFILE_BROWSER_ORIGIN);
    vi.stubEnv('EZIL_DELEGATED_BROWSER_CONTROL', 'enabled');
    vi.stubEnv('EZIL_DELEGATED_BROWSER_OBSERVE', 'enabled');
    mocks.target.mockReset().mockResolvedValue(target);
    mocks.profileTarget.mockReset().mockResolvedValue(target);
    verify.mockClear();
    vi.stubGlobal('fetch', fetcher.mockReset());
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('staging first-party desktop browser dispatch', () => {
    it('signs exactly the fixed action, user, computer, path and placement, independent of MCP read/control', async () => {
        expect((await stagingBrowserObserve(request(), verify)).status).toBe(400);
        expect(verify).not.toHaveBeenCalled();
        vi.stubEnv('EZIL_DELEGATED_BROWSER_CONTROL', 'disabled');
        vi.stubEnv('EZIL_DELEGATED_BROWSER_OBSERVE', 'disabled');
        fetcher.mockResolvedValueOnce(Response.json({ ok: true, browserSessionId: 'a'.repeat(43),
            observed: 'interactive_sign_in_required', profileHeadingVisible: false,
            expiresAt: new Date(Date.now() + 120_000).toISOString(), universeIdentity: 'unverified' }));
        expect((await stagingProfileBrowserOpen(request(), verify)).status).toBe(200);
        const [url, init] = fetcher.mock.calls[0]!;
        const path = '/sandbox/' + target.sandboxId + '/browser-observe';
        expect(String(url)).toBe(BROWSER_STAGING_WORKER + path);
        expect(mocks.profileTarget.mock.calls).toEqual(Array(2).fill([principal, computerId]));
        expect(mocks.target).not.toHaveBeenCalled();
        expect(JSON.parse(String(init!.body))).toEqual({ binding: target.binding, ...input });
        expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), 'test-secret', {
            method: 'POST', path, body: String(init!.body),
        })).toMatchObject({ ok: true, claims: { sandboxId: target.sandboxId, userId: principal.userId, computerId, provider: 'cloudflare' } });
    });
    it('signs first-party public navigation and reads on the existing staging Worker path', async () => {
        const browserSessionId = 'a'.repeat(43);
        const page = { ok: true, observed: 'public_page', browserSessionId,
            expiresAt: new Date(Date.now() + 120_000).toISOString(), url: 'https://example.com/' + 's'.repeat(350),
            title: 'Example Domain', text: '頁'.repeat(600), elements: [{ ref: 'e1', kind: 'link', label: 'Guide' }] };
        expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(2048);
        const actions = [
            { action: { kind: 'open_public_url', url: 'https://example.com/?view=all' }, requestId: input.requestId },
            { action: { kind: 'read_public_page' }, browserSessionId },
        ];
        for (const action of actions) {
            fetcher.mockResolvedValueOnce(Response.json(page));
            expect((await stagingBrowserObserve(request(action), verify)).status).toBe(400);
            const response = await stagingProfileBrowserOpen(request(action), verify);
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual(page);
            const [url, init] = fetcher.mock.lastCall!;
            const path = '/sandbox/' + target.sandboxId + '/browser-observe';
            expect(String(url)).toBe(BROWSER_STAGING_WORKER + path);
            expect(JSON.parse(String(init!.body))).toEqual({ binding: target.binding, ...action });
            expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), 'test-secret', {
                method: 'POST', path, body: String(init!.body),
            })).toMatchObject({ ok: true, claims: { sandboxId: target.sandboxId, userId: principal.userId, computerId } });
        }
        fetcher.mockResolvedValueOnce(new Response(' '.repeat(16_385) + JSON.stringify(page)));
        expect((await stagingProfileBrowserOpen(request(actions[1]), verify)).status).toBe(503);
    });

    it('signs public element actions and captures with a page cap of 16 KiB and a capture cap of 96 KiB', async () => {
        const browserSessionId = 'a'.repeat(43);
        const requestId = input.requestId;
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        const page = { ok: true, observed: 'public_page', browserSessionId: 'r'.repeat(43), expiresAt, url: 'https://example.com/search',
            title: 'Search', text: 'Results', elements: [{ ref: 'e1', kind: 'link', label: 'Back home' }] };
        const shot = { ok: true, observed: 'public_page', browserSessionId, expiresAt, url: 'https://example.com/', title: 'Example',
            image: { mime: 'image/jpeg', data: 'A'.repeat(80_000) } };
        const path = '/sandbox/' + target.sandboxId + '/browser-observe';
        const padded = (value: unknown, size: number) => {
            const body = JSON.stringify(value);
            return new Response(' '.repeat(size - Buffer.byteLength(body)) + body);
        };
        for (const [action, reply, cap] of [
            [{ action: { kind: 'click_public_element', ref: 'e2' }, requestId, browserSessionId }, page, 16_384],
            [{ action: { kind: 'type_public_element', ref: 'e3', text: 'docs search' }, requestId, browserSessionId }, page, 16_384],
            [{ action: { kind: 'capture_public_page' }, browserSessionId }, shot, 98_304],
        ] as const) {
            expect((await stagingBrowserObserve(request(action), verify)).status).toBe(400);
            fetcher.mockResolvedValueOnce(padded(reply, cap));
            const response = await stagingProfileBrowserOpen(request(action), verify);
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual(reply);
            const [url, init] = fetcher.mock.lastCall!;
            expect(String(url)).toBe(BROWSER_STAGING_WORKER + path);
            expect(JSON.parse(String(init!.body))).toEqual({ binding: target.binding, ...action });
            expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), 'test-secret', {
                method: 'POST', path, body: String(init!.body),
            })).toMatchObject({ ok: true, claims: { sandboxId: target.sandboxId, userId: principal.userId, computerId } });
            fetcher.mockResolvedValueOnce(padded(reply, cap + 1));
            const over = await stagingProfileBrowserOpen(request(action), verify);
            expect(over.status).toBe(503);
            expect(await over.json()).toEqual({ ok: false,
                error: action.action.kind === 'capture_public_page' ? 'browser_unavailable' : 'browser_action_uncertain' });
        }
        // A page action never gets the capture allowance.
        fetcher.mockResolvedValueOnce(padded(page, 16_385));
        expect((await stagingProfileBrowserOpen(request({ action: { kind: 'read_public_page' }, browserSessionId: page.browserSessionId }), verify)).status).toBe(503);
    });

    it('signs the retained fixed-tab read as the first-party presenter on AWS, refusing detached or different handles', async () => {
        const browserSessionId = 'f'.repeat(43);
        const page = { ok: true, observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified',
            browserSessionId, expiresAt: new Date(Date.now() + 120000).toISOString() };
        vi.stubEnv('EZIL_DELEGATED_BROWSER_OBSERVE', 'disabled');
        mocks.profileTarget.mockResolvedValue({ ...target, aws: { generation: 4, leaseEpoch: 9 } });
        expect((await stagingProfileBrowserOpen(request({}), verify)).status).toBe(400);
        fetcher.mockResolvedValueOnce(Response.json(page));
        expect(await (await stagingProfileBrowserOpen(request({ browserSessionId }), verify)).json()).toEqual(page);
        expect(JSON.parse(String(fetcher.mock.lastCall![1]!.body))).toEqual({ binding: target.binding, browserSessionId });
        expect(mocks.target).not.toHaveBeenCalled();
        fetcher.mockResolvedValueOnce(Response.json({ ...page, browserSessionId: 'x'.repeat(43) }));
        expect((await stagingProfileBrowserOpen(request({ browserSessionId }), verify)).status).toBe(503);
    });

    it('binds the AWS profile browser to the exact owner, computer, payload and current AWS lease', async () => {
        const browserSessionId = 'p'.repeat(43);
        const action = { action: { kind: 'read_public_page' }, browserSessionId };
        const page = { ok: true, observed: 'public_page', browserSessionId,
            expiresAt: new Date(Date.now() + 120_000).toISOString(), url: 'https://example.com/', title: 'Example', text: '', elements: [] };
        mocks.profileTarget.mockResolvedValue({ ...target, aws: { generation: 4, leaseEpoch: 9 } });
        fetcher.mockResolvedValueOnce(Response.json(page));
        expect(await (await stagingProfileBrowserOpen(request(action), verify)).json()).toEqual(page);
        const [url, init] = fetcher.mock.calls[0]!;
        const path = '/sandbox/' + target.sandboxId + '/browser-observe';
        expect(String(url)).toBe(BROWSER_STAGING_WORKER + path);
        expect(JSON.parse(String(init!.body))).toEqual({ binding: target.binding, ...action });
        expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), 'test-secret', {
            method: 'POST', path, body: String(init!.body),
        })).toMatchObject({ ok: true, claims: { sandboxId: target.sandboxId, userId: principal.userId, computerId,
            provider: 'aws-ec2', store: '', generation: 4, leaseEpoch: 9 } });
        expect(mocks.profileTarget).toHaveBeenCalledTimes(2);
        expect(mocks.target).not.toHaveBeenCalled();

        // The external MCP receiver always takes its Cloudflare-only target resolver, even for a matching client ID.
        mocks.target.mockResolvedValue(null);
        expect((await stagingBrowserObserve(request({ browserSessionId }), verify)).status).toBe(404);
        expect(mocks.profileTarget).toHaveBeenCalledTimes(2);
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['EZIL_DELEGATED_BROWSER_OPEN_URL', 'disabled'], ['EZIL_DELEGATION_AUDIENCE', 'https://os.ezil.work'],
        ['EZIL_BROWSER_TEST_ALLOWED_ORIGINS', PROFILE_BROWSER_ORIGIN + '.example'],
        ['CLOUDFLARE_GUACAMOLE_WORKER_URL', BROWSER_STAGING_WORKER + '.example'],
    ])('refuses the private dispatch when %s differs', async (key, value) => {
        vi.stubEnv(key, value);
        expect((await stagingProfileBrowserOpen(request(), verify)).status).toBe(404);
        expect(fetcher).not.toHaveBeenCalled();
    });
});
