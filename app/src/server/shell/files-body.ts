/**
 * The Files routes' body reader (issue #455).
 *
 * Its own module so the cap can be tested without importing the Route Handler's
 * `appRouter` graph: the rule being tested is a size gate, not authorization.
 */

import { FILES_MAX_BODY_BYTES } from '@/server/lib/compute/files';
import { shellJson } from './http';

/**
 * The request body as a plain object, or the response to return instead.
 *
 * The cap is checked BEFORE `JSON.parse`, exactly like the Worker's
 * `readProjectFilesBody`: one chunk plus its keys is the largest legitimate
 * body, and an oversized one is never buffered into an object.
 */
export async function readFilesBody(request: Request): Promise<Record<string, unknown> | Response> {
    let raw: string;
    try {
        raw = await request.text();
    } catch {
        return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
    }
    if (new TextEncoder().encode(raw).length > FILES_MAX_BODY_BYTES) {
        // Never parsed, never forwarded: a body above one chunk cannot be a Files request.
        return shellJson({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'That file chunk is too large.' } }, 413);
    }
    if (raw.trim() === '') return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return shellJson({ error: { code: 'BAD_REQUEST', message: 'Expected a JSON body.' } }, 400);
    }
    return parsed as Record<string, unknown>;
}

