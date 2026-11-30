import { randomBytes } from 'node:crypto';
import { createPublicWebProxy, publicWebUrl } from './public-web-egress.mjs';

const ID = /^[A-Za-z0-9_-]{43}$/;
const BINDING = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const LIFE = 120_000;
const fail = error => ({ ok: false, error });
const failureCodes = new Set(['browser_action_unavailable', 'browser_action_uncertain', 'browser_action_pending',
    'browser_action_conflict', 'browser_page_unavailable', 'browser_session_stale', 'browser_unavailable', 'browser_invalid_request']);

export function publicWebPayload (value) {
    if (!value?.ok) return fail(failureCodes.has(value?.error) ? value.error : 'browser_unavailable');
    const url = publicWebUrl(value.url);
    if (!url || url.href !== url.origin + url.pathname || value.observed !== 'public_page' || !ID.test(value.browserSessionId)
        || typeof value.expiresAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.expiresAt)
        || typeof value.title !== 'string' || value.title.length > 120 || typeof value.text !== 'string' || value.text.length > 600) return fail('browser_unavailable');
    return { ok: true, observed: 'public_page', browserSessionId: value.browserSessionId,
        expiresAt: value.expiresAt, url: url.href, title: value.title, text: value.text };
}

// This runs on a single page with site scripts disabled. User-entered control values, frames,
// hidden text, HTML and query strings are outside this projection.
function describeDocument (expected) {
    if (location.href !== expected || !document.body) return null;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const text = [];
    let size = 0;
    for (let i = 0, node; i < 2000 && size < 600 && (node = walker.nextNode()); i++) {
        const element = node.parentElement;
        if (!element || element.closest('form,input,textarea,select,[contenteditable],script,style,template,noscript,[hidden],[aria-hidden="true"]')) continue;
        const style = getComputedStyle(element);
        if (style.visibility !== 'visible' || !element.getClientRects().length) continue;
        const value = node.textContent.slice(0, 601).replace(/\s+/g, ' ').trim();
        if (value) { text.push(value); size += value.length + 1; }
    }
    function clean (s, limit) {
        return s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, limit);
    }
    return { title: clean(document.title, 120), text: clean(text.join(' '), 600) };
}

export function createPublicWebTabs (surface, { now = Date.now, makeProxy = createPublicWebProxy } = {}) {
    const tabs = new Set();
    const handles = new Map();
    const requests = new Map();
    const writers = new Set();
    let reservations = 0;

    async function read (tab, deadline) {
        if (!tab || tab.expires <= now() || tab.page.isClosed() || tab.page.url() !== tab.href) return fail('browser_session_stale');
        const url = publicWebUrl(tab.href);
        if (!url) return fail('browser_session_stale');
        const fields = await tab.page.evaluate(describeDocument, tab.href);
        if (!fields || tab.page.url() !== tab.href || tab.expires <= now() || Date.now() >= deadline) return fail('browser_session_stale');
        return publicWebPayload({ ok: true, observed: 'public_page', browserSessionId: tab.id,
            expiresAt: new Date(tab.expires).toISOString(), url: url.origin + url.pathname, ...fields });
    }

    async function allocate (binding) {
        await Promise.all([...tabs].filter(tab => tab.id && tab.expires <= now())
            .map(tab => tab.context.close().catch(() => {})));
        if (tabs.size + reservations >= 4) throw new Error('capacity');
        reservations++;
        let proxy, context;
        try {
            const browser = await surface.connect();
            proxy = await makeProxy();
            context = await browser.newContext({
                proxy: { server: proxy.url, bypass: '<-loopback>' },
                javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false,
            });
            await context.route('**/*', route => {
                const req = route.request();
                if (!publicWebUrl(req.url()) || !['GET', 'HEAD'].includes(req.method())) return route.abort('blockedbyclient');
                return route.continue();
            });
            const page = await context.newPage();
            const tab = { binding, page, context, href: null, id: null, expires: 0, timer: null };
            context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
            context.once('close', () => {
                clearTimeout(tab.timer);
                tabs.delete(tab);
                if (tab.id) handles.delete(tab.id);
                proxy.close();
            });
            page.once('close', () => { void context.close().catch(() => {}); });
            tabs.add(tab);
            return tab;
        } catch (error) {
            proxy?.close();
            await context?.close().catch(() => {});
            throw error;
        } finally { reservations--; }
    }

    return async function publicWeb (input, deadline, signal) {
        const action = input?.action;
        const opening = action?.kind === 'open_public_url';
        if (!input || !BINDING.test(input.binding) || typeof action !== 'object' || !action) return fail('browser_invalid_request');
        const { binding, browserSessionId: previous, requestId } = input;
        if (previous !== undefined && (typeof previous !== 'string' || !ID.test(previous))) return fail('browser_invalid_request');
        const current = previous === undefined ? null : handles.get(previous);
        if (!opening) {
            if (action.kind !== 'read_public_page' || Object.keys(action).length !== 1 || Object.keys(input).length !== 3 || !previous) return fail('browser_invalid_request');
            if (current?.binding !== binding || writers.has(binding)) return fail('browser_session_stale');
            return read(current, deadline);
        }
        if (Object.keys(action).length !== 2 || !UUID.test(requestId) || Object.keys(input).length !== (previous ? 4 : 3)) return fail('browser_invalid_request');
        const target = publicWebUrl(action.url);
        if (!target) return fail('browser_action_unavailable');
        for (const [key, value] of requests) if (value.expires <= now()) requests.delete(key);
        const prior = requests.get(requestId);
        if (prior) {
            if (prior.binding !== binding || prior.url !== target.href || prior.previous !== previous) return fail('browser_action_conflict');
            if (!prior.result) return fail('browser_action_pending');
            if (!prior.result.ok) return prior.result;
            return read(handles.get(prior.result.browserSessionId), deadline);
        }
        if (previous && (current?.binding !== binding || current.page.url() !== current.href || current.expires <= now())) return fail('browser_session_stale');
        if (writers.has(binding)) return fail('browser_action_pending');
        if (requests.size >= 128 || signal?.aborted || Date.now() >= deadline) return fail('browser_unavailable');
        const run = { binding, url: target.href, previous, expires: Infinity, result: null };
        requests.set(requestId, run);
        writers.add(binding);
        let tab;
        try {
            tab = current ?? await allocate(binding);
            // Revoke the old snapshot before navigation; a failed navigation cannot expose stale page text.
            clearTimeout(tab.timer);
            if (tab.id) handles.delete(tab.id);
            tab.id = null;
            const remaining = deadline - Date.now();
            if (signal?.aborted || remaining <= 0) return (run.result = fail('browser_action_uncertain'));
            const response = await tab.page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: remaining });
            const final = publicWebUrl(tab.page.url());
            if (!response?.ok() || !final) return (run.result = fail('browser_page_unavailable'));
            if (signal?.aborted || Date.now() >= deadline) return (run.result = fail('browser_action_uncertain'));
            await tab.page.bringToFront();
            tab.id = randomBytes(32).toString('base64url');
            tab.href = final.href;
            tab.expires = now() + LIFE;
            handles.set(tab.id, tab);
            tab.timer = setTimeout(() => { void tab.context.close().catch(() => {}); }, LIFE);
            tab.timer.unref();
            return (run.result = await read(tab, deadline));
        } catch { return (run.result = fail('browser_page_unavailable')); }
        finally {
            if (tab && !run.result?.ok) await tab.context.close().catch(() => {});
            run.expires = now() + LIFE;
            writers.delete(binding);
        }
    };
}
