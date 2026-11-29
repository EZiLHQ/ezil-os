/**
 * `Authorization: EZiL-Universe-Presenter <jws>`: the Universe staging server presenting ONE signed-in builder to the
 * dedicated Profile Builder tools endpoint (app/src/app/api/first-party/universe/profile-tools/v1/route.ts). It is the
 * only OS surface that accepts an ID token minted for Universe, and it never reaches the generic tRPC or MCP routes.
 *
 * Two proofs, both required, per call:
 *   - the presenter: a short ES256 assertion from Universe staging, signed with a key PINNED here (never fetched), bound
 *     to the exact raw body, operation and Idempotency-Key;
 *   - the subject: the builder's own live EZiL ID ID token, issued to Universe's Auth0 client at that builder's sign-in,
 *     whose `sub` must equal the assertion's `sub`. Universe alone cannot act for a person who has not signed in to it.
 *
 * Free of `@/server/db` and `@/env`, like `delegation-auth.ts`: the token verifier and the replay ledger are injected,
 * so every refusal is unit-testable. Order: header, signature and every pure check first, then the subject token, then
 * the one-time `jti` (so a call that fails the subject check never burns it).
 */
import { createHash, webcrypto } from 'node:crypto';

export const PRESENTER_SCHEME = 'EZiL-Universe-Presenter';
export const PRESENTER_TYPE = 'ezil-universe-presenter+jwt';
export const PRESENTER_ISSUER = 'https://universe-staging.ezil.work';
export const PRESENTER_AUDIENCE = 'https://os-staging.ezil.work';
export const SUBJECT_ISSUER = 'https://id.ezil.work/';
export const PRESENTER_MAX_TTL_SECONDS = 60;
export const PRESENTER_CLOCK_SKEW_SECONDS = 10;
/** The assertion carries the ID token, so it is larger than a delegation; still bounded before any parse. */
const MAX_ASSERTION_LENGTH = 16_384;
const MAX_PINNED_KEYS = 3;
const CLAIMS = ['iss', 'aud', 'iat', 'exp', 'jti', 'op', 'body_sha256', 'idk', 'idp_iss', 'sub', 'subject_token'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AUTH0_SUBJECT = /^(?=.{3,255}$)[^|\s\x00-\x1f\x7f]+\|[^\s\x00-\x1f\x7f]+$/;

export interface PresenterEnv {
    EZIL_UNIVERSE_PROFILE_TOOLS?: string;
    EZIL_UNIVERSE_PRESENTER_JWKS?: string;
    EZIL_UNIVERSE_ID_TOKEN_AUDIENCE?: string;
    EZIL_DELEGATION_AUDIENCE?: string;
}

export interface PresenterConfig {
    keys: ReadonlyMap<string, webcrypto.CryptoKey>;
    /** Universe staging's Auth0 client id: the only `aud` a subject token may carry. */
    subjectAudience: string;
}

/** On only on os-staging: the exact gate value and this OS's own pinned staging audience. Anything else is off (404). */
export function presenterEnabled(env: PresenterEnv): boolean {
    return env.EZIL_UNIVERSE_PROFILE_TOOLS === 'enabled' && env.EZIL_DELEGATION_AUDIENCE === PRESENTER_AUDIENCE;
}

const decode = (segment: string): Buffer | undefined =>
    /^[A-Za-z0-9_-]*$/.test(segment) ? Buffer.from(segment, 'base64url') : undefined;

function parseObject(bytes: Buffer): Record<string, unknown> | undefined {
    try {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) =>
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export const bodyDigest = (raw: Uint8Array) => createHash('sha256').update(raw).digest('base64url');

let cached: { source: string; config: Promise<PresenterConfig | undefined> } | undefined;

export function presenterConfig(env: PresenterEnv): Promise<PresenterConfig | undefined> {
    const source = JSON.stringify([env.EZIL_UNIVERSE_PRESENTER_JWKS, env.EZIL_UNIVERSE_ID_TOKEN_AUDIENCE]);
    if (cached?.source !== source) cached = { source, config: parsePresenterConfig(env) };
    return cached.config;
}

/** Public P-256 keys only (a private member means a secret in a public slot), at most three for rotation. */
export async function parsePresenterConfig(env: PresenterEnv): Promise<PresenterConfig | undefined> {
    const subjectAudience = env.EZIL_UNIVERSE_ID_TOKEN_AUDIENCE ?? '';
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(subjectAudience)) return undefined;
    let jwks: unknown;
    try {
        jwks = JSON.parse(env.EZIL_UNIVERSE_PRESENTER_JWKS ?? '');
    } catch {
        return undefined;
    }
    if (!jwks || typeof jwks !== 'object' || Array.isArray(jwks) || !hasExactly(jwks as Record<string, unknown>, ['keys'])) return undefined;
    const list = (jwks as { keys: unknown }).keys;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PINNED_KEYS) return undefined;
    const keys = new Map<string, webcrypto.CryptoKey>();
    const allowed = new Set(['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use']);
    for (const entry of list as unknown[]) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
        const jwk = entry as Record<string, unknown>;
        if (Object.keys(jwk).some(key => !allowed.has(key)) || jwk.kty !== 'EC' || jwk.crv !== 'P-256'
            || (jwk.alg !== undefined && jwk.alg !== 'ES256') || (jwk.use !== undefined && jwk.use !== 'sig')) return undefined;
        const { kid, x, y } = jwk;
        if (typeof kid !== 'string' || !kid || kid.length > 128 || keys.has(kid) || typeof x !== 'string' || typeof y !== 'string'
            || decode(x)?.length !== 32 || decode(y)?.length !== 32) return undefined;
        try {
            keys.set(kid, await webcrypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y },
                { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
        } catch {
            return undefined;
        }
    }
    return { keys, subjectAudience };
}

export interface SubjectProof { subject: string; expiresAt: number; verifiedEmail: string | null }

export interface PresenterDeps {
    config: PresenterConfig | undefined;
    /** Epoch seconds. */
    now: () => number;
    /** RS256 against EZiL ID's keys, issuer, exact audience, unexpired; throws on any failure. */
    verifySubjectToken: (token: string, audience: string) => Promise<SubjectProof>;
    /** True only for the first use. */
    consumeJti: (jti: string, expiresAt: number) => Promise<boolean>;
}

export type PresenterRefusal = 'presenter_invalid' | 'subject_token_invalid' | 'subject_mismatch' | 'replayed' | 'unavailable';

export type PresenterOutcome =
    | { kind: 'accepted'; op: string; jti: string; subject: string; verifiedEmail: string | null }
    | { kind: 'rejected'; code: PresenterRefusal; detail: string };

/**
 * Verify one presentation. `raw` is the exact request body (digested as received, never re-serialized); `op` is what
 * that body names; `idempotencyKey` is the header value or null.
 */
export async function verifyPresenter(header: string | null, raw: Uint8Array, op: string, idempotencyKey: string | null,
    deps: PresenterDeps): Promise<PresenterOutcome> {
    const reject = (code: PresenterRefusal, detail: string): PresenterOutcome => ({ kind: 'rejected', code, detail });
    const config = deps.config;
    if (!config) return reject('unavailable', 'not_configured');
    const match = header === null ? null : /^EZiL-Universe-Presenter[ \t]+([A-Za-z0-9_.-]+)$/.exec(header.trim());
    if (!match || match[1]!.length > MAX_ASSERTION_LENGTH) return reject('presenter_invalid', 'malformed');
    const parts = match[1]!.split('.');
    if (parts.length !== 3) return reject('presenter_invalid', 'malformed');
    const [h, p, s] = parts as [string, string, string];
    const headerBytes = decode(h);
    const payloadBytes = decode(p);
    const signature = decode(s);
    if (!headerBytes || !payloadBytes || !signature) return reject('presenter_invalid', 'malformed');

    const jose = parseObject(headerBytes);
    if (!jose || !hasExactly(jose, ['alg', 'typ', 'kid']) || jose.alg !== 'ES256' || jose.typ !== PRESENTER_TYPE
        || typeof jose.kid !== 'string') return reject('presenter_invalid', 'header');
    const key = config.keys.get(jose.kid);
    if (!key) return reject('presenter_invalid', 'unknown_key');
    if (signature.length !== 64) return reject('presenter_invalid', 'signature');
    if (!await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Uint8Array.from(signature),
        new TextEncoder().encode(`${h}.${p}`))) return reject('presenter_invalid', 'signature');

    const claims = parseObject(payloadBytes);
    if (!claims || !hasExactly(claims, CLAIMS)) return reject('presenter_invalid', 'claims');
    const { iss, aud, iat, exp, jti, body_sha256, idk, idp_iss, sub, subject_token } = claims;
    if (typeof jti !== 'string' || !UUID.test(jti) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)
        || typeof sub !== 'string' || !AUTH0_SUBJECT.test(sub) || typeof subject_token !== 'string' || !subject_token
        || typeof body_sha256 !== 'string' || (idk !== null && typeof idk !== 'string')) return reject('presenter_invalid', 'claims');
    if (iss !== PRESENTER_ISSUER || aud !== PRESENTER_AUDIENCE || idp_iss !== SUBJECT_ISSUER) return reject('presenter_invalid', 'issuer');
    if (claims.op !== op || body_sha256 !== bodyDigest(raw) || idk !== idempotencyKey) return reject('presenter_invalid', 'binding');
    const now = deps.now();
    const issuedAt = iat as number;
    const expiresAt = exp as number;
    if (expiresAt <= issuedAt || expiresAt - issuedAt > PRESENTER_MAX_TTL_SECONDS) return reject('presenter_invalid', 'lifetime');
    if (issuedAt > now + PRESENTER_CLOCK_SKEW_SECONDS) return reject('presenter_invalid', 'not_yet_valid');
    if (expiresAt <= now) return reject('presenter_invalid', 'expired');

    let proof: SubjectProof;
    try {
        proof = await deps.verifySubjectToken(subject_token, config.subjectAudience);
    } catch {
        return reject('subject_token_invalid', 'subject_token');
    }
    if (proof.subject !== sub) return reject('subject_mismatch', 'subject');

    let first: boolean;
    try {
        first = await deps.consumeJti(jti, expiresAt + PRESENTER_CLOCK_SKEW_SECONDS);
    } catch {
        return reject('unavailable', 'replay_store_unavailable');
    }
    if (!first) return reject('replayed', 'replayed');
    return { kind: 'accepted', op, jti, subject: sub, verifiedEmail: proof.verifiedEmail };
}
