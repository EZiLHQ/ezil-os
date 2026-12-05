import { createHash, createHmac } from 'node:crypto';
import { initTRPC } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const userId = '11111111-1111-4111-8111-111111111111';
const otherUser = '33333333-3333-4333-8333-333333333333';
const computerId = '22222222-2222-4222-8222-222222222222';
const SECRET = 'test-secret';
const state = vi.hoisted(() => ({ signedIn: true, owned: true, placementOwner: '', provider: 'aws-ec2', withPlacement: true }));
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => ({ now: () => new Date(), config: {} }) }));
vi.mock('@/server/billing/v2/compute-access', () => ({ gateComputerStart: async () => ({ allowed: true }) }));
vi.mock('@/server/billing/v2/compute-meter-observation', () => ({ recordComputeMeter: async () => 'ok' }));
vi.mock('@/server/api/trpc', async () => {
    const { createFakePlacementDb, placementRow } = await import('@/server/lib/compute/fake-placement-db.test-support');
    const t = initTRPC.context<{ user: { id: string } | null; db: unknown }>().create();
    return { createTRPCRouter: t.router, protectedProcedure: t.procedure,
        createTRPCContext: async () => {
            const fake = createFakePlacementDb({ placements: state.withPlacement ? [placementRow({
                computer_id: computerId, owner_user_id: state.placementOwner || userId, provider: state.provider,
                workspace_store: state.provider === 'aws-ec2' ? 'ebs' : 'r2', state: 'RUNNING', generation: 7, lease_epoch: 11,
            })] : [] });
            return { user: state.signedIn ? { id: userId } : null,
                db: { ...fake.db, query: { computers: { findFirst: async () => state.owned ? { id: computerId } : undefined } } } };
        } };
});
vi.mock('@/server/api/root', async () => {
    const { computerRouter } = await import('@/server/api/routers/computer');
    return { appRouter: { createCaller: (ctx: Parameters<typeof computerRouter.createCaller>[0]) => ({
        computer: computerRouter.createCaller(ctx),
    }) } };
});

import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { POST } from './route';

const sandboxId = deriveGuacamoleSandboxId(userId, computerId);
const request = (body = JSON.stringify({ computerId })) =>
    new Request('https://app.example/api/shell/claude-panel-intent', { method: 'POST', body });
const delivered = (operationId: string, notAfter = 1_800_000_000_000) =>
    Response.json({ ok: true, outcome: 'intent_delivered', operationId, notAfter }, { status: 201 });
const sent = () => vi.mocked(fetch).mock.calls.map(([url, init]) => ({ url: String(url), init: init! }));

beforeEach(() => {
    Object.assign(state, { signedIn: true, owned: true, placementOwner: '', provider: 'aws-ec2', withPlacement: true });
    vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://worker.example');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', SECRET);
    vi.stubEnv('EZIL_CLAUDE_PANEL_FOREGROUND_MODEL', 'claude-sonnet-5-5');
    vi.stubEnv('EZIL_CLAUDE_PANEL_SMALL_MODEL', 'claude-haiku-5-5');
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) =>
        delivered(JSON.parse(String(init?.body)).operationId)));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Open Claude Code with EZiL: auth and ownership before any Worker call', () => {
    it('a signed-out caller is 401 before the body is read', async () => {
        state.signedIn = false;
        expect((await POST(request('not json'))).status).toBe(401);
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each(['not json', '[]', JSON.stringify({}), JSON.stringify({ computerId: 'x' }),
        JSON.stringify({ computerId, models: { foreground: 'claude-opus-5-5', small: 'claude-haiku-5-5' } }),
        JSON.stringify({ computerId, operationId: '44444444-4444-4444-8444-444444444444' })])(
        'a malformed body or one naming anything but the computer is 400: %s', async (body) => {
            expect((await POST(request(body))).status).toBe(400);
            expect(fetch).not.toHaveBeenCalled();
        });

    it('another user\'s computer is 404', async () => {
        state.owned = false;
        expect((await POST(request())).status).toBe(404);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('a placement owned by someone else is 404, never their sandbox', async () => {
        state.placementOwner = otherUser;
        expect((await POST(request())).status).toBe(404);
        expect(fetch).not.toHaveBeenCalled();
    });

    it.each([['no placement (Cloudflare)', { withPlacement: false }], ['a Cloudflare placement', { provider: 'cloudflare' }]])(
        '%s is refused as unsupported', async (_label, over) => {
            Object.assign(state, over);
            const response = await POST(request());
            expect(response.status).toBe(409);
            expect(await response.json()).toMatchObject({ error: { code: 'claude_panel_unsupported' } });
            expect(fetch).not.toHaveBeenCalled();
        });

    it.each([['unset', ''], ['invalid', 'gpt-x'], ['equal to the foreground model', 'claude-sonnet-5-5']])(
        'without valid panel models (%s) the action is not enabled', async (_label, small) => {
            vi.stubEnv('EZIL_CLAUDE_PANEL_SMALL_MODEL', small);
            const response = await POST(request());
            expect(response.status).toBe(409);
            expect(await response.json()).toMatchObject({ error: { code: 'claude_panel_not_enabled' } });
            expect(fetch).not.toHaveBeenCalled();
        });
});

describe('Open Claude Code with EZiL: one signed owner intent per click', () => {
    it('POSTs exactly {operationId, models} to the sandbox\'s panel-intent route, signed for the placement owner', async () => {
        const response = await POST(request());
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const answer = await response.json() as { ok: boolean; operationId: string; notAfter: number };
        const [{ url, init }] = sent();
        expect(sent()).toHaveLength(1);
        expect(url).toBe(`https://worker.example/sandbox/${sandboxId}/panel-intent`);
        expect(init.method).toBe('POST');
        expect(init.redirect).toBe('error');
        const body = String(init.body);
        const parsed = JSON.parse(body);
        expect(Object.keys(parsed).sort()).toEqual(['models', 'operationId']);
        expect(parsed.models).toEqual({ foreground: 'claude-sonnet-5-5', small: 'claude-haiku-5-5' });
        expect(parsed.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(answer).toEqual({ ok: true, operationId: parsed.operationId, notAfter: 1_800_000_000_000 });

        // The v2 envelope: the placement's owner, computer, generation and lease epoch, over the exact body sent.
        const token = (init.headers as Record<string, string>)['x-ezil-auth']!;
        const [v, claimsB64, sig] = token.split('.');
        expect(v).toBe('v2');
        const claims = JSON.parse(Buffer.from(claimsB64!, 'base64url').toString('utf8'));
        expect(claims).toMatchObject({ sandboxId, computerId, userId, provider: 'aws-ec2', store: '', generation: 7, leaseEpoch: 11 });
        const payload = ['v2', claims.ts, 'POST', `/sandbox/${sandboxId}/panel-intent`, sandboxId, computerId, userId,
            'aws-ec2', '', 7, 11, createHash('sha256').update(body).digest('hex')].join('|');
        expect(sig).toBe(createHmac('sha256', SECRET).update(payload).digest('hex'));
        // Nothing else rides along: no credential, no MAC, no owner or binding chosen by the app body.
        expect(JSON.stringify(answer)).not.toContain(SECRET);
        expect(body).not.toMatch(/ownerUserId|bootId|maxLaunches|notAfter|leaseEpoch/);
    });

    it('every click is a new operation; nothing is retried', async () => {
        await POST(request());
        await POST(request());
        const ids = sent().map(({ init }) => JSON.parse(String(init.body)).operationId);
        expect(ids).toHaveLength(2);
        expect(ids[0]).not.toBe(ids[1]);
    });

    it.each([
        [Response.json({ ok: false, error: 'panel_intent_disabled' }, { status: 404 }), 409, 'claude_panel_not_enabled'],
        [Response.json({ ok: false, outcome: 'model_not_offered' }, { status: 403 }), 409, 'claude_panel_model_not_offered'],
        [Response.json({ ok: false, outcome: 'binding_mismatch' }, { status: 409 }), 409, 'claude_panel_computer_changed'],
        [Response.json({ ok: false, outcome: 'not_owner' }, { status: 403 }), 503, 'claude_panel_unavailable'],
        [Response.json({ ok: false, outcome: 'unauthorized' }, { status: 401 }), 503, 'claude_panel_unavailable'],
        [Response.json({ ok: false, outcome: 'panel_intent_unavailable' }, { status: 503 }), 503, 'claude_panel_unavailable'],
        [Response.json({ ok: true, outcome: 'intent_delivered', operationId: '44444444-4444-4444-8444-444444444444', notAfter: 1 },
            { status: 201 }), 503, 'claude_panel_unavailable'],
        [new Response('not json', { status: 201 }), 503, 'claude_panel_unavailable'],
    ])('a Worker answer that is not an exact delivery is one call and a distinct refusal (%#)', async (reply, status, code) => {
        vi.mocked(fetch).mockResolvedValueOnce(reply);
        const response = await POST(request());
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ error: { code } });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('a transport failure is unavailable, with one call', async () => {
        vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
        const response = await POST(request());
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: { code: 'claude_panel_unavailable' } });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('a missing Worker secret refuses before any call', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', '');
        expect((await POST(request())).status).toBe(503);
        expect(fetch).not.toHaveBeenCalled();
    });
});
