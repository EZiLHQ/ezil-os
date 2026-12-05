import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlacementDb, placementRow } from '@/server/lib/compute/fake-placement-db.test-support';
import { pinCloudflarePlacement } from '@/server/lib/compute/placement';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';

const dialect = new PgDialect();
const holder = vi.hoisted(() => ({ db: null as unknown as { execute(q: SQL): Promise<unknown> } }));
vi.mock('@/server/db', () => ({ db: { execute: (q: SQL) => holder.db.execute(q) } }));

import { resolveCloudflareBrowserTarget, resolveProfileBrowserTarget, resolveShellBrowserToolsTarget } from './target';
import { PROFILE_BROWSER_ORIGIN } from './contract';

const computerId = '11111111-1111-4111-8111-111111111111';
const owner = '22222222-2222-4222-8222-222222222222';
const stranger = '33333333-3333-4333-8333-333333333333';
const principal = { userId: owner, clientId: 'client-test' };

// The fake placement db does not model `ezil_computers` ownership reads for the browser resolver, so answer that
// one tagged statement from the seeded computer and delegate every placement statement to the fake store.
function install(seed: Parameters<typeof createFakePlacementDb>[0], owned = true) {
    const fake = createFakePlacementDb(seed);
    holder.db = {
        execute: (q: SQL) => {
            return dialect.sqlToQuery(q).sql.includes('browser:owned-now') ? Promise.resolve(owned ? [{ owned: 1 }] : []) : fake.db.execute(q);
        },
    };
    return fake;
}
const row = (over: Record<string, unknown> = {}) => placementRow({
    computer_id: computerId, owner_user_id: owner, provider: 'cloudflare', workspace_store: 'r2', state: 'STOPPED', ...over,
});

describe('Cloudflare browser target resolver', () => {
    beforeEach(() => { holder.db = null as never; });

    it('accepts the row pinCloudflarePlacement actually writes (generation 1, lease epoch 0)', async () => {
        const fake = install({ computers: [{ id: computerId, user_id: owner }] });
        await pinCloudflarePlacement(fake.db, { computerId, userId: owner });
        expect(fake.placements).toHaveLength(1);
        expect(fake.placements[0]).toMatchObject({ provider: 'cloudflare', state: 'STOPPED' });
        expect(Number(fake.placements[0]!.generation)).toBe(1);
        expect(Number(fake.placements[0]!.lease_epoch)).toBe(0);
        const target = await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1');
        expect(target).toEqual({ sandboxId: deriveGuacamoleSandboxId(owner, computerId), binding: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });

    it.each([['STOPPED'], ['RUNNING']])('accepts a %s canonical row and the legacy 0/0 row, binding purpose and client', async (state) => {
        install({ placements: [row({ state })] });
        const canonical = await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1');
        expect(canonical).not.toBeNull();
        expect(await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-open-url-v1')).not.toEqual(canonical);
        expect(await resolveCloudflareBrowserTarget({ ...principal, clientId: 'other' }, computerId, 'ezil-browser-observe-v1')).not.toEqual(canonical);
        install({ placements: [row({ state, generation: 0, lease_epoch: 0 })] });
        expect(await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1')).toMatchObject({ sandboxId: canonical!.sandboxId });
    });

    it('binding changes when the placement row is updated, so a mid-request move is refused by the receiver', async () => {
        install({ placements: [row()] });
        const before = await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1');
        install({ placements: [row({ updated_at: new Date('2026-10-14T00:00:00Z') })] });
        const after = await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1');
        expect(after!.binding).not.toBe(before!.binding);
    });

    it.each([
        ['moved generation 2', { generation: 2 }],
        ['moved generation 3 epoch 1', { generation: 3, lease_epoch: 1 }],
        ['leased generation 1 epoch 1', { lease_epoch: 1 }],
        ['legacy generation 0 with epoch 1', { generation: 0, lease_epoch: 1 }],
        ['AWS provider with a valid-looking counter pair', { provider: 'aws-ec2', workspace_store: 'ebs' }],
        ['PROVISIONING state', { state: 'PROVISIONING' }],
        ['RETIRED state', { state: 'RETIRED' }],
        ['foreign owner', { owner_user_id: stranger }],
    ])('fails closed on %s', async (_label, over) => {
        install({ placements: [row(over)] });
        expect(await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1')).toBeNull();
    });

    it('fails closed when the computer is not owned now or no placement row exists', async () => {
        install({ placements: [row()] }, false);
        expect(await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1')).toBeNull();
        install({});
        expect(await resolveCloudflareBrowserTarget(principal, computerId, 'ezil-browser-observe-v1')).toBeNull();
    });
});


describe('first-party AWS browser target resolver', () => {
    const builder = { userId: owner, clientId: PROFILE_BROWSER_ORIGIN };
    const expires = new Date(Date.now() + 3600_000);
    const aws = (over: Record<string, unknown> = {}) => row({ provider: 'aws-ec2', workspace_store: 'ebs', state: 'RUNNING',
        generation: 4, lease_epoch: 9, instance_id: 'i-11111111111111111', volume_id: 'vol-22222222222222222',
        fence_token: '44444444-4444-4444-8444-444444444444', lease_until: expires, ...over });
    const resolve = () => resolveProfileBrowserTarget(builder, computerId);

    it('binds the verified first-party owner, computer and exact lease while keeping both delegated resolvers closed', async () => {
        install({ placements: [aws()] });
        expect(await resolve()).toEqual({ sandboxId: deriveGuacamoleSandboxId(owner, computerId),
            binding: expect.stringMatching(/^[0-9a-f]{64}$/), aws: { generation: 4, leaseEpoch: 9 } });
        expect(await resolveProfileBrowserTarget(principal, computerId)).toBeNull();
        expect(await resolveCloudflareBrowserTarget(builder, computerId, 'ezil-browser-observe-v1')).toBeNull();
        expect(await resolveCloudflareBrowserTarget(builder, computerId, 'ezil-browser-open-url-v1')).toBeNull();
        install({ placements: [aws()] }, false);
        expect(await resolve()).toBeNull();
    });

    it('keeps a retained tab across a normal lease renewal but invalidates it on a change of host, disk, epoch or fence', async () => {
        install({ placements: [aws()] });
        const previous = await resolve();
        install({ placements: [aws({ lease_until: new Date(expires.getTime() + 3600_000), updated_at: expires, presence_at: expires })] });
        expect(await resolve()).toEqual(previous);
        for (const change of [{ generation: 5 }, { lease_epoch: 10 }, { instance_id: 'i-33333333333333333' },
            { volume_id: 'vol-33333333333333333' }, { fence_token: '55555555-5555-4555-8555-555555555555' },
            { tunnel_id: 'different-tunnel' }]) {
            install({ placements: [aws(change)] });
            expect((await resolve())!.binding).not.toBe(previous!.binding);
        }
    });

    it.each([
        ['missing volume', { volume_id: null }], ['invalid instance', { instance_id: 'other-host' }], ['missing fence', { fence_token: null }],
        ['no live lease', { lease_until: null }], ['expired lease', { lease_until: new Date(0) }], ['missing lease epoch', { lease_epoch: 0 }],
        ['invalid generation', { generation: 0 }], ['stopped', { state: 'STOPPED' }], ['foreign owner', { owner_user_id: stranger }],
        ['unfinished lifecycle', { lifecycle_job_id: '55555555-5555-4555-8555-555555555555' }],
        ['failed enrollment', { last_error: 'enroll_tunnel_failed' }], ['pending enrollment', { enroll_nonce_hash: 'pending' }],
    ])('refuses %s', async (_label, change) => {
        install({ placements: [aws(change)] });
        expect(await resolve()).toBeNull();
    });
});

describe('EZiL Browser app tools target resolver', () => {
    const expires = new Date(Date.now() + 3600_000);
    const aws = (over: Record<string, unknown> = {}) => row({ provider: 'aws-ec2', workspace_store: 'ebs', state: 'RUNNING',
        generation: 4, lease_epoch: 9, instance_id: 'i-11111111111111111', volume_id: 'vol-22222222222222222',
        fence_token: '44444444-4444-4444-8444-444444444444', lease_until: expires, ...over });
    const login = { issuer: 'https://id.ezil.work/', subject: 'auth0|owner', sessionId: 'login-a' };
    const resolve = (signed = login, userId = owner) => resolveShellBrowserToolsTarget(userId, computerId, signed);

    it('binds the signed login, owner, computer and live AWS placement, distinct from the Profile binding', async () => {
        install({ placements: [aws()] });
        const target = await resolve();
        expect(target).toEqual({ sandboxId: deriveGuacamoleSandboxId(owner, computerId),
            binding: expect.stringMatching(/^[0-9a-f]{64}$/), aws: { generation: 4, leaseEpoch: 9 } });
        expect(target!.binding).not.toBe((await resolveProfileBrowserTarget({ userId: owner, clientId: PROFILE_BROWSER_ORIGIN }, computerId))!.binding);
        for (const other of [{ ...login, sessionId: 'login-b' }, { ...login, subject: 'auth0|other' }, { ...login, issuer: 'https://other/' }]) {
            expect((await resolve(other))!.binding).not.toBe(target!.binding);
        }
        for (const change of [{ generation: 5 }, { lease_epoch: 10 }, { instance_id: 'i-33333333333333333' }, { tunnel_id: 'different-tunnel' }]) {
            install({ placements: [aws(change)] });
            expect((await resolve())!.binding).not.toBe(target!.binding);
        }
    });

    it.each([
        ['a Cloudflare placement (no fallback)', row({ state: 'RUNNING' })], ['a stopped AWS computer', aws({ state: 'STOPPED' })],
        ['an expired lease', aws({ lease_until: new Date(0) })], ['a foreign owner', aws({ owner_user_id: stranger })],
        ['an unfinished lifecycle', aws({ lifecycle_job_id: '55555555-5555-4555-8555-555555555555' })],
    ])('refuses %s', async (_label, placement) => {
        install({ placements: [placement] });
        expect(await resolve()).toBeNull();
    });

    it('refuses a computer the caller does not own now', async () => {
        install({ placements: [aws()] }, false);
        expect(await resolve()).toBeNull();
    });
});
