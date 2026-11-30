import { afterEach, describe, expect, it, vi } from 'vitest';

import { editorCredential, type EditorCredentialDeps, type MintOutcome } from './editor-credential';

const USER = '11111111-1111-4111-8111-111111111111';
const COMPUTER = '22222222-2222-4222-8222-222222222222';
const SUBJECT = 'auth0|builder';
const TOKEN = 'header.owner-access-token.signature';

function deps(overrides: Partial<EditorCredentialDeps> = {}) {
    const order: string[] = [];
    const value: EditorCredentialDeps = {
        enroll: vi.fn(async () => { order.push('enroll'); return { ok: true }; }),
        freeCredits: vi.fn(async () => { order.push('free'); }),
        mint: vi.fn(async () => { order.push('mint'); return { ok: true as const, accessToken: TOKEN }; }),
        includedModels: vi.fn(async () => ['gemini-3.8-flash']),
        creditsPending: vi.fn(async () => false),
        push: vi.fn(async () => { order.push('push'); return { ok: true as const, stored: true }; }),
        ...overrides,
    };
    return { value, order };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('owner model credential for an editor start', () => {
    it('enrolls the verified subject, then mints and pushes the owner token with the plan, to this computer only', async () => {
        const { value, order } = deps();
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        expect(await editorCredential(USER, SUBJECT, value)(COMPUTER)).toEqual({ ok: true });
        expect(order.slice(0, 2).sort()).toEqual(['enroll', 'free']);
        expect(order.slice(2)).toEqual(['mint', 'push']);
        expect(value.enroll).toHaveBeenCalledWith(USER, SUBJECT);
        expect(value.mint).toHaveBeenCalledWith(USER, SUBJECT, expect.any(AbortSignal));
        expect(value.push).toHaveBeenCalledWith(COMPUTER, TOKEN, ['gemini-3.8-flash'], false);
        expect(JSON.stringify(info.mock.calls)).not.toContain(TOKEN);
        expect(JSON.stringify(info.mock.calls)).not.toContain(SUBJECT);
    });

    it('treats enrollment and the Free grant as best effort, as at sign-in', async () => {
        const { value } = deps({ enroll: vi.fn(async () => { throw new Error('db'); }), freeCredits: vi.fn(async () => { throw new Error('x'); }) });
        vi.spyOn(console, 'info').mockImplementation(() => {});
        expect(await editorCredential(USER, SUBJECT, value)(COMPUTER)).toEqual({ ok: true });
    });

    it('answers fixed codes: identity mismatch and no member role are definite, everything else is retryable', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        const mismatch = deps({ mint: vi.fn(async () => ({ ok: false as const, reason: 'ai_identity_mismatch' as const })) });
        expect(await editorCredential(USER, SUBJECT, mismatch.value)(COMPUTER)).toEqual({ ok: false, reason: 'ai_identity_mismatch' });
        expect(mismatch.value.push).not.toHaveBeenCalled();
        const role = deps({ push: vi.fn(async () => ({ ok: false as const, skipped: 'no_ezil_role' as const })) });
        expect(await editorCredential(USER, SUBJECT, role.value)(COMPUTER)).toEqual({ ok: false, reason: 'ai_member_not_enrolled' });
        for (const push of [async () => ({ ok: false as const, error: 'worker_http_500' }), async () => { throw new Error('net'); }]) {
            expect(await editorCredential(USER, SUBJECT, deps({ push: vi.fn(push) }).value)(COMPUTER))
                .toEqual({ ok: false, reason: 'ai_credential_unavailable' });
        }
        expect(await editorCredential(USER, SUBJECT, deps({ mint: vi.fn(async () => { throw new Error('gotrue'); }) }).value)(COMPUTER))
            .toEqual({ ok: false, reason: 'ai_credential_unavailable' });
    });

    it('keeps an unreadable plan out of the push (the Worker keeps its list) and signs an unreadable receipt as null', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        const { value } = deps({ includedModels: vi.fn(async () => { throw new Error('x'); }), creditsPending: vi.fn(async () => undefined) });
        await editorCredential(USER, SUBJECT, value)(COMPUTER);
        expect(value.push).toHaveBeenCalledWith(COMPUTER, TOKEN, undefined, null);
    });

    it('answers within its budget and never pushes once the budget is spent', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => {});
        let release!: () => void;
        const { value } = deps({
            budgetMs: 1_000,
            mint: vi.fn(() => new Promise<MintOutcome>(resolve => { release = () => resolve({ ok: true, accessToken: TOKEN }); })),
        });
        const pending = editorCredential(USER, SUBJECT, value)(COMPUTER);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await pending).toEqual({ ok: false, reason: 'ai_credential_unavailable' });
        release();
        await vi.runAllTimersAsync();
        expect(value.push).not.toHaveBeenCalled();
        expect((value.mint as ReturnType<typeof vi.fn>).mock.calls[0]![2].aborted).toBe(true);
    });
});
