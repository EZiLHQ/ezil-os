import { describe, expect, it } from 'vitest';

import { currentTrace, parseTrace, readTraceHeader, runWithTrace, stampTrace, TRACE_HEADER, traced, traceHeaders } from './trace-context';

const TRACE = 'aaaaaaaa-1111-4222-8333-444444444444';
const OTHER = '0b6a3c1e-5f2d-4e8a-9c7b-1d2e3f4a5b6c';

describe('trace-context: the shell session trace (TRACE-PLAN Phase 0)', () => {
    it('accepts a lowercase UUIDv4 only, and drops everything else unrepaired', () => {
        expect(parseTrace(TRACE)).toBe(TRACE);
        for (const bad of [
            TRACE.toUpperCase(), // a repairable case is still dropped
            ` ${TRACE}`, `${TRACE}\n`,
            'aaaaaaaa-1111-1222-8333-444444444444', // version 1
            'aaaaaaaa-1111-4222-c333-444444444444', // not the RFC 4122 variant
            'aaaaaaaa111142228333444444444444', 'srv_0123456789ab', 'cid_abcdef', '', null, undefined, 42, {},
        ]) expect(parseTrace(bad)).toBeUndefined();
    });

    it('reads the x-ezil-trace header and nothing else', () => {
        expect(TRACE_HEADER).toBe('x-ezil-trace');
        expect(readTraceHeader(new Headers({ 'x-ezil-trace': TRACE }))).toBe(TRACE);
        expect(readTraceHeader(new Headers({ 'x-correlation-id': TRACE, 'x-request-id': TRACE }))).toBeUndefined();
        expect(readTraceHeader(new Headers({ 'x-ezil-trace': 'not-a-trace' }))).toBeUndefined();
        expect(readTraceHeader(null)).toBeUndefined();
        expect(readTraceHeader({ get: () => { throw new Error('boom'); } })).toBeUndefined();
    });

    it('holds the trace for the run and everything it awaits, and only there', async () => {
        expect(currentTrace()).toBeUndefined();
        await runWithTrace(TRACE, async () => {
            expect(currentTrace()).toBe(TRACE);
            await new Promise(resolve => setTimeout(resolve, 1));
            expect(currentTrace()).toBe(TRACE);
            // An invalid inner trace is none, never the outer one inherited.
            runWithTrace('bad', () => expect(currentTrace()).toBeUndefined());
        });
        expect(currentTrace()).toBeUndefined();
    });

    it('keeps concurrent requests apart', async () => {
        const seen: (string | undefined)[] = [];
        const one = (trace: string, wait: number) => runWithTrace(trace, async () => {
            await new Promise(resolve => setTimeout(resolve, wait));
            seen.push(currentTrace());
        });
        await Promise.all([one(TRACE, 5), one(OTHER, 1)]);
        expect(seen).toEqual([OTHER, TRACE]);
    });

    it('stamps a log record with the trace, never letting the caller choose it', () => {
        expect(stampTrace({ event: 'x', trace: 'forged' })).toEqual({ event: 'x' });
        runWithTrace(TRACE, () => {
            expect(stampTrace({ event: 'x', trace: 'forged' })).toEqual({ event: 'x', trace: TRACE });
            expect(JSON.stringify(stampTrace({ event: 'x' }))).toBe(`{"event":"x","trace":"${TRACE}"}`);
        });
    });

    it('forwards the trace in its own header only', () => {
        expect(traceHeaders()).toEqual({});
        runWithTrace(TRACE, () => expect(traceHeaders()).toEqual({ 'x-ezil-trace': TRACE }));
    });

    it('traced() enters the request header for the handler', async () => {
        const handler = traced(async (request: Request, extra: number) => ({ trace: currentTrace(), extra, url: request.url }));
        await expect(handler(new Request('https://os.test/a', { headers: { 'x-ezil-trace': TRACE } }), 7))
            .resolves.toEqual({ trace: TRACE, extra: 7, url: 'https://os.test/a' });
        await expect(handler(new Request('https://os.test/b', { headers: { 'x-ezil-trace': TRACE.toUpperCase() } }), 1))
            .resolves.toMatchObject({ trace: undefined });
    });
});
