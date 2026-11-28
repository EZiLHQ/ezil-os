/**
 * Disposable PostgreSQL only (EZIL_PG_TEST_URL, an owned fixture, the same opt-in as the incident alert suites):
 * TRACE-PLAN Phase 0's `ezil_error_events.trace_id` through the real telemetry route handler and the real `ingestBatch`.
 *
 * The app ships BEFORE migration 0042 is applied. So this proves both states against the real migrations (schema names
 * rewritten into one isolated schema): without the column every event is still stored and nothing fails; once 0042 is
 * applied (and the cached probe expires) the shell's `sessionTrace`, or else the request's `x-ezil-trace`, is stored.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '@/server/db/schema';
import { handleTelemetryPost, type TelemetryRequestContext } from './http-handler';
import { resetTraceColumnProbeForTests } from './ingest';
import { resetRateLimitForTests } from './rate-limit';

const PG = process.env.EZIL_PG_TEST_URL;
if (PG) {
    const url = new URL(PG);
    if (process.env.EZIL_PG_TEST_DISPOSABLE !== '1' || !['postgres:', 'postgresql:'].includes(url.protocol)
        || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        || url.pathname !== '/ezil_alerts_test' || url.search || url.hash) {
        throw new Error('Telemetry PG tests require explicit disposable opt-in and loopback /ezil_alerts_test without URL options');
    }
}

const TRACE = 'aaaaaaaa-1111-4222-8333-444444444444';
const HEADER_TRACE = '0b6a3c1e-5f2d-4e8a-9c7b-1d2e3f4a5b6c';
const event = (extra: Record<string, unknown> = {}) => ({ eventId: randomUUID(), schemaVersion: 1, eventClass: 'api_failure', source: 'shell',
    occurredAt: new Date().toISOString(), site: 'ezil-os:apps/code#mint', code: 'mint_error', outcome: 'error', ...extra });

describe.skipIf(!PG)('ezil_error_events.trace_id (0042) on PostgreSQL', () => {
    const name = `trace_id_${randomUUID().replaceAll('-', '')}`;
    const admin = PG ? postgres(PG, { max: 1, onnotice: () => {} }) : null;
    const client = PG ? postgres(PG, { max: 4, prepare: false, onnotice: () => {}, connection: { search_path: name } }) : null;
    const db = client ? drizzle(client, { schema }) : null!;
    let created = false;
    const isolate = (sql: string) => sql.replaceAll('"public".', `"${name}".`).replaceAll('public.', `${name}.`);
    const apply = async (file: string) => {
        const migration = isolate(readFileSync(new URL(`../../../drizzle/${file}`, import.meta.url), 'utf8'));
        await admin!.begin(tx => tx.unsafe(`SET LOCAL search_path TO ${name}; ${migration}`));
    };

    beforeAll(async () => {
        await admin!.unsafe(`DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
            DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
            CREATE SCHEMA IF NOT EXISTS auth;
            DO $$ BEGIN IF to_regprocedure('auth.role()') IS NULL THEN
                CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT current_user::text'; END IF; END $$;`);
        await admin!.unsafe(`CREATE SCHEMA ${name}`); created = true;
        await admin!.unsafe(`CREATE TABLE ${name}.ezil_computers (id uuid PRIMARY KEY)`);
        for (const file of ['0001_telemetry.sql', '0024_telemetry_alerts.sql']) await apply(file);
    });
    afterAll(async () => {
        if (created) await admin!.unsafe(`DROP SCHEMA ${name} CASCADE`);
        await client?.end(); await admin?.end();
    });

    async function post(events: Record<string, unknown>[], headers: Record<string, string> = {}) {
        resetRateLimitForTests();
        const scheduled: Array<() => void | Promise<void>> = [];
        const response = await handleTelemetryPost(
            new Request('http://localhost/api/shell/telemetry', { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
                body: JSON.stringify({ schemaVersion: 1, events }) }),
            { getContext: async () => ({ user: { id: 'qa-trace-user' }, db: db as unknown as TelemetryRequestContext['db'] }),
                schedule: work => { scheduled.push(work); } },
        );
        expect(response.status).toBe(202);
        for (const work of scheduled) await work();
    }
    const rows = async (ids: string[]) => client!.unsafe(`SELECT * FROM ezil_error_events WHERE event_id = ANY($1::uuid[]) ORDER BY occurred_at`, [ids] as never[]);

    it('before 0042: every event is stored, with no failure and no trace column', async () => {
        resetTraceColumnProbeForTests();
        const failures = vi.spyOn(console, 'error').mockImplementation(() => {});
        const events = [event({ sessionTrace: TRACE }), event()];
        await post(events, { 'x-ezil-trace': HEADER_TRACE });
        const stored = await rows(events.map(e => e.eventId));
        expect(stored).toHaveLength(2);
        expect(stored.every(r => !('trace_id' in r))).toBe(true);
        expect(failures).not.toHaveBeenCalledWith('[telemetry] ingest failed', expect.anything());
        failures.mockRestore();
    });

    it('after 0042: sessionTrace wins, the request trace fills the rest, an invalid trace keeps its event untraced', async () => {
        await apply('0042_error_event_trace_id.sql');
        // The probe's negative answer is cached for five minutes; a process that outlives that sees the column.
        resetTraceColumnProbeForTests();
        const withOwn = event({ sessionTrace: TRACE });
        const withBad = event({ sessionTrace: 'AAAAAAAA-1111-4222-8333-444444444444' });
        const without = event();
        await post([withOwn, withBad, without], { 'x-ezil-trace': HEADER_TRACE });
        const byId = new Map((await rows([withOwn.eventId, withBad.eventId, without.eventId])).map(r => [r.event_id, r.trace_id]));
        expect(byId.get(withOwn.eventId)).toBe(TRACE);
        expect(byId.get(withBad.eventId)).toBe(HEADER_TRACE);
        expect(byId.get(without.eventId)).toBe(HEADER_TRACE);
        // No request trace either: stored, untraced. A forged header is dropped, never repaired.
        const plain = event({ sessionTrace: 'nope' });
        await post([plain], { 'x-ezil-trace': 'not-a-trace' });
        expect((await rows([plain.eventId]))[0]!.trace_id).toBeNull();
        // The admin join's index exists.
        const index = await client!.unsafe(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_ezil_error_events_trace_time'`, [name]);
        expect(String(index[0]?.indexdef)).toMatch(/\(trace_id, received_at\)/);
    });

    it('a re-sent batch never overwrites a stored trace', async () => {
        resetTraceColumnProbeForTests();
        const once = event({ sessionTrace: TRACE });
        await post([once]);
        await post([{ ...once, sessionTrace: HEADER_TRACE }]);
        expect((await rows([once.eventId]))[0]!.trace_id).toBe(TRACE);
    });
});
