import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY, REBASE_RELEASE_REGISTRY_CAPACITY } from '@/server/lib/compute/aws-rebase-release';
import { GET } from './route';

afterEach(() => vi.unstubAllEnvs());

const deployments = (namespace: string) => JSON.stringify({ 'ap-south-1': { region: 'ap-south-1', namespace, releases: [] } });

describe('GET /api/health', () => {
    it('reports the deployed commit and is never cached', async () => {
        vi.stubEnv('EZIL_GIT_SHA', '40064294a1b2c3d4e5f60718293a4b5c6d7e8f90');
        vi.stubEnv('EZIL_AWS_LIFECYCLE_DEPLOYMENTS', deployments('mum'));
        const res = GET();
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ ok: true, sha: '40064294a1b2c3d4e5f60718293a4b5c6d7e8f90', registryCapacity: 52 });
    });

    it('reports the registry capacity the running parsers enforce for its namespace, not a configured value', async () => {
        vi.stubEnv('EZIL_GIT_SHA', '40064294a1b2c3d4e5f60718293a4b5c6d7e8f90');
        vi.stubEnv('EZIL_REGISTRY_CAPACITY', '99');
        vi.stubEnv('EZIL_AWS_LIFECYCLE_DEPLOYMENTS', deployments('mum'));
        const body = await GET().json();
        expect(body.registryCapacity).toBe(REBASE_RELEASE_REGISTRY_CAPACITY);
        expect(Number.isSafeInteger(body.registryCapacity)).toBe(true);
    });

    it('keeps the existing 48 for production, an unreadable map or no deployments (staging-only 52)', async () => {
        for (const value of [deployments('prd'), JSON.stringify({ 'ap-south-1': { namespace: 'mum' }, 'eu-west-1': { namespace: 'prd' } }), '{', '']) {
            vi.stubEnv('EZIL_AWS_LIFECYCLE_DEPLOYMENTS', value);
            expect((await GET().json()).registryCapacity).toBe(PRODUCTION_REBASE_RELEASE_REGISTRY_CAPACITY);
        }
        vi.unstubAllEnvs();
        expect((await GET().json()).registryCapacity).toBe(48);
    });

    it('falls back to the Vercel commit', async () => {
        vi.stubEnv('EZIL_GIT_SHA', '');
        vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abcdef1');
        expect(await GET().json()).toEqual({ ok: true, sha: 'abcdef1', registryCapacity: 48 });
    });

    it('never echoes a value that is not a commit SHA', async () => {
        vi.stubEnv('EZIL_GIT_SHA', 'sk_test_not-a-sha');
        vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '');
        expect(await GET().json()).toEqual({ ok: true, sha: null, registryCapacity: 48 });
    });
});
