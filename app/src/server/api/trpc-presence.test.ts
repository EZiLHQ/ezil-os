/**
 * Elastic warm pool: `createTRPCContext` (built by the /os page and every shell route) records that a signed-in
 * user is around, so their computer class warms. Anonymous requests record nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ user: null as { id: string } | null, bearer: undefined as { id: string } | null | undefined, note: vi.fn(), db: { execute: vi.fn() } }));
vi.mock('server-only', () => ({}));
vi.mock('@/server/db', () => ({ db: h.db }));
// The cookie session's token is an ordinary one (no `client_id`), so `cookieSessionUser` keeps the user.
vi.mock('@/utils/supabase/server', () => ({ createClient: async () => ({ auth: {
    getUser: async () => ({ data: { user: h.user } }),
    getSession: async () => ({ data: { session: { access_token: `e30.${Buffer.from('{"sub":"s"}').toString('base64url')}.sig` } } }),
} }) }));
vi.mock('./bearer-auth', () => ({ userFromBearer: async () => h.bearer }));
vi.mock('@/server/lib/compute/pool-presence', () => ({ notePoolPresence: h.note }));

import { createTRPCContext } from './trpc';

describe('createTRPCContext presence', () => {
    beforeEach(() => { h.note.mockReset(); h.user = null; h.bearer = undefined; });
    it('a signed-in request notes presence for that user, without waiting on it', async () => {
        h.user = { id: '0a1b2c3d-0000-4000-8000-00000000000a' };
        const ctx = await createTRPCContext({ headers: new Headers({ 'x-trpc-source': 'rsc-os' }) });
        expect(ctx.user).toBe(h.user);
        expect(h.note).toHaveBeenCalledExactlyOnceWith(h.db, '0a1b2c3d-0000-4000-8000-00000000000a');
    });
    it('a bearer-token client (CLI, MCP, agent) never counts as someone at EZiL OS', async () => {
        h.bearer = { id: '0a1b2c3d-0000-4000-8000-00000000000b' };
        const ctx = await createTRPCContext({ headers: new Headers({ authorization: 'Bearer token' }) });
        expect(ctx.user).toBe(h.bearer);
        expect(h.note).not.toHaveBeenCalled();
    });
    it('an anonymous request notes nothing', async () => {
        const ctx = await createTRPCContext({ headers: new Headers() });
        expect(ctx.user).toBeNull();
        expect(h.note).not.toHaveBeenCalled();
    });
});
