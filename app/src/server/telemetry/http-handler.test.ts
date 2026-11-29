import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/server/db/schema';
import { handleTelemetryPost, type TelemetryRequestContext } from './http-handler';
import { resetLoadShedCacheForTests, setLoadShedCacheForTests, SHED_ABOVE_ROWS } from './load-shed';
import { resetRateLimitForTests } from './rate-limit';
import { TELEMETRY_LIMITS } from './types';

function validEvent(id = '550e8400-e29b-41d4-a716-446655440000') {
    return {
        eventId: id,
        schemaVersion: 1,
        eventClass: 'crash',
        source: 'shell',
        occurredAt: '2026-08-01T00:00:00.000Z',
        site: 'ezil-os:boot#mount',
        code: 'mount_failed',
        outcome: 'error',
    };
}

function makeDb() {
    const statements: { sql: string; params: unknown[] }[] = [];
    const proxy = drizzle(
        async (sql, params) => {
            statements.push({ sql, params });
            return { rows: [] };
        },
        { schema },
    );
    const db = {
        transaction: (cb: (tx: typeof proxy) => Promise<unknown>) => cb(proxy),
        execute: (proxy as unknown as { execute: (q: unknown) => Promise<unknown> }).execute.bind(proxy),
    } as unknown as TelemetryRequestContext['db'];
    return { db, statements };
}

function jsonRequest(body: unknown): Request {
    return new Request('https://example.test/api/shell/telemetry', {
        method: 'POST',
        body: JSON.stringify(body),
    });
}

const AUTH_USER = { id: '11111111-1111-1111-1111-111111111111' };

describe('handleTelemetryPost: the guarantee — always 202, nothing to branch on', () => {
    afterEach(() => {
        resetRateLimitForTests();
        resetLoadShedCacheForTests();
    });

    it('always answers 202, authenticated or not', async () => {
        const { db } = makeDb();
        const schedule = vi.fn();
        const res = await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), {
            getContext: async () => ({ user: null, db }),
            schedule,
        });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('schedules ingest work for a valid authenticated batch, and only then', async () => {
        // Seed a FRESH, under-ceiling load-shed cache so this test isolates
        // ingest scheduling from load-shed's own background refresh (which
        // legitimately issues its own `db.execute` on a cold/stale cache —
        // see load-shed.test.ts for that behaviour on its own).
        setLoadShedCacheForTests(0);
        const { db, statements } = makeDb();
        const schedule = vi.fn();
        const res = await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), {
            getContext: async () => ({ user: AUTH_USER, db }),
            schedule,
        });
        expect(res.status).toBe(202);
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(statements).toHaveLength(0); // nothing runs before the scheduled callback fires

        await schedule.mock.calls[0]![0]!();
        expect(statements.length).toBeGreaterThan(0); // now the deferred work has actually run
    });

    it('malformed JSON -> 202, nothing scheduled', async () => {
        const { db } = makeDb();
        const schedule = vi.fn();
        const req = new Request('https://example.test/api/shell/telemetry', { method: 'POST', body: '{not json' });
        const res = await handleTelemetryPost(req, { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('a batch of entirely invalid events (e.g. one smuggling userId) -> 202, nothing scheduled', async () => {
        const { db } = makeDb();
        const schedule = vi.fn();
        const res = await handleTelemetryPost(
            jsonRequest({ schemaVersion: 1, events: [{ ...validEvent(), userId: 'leak-attempt' }] }),
            { getContext: async () => ({ user: AUTH_USER, db }), schedule },
        );
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('a body over MAX_BODY_BYTES is dropped based on ACTUAL bytes read, not Content-Length', async () => {
        const { db } = makeDb();
        const schedule = vi.fn();
        const oversized = 'x'.repeat(TELEMETRY_LIMITS.MAX_BODY_BYTES + 1);
        // Content-Length deliberately WRONG (understated) — the reader must
        // still catch this by counting real bytes off the stream.
        const req = new Request('https://example.test/api/shell/telemetry', {
            method: 'POST',
            body: oversized,
            headers: { 'content-length': '10' },
        });
        const res = await handleTelemetryPost(req, { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('rate-limited user -> 202, nothing scheduled', async () => {
        const { db } = makeDb();
        const schedule = vi.fn();
        const req = () => jsonRequest({ schemaVersion: 1, events: [validEvent()] });
        for (let i = 0; i < 20; i++) {
            await handleTelemetryPost(req(), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        }
        schedule.mockClear();
        const res = await handleTelemetryPost(req(), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('under the load-shed breaker -> 202, nothing scheduled, product unaffected', async () => {
        setLoadShedCacheForTests(SHED_ABOVE_ROWS + 1);
        const { db } = makeDb();
        const schedule = vi.fn();
        const res = await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), {
            getContext: async () => ({ user: AUTH_USER, db }),
            schedule,
        });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });

    it('a scheduled ingest failure is swallowed, never thrown back at the caller', async () => {
        const db = {
            transaction: async () => {
                throw new Error('db is down');
            },
        } as unknown as TelemetryRequestContext['db'];
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const schedule = vi.fn();
        const res = await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), {
            getContext: async () => ({ user: AUTH_USER, db }),
            schedule,
        });
        expect(res.status).toBe(202);
        await expect(schedule.mock.calls[0]![0]!()).resolves.toBeUndefined();
        expect(consoleSpy).toHaveBeenCalled();
        consoleSpy.mockRestore();
    });

    it('getContext throwing (e.g. a dead Supabase call) still answers 202', async () => {
        const schedule = vi.fn();
        const res = await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), {
            getContext: async () => {
                throw new Error('supabase unreachable');
            },
            schedule,
        });
        expect(res.status).toBe(202);
        expect(schedule).not.toHaveBeenCalled();
    });
});

describe('handleTelemetryPost: one telemetry-ingest line per POST (incident da062ae8)', () => {
    const TRACE = 'a1b2c3d4-0000-4000-8000-00000000d1d1';
    afterEach(() => {
        resetRateLimitForTests();
        resetLoadShedCacheForTests();
        vi.restoreAllMocks();
    });
    function capture() {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        return () => info.mock.calls.map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
            .filter((line): line is Record<string, unknown> => line?.event === 'telemetry-ingest');
    }
    const traced = (body: unknown, trace = TRACE) => new Request('https://example.test/api/shell/telemetry',
        { method: 'POST', body: JSON.stringify(body), headers: { 'x-ezil-trace': trace } });

    it('names every silent drop, with counts and the trace only', async () => {
        const lines = capture();
        const { db } = makeDb();
        const schedule = vi.fn();
        const batch = { schemaVersion: 1, events: [validEvent(), { ...validEvent('550e8400-e29b-41d4-a716-446655440001'), userId: 'leak' }] };
        await handleTelemetryPost(traced(batch), { getContext: async () => ({ user: null, db }), schedule });
        await handleTelemetryPost(new Request('https://example.test/api/shell/telemetry', { method: 'POST', body: '{nope' }),
            { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        await handleTelemetryPost(traced({ schemaVersion: 1, events: [{ ...validEvent(), userId: 'leak' }] }),
            { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        await handleTelemetryPost(new Request('https://example.test/api/shell/telemetry',
            { method: 'POST', body: 'x'.repeat(TELEMETRY_LIMITS.MAX_BODY_BYTES + 1) }), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        setLoadShedCacheForTests(SHED_ABOVE_ROWS + 1);
        await handleTelemetryPost(traced(batch), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        await handleTelemetryPost(traced(batch), { getContext: async () => { throw new Error('auth down'); }, schedule });
        expect(lines()).toEqual([
            { event: 'telemetry-ingest', outcome: 'unauthenticated', trace: TRACE },
            { event: 'telemetry-ingest', outcome: 'bad_json' },
            { event: 'telemetry-ingest', outcome: 'no_valid_events', events: 0, invalid: 1, trace: TRACE },
            { event: 'telemetry-ingest', outcome: 'too_large' },
            { event: 'telemetry-ingest', outcome: 'shed', events: 1, invalid: 1, trace: TRACE },
            { event: 'telemetry-ingest', outcome: 'error', trace: TRACE },
        ]);
        expect(schedule).not.toHaveBeenCalled();
        // Never the user, the body or an event field.
        expect(JSON.stringify(lines())).not.toMatch(/11111111|leak|mount_failed|ezil-os:boot/);
    });

    it('a rate-limited POST says so', async () => {
        const lines = capture();
        const { db } = makeDb();
        const schedule = vi.fn();
        for (let i = 0; i < 21; i++) {
            await handleTelemetryPost(jsonRequest({ schemaVersion: 1, events: [validEvent()] }), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        }
        expect(lines().at(-1)).toEqual({ event: 'telemetry-ingest', outcome: 'rate_limited', events: 1, invalid: 0 });
    });

    it('a scheduled ingest logs stored (with the count) or failed, after the response', async () => {
        const lines = capture();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        setLoadShedCacheForTests(0);
        const { db } = makeDb();
        const schedule = vi.fn();
        await handleTelemetryPost(traced({ schemaVersion: 1, events: [validEvent()] }), { getContext: async () => ({ user: AUTH_USER, db }), schedule });
        expect(lines()).toEqual([]);
        await schedule.mock.calls[0]![0]!();
        // pg-proxy returns no RETURNING rows, so nothing counts as stored: the line reports what Postgres stored.
        expect(lines()).toEqual([{ event: 'telemetry-ingest', outcome: 'stored', events: 1, invalid: 0, stored: 0, trace: TRACE }]);

        const down = { transaction: async () => { throw new Error('db is down'); } } as unknown as TelemetryRequestContext['db'];
        await handleTelemetryPost(traced({ schemaVersion: 1, events: [validEvent()] }, 'not-a-trace'), { getContext: async () => ({ user: AUTH_USER, db: down }), schedule });
        await schedule.mock.calls[1]![0]!();
        expect(lines().at(-1)).toEqual({ event: 'telemetry-ingest', outcome: 'failed', events: 1, invalid: 0 });
    });
});
