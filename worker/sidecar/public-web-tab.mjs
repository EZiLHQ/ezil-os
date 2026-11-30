import { randomBytes } from 'node:crypto';
import { createPublicWebProxy, publicWebUrl } from './public-web-egress.mjs';
import { CONTROL_TEXT, FRAME_LIMIT, SENSITIVE_FIELD_TERMS, maskedViewportJpeg } from './mcp-tab-actions.mjs';

const ID = /^[A-Za-z0-9_-]{43}$/;
const BINDING = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REF = /^e([1-9]|1[0-6])$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const LIFE = 120_000;
const ELEMENT_LIMIT = 16;
const IMAGE_CHARS = Math.ceil(FRAME_LIMIT / 3) * 4;
const fail = error => ({ ok: false, error });
const failureCodes = new Set(['browser_action_unavailable', 'browser_action_uncertain', 'browser_action_pending',
    'browser_action_conflict', 'browser_element_unavailable', 'browser_page_unavailable', 'browser_session_stale',
    'browser_unavailable', 'browser_invalid_request']);
export const PUBLIC_WEB_ACTIONS = Object.freeze(['open_public_url', 'read_public_page', 'click_public_element',
    'type_public_element', 'capture_public_page']);
// Contract terms that suggest credentials, contact or payment data, beyond the shared desktop-tab rule.
const SENSITIVE = '(?:^|[^\\p{L}\\p{N}])(?:' + SENSITIVE_FIELD_TERMS
    + '|e[\\s_-]?mail|phone|tel|mobile|cvc|cvv|otp|one[\\s_-]?time|ssn|username|log[\\s_-]?in)(?=$|[^\\p{L}\\p{N}])';

function validElements (list) {
    return Array.isArray(list) && list.length <= ELEMENT_LIMIT
        && new Set(list.map(item => item?.ref)).size === list.length
        && list.every(item => item && typeof item.ref === 'string' && REF.test(item.ref)
            && (item.kind === 'link' || item.kind === 'text_input') && typeof item.label === 'string'
            && item.label.length >= 1 && item.label.length <= 80 && !UNSAFE_TEXT.test(item.label)
            && item.label === item.label.replace(/\s+/gu, ' ').trim());
}

/** The closed public tab projection. Only `capture_public_page` may carry an image, and it carries no page text. */
export function publicWebPayload (value, { capture = false } = {}) {
    if (!value?.ok) return fail(failureCodes.has(value?.error) ? value.error : 'browser_unavailable');
    const url = publicWebUrl(value.url);
    if (!url || url.href !== url.origin + url.pathname || value.observed !== 'public_page' || !ID.test(value.browserSessionId)
        || typeof value.expiresAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.expiresAt)
        || typeof value.title !== 'string' || value.title.length > 120) return fail('browser_unavailable');
    const page = { ok: true, observed: 'public_page', browserSessionId: value.browserSessionId,
        expiresAt: value.expiresAt, url: url.href, title: value.title };
    if (capture) {
        const data = value.image?.data;
        if (value.image?.mime !== 'image/jpeg' || typeof data !== 'string' || data.length < 4 || data.length > IMAGE_CHARS
            || !BASE64.test(data) || Buffer.from(data, 'base64').length > FRAME_LIMIT) return fail('browser_unavailable');
        return { ...page, image: { mime: 'image/jpeg', data } };
    }
    if (typeof value.text !== 'string' || value.text.length > 600 || !validElements(value.elements)) return fail('browser_unavailable');
    return { ...page, text: value.text,
        elements: value.elements.map(({ ref, kind, label }) => ({ ref, kind, label })) };
}

// This runs on a single page with site scripts disabled. User-entered control values, frames,
// hidden text, HTML and query strings are outside this projection. With `collect`, it also
// lists up to 16 same-origin links and GET text fields. Their hrefs and form fields stay in the
// sidecar; only the kind and visible label leave it.
function describeDocument ({ expected, collect, sensitive, sentinel }) {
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
    const result = { title: clean(document.title, 120), text: clean(text.join(' '), 600) };
    if (!collect) return result;

    function label (value) {
        return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ')
            .replace(/\s+/gu, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/u, '').trim();
    }
    function shown (node) {
        if (node.closest('[hidden],[inert],[aria-hidden="true"],template,noscript')) return false;
        const style = getComputedStyle(node);
        return style.visibility === 'visible' && style.display !== 'none' && node.getClientRects().length > 0;
    }
    function named (node) {
        const ids = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/u).filter(Boolean);
        return node.getAttribute('aria-label')
            || ids.map(id => document.getElementById(id)?.textContent ?? '').join(' ');
    }
    const risky = new RegExp(sensitive, 'iu');
    const words = value => String(value ?? '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase();
    const page = location.href.split('#')[0];
    const elements = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('a[href], input, textarea');
    for (let i = 0; i < nodes.length && i < 2000 && elements.length < 16; i++) {
        const node = nodes[i];
        if (!shown(node)) continue;
        if (node instanceof HTMLAnchorElement) {
            const raw = node.getAttribute('href').trim();
            if (!raw || raw.startsWith('#') || /^javascript:/iu.test(raw) || node.hasAttribute('download')) continue;
            let url;
            try { url = new URL(node.href); } catch { continue; }
            if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin) continue;
            const fragment = url.hash !== '';
            url.hash = '';
            if (fragment && url.href === page) continue;
            const image = node.querySelector('img[alt]')?.getAttribute('alt');
            const name = label(named(node) || node.innerText || image || node.getAttribute('title'));
            if (!name || seen.has(url.href + '\n' + name)) continue;
            seen.add(url.href + '\n' + name);
            elements.push({ kind: 'link', label: name, href: url.href });
            continue;
        }
        const type = node.getAttribute('type')?.trim().toLowerCase();
        const field = node instanceof HTMLTextAreaElement
            || (node instanceof HTMLInputElement && (!type || type === 'text' || type === 'search'));
        const form = node.form;
        if (!field || node.disabled || node.readOnly || !node.name || !form) continue;
        const controls = Array.from(form.elements);
        // Enter submits as the form's default button would: its formmethod/formaction win.
        const submitter = controls.find(control => (control instanceof HTMLButtonElement || control instanceof HTMLInputElement)
            && ['submit', 'image'].includes(control.type));
        const method = submitter?.hasAttribute('formmethod') ? submitter.formMethod : form.method;
        let target;
        try { target = new URL(submitter?.hasAttribute('formaction') ? submitter.formAction : form.action); } catch { continue; }
        if (method !== 'get' || !['http:', 'https:'].includes(target.protocol) || target.origin !== location.origin
            || controls.some(control => control instanceof HTMLInputElement && control.type === 'password')) continue;
        const labels = Array.from(node.labels ?? [], item => item.textContent).join(' ');
        const name = label(named(node) || labels || node.getAttribute('placeholder') || node.getAttribute('title'));
        const hints = [name, labels, node.getAttribute('aria-label'), node.getAttribute('placeholder'), node.name, node.id,
            node.getAttribute('autocomplete'), node.getAttribute('title')].map(words).join(' ');
        if (!name || risky.test(hints)) continue;
        // Read the GET form data set with a one-off marker in this field, then restore the field.
        const before = node.value;
        let fields;
        try {
            node.value = sentinel;
            let data;
            try { data = submitter && !submitter.disabled ? new FormData(form, submitter) : new FormData(form); }
            catch { data = new FormData(form); }
            fields = Array.from(data).filter(([, value]) => typeof value === 'string');
        } finally { node.value = before; }
        const slots = fields.flatMap(([key, value], index) => (value === sentinel ? [{ key, index }] : []));
        if (slots.length !== 1 || slots[0].key !== node.name) continue;
        target.search = '';
        target.hash = '';
        elements.push({ kind: 'text_input', label: name, action: target.href, fields, slot: slots[0].index, maxLength: node.maxLength });
    }
    return { ...result, elements };
}

/** Keep each in-page element description private and assign this handle's refs e1..e16. */
function retainElements (list) {
    const retained = new Map();
    if (!Array.isArray(list)) return null;
    for (const item of list.slice(0, ELEMENT_LIMIT)) {
        const label = typeof item?.label === 'string' ? item.label : '';
        if (!label || label.length > 80 || UNSAFE_TEXT.test(label) || label !== label.replace(/\s+/gu, ' ').trim()) continue;
        const ref = 'e' + (retained.size + 1);
        if (item.kind === 'link' && typeof item.href === 'string') {
            retained.set(ref, { kind: 'link', label, href: item.href });
        } else if (item.kind === 'text_input' && typeof item.action === 'string' && Array.isArray(item.fields)
            && item.fields.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(part => typeof part === 'string'))
            && Number.isInteger(item.slot) && item.slot >= 0 && item.slot < item.fields.length && Number.isInteger(item.maxLength)) {
            retained.set(ref, { kind: 'text_input', label, action: item.action, fields: item.fields, slot: item.slot, maxLength: item.maxLength });
        }
    }
    return retained;
}

function elementTarget (record, action, origin) {
    let href;
    if (action.kind === 'click_public_element') {
        if (record.kind !== 'link') return null;
        href = record.href;
    } else {
        if (record.kind !== 'text_input' || (record.maxLength >= 0 && action.text.length > record.maxLength)) return null;
        let url;
        try { url = new URL(record.action); } catch { return null; }
        // A GET submission replaces the action's query with the form data set.
        url.search = new URLSearchParams(record.fields.map(([name, value], index) => [name, index === record.slot ? action.text : value])).toString();
        url.hash = '';
        href = url.href;
    }
    const target = publicWebUrl(href);
    return target?.origin === origin ? target : null;
}

export function createPublicWebTabs (surface, { now = Date.now, makeProxy = createPublicWebProxy } = {}) {
    const tabs = new Set();
    const handles = new Map();
    const requests = new Map();
    const writers = new Set();
    let reservations = 0;

    function liveUrl (tab) {
        return tab && tab.expires > now() && !tab.page.isClosed() && tab.page.url() === tab.href ? publicWebUrl(tab.href) : null;
    }

    async function read (tab, deadline) {
        const url = liveUrl(tab);
        if (!url) return fail('browser_session_stale');
        const collect = tab.elements === null;
        const fields = await tab.page.evaluate(describeDocument, { expected: tab.href, collect,
            ...(collect && { sensitive: SENSITIVE, sentinel: randomBytes(18).toString('base64url') }) });
        if (!fields || tab.page.url() !== tab.href || tab.expires <= now() || Date.now() >= deadline) return fail('browser_session_stale');
        if (collect) {
            const retained = retainElements(fields.elements);
            if (!retained) return fail('browser_session_stale');
            // Refs belong to this handle only; the next navigation or rotation discards them.
            tab.elements = retained;
        }
        return publicWebPayload({ ok: true, observed: 'public_page', browserSessionId: tab.id,
            expiresAt: new Date(tab.expires).toISOString(), url: url.origin + url.pathname, title: fields.title, text: fields.text,
            elements: Array.from(tab.elements, ([ref, { kind, label }]) => ({ ref, kind, label })) });
    }

    async function capture (tab, deadline) {
        const url = liveUrl(tab);
        if (!url) return fail('browser_session_stale');
        const fields = await tab.page.evaluate(describeDocument, { expected: tab.href, collect: false });
        if (!fields) return fail('browser_session_stale');
        const image = await maskedViewportJpeg(tab.page);
        if (!image || image.length === 0 || image.length > FRAME_LIMIT) return fail('browser_unavailable');
        if (tab.page.url() !== tab.href || tab.expires <= now() || Date.now() >= deadline) return fail('browser_session_stale');
        return publicWebPayload({ ok: true, observed: 'public_page', browserSessionId: tab.id,
            expiresAt: new Date(tab.expires).toISOString(), url: url.origin + url.pathname, title: fields.title,
            image: { mime: 'image/jpeg', data: image.toString('base64') } }, { capture: true });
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
            const tab = { binding, page, context, href: null, id: null, expires: 0, timer: null, elements: null };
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
        if (!input || !BINDING.test(input.binding) || typeof action !== 'object' || !action) return fail('browser_invalid_request');
        const { binding, browserSessionId: previous, requestId } = input;
        if (previous !== undefined && (typeof previous !== 'string' || !ID.test(previous))) return fail('browser_invalid_request');
        const current = previous === undefined ? null : handles.get(previous);
        if (action.kind === 'read_public_page' || action.kind === 'capture_public_page') {
            if (Object.keys(action).length !== 1 || Object.keys(input).length !== 3 || !previous) return fail('browser_invalid_request');
            if (current?.binding !== binding || writers.has(binding)) return fail('browser_session_stale');
            return action.kind === 'read_public_page' ? read(current, deadline) : capture(current, deadline);
        }
        let target = null;
        let fingerprint;
        if (action.kind === 'open_public_url') {
            if (Object.keys(action).length !== 2 || !UUID.test(requestId) || Object.keys(input).length !== (previous ? 4 : 3)) return fail('browser_invalid_request');
            target = publicWebUrl(action.url);
            if (!target) return fail('browser_action_unavailable');
            fingerprint = JSON.stringify([action.kind, target.href]);
        } else if (action.kind === 'click_public_element' || action.kind === 'type_public_element') {
            const typing = action.kind === 'type_public_element';
            if (Object.keys(action).length !== (typing ? 3 : 2) || typeof action.ref !== 'string' || !REF.test(action.ref)
                || (typing && (typeof action.text !== 'string' || !CONTROL_TEXT.test(action.text)))
                || !UUID.test(requestId) || !previous || Object.keys(input).length !== 4) return fail('browser_invalid_request');
            fingerprint = JSON.stringify([action.kind, action.ref, typing ? action.text : null]);
        } else return fail('browser_invalid_request');
        for (const [key, value] of requests) if (value.expires <= now()) requests.delete(key);
        const prior = requests.get(requestId);
        if (prior) {
            if (prior.binding !== binding || prior.fingerprint !== fingerprint || prior.previous !== previous) return fail('browser_action_conflict');
            if (!prior.result) return fail('browser_action_pending');
            if (!prior.result.ok) return prior.result;
            return read(handles.get(prior.result.browserSessionId), deadline);
        }
        if (previous && (current?.binding !== binding || current.page.url() !== current.href || current.expires <= now())) return fail('browser_session_stale');
        if (writers.has(binding)) return fail('browser_action_pending');
        if (!target) {
            // Resolve the ref before anything is revoked, so a wrong ref never costs the retained tab.
            const record = current.elements?.get(action.ref);
            if (!record) return fail('browser_element_unavailable');
            target = elementTarget(record, action, publicWebUrl(current.href)?.origin);
            if (!target) return fail('browser_action_unavailable');
        }
        if (requests.size >= 128 || signal?.aborted || Date.now() >= deadline) return fail('browser_unavailable');
        const run = { binding, fingerprint, previous, expires: Infinity, result: null };
        requests.set(requestId, run);
        writers.add(binding);
        let tab;
        try {
            tab = current ?? await allocate(binding);
            // Revoke the old snapshot and its refs before navigation; a failed navigation cannot expose stale page text.
            clearTimeout(tab.timer);
            if (tab.id) handles.delete(tab.id);
            tab.id = null;
            tab.elements = null;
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
