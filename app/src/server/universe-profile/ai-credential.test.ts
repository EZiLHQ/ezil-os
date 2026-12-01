import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { AiEnrollResult } from '@/server/auth/ai-enrollment';
import type { AiCredentialPushResult } from '@/server/lib/ai-credential';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';

import { createProfileAiCredential, resetProfileAiCredentialForTests, type ProfileAiAccount, type ProfileAiCredentialDeps, type ProfileAiMint,
    type ProfileAiTrigger } from './ai-credential';

const USER = '3f1c2a4b-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const COMPUTER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const SESSION = '5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d';
const SUBJECT = 'auth0|subject-sentinel-7f3a';
const EMAIL = 'email-sentinel-7f3a@example.test';
const REFRESH = 'refresh-sentinel-7f3a';
const OTP = 'otp-sentinel-7f3a';
const T0 = 1_900_000_000_000;
const MIN = 60_000;
const ctx = { userId: USER, subject: SUBJECT, computerId: COMPUTER };
const SANDBOX = deriveGuacamoleSandboxId(USER, COMPUTER);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'ES256' })}.${b64(claims)}.sig-${randomUUID()}`;

/** Every console line and every deps.log line, for the hygiene check (C14) after each test. */
const output: string[] = [];
const minted: string[] = [];

function harness(overrides: Partial<ProfileAiCredentialDeps> = {}, life = 60 * MIN) {
    let clock = T0;
    const lines: string[] = [];
    /** The default fakes, for assertions; `overrides` replace them in what the module is given. */
    const deps = {
        configured: vi.fn(() => true),
        enrollmentConfigured: vi.fn(() => true),
        readAccount: vi.fn(async (_userId: string): Promise<ProfileAiAccount | null> => ({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: 'creator' })),
        enroll: vi.fn(async (_userId: string, _sub: string): Promise<AiEnrollResult> => ({ ok: true })),
        enqueueFree: vi.fn(async (_userId: string): Promise<void> => undefined),
        mint: vi.fn(async (account: { userId: string; email: string; sub: string }): Promise<ProfileAiMint> => {
            const token = jwt({ sub: account.userId, exp: Math.floor((clock + life) / 1000), role: 'authenticated',
                app_metadata: { ezil_role: 'creator' } });
            minted.push(token);
            return { accessToken: token, revoked: true };
        }),
        push: vi.fn(async (_userId: string, _sandbox: string, _token: string): Promise<AiCredentialPushResult> => ({ ok: true, stored: true })),
        now: vi.fn(() => clock),
        log: vi.fn((line: string) => { lines.push(line); output.push(line); }),
    };
    const { renew } = createProfileAiCredential({ ...deps, ...overrides });
    const io = () => deps.readAccount.mock.calls.length + deps.enroll.mock.calls.length + deps.enqueueFree.mock.calls.length
        + deps.mint.mock.calls.length + deps.push.mock.calls.length;
    return { deps, renew, lines, io, advance: (ms: number) => { clock += ms; }, set: (at: number) => { clock = at; } };
}
const pushedToken = (deps: { push: { mock: { calls: unknown[][] } } }, i: number) => deps.push.mock.calls[i]![2] as string;

beforeEach(() => {
    resetProfileAiCredentialForTests();
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { output.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
    }
});
afterEach(() => {
    // C14: across every case, no secret or identifier reaches a log line.
    const all = output.join('\n');
    for (const sentinel of [SUBJECT, EMAIL, REFRESH, OTP, USER, COMPUTER, SESSION, SANDBOX, ...minted]) expect(all).not.toContain(sentinel);
    for (const line of output.filter(l => l.includes('ezil_universe_profile_ai_credential'))) {
        expect(Object.keys(JSON.parse(line)).sort()).toEqual(['enroll', 'event', 'minted', 'outcome', 'revoked', 'trigger']);
    }
    output.length = 0;
    minted.length = 0;
    vi.restoreAllMocks();
});

describe('profile AI credential renewal', () => {
    it('C1: role present, nothing cached: reads the account, mints, pushes to the computer\'s own sandbox', async () => {
        const { deps, renew, lines } = harness();
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.readAccount).toHaveBeenCalledExactlyOnceWith(USER);
        expect(deps.mint).toHaveBeenCalledExactlyOnceWith({ userId: USER, email: EMAIL, sub: SUBJECT });
        expect(deps.push).toHaveBeenCalledExactlyOnceWith(USER, SANDBOX, minted[0]);
        expect(deps.readAccount.mock.invocationCallOrder[0]).toBeLessThan(deps.mint.mock.invocationCallOrder[0]!);
        expect(deps.mint.mock.invocationCallOrder[0]).toBeLessThan(deps.push.mock.invocationCallOrder[0]!);
        expect(deps.enroll).not.toHaveBeenCalled();
        expect(deps.enqueueFree).not.toHaveBeenCalled();
        expect(lines.map(l => JSON.parse(l))).toEqual([{ event: 'ezil_universe_profile_ai_credential', trigger: 'chat_send', outcome: 'pushed',
            minted: true, revoked: true, enroll: null }]);
    });

    it('C2: no role yet: enrolls once with exactly (userId, subject) before the mint, then mints and pushes', async () => {
        const { deps, renew, lines } = harness();
        deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.enroll).toHaveBeenCalledExactlyOnceWith(USER, SUBJECT);
        expect(deps.enroll.mock.invocationCallOrder[0]).toBeLessThan(deps.mint.mock.invocationCallOrder[0]!);
        expect(deps.push).toHaveBeenCalledOnce();
        expect(JSON.parse(lines[0]!)).toMatchObject({ outcome: 'pushed', minted: true, enroll: 'ok' });
    });

    it('C3: enrollment unconfigured or unavailable backs off 30 s; a definite refusal backs off 10 minutes; nothing is minted', async () => {
        const off = harness({ enrollmentConfigured: vi.fn(() => false) });
        off.deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
        expect(await off.renew(ctx, 'chat_send')).toBe('enroll_unavailable');
        expect(off.deps.enroll).not.toHaveBeenCalled();
        expect(JSON.parse(off.lines[0]!)).toMatchObject({ enroll: 'disabled', minted: false });

        resetProfileAiCredentialForTests();
        const t = harness();
        t.deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
        t.deps.enroll.mockResolvedValue({ ok: false, code: 'timeout' });
        expect(await t.renew(ctx, 'chat_send')).toBe('enroll_unavailable');
        expect(t.deps.mint).not.toHaveBeenCalled();
        expect(t.deps.push).not.toHaveBeenCalled();
        t.advance(29_000);
        expect(await t.renew(ctx, 'chat_send')).toBe('backoff');
        expect(t.deps.enroll).toHaveBeenCalledOnce();
        t.advance(2_000);
        t.deps.enroll.mockResolvedValue({ ok: true });
        expect(await t.renew(ctx, 'chat_send')).toBe('pushed');
        expect(t.deps.enroll).toHaveBeenCalledTimes(2);

        resetProfileAiCredentialForTests();
        const r = harness();
        r.deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
        r.deps.enroll.mockResolvedValue({ ok: false, code: 'subject_mismatch' });
        expect(await r.renew(ctx, 'chat_send')).toBe('enroll_refused');
        expect(JSON.parse(r.lines[0]!)).toMatchObject({ outcome: 'enroll_refused', enroll: 'subject_mismatch' });
        r.advance(9 * MIN);
        expect(await r.renew(ctx, 'chat_send')).toBe('backoff');
        expect(r.deps.enroll).toHaveBeenCalledOnce();
        r.advance(2 * MIN);
        expect(await r.renew(ctx, 'chat_send')).toBe('enroll_refused');
        expect(r.deps.enroll).toHaveBeenCalledTimes(2);
        expect(r.deps.mint).not.toHaveBeenCalled();
    });

    it.each([
        ['no account', null],
        ['another subject', { email: EMAIL, auth0Sub: 'auth0|someone-else', ezilRole: 'creator' }],
        ['no email', { email: null, auth0Sub: SUBJECT, ezilRole: 'creator' }],
    ])('C4: %s is account_unbound: no enroll, mint or push, and a cached token is dropped', async (_name, account) => {
        const { deps, renew, advance } = harness();
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        advance(50 * MIN);
        deps.readAccount.mockResolvedValueOnce(account as never);
        expect(await renew(ctx, 'chat_send')).toBe('account_unbound');
        expect(deps.enroll).not.toHaveBeenCalled();
        expect(deps.mint).toHaveBeenCalledOnce();
        expect(deps.push).toHaveBeenCalledOnce();
        // The next good call mints again (the cached token, though still valid, is gone).
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledTimes(2);
        expect(pushedToken(deps, 1)).toBe(minted[1]);
    });

    it.each([
        ['another user\'s token', () => ({ accessToken: jwt({ sub: randomUUID(), exp: T0 / 1000 + 3600, app_metadata: { ezil_role: 'creator' } }), revoked: true })],
        ['a token without ezil_role', () => ({ accessToken: jwt({ sub: USER, exp: T0 / 1000 + 3600, app_metadata: {} }), revoked: true })],
        ['a token with under 2 minutes left', () => ({ accessToken: jwt({ sub: USER, exp: T0 / 1000 + 119, app_metadata: { ezil_role: 'creator' } }), revoked: true })],
        ['no token at all', () => ({ accessToken: 'not-a-jwt', revoked: false })],
    ])('C5: %s is mint_unusable and never pushed; no new mint for 30 s', async (_name, answer) => {
        const { deps, renew, advance } = harness();
        deps.mint.mockImplementation(async () => answer());
        expect(await renew(ctx, 'chat_send')).toBe('mint_unusable');
        expect(deps.push).not.toHaveBeenCalled();
        advance(29_000);
        expect(await renew(ctx, 'chat_send')).toBe('backoff');
        expect(deps.mint).toHaveBeenCalledOnce();
    });

    it('C5: a mint that throws is mint_failed, not pushed, and not retried for 30 s', async () => {
        const { deps, renew, advance, lines } = harness();
        deps.mint.mockRejectedValue(new Error(`provider said ${EMAIL} ${OTP}`));
        expect(await renew(ctx, 'chat_send')).toBe('mint_failed');
        expect(deps.push).not.toHaveBeenCalled();
        expect(JSON.parse(lines[0]!)).toMatchObject({ outcome: 'mint_failed', minted: false, revoked: null });
        advance(29_000);
        expect(await renew(ctx, 'chat_send')).toBe('backoff');
        advance(2_000);
        expect(await renew(ctx, 'chat_send')).toBe('mint_failed');
        expect(deps.mint).toHaveBeenCalledTimes(2);
    });

    it('C6: the cached token is pushed again until renewAt (exp - 15 min, or half the life of a short token)', async () => {
        const { deps, renew, advance } = harness();
        await renew(ctx, 'chat_send');
        advance(5 * MIN);
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledOnce();
        expect(pushedToken(deps, 1)).toBe(pushedToken(deps, 0));
        advance(40 * MIN - 1);
        await renew(ctx, 'chat_send');
        expect(deps.mint).toHaveBeenCalledOnce();
        advance(1);
        await renew(ctx, 'chat_send');
        expect(deps.mint).toHaveBeenCalledTimes(2);
        expect(pushedToken(deps, 3)).toBe(minted[1]);

        resetProfileAiCredentialForTests();
        const short = harness({}, 4 * MIN);
        await short.renew(ctx, 'chat_send');
        short.advance(2 * MIN - 1);
        await short.renew(ctx, 'chat_send');
        expect(short.deps.mint).toHaveBeenCalledOnce();
        short.advance(1);
        await short.renew(ctx, 'chat_send');
        expect(short.deps.mint).toHaveBeenCalledTimes(2);
    });

    it('C7: after a mint failure a cached token with 2+ minutes left is still pushed, in the failing call and in its backoff', async () => {
        const { deps, renew, advance } = harness();
        await renew(ctx, 'chat_send');
        const first = minted[0];
        advance(46 * MIN);
        deps.mint.mockRejectedValue(new Error('down'));
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        advance(10_000);
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledTimes(2);
        expect(deps.push.mock.calls.map(([, , token]) => token)).toEqual([first, first, first]);
        // Under 2 minutes left: nothing to push.
        advance(12 * MIN);
        expect(await renew(ctx, 'chat_send')).toBe('mint_failed');
        expect(deps.push).toHaveBeenCalledTimes(3);
    });

    it('C7: after account_unbound the cached token is never pushed, even in a later mint failure', async () => {
        const { deps, renew, advance } = harness();
        await renew(ctx, 'chat_send');
        advance(46 * MIN);
        deps.readAccount.mockResolvedValueOnce(null);
        expect(await renew(ctx, 'chat_send')).toBe('account_unbound');
        deps.mint.mockRejectedValue(new Error('down'));
        expect(await renew(ctx, 'chat_send')).toBe('mint_failed');
        advance(1_000);
        expect(await renew(ctx, 'chat_send')).toBe('backoff');
        expect(deps.push).toHaveBeenCalledOnce();
    });

    it('C8: concurrent ops for one user share one mint (and one enrollment), and each pushes', async () => {
        const { deps, renew, lines } = harness();
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const real = deps.mint.getMockImplementation()!;
        deps.mint.mockImplementation(async (account) => { await gate; return real(account); });
        const start = renew(ctx, 'editor_start');
        const send = renew(ctx, 'chat_send');
        await vi.waitFor(() => expect(deps.mint).toHaveBeenCalledOnce());
        release();
        expect(await Promise.all([start, send])).toEqual(['pushed', 'pushed']);
        expect(deps.mint).toHaveBeenCalledOnce();
        expect(deps.push).toHaveBeenCalledTimes(2);
        expect(lines.map(l => JSON.parse(l).minted).sort()).toEqual([false, true]);

        resetProfileAiCredentialForTests();
        const role = harness();
        role.deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
        expect(await Promise.all([role.renew(ctx, 'chat_send'), role.renew({ ...ctx, computerId: randomUUID() }, 'editor_start')]))
            .toEqual(['pushed', 'pushed']);
        expect(role.deps.enroll).toHaveBeenCalledOnce();
        expect(role.deps.mint).toHaveBeenCalledOnce();
    });

    it('C9: editor.status renews every 60 s while not ready, every 10 minutes once ready; a send always pushes', async () => {
        const { deps, renew, advance, lines, io } = harness();
        expect(await renew(ctx, 'editor_status', { ready: false })).toBe('pushed');
        const before = { io: io(), lines: lines.length };
        advance(59_000);
        // Not due: no I/O dependency is called and nothing is logged (configured() and now() are plain reads).
        expect(await renew(ctx, 'editor_status', { ready: false })).toBe('not_due');
        expect({ io: io(), lines: lines.length }).toEqual(before);
        advance(2_000);
        expect(await renew(ctx, 'editor_status', { ready: false })).toBe('pushed');
        advance(61_000);
        expect(await renew(ctx, 'editor_status', { ready: true })).toBe('not_due');
        // The last attempt was at +61 s and it is now +122 s: one second short of ten minutes after it, then exactly.
        advance(538_000);
        expect(await renew(ctx, 'editor_status', { ready: true })).toBe('not_due');
        advance(1_000);
        expect(await renew(ctx, 'editor_status', { ready: true })).toBe('pushed');
        expect(deps.push).toHaveBeenCalledTimes(3);
        // Concurrent polls of one computer push once.
        advance(10 * MIN);
        expect(await Promise.all([renew(ctx, 'editor_status', { ready: true }), renew(ctx, 'editor_status', { ready: true })])).toEqual(['pushed', 'not_due']);
        expect(deps.push).toHaveBeenCalledTimes(4);
        // A send is never throttled.
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.push).toHaveBeenCalledTimes(6);
        // ... and counts as this computer's attempt.
        expect(await renew(ctx, 'editor_status', { ready: false })).toBe('not_due');
        // Another computer of the same user has its own throttle.
        expect(await renew({ ...ctx, computerId: randomUUID() }, 'editor_status', { ready: true })).toBe('pushed');
    });

    it('C10: the Free receipt is enqueued exactly once per editor start, before its push; never for a send or a status check', async () => {
        const { deps, renew } = harness();
        await renew(ctx, 'editor_start');
        expect(deps.enqueueFree).toHaveBeenCalledExactlyOnceWith(USER);
        expect(deps.enqueueFree.mock.invocationCallOrder[0]).toBeLessThan(deps.push.mock.invocationCallOrder[0]!);
        await renew(ctx, 'chat_send');
        await renew({ ...ctx, computerId: randomUUID() }, 'editor_status');
        expect(deps.enqueueFree).toHaveBeenCalledOnce();
        await renew(ctx, 'editor_start');
        expect(deps.enqueueFree).toHaveBeenCalledTimes(2);
        // A receipt enqueue that fails never blocks the push.
        deps.enqueueFree.mockRejectedValueOnce(new Error('billing down'));
        expect(await renew(ctx, 'editor_start')).toBe('pushed');
    });

    it.each([
        [{ ok: false, error: 'worker_http_500' }, 'worker_http_500'],
        [{ ok: false, error: 'push_failed' }, 'push_failed'],
        [{ ok: false, error: 'sync_failed' }, 'push_failed'],
        [{ ok: false, skipped: 'no_ezil_role' }, 'push_skipped'],
        [{ ok: true, stored: false }, 'not_stored'],
    ] as [AiCredentialPushResult, string][])('C11: a push answering %j is %s; the token stays cached and the next send pushes without minting', async (answer, outcome) => {
        const { deps, renew } = harness();
        deps.push.mockResolvedValueOnce(answer);
        expect(await renew(ctx, 'chat_send')).toBe(outcome);
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledOnce();
        expect(pushedToken(deps, 1)).toBe(pushedToken(deps, 0));
    });

    it('C12: unconfigured: no dependency is called and nothing is logged', async () => {
        const { deps, renew, lines, io } = harness({ configured: vi.fn(() => false) });
        for (const trigger of ['editor_start', 'editor_status', 'chat_send'] as ProfileAiTrigger[]) {
            expect(await renew(ctx, trigger)).toBe('not_configured');
        }
        expect(io()).toBe(0);
        expect(deps.now).not.toHaveBeenCalled();
        expect(deps.enrollmentConfigured).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
        expect(output).toEqual([]);
    });

    it('C13: dependencies that throw, synchronously or not, never make renew throw', async () => {
        const boom = () => { throw new Error(`sync ${EMAIL}`); };
        const reject = async () => { throw new Error(`async ${SUBJECT}`); };
        const allSync = harness({ configured: boom, enrollmentConfigured: boom, readAccount: boom, enroll: boom, enqueueFree: boom,
            mint: boom, push: boom, now: boom, log: boom } as unknown as Partial<ProfileAiCredentialDeps>);
        for (const trigger of ['editor_start', 'editor_status', 'chat_send'] as ProfileAiTrigger[]) expect(await allSync.renew(ctx, trigger)).toBe('failed');

        const allAsync = harness({ readAccount: reject, enroll: reject, enqueueFree: reject, mint: reject, push: reject, log: boom } as unknown as Partial<ProfileAiCredentialDeps>);
        for (const trigger of ['editor_start', 'editor_status', 'chat_send'] as ProfileAiTrigger[]) {
            resetProfileAiCredentialForTests();
            expect(await allAsync.renew(ctx, trigger)).toBe('failed');
        }

        // One at a time.
        for (const [name, fn] of [['readAccount', boom], ['readAccount', reject], ['enroll', reject], ['push', boom], ['push', reject], ['now', boom]] as const) {
            resetProfileAiCredentialForTests();
            const one = harness({ [name]: fn } as Partial<ProfileAiCredentialDeps>);
            if (name === 'enroll') one.deps.readAccount.mockResolvedValue({ email: EMAIL, auth0Sub: SUBJECT, ezilRole: null });
            await expect(one.renew(ctx, 'chat_send')).resolves.toBe('failed');
        }
        resetProfileAiCredentialForTests();
        const logBoom = harness({ log: boom });
        await expect(logBoom.renew(ctx, 'chat_send')).resolves.toBe('pushed');
    });

    it('C14: one line per run that did I/O, with exactly the fixed keys and no identifiers', async () => {
        const { renew, lines, advance } = harness();
        const runs: [ProfileAiTrigger, string][] = [['editor_start', 'pushed'], ['chat_send', 'pushed'], ['editor_status', 'not_due']];
        for (const [trigger, outcome] of runs) {
            const before = lines.length;
            expect(await renew(ctx, trigger)).toBe(outcome);
            expect(lines.length - before).toBe(outcome === 'not_due' ? 0 : 1);
            advance(1_000);
        }
        for (const line of lines) {
            expect(Object.keys(JSON.parse(line)).sort()).toEqual(['enroll', 'event', 'minted', 'outcome', 'revoked', 'trigger']);
            expect(line).not.toContain(USER.slice(0, 8));
        }
    });

    it('C15: at 1,000 users the maps are cleared, and the next call still works', async () => {
        const { deps, renew } = harness();
        const users = Array.from({ length: 1_000 }, () => randomUUID());
        for (const userId of users) expect(await renew({ ...ctx, userId }, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledTimes(1_000);
        // The first user is still cached at exactly 1,000 entries.
        await renew({ ...ctx, userId: users[0]! }, 'chat_send');
        expect(deps.mint).toHaveBeenCalledTimes(1_000);
        // A 1,001st user clears the maps; it and the first user both mint again, and work.
        expect(await renew(ctx, 'chat_send')).toBe('pushed');
        expect(await renew({ ...ctx, userId: users[0]! }, 'chat_send')).toBe('pushed');
        expect(deps.mint).toHaveBeenCalledTimes(1_002);
    });
});
