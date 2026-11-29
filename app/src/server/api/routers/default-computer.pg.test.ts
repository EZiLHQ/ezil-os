import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as schema from '@/server/db/schema';
import { createComputerInLowestFreeSlot, getOrCreateDefaultComputer, liveOwnedComputer } from './computer-store';

const url = process.env.DEFAULT_COMPUTER_TEST_DATABASE_URL;

describe.skipIf(!url)('first-time default computers in disposable PostgreSQL', () => {
    let client: ReturnType<typeof postgres>;
    let db: ReturnType<typeof drizzle<typeof schema>>;
    const owner = async () => {
        const id = randomUUID();
        await client`INSERT INTO auth.users (id) VALUES (${id})`;
        return id;
    };
    const rows = (userId: string) => client`SELECT id, slot FROM public.ezil_computers
        WHERE user_id=${userId} AND deleted_at IS NULL ORDER BY slot`;

    beforeAll(async () => {
        const parsed = new URL(url!);
        if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || !/^\/ezil_default_computer_test_\d+$/.test(parsed.pathname)) {
            throw new Error('Use a fresh local default-computer test database');
        }
        client = postgres(url!, { max: 12 });
        db = drizzle(client, { schema });
        // The table, ownership foreign key, partial unique index and policies below come from the application migration.
        // These Supabase-provided dependencies are local to this disposable database.
        await client.unsafe(`CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
            CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULL::uuid$$;
            CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT 'service_role'::text$$;`);
        await client.unsafe(readFileSync(new URL('../../../../drizzle/0000_massive_mole_man.sql', import.meta.url), 'utf8'));
    });
    afterAll(async () => { await client?.end(); });

    it('creates once, keeps the default per owner, and prevents cross-owner reads', async () => {
        const [first, second] = await Promise.all([owner(), owner()]);
        expect(await rows(first)).toHaveLength(0);
        const a = await getOrCreateDefaultComputer(db, { userId: first });
        const b = await getOrCreateDefaultComputer(db, { userId: second });
        expect(a).toMatchObject({ ok: true, created: true, computer: { userId: first, slot: 1 } });
        expect(b).toMatchObject({ ok: true, created: true, computer: { userId: second, slot: 1 } });
        if (!a.ok || !b.ok) throw new Error('Expected both default computers');
        expect(await getOrCreateDefaultComputer(db, { userId: first })).toEqual({ ...a, created: false });
        expect(a.computer.id).not.toBe(b.computer.id);
        expect(await db.query.computers.findFirst({ where: liveOwnedComputer(first, b.computer.id) })).toBeUndefined();
        expect(await db.query.computers.findFirst({ where: liveOwnedComputer(second, a.computer.id) })).toBeUndefined();
    });

    it('reuses the winner when another connection commits immediately after the empty read', async () => {
        const userId = await owner();
        const slowClient = postgres(url!, { max: 1 });
        const slow = drizzle(slowClient, { schema });
        const original = slow.query.computers.findFirst.bind(slow.query.computers);
        let winnerId: string | undefined;
        // Schedule the competing store call after the first SELECT actually returns empty. All reads and writes are real.
        const observe = vi.spyOn(slow.query.computers, 'findFirst').mockImplementationOnce(config => {
            const query = original(config);
            const execute = query.execute.bind(query);
            query.execute = async () => {
                const result = await execute();
                expect(result).toBeUndefined();
                const other = await getOrCreateDefaultComputer(db, { userId });
                if (!other.ok || !other.created) throw new Error('Competing call did not create the first computer');
                winnerId = other.computer.id;
                return result;
            };
            return query;
        });
        try {
            const result = await getOrCreateDefaultComputer(slow, { userId });
            expect(winnerId).toBeDefined();
            expect(result).toMatchObject({ ok: true, created: false, computer: { id: winnerId } });
            expect(await rows(userId)).toEqual([{ id: winnerId, slot: 1 }]);
        } finally {
            observe.mockRestore();
            await slowClient.end();
        }
    });

    it('serves twelve simultaneous callers from a single new row per owner', async () => {
        for (let attempt = 0; attempt < 24; attempt++) {
            const userId = await owner();
            const results = await Promise.all(Array.from({ length: 12 }, () => getOrCreateDefaultComputer(db, { userId })));
            const stored = await rows(userId);
            expect(stored).toHaveLength(1);
            expect(results.filter(result => result.ok && result.created)).toHaveLength(1);
            for (const result of results) expect(result).toMatchObject({ ok: true, computer: { id: stored[0]!.id, slot: 1 } });
        }
    });

    it('preserves explicit creation, the limit, the recently opened default and a surviving slot two', async () => {
        const userId = await owner();
        const first = await getOrCreateDefaultComputer(db, { userId });
        const second = await createComputerInLowestFreeSlot(db, { userId, name: 'Second computer' });
        if (!first.ok || !second.ok) throw new Error('Expected two owned computers');
        expect(second.computer.slot).toBe(2);
        expect(await createComputerInLowestFreeSlot(db, { userId })).toEqual({ ok: false, reason: 'computer_limit_reached' });
        await client`UPDATE public.ezil_computers SET last_opened_at=now() WHERE id=${second.computer.id}`;
        const expected = { ok: true, created: false, computer: { id: second.computer.id, slot: 2 } };
        expect(await getOrCreateDefaultComputer(db, { userId })).toMatchObject(expected);
        await client`UPDATE public.ezil_computers SET deleted_at=now() WHERE id=${first.computer.id}`;
        expect(await getOrCreateDefaultComputer(db, { userId })).toMatchObject(expected);
        expect(await rows(userId)).toEqual([{ id: second.computer.id, slot: 2 }]);
        await client`UPDATE public.ezil_computers SET deleted_at=now() WHERE id=${second.computer.id}`;
        const replacement = await getOrCreateDefaultComputer(db, { userId });
        expect(replacement).toMatchObject({ ok: true, created: true, computer: { slot: 1 } });
        if (!replacement.ok) throw new Error('Expected a replacement default');
        expect([first.computer.id, second.computer.id]).not.toContain(replacement.computer.id);
        expect(await client`SELECT id FROM public.ezil_computers WHERE user_id=${userId} AND deleted_at IS NOT NULL`).toHaveLength(2);
    });
});
