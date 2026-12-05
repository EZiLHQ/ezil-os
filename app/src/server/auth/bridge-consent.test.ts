/**
 * `bridgeExistingAuth0Identity`: the Auth0 bridge for a sign-in that started on `/oauth/consent`. An unknown EZiL ID
 * gets zero account creation, zero linking or confirmation, zero AI enrollment (the `ezil_os_ai_enroller` path that
 * grants membership and credits) and no session. An existing, linked, confirmed account gets the ordinary session and
 * nothing else. The ordinary bridge is shown alongside, unchanged: it still creates and enrolls.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const stub = vi.hoisted(() => ({
    listUsers: vi.fn(), createUser: vi.fn(), updateUserById: vi.fn(), generateLink: vi.fn(), verifyOtp: vi.fn(), signOut: vi.fn(),
    adminClient: vi.fn(), enroll: vi.fn(),
}));
vi.mock('./supabase-admin', () => ({ createAdminClient: stub.adminClient }));
vi.mock('./ai-enrollment', () => ({ enrollAiMember: stub.enroll }));
vi.mock('@/utils/supabase/server', () => ({ createClient: async () => ({ auth: { verifyOtp: stub.verifyOtp, signOut: stub.signOut } }) }));

import { bridgeAuth0Identity, bridgeExistingAuth0Identity } from './bridge';

const identity = { sub: 'auth0|one', email: 'Test@example.com' };
const linked = { id: 'supabase-user', email: 'test@example.com', email_confirmed_at: '2026-10-01T00:00:00Z', app_metadata: { auth0_sub: identity.sub, ezil_role: 'creator' } };

/** Everything that could create, change or credit an account. */
const writes = () => [stub.createUser, stub.updateUserById, stub.enroll];
const noSession = () => {
    expect(stub.generateLink).not.toHaveBeenCalled();
    expect(stub.verifyOtp).not.toHaveBeenCalled();
};

beforeEach(() => {
    vi.resetAllMocks();
    stub.adminClient.mockReturnValue({ auth: { admin: stub } });
    stub.listUsers.mockResolvedValue({ data: { users: [] }, error: null });
    stub.createUser.mockResolvedValue({ data: { user: linked }, error: null });
    stub.updateUserById.mockResolvedValue({ data: { user: linked }, error: null });
    stub.generateLink.mockResolvedValue({ data: { user: linked, properties: { hashed_token: 'private-otp' } }, error: null });
    stub.verifyOtp.mockResolvedValue({ data: { user: linked, session: { access_token: 'private-session' } }, error: null });
});

describe('consent-origin sign-in: an existing linked account only', () => {
    it('an existing, linked, confirmed account gets the ordinary session, and nothing is created, changed or enrolled', async () => {
        stub.listUsers.mockResolvedValue({ data: { users: [linked] }, error: null });
        await bridgeExistingAuth0Identity(identity);
        expect(stub.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: 'test@example.com' });
        expect(stub.verifyOtp).toHaveBeenCalledWith({ type: 'magiclink', token_hash: 'private-otp' });
        for (const write of writes()) expect(write).not.toHaveBeenCalled();
    });

    it('🔴 an unknown EZiL ID: zero account creation, zero credit grant (no enrollment), no session', async () => {
        await expect(bridgeExistingAuth0Identity(identity)).rejects.toMatchObject({ code: 'consent_account_required' });
        for (const write of writes()) expect(write).not.toHaveBeenCalled();
        noSession();
    });

    it.each([
        ['not linked to any EZiL ID yet', { ...linked, app_metadata: { ezil_role: 'creator' } }],
        ['linked with a null subject', { ...linked, app_metadata: { auth0_sub: null } }],
        ['unconfirmed', { ...linked, email_confirmed_at: null }],
        ['with no confirmation field', { ...linked, email_confirmed_at: undefined }],
    ])('🔴 an account %s is not linked, confirmed or enrolled here: consent_account_required', async (_label, user) => {
        stub.listUsers.mockResolvedValue({ data: { users: [user] }, error: null });
        await expect(bridgeExistingAuth0Identity(identity)).rejects.toMatchObject({ code: 'consent_account_required' });
        for (const write of writes()) expect(write).not.toHaveBeenCalled();
        noSession();
    });

    it('an account linked to another EZiL ID is account_conflict, with nothing written', async () => {
        stub.listUsers.mockResolvedValue({ data: { users: [{ ...linked, app_metadata: { auth0_sub: 'auth0|other' } }] }, error: null });
        await expect(bridgeExistingAuth0Identity(identity)).rejects.toMatchObject({ code: 'account_conflict' });
        for (const write of writes()) expect(write).not.toHaveBeenCalled();
        noSession();
    });

    it('searches every page before refusing, and still creates nothing', async () => {
        stub.listUsers.mockResolvedValueOnce({ data: { users: Array.from({ length: 1000 }, () => ({ email: 'other@example.com' })) }, error: null })
            .mockResolvedValueOnce({ data: { users: [linked] }, error: null });
        await bridgeExistingAuth0Identity(identity);
        expect(stub.listUsers).toHaveBeenNthCalledWith(2, { page: 2, perPage: 1000 });
        expect(stub.createUser).not.toHaveBeenCalled();
    });

    it('fails closed when the account list cannot be read', async () => {
        stub.listUsers.mockResolvedValue({ data: null, error: { message: 'sensitive-provider-detail' } });
        await expect(bridgeExistingAuth0Identity(identity)).rejects.toThrow(/^session_failed$/);
        for (const write of writes()) expect(write).not.toHaveBeenCalled();
        noSession();
    });
});

describe('ordinary sign-in is unchanged', () => {
    it('an unknown EZiL ID still gets a new confirmed account, AI enrollment and a session', async () => {
        await bridgeAuth0Identity(identity);
        expect(stub.createUser).toHaveBeenCalledWith({ email: 'test@example.com', email_confirm: true, app_metadata: { auth0_sub: 'auth0|one' } });
        expect(stub.enroll).toHaveBeenCalledWith(linked.id, identity.sub);
        expect(stub.verifyOtp).toHaveBeenCalledOnce();
    });
});
