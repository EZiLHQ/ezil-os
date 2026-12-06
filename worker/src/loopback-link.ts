/**
 * Open a local dev link (`http://localhost:3000/a?b=1#c`) in the desktop's own
 * visible Chromium, for `POST /sandbox/:name/focus` with `{ app: 'chromium', url }`.
 *
 * Two pieces, both pure so `bun test` can load them without the Workers runtime:
 *
 *  1. `checkLoopbackUrl`, the Worker's re-check of the caller's URL. The rule
 *     block is the twin of `app/src/server/lib/loopback-link.ts`;
 *     `./loopback-link.test.ts` imports both and runs one fixture table through
 *     them. The Cloudflare path adds port 3000 (`CLOUDFLARE_SDK_CONTROL_PORT`):
 *     the `@cloudflare/sandbox` SDK's own control plane (`./desktop-mode.ts`).
 *     An AWS desktop has no such server there; 3000 is the owner's dev server.
 *
 *  2. `buildOpenLoopbackTabCommand`, the in-container command. `sandbox.exec`
 *     runs it through a shell, so the URL is percent-encoded down to
 *     `[A-Za-z0-9%._~-]` (every other UTF-8 byte, `!'()*` included, becomes
 *     `%XX`) and the command is constants plus that string. The charset is
 *     asserted before the string is used, so no input can reach the shell as
 *     syntax. Chrome's `/json/new` decodes its query exactly once (measured on
 *     Chrome 149: `PUT /json/new?http%3A%2F%2Flocalhost%3A39999%2Fa%2520b%3Fb%3D1%23frag`
 *     opened `http://localhost:39999/a%20b?b=1#frag`; a `GET` is refused with
 *     405 since Chrome 111). CDP stays loopback-only: the request is made from
 *     inside the container to 127.0.0.1:9222, never proxied.
 */

// ── loopback-link rules (keep identical to app/src/server/lib/loopback-link.ts) ──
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

/** The `@cloudflare/sandbox` SDK's own control-plane server (`./desktop-mode.ts` APP_PREVIEW_PORT note). */
export const CLOUDFLARE_SDK_CONTROL_PORT = 3000;

/** The Cloudflare desktop's check: the shared rules plus the SDK's port 3000. */
export function checkCloudflareLoopbackUrl(raw: unknown): LoopbackUrlCheck {
  return checkLoopbackUrl(raw, [CLOUDFLARE_SDK_CONTROL_PORT]);
}

/** The only bytes left literal by `percentEncodeStrict`, and therefore the only ones a built command may carry. */
export const STRICT_ENCODED_RE = /^[A-Za-z0-9%._~-]+$/;

/** Percent-encode every UTF-8 byte outside `[A-Za-z0-9._~-]` (a lone surrogate becomes U+FFFD's bytes). */
export function percentEncodeStrict(value: string): string {
  let out = '';
  for (const byte of new TextEncoder().encode(value)) {
    const isUnreserved = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
      || byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e;
    out += isUnreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** The visible Chromium's CDP endpoint, loopback inside the container (`start-neko.sh` EZIL_CDP_PORT). */
export const CDP_NEW_TAB_URL = 'http://127.0.0.1:9222/json/new?';

/**
 * The in-container command that opens `href` in a new foreground tab of the
 * visible Chromium. `PUT` (Chrome >= 111 refuses `GET` on `/json/new`),
 * `--fail` so a refusal is a non-zero exit, bounded at 5 s, never via a proxy.
 * Throws `browser_open_failed` if the encoded form is not strictly in the safe
 * charset (unreachable for any string, kept as the guard the tests exercise).
 */
export function buildOpenLoopbackTabCommand(href: string): string {
  const encoded = percentEncodeStrict(href);
  if (!STRICT_ENCODED_RE.test(encoded)) throw new Error('browser_open_failed');
  return `curl --fail --silent --show-error --max-time 5 --noproxy 127.0.0.1 --output /dev/null --request PUT '${CDP_NEW_TAB_URL}${encoded}'`;
}
