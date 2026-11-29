import { randomUUID, webcrypto } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
    bodyDigest, parsePresenterConfig, presenterEnabled, verifyPresenter,
    PRESENTER_AUDIENCE, PRESENTER_ISSUER, PRESENTER_TYPE, SUBJECT_ISSUER, type PresenterDeps,
} from './presenter';

const NOW = 1_800_000_000;
const SUB = 'auth0|builder-one';
const AUDIENCE = 'SyntheticUniverseClient';
const b64 = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

async function keyPair(kid = 'universe-staging-1') {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { x, y } = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    return { kid, privateKey: pair.privateKey, jwk: { kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig', kid, x, y } };
}

async function sign(privateKey: webcrypto.CryptoKey, header: unknown, claims: unknown) {
    const input = `${b64(header)}.${b64(claims)}`;
    const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(input));
    return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

async function setup() {
    const key = await keyPair();
    const config = await parsePresenterConfig({ EZIL_UNIVERSE_PRESENTER_JWKS: JSON.stringify({ keys: [key.jwk] }), EZIL_UNIVERSE_ID_TOKEN_AUDIENCE: AUDIENCE });
    expect(config).toBeDefined();
    const used = new Set<string>();
    const deps: PresenterDeps = {
        config, now: () => NOW,
        verifySubjectToken: vi.fn(async (token: string, audience: string) => {
            if (token !== 'id-token-for-builder-one' || audience !== AUDIENCE) throw new Error('invalid');
            return { subject: SUB, expiresAt: (NOW + 600) * 1000, verifiedEmail: 'builder@example.com' };
        }),
        consumeJti: vi.fn(async (jti: string) => (used.has(jti) ? false : (used.add(jti), true))),
    };
    const raw = new TextEncoder().encode('{"op":"editor.chat.close","input":{"sessionId":"00000000-0000-4000-8000-000000000001"}}');
    const idk = randomUUID();
    const claims = (overrides: Record<string, unknown> = {}) => ({
        iss: PRESENTER_ISSUER, aud: PRESENTER_AUDIENCE, iat: NOW - 1, exp: NOW + 29, jti: randomUUID(), op: 'editor.chat.close',
        body_sha256: bodyDigest(raw), idk, idp_iss: SUBJECT_ISSUER, sub: SUB, subject_token: 'id-token-for-builder-one', ...overrides,
    });
    const header = { alg: 'ES256', typ: PRESENTER_TYPE, kid: key.kid };
    const present = async (c = claims(), h: unknown = header, k = key.privateKey) => `EZiL-Universe-Presenter ${await sign(k, h, c)}`;
    return { key, deps, raw, idk, claims, header, present };
}

describe('Universe presenter', () => {
    it('is on only with the exact switch on the staging OS audience', () => {
        expect(presenterEnabled({ EZIL_UNIVERSE_PROFILE_TOOLS: 'enabled', EZIL_DELEGATION_AUDIENCE: 'https://os-staging.ezil.work' })).toBe(true);
        expect(presenterEnabled({ EZIL_UNIVERSE_PROFILE_TOOLS: 'enabled', EZIL_DELEGATION_AUDIENCE: 'https://os.ezil.work' })).toBe(false);
        expect(presenterEnabled({ EZIL_UNIVERSE_PROFILE_TOOLS: 'true', EZIL_DELEGATION_AUDIENCE: 'https://os-staging.ezil.work' })).toBe(false);
        expect(presenterEnabled({})).toBe(false);
    });

    it('refuses a private key member, a wrong curve and a malformed audience in its pins', async () => {
        const { jwk } = await keyPair();
        const pins = (keys: unknown[], audience = AUDIENCE) => parsePresenterConfig({
            EZIL_UNIVERSE_PRESENTER_JWKS: JSON.stringify({ keys }), EZIL_UNIVERSE_ID_TOKEN_AUDIENCE: audience });
        expect(await pins([{ ...jwk, d: jwk.x }])).toBeUndefined();
        expect(await pins([{ ...jwk, crv: 'P-384' }])).toBeUndefined();
        expect(await pins([jwk, jwk])).toBeUndefined();
        expect(await pins([jwk], 'a,b')).toBeUndefined();
        expect(await pins([jwk], '')).toBeUndefined();
    });

    it('accepts one bound presentation of the signed-in builder, once', async () => {
        const { deps, raw, idk, claims, present } = await setup();
        const header = await present(claims());
        const outcome = await verifyPresenter(header, raw, 'editor.chat.close', idk, deps);
        expect(outcome).toMatchObject({ kind: 'accepted', op: 'editor.chat.close', subject: SUB, verifiedEmail: 'builder@example.com' });
        expect(deps.verifySubjectToken).toHaveBeenCalledWith('id-token-for-builder-one', AUDIENCE);
        expect(await verifyPresenter(header, raw, 'editor.chat.close', idk, deps)).toMatchObject({ kind: 'rejected', code: 'replayed' });
    });

    it('binds the exact body, op and Idempotency-Key', async () => {
        const { deps, raw, idk, present } = await setup();
        const header = await present();
        const other = new TextEncoder().encode(new TextDecoder().decode(raw).replace('0001', '0002'));
        expect(await verifyPresenter(header, other, 'editor.chat.close', idk, deps)).toMatchObject({ code: 'presenter_invalid', detail: 'binding' });
        expect(await verifyPresenter(header, raw, 'editor.chat.open', idk, deps)).toMatchObject({ code: 'presenter_invalid', detail: 'binding' });
        expect(await verifyPresenter(header, raw, 'editor.chat.close', randomUUID(), deps)).toMatchObject({ code: 'presenter_invalid', detail: 'binding' });
        expect(await verifyPresenter(header, raw, 'editor.chat.close', null, deps)).toMatchObject({ code: 'presenter_invalid', detail: 'binding' });
        expect(deps.consumeJti).not.toHaveBeenCalled();
    });

    it('refuses an unpinned key, another type, extra claims, foreign issuers and bad lifetimes before the subject token', async () => {
        const { deps, raw, idk, claims, header, present } = await setup();
        const stranger = await keyPair('stranger-kid');
        const cases: [string, Promise<string>, string][] = [
            ['unknown key', present(claims(), { ...header, kid: stranger.kid }, stranger.privateKey), 'unknown_key'],
            ['forged signature', present(claims(), header, stranger.privateKey), 'signature'],
            ['type', present(claims(), { ...header, typ: 'ezil-delegation+jwt' }), 'header'],
            ['extra claim', present({ ...claims(), scope: 'everything' } as ReturnType<typeof claims>), 'claims'],
            ['issuer', present(claims({ iss: 'https://connect-staging.ezil.work' })), 'issuer'],
            ['audience', present(claims({ aud: 'https://os.ezil.work' })), 'issuer'],
            ['identity issuer', present(claims({ idp_iss: 'https://btgq.supabase.co/auth/v1' })), 'issuer'],
            ['supabase subject', present(claims({ sub: '00000000-0000-4000-8000-000000000009' })), 'claims'],
            ['lifetime', present(claims({ iat: NOW - 1, exp: NOW + 61 })), 'lifetime'],
            ['expired', present(claims({ iat: NOW - 40, exp: NOW })), 'expired'],
            ['future', present(claims({ iat: NOW + 30, exp: NOW + 50 })), 'not_yet_valid'],
        ];
        for (const [name, header, detail] of cases) {
            expect(await verifyPresenter(await header, raw, 'editor.chat.close', idk, deps), name).toMatchObject({ kind: 'rejected', detail });
        }
        expect(await verifyPresenter('Bearer token', raw, 'editor.chat.close', idk, deps)).toMatchObject({ code: 'presenter_invalid' });
        expect(await verifyPresenter(null, raw, 'editor.chat.close', idk, deps)).toMatchObject({ code: 'presenter_invalid' });
        expect(deps.verifySubjectToken).not.toHaveBeenCalled();
        expect(deps.consumeJti).not.toHaveBeenCalled();
    });

    it('requires the builder\'s own live ID token for the same subject and burns nothing when it fails', async () => {
        const { deps, raw, idk, claims, present } = await setup();
        expect(await verifyPresenter(await present(claims({ subject_token: 'someone-elses-or-expired' })), raw, 'editor.chat.close', idk, deps))
            .toMatchObject({ kind: 'rejected', code: 'subject_token_invalid' });
        expect(await verifyPresenter(await present(claims({ sub: 'auth0|another-builder' })), raw, 'editor.chat.close', idk, deps))
            .toMatchObject({ kind: 'rejected', code: 'subject_mismatch' });
        expect(deps.consumeJti).not.toHaveBeenCalled();
    });

    it('is unavailable without pins and when the replay ledger fails', async () => {
        const { deps, raw, idk, present } = await setup();
        const header = await present();
        expect(await verifyPresenter(header, raw, 'editor.chat.close', idk, { ...deps, config: undefined })).toMatchObject({ code: 'unavailable' });
        expect(await verifyPresenter(header, raw, 'editor.chat.close', idk, { ...deps, consumeJti: async () => { throw new Error('down'); } }))
            .toMatchObject({ code: 'unavailable' });
    });
});
