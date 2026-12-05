/**
 * The Files routes' body reader (issue #455).
 *
 * Its own module so the cap can be tested without importing the Route Handler's
 * `appRouter` graph: the rule being tested is a size gate, not authorization.
 */

import { FILES_MAX_BODY_BYTES } from '@/server/lib/compute/files';
import { shellJson } from './http';

const tooLarge = () => shellJson({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'That file chunk is too large.' } }, 413);
const badRequest = () => shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);

/**
 * The request body as a plain object, or the response to return instead.
 *
 * The cap is enforced WHILE the body is read, not after: `request.text()` would
 * buffer whatever a caller sends before the check ran, so an oversized body
 * (or several at once) could still pressure the server. A declared
 * `content-length` above the cap is refused without reading a byte; otherwise
 * the stream is read chunk by chunk and cancelled the moment the running total
 * passes the cap. The cap is checked BEFORE `JSON.parse`, exactly like the
 * Worker's `readProjectFilesBody` — one chunk plus its keys is the largest
 * legitimate body, and an oversized one is never parsed into an object.
 */
export async function readFilesBody(request: Request): Promise<Record<string, unknown> | Response> {
    const declared = Number(request.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > FILES_MAX_BODY_BYTES) return tooLarge();
    const stream = request.body;
    if (!stream) return badRequest();
    const reader = stream.getReader();
    const pieces: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > FILES_MAX_BODY_BYTES) {
                await reader.cancel().catch(() => {});
                return tooLarge();
            }
            pieces.push(value);
        }
    } catch {
        await reader.cancel().catch(() => {});
        return badRequest();
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const piece of pieces) {
        bytes.set(piece, at);
        at += piece.byteLength;
    }
    const raw = new TextDecoder().decode(bytes);
    if (raw.trim() === '') return badRequest();
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return badRequest();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return badRequest();
    }
    return parsed as Record<string, unknown>;
}
