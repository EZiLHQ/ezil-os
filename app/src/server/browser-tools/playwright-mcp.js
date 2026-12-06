/**
 * EZiL Browser's Playwright MCP catalog, version `playwright-mcp/0.0.86+ezil.1`: which official Playwright MCP tools
 * Code lists, under their exact upstream names, schemas and behaviour, and the arguments EZiL Browser refuses.
 *
 * The tools are served by the official implementation itself (`createConnection` from the pinned `@playwright/mcp`),
 * hosted in this desktop's sidecar on a context of the desktop's own Chrome (`worker/sidecar/mcp-playwright.mjs`);
 * Code's `ezil-browser` stdio built-in only relays to it. Nothing here re-implements a tool. The sidecar keeps its own
 * copy of these sets; `worker/sidecar/mcp-playwright.test.mjs` asserts they are equal.
 *
 * Every tool is in exactly one class:
 *   - `matched`: listed with the upstream schema unchanged.
 *   - `scoped`: listed with the upstream schema minus the properties in `PLAYWRIGHT_MCP_STRIPPED`, which a call may
 *     not carry (file writes on the sidecar's disk, a second browser context). `browser_tabs` `new` and
 *     `browser_navigate` URLs are held to the session's approved origin by the sidecar.
 *   - `optIn`: upstream's own opt-in capability `vision`, listed only where the desktop turns it on.
 *   - `omitted`: never listed and refused if called, with the reason.
 *
 * Plain ESM with no imports beyond the generated catalog, like `contract.js`.
 */

import { UPSTREAM_SERVER_INFO, UPSTREAM_TOOLS } from './playwright-mcp-catalog.js';

export const PLAYWRIGHT_MCP_CONTRACT_VERSION = 'playwright-mcp/0.0.86+ezil.1';

/** The pinned upstream: the package Code's tools come from, and the playwright-core it pins exactly. */
export const PLAYWRIGHT_MCP_PIN = Object.freeze({
    package: '@playwright/mcp',
    version: '0.0.86',
    integrity: 'sha512-4SL9OSINmik3+EObCYJIxH8BkhcqqGU6CM8XIgztW015iBVR9WR6Q0xF180Ery+xuEVyyK5r6nC2bOg3zjgCoA==',
    core: 'playwright-core',
    coreVersion: UPSTREAM_SERVER_INFO.version,
    coreIntegrity: 'sha512-VQ60tKPjqhf/3tHJGKuQ8Qn6e28Ziorhpmh4DGBZThgQp5geZeyKmuoJF2o/OwQBs5K7LNkhxNbOclBoAicqPg==',
});

export const PLAYWRIGHT_MCP_MATCHED = Object.freeze([
    'browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_hover', 'browser_type', 'browser_press_key',
    'browser_select_option', 'browser_fill_form', 'browser_drag', 'browser_handle_dialog', 'browser_resize',
    'browser_emulate_media', 'browser_wait_for', 'browser_close',
]);

export const PLAYWRIGHT_MCP_SCOPED = Object.freeze([
    'browser_snapshot', 'browser_take_screenshot', 'browser_find', 'browser_console_messages',
    'browser_network_requests', 'browser_network_request', 'browser_tabs',
]);

/** Properties removed from a scoped tool's schema and refused in its calls. */
export const PLAYWRIGHT_MCP_STRIPPED = Object.freeze({
    browser_snapshot: ['filename'],
    browser_take_screenshot: ['filename'],
    browser_find: ['filename'],
    browser_console_messages: ['filename'],
    browser_network_requests: ['filename'],
    browser_network_request: ['filename'],
    browser_tabs: ['isolatedContext'],
});

/** Upstream's `vision` capability: coordinate mouse tools, listed only where the desktop opts in. */
export const PLAYWRIGHT_MCP_OPT_IN = Object.freeze({
    vision: Object.freeze([
        'browser_mouse_move_xy', 'browser_mouse_click_xy', 'browser_mouse_drag_xy',
        'browser_mouse_down', 'browser_mouse_up', 'browser_mouse_wheel',
    ]),
});

export const PLAYWRIGHT_MCP_OMITTED = Object.freeze({
    browser_run_code_unsafe: 'Runs arbitrary Playwright code in the host (sidecar) process.',
    browser_evaluate: 'Runs caller JavaScript in the page; EZiL Browser sessions carry no script evaluation.',
    browser_file_upload: 'Reads files from the host disk into the page.',
    browser_drop: 'Reads host files (paths) into the page.',
    browser_pdf_save: 'Writes files on the host disk (upstream opt-in pdf).',
    browser_start_recording: 'Upstream opt-in devtools: records code on the host.',
    browser_stop_recording: 'Upstream opt-in devtools: records code on the host.',
    browser_start_tracing: 'Upstream opt-in devtools: writes trace files on the host disk.',
    browser_stop_tracing: 'Upstream opt-in devtools: writes trace files on the host disk.',
    browser_start_video: 'Upstream opt-in devtools: writes video files on the host disk.',
    browser_stop_video: 'Upstream opt-in devtools: writes video files on the host disk.',
    browser_video_chapter: 'Upstream opt-in devtools: video only.',
    browser_video_show_actions: 'Upstream opt-in devtools: video only.',
    browser_video_hide_actions: 'Upstream opt-in devtools: video only.',
    browser_highlight: 'Upstream opt-in devtools: debugging overlay.',
    browser_hide_highlight: 'Upstream opt-in devtools: debugging overlay.',
    browser_annotate: 'Upstream opt-in devtools: interactive annotation.',
    browser_resume: 'Upstream opt-in devtools: resumes a paused debugger.',
});

const upstreamByName = new Map(UPSTREAM_TOOLS.map(tool => [tool.name, tool]));

function strip(tool) {
    const removed = PLAYWRIGHT_MCP_STRIPPED[tool.name];
    if (!removed) return tool;
    const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => !removed.includes(key)));
    const inputSchema = { ...tool.inputSchema, properties };
    if (Array.isArray(tool.inputSchema.required)) inputSchema.required = tool.inputSchema.required.filter(key => !removed.includes(key));
    return { ...tool, inputSchema };
}

/** The names served for a set of enabled opt-in capabilities, in upstream's listing order. */
export function playwrightMcpToolNames(capabilities = []) {
    const served = new Set([...PLAYWRIGHT_MCP_MATCHED, ...PLAYWRIGHT_MCP_SCOPED]);
    for (const capability of capabilities) {
        if (Object.hasOwn(PLAYWRIGHT_MCP_OPT_IN, capability)) for (const name of PLAYWRIGHT_MCP_OPT_IN[capability]) served.add(name);
    }
    return UPSTREAM_TOOLS.map(tool => tool.name).filter(name => served.has(name));
}

/** The tool definitions Code lists: upstream's own, scoped ones stripped, in upstream's order. */
export function playwrightMcpTools(capabilities = []) {
    return playwrightMcpToolNames(capabilities).map(name => strip(upstreamByName.get(name)));
}

/**
 * The refusal check on a call before it is relayed: the tool must be served and the arguments a plain object without
 * a stripped property or `_meta`. Upstream validates the rest against its own schema. Returns `{ name, arguments }` or
 * `{ error }` with fixed text.
 */
export function playwrightMcpCall(name, value, capabilities = []) {
    // Never converted: an object without a callable `toString` would throw, and an array would stand in for its tool.
    if (typeof name !== 'string') return { error: 'Tool name must be a string.' };
    if (!playwrightMcpToolNames(capabilities).includes(name)) {
        return { error: Object.hasOwn(PLAYWRIGHT_MCP_OMITTED, name) ? `Tool "${name}" is not available in EZiL Browser.` : `Tool "${name}" not found.` };
    }
    const args = value === undefined ? {} : value;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return { error: 'Tool arguments must be an object.' };
    // Upstream reads `arguments._meta` (cwd, raw and json output) before its schema drops unknown keys.
    const refused = ['_meta', ...(PLAYWRIGHT_MCP_STRIPPED[name] ?? [])].find(key => Object.hasOwn(args, key));
    if (refused) return { error: `"${refused}" is not available in EZiL Browser.` };
    return { name, arguments: args };
}
