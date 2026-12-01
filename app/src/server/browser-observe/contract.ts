import { isIP } from 'node:net';
import { z } from 'zod';

export const BROWSER_OBSERVE_SCOPE = 'ezil:browser:read';
export const BROWSER_OBSERVE_PROCEDURE = 'browserSession.observe';
export const BROWSER_OBSERVE_PATH = /^\/api\/mcp\/browser-sessions\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/observe$/;
export const BROWSER_STAGING_MCP = 'https://connect-staging.ezil.work';
export const BROWSER_STAGING_OS = 'https://os-staging.ezil.work';
export const BROWSER_STAGING_WORKER = 'https://api-desktop-staging.ezil.work';
export const PROFILE_BROWSER_ORIGIN = 'https://universe-staging.ezil.work';
export const PROFILE_BROWSER_URL = PROFILE_BROWSER_ORIGIN + '/builder/profile-builder';
export const PROFILE_BROWSER_PROCEDURE = 'universeProfile.openBrowser';
/** Public tab reply caps (the Worker's are the same): a page projection, or the one capture that carries an image. */
export const BROWSER_PUBLIC_RESULT_MAX_BYTES = 16_384;
export const BROWSER_PUBLIC_CAPTURE_MAX_BYTES = 98_304;
const requestId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
export const sessionId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** The public tab's own per-handle refs: never the desktop tab's 22-character refs. */
export const publicElementRef = z.string().regex(/^e(?:[1-9]|1[0-6])$/);
/** The sidecar's control-text rule. */
export const publicControlText = z.string().min(1).max(80).regex(/^[\p{L}\p{N} .,!?'_-]+$/u);
const publicLabel = z.string().min(1).max(80)
    .refine(value => !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) && value === value.replace(/\s+/gu, ' ').trim());
const base64Jpeg = z.string().min(4).max(80_000).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);

/** Public DNS names only. The browser egress proxy independently checks DNS answers and pins each connection. */
export function profilePublicUrl(value: string): URL | undefined {
    const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@') || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/u.test(value)) return;
    try {
        const url = new URL(value);
        const host = url.hostname;
        if (url.href.length > 2048 || url.username || url.password || url.port || isIP(host) || host.length > 253
            || !/\.(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(host)
            || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
            || /(?:^|\.)(?:ezil\.work|localhost|localdomain|local|lan|internal|intranet|home|corp|test|example|invalid|onion|arpa)$/.test(host)) return;
        return url;
    } catch { /* Invalid destination. */ }
}

/** These requests are admitted exclusively by the verified first-party presenter. */
export const profileBrowserRequest = z.union([
    z.object({ action: z.object({ kind: z.literal('open_profile_builder') }).strict(), requestId }).strict(),
    z.object({
        action: z.object({ kind: z.literal('open_public_url'), url: z.string().refine(value => !!profilePublicUrl(value)) }).strict(),
        requestId, browserSessionId: sessionId.optional(),
    }).strict(),
    z.object({ action: z.object({ kind: z.literal('read_public_page') }).strict(), browserSessionId: sessionId }).strict(),
    // Element actions act on the retained tab's own handle and may rotate it; a capture is a read and never does.
    z.object({
        action: z.object({ kind: z.literal('click_public_element'), ref: publicElementRef }).strict(),
        requestId, browserSessionId: sessionId,
    }).strict(),
    z.object({
        action: z.object({ kind: z.literal('type_public_element'), ref: publicElementRef, text: publicControlText }).strict(),
        requestId, browserSessionId: sessionId,
    }).strict(),
    z.object({ action: z.object({ kind: z.literal('capture_public_page') }).strict(), browserSessionId: sessionId }).strict(),
    z.object({ browserSessionId: sessionId }).strict(),
    // A read of the desktop Chrome's CDP link only: no URL, session, request id or selector.
    z.object({ action: z.object({ kind: z.literal('check_browser_readiness') }).strict() }).strict(),
]);
export type ProfileBrowserRequest = z.infer<typeof profileBrowserRequest>;
/**
 * The closed readiness answers; anything else is not an observation. Ready and not ready are the sidecar's own
 * (worker/sidecar/browser-readiness.mjs); the other two are the staging hop's reading of the Worker's status (./staging.ts).
 */
export const profileBrowserReady = z.object({ ok: z.literal(true), observed: z.literal('browser_ready') }).strict();
export const profileBrowserNotReady = z.object({
    ok: z.literal(false), error: z.enum(['browser_not_ready', 'browser_desktop_not_running', 'browser_readiness_unsupported']),
}).strict();
const publicPageUrl = z.string().refine(value => {
    const url = profilePublicUrl(value);
    return !!url && url.origin + url.pathname === value;
});
export const profilePublicElements = z.array(z.object({
    ref: publicElementRef, kind: z.enum(['link', 'text_input']), label: publicLabel,
}).strict()).max(16).refine(list => new Set(list.map(item => item.ref)).size === list.length);
export const profilePublicPageSuccess = z.object({
    ok: z.literal(true), observed: z.literal('public_page'), browserSessionId: sessionId,
    expiresAt: z.string().datetime({ precision: 3 }),
    url: publicPageUrl,
    title: z.string().max(120), text: z.string().max(600),
    // A sidecar from before element actions sends none; that page simply has nothing to act on.
    elements: profilePublicElements.default([]),
}).strict();
/** The only public tab result that may carry an image: no page text, no elements. */
export const profilePublicCaptureSuccess = z.object({
    ok: z.literal(true), observed: z.literal('public_page'), browserSessionId: sessionId,
    expiresAt: z.string().datetime({ precision: 3 }),
    url: publicPageUrl, title: z.string().max(120),
    image: z.object({ mime: z.literal('image/jpeg'), data: base64Jpeg }).strict(),
}).strict();

export const browserObserveRequest = z.object({ browserSessionId: sessionId.optional() }).strict();
export type BrowserObserveRequest = z.infer<typeof browserObserveRequest>;
export const browserObserveSuccess = z.object({
    ok: z.literal(true),
    browserSessionId: sessionId,
    expiresAt: z.string().datetime({ precision: 3 }),
    observed: z.enum(['profile_builder', 'interactive_sign_in_required']),
    profileHeadingVisible: z.boolean(),
    universeIdentity: z.literal('unverified'),
}).strict();
export const browserRuntimeFailure = z.object({
    ok: z.literal(false),
    error: z.enum(['browser_page_unavailable', 'browser_session_stale', 'browser_unavailable']),
}).strict();

export const BROWSER_PAGE_SCOPE = 'ezil:browser:page:read';
export const BROWSER_PAGE_PROCEDURE = 'browserSession.readPage';
export const BROWSER_CONTROL_SCOPE = 'ezil:browser:control';
export const BROWSER_CONTROL_PROCEDURE = 'browserSession.control';
export const BROWSER_UI_FIXTURE_PATH = '/browser-mcp-fixture.html';
export const BROWSER_UI_FIXTURE_ORIGIN = BROWSER_STAGING_OS;
export const BROWSER_UI_RESULT_MAX_BYTES = 96_000;
export const BROWSER_UI_REQUEST_MAX_BYTES = 4096;

const elementRef = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const title = z.string().max(120);
const label = z.string().min(1).max(80);
const image = z.object({
    mimeType: z.literal('image/jpeg'),
    base64: z.string().min(4).max(80_000)
        .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
}).strict();

export function browserPublicPageUrl(value: string): URL | undefined {
    if (value.length > 2048 || !value.startsWith('https://') || /[\s\\\x00-\x1f\x7f]/u.test(value)) return;
    try {
        const url = new URL(value);
        if (!url.username && !url.password && !url.port && !url.search && !url.hash
            && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname)
            && !url.hostname.endsWith('.localhost')
            && !/^\d+(?:\.\d+){3}$/.test(url.hostname)) return url;
    } catch { /* Refused by the caller. */ }
}

const action = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('read'), includeFrame: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal('navigate'), url: z.string().max(2048).refine(value => !!browserPublicPageUrl(value)) }).strict(),
    z.object({ kind: z.literal('click'), ref: elementRef }).strict(),
    z.object({
        kind: z.literal('type'), ref: elementRef,
        text: z.string().min(1).max(80).regex(/^[\p{L}\p{N} .,!?'_-]+$/u)
            .refine(value => Buffer.byteLength(value, 'utf8') <= 256),
    }).strict(),
]);

export const browserUiRequest = z.object({
    browserSessionId: sessionId.optional(),
    requestId: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).optional(),
    action,
}).strict().refine(value => value.action.kind === 'read'
    ? value.requestId === undefined
    : value.browserSessionId !== undefined && value.requestId !== undefined);
export const browserSessionRequest = z.union([browserObserveRequest, browserUiRequest]);
export type BrowserSessionRequest = z.infer<typeof browserSessionRequest>;
export type BrowserUiRequest = z.infer<typeof browserUiRequest>;

export const browserUiSuccess = browserObserveSuccess.extend({
    observed: z.enum(['browser_ready', 'approved_page', 'profile_builder', 'interactive_sign_in_required']),
    pageUrl: z.string().max(2048).refine(value => browserPublicPageUrl(value)?.href === value).nullable(),
    pageTitle: title.nullable(),
    elements: z.array(z.object({
        ref: elementRef,
        kind: z.enum(['button', 'link', 'text_input']),
        label,
    }).strict()).max(16),
    viewerFrame: image.nullable(),
}).strict().superRefine((value, ctx) => {
    if (value.observed === 'browser_ready' && value.pageUrl !== null
        || value.observed !== 'approved_page'
            && (value.elements.length > 0 || value.viewerFrame !== null || value.pageTitle !== null)
        || value.observed === 'approved_page' && (value.pageUrl === null || value.pageTitle === null)
        || value.observed !== 'profile_builder' && value.profileHeadingVisible
        || new Set(value.elements.map(element => element.ref)).size !== value.elements.length) {
        ctx.addIssue({ code: 'custom', message: 'Invalid browser viewer projection' });
    }
});
export const browserUiFailure = z.object({
    ok: z.literal(false),
    error: z.enum(['browser_page_unavailable', 'browser_session_stale', 'browser_unavailable',
        'browser_action_unavailable', 'browser_action_uncertain', 'browser_action_conflict', 'browser_action_pending',
        'browser_element_unavailable']),
}).strict();
