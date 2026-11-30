import { describe, expect, it, vi } from 'vitest';

import { handleProfileTools, type EndpointDeps } from './endpoint';

const URL_ = 'https://os-staging.ezil.work/api/first-party/universe/profile-tools/v1';
const KEY = '7a0c2f5e-3d1b-4c6a-9e8f-0123456789ab';
const SESSION = '00000000-0000-4000-8000-0000000000a1';

function request(body: unknown, headers: Record<string, string> = {}) {
    return new Request(URL_, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: 'EZiL-Universe-Presenter x.y.z', ...headers } });
}

function deps(overrides: Partial<EndpointDeps> = {}) {
    const call = vi.fn(async () => ({ status: 'closed', reason: null }));
    const value: EndpointDeps = {
        enabled: true,
        readBody: async (message) => new Uint8Array(await message.arrayBuffer()),
        verify: vi.fn(async (_h, _r, op) => ({ kind: 'accepted' as const, op, jti: 'j', subject: 'auth0|builder', verifiedEmail: null })),
        resolveAccount: vi.fn(async () => 'user-1'),
        operations: vi.fn(() => ({ call, osOrigin: 'https://os-staging.ezil.work', browserOpen: vi.fn(), browserProfileOpen: vi.fn(), browserObserve: vi.fn() })),
        audit: () => {},
        ...overrides,
    };
    return { value, call };
}

const close = { op: 'editor.chat.close', input: { sessionId: SESSION } };

describe('Universe profile tools endpoint', () => {
    it('is a plain 404 while off, before reading anything', async () => {
        const { value } = deps({ enabled: false });
        const response = await handleProfileTools(request(close, { 'idempotency-key': KEY }), value);
        expect(response.status).toBe(404);
        expect(value.verify).not.toHaveBeenCalled();
    });

    it('runs one verified op for the resolved builder and tags the response', async () => {
        const { value, call } = deps();
        const response = await handleProfileTools(request(close, { 'idempotency-key': KEY }), value);
        expect(response.status).toBe(200);
        expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
        expect(await response.json()).toEqual({ sessionId: SESSION, status: 'closed', closed: true, reason: null });
        expect(value.resolveAccount).toHaveBeenCalledWith('auth0|builder', null);
        expect(value.operations).toHaveBeenCalledWith('user-1', 'j', 'auth0|builder');
        expect(call).toHaveBeenCalledWith('agentSession.close', 'mutation', { sessionId: SESSION, idempotencyKey: KEY });
    });

    it('refuses unknown ops, extra envelope members, a missing or stray key and bad input before or without side effects', async () => {
        const cases: [unknown, Record<string, string>][] = [
            [{ op: 'computer.delete', input: {} }, { 'idempotency-key': KEY }],
            [{ op: 'agentSession.close', input: {} }, { 'idempotency-key': KEY }],
            [{ ...close, path: '/api/trpc/computer.delete' }, { 'idempotency-key': KEY }],
            [close, {}],
            [close, { 'idempotency-key': 'not-a-uuid' }],
            [{ op: 'editor.status', input: { computerId: SESSION } }, { 'idempotency-key': KEY }],
            ['{"op":"editor.chat.close"', { 'idempotency-key': KEY }],
        ];
        for (const [body, headers] of cases) {
            const { value } = deps();
            expect((await handleProfileTools(request(body, headers), value)).status, JSON.stringify(body)).toBe(400);
            expect(value.verify).not.toHaveBeenCalled();
        }
        const { value, call } = deps();
        expect((await handleProfileTools(request({ op: 'editor.chat.close', input: { sessionId: 'x' } }, { 'idempotency-key': KEY }), value)).status).toBe(400);
        expect(call).not.toHaveBeenCalled();
    });

    it('maps presenter refusals and never resolves an account for them', async () => {
        for (const [code, status] of [['presenter_invalid', 401], ['subject_token_invalid', 401], ['subject_mismatch', 403], ['replayed', 401], ['unavailable', 503]] as const) {
            const { value } = deps({ verify: async () => ({ kind: 'rejected', code, detail: code }) });
            const response = await handleProfileTools(request(close, { 'idempotency-key': KEY }), value);
            expect(response.status).toBe(status);
            expect(await response.json()).toEqual({ error: { code, retryable: code === 'unavailable' } });
            expect(value.resolveAccount).not.toHaveBeenCalled();
        }
    });

    it('refuses a builder with no OS account it may act for', async () => {
        const { value, call } = deps({ resolveAccount: async () => null });
        expect((await handleProfileTools(request(close, { 'idempotency-key': KEY }), value)).status).toBe(403);
        expect(call).not.toHaveBeenCalled();
    });
});
