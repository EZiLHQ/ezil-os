import { browserTestOrigins } from '../browser-open/contract';
import { BROWSER_STAGING_WORKER, PROFILE_BROWSER_ORIGIN } from '../browser-observe/contract';

/**
 * The switch for the EZiL Browser app's tools (`POST /api/shell/browser-tools`): staging and AWS only, off by default,
 * and only for the computers named in `EZIL_SHELL_BROWSER_TOOLS_COMPUTERS`. Pure over an explicit env, so the boot
 * payload can publish the route without importing the transport.
 */

const COMPUTER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reads `EZIL_SHELL_BROWSER_TOOLS`, `EZIL_SHELL_BROWSER_TOOLS_COMPUTERS`, `EZIL_BROWSER_TEST_ALLOWED_ORIGINS` and the Worker pins. */
export type ShellBrowserToolsEnv = Readonly<Record<string, string | undefined>>;

/** The eligible computers: at most 10 lowercase computer IDs. Any malformed entry makes the whole list empty. */
export function shellBrowserToolsComputers(env: ShellBrowserToolsEnv = process.env): ReadonlySet<string> {
    const entries = (env.EZIL_SHELL_BROWSER_TOOLS_COMPUTERS ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
    if (entries.length > 10 || entries.some(entry => !COMPUTER_ID.test(entry))) return new Set();
    return new Set(entries);
}

/** On only when switched on exactly, against the staging Worker with its secret, with Universe staging approved. */
export function shellBrowserToolsEnabled(env: ShellBrowserToolsEnv = process.env): boolean {
    return env.EZIL_SHELL_BROWSER_TOOLS === 'enabled'
        && env.CLOUDFLARE_GUACAMOLE_WORKER_URL?.replace(/\/$/, '') === BROWSER_STAGING_WORKER
        && Boolean(env.CLOUDFLARE_GUACAMOLE_HMAC_SECRET?.trim())
        && browserTestOrigins(env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS).has(PROFILE_BROWSER_ORIGIN)
        && shellBrowserToolsComputers(env).size > 0;
}
