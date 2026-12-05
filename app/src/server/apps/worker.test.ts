import { afterEach, expect, it, vi } from 'vitest';
import { appCatalog } from '../../../../sdk/src/catalog';
import { verifyPreviewTokenV2 } from '../../../../worker/src/hmac';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { requestAppAction } from './worker';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('sends a body-bound install request the Worker can verify and preserves its checksum refusal', async () => {
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_WORKER_URL', 'https://worker.example.org');
    const secret = 'app-install-test-only';
    vi.stubEnv('CLOUDFLARE_GUACAMOLE_HMAC_SECRET', secret);
    const computer = { userId: '11111111-1111-4111-8111-111111111111', computerId: '22222222-2222-4222-8222-222222222222' };
    const sandboxName = deriveGuacamoleSandboxId(computer.userId, computer.computerId);
    const path = `/sandbox/${sandboxName}/apps/install`;
    const manifest = appCatalog[0]!;
    const fetch = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>().mockResolvedValue(
        Response.json({ ok: false, error: 'apps_checksum_mismatch' }, { status: 409 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(requestAppAction({ sandboxName, auth: { kind: 'v1' } }, computer, { action: 'install', body: { manifest } }))
        .rejects.toThrow('apps_checksum_mismatch');
    const [url, init] = fetch.mock.calls[0]!;
    expect(url.pathname).toBe(path);
    expect(JSON.parse(String(init.body))).toEqual({ manifest });
    const verified = await verifyPreviewTokenV2(new Headers(init.headers).get('x-ezil-auth'), secret,
        { method: init.method!, path, body: String(init.body) });
    expect(verified).toMatchObject({ ok: true, claims: { ...computer, sandboxId: sandboxName, provider: 'cloudflare' } });
});
