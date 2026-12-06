/**
 * A local dev link from EZiL Code (`http://localhost:3000/a?b=1#c`) that the
 * computer's own visible Chromium may be asked to open, through the signed
 * `focusApp` procedure (`POST /api/shell/focus` with `url`).
 *
 * The URL is the CALLER's, so it is checked here before any Worker call, and
 * checked again by the Worker's twin (`worker/src/loopback-link.ts`) before it
 * reaches the container. The two copies of the rule block below are pinned to
 * each other: `worker/src/loopback-link.test.ts` imports this file and runs one
 * fixture table through both. Std-lib only, no `@/` imports, so that test can
 * load it under bun.
 *
 * Only the computer's OWN loopback is admitted: never another host, never a
 * cloud metadata or private address, never a port the desktop itself serves
 * its control surfaces on. What is forwarded is the parser's canonical `href`,
 * never the raw string, so a spelling the parser maps into the allowlist
 * (`LOCALHOST`, `127.1`, `[0:0::1]`) is forwarded in its canonical form.
 */

// ── loopback-link rules (keep identical to worker/src/loopback-link.ts) ──
export const LOOPBACK_URL_MAX_LENGTH = 2048;
export const LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];
/**
 * Desktop control ports on every provider: 4243 and 9090 desktop services,
 * 5679 the assignment preload, 8080 guacamole, 8181 neko, 8443 code-server,
 * 9222 the browser's CDP, 9223 the browser sidecar, 47631 OpenCode's relay.
 * 3002 (the user's app preview) is deliberately NOT here.
 */
export const LOOPBACK_RESERVED_PORTS: readonly number[] = [4243, 5679, 8080, 8181, 8443, 9090, 9222, 9223, 47631];
export type LoopbackUrlError = 'invalid_url' | 'reserved_port';
export type LoopbackUrlCheck = { ok: true; href: string } | { ok: false; error: LoopbackUrlError };
/** Control characters, space, DEL and backslash: the parser silently drops or rewrites these. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const LOOPBACK_URL_FORBIDDEN = /[\u0000- \u007f\\]|\s/u;

/**
 * Check a caller-supplied loopback URL; on success return its canonical href.
 * `extraReservedPorts` lets a provider refuse a port of its own (the
 * Cloudflare sandbox SDK's 3000) without changing the shared rules.
 */
export function checkLoopbackUrl(raw: unknown, extraReservedPorts: readonly number[] = []): LoopbackUrlCheck {
    if (typeof raw !== 'string' || raw === '' || raw.length > LOOPBACK_URL_MAX_LENGTH) return { ok: false, error: 'invalid_url' };
    // Before parsing: the WHATWG parser strips tab/LF/CR anywhere and maps `\` to `/`
    // for http(s), so a check on the parsed URL could never see them.
    if (LOOPBACK_URL_FORBIDDEN.test(raw)) return { ok: false, error: 'invalid_url' };
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        return { ok: false, error: 'invalid_url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: 'invalid_url' };
    if (parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'invalid_url' };
    if (!LOOPBACK_HOSTNAMES.includes(parsed.hostname)) return { ok: false, error: 'invalid_url' };
    if (parsed.pathname.startsWith('//')) return { ok: false, error: 'invalid_url' };
    const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535
        || LOOPBACK_RESERVED_PORTS.includes(port) || extraReservedPorts.includes(port)) {
        return { ok: false, error: 'reserved_port' };
    }
    // Normalization can grow the string (percent-encoding): bound what is forwarded too.
    if (parsed.href.length > LOOPBACK_URL_MAX_LENGTH) return { ok: false, error: 'invalid_url' };
    return { ok: true, href: parsed.href };
}
// ── end loopback-link rules ──
