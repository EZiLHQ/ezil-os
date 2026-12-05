/**
 * `compute/files.ts` — the OS server's half of the Files surface (issue #455).
 *
 * What matters here is what the app REFUSES: an AWS computer (named refusal, no
 * network call), a body above one chunk (413, never signed), a worker answer it
 * cannot bound or does not recognise (`files_failed`, never forwarded text), and
 * a transport failure that must be a 504 rather than a hang.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import type { ControlTarget } from '@/server/lib/compute/aws-control-auth';
import {
    FILES_ERROR_CODES,
    FILES_MAX_BODY_BYTES,
    FILES_MUTATE_TIMEOUT_MS,
    FILES_OPS,
    FILES_READ_TIMEOUT_MS,
    FILES_RESPONSE_MAX_BYTES,
    FILES_ROUTE_ANSWER_MARGIN_MS,
    FILES_ROUTE_HEADROOM_MS,
    FILES_ROUTE_PLATFORM_MS,
    FILES_TRANSPORT_MARGIN_MS,
    filesBodyWithinBounds,
    filesRouteDeadlineAt,
    requestFiles,
} from '@/server/lib/compute/files';

const U1 = '11111111-1111-4111-8111-111111111111';
const C1 = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const SANDBOX = deriveGuacamoleSandboxId(U1, C1);
const COMPUTER = { userId: U1, computerId: C1 };
const SECRET = 'files-secret';
const cloudflareTarget: ControlTarget = { sandboxName: SANDBOX, auth: { kind: 'v1' } };
const awsTarget: ControlTarget = {
    sandboxName: SANDBOX,
    auth: {
        kind: 'v2',
        claims: { sandboxId: SANDBOX, computerId: C1, userId: U1, provider: 'aws-ec2', store: '', generation: 3, leaseEpoch: 4 },
    },
};

const okFetch = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

describe('requestFiles: what it sends', () => {
    it('POSTs the op to THIS computer\'s sandbox name, v2-signed, with the body it serialised', async () => {
        const answer = { ok: true, path: '', entries: [], total: 0, offset: 0, scanTruncated: false };
        const fetchMock = okFetch(answer);
        const body = { root: 'workspace', path: '', offset: 0, limit: 50 };
        const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', body, { fetch: fetchMock as never });
        expect(result).toEqual({ status: 200, answer });
        const [url, init] = fetchMock.mock.calls[0]! as unknown as [URL, RequestInit];
        expect(String(url)).toBe(`https://worker.example/sandbox/${SANDBOX}/files/list`);
        expect(init.method).toBe('POST');
        expect(init.body).toBe(JSON.stringify(body));
        expect((init.headers as Record<string, string>)['x-ezil-auth']).toMatch(/^v2\./);
        expect(init.redirect).toBe('error');
        expect(init.cache).toBe('no-store');
    });

    it('passes a worker refusal through with its status and its named code', async () => {
        const fetchMock = okFetch({ ok: false, error: 'files_outside_root' }, 403);
        const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'stat', { root: 'workspace', path: 'pass' }, { fetch: fetchMock as never });
        expect(result).toEqual({ status: 403, answer: { ok: false, error: 'files_outside_root' } });
    });
});

describe('requestFiles: what it refuses before any network call', () => {
    it('🔴 refuses an AWS computer with files_unsupported_provider and never calls fetch', async () => {
        const fetchMock = vi.fn();
        const result = await requestFiles('https://worker.example', SECRET, awsTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never });
        expect(result).toEqual({ status: 409, answer: { ok: false, error: 'files_unsupported_provider' } });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses an op it does not implement, and a body that is not a JSON object', async () => {
        const fetchMock = vi.fn();
        for (const [op, body] of [['chmod', {}], ['list', null], ['list', []], ['list', 'x']] as Array<[string, unknown]>) {
            const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, op, body, { fetch: fetchMock as never });
            expect({ op, result }).toEqual({ op, result: { status: 400, answer: { ok: false, error: 'files_invalid_request' } } });
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a body above one chunk with 413, so an oversized upload is never signed or sent', async () => {
        const fetchMock = vi.fn();
        const body = { root: 'workspace', path: 'a.bin', mode: 'create', content: 'A'.repeat(FILES_MAX_BODY_BYTES), sha256: 'a'.repeat(64) };
        expect(filesBodyWithinBounds(body)).toBe(false);
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'put', body, { fetch: fetchMock as never }))
            .toEqual({ status: 413, answer: { ok: false, error: 'files_too_large' } });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a put chunk whose content or digest is not shaped like one', async () => {
        const fetchMock = vi.fn();
        for (const body of [
            { root: 'workspace', path: 'a.bin', mode: 'create', content: 'not base64', sha256: 'a'.repeat(64) },
            { root: 'workspace', path: 'a.bin', mode: 'create', content: 'AAAA', sha256: 'not-a-digest' },
        ]) {
            expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'put', body, { fetch: fetchMock as never }))
                .toEqual({ status: 400, answer: { ok: false, error: 'files_invalid_request' } });
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a target that is not this computer, and a Worker that is not configured', async () => {
        const fetchMock = vi.fn();
        const other: ControlTarget = { sandboxName: 'guac-someone-else', auth: { kind: 'v1' } };
        expect(await requestFiles('https://worker.example', SECRET, other, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never }))
            .toEqual({ status: 502, answer: { ok: false, error: 'files_failed' } });
        expect(await requestFiles('', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never }))
            .toEqual({ status: 503, answer: { ok: false, error: 'files_failed' } });
        expect(await requestFiles('https://worker.example', '', cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never }))
            .toEqual({ status: 503, answer: { ok: false, error: 'files_failed' } });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('requestFiles: the worker\'s answer is untrusted', () => {
    it('answers files_failed for a 500, a non-JSON body, or a body above the response cap', async () => {
        // A fresh Response per call, as a real fetch gives: cloning a body and
        // reading only the clone stalls once the tee's unread branch fills.
        for (const build of [
            () => new Response('upstream exploded', { status: 500 }),
            () => new Response(JSON.stringify([1, 2, 3])),
            () => new Response(JSON.stringify({ ok: true, padding: 'x'.repeat(FILES_RESPONSE_MAX_BYTES) })),
        ]) {
            const fetchMock = vi.fn(async () => build());
            const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never });
            expect(result).toEqual({ status: 502, answer: { ok: false, error: 'files_failed' } });
        }
    });

    it('🔴 stops reading an oversized answer at the cap instead of buffering it', async () => {
        const encoder = new TextEncoder();
        let produced = 0;
        // No content-length, one 8 KiB piece per pull: the reader must cancel
        // as soon as the running total passes 2 MiB, not read to the end.
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (produced === 600) { controller.close(); return; }
                produced += 1;
                controller.enqueue(encoder.encode('x'.repeat(8 * 1024)));
            },
        });
        const fetchMock = vi.fn(async () => new Response(body, { status: 200 }));
        const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never });
        expect(result).toEqual({ status: 502, answer: { ok: false, error: 'files_failed' } });
        expect(produced).toBeLessThan(600);
    });

    it('never forwards an error code it does not know', async () => {
        const fetchMock = okFetch({ ok: false, error: 'repo_open_git_failed' }, 502);
        const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never });
        expect(result).toEqual({ status: 502, answer: { ok: false, error: 'files_failed' } });
    });

    it('🔴 passes a full 500-entry page of escaped long names: a valid listing is never "too big"', async () => {
        // Exactly what the Worker's `json.dumps` emits for a 255-byte name of
        // astral characters: twelve ASCII bytes per character. 500 of those is a
        // legal page and larger than the old 256 KiB cap.
        const name = '\\ud83d\\ude00'.repeat(63);
        const entries = Array.from({ length: 500 }, (_, i) => `{"kind":"file","mtime":1,"name":"${i}-${name}","size":1}`).join(',');
        const raw = `{"entries":[${entries}],"ok":true,"offset":0,"path":"","scanTruncated":false,"roots":{"home":"/root","workspace":"/workspace"},"total":500}`;
        expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(256 * 1024);
        const fetchMock = vi.fn(async () => new Response(raw, { status: 200 }));
        const result = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never });
        expect(result.status).toBe(200);
        expect((result.answer as { total: number }).total).toBe(500);
        expect((result.answer as { entries: unknown[] }).entries).toHaveLength(500);
    });

    it('a 200 that says ok:false is not a refusal to trust', async () => {
        const fetchMock = okFetch({ ok: false, error: 'files_not_found' }, 200);
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'stat', { root: 'workspace', path: 'a' }, { fetch: fetchMock as never }))
            .toEqual({ status: 502, answer: { ok: false, error: 'files_not_found' } });
    });

    it('a timeout is 504 files_timeout; any other transport failure is 502 files_failed', async () => {
        const timeout = vi.fn(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); });
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: timeout as never }))
            .toEqual({ status: 504, answer: { ok: false, error: 'files_timeout' } });
        const broken = vi.fn(async () => { throw new Error('socket hang up'); });
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: broken as never }))
            .toEqual({ status: 502, answer: { ok: false, error: 'files_failed' } });
    });

    it('🔴 a deadline already spent answers files_timeout with no Worker call at all', async () => {
        const fetchMock = vi.fn();
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' },
            { fetch: fetchMock as never, now: () => 10_000, deadlineAt: 9_999 }))
            .toEqual({ status: 504, answer: { ok: false, error: 'files_timeout' } });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('🔴 the deadline is the ROUTE\'s, from its entry: a hung Worker is cut off by it, not by the module\'s own budget', async () => {
        // 34 s of the 35 s route are already gone on authentication and the
        // computer lookup, so only the second that is left belongs to the Worker.
        let clock = 1_000_000;
        const deadlineAt = clock + FILES_READ_TIMEOUT_MS - FILES_ROUTE_ANSWER_MARGIN_MS;
        clock += deadlineAt - clock - 1_000;
        const hanging = vi.fn(async (_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal;
            const stop = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal.aborted) stop();
            else signal.addEventListener('abort', stop);
        }));
        const began = Date.now();
        const answer = await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' },
            { fetch: hanging as never, now: () => clock, deadlineAt });
        expect(answer).toEqual({ status: 504, answer: { ok: false, error: 'files_timeout' } });
        // About a second, not the module's own ~30 s: the abort fired at the
        // route's deadline, and the handler still has time to answer.
        expect(Date.now() - began).toBeLessThan(5_000);
    });

    it('an aborted caller signal is a timeout, not a success', async () => {
        const controller = new AbortController();
        controller.abort();
        const fetchMock = vi.fn(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
        expect(await requestFiles('https://worker.example', SECRET, cloudflareTarget, COMPUTER, 'list', { root: 'workspace', path: '' }, { fetch: fetchMock as never, signal: controller.signal }))
            .toEqual({ status: 504, answer: { ok: false, error: 'files_timeout' } });
    });
});

describe('the app\'s closed sets match the Worker\'s', () => {
    it('every operation and every error code is the Worker\'s own (worker/src/files.ts), so the two cannot drift', () => {
        const source = readFileSync(new URL('../../../../../worker/src/files.ts', import.meta.url), 'utf8');
        const ops = /export const FILES_OPS = \[([^\]]*)\] as const;/.exec(source)![1]!;
        const errors = /export const FILES_ERRORS = \[([\s\S]*?)\] as const;/.exec(source)![1]!;
        for (const op of FILES_OPS) expect({ op, listed: ops.includes(`'${op}'`) }).toEqual({ op, listed: true });
        for (const code of FILES_ERROR_CODES) expect({ code, listed: errors.includes(`'${code}'`) }).toEqual({ code, listed: true });
        // …and nothing the Worker answers with is missing here.
        const workerCodes = [...errors.matchAll(/'([a-z_]+)'/g)].map(match => match[1]!);
        expect([...workerCodes].sort()).toEqual([...FILES_ERROR_CODES].sort());
    });
});

describe('the transport budget fits inside the route budget', () => {
    const workerSource = () => readFileSync(new URL('../../../../../worker/src/files.ts', import.meta.url), 'utf8');
    const workerMs = (name: string) => Number(new RegExp(`export const ${name} = ([\\d_]+)`).exec(workerSource())![1]!.replace(/_/g, ''));
    const transportMs = (route: number) => route - FILES_ROUTE_HEADROOM_MS;

    it('🔴 a hung Worker answers files_timeout before the platform kills the handler', () => {
        // The old shape added the margin to the route's own budget (35 + 15 = 50 s
        // on a 35 s route), so the platform could end the request first.
        expect(transportMs(FILES_READ_TIMEOUT_MS)).toBeGreaterThanOrEqual(workerMs('FILES_EXEC_TIMEOUT_MS') + FILES_TRANSPORT_MARGIN_MS);
        expect(transportMs(FILES_MUTATE_TIMEOUT_MS)).toBeGreaterThanOrEqual(workerMs('FILES_MUTATE_TIMEOUT_MS') + FILES_TRANSPORT_MARGIN_MS);
        expect(transportMs(FILES_READ_TIMEOUT_MS)).toBeLessThan(FILES_READ_TIMEOUT_MS);
        expect(transportMs(FILES_MUTATE_TIMEOUT_MS)).toBeLessThan(FILES_MUTATE_TIMEOUT_MS);
    });

    it('every /api/shell/files route\'s maxDuration is the budget this module signs against', () => {
        const budgets: Record<string, number> = {
            list: FILES_READ_TIMEOUT_MS, stat: FILES_READ_TIMEOUT_MS, get: FILES_READ_TIMEOUT_MS, put: FILES_READ_TIMEOUT_MS,
            mkdir: FILES_MUTATE_TIMEOUT_MS, move: FILES_MUTATE_TIMEOUT_MS, delete: FILES_MUTATE_TIMEOUT_MS,
        };
        for (const [op, budget] of Object.entries(budgets)) {
            const file = `../../../app/api/shell/files/${op}/route.ts`;
            const source = readFileSync(new URL(file, import.meta.url), 'utf8');
            const seconds = Number(/export const maxDuration = (\d+);/.exec(source)![1]);
            expect({ op, ms: seconds * 1000 }).toEqual({ op, ms: budget });
            // …and the deadline the handler hands the transport starts from ITS
            // entry at that same budget, leaving only the answer margin behind.
            expect({ op, deadline: filesRouteDeadlineAt(op as never, 0) })
                .toEqual({ op, deadline: seconds * 1000 - FILES_ROUTE_ANSWER_MARGIN_MS });
            expect({ op, platform: seconds * 1000 })
                .toEqual({ op, platform: op === 'mkdir' || op === 'move' || op === 'delete' ? FILES_ROUTE_PLATFORM_MS.mutate : FILES_ROUTE_PLATFORM_MS.read });
        }
    });
});
