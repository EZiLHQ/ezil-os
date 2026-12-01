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
const CAPTURE_QUALITIES = [36, 24, 14];
const fail = error => ({ ok: false, error });
const failureCodes = new Set(['browser_action_unavailable', 'browser_action_uncertain', 'browser_action_pending',
    'browser_action_conflict', 'browser_element_unavailable', 'browser_page_unavailable', 'browser_session_stale',
    'browser_unavailable', 'browser_invalid_request']);
export const PUBLIC_WEB_ACTIONS = Object.freeze(['open_public_url', 'read_public_page', 'click_public_element',
    'type_public_element', 'capture_public_page']);
const CANDIDATE_LIMIT = 64;
const FIELD_ENTRY_LIMIT = 64;
const FIELD_CHAR_LIMIT = 2048;
// Whole words from the shared desktop-tab rule plus the contract's contact and credential terms.
const HINT_WORDS = new RegExp('(?:^|[^\\p{L}\\p{N}])(?:' + SENSITIVE_FIELD_TERMS
    + '|e[\\s_-]?mail|mobile|one[\\s_-]?time|log[\\s_-]?(?:in|on)|user[\\s_-]?name)(?=$|[^\\p{L}\\p{N}])', 'iu');
// Joined names such as cardnumber, useremail, newpassword or passwd: these count anywhere inside a word.
const HINT_INSIDE = /pass|pwd|mail|phone|card|cvc|cvv|csc|otp|token|secret|ssn|login|logon|signin|user/u;
// Short terms that also occur inside ordinary words (hotel, accessories, shipping) count only at a word start.
const HINT_START = /^(?:tel|cc|pin)/u;

/** Whether a text field's name, id, label, placeholder, title or autocomplete suggests private data. */
export function sensitiveField (hints, autocomplete = '') {
    const tokens = (typeof autocomplete === 'string' ? autocomplete : '').toLowerCase().split(/\s+/u).filter(Boolean);
    if (tokens.some(token => token.startsWith('cc-') || token.endsWith('password') || token === 'one-time-code'
        || token === 'email' || token.startsWith('tel') || token === 'username' || token === 'webauthn')) return true;
    return [...hints, autocomplete].some(value => {
        const text = (typeof value === 'string' ? value : '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase();
        return HINT_WORDS.test(text)
            || text.split(/[^\p{L}\p{N}]+/u).some(word => word !== '' && (HINT_INSIDE.test(word) || HINT_START.test(word)));
    });
}

function cleanLabel (value) {
    return (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ')
        .replace(/\s+/gu, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/u, '').trim();
}

function firstLabel (values) {
    for (const value of Array.isArray(values) ? values : []) {
        const label = cleanLabel(value);
        if (label) return label;
    }
    return '';
}

/**
 * The sidecar's own eligibility decision for one raw in-page candidate on the page at `pageHref`. The page only
 * reports DOM facts; this decides. A link: same-origin public http(s), not script, fragment-only or download, with a
 * label. A text field: a named, enabled, editable text/search input or textarea in a same-origin GET form without a
 * password field, no sensitive hint, and a bounded form data set in which `sentinel` marks exactly this field.
 */
export function publicElement (candidate, pageHref, sentinel) {
    let page;
    try { page = new URL(pageHref); } catch { return null; }
    if (!candidate || typeof candidate !== 'object') return null;
    if (candidate.kind === 'link') {
        const raw = typeof candidate.rawHref === 'string' ? candidate.rawHref.trim() : '';
        if (!raw || raw.startsWith('#') || /^javascript:/iu.test(raw) || candidate.download !== false) return null;
        const url = publicWebUrl(candidate.href);
        if (!url || url.origin !== page.origin) return null;
        const fragment = url.hash !== '';
        url.hash = '';
        page.hash = '';
        if (fragment && url.href === page.href) return null;
        const label = firstLabel(candidate.names);
        return label ? { kind: 'link', label, href: url.href } : null;
    }
    const { fields } = candidate;
    const type = typeof candidate.type === 'string' ? candidate.type.trim().toLowerCase() : candidate.type;
    if (candidate.kind !== 'text_input' || !(candidate.tag === 'textarea' || (candidate.tag === 'input' && [null, '', 'text', 'search'].includes(type)))
        || candidate.disabled !== false || candidate.readOnly !== false || typeof candidate.name !== 'string' || !candidate.name
        || candidate.method !== 'get' || candidate.hasPassword !== false || !Number.isInteger(candidate.maxLength)
        || typeof sentinel !== 'string' || !sentinel || !Array.isArray(fields) || fields.length > FIELD_ENTRY_LIMIT
        || !fields.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(part => typeof part === 'string'))) return null;
    let target;
    try { target = new URL(candidate.action); } catch { return null; }
    if (!['http:', 'https:'].includes(target.protocol) || target.origin !== page.origin) return null;
    const slots = fields.flatMap(([, value], index) => (value === sentinel ? [index] : []));
    if (slots.length !== 1 || fields[slots[0]][0] !== candidate.name) return null;
    const size = fields.reduce((sum, [name, value], index) => sum + name.length + (index === slots[0] ? 0 : value.length), 0);
    if (size > FIELD_CHAR_LIMIT) return null;
    const label = firstLabel([candidate.ariaLabel, candidate.labelledBy, candidate.labels, candidate.placeholder, candidate.title]);
    if (!label || sensitiveField([label, candidate.ariaLabel, candidate.labelledBy, candidate.labels, candidate.placeholder,
        candidate.title, candidate.name, candidate.id], candidate.autocomplete)) return null;
    target.search = '';
    target.hash = '';
    return { kind: 'text_input', label, action: target.href, fields: fields.map(([name, value]) => [name, value]),
        slot: slots[0], maxLength: candidate.maxLength };
}

/** Up to 16 eligible elements in document order, links deduplicated by href and label. */
export function publicElements (candidates, pageHref, sentinel) {
    if (!Array.isArray(candidates)) return null;
    const elements = [];
    const seen = new Set();
    for (const candidate of candidates.slice(0, CANDIDATE_LIMIT)) {
        if (elements.length >= ELEMENT_LIMIT) break;
        const element = publicElement(candidate, pageHref, sentinel);
        if (!element) continue;
        if (element.kind === 'link') {
            if (seen.has(element.href + '\n' + element.label)) continue;
            seen.add(element.href + '\n' + element.label);
        }
        elements.push(element);
    }
    return elements;
}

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
// reports raw facts about up to 64 visible same-origin links and text fields for publicElement
// to decide on. Hrefs and form fields stay in the sidecar; only the kind and label leave it.
function describeDocument ({ expected, collect, sentinel }) {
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

    // Read through the prototypes: a control named elements, action or method cannot shadow them (DOM clobbering).
    const getter = (proto, key) => Object.getOwnPropertyDescriptor(proto, key).get;
    const formElements = getter(HTMLFormElement.prototype, 'elements');
    const formAction = getter(HTMLFormElement.prototype, 'action');
    const formMethod = getter(HTMLFormElement.prototype, 'method');
    const own = (node, key) => getter(node instanceof HTMLButtonElement ? HTMLButtonElement.prototype : HTMLInputElement.prototype, key).call(node);
    const attribute = (node, key) => Element.prototype.getAttribute.call(node, key);
    const bounded = value => (typeof value === 'string' ? value.slice(0, 2048) : null);
    function shown (node) {
        if (node.closest('[hidden],[inert],[aria-hidden="true"],template,noscript')) return false;
        const style = getComputedStyle(node);
        return style.visibility === 'visible' && style.display !== 'none' && node.getClientRects().length > 0;
    }
    function labelledBy (node) {
        return (attribute(node, 'aria-labelledby') ?? '').split(/\s+/u).filter(Boolean).slice(0, 8)
            .map(id => Document.prototype.getElementById.call(document, id)?.textContent ?? '').join(' ');
    }
    const candidates = [];
    const nodes = Document.prototype.querySelectorAll.call(document, 'a[href], input, textarea');
    for (let i = 0; i < nodes.length && i < 2000 && candidates.length < 64; i++) {
        const node = nodes[i];
        if (!shown(node)) continue;
        if (node instanceof HTMLAnchorElement) {
            // Only a budget filter: publicElement makes the decision.
            let origin = null;
            try { origin = new URL(node.href).origin; } catch { /* not a link target */ }
            if (origin !== location.origin) continue;
            candidates.push({ kind: 'link', href: bounded(node.href), rawHref: bounded(attribute(node, 'href')),
                download: node.hasAttribute('download'), names: [attribute(node, 'aria-label'), labelledBy(node), node.innerText,
                    node.querySelector('img[alt]')?.getAttribute('alt'), attribute(node, 'title')].map(bounded) });
            continue;
        }
        const form = node.form;
        if (!form || !(node instanceof HTMLTextAreaElement || ['text', 'search'].includes(node.type))) continue;
        const controls = Array.prototype.slice.call(formElements.call(form));
        // Enter submits as the form's default button would: its formmethod/formaction win.
        const submitter = controls.find(control => (control instanceof HTMLButtonElement || control instanceof HTMLInputElement)
            && ['submit', 'image'].includes(control.type));
        const method = submitter?.hasAttribute('formmethod') ? own(submitter, 'formMethod') : formMethod.call(form);
        const action = submitter?.hasAttribute('formaction') ? own(submitter, 'formAction') : formAction.call(form);
        // Read the GET form data set with a one-off marker in this field, then restore the field.
        const before = node.value;
        let fields = null;
        try {
            node.value = sentinel;
            let data;
            try { data = submitter && !submitter.disabled ? new FormData(form, submitter) : new FormData(form); }
            catch { data = new FormData(form); }
            const entries = [];
            let chars = 0;
            for (const [key, value] of data) {
                if (typeof value !== 'string') continue;
                entries.push([key, value]);
                chars += key.length + (value === sentinel ? 0 : value.length);
                if (entries.length > 64 || chars > 2048) break;
            }
            if (entries.length <= 64 && chars <= 2048) fields = entries;
        } finally { node.value = before; }
        candidates.push({ kind: 'text_input', tag: node instanceof HTMLTextAreaElement ? 'textarea' : 'input',
            type: bounded(attribute(node, 'type')), disabled: node.disabled, readOnly: node.readOnly, name: bounded(node.name),
            id: bounded(node.id), ariaLabel: bounded(attribute(node, 'aria-label')), labelledBy: bounded(labelledBy(node)),
            labels: bounded(Array.from(node.labels ?? [], item => item.textContent).join(' ')),
            placeholder: bounded(attribute(node, 'placeholder')), title: bounded(attribute(node, 'title')),
            autocomplete: bounded(attribute(node, 'autocomplete')), method: bounded(method), action: bounded(action),
            hasPassword: controls.some(control => control instanceof HTMLInputElement && control.type === 'password'),
            fields, maxLength: node.maxLength });
    }
    return { ...result, candidates };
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
        const id = tab.id;
        const collect = tab.elements === null;
        const sentinel = randomBytes(18).toString('base64url');
        const fields = await tab.page.evaluate(describeDocument, { expected: tab.href, collect, ...(collect && { sentinel }) });
        if (!fields || tab.id !== id || tab.page.url() !== tab.href || tab.expires <= now() || Date.now() >= deadline) return fail('browser_session_stale');
        if (collect) {
            const elements = publicElements(fields.candidates, tab.href, sentinel);
            if (!elements) return fail('browser_session_stale');
            // Refs belong to this handle only; the next navigation or rotation discards them.
            tab.elements = new Map(elements.map((element, index) => ['e' + (index + 1), element]));
        }
        return publicWebPayload({ ok: true, observed: 'public_page', browserSessionId: tab.id,
            expiresAt: new Date(tab.expires).toISOString(), url: url.origin + url.pathname, title: fields.title, text: fields.text,
            elements: Array.from(tab.elements, ([ref, { kind, label }]) => ({ ref, kind, label })) });
    }

    async function capture (tab, deadline) {
        const url = liveUrl(tab);
        if (!url) return fail('browser_session_stale');
        // The handle this capture was asked for; a navigation that starts meanwhile revokes or rotates it.
        const id = tab.id;
        const fields = await tab.page.evaluate(describeDocument, { expected: tab.href, collect: false });
        if (!fields || tab.id !== id) return fail('browser_session_stale');
        // A dense page (a 1280x720 encyclopedia article is ~77 KB at 36) steps the quality down until it fits.
        let image = null;
        for (const quality of CAPTURE_QUALITIES) {
            image = await maskedViewportJpeg(tab.page, quality);
            if (tab.id !== id || tab.page.url() !== tab.href || tab.expires <= now() || Date.now() >= deadline) return fail('browser_session_stale');
            if (!image || image.length === 0 || image.length <= FRAME_LIMIT) break;
        }
        if (!image || image.length === 0 || image.length > FRAME_LIMIT) return fail('browser_unavailable');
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
