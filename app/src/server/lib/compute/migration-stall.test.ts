import { afterEach, describe, expect, it, vi } from 'vitest';
import { MIGRATION_STALL_MS, MIGRATION_STALL_REPEAT_MS, migrationStallAge, migrationStallEvent, reportMigrationStall, resetMigrationStallReportsForTests } from './migration-stall';
import { telemetryEventInputSchema } from '@/server/telemetry/schema';
import { shouldAlert } from '@/server/telemetry/incident-alerts';
import { KNOWN_CODES, KNOWN_SITES, knownLabel } from '@/server/telemetry/incident-labels';
import { MIGRATION_STATES, TERMINAL_MIGRATION_STATES } from './provider-migrate';

const created = '2026-11-25T14:56:07.669626+00:00';
const t0 = Date.parse(created);
const move = { id: '364c2a54-ad51-4f32-976e-136d51cc1741', userId: '3d5ba275-d03f-4922-ae8c-14873811b05d',
    computerId: 'aa83be52-dc0a-49c1-b1cf-a9dfb56f92b7', state: 'fenced' as const, createdAt: created, attempts: 0, lastError: null };

afterEach(() => { resetMigrationStallReportsForTests(); vi.restoreAllMocks(); });

describe('migrationStallAge', () => {
    it('is null before the threshold, for a terminal move and for an unreadable timestamp', () => {
        expect(migrationStallAge(move, t0 + MIGRATION_STALL_MS - 1)).toBeNull();
        expect(migrationStallAge({ ...move, state: 'committed' }, t0 + 10 * MIGRATION_STALL_MS)).toBeNull();
        expect(migrationStallAge({ ...move, state: 'failed_needs_operator' }, t0 + 10 * MIGRATION_STALL_MS)).toBeNull();
        expect(migrationStallAge({ ...move, createdAt: 'nope' }, t0 + 10 * MIGRATION_STALL_MS)).toBeNull();
    });
    it('is the age once a non-terminal move passes the threshold', () => {
        expect(migrationStallAge(move, t0 + MIGRATION_STALL_MS)).toBe(MIGRATION_STALL_MS);
    });
});

describe('reportMigrationStall', () => {
    it('the four-day fenced move of feedback 0360d246 logs and records once, then repeats only after the window', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const record = vi.fn(async () => true);
        const now = Date.parse('2026-11-29T09:00:00Z');
        expect(await reportMigrationStall(move, now, record)).toBe('reported');
        expect(error).toHaveBeenCalledExactlyOnceWith('[compute.migration] stalled', {
            migrationId: move.id, computerId: move.computerId, state: 'fenced', ageMinutes: Math.round((now - t0) / 60_000), attempts: 0, lastError: null });
        expect(record).toHaveBeenCalledExactlyOnceWith(move, now - t0);
        expect(await reportMigrationStall(move, now + MIGRATION_STALL_REPEAT_MS - 1, record)).toBe('throttled');
        expect(await reportMigrationStall(move, now + MIGRATION_STALL_REPEAT_MS, record)).toBe('reported');
        expect(record).toHaveBeenCalledTimes(2);
    });
    it('a fresh move is left alone', async () => {
        const record = vi.fn(async () => true);
        expect(await reportMigrationStall(move, t0 + 60_000, record)).toBe('fresh');
        expect(record).not.toHaveBeenCalled();
    });
    it('a telemetry failure is logged, never thrown', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(reportMigrationStall(move, t0 + MIGRATION_STALL_MS, async () => { throw new Error('db down'); })).resolves.toBe('reported');
        expect(error).toHaveBeenLastCalledWith('[compute.migration] stall telemetry failed', { migrationId: move.id });
    });
});

describe('migrationStallEvent', () => {
    it('passes the strict telemetry schema, even for a four-day move with a long last error', () => {
        const event = migrationStallEvent({ ...move, lastError: 'recovery:abort:restore'.repeat(20) }, 4 * 86_400_000,
            '0a1b2c3d-0000-4000-8000-00000000000a', '2026-11-29T09:00:00.000Z');
        const parsed = telemetryEventInputSchema.parse(event);
        expect(parsed).toMatchObject({ eventClass: 'api_failure', source: 'app', site: 'compute.migration.fenced', code: 'migration_stalled',
            outcome: 'error', durationMs: 86_400_000, computerId: move.computerId });
    });
    it('one user is enough for an incident alert', () => {
        const at = new Date('2026-11-29T09:00:00Z');
        expect(shouldAlert({ eventClass: 'api_failure', code: 'migration_stalled', distinctUsers: 1, events: 1, firstAt: at, lastAt: at })).toBe(true);
    });
    it('the alert mail names the stall and its state instead of (other)', () => {
        expect(knownLabel('migration_stalled', KNOWN_CODES)).toBe('migration_stalled');
        for (const state of MIGRATION_STATES.filter(s => !TERMINAL_MIGRATION_STATES.includes(s)))
            expect(knownLabel(`compute.migration.${state}`, KNOWN_SITES)).toBe(`compute.migration.${state}`);
    });
});
