import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyPreviewTokenV2 } from '../../../../worker/src/hmac';
import { NO_EDITOR_ANSWER } from './operations';
import { admitProfileEditor } from './editor-admission';

const h = vi.hoisted(() => ({ owned: vi.fn(), placement: vi.fn(), models: vi.fn() }));
vi.mock('@/server/api/routers/computer-store', () => ({ findDefaultLiveComputer: h.owned }));
vi.mock('@/server/lib/compute/placement', () => ({ readPlacement: h.placement }));
vi.mock('@/server/agent-session/control-store', () => ({ listModels: h.models }));

const userId = '11111111-1111-4111-8111-111111111111';
const computerId = '22222222-2222-4222-8222-222222222222';
const worker = 'https://api-desktop-staging.ezil.work';
const secret = 'a-test-secret';
const route = '/sandbox/guac-1111111111114111-2222222222224222/profile-editor-admission';
const admitted = (provider: 'aws-ec2' | 'cloudflare' = 'cloudflare', forEditor = false) =>
    admitProfileEditor({} as never, userId, computerId, provider, { forEditor });
const record = { provider: 'cloudflare', generation: 1, leaseEpoch: 0, state: 'STOPPED' };
const fetcher = vi.fn<typeof fetch>();
function reply(requiresRestart: boolean) {
    return Response.json({ ok: true, expiresAt: Date.now() + 60_000, requiresRestart });
}

beforeEach(() => {
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', worker);
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', secret);
    vi.stubEnv('EZIL_UNIVERSE_PROFILE_TOOLS', 'enabled');
    vi.stubEnv('EZIL_DELEGATION_AUDIENCE', 'https://os-staging.ezil.work');
    h.owned.mockReset().mockResolvedValue({ id: computerId, userId });
    h.placement.mockReset().mockResolvedValue({ record });
    h.models.mockReset().mockResolvedValue({ catalog: 'unavailable', reason: NO_EDITOR_ANSWER });
    vi.stubGlobal('fetch', fetcher.mockReset().mockImplementation(async () => reply(false)));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('signed staging editor admission', () => {
    it.each([0, 1])('signs the exact placement generation %d, full account, computer, sandbox, path and bytes', async generation => {
        h.placement.mockResolvedValue({ record: { ...record, generation } });
        expect(await admitted()).toEqual({ allowed: true, generation });
        const [url, init] = fetcher.mock.calls[0]!;
        expect(String(url)).toBe(worker + route);
        expect(init).toMatchObject({ redirect: 'error', method: 'POST', body: '{"purpose":"universe-profile-editor-v1"}' });
        expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), secret, {
            method: 'POST', path: route, body: String(init!.body),
        })).toMatchObject({ ok: true, claims: { userId, computerId, provider: 'cloudflare', store: '', generation, leaseEpoch: 0 } });
    });

    it('never asks the owner to stop a cold computer, never restarts a warm one, and refuses a stale admission', async () => {
        fetcher.mockResolvedValueOnce(reply(true));
        expect(await admitted()).toEqual({ allowed: false, reason: 'editor_owner_restart_required' });
        fetcher.mockResolvedValueOnce(Response.json({ ok: true, expiresAt: 1, requiresRestart: false }));
        expect(await admitted()).toEqual({ allowed: false, reason: 'editor_admission_unavailable' });
        fetcher.mockResolvedValueOnce(Response.json({}, { status: 403 }));
        expect(await admitted()).toEqual({ allowed: false, reason: 'editor_admission_refused' });
    });

    it('rejects off-origin, nondefault, reassigned, leased and moving computers before the worker call', async () => {
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', worker + '.example');
        expect((await admitted()).allowed).toBe(false);
        vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', worker);
        h.owned.mockResolvedValueOnce({ id: userId, userId }).mockResolvedValueOnce({ id: computerId, userId: computerId });
        expect((await admitted()).allowed).toBe(false);
        expect((await admitted()).allowed).toBe(false);
        for (const patch of [{ provider: 'aws-ec2' }, { generation: 2 }, { leaseEpoch: 1 }, { state: 'MIGRATING' }]) {
            h.placement.mockResolvedValueOnce({ record: { ...record, ...patch } });
            expect((await admitted()).allowed).toBe(false);
        }
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('an explicit request always asks for the private workbench, over a connected editor too, and never on AWS', async () => {
        h.models.mockResolvedValue({ catalog: 'available', accountScoped: true });
        expect(await admitted('cloudflare', true)).toEqual({ allowed: true, generation: 1 });
        expect(h.models).not.toHaveBeenCalled();
        const [url, init] = fetcher.mock.calls[0]!;
        expect(String(url)).toBe(worker + route);
        expect(init).toMatchObject({ redirect: 'error', method: 'POST', body: '{"purpose":"universe-profile-agent-v1"}' });
        expect(await verifyPreviewTokenV2(new Headers(init!.headers).get('x-ezil-auth'), secret, {
            method: 'POST', path: route, body: String(init!.body),
        })).toMatchObject({ ok: true, claims: { userId, computerId, provider: 'cloudflare', store: '', generation: 1, leaseEpoch: 0 } });
        fetcher.mockResolvedValueOnce(reply(true));
        expect(await admitted('cloudflare', true)).toEqual({ allowed: false, reason: 'editor_owner_restart_required' });
        h.placement.mockResolvedValue({ record: { ...record, provider: 'aws-ec2' } });
        expect(await admitted('aws-ec2', true)).toEqual({ allowed: true, reason: 'aws_static_editor_targets_only' });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('retains connected static editors and normal AWS starts without requesting dynamic AWS admission', async () => {
        h.models.mockResolvedValue({ catalog: 'available', accountScoped: true });
        expect(await admitted()).toEqual({ allowed: true, generation: 1 });
        h.placement.mockResolvedValue({ record: { ...record, provider: 'aws-ec2' } });
        expect(await admitted('aws-ec2')).toEqual({ allowed: true });
        h.models.mockResolvedValue({ catalog: 'unavailable', reason: NO_EDITOR_ANSWER });
        expect(await admitted('aws-ec2')).toEqual({ allowed: true, reason: 'aws_static_editor_targets_only' });
        expect(fetcher).not.toHaveBeenCalled();
    });
});
