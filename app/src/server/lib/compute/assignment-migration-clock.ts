import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { assignmentAuthority, assignmentSigningSecret } from '@/server/assignment-video/authority';
import { workspaceIdentity } from '@/server/assignment-video/workspace-identity';
import { deriveGuacamoleSandboxId } from '../cloudflare-guacamole-provider';
import type { PlacementExecutor } from './placement';

const path = '/internal/assignment-upgrade/event';
type ClockEvent = 'paused' | 'ready' | 'recovered';
type MigrationClock = {
    migration_id: string;
    computer_id: string;
    user_id: string;
    to_size: 'standard' | 'premium';
    paused_at: string | Date;
    pause_delivered_at: string | Date | null;
    resumed_at: string | Date | null;
    resume_event: 'ready' | 'recovered' | null;
};

function rows<T>(result: unknown): T[] {
    return (Array.isArray(result) ? result : (result as { rows?: T[] } | null)?.rows) as T[] ?? [];
}

/**
 * Feedback 0360d246/568e5cba (2026-11-29): production never applied 0034, so every flush threw `42P01`, the error left
 * `advanceMigration` unnamed, and two paid moves sat at `fenced` for four days. Without the table there is no trigger
 * either, so no pause was ever recorded and there is nothing to deliver: the move proceeds. Said loudly, once per process.
 */
const missingClockTable = (error: unknown) => {
    const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
    return e?.code === '42P01' || e?.cause?.code === '42P01';
};
let missingTableReported = false;
function reportMissingClockTable(): void {
    if (missingTableReported) return;
    missingTableReported = true;
    console.error('[compute.migration] assignment clock table missing (migration 0034 not applied); clock delivery skipped');
}
/** Test-only. */
export function resetAssignmentClockReportsForTests(): void { missingTableReported = false; }

export function assignmentMigrationClock(
    db: PlacementExecutor,
    env: Record<string, string | undefined> = process.env,
    fetcher: typeof fetch = fetch,
    now = Date.now,
) {
    const authority = assignmentAuthority(env);
    const secret = assignmentSigningSecret(env);
    if (!authority || !secret) return undefined;
    const endpoint = authority.universe + path;
    const signingSecret: string = secret;

    async function send(clock: MigrationClock, event: ClockEvent, occurredAt: string | Date): Promise<boolean> {
        const sandbox = deriveGuacamoleSandboxId(clock.user_id, clock.computer_id);
        const body = JSON.stringify({
            workspaceId: workspaceIdentity(clock.user_id, clock.computer_id, sandbox),
            operationId: clock.migration_id,
            event,
            occurredAt: new Date(occurredAt).toISOString(),
            targetTier: clock.to_size,
        });
        const time = String(now());
        const signature = createHmac('sha256', signingSecret)
            .update(time + '.POST ' + path + '.' + body).digest('hex');
        try {
            const response = await fetcher(endpoint, {
                method: 'POST', redirect: 'error', cache: 'no-store', body,
                headers: {
                    'content-type': 'application/json',
                    'X-Ezil-Repo-Open-Timestamp': time,
                    'X-Ezil-Repo-Open-Signature': signature,
                },
                signal: AbortSignal.timeout(2_000),
            });
            void response.body?.cancel().catch(() => {});
            // A refused delivery holds the move (by design), so it must never be silent.
            if (!response.ok) console.warn('[compute.migration] assignment clock delivery refused',
                { migrationId: clock.migration_id, event, status: response.status });
            return response.ok;
        } catch (error) {
            console.warn('[compute.migration] assignment clock delivery failed',
                { migrationId: clock.migration_id, event, error: error instanceof Error ? error.name : 'unknown' });
            return false;
        }
    }

    async function flush(migrationId: string): Promise<boolean> {
        let clock: MigrationClock | undefined;
        try {
            [clock] = rows<MigrationClock>(await db.execute(sql`
                SELECT c.*, m.computer_id::text, m.user_id::text, m.to_size
                FROM public.ezil_assignment_migration_clock c
                JOIN public.ezil_compute_migrations m ON m.id = c.migration_id
                WHERE c.migration_id = ${migrationId}::uuid AND c.resume_delivered_at IS NULL
            `));
        } catch (error) {
            if (!missingClockTable(error)) throw error;
            reportMissingClockTable();
            return true;
        }
        if (!clock) return true;
        if (!clock.pause_delivered_at) {
            if (!await send(clock, 'paused', clock.paused_at)) return false;
            await db.execute(sql`
                UPDATE public.ezil_assignment_migration_clock SET pause_delivered_at = clock_timestamp()
                WHERE migration_id = ${migrationId}::uuid AND pause_delivered_at IS NULL
            `);
        }
        if (clock.resume_event && clock.resumed_at) {
            if (!await send(clock, clock.resume_event, clock.resumed_at)) return false;
            await db.execute(sql`
                UPDATE public.ezil_assignment_migration_clock SET resume_delivered_at = clock_timestamp()
                WHERE migration_id = ${migrationId}::uuid AND resume_delivered_at IS NULL
            `);
        }
        return true;
    }

    async function pendingCompletions(limit: number): Promise<string[]> {
        try {
            return rows<{ migration_id: string }>(await db.execute(sql`
                SELECT migration_id::text FROM public.ezil_assignment_migration_clock
                WHERE resumed_at IS NOT NULL AND resume_delivered_at IS NULL
                ORDER BY resumed_at, migration_id LIMIT ${limit}
            `)).map(row => row.migration_id);
        } catch (error) {
            if (!missingClockTable(error)) throw error;
            reportMissingClockTable();
            return [];
        }
    }

    return { flush, pendingCompletions };
}
