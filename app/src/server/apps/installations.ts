import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import type { db as database } from '@/server/db';
import { appInstallations as installs } from '@/server/db/schema/app-installations';
import type { ComputerRef } from '@/server/lib/compute/provider';
import type { ControlTarget } from '@/server/lib/compute/aws-control-auth';
import type { AppInstallRecord, AppManifest } from '../../../../sdk/src/app-manifest';
import { resolveInstallSource } from './manifest-source';
import { requestAppAction, type WorkerAppStatus } from './worker';

export type InstallScope = { db: typeof database; computer: ComputerRef; target: ControlTarget };
type Row = typeof installs.$inferSelect;

function onComputer({ computer }: InstallScope) {
    return and(eq(installs.userId, computer.userId), eq(installs.computerId, computer.computerId));
}
const conflict = (message: string) => new TRPCError({ code: 'CONFLICT', message });

function view({ appId, version, manifest, reviewed, state, error }: Row): AppInstallRecord {
    return { appId, version, manifest, reviewed, state, error };
}

// Worker actions are bounded to four minutes. After a lost HTTP response or
// server restart, use the durable receipt before allowing a competing write.
function expired(row: Row) {
    return (row.state === 'installing' || row.state === 'removing') && Date.now() - row.startedAt.getTime() > 300_000;
}

async function finish(scope: InstallScope, row: Row, state: 'installed' | 'failed' | 'removed', error: string | null = null) {
    const where = and(onComputer(scope), eq(installs.appId, row.appId), eq(installs.operationId, row.operationId), eq(installs.state, row.state));
    if (state === 'removed') await scope.db.delete(installs).where(where);
    else await scope.db.update(installs).set({ state, error }).where(where);
}

function recoveredState(row: Pick<Row, 'state' | 'appId' | 'version' | 'manifest'>, runtime: WorkerAppStatus['apps']) {
    const installed = runtime.find((app) => app.id === row.appId);
    if (row.state === 'removing' && !installed) return 'removed';
    if (installed?.version === row.version && installed.sha256 === row.manifest.artifacts.x86_64.sha256) return 'installed';
    return 'failed';
}

async function recover(scope: InstallScope, rows: Row[]) {
    const pending = rows.filter(expired);
    if (!pending.length) return false;
    const status = await requestAppAction(scope.target, scope.computer, { action: 'status', body: {} });
    for (const row of pending) {
        const state = recoveredState(row, status.apps);
        await finish(scope, row, state, state === 'failed' ? 'apps_interrupted' : null);
    }
    return true;
}

export async function installedApps(scope: InstallScope) {
    const read = () => scope.db.select().from(installs).where(onComputer(scope)).orderBy(installs.appId);
    let rows = await read();
    if (await recover(scope, rows)) rows = await read();
    return rows.map(view);
}

async function current(scope: InstallScope, appId: string) {
    const read = async () => (await scope.db.select().from(installs)
        .where(and(onComputer(scope), eq(installs.appId, appId))).limit(1))[0];
    const row = await read();
    return row && await recover(scope, [row]) ? await read() : row;
}

async function claim(scope: InstallScope, row: Row, state: 'installing' | 'removing') {
    const [claimed] = await scope.db.update(installs).set({ state, error: null, operationId: randomUUID(), startedAt: new Date() })
        .where(and(onComputer(scope), eq(installs.appId, row.appId), eq(installs.operationId, row.operationId), eq(installs.state, row.state))).returning();
    if (!claimed) throw conflict('apps_operation_in_progress');
    return claimed;
}

async function perform(scope: InstallScope, row: Row) {
    const installing = row.state === 'installing';
    try {
        await requestAppAction(scope.target, scope.computer, installing
            ? { action: 'install', body: { manifest: row.manifest } }
            : { action: 'uninstall', body: { appId: row.appId } });
    } catch (error) {
        if (error instanceof TRPCError && error.message !== 'apps_result_unknown') {
            await finish(scope, row, 'failed', error.message);
        }
        throw error;
    }
    await finish(scope, row, installing ? 'installed' : 'removed');
}

export async function installApp(scope: InstallScope, manifest: AppManifest, reviewed: boolean) {
    const [created] = await scope.db.insert(installs).values({
        ...scope.computer, appId: manifest.id, version: manifest.version, manifest, reviewed,
        state: 'installing', operationId: randomUUID(),
    }).onConflictDoNothing().returning();
    let row = created;
    if (!row) {
        const prior = await current(scope, manifest.id);
        if (!prior) throw conflict('apps_retry');
        // A version's bytes, entrypoint, access description and trust label are immutable.
        if (prior.reviewed !== reviewed || !isDeepStrictEqual(prior.manifest, manifest)) throw conflict('apps_uninstall_first');
        if (prior.state === 'installed' || prior.state === 'installing') return view(prior);
        if (prior.state === 'removing') throw conflict('apps_operation_in_progress');
        row = await claim(scope, prior, 'installing');
    }
    await perform(scope, row);
    return view({ ...row, state: 'installed' });
}

export async function installFromSource(scope: InstallScope, source: string) {
    if (scope.target.auth.kind === 'v2' && scope.target.auth.claims.provider === 'aws-ec2') {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'apps_unsupported_provider' });
    }
    const { manifest, reviewed } = await resolveInstallSource(source, (id) => current(scope, id));
    return installApp(scope, manifest, reviewed);
}

export async function uninstallApp(scope: InstallScope, appId: string) {
    const row = await current(scope, appId);
    if (row) {
        if (row.state === 'installing' || row.state === 'removing') throw conflict('apps_operation_in_progress');
        await perform(scope, await claim(scope, row, 'removing'));
    }
    return { ok: true as const };
}

export async function openApp(scope: InstallScope, appId: string) {
    const row = await current(scope, appId);
    if (row?.state !== 'installed') throw new TRPCError({ code: 'NOT_FOUND', message: 'apps_not_installed' });
    await requestAppAction(scope.target, scope.computer, { action: 'open', body: { appId } });
    return row.manifest.open;
}
