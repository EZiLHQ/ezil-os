import { initTRPC, TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageJobConflictError } from '@/server/lib/compute/placement';

const state = vi.hoisted(() => ({ owned: true, signedIn: true, previewUrl: null as null | ((input: unknown) => Promise<unknown>),
    advance: vi.fn(), previewContexts: [] as Record<string, unknown>[], delegation: null as null | Record<string, unknown> }));
vi.mock('@/server/lib/compute/aws-auto-update', async original => ({
    ...await original<Record<string, unknown>>(), advanceStagingImageUpdate: state.advance,
}));
const userId = '11111111-1111-4111-8111-111111111111';
const computerId = '22222222-2222-4222-8222-222222222222';
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => { throw new Error('Unexpected billing operation'); } }));
vi.mock('@/server/api/trpc', () => {
    const t = initTRPC.context<{ user: { id: string }; db: unknown }>().create();
    return { createTRPCRouter: t.router, protectedProcedure: t.procedure,
        createTRPCContext: async () => ({ user: state.signedIn ? { id: userId } : null,
            db: { query: { computers: { findFirst: async () => state.owned ? { id: computerId } : undefined } } },
            ...(state.delegation ? { delegation: state.delegation } : {}) }) };
});
vi.mock('@/server/api/root', async () => {
    const { cloudflareGuacamoleRouter } = await import('@/server/api/routers/cloudflare-guacamole');
    return { appRouter: { createCaller: (ctx: Parameters<typeof cloudflareGuacamoleRouter.createCaller>[0]) => {
        const real = cloudflareGuacamoleRouter.createCaller(ctx);
        // r8: a POST test records what the route hands `previewUrl` (`state.previewUrl`); every other call is the real router's.
        return { cloudflareGuacamole: new Proxy(real, { get: (target, key) => {
            if (key === 'previewUrl' && state.previewUrl) state.previewContexts.push(ctx as unknown as Record<string, unknown>);
            return key === 'previewUrl' && state.previewUrl ? state.previewUrl : (target as unknown as Record<PropertyKey, unknown>)[key];
        } }) };
    } } };
});
vi.mock('@/server/lib/cloudflare-guacamole-provider', async original => ({
    ...await original<Record<string, unknown>>(),
    resolveCloudflareGuacamoleConfig: () => ({ isConfigured: true, workerUrl: 'https://worker.example', hasHmacSecret: true }),
}));

import { deriveGuacamoleSandboxId, resetNekoAdminTokenCacheForTests } from '@/server/lib/cloudflare-guacamole-provider';
import { GET, POST } from './route';

const origin = `https://aws-8181-${deriveGuacamoleSandboxId(userId, computerId)}-aws.preview.example`;
const frameUrl = `${origin}/preview-bootstrap?token=test-bootstrap&path=%2F`;
const request = (confirm = 'frame', candidate = frameUrl) => new Request(`https://app.example/api/shell/desktop?${new URLSearchParams({ computerId, confirm, frameUrl: candidate })}`);

beforeEach(() => {
    state.owned = true; state.signedIn = true; state.previewUrl = null; state.previewContexts = []; state.delegation = null;
    state.advance.mockReset().mockResolvedValue(null);
    resetNekoAdminTokenCacheForTests();
    vi.stubEnv('EZIL_AWS_BROWSER_ZONE', 'preview.example');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'synthetic-test-key');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request'); }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function wire(status = 200, entries: unknown[] = []) {
    vi.mocked(fetch).mockImplementation(async (raw, init) => {
        const u = new URL(String(raw));
        expect(u.origin).toBe(origin);
        if (u.pathname === '/preview-bootstrap') return new Response(null, {
            status: 302, headers: { location: '/', 'set-cookie': 'ezil_preview=test-cookie; Secure; Path=/' },
        });
        expect(new Headers(init?.headers).get('cookie')).toBe('ezil_preview=test-cookie');
        if (u.pathname === '/api/login') return Response.json({ token: 'test-session', profile: { is_admin: true } });
        if (u.pathname === '/api/sessions') return Response.json(entries);
        return new Response('desktop', { status });
    });
}

describe('shell desktop route through the real router and provider', () => {
    it('AWS 302 bootstrap plus same-origin cookie confirms the final healthy frame', async () => {
        wire();
        const response = await GET(request());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, confirmed: true, status: 200 });
        expect(fetch).toHaveBeenCalledTimes(2);
    });
    it('a reachable bootstrap cannot confirm an erroring final desktop', async () => {
        wire(503);
        expect(await (await GET(request())).json()).toEqual({ ok: true, confirmed: false, reason: 'http_error', status: 503 });
    });
    it('the live legacy viewer / admin-only snapshot is unknown through the route', async () => {
        wire(200, [{ profile: { is_admin: true }, state: { is_connected: false, is_watching: false } }]);
        expect(await (await GET(request('display'))).json()).toEqual({ ok: true, display: 'unknown', reason: 'unrecognised' });
    });
    it('a measured watcher remains live through the route', async () => {
        wire(200, [{ state: { is_connected: true, is_watching: true } }]);
        expect(await (await GET(request('display'))).json()).toEqual({ ok: true, display: 'live', sessions: 1, watching: 1 });
    });
    it('a foreign origin is rejected before either probe fetches', async () => {
        expect(await (await GET(request('frame', 'https://foreign.example/'))).json()).toMatchObject({ confirmed: false, reason: 'not_own_origin' });
        expect(await (await GET(request('display', 'https://foreign.example/'))).json()).toMatchObject({ display: 'unknown', reason: 'not_own_origin' });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('another user’s computer is rejected before probing', async () => {
        state.owned = false;
        expect((await GET(request())).status).toBe(404);
        expect(fetch).not.toHaveBeenCalled();
    });
    it('an unsigned request is rejected before probing', async () => {
        state.signedIn = false;
        expect((await GET(request())).status).toBe(401);
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('POST: the route hands the body to previewUrl as given (Phase B r8 Option C, r9 opt-in trigger; REVERSE-MOVE-CONTRACT §5.9)', () => {
    const post = (body: unknown) => POST(new Request('https://app.example/api/shell/desktop', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    it('forwards `intent` verbatim: the r9 open\'s \'open\', the warm\'s \'warm\', none when the body has none (a pre-r9 tab)', async () => {
        const seen: unknown[] = [];
        state.previewUrl = async input => { seen.push(input); return { ok: false, errorCode: 'computer_stopped' }; };
        const screen = { width: 1280, height: 800 };
        expect(await (await post({ computerId, screen, intent: 'warm' })).json()).toEqual({ ok: false, errorCode: 'computer_stopped' });
        await post({ computerId });
        await post({ computerId, sessionId: computerId, intent: 'other' });
        await post({ computerId, screen, intent: 'open' });
        expect(seen).toStrictEqual([
            { sessionId: computerId, computerId, screen, intent: 'warm' },
            { sessionId: computerId, computerId, screen: undefined, intent: undefined },
            { sessionId: computerId, computerId, screen: undefined, intent: 'other' },
            { sessionId: computerId, computerId, screen, intent: 'open' },
        ]);
    });
    it('an unsigned POST is rejected before the body is read or previewUrl runs', async () => {
        state.signedIn = false;
        const seen: unknown[] = [];
        state.previewUrl = async input => { seen.push(input); return { ok: true }; };
        expect((await post({ computerId, intent: 'warm' })).status).toBe(401);
        expect(seen).toEqual([]);
    });
});

describe('POST: automatic AWS image update on a desktop open (same engine and answer as the Code open)', () => {
    const post = (body: unknown) => POST(new Request('https://app.example/api/shell/desktop', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const rebaseRequired = { ok: false, errorCode: 'computer_rebase_required' };
    const db = { query: { computers: { findFirst: expect.any(Function) } } };

    it('an opted-in owner open of an old-lower computer starts the update and answers the bounded wait', async () => {
        state.previewUrl = async () => rebaseRequired;
        state.advance.mockResolvedValue({ milestone: { percent: 20, stage: 'saving_files' } });
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        expect(await (await post({ computerId, intent: 'open' })).json()).toEqual({
            ok: false, error: 'computer_updating', errorCode: 'sandbox_starting', retryable: true,
            provider: 'cloudflare-guacamole', computeProvider: 'aws-ec2', computeUpdating: true, computeLaunching: true,
            computeUpdatePercent: 20, computeUpdateStage: 'saving_files',
        });
        expect(state.advance).toHaveBeenCalledExactlyOnceWith(db, computerId, userId, true, false);
    });

    it('a warm, an intent-less ask, or the gate closed never advances and keeps the refusal', async () => {
        state.previewUrl = async () => rebaseRequired;
        state.advance.mockResolvedValue({ milestone: { percent: 20, stage: 'saving_files' } });
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        expect(await (await post({ computerId, intent: 'warm' })).json()).toEqual(rebaseRequired);
        expect(await (await post({ computerId })).json()).toEqual(rebaseRequired);
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '0');
        expect(await (await post({ computerId, intent: 'open' })).json()).toEqual(rebaseRequired);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('an ineligible update (engine answers nothing) keeps the original refusal unchanged', async () => {
        state.previewUrl = async () => rebaseRequired;
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        expect(await (await post({ computerId, intent: 'open' })).json()).toEqual(rebaseRequired);
        expect(state.advance).toHaveBeenCalledExactlyOnceWith(db, computerId, userId, true, false);
    });

    it('a placement fence during an open joins the job in flight (allowStart false); a warm gets the error', async () => {
        state.previewUrl = async () => { throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: new ImageJobConflictError() }); };
        state.advance.mockResolvedValue({ milestone: { percent: 60, stage: 'checking_computer' } });
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await (await post({ computerId, intent: 'open' })).json()).toMatchObject({
            ok: false, error: 'computer_updating', computeUpdatePercent: 60, computeUpdateStage: 'checking_computer',
        });
        expect(state.advance).toHaveBeenCalledExactlyOnceWith(db, computerId, userId, false, false);
        expect((await post({ computerId, intent: 'warm' })).status).toBe(500);
        expect(state.advance).toHaveBeenCalledTimes(1);
    });

    it('a cross-origin (same-site) open keeps its wake and refusal but never starts or joins an update', async () => {
        const crossSite = (body: unknown) => POST(new Request('https://app.example/api/shell/desktop', {
            method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }, body: JSON.stringify(body) }));
        const asked = vi.fn(async () => rebaseRequired);
        state.previewUrl = asked;
        state.advance.mockResolvedValue({ milestone: { percent: 20, stage: 'saving_files' } });
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        expect(await (await crossSite({ computerId, intent: 'open' })).json()).toEqual(rebaseRequired);
        expect(asked).toHaveBeenCalledOnce();
        state.previewUrl = async () => { throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: new ImageJobConflictError() }); };
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect((await crossSite({ computerId, intent: 'open' })).status).toBe(500);
        expect(state.advance).not.toHaveBeenCalled();
    });

    it('an ordinary answer is returned as is, with no update attached', async () => {
        state.previewUrl = async () => ({ ok: true, previewUrl: 'https://x/preview-bootstrap?token=t' });
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        expect(await (await post({ computerId, intent: 'open' })).json()).toEqual({ ok: true, previewUrl: 'https://x/preview-bootstrap?token=t' });
        expect(state.advance).not.toHaveBeenCalled();
    });
});

// aws-stage-retained-boot.ts: only the route sets the retained-boot flag, for the owner's own same-origin staging open.
describe('staging retained-boot flag on the desktop open', () => {
    const open = (headers: Record<string, string>, body: unknown = { computerId, intent: 'open' }) => POST(new Request('https://os-staging.ezil.work/api/shell/desktop', {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
    const firstParty = { origin: 'https://os-staging.ezil.work', 'sec-fetch-site': 'same-origin' };

    it('the first-party open carries it; a warm, another origin or a bearer client does not', async () => {
        state.previewUrl = async () => ({ ok: true });
        await open(firstParty);
        await open(firstParty, { computerId, intent: 'warm' });
        await open({ ...firstParty, origin: 'https://os.ezil.work' });
        await open({ ...firstParty, 'sec-fetch-site': 'same-site' });
        await open({ ...firstParty, authorization: 'Bearer synthetic' });
        await open({}, { computerId, intent: 'open', stageRetainedBootOpen: true });
        expect(state.previewContexts.map(ctx => ctx.stageRetainedBootOpen === true)).toEqual([true, false, false, false, false, false]);
    });
});

// aws-owner-update-permit.ts: the desktop open hands the same request-derived first-party bit to both update hooks, as the
// Code open does. It is the only ask a staging owner update permit can lift the operations pause for; the engine still
// binds the permit to the exact owner, computer, source, target and expiry.
describe('staging owner first-party bit on the desktop open\'s automatic update', () => {
    const open = (headers: Record<string, string>, body: unknown = { computerId, intent: 'open' }) => POST(new Request('https://os-staging.ezil.work/api/shell/desktop', {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
    const firstParty = { origin: 'https://os-staging.ezil.work', 'sec-fetch-site': 'same-origin' };
    const rebaseRequired = { ok: false, errorCode: 'computer_rebase_required' };
    const fence = async () => { throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause: new ImageJobConflictError() }); };
    const db = { query: { computers: { findFirst: expect.any(Function) } } };
    const updating = { ok: false, error: 'computer_updating', computeUpdating: true };
    beforeEach(() => {
        vi.stubEnv('EZIL_AWS_AUTO_REBASE', '1');
        state.advance.mockResolvedValue({ milestone: null });
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('the owner\'s first-party open starts the stopped update (allowStart) with the bit set', async () => {
        state.previewUrl = async () => rebaseRequired;
        expect(await (await open(firstParty)).json()).toMatchObject(updating);
        expect(state.advance).toHaveBeenCalledExactlyOnceWith(db, computerId, userId, true, true);
        expect(state.previewContexts.map(ctx => ctx.stageRetainedBootOpen === true)).toEqual([true]);
    });

    it('the owner\'s first-party open joins the job in flight (never starts one) with the bit set', async () => {
        state.previewUrl = fence;
        expect(await (await open(firstParty)).json()).toMatchObject(updating);
        expect(state.advance).toHaveBeenCalledExactlyOnceWith(db, computerId, userId, false, true);
    });

    it.each([
        ['a delegated context', firstParty, () => { state.delegation = { status: 'accepted' }; }],
        ['an Authorization header', { ...firstParty, authorization: 'Bearer synthetic' }, () => {}],
        ['the production origin', { ...firstParty, origin: 'https://os.ezil.work' }, () => {}],
        ['no fetch metadata on the same host (SDK, MCP, cron)', { origin: firstParty.origin, host: 'os-staging.ezil.work' }, () => {}],
        ['no headers, with the bits claimed in the body', {}, () => {}],
    ])('%s still advances the ordinary update, without the bit, on both hooks', async (_name, headers, arrange) => {
        arrange();
        const body = { computerId, intent: 'open', firstParty: true, stageRetainedBootOpen: true };
        state.previewUrl = async () => rebaseRequired;
        await open(headers, body);
        state.previewUrl = fence;
        await open(headers, body);
        expect(state.advance.mock.calls).toEqual([[db, computerId, userId, true, false], [db, computerId, userId, false, false]]);
    });

    it('a cross-origin (same-site) page and a warm never start or join an update, first-party headers or not', async () => {
        for (const [headers, body] of [[{ ...firstParty, 'sec-fetch-site': 'same-site' }, undefined],
            [firstParty, { computerId, intent: 'warm' }]] as const) {
            state.previewUrl = async () => rebaseRequired;
            expect(await (await open(headers, body)).json()).toEqual(rebaseRequired);
            state.previewUrl = fence;
            expect((await open(headers, body)).status).toBe(500);
        }
        expect(state.advance).not.toHaveBeenCalled();
    });
});
