/**
 * Elastic warm pool (founder 2026-11-29): "who is on EZiL OS right now".
 *
 * The AWS warm pool used to size itself from subscriber counts, so it kept spares running when nobody was online.
 * It now warms a class only while an eligible user is around (see `planPool`). This module is the signal:
 * - `notePoolPresence` records that a user just made a signed-in OS request. It is called from
 *   `createTRPCContext`, which the OS page and every shell route build, so arriving on os.ezil.work warms a
 *   spare within one replenish pass, usually before the user opens their computer.
 * - `poolPresencePresent` tells `readPoolDemand` whether migration 0043's table exists yet.
 *
 * Presence is best effort and never changes a response: a write is fire-and-forget, throttled to one per
 * user per minute in this process (plus a DB-side guard), and a missing table or a failed write is silent.
 * It stores the user id and a timestamp only.
 */
import { sql } from 'drizzle-orm';
import type { PlacementExecutor } from './placement';

/** A user counts as present this long after their last signed-in OS request. */
export const POOL_PRESENCE_WINDOW_MS = 10 * 60_000;
/** At most one presence write per user per this long, per process. */
export const POOL_PRESENCE_WRITE_MS = 60_000;
/** A missing table (migration 0043 not applied yet) is re-checked this often, so applying it needs no restart. */
export const POOL_PRESENCE_RECHECK_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lastWrite = new Map<string, number>();
let absentUntil = 0;
let table: { present: boolean; checkedAt: number } | null = null;

/** Test-only: forget throttles and probes. */
export function resetPoolPresenceForTests(): void { lastWrite.clear(); absentUntil = 0; table = null; }

function firstRow(result: unknown): Record<string, unknown> | undefined {
    const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null)?.rows;
    return Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
}

const missingTable = (error: unknown) => {
    const e = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown } | null;
    return e?.code === '42P01' || e?.cause?.code === '42P01' || /ezil_compute_presence" does not exist/.test(String(e?.message ?? ''));
};

export type PresenceWrite = 'written' | 'throttled' | 'absent' | 'invalid' | 'failed';

/** One throttled upsert. Never throws. */
export async function writePoolPresence(db: PlacementExecutor, userId: string, now: Date = new Date()): Promise<PresenceWrite> {
    const id = typeof userId === 'string' ? userId.toLowerCase() : '';
    if (!UUID.test(id)) return 'invalid';
    const ms = now.getTime();
    if (ms < absentUntil) return 'absent';
    const last = lastWrite.get(id);
    if (last !== undefined && ms - last < POOL_PRESENCE_WRITE_MS) return 'throttled';
    lastWrite.set(id, ms);
    if (lastWrite.size > 10_000) for (const [key, at] of lastWrite) if (ms - at > POOL_PRESENCE_WINDOW_MS) lastWrite.delete(key);
    try {
        await db.execute(sql`/* pool:presence */ INSERT INTO public.ezil_compute_presence (user_id, seen_at)
            VALUES (${id}::uuid, ${now.toISOString()}::timestamptz)
            ON CONFLICT (user_id) DO UPDATE SET seen_at = EXCLUDED.seen_at
            WHERE public.ezil_compute_presence.seen_at < EXCLUDED.seen_at`);
        return 'written';
    } catch (error) {
        lastWrite.delete(id);
        if (missingTable(error)) { absentUntil = ms + POOL_PRESENCE_RECHECK_MS; return 'absent'; }
        return 'failed';
    }
}

/** Fire-and-forget form for request paths: never awaited, never rejects. */
export function notePoolPresence(db: PlacementExecutor, userId: string | null | undefined, now: Date = new Date()): void {
    if (!userId) return;
    void writePoolPresence(db, userId, now).catch(() => undefined);
}

/**
 * Whether migration 0043's table exists where this code runs. A positive answer is kept; a negative one is
 * re-checked after `POOL_PRESENCE_RECHECK_MS`. `to_regclass` never errors on a missing table, so this is safe
 * inside the replenish transaction; a failed probe counts as absent.
 */
export async function poolPresencePresent(db: PlacementExecutor, nowMs: number): Promise<boolean> {
    if (table && (table.present || nowMs - table.checkedAt < POOL_PRESENCE_RECHECK_MS)) return table.present;
    let present = false;
    try {
        present = firstRow(await db.execute(sql`SELECT to_regclass('public.ezil_compute_presence') IS NOT NULL AS present`))?.present === true;
    } catch { present = false; }
    table = { present, checkedAt: nowMs };
    return present;
}
