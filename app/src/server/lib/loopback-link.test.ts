/**
 * The app half of "Code localhost link -> EZiL Browser": the loopback rules (the full fixture
 * table, shared with the Worker twin, runs in `worker/src/loopback-link.test.ts`) and the
 * signed body `requestGuacamoleFocusApp` sends, with and without a url.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestGuacamoleFocusApp } from './cloudflare-guacamole-provider';
import { checkLoopbackUrl } from './loopback-link';

describe('checkLoopbackUrl (app copy)', () => {
    it('accepts the computer’s own loopback and returns the canonical href, query and hash kept', () => {
        expect(checkLoopbackUrl('http://localhost:3000/a?b=1#c')).toEqual({ ok: true, href: 'http://localhost:3000/a?b=1#c' });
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
    afterEach(() => vi.unstubAllGlobals());

    function stubFetch() {
        const fetchMock = vi.fn(async () => Response.json({ ok: true }));
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
    }

    it('without a url the body is exactly {"app":"chromium"}, as before', async () => {
        const fetchMock = stubFetch();
        await expect(requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid')).resolves.toEqual({ ok: true });
        const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
        expect(init.body).toBe('{"app":"chromium"}');
    });

    it('with a url the body carries it verbatim after app', async () => {
        const fetchMock = stubFetch();
        await requestGuacamoleFocusApp(config, 'test-only-secret', 'guac-a-b', 'chromium', 'cid', { kind: 'v1' }, 'http://localhost:3000/a?b=1#c');
        const [endpoint, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(endpoint).toBe('https://worker.example/sandbox/guac-a-b/focus');
        expect(init.body).toBe('{"app":"chromium","url":"http://localhost:3000/a?b=1#c"}');
    });
});
