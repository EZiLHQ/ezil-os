/**
 * Stalled Cloudflare→AWS moves are loud (feedback 0360d246/568e5cba, 2026-11-29).
 *
 * Two paid users' moves sat at `fenced` for four days: every sweep threw, the sweep logged only the migration id, and
 * nothing reached telemetry or the incident alerts. The user saw "Opening Code… taking longer than usual" forever.
 *
 * Now every sweep checks each claimed, non-terminal move. Past `MIGRATION_STALL_MS` since it was requested, it writes:
 *  - one `console.error` line naming the move, its state, age, attempts and last error; and
 *  - one telemetry event (`api_failure`, site `compute.migration.<state>`, code `migration_stalled`) on the user's
 *    computer, which the incident alerts treat as actionable for a single user (`ALERT_POLICY.singleUserCodes`).
 * Both repeat at most every `MIGRATION_STALL_REPEAT_MS` per move in this process. Neither ever fails the sweep.
 */
import { TERMINAL_MIGRATION_STATES } from './provider-migrate';
import type { ComputeMigration } from './provider-migrate-store';

/** A healthy move finishes in minutes; half an hour since the request is a stall. */
export const MIGRATION_STALL_MS = 30 * 60_000;
export const MIGRATION_STALL_REPEAT_MS = 30 * 60_000;
export const MIGRATION_STALL_CODE = 'migration_stalled';

const reported = new Map<string, number>();
/** Test-only. */
export function resetMigrationStallReportsForTests(): void { reported.clear(); }

type StallInput = Pick<ComputeMigration, 'id' | 'userId' | 'computerId' | 'state' | 'createdAt' | 'attempts' | 'lastError'>;

/** Milliseconds a non-terminal move has been running past the threshold's start, or null when it is not stalled. */
export function migrationStallAge(m: Pick<StallInput, 'state' | 'createdAt'>, nowMs: number): number | null {
    if (TERMINAL_MIGRATION_STATES.includes(m.state)) return null;
    const created = Date.parse(m.createdAt);
    if (!Number.isFinite(created)) return null;
    const age = nowMs - created;
    return age >= MIGRATION_STALL_MS ? age : null;
}

export type StallReport = 'reported' | 'throttled' | 'fresh';

/** Never throws. `record` persists the telemetry event; its failure is logged, not raised. */
export async function reportMigrationStall(m: StallInput, nowMs: number,
    record: (m: StallInput, ageMs: number) => Promise<boolean> = recordMigrationStall): Promise<StallReport> {
    const age = migrationStallAge(m, nowMs);
    if (age === null) return 'fresh';
    const last = reported.get(m.id);
    if (last !== undefined && nowMs - last < MIGRATION_STALL_REPEAT_MS) return 'throttled';
    reported.set(m.id, nowMs);
    if (reported.size > 1_000) for (const [id, at] of reported) if (nowMs - at > MIGRATION_STALL_REPEAT_MS) reported.delete(id);
    console.error('[compute.migration] stalled', {
        migrationId: m.id, computerId: m.computerId, state: m.state, ageMinutes: Math.round(age / 60_000),
        attempts: m.attempts, lastError: m.lastError,
    });
    try { await record(m, age); } catch { console.error('[compute.migration] stall telemetry failed', { migrationId: m.id }); }
    return 'reported';
}

/** The telemetry event for one stalled move (pure, so its schema acceptance is testable). */
export function migrationStallEvent(m: StallInput, ageMs: number, eventId: string, occurredAt: string) {
    return {
        eventId, schemaVersion: 1, eventClass: 'api_failure' as const, source: 'app' as const, occurredAt,
        site: `compute.migration.${m.state}`.slice(0, 96), code: MIGRATION_STALL_CODE, outcome: 'error' as const,
        durationMs: Math.max(0, Math.min(86_400_000, Math.round(ageMs))), computerId: m.computerId.toLowerCase(),
        detail: `state=${m.state} attempts=${m.attempts} last_error=${m.lastError ?? 'none'}`.slice(0, 120),
    };
}

/** One `ezil_error_events` row through the normal ingest path; the user is stored only as the telemetry hash. */
export async function recordMigrationStall(m: StallInput, ageMs: number): Promise<boolean> {
    const [{ db }, { ingestBatch }, { safeUserHash }, { telemetryEventInputSchema }, { randomUUID }] = await Promise.all([
        import('@/server/db'), import('@/server/telemetry/ingest'), import('@/server/telemetry/sanitize'),
        import('@/server/telemetry/schema'), import('node:crypto')]);
    const event = telemetryEventInputSchema.parse(migrationStallEvent(m, ageMs, randomUUID(), new Date().toISOString()));
    await ingestBatch(db as unknown as Parameters<typeof ingestBatch>[0], [event], safeUserHash(m.userId));
    return true;
}
