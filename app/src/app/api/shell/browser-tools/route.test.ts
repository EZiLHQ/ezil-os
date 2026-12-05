import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

vi.mock('server-only', () => ({}));
const s = vi.hoisted(() => ({
    signedIn: true, owned: true, aws: true, order: [] as string[], logins: [] as Array<Record<string, unknown> | null>,
    targets: [] as unknown[], sent: [] as Array<{ url: string; headers: Headers; body: string }>,
    reply: null as null | ((body: { binding: string; browserTool: Record<string, unknown> }) => Response), moveDuringCall: false,
}));
const USER = '11111111-1111-4111-8111-111111111111';
const COMPUTER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const FIXTURE = 'https://universe-staging.ezil.work/ezil-browser-fixture/v2/a.html';
const login = () => ({ token: 'private-id-token', issuer: 'https://id.ezil.work/', subject: 'auth0|owner', userId: USER,
    sessionId: 'login-a', expiresAt: Date.now() + 3600_000 });
vi.mock('@/server/api/trpc', () => ({ createTRPCContext: async () => ({ user: s.signedIn ? { id: USER } : null, db: {} }) }));
vi.mock('@/server/api/root', () => ({ appRouter: { createCaller: () => ({ computer: { get: async () => {
    s.order.push('owned'); if (!s.owned) throw new TRPCError({ code: 'NOT_FOUND' }); return { id: COMPUTER };
} } }) } }));
vi.mock('@/server/auth/retained-identity', () => ({ retainedIdentity: async () => {
    s.order.push('login'); const next = s.logins.length ? s.logins.shift() : login();
    if (!next) throw new Error('IDENTITY_REFRESH_REQUIRED'); return next;
} }));
vi.mock('@/server/browser-observe/target', () => ({
    resolveShellBrowserToolsTarget: async (userId: string, computerId: string, signed: Record<string, unknown>) => {
        s.order.push('target'); s.targets.push([userId, computerId, signed]);
        if (!s.aws) return null;
        const placement = s.moveDuringCall && s.sent.length ? 'epoch-2' : 'epoch-1';
        return { sandboxId: 'guac-owner-computer', binding: (placement + signed.sessionId).padEnd(64, '0').replace(/[^0-9a-f]/g, 'a'),
            aws: { generation: 1, leaseEpoch: 1 } };
    },
}));
import { POST } from './route';
import { PREVIEW_TOKEN_V2_HEADER } from '@/server/lib/compute/preview-token-v2';

const post = (body: unknown) => POST(new Request('https://os-staging.ezil.work/api/shell/browser-tools', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
}));
const requestId = '44444444-4444-4444-8444-444444444444';
const call = (name: string, args: unknown, extra: Record<string, unknown> = {}) =>
    post({ computerId: COMPUTER, method: 'tools/call', requestId, name, arguments: args, ...extra });
const sidecarReply = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
    Object.assign(s, { signedIn: true, owned: true, aws: true, order: [], logins: [], targets: [], sent: [], reply: null, moveDuringCall: false });
    vi.stubEnv('EZIL_SHELL_BROWSER_TOOLS', 'enabled');
    vi.stubEnv('EZIL_SHELL_BROWSER_TOOLS_COMPUTERS', COMPUTER);
    vi.stubEnv('EZIL_BROWSER_TEST_ALLOWED_ORIGINS', 'https://universe-staging.ezil.work');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://api-desktop-staging.ezil.work');
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', 'secret');
    vi.stubGlobal('fetch', async (url: URL | string, init: RequestInit) => {
        s.order.push('relay');
        const body = String(init.body);
        s.sent.push({ url: String(url), headers: new Headers(init.headers), body });
        const parsed = JSON.parse(body) as { binding: string; browserTool: Record<string, unknown> };
        return s.reply ? s.reply(parsed) : sidecarReply({ ok: true, runId: parsed.browserTool.requestId, sessionId: 'S'.repeat(22),
            finalUrl: FIXTURE, title: 'WS2 fixture A', httpStatus: 200, elapsedMs: 120, extra: 'dropped' });
    });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the EZiL Browser app\'s Browser tools route', () => {
    it('authenticates before parsing, and refuses malformed or caller-bound requests before touching a computer', async () => {
        s.signedIn = false;
        expect((await post('not-json')).status).toBe(401);
        s.signedIn = true;
        for (const body of [{}, { computerId: COMPUTER }, { computerId: COMPUTER, method: 'tools/list', extra: 1 },
            { computerId: 'ABCDEF22-2222-4222-8222-222222222222', method: 'tools/list' }, { computerId: COMPUTER, method: 'tools/call', name: 'browser_launch', arguments: {} },
            { computerId: COMPUTER, method: 'tools/call', requestId: 'ABCDEF44-4444-4444-8444-444444444444', name: 'browser_launch', arguments: {} },
            { computerId: COMPUTER, method: 'tools/call', requestId, name: 'browser_launch', arguments: {}, binding: 'a'.repeat(64) },
            { computerId: COMPUTER, method: 'tools/call', requestId, name: 'browser_launch', arguments: {}, userId: USER }]) {
            expect((await post(body)).status, JSON.stringify(body)).toBe(400);
        }
        expect(s.order).toEqual([]);
    });

    it('is off by default and off without the staging Worker, its secret, Universe staging or a valid computer list', async () => {
        for (const [key, value] of [['EZIL_SHELL_BROWSER_TOOLS', undefined], ['EZIL_SHELL_BROWSER_TOOLS', 'true'],
            ['CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://api-desktop.ezil.work'], ['CLOUDFLARE_GUACAMOLE_HMAC_SECRET', ''],
            ['EZIL_BROWSER_TEST_ALLOWED_ORIGINS', 'https://example.test'], ['EZIL_SHELL_BROWSER_TOOLS_COMPUTERS', ''],
            ['EZIL_SHELL_BROWSER_TOOLS_COMPUTERS', COMPUTER + ',not-a-computer']] as const) {
            vi.stubEnv(key, value);
            const response = await post({ computerId: COMPUTER, method: 'tools/list' });
            expect([key, response.status, (await response.json()).error.code]).toEqual([key, 404, 'browser_tools_not_enabled']);
            vi.stubEnv(key, key === 'EZIL_SHELL_BROWSER_TOOLS' ? 'enabled' : key === 'CLOUDFLARE_GUACAMOLE_WORKER_URL'
                ? 'https://api-desktop-staging.ezil.work' : key === 'CLOUDFLARE_GUACAMOLE_HMAC_SECRET' ? 'secret'
                    : key === 'EZIL_BROWSER_TEST_ALLOWED_ORIGINS' ? 'https://universe-staging.ezil.work' : COMPUTER);
        }
        expect(s.order).toEqual([]);
    });

    it('refuses another owner\'s computer, an ineligible computer, a missing login and a non-AWS placement, with no relay', async () => {
        s.owned = false;
        expect((await post({ computerId: COMPUTER, method: 'tools/list' })).status).toBe(404);
        expect(s.order).toEqual(['owned']);
        s.owned = true; s.order = [];
        expect(await (await post({ computerId: OTHER, method: 'tools/list' })).json()).toMatchObject({ error: { code: 'browser_tools_unavailable' } });
        expect(s.order).toEqual(['owned']);
        s.order = []; s.logins = [null];
        expect(await (await call('browser_launch', { url: FIXTURE })).json()).toMatchObject({ error: { code: 'IDENTITY_REFRESH_REQUIRED' } });
        expect(s.order).toEqual(['owned', 'login']);
        s.order = []; s.aws = false;
        expect(await (await call('browser_launch', { url: FIXTURE })).json()).toMatchObject({ error: { code: 'browser_tools_unavailable' } });
        expect(s.order).toEqual(['owned', 'login', 'target']);
        expect(s.sent).toEqual([]);
    });

    it('lists the shared ezil-browser-tools/1 tools for an eligible running AWS computer, without a relay', async () => {
        const answer = await (await post({ computerId: COMPUTER, method: 'tools/list' })).json();
        expect(answer.contract).toBe('ezil-browser-tools/1');
        expect(answer.tools.map((tool: { name: string }) => tool.name)).toEqual(
            ['browser_open_url', 'browser_launch', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_close']);
        expect(s.targets[0]).toEqual([USER, COMPUTER, expect.objectContaining({ issuer: 'https://id.ezil.work/', subject: 'auth0|owner', sessionId: 'login-a' })]);
        expect(s.sent).toEqual([]);
    });

    it('relays one signed call with the server-derived binding, caps the channel timeout and returns only closed receipt fields', async () => {
        const response = await call('browser_launch', { url: FIXTURE });
        expect(response.status).toBe(200);
        const { result } = await response.json();
        expect(result).toEqual({ ok: true, runId: requestId, sessionId: 'S'.repeat(22), finalUrl: FIXTURE, title: 'WS2 fixture A', httpStatus: 200, elapsedMs: 120 });
        expect(s.sent).toHaveLength(1);
        expect(s.sent[0]!.url).toBe('https://api-desktop-staging.ezil.work/sandbox/guac-owner-computer/browser-observe');
        expect(s.sent[0]!.headers.get(PREVIEW_TOKEN_V2_HEADER)).toBeTruthy();
        const relayed = JSON.parse(s.sent[0]!.body);
        expect(Object.keys(relayed).sort()).toEqual(['binding', 'browserTool']);
        expect(relayed.binding).toMatch(/^[0-9a-f]{64}$/);
        expect(relayed.browserTool).toEqual({ operation: 'launch', requestId, url: FIXTURE, timeoutMs: 6000 });
        expect(s.order).toEqual(['owned', 'login', 'target', 'relay', 'login', 'target']);
        expect(JSON.stringify(await (await call('browser_snapshot', { sessionId: 'S'.repeat(22) })).json())).not.toMatch(/private-id-token|auth0\|owner|login-a/);
    });

    it('refuses invalid arguments and unapproved destinations before relaying', async () => {
        expect((await call('browser_click', { sessionId: 'S'.repeat(22), ref: 'e1' })).status).toBe(400);
        expect((await call('browser_attach', { sessionId: 'S'.repeat(22) })).status).toBe(400);
        expect(await (await call('browser_launch', { url: 'https://example.test/' })).json())
            .toEqual({ result: { ok: false, runId: requestId, error: 'destination_denied', stage: 'destination', retryable: false } });
        expect(s.sent).toEqual([]);
    });

    it('returns nothing from a call, recorded results included, once the login or the placement changed during it', async () => {
        s.logins = [login(), { ...login(), sessionId: 'login-b' }];
        expect(await (await call('browser_snapshot', { sessionId: 'S'.repeat(22) })).json()).toEqual(
            { error: { code: 'IDENTITY_REFRESH_REQUIRED', message: expect.any(String) } });
        s.logins = [login(), null];
        expect((await (await call('browser_snapshot', { sessionId: 'S'.repeat(22) })).json()).result).toBeUndefined();
        s.moveDuringCall = true; s.sent = [];
        s.reply = parsed => sidecarReply({ ok: true, runId: parsed.browserTool.requestId, sessionId: 'S'.repeat(22),
            pageUrl: FIXTURE, title: 'WS2 fixture A done', elements: [] });
        expect(await (await call('browser_snapshot', { sessionId: 'S'.repeat(22) })).json()).toEqual(
            { result: { ok: false, runId: requestId, error: 'browser_session_stale', stage: 'placement', retryable: false } });
    });

    it('answers a failed or mismatched relay as retryable browser_unavailable', async () => {
        s.reply = () => new Response('{}', { status: 503 });
        expect((await (await call('browser_close', { sessionId: 'S'.repeat(22) })).json()).result)
            .toEqual({ ok: false, runId: requestId, error: 'browser_unavailable', stage: 'runtime', retryable: true });
        s.reply = () => sidecarReply({ ok: true, runId: '55555555-5555-4555-8555-555555555555', sessionId: 'S'.repeat(22), closed: true });
        expect((await (await call('browser_close', { sessionId: 'S'.repeat(22) })).json()).result.error).toBe('browser_unavailable');
        s.reply = parsed => sidecarReply({ ok: false, runId: parsed.browserTool.requestId, error: 'browser_session_stale', stage: 'authorization', retryable: false });
        expect((await (await call('browser_close', { sessionId: 'S'.repeat(22) })).json()).result.error).toBe('browser_session_stale');
    });
});
