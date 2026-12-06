/**
 * The app half of "Code localhost link -> EZiL Browser": the loopback rules (the full fixture
 * table, shared with the Worker twin, runs in `worker/src/loopback-link.test.ts`) and the
 * signed body `requestGuacamoleFocusApp` sends, with and without a url.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestGuacamoleFocusApp } from './cloudflare-guacamole-provider';
import type { WorkerAuth } from './compute/preview-token-v2';
import { checkLoopbackUrl } from './loopback-link';

describe('checkLoopbackUrl (app copy)', () => {
    it('accepts the computer’s own loopback and returns the canonical href, query and hash kept', () => {
        expect(checkLoopbackUrl('http://localhost:3000/a?b=1#c')).toEqual({ ok: true, href: 'http://localhost:3000/a?b=1#c' });
        // A second ordinary dev port (vite preview's 4173), no proxy config.
        expect(checkLoopbackUrl('http://localhost:4173/')).toEqual({ ok: true, href: 'http://localhost:4173/' });
        expect(checkLoopbackUrl('http://127.0.0.1:5173')).toEqual({ ok: true, href: 'http://127.0.0.1:5173/' });
        expect(checkLoopbackUrl('https://[::1]:8000/x')).toEqual({ ok: true, href: 'https://[::1]:8000/x' });
    });

    it.each([
        'http://169.254.169.254/',
        'http://10.0.0.1:3000/',
        'http://localhost.evil.com:3000/',
        'http://127.0.0.1.nip.io:3000/',
        'http://[::ffff:127.0.0.1]:3000/',
        'http://user:pw@localhost:3000/',
        'file:///etc/passwd',
        'http://localhost:3000/a b',
        'http://localhost:3000\\x',
        'http://localhost:3000//evil.com',
    ])('refuses %s as invalid_url', (url) => {
        expect(checkLoopbackUrl(url)).toEqual({ ok: false, error: 'invalid_url' });
    });

    it.each(['http://localhost/', 'http://localhost:1023/', 'http://localhost:9222/', 'http://localhost:8443/', 'http://localhost:47631/'])(
        'refuses %s as reserved_port',
        (url) => {
            expect(checkLoopbackUrl(url)).toEqual({ ok: false, error: 'reserved_port' });
        },
    );
});

describe('requestGuacamoleFocusApp body', () => {
    const config = { isConfigured: true, workerUrl: 'https://worker.example', hasHmacSecret: true } as never;
    /** The Worker opens a url only under v2 bound to this sandbox. */
    const v2: WorkerAuth = {
        kind: 'v2',
        claims: { sandboxId: 'guac-a-b', computerId: '22222222-2222-4222-8222-222222222222', userId: '11111111-1111-4111-8111-111111111111', provider: 'aws-ec2', store: '', generation: 4, leaseEpoch: 7 },
    };
    afterEach(() => vi.unstubAllGlobals());

    function stubFetch(answer: Record<string, unknown> = { ok: true }) {
        const fetchMock = vi.fn(async () => Response.json(answer));
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
    }

    it.each(['http://localhost:3000/a?b=1#c', 'http://localhost:4173/'])(
        'a url with a v1 target (%s) is focus_unsupported with NO Worker call (the Worker would refuse hmac_v2_required)',
        async (url) => {
            const fetchMock = stubFetch({ ok: true, opened: true });
            for (const auth of [undefined, { kind: 'v1' } as const]) {
                await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', auth, url))
                    .resolves.toEqual({ ok: false, error: 'focus_unsupported' });
            }
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it.each(['http://localhost:3000/a?b=1#c', 'http://localhost:4173/'])('a url with a v2 target (%s) is forwarded, signed v2, no bearer', async (url) => {
        const fetchMock = stubFetch({ ok: true, sandboxId: 'guac-a-b', app: 'chromium', opened: true });
        await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', v2, url)).resolves.toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const headers = new Headers((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
        expect(headers.get('x-ezil-auth')).toBeTruthy();
        expect(headers.get('authorization')).toBeNull();
    });

    it('positive control: a v1 focus-only call (no url) still reaches the Worker', async () => {
        const fetchMock = stubFetch({ ok: true, sandboxId: 'guac-a-b', app: 'chromium' });
        await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', { kind: 'v1' })).resolves.toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('with a url, only the Worker\'s `opened: true` is ok; an older Worker\'s bare {ok:true} is focus_unsupported', async () => {
        const send = () => requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', v2, 'http://localhost:3002/');
        stubFetch({ ok: true, sandboxId: 'guac-a-b', app: 'chromium', opened: true });
        await expect(send()).resolves.toEqual({ ok: true });
        for (const answer of [{ ok: true }, { ok: true, sandboxId: 'guac-a-b', app: 'chromium' }, { ok: true, opened: 1 }]) {
            stubFetch(answer);
            await expect(send()).resolves.toEqual({ ok: false, error: 'focus_unsupported' });
        }
    });

    it('without a url, a bare {ok:true} stays ok (nothing was asked to open)', async () => {
        stubFetch({ ok: true, sandboxId: 'guac-a-b', app: 'chromium' });
        await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid')).resolves.toEqual({ ok: true });
    });

    it('without a url the body is exactly {"app":"chromium"}, as before', async () => {
        const fetchMock = stubFetch();
        await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid')).resolves.toEqual({ ok: true });
        const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
        expect(init.body).toBe('{"app":"chromium"}');
    });

    it('with a url the body carries it verbatim after app', async () => {
        const fetchMock = stubFetch();
        await requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', v2, 'http://localhost:3000/a?b=1#c');
        const [endpoint, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(endpoint).toBe('https://worker.example/sandbox/guac-a-b/focus');
        expect(init.body).toBe('{"app":"chromium","url":"http://localhost:3000/a?b=1#c"}');
    });
});
