import { describe, it, expect } from 'vitest';
import { fetchPublisherManifest, publicAddress, resolveInstallSource } from './manifest-source';

describe('self-hosted manifest resolution', () => {
    it('only connects to public destinations', () => {
        for (const address of ['127.0.0.1', '0.0.0.0', '172.16.20.3', '10.10.20.30', '169.254.169.254',
            '100.64.0.1', '198.18.3.3', '224.0.0.1', '255.255.255.255', '::ffff:192.168.1.2', '::1', 'fc00::1', 'fe80::1', '64:ff9b::7f00:1',
            '2002:7f00:1::1', '2001:db8::42']) expect(publicAddress(address)).toBe(false);
        expect(publicAddress('203.1.2.3')).toBe(true);
        expect(publicAddress('2606:4700:4700::1111')).toBe(true);
    });
    it('rejects non-HTTPS schemes, literal addresses and credentials before a request', async () => {
        for (const source of ['http://a.example/app', 'https://127.0.0.1/app', 'https://0x7f000001/app',
            'https://[::1]/app', 'https://user@a.example/app', 'https://a.example:8443/app', 'https://a.example/app?token=example']) {
            await expect(fetchPublisherManifest(source)).rejects.toThrow('apps_invalid_manifest_url');
        }
    });
    it('resolves a reviewed ID without fetching publisher data', async () => {
        expect(await resolveInstallSource('xournalpp')).toMatchObject({ reviewed: true, manifest: { id: 'xournalpp' } });
    });
});
