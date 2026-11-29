import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PlacementExecutor } from './placement';
import { notePoolPresence, poolPresencePresent, POOL_PRESENCE_RECHECK_MS, POOL_PRESENCE_WRITE_MS, resetPoolPresenceForTests,
    writePoolPresence } from './pool-presence';

const USER = '0A1B2C3D-0000-4000-8000-00000000000A';
const NOW = new Date('2026-11-29T06:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

function db(answer: (sql: string) => unknown = () => []) {
    const queries: { sql: string; params: unknown[] }[] = [];
    const executor: PlacementExecutor = { execute: vi.fn(async q => {
        const compiled = new PgDialect().sqlToQuery(q);
        queries.push({ sql: compiled.sql.replace(/\s+/g, ' ').trim(), params: compiled.params });
        return answer(compiled.sql);
    }) };
    return { executor, queries };
}

afterEach(() => resetPoolPresenceForTests());

describe('writePoolPresence', () => {
    it('upserts the lowercased user and the timestamp, only ever moving seen_at forward', async () => {
        const { executor, queries } = db();
        expect(await writePoolPresence(executor, USER, NOW)).toBe('written');
        expect(queries).toHaveLength(1);
        const { sql, params } = queries[0]!;
        expect(sql).toContain('INSERT INTO public.ezil_compute_presence (user_id, seen_at)');
        expect(sql).toContain('ON CONFLICT (user_id) DO UPDATE SET seen_at = EXCLUDED.seen_at');
        expect(sql).toContain('WHERE public.ezil_compute_presence.seen_at < EXCLUDED.seen_at');
        expect(params).toEqual([USER.toLowerCase(), NOW.toISOString()]);
    });
    it('writes at most once per user per minute in this process', async () => {
        const { executor, queries } = db();
        expect(await writePoolPresence(executor, USER, NOW)).toBe('written');
        expect(await writePoolPresence(executor, USER.toLowerCase(), later(POOL_PRESENCE_WRITE_MS - 1))).toBe('throttled');
        expect(await writePoolPresence(executor, USER, later(POOL_PRESENCE_WRITE_MS))).toBe('written');
        expect(await writePoolPresence(executor, '0a1b2c3d-0000-4000-8000-00000000000b', NOW)).toBe('written');
        expect(queries).toHaveLength(3);
    });
    it.each([null, undefined, '', 'not-a-uuid', '0a1b2c3d-0000-4000-8000-00000000000a; drop'])('refuses %s without SQL', async id => {
        const { executor, queries } = db();
        expect(await writePoolPresence(executor, id as string, NOW)).toBe('invalid');
        expect(queries).toHaveLength(0);
    });
    it('a missing table (migration 0043 not applied) stops writes until the recheck, then tries again', async () => {
        let exists = false;
        const { executor, queries } = db(() => { if (!exists) throw Object.assign(new Error('relation "public.ezil_compute_presence" does not exist'), { code: '42P01' }); return []; });
        expect(await writePoolPresence(executor, USER, NOW)).toBe('absent');
        expect(await writePoolPresence(executor, '0a1b2c3d-0000-4000-8000-00000000000b', later(1000))).toBe('absent');
        expect(queries).toHaveLength(1);
        exists = true;
        expect(await writePoolPresence(executor, USER, later(POOL_PRESENCE_RECHECK_MS))).toBe('written');
        expect(queries).toHaveLength(2);
    });
    it('a driver-wrapped missing-table error is recognised too', async () => {
        const { executor } = db(() => { throw Object.assign(new Error('Failed query'), { cause: { code: '42P01' } }); });
        expect(await writePoolPresence(executor, USER, NOW)).toBe('absent');
    });
    it('any other failure is reported, never thrown, and does not throttle the next attempt', async () => {
        let fail = true;
        const { executor, queries } = db(() => { if (fail) throw new Error('connection reset'); return []; });
        expect(await writePoolPresence(executor, USER, NOW)).toBe('failed');
        fail = false;
        expect(await writePoolPresence(executor, USER, later(1000))).toBe('written');
        expect(queries).toHaveLength(2);
    });
});

describe('notePoolPresence', () => {
    it('never throws or rejects, even when the executor throws synchronously', async () => {
        const executor: PlacementExecutor = { execute: vi.fn(() => { throw new Error('boom'); }) };
        const unhandled = vi.fn(); process.on('unhandledRejection', unhandled);
        try {
            expect(() => notePoolPresence(executor, USER, NOW)).not.toThrow();
            expect(() => notePoolPresence(executor, null, NOW)).not.toThrow();
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(unhandled).not.toHaveBeenCalled();
            expect(executor.execute).toHaveBeenCalledTimes(1);
        } finally { process.off('unhandledRejection', unhandled); }
    });
});

describe('poolPresencePresent', () => {
    it('keeps a positive answer and rechecks a negative one after five minutes', async () => {
        let present = false;
        const { executor, queries } = db(() => [{ present }]);
        expect(await poolPresencePresent(executor, NOW.getTime())).toBe(false);
        present = true;
        expect(await poolPresencePresent(executor, NOW.getTime() + POOL_PRESENCE_RECHECK_MS - 1)).toBe(false);
        expect(await poolPresencePresent(executor, NOW.getTime() + POOL_PRESENCE_RECHECK_MS)).toBe(true);
        present = false;
        expect(await poolPresencePresent(executor, NOW.getTime() + 10 * POOL_PRESENCE_RECHECK_MS)).toBe(true);
        expect(queries.map(q => q.sql)).toEqual(Array(2).fill("SELECT to_regclass('public.ezil_compute_presence') IS NOT NULL AS present"));
    });
    it('a failed probe counts as absent', async () => {
        const executor: PlacementExecutor = { execute: vi.fn(async () => { throw new Error('down'); }) };
        expect(await poolPresencePresent(executor, NOW.getTime())).toBe(false);
    });
});
