/**
 * One Report ID, one trace (TRACE-PLAN Phase 0, item 2): the shell's session trace, carried through the app.
 *
 * The shell sends `x-ezil-trace` on its same-origin calls. This module:
 * - reads it, accepting a lowercase UUIDv4 only. Anything else is DROPPED, never repaired: an id that has to be
 *   fixed up is not one the shell minted, and repairing can turn a secret into something that looks like an id;
 * - holds it for the rest of that request (`runWithRequestTrace`, entered by the route handlers);
 * - stamps it onto the app's JSON log lines (`stampTrace`);
 * - forwards it on app→Worker calls in its OWN header (`traceHeaders`).
 *
 * 🔴 The trace never rides `x-correlation-id` or `x-request-id`. The Worker keeps its own per-request correlation id
 * there (worker `index.ts` correlationId), and the two must stay distinguishable: a trace groups a whole session,
 * a correlation id names one request. It is not a secret and not an identity: a random id the browser chose,
 * with no user, computer or key in it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const TRACE_HEADER = 'x-ezil-trace';

/** Lowercase, hyphenated, version 4, RFC 4122 variant: exactly what `crypto.randomUUID()` mints. */
const TRACE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A valid trace id, or undefined. Never trims, lowercases or otherwise repairs. */
export function parseTrace(value: unknown): string | undefined {
    return typeof value === 'string' && TRACE_RE.test(value) ? value : undefined;
}

/** The request's trace from its headers (undefined when absent or not a lowercase UUIDv4). */
export function readTraceHeader(headers: Pick<Headers, 'get'> | null | undefined): string | undefined {
    try {
        return parseTrace(headers?.get(TRACE_HEADER) ?? undefined);
    } catch {
        return undefined;
    }
}

interface TraceStore { trace: string | undefined }
const key = Symbol.for('ezil.trace-context');
const holder = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<TraceStore> };
// One store per process, even if the bundler loads this module twice.
const storage = holder[key] ??= new AsyncLocalStorage<TraceStore>();

/** Run `fn` with `trace` as the ambient trace. An invalid trace runs `fn` with none (never an inherited one). */
export function runWithTrace<T>(trace: unknown, fn: () => T): T {
    return storage.run({ trace: parseTrace(trace) }, fn);
}

/** Route-handler entry: the request's own `x-ezil-trace`, for everything this request does. */
export function runWithRequestTrace<T>(request: { headers: Pick<Headers, 'get'> }, fn: () => T): T {
    return runWithTrace(readTraceHeader(request.headers), fn);
}

/** Wrap a route handler so its whole run (and anything it awaits) sees the request's trace. */
export function traced<A extends unknown[], R>(handler: (request: Request, ...rest: A) => R): (request: Request, ...rest: A) => R {
    return (request, ...rest) => runWithRequestTrace(request, () => handler(request, ...rest));
}

/** The ambient trace, if this code runs inside a traced request. */
export function currentTrace(): string | undefined {
    return storage.getStore()?.trace;
}

/** `record` plus `trace` when there is one: for the app's one-line JSON logs. The caller's own `trace` key never wins. */
export function stampTrace<T extends Record<string, unknown>>(record: T): T & { trace?: string } {
    const rest: Record<string, unknown> = { ...record };
    delete rest.trace;
    const trace = currentTrace();
    return (trace ? { ...rest, trace } : rest) as T & { trace?: string };
}

/** The header to add to an app→Worker request: `{ 'x-ezil-trace': <trace> }`, or `{}` outside a trace. */
export function traceHeaders(): Record<string, string> {
    const trace = currentTrace();
    return trace ? { [TRACE_HEADER]: trace } : {};
}
