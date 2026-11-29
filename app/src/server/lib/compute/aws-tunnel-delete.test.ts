import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runWithTrace } from '../trace-context';
import { createWorkerTunnelClient } from './aws-enroll';
import { deleteTunnelLogged } from './aws-tunnel-delete';

const TRACE = 'aaaaaaaa-1111-4222-8333-444444444444';
const owner = { userId: '11111111-1111-4111-8111-111111111111' };
const request = { computerId: 'bbbbbbbb-2222-4333-8444-555555555555', sandboxId: 'guac-1111111111111111-bbbbbbbb22224333', generation: 7, leaseEpoch: 11 };
const lines = (info: { mock: { calls: unknown[][] } }) => info.mock.calls.map(c => String(c[0]))
    .filter(l => l.includes('"event":"aws-tunnel-delete"')).map(l => JSON.parse(l) as Record<string, unknown>);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('deleteTunnelLogged (TRACE-PLAN Phase 0: one line per tunnel delete)', () => {
    it('returns the Worker verdict unchanged and writes one bounded line with the site and trace', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        const tunnels = { deleteTunnel: vi.fn(async () => ({ ok: false, status: 409 })) };
        const result = await runWithTrace(TRACE, () => deleteTunnelLogged(tunnels, 'receipt_stop_fence', owner, request));
        expect(result).toEqual({ ok: false, status: 409 });
        expect(tunnels.deleteTunnel).toHaveBeenCalledExactlyOnceWith(owner, request);
        expect(lines(info)).toEqual([{ event: 'aws-tunnel-delete', site: 'receipt_stop_fence', computer: 'bbbbbbbb', generation: 7, leaseEpoch: 11,
            ok: false, status: 409, ms: expect.any(Number), trace: TRACE }]);
        // Never the sandbox id (it embeds the owner), the owner, or the full computer id.
        const raw = info.mock.calls.map(c => String(c[0])).join('\n');
        expect(raw).not.toMatch(/guac-|11111111|2222-4333/);
    });

    it('a transport failure (no status) and a rejection are both logged; the rejection still reaches the caller', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        await deleteTunnelLogged({ deleteTunnel: async () => ({ ok: false }) }, 'pool_adopt_stall', owner, request);
        const boom = new Error('boom');
        await expect(deleteTunnelLogged({ deleteTunnel: async () => { throw boom; } }, 'rebase_generation', owner, request)).rejects.toBe(boom);
        expect(lines(info)).toEqual([
            expect.objectContaining({ site: 'pool_adopt_stall', ok: false, status: null }),
            expect.objectContaining({ site: 'rebase_generation', ok: false, status: null, threw: true }),
        ]);
        expect(lines(info)[0]).not.toHaveProperty('trace');
    });

    it('a logging failure never changes the fence', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => { throw new Error('log sink down'); });
        await expect(deleteTunnelLogged({ deleteTunnel: async () => ({ ok: true, status: 200 }) }, 'guest_stop_release', owner, request))
            .resolves.toEqual({ ok: true, status: 200 });
    });

    it('every app deleteTunnel call goes through the logger (seven sites)', () => {
        const dir = path.dirname(new URL(import.meta.url).pathname);
        const sites: Record<string, string[]> = {
            'aws-receipts.ts': ['receipt_stop_fence', 'receipt_volume_release', 'guest_stop_release'],
            'aws-rebase-generation.ts': ['rebase_generation'], 'aws-failed-release-park.ts': ['failed_release_park'],
            'aws-pool-adopt-stall.ts': ['pool_adopt_stall'], 'aws-pool-release-recovery.ts': ['pool_release_recovery'],
        };
        for (const [file, names] of Object.entries(sites)) {
            const source = readFileSync(path.join(dir, file), 'utf8');
            expect(source, file).not.toMatch(/\.deleteTunnel\(/);
            for (const name of names) expect(source, file).toContain(`deleteTunnelLogged(deps.tunnels, '${name}'`);
        }
    });
});

describe('the GW-1 tunnel client forwards the session trace in its own header', () => {
    it('x-ezil-trace inside a trace, nothing outside; never as a correlation or request id', async () => {
        const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
        const client = createWorkerTunnelClient({ workerUrl: 'https://worker.test', secret: 's'.repeat(32), fetch: fetch as unknown as typeof globalThis.fetch });
        await runWithTrace(TRACE, () => client.deleteTunnel(owner, request));
        await client.deleteTunnel(owner, request);
        const headers = fetch.mock.calls.map(call => new Headers((call as unknown as [string, RequestInit])[1].headers));
        expect(headers[0]!.get('x-ezil-trace')).toBe(TRACE);
        expect(headers[1]!.get('x-ezil-trace')).toBeNull();
        for (const h of headers) {
            expect(h.get('x-correlation-id')).toBeNull();
            expect(h.get('x-request-id')).toBeNull();
            expect(h.get('x-ezil-auth')).toBeTruthy();
        }
    });
});
