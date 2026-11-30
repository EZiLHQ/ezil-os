import { lookup } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';

const privateV4 = new BlockList();
for (const [address, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateV4.addSubnet(address, bits, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new BlockList();
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    specialV6.addSubnet(address, bits, 'ipv6');
}

export function publicWebAddress (address) {
    const family = isIP(address);
    if (family === 4) return !privateV4.check(address, 'ipv4');
    return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !specialV6.check(address, 'ipv6');
}

export function publicWebUrl (value) {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value)
        || /[\s\\\u0000-\u001f\u007f]/u.test(value) || value.split('://')[1]?.split(/[/?#]/)[0].includes('@')) return null;
    try {
        const url = new URL(value);
        const host = url.hostname;
        const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
        if (url.href.length > 2048 || url.username || url.password || url.port || isIP(host) || host.length > 253 || !host.includes('.')
            || !host.split('.').every(part => label.test(part))
            || /(?:^|\.)(?:localhost|localdomain|local|lan|internal|intranet|home|corp|test|invalid|onion|arpa|ezil\.work)$/.test(host)) return null;
        return url;
    } catch { return null; }
}

/** Resolve each connection once and dial the vetted IP literally. Chromium retains the real host and TLS SNI. */
export async function publicWebPeer (hostname, resolve = lookup) {
    if (!publicWebUrl('https://' + hostname + '/')) throw new Error('destination_denied');
    const answers = await resolve(hostname, { all: true, verbatim: true });
    if (!answers.length || !answers.every(answer => publicWebAddress(answer.address))) throw new Error('destination_denied');
    return answers.find(answer => answer.family === 4)?.address ?? answers[0].address;
}

/** Only the dedicated public browser context uses this proxy. It cannot reach the desktop's private network. */
export async function createPublicWebProxy (peer = publicWebPeer) {
    const sockets = new Set();
    let closed = false;
    function track (socket) {
        if (closed || sockets.size >= 128) { socket.destroy(); return; }
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
    }
    const server = createServer(async (incoming, response) => {
        const target = publicWebUrl(incoming.url);
        if (!target || target.protocol !== 'http:' || !['GET', 'HEAD'].includes(incoming.method)) {
            response.writeHead(403).end(); return;
        }
        try {
            const address = await peer(target.hostname);
            if (closed || response.destroyed) return;
            const upstream = request({
                host: address, port: 80, method: incoming.method, path: target.pathname + target.search,
                headers: { host: target.host, accept: incoming.headers.accept ?? '*/*',
                    'user-agent': incoming.headers['user-agent'] ?? 'EZiL browser' },
                timeout: 15_000,
            }, remote => {
                response.writeHead(remote.statusCode ?? 502, remote.headers);
                remote.on('error', () => response.destroy()).pipe(response);
            });
            upstream.on('socket', track);
            upstream.on('timeout', () => upstream.destroy());
            upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
            response.once('close', () => upstream.destroy());
            upstream.end();
        } catch { if (!response.destroyed) response.writeHead(403).end(); }
    });
    server.on('connection', track);
    server.on('connect', async (incoming, client, head) => {
        const host = incoming.url?.match(/^([a-z0-9.-]+):443$/i)?.[1];
        if (!host || !publicWebUrl('https://' + host + '/')) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
        try {
            const address = await peer(host);
            if (closed || client.destroyed) return;
            const upstream = connect({ host: address, port: 443 });
            track(upstream);
            upstream.setTimeout(30_000, () => upstream.destroy());
            upstream.once('connect', () => {
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head.length) upstream.write(head);
                upstream.pipe(client);
                client.pipe(upstream);
            });
            upstream.once('close', () => client.destroy());
            client.once('close', () => upstream.destroy());
        } catch { if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
    });
    server.on('upgrade', (_request, socket) => socket.destroy());
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return { url: 'http://127.0.0.1:' + server.address().port, close () {
        closed = true;
        for (const socket of sockets) socket.destroy();
        server.close();
    } };
}
