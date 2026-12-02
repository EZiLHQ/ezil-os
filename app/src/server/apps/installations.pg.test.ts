import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TRPCError } from '@trpc/server';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '@/server/db/schema';
import { appCatalog } from '../../../../sdk/src/catalog';
import { installFromSource, installedApps, installApp, openApp, uninstallApp, type InstallScope } from './installations';

const worker = vi.hoisted(() => vi.fn());
vi.mock('./worker', () => ({ requestAppAction: worker }));

const url = process.env.EZIL_PG_TEST_URL;
if (url && (process.env.EZIL_PG_TEST_DISPOSABLE !== '1' || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))) {
    throw new Error('Install tests require a disposable local PostgreSQL database');
}

describe.skipIf(!url)('installation state in PostgreSQL', () => {
    const ns = 'apps_' + randomUUID().replaceAll('-', '');
    const client = url ? postgres(url, { max: 3, connection: { search_path: ns }, onnotice: () => {} }) : null!;
    const computer = { computerId: randomUUID(), userId: randomUUID() };
    const scope: InstallScope = { db: client && drizzle(client, { schema }), computer, target: { sandboxName: 'fixture', auth: { kind: 'v1' } } };
    const manifest = appCatalog[0]!;
    beforeAll(async () => {
        await client.unsafe(`CREATE SCHEMA ${ns};
            DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
            DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
            CREATE TABLE ${ns}.ezil_computers (id uuid PRIMARY KEY);`);
        const ddl = readFileSync(new URL('../../../drizzle/0044_app_installations.sql', import.meta.url), 'utf8').replaceAll('public.', ns + '.');
        await client.unsafe(ddl);
        await client`INSERT INTO ezil_computers VALUES (${computer.computerId})`;
    });
    afterAll(async () => {
        await client.unsafe(`DROP SCHEMA ${ns} CASCADE`);
        await client.end();
    });

    it('records progress, handles a racing install, and permits retry after a checksum failure', async () => {
        let release!: () => void;
        const response = new Promise<void>((resolve) => { release = resolve; });
        worker.mockImplementationOnce(async () => {
            await response;
            throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'apps_checksum_mismatch' });
        });
        const pending = installApp(scope, manifest, true);
        await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
        expect(await installedApps(scope)).toMatchObject([{ state: 'installing' }]);
        expect(await installApp(scope, manifest, true)).toMatchObject({ state: 'installing' });
        expect(worker).toHaveBeenCalledTimes(1);
        await expect(uninstallApp(scope, manifest.id)).rejects.toThrow('apps_operation_in_progress');
        release();
        await expect(pending).rejects.toThrow('apps_checksum_mismatch');
        expect(await installedApps(scope)).toMatchObject([{ state: 'failed', error: 'apps_checksum_mismatch' }]);
        expect(await installApp(scope, manifest, true)).toMatchObject({ state: 'installed', error: null });
        await expect(installApp(scope, { ...manifest, entry: 'another' }, true)).rejects.toThrow('apps_uninstall_first');
        expect(await openApp(scope, manifest.id)).toEqual(manifest.open);
        expect(await uninstallApp(scope, manifest.id)).toEqual({ ok: true });
        expect(await installedApps(scope)).toEqual([]);
        await expect(openApp(scope, manifest.id)).rejects.toThrow('apps_not_installed');
    });

    it('retries an unreviewed app by ID using the saved pin', async () => {
        const app = { ...manifest, id: 'my-notes' };
        worker.mockRejectedValueOnce(new TRPCError({ code: 'PRECONDITION_FAILED', message: 'runtime_not_running' }));
        await expect(installApp(scope, app, false)).rejects.toThrow('runtime_not_running');
        expect(await installFromSource(scope, app.id)).toMatchObject({ state: 'installed', reviewed: false, manifest: app });
        await uninstallApp(scope, app.id);
    });

    it('recovers interrupted writes using the durable digest on the computer', async () => {
        const unknown = () => worker.mockRejectedValueOnce(new TRPCError({ code: 'TIMEOUT', message: 'apps_result_unknown' }));
        const expire = () => client`UPDATE ezil_app_installations SET started_at = now() - interval '6 minutes'`;
        unknown();
        await expect(installApp(scope, manifest, true)).rejects.toThrow('apps_result_unknown');
        await expire();
        worker.mockResolvedValueOnce({ apps: [{ id: manifest.id, version: manifest.version, sha256: 'f'.repeat(64) }] });
        expect(await installedApps(scope)).toMatchObject([{ state: 'failed', error: 'apps_interrupted' }]);
        unknown();
        await expect(installApp(scope, manifest, true)).rejects.toThrow('apps_result_unknown');
        await expire();
        worker.mockResolvedValueOnce({ apps: [{ id: manifest.id, version: manifest.version, sha256: manifest.artifacts.x86_64.sha256 }] });
        expect(await installedApps(scope)).toMatchObject([{ state: 'installed' }]);
        unknown();
        await expect(uninstallApp(scope, manifest.id)).rejects.toThrow('apps_result_unknown');
        expect(await installedApps(scope)).toMatchObject([{ state: 'removing' }]);
        await expire();
        worker.mockResolvedValueOnce({ apps: [] });
        expect(await installedApps(scope)).toEqual([]);
    });
});
