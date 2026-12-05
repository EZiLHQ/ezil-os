/**
 * `readFilesBody` — the seven Files routes' size gate (issue #455).
 *
 * The cap is the point: a body above one 64 KiB chunk is refused with 413
 * BEFORE it is parsed, so a caller cannot make the OS server buffer an
 * arbitrarily large JSON object on a route it will then forward. The rest of
 * the reader is the same answer every other shell route gives a malformed body.
 */
import { describe, expect, it } from 'vitest';

import { FILES_MAX_BODY_BYTES } from '@/server/lib/compute/files';
import { readFilesBody } from '@/server/shell/files-body';

const post = (body: string) => new Request('https://os.example/api/shell/files/put', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
});

describe('readFilesBody', () => {
    it('returns a plain object for a well-formed body', async () => {
        expect(await readFilesBody(post(JSON.stringify({ root: 'workspace', path: 'a.txt' }))))
            .toEqual({ root: 'workspace', path: 'a.txt' });
    });

    it('refuses a body above one chunk with 413, before it is parsed', async () => {
        const oversized = JSON.stringify({ root: 'workspace', path: 'a.bin', content: 'A'.repeat(FILES_MAX_BODY_BYTES) });
        const result = await readFilesBody(post(oversized));
        expect(result).toBeInstanceOf(Response);
        expect((result as Response).status).toBe(413);
        expect(await (result as Response).json()).toEqual({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'That file chunk is too large.' } });
    });

    it('🔴 stops reading a streamed body at the cap instead of buffering it whole', async () => {
        const encoder = new TextEncoder();
        let produced = 0;
        // No content-length and one 8 KiB piece per pull: the reader must stop
        // pulling once the running total passes the cap, not read to the end.
        const request = new Request('https://os.example/api/shell/files/put', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (produced === 64) { controller.close(); return; }
                    produced += 1;
                    controller.enqueue(encoder.encode('x'.repeat(8 * 1024)));
                },
            }),
            duplex: 'half',
        } as RequestInit);
        const result = await readFilesBody(request);
        expect((result as Response).status).toBe(413);
        expect(produced).toBeLessThan(64);
    });

    it('refuses a declared content-length above the cap without reading the body', async () => {
        // A body that THROWS if it is read: reaching it would be a 400, so a 413
        // proves the declared length was answered before a single chunk was pulled.
        const request = new Request('https://os.example/api/shell/files/put', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': String(FILES_MAX_BODY_BYTES + 1) },
            body: new ReadableStream<Uint8Array>({
                pull() { throw new Error('body was read'); },
            }),
            duplex: 'half',
        } as RequestInit);
        const result = await readFilesBody(request);
        expect((result as Response).status).toBe(413);
    });

    it('refuses an empty, malformed, or non-object body with 400', async () => {
        for (const body of ['', '   ', '{', '[]', 'null', '"text"', '42']) {
            const result = await readFilesBody(post(body));
            expect({ body, status: (result as Response).status }).toEqual({ body, status: 400 });
            expect(await (result as Response).json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } });
        }
    });

    it('accepts a body of exactly the cap', async () => {
        const wrapper = JSON.stringify({ root: 'workspace', path: 'a.bin', content: '' });
        const padding = 'x'.repeat(FILES_MAX_BODY_BYTES - wrapper.length);
        const result = await readFilesBody(post(wrapper.replace('"content":""', `"content":"${padding}"`)));
        expect(result).not.toBeInstanceOf(Response);
        expect((result as Record<string, unknown>).content).toHaveLength(padding.length);
    });
});
