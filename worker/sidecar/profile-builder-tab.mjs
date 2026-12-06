import { randomBytes } from 'node:crypto';
import { desktopTabs } from './desktop-pages.mjs';

const PROFILE_PATH = '/builder/profile-builder';
const REQUEST = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const LEASE_MS = 120_000;
const MAX_REQUESTS = 128;
const MAX_TABS = 2;

const fail = error => ({ ok: false, error });

// Intercept each hop on this new page only, including redirects. Leave the user's browser
// available for normal interactive sign-in after delivery. Never read headers or cookies.
async function navigateProfile (page, origin, pageKind, deadline, stopped) {
    const cdp = await page.context().newCDPSession(page);
    let denied = false;
    let protocolFailed = false;
    const handler = event => {
        let permitted = false;
        try {
            const url = new URL(event.request.url);
            permitted = !stopped() && url.origin === origin && !url.username && !url.password
                && ['GET', 'HEAD'].includes(event.request.method)
                && (event.resourceType !== 'Document' || pageKind(url.href, origin) !== null);
        } catch { /* Invalid or non-network destinations are outside the opener. */ }
        if (!permitted && event.resourceType === 'Document') denied = true;
        void cdp.send(permitted ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
            requestId: event.requestId, ...(!permitted && { errorReason: 'BlockedByClient' }),
        }).catch(() => { protocolFailed = true; });
    };
    try {
        await cdp.send('Network.enable');
        await cdp.send('Network.setBypassServiceWorker', { bypass: true });
        cdp.on('Fetch.requestPaused', handler);
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        if (stopped()) return false;
        const response = await page.goto(origin + PROFILE_PATH, {
            waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()),
        });
        return response?.ok() === true && !denied && !protocolFailed && pageKind(page.url(), origin) !== null;
    } finally {
        cdp.off('Fetch.requestPaused', handler);
        await cdp.send('Fetch.disable').catch(() => {});
        await cdp.send('Network.setBypassServiceWorker', { bypass: false }).catch(() => {});
        await cdp.detach().catch(() => {});
    }
}

export function createProfileBuilderTab (surface, sessions, { origin, now, pageKind, readPage }) {
    // Each sidecar serves a single desktop. Only tabs this opener itself created are retained.
    // An expired observation lease never closes a tab that may now belong to the user's workflow.
    const tabs = new Set();
    const requests = new Map();
    const inFlight = new Set();

    return async function open (input, deadline, signal) {
        if (Object.keys(input).length !== 3 || typeof input.binding !== 'string' || !/^[a-f0-9]{64}$/.test(input.binding)
            || typeof input.requestId !== 'string' || !REQUEST.test(input.requestId) || Object.keys(input.action).length !== 1) return fail('browser_invalid_request');

        const { binding, requestId } = input;
        const stopped = () => Boolean(signal?.aborted) || Date.now() >= deadline;
        for (const [key, run] of requests) if (run.expires <= now()) requests.delete(key);
        for (const tab of tabs) if (tab.page.isClosed()) tabs.delete(tab);
        for (const [id, session] of sessions) {
            if (session.profileTab && (session.expires <= now() || session.page.isClosed())) sessions.delete(id);
        }
        const existing = requests.get(requestId);
        if (existing) {
            if (existing.binding !== binding) return fail('browser_session_stale');
            if (!existing.result) return fail('browser_action_pending');
            if (existing.result.ok) {
                const session = sessions.get(existing.result.browserSessionId);
                const read = session && await readPage(session.page);
                if (!read || read.revision !== session.revision || session.expires <= now()) return fail('browser_session_stale');
            }
            return existing.result;
        }
        if (inFlight.has(binding)) return fail('browser_action_pending');
        if (requests.size >= MAX_REQUESTS || sessions.size >= 16 || stopped()) return fail('browser_unavailable');
        const run = { binding, expires: Infinity, result: null };
        requests.set(requestId, run);
        inFlight.add(binding);
        let dispatched = false;
        let created;
        try {
            const browser = await surface.connect();
            const context = browser.contexts()[0]; // The existing desktop's default context.
            if (!context || stopped()) return (run.result = fail('browser_unavailable'));
            let held = [...tabs].find(tab => tab.binding === binding && tab.page.context() === context && pageKind(tab.page.url(), origin));
            if (!held) {
                // The desktop's own tabs only: another client's adopted pages (Code's official Playwright MCP sessions) don't count.
                if (tabs.size + (inFlight.size - 1) >= MAX_TABS || (await desktopTabs(browser)).length >= 12) return (run.result = fail('browser_unavailable'));
                dispatched = true;
                const page = await context.newPage();
                held = { page, binding };
                created = held;
                tabs.add(held);
                if (stopped() || !await navigateProfile(page, origin, pageKind, deadline, stopped)) {
                    return (run.result = fail('browser_action_uncertain'));
                }
            }
            const { page } = held;
            if (stopped() || !pageKind(page.url(), origin)) return (run.result = fail('browser_action_uncertain'));
            dispatched = true;
            await page.bringToFront();
            const read = await readPage(page);
            if (!read || stopped()) return (run.result = fail('browser_action_uncertain'));
            let id = held.id;
            let session = sessions.get(id);
            if (!session || session.revision !== read.revision || session.expires <= now()) {
                if (id) sessions.delete(id);
                id = randomBytes(32).toString('base64url');
                held.id = id;
                session = { binding, page, revision: read.revision, expires: now() + LEASE_MS, profileTab: true };
                sessions.set(id, session);
            }
            session.expires = now() + LEASE_MS;
            return (run.result = { ok: true, browserSessionId: id, expiresAt: new Date(session.expires).toISOString(),
                observed: read.observed, profileHeadingVisible: read.profileHeadingVisible, universeIdentity: 'unverified' });
        } catch {
            return (run.result = fail(dispatched ? 'browser_action_uncertain' : 'browser_unavailable'));
        } finally {
            if (created && !run.result?.ok && !created.page.isClosed()
                && ['about:blank', 'chrome-error://chromewebdata/'].includes(created.page.url())) {
                await created.page.close().catch(() => {});
            }
            run.expires = now() + LEASE_MS;
            inFlight.delete(binding);
        }
    };
}
