/**
 * Codex PR #200: an AWS computer's screen, focus and relay controls are signed v2 with
 * `provider: "aws-ec2"` and the placement's epoch, so the Worker can REFUSE them when the
 * tunnel is absent or fenced instead of waking a Cloudflare sandbox. Cloudflare computers
 * keep the exact legacy call (v1, the session user's sandbox name, no placement read).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { initTRPC, TRPCError } from '@trpc/server';

const spies = vi.hoisted(() => ({
    relay: vi.fn(), focus: vi.fn(), read: vi.fn(), set: vi.fn(), target: vi.fn(),
    /** The real requestGuacamoleFocusApp, for the procedure tests that run it against a stubbed Worker. */
    realFocus: undefined as unknown as (...args: unknown[]) => Promise<unknown>,
}));
// The real controlTargetFor, observed: a refused url must be answered before the placement is resolved.
vi.mock('@/server/lib/compute/aws-control-auth', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/server/lib/compute/aws-control-auth')>();
    return {
        ...actual,
        controlTargetFor: (...args: Parameters<typeof actual.controlTargetFor>) => {
            spies.target();
            return actual.controlTargetFor(...args);
        },
    };
});
// Billing effects are exercised in compute-dispatch.test.ts.
vi.mock('@/server/billing/deps', () => ({ getBillingDeps: () => ({ now: () => new Date() }) }));
vi.mock('@/server/billing/v2/compute-access', () => ({
    billingV2EntitlementReader: () => ({ read: async () => null }),
    gateComputerStart: async () => ({ allowed: true }),
}));
vi.mock('../trpc', () => {
    const t = initTRPC.context<{ user: { id: string } | null; db: unknown }>().create();
    return {
        createTRPCRouter: t.router,
        protectedProcedure: t.procedure.use(({ ctx, next }) => {
            if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' });
            return next({ ctx: { ...ctx, user: ctx.user } });
        }),
    };
});
vi.mock('@/server/lib/cloudflare-guacamole-provider', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    spies.realFocus = actual.requestGuacamoleFocusApp as typeof spies.realFocus;
    return {
        ...actual,
        requestRelayRefresh: spies.relay,
        requestGuacamoleFocusApp: spies.focus,
        readGuacamoleScreen: spies.read,
        requestGuacamoleScreen: spies.set,
        resolveCloudflareGuacamoleConfig: () => ({ isConfigured: true, workerUrl: 'https://worker.example', hasHmacSecret: true }),
    };
});

import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { createFakePlacementDb, placementRow } from '@/server/lib/compute/fake-placement-db.test-support';
import { cloudflareGuacamoleRouter } from './cloudflare-guacamole';

const userId = '11111111-1111-4111-8111-111111111111';
const other = '33333333-3333-4333-8333-333333333333';
const computerId = '22222222-2222-4222-8222-222222222222';
const runtimeId = 'a'.repeat(32);

function caller(placements: Record<string, unknown>[] = []) {
    const fake = createFakePlacementDb({ placements });
    const db = Object.assign(fake.db, { query: { computers: { findFirst: async () => ({ id: computerId }) } } });
    for (const s of [spies.relay, spies.focus, spies.read, spies.set]) s.mockReset();
    spies.relay.mockResolvedValue({ ok: true, runtimeId, expiresAt: Date.now() + 300_000 });
    spies.focus.mockResolvedValue({ ok: true });
    spies.read.mockResolvedValue({ ok: true, width: 1920, height: 1080 });
    spies.set.mockResolvedValue({ ok: true, width: 1920, height: 1080, verified: true });
    return { api: cloudflareGuacamoleRouter.createCaller({ user: { id: userId }, db } as never), statements: fake.statements };
}

/** Every control procedure; returns [sandboxName, auth] as each helper received them. */
async function forwarded(api: ReturnType<typeof caller>['api']) {
    await api.relayState({ computerId });
    await api.refreshRelay({ computerId, runtimeId });
    await api.focusApp({ computerId, app: 'chromium' });
    await api.getScreen({ computerId });
    await api.setScreen({ computerId, width: 1920, height: 1080 });
    return [
        [spies.relay.mock.calls[0]![2], spies.relay.mock.calls[0]![5]],
        [spies.relay.mock.calls[1]![2], spies.relay.mock.calls[1]![5]],
        [spies.focus.mock.calls[0]![2], spies.focus.mock.calls[0]![5]],
        [spies.read.mock.calls[0]![2], spies.read.mock.calls[0]![4]],
        [spies.set.mock.calls[0]![2], spies.set.mock.calls[0]![6]],
    ];
}

afterEach(() => vi.unstubAllEnvs());

describe('control calls: AWS computers are signed as AWS', () => {
    it('an aws-ec2 placement: every control carries v2 aws-ec2 claims for its epoch, on the owner-derived sandbox', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        const { api } = caller([placementRow({ computer_id: computerId, owner_user_id: userId, generation: 4, lease_epoch: 7, state: 'RUNNING' })]);
        const sid = deriveGuacamoleSandboxId(userId, computerId);
        for (const [sandboxName, auth] of await forwarded(api)) {
            expect(sandboxName).toBe(sid);
            expect(auth).toEqual({
                kind: 'v2',
                claims: { sandboxId: sid, computerId, userId, provider: 'aws-ec2', store: '', generation: 4, leaseEpoch: 7 },
            });
        }
    });

    it('placement reads off: the exact legacy call (v1) and no placement read', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        const { api, statements } = caller([placementRow({ computer_id: computerId, owner_user_id: userId })]);
        for (const [sandboxName, auth] of await forwarded(api)) {
            expect(sandboxName).toBe(deriveGuacamoleSandboxId(userId, computerId));
            expect(auth).toEqual({ kind: 'v1' });
        }
        expect(statements).toEqual([]);
    });

    it('a Cloudflare computer (no row, or a cloudflare row) keeps v1 with reads on', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        for (const rows of [[], [placementRow({ computer_id: computerId, owner_user_id: userId, provider: 'cloudflare', workspace_store: 'r2' })]]) {
            const { api } = caller(rows);
            for (const [, auth] of await forwarded(api)) expect(auth).toEqual({ kind: 'v1' });
        }
    });

    it('a CLOUDFLARE placement owned by someone else also looks absent: the owner check precedes the provider branch', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        // ezil_computers is user-writable: a re-keyed row passes assertOwnedComputer, but the
        // placement's owner_user_id is authoritative (C-2), same NOT_FOUND as routeComputer.
        const { api } = caller([placementRow({ computer_id: computerId, owner_user_id: other, provider: 'cloudflare', workspace_store: 'r2' })]);
        await expect(api.focusApp({ computerId, app: 'chromium' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(api.getScreen({ computerId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(api.relayState({ computerId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(spies.focus).not.toHaveBeenCalled();
        expect(spies.read).not.toHaveBeenCalled();
        expect(spies.relay).not.toHaveBeenCalled();
    });

    it('an AWS placement owned by someone else looks absent (NOT_FOUND) and nothing is forwarded', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        const { api } = caller([placementRow({ computer_id: computerId, owner_user_id: other })]);
        await expect(api.focusApp({ computerId, app: 'chromium' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(api.relayState({ computerId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(spies.focus).not.toHaveBeenCalled();
        expect(spies.relay).not.toHaveBeenCalled();
    });
});

describe('focusApp with a loopback url (Code localhost link -> Browser)', () => {
    /** A caller whose computers table answers "not yours" (assertOwnedComputer's NOT_FOUND). */
    function foreignCaller() {
        const fake = createFakePlacementDb({ placements: [] });
        const db = Object.assign(fake.db, { query: { computers: { findFirst: async () => undefined } } });
        spies.focus.mockReset();
        return cloudflareGuacamoleRouter.createCaller({ user: { id: userId }, db } as never);
    }

    it('forwards the canonical href as the LAST argument, on the owner-derived sandbox', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        const { api } = caller();
        const result = await api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3000/a?b=1#c' });
        expect(result).toMatchObject({ ok: true, app: 'chromium' });
        expect(spies.focus).toHaveBeenCalledTimes(1);
        const args = spies.focus.mock.calls[0]!;
        expect(args).toHaveLength(7);
        expect(args[2]).toBe(deriveGuacamoleSandboxId(userId, computerId));
        expect(args[3]).toBe('chromium');
        expect(args[5]).toEqual({ kind: 'v1' });
        expect(args[6]).toBe('http://localhost:3000/a?b=1#c');
    });

    it('forwards the CANONICAL form, not the raw string', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        const { api } = caller();
        await api.focusApp({ computerId, app: 'chromium', url: 'HTTP://LOCALHOST:5173' });
        expect(spies.focus.mock.calls[0]![6]).toBe('http://localhost:5173/');
    });

    it('positive control: no url is the exact six-argument legacy call', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        const { api } = caller();
        await api.focusApp({ computerId, app: 'chromium' });
        expect(spies.focus.mock.calls[0]).toHaveLength(6);
    });

    it('an AWS computer forwards the url too, signed v2 aws-ec2 (the Worker opens it only where the host advertises browserOpenUrl)', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        const { api } = caller([placementRow({ computer_id: computerId, owner_user_id: userId, generation: 4, lease_epoch: 7, state: 'RUNNING' })]);
        await api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3000/' });
        const args = spies.focus.mock.calls[0]!;
        expect((args[5] as { kind: string; claims: { provider: string } }).claims.provider).toBe('aws-ec2');
        expect(args[6]).toBe('http://localhost:3000/');
    });

    it.each([
        ['http://169.254.169.254/', 'invalid_url'],
        ['http://169.254.169.254:3000/latest/meta-data/', 'invalid_url'],
        ['http://10.0.0.1:3000/', 'invalid_url'],
        ['http://localhost.evil.com:3000/', 'invalid_url'],
        ['http://127.0.0.1.nip.io:3000/', 'invalid_url'],
        ['http://[::ffff:127.0.0.1]:3000/', 'invalid_url'],
        ['http://user:pw@localhost:3000/', 'invalid_url'],
        ['https://example.com/', 'invalid_url'],
        ['javascript:alert(1)', 'invalid_url'],
        ['http://localhost:3000/\nX', 'invalid_url'],
        ['', 'invalid_url'],
        ['http://localhost:9222/json/version', 'reserved_port'],
        ['http://localhost:8443/', 'reserved_port'],
        ['http://localhost/', 'reserved_port'],
    ])('refuses %s as a value (%s) with no placement read and no Worker call', async (url, error) => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        const row = () => [placementRow({ computer_id: computerId, owner_user_id: userId })];
        // Positive control: a VALID url resolves the control target exactly once and reaches the Worker.
        spies.target.mockReset();
        const valid = caller(row());
        await valid.api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3000/' });
        expect(spies.focus).toHaveBeenCalledTimes(1);
        expect(spies.target).toHaveBeenCalledTimes(1);
        spies.target.mockReset();
        const { api, statements } = caller(row());
        const result = await api.focusApp({ computerId, app: 'chromium', url });
        expect(result).toMatchObject({ ok: false, app: 'chromium', error, provider: 'cloudflare-guacamole' });
        expect(typeof (result as { correlationId?: unknown }).correlationId).toBe('string');
        expect(spies.focus).not.toHaveBeenCalled();
        // The owner check ran (it reads the placement); the control target was never resolved.
        expect(statements.length).toBeGreaterThan(0);
        expect(spies.target).not.toHaveBeenCalled();
    });

    it('a url over 2048 characters, or not a string, is a zod BAD_REQUEST with no Worker call', async () => {
        const { api } = caller();
        await expect(api.focusApp({ computerId, app: 'chromium', url: `http://localhost:3000/${'a'.repeat(2048)}` }))
            .rejects.toMatchObject({ code: 'BAD_REQUEST' });
        await expect(api.focusApp({ computerId, app: 'chromium', url: 42 as unknown as string }))
            .rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(spies.focus).not.toHaveBeenCalled();
    });

    it('the owner check runs first: a foreign computer is NOT_FOUND even with a valid or invalid url, no Worker call', async () => {
        const api = foreignCaller();
        await expect(api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3000/' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(api.focusApp({ computerId, app: 'chromium', url: 'http://169.254.169.254/' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(spies.focus).not.toHaveBeenCalled();
    });

    it('a foreign AWS placement is NOT_FOUND with a url too, nothing forwarded', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        const { api } = caller([placementRow({ computer_id: computerId, owner_user_id: other })]);
        await expect(api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3000/' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(spies.focus).not.toHaveBeenCalled();
    });
});

describe('focusApp against the Worker\'s answer (the real provider, a stubbed Worker)', () => {
    afterEach(() => vi.unstubAllGlobals());

    /** A caller whose focus helper is the REAL requestGuacamoleFocusApp, the Worker answering `answer` with 200. */
    function realCaller(answer: Record<string, unknown>, placements: Record<string, unknown>[] = []) {
        const c = caller(placements);
        spies.focus.mockImplementation(spies.realFocus);
        const worker = vi.fn(async () => Response.json(answer));
        vi.stubGlobal('fetch', worker);
        return { ...c, worker };
    }
    const workerBody = (worker: ReturnType<typeof vi.fn>) => (worker.mock.calls[0] as unknown as [string, RequestInit])[1].body;

    const awsRows = () => [placementRow({ computer_id: computerId, owner_user_id: userId, generation: 4, lease_epoch: 7, state: 'RUNNING' })];

    it('an AWS computer: an older Worker\'s url-blind {ok:true} (no `opened`) is focus_unsupported, so the shell keeps Code', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        for (const answer of [{ ok: true, sandboxId: 'guac-x', app: 'chromium' }, { ok: true, opened: false }, { ok: true, opened: 'true' }]) {
            const { api, worker } = realCaller(answer, awsRows());
            const result = await api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3002/a' });
            expect(result).toMatchObject({ ok: false, app: 'chromium', error: 'focus_unsupported', provider: 'cloudflare-guacamole' });
            expect(worker).toHaveBeenCalledTimes(1);
            expect(workerBody(worker)).toBe('{"app":"chromium","url":"http://localhost:3002/a"}');
        }
    });

    it.each([
        ['placement reads off', undefined, [] as Record<string, unknown>[]],
        ['no row', '1', [] as Record<string, unknown>[]],
        ['a cloudflare row', '1', [placementRow({ computer_id: computerId, owner_user_id: userId, provider: 'cloudflare', workspace_store: 'r2' })]],
    ])('a Cloudflare computer (v1, %s): a url is focus_unsupported with NO Worker call (the Worker requires v2)', async (_, reads, rows) => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        if (reads) vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', reads);
        for (const url of ['http://localhost:3002/a', 'http://localhost:4173/']) {
            const { api, worker } = realCaller({ ok: true, sandboxId: 'guac-x', app: 'chromium', opened: true }, rows);
            const result = await api.focusApp({ computerId, app: 'chromium', url });
            expect(result).toMatchObject({ ok: false, app: 'chromium', error: 'focus_unsupported', provider: 'cloudflare-guacamole' });
            expect(worker).not.toHaveBeenCalled();
        }
    });

    it.each(['http://localhost:3002/a', 'http://localhost:3000/', 'http://localhost:4173/'])(
        'positive control: an AWS computer (v2) forwards %s and a Worker that says `opened: true` is ok',
        async (url) => {
            vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
            vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
            const { api, worker } = realCaller({ ok: true, sandboxId: 'guac-x', app: 'chromium', opened: true }, awsRows());
            const result = await api.focusApp({ computerId, app: 'chromium', url });
            expect(result).toMatchObject({ ok: true, app: 'chromium', provider: 'cloudflare-guacamole' });
            expect(result.error).toBeUndefined();
            expect(worker).toHaveBeenCalledTimes(1);
            expect(workerBody(worker)).toBe(JSON.stringify({ app: 'chromium', url }));
        },
    );

    it('without a url: unchanged, the bare {ok:true} is ok and the body is exactly {"app":"chromium"}', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        const { api, worker } = realCaller({ ok: true, sandboxId: 'guac-x', app: 'chromium' });
        const result = await api.focusApp({ computerId, app: 'chromium' });
        expect(Object.keys(result).sort()).toEqual(['app', 'correlationId', 'error', 'ok', 'provider']);
        expect(result).toMatchObject({ ok: true, app: 'chromium', provider: 'cloudflare-guacamole' });
        expect(result.error).toBeUndefined();
        expect(workerBody(worker)).toBe('{"app":"chromium"}');
    });

    it('a Worker refusal keeps its own error (focus_unsupported from an AWS host without the op, browser_open_failed)', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'test-only-secret');
        vi.stubEnv('EZIL_COMPUTE_PLACEMENT_READS', '1');
        for (const error of ['focus_unsupported', 'browser_open_failed']) {
            const { api } = realCaller({ ok: false, error }, awsRows());
            expect(await api.focusApp({ computerId, app: 'chromium', url: 'http://localhost:3002/' })).toMatchObject({ ok: false, error });
        }
    });
});
