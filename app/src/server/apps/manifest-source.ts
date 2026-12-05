// Publisher manifests are fetched by the control plane. Connect to the exact
// public address we validated and keep the original hostname for TLS.
import { lookup } from 'node:dns';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { TRPCError } from '@trpc/server';
import { parseAppManifest, publicAppUrl, type AppManifest } from '../../../../sdk/src/app-manifest';
import { appCatalog } from '../../../../sdk/src/catalog';

const specialUse = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) specialUse.addSubnet(address, prefix, 'ipv4');

// Global unicast IPv6, excluding protocol assignments, documentation and
// transition prefixes which can encapsulate an IPv4 destination.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
    specialUse.addSubnet(address, prefix, 'ipv6');
}

export function publicAddress(address: string) {
    if (isIP(address) === 4) return !specialUse.check(address, 'ipv4');
    return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !specialUse.check(address, 'ipv6');
}

const invalid = (message: string) => new TRPCError({ code: 'BAD_REQUEST', message });

export async function fetchPublisherManifest(source: string) {
    let url: URL;
    try { url = publicAppUrl(source); } catch { throw invalid('apps_invalid_manifest_url'); }
    try {
        const bytes = await new Promise<Buffer>((resolve, reject) => {
            const request = get(url, {
                agent: false,
                signal: AbortSignal.timeout(10_000),
                headers: { accept: 'application/json' },
                lookup(hostname, options, callback) {
                    lookup(hostname, { ...options, all: true }, (err, records) => {
                        if (err) return callback(err, '');
                        const candidates = records.filter(({ address }) => publicAddress(address));
                        const first = candidates[0];
                        if (!first) return callback(new Error('private_address'), '');
                        if (options.all) return callback(null, candidates);
                        callback(null, first.address, first.family);
                    });
                },
            }, (response) => {
                // Redirects require a new host approval. Publishers can link directly to their manifest.
                if (response.statusCode !== 200) return request.destroy(new Error('manifest_unavailable'));
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('error', reject);
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 32_768) request.destroy(new Error('manifest_too_large'));
                    else chunks.push(chunk);
                });
                response.on('end', () => resolve(Buffer.concat(chunks)));
            });
            request.on('error', reject);
        });
        return parseAppManifest(JSON.parse(bytes.toString('utf8')));
    } catch { throw invalid('apps_invalid_manifest'); }
}

type PinnedSource = { manifest: AppManifest; reviewed: boolean };

export async function resolveInstallSource(source: string, savedSource?: (id: string) => Promise<PinnedSource | undefined>) {
    const catalogEntry = appCatalog.find((app) => app.id === source);
    if (catalogEntry) return { manifest: catalogEntry, reviewed: true };
    if (!source.startsWith('https://')) {
        // Retry a failed self-hosted install from the exact manifest the owner accepted.
        const saved = /^[a-z][a-z0-9-]{0,63}$/.test(source) ? await savedSource?.(source) : undefined;
        if (saved) return { manifest: saved.manifest, reviewed: saved.reviewed };
        throw invalid('apps_unknown_app');
    }
    const manifest = await fetchPublisherManifest(source);
    if (appCatalog.some((app) => app.id === manifest.id)) throw invalid('apps_catalog_id_reserved');
    return { manifest, reviewed: false };
}
