// EZiL-authored. The EZiL Browser app's tools: the shared `ezil-browser-tools/1` list and calls
// (app/src/server/browser-tools/contract.js) on this computer, through the published `browserTools` route
// (app/src/app/api/shell/browser-tools/route.ts). The browser sends only the computer, the tool and its arguments; the
// server derives the binding from the signed EZiL ID login, the owner, the computer and its live placement. Every call
// runs in a disposable browser context on the computer's own Chrome, in the same session service Code's built-in
// Browser tools use, never in this Browser's profile or tabs. Nothing runs on a timer: one click is one call.
export const BROWSER_TOOLS_LABEL = 'Browser tools';
export const BROWSER_TOOLS_CONTRACT = 'ezil-browser-tools/1';
export const BROWSER_TOOLS_TIMEOUT_MS = 30_000;
// A call cut short in transit is asked again under the same request ID, which returns the computer's recorded
// result (or `request_pending`), so it is never repeated as a new action.
const ATTEMPTS = 3;
const RETRY_MS = 1_000;
const RETRYABLE = new Set(['browser_unavailable', 'request_pending']);
// A wrench: tools for the browser on this computer.
export const BROWSER_TOOLS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3'
    + ' 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-2.4z"/></svg>';

const COPY = {
    UNAUTHORIZED: 'Your EZiL sign-in has expired. Reload EZiL OS.',
    IDENTITY_REFRESH_REQUIRED: 'Sign in to EZiL again to use Browser tools on this computer.',
    NOT_FOUND: 'This computer was not found. Reload EZiL OS.',
    browser_tools_not_enabled: 'Browser tools are not turned on.',
    browser_tools_unavailable: 'Browser tools are not available on this computer right now. Make sure it is running.',
    destination_denied: 'That address is not an approved test address.',
    browser_session_stale: 'That Browser tools session has ended. Launch a new one.',
    browser_busy: 'A Browser tools session is already open. End it first.',
    navigation_timeout: 'The page took too long to load.',
    target_closed: 'The page was closed.',
};
const FAILED = "That didn't work. Make sure your computer is running, then try again.";

/** The sentence for a refusal or a failed result. Server text is never shown. */
export function browserToolsFailure (code) {
    return typeof code === 'string' && Object.hasOwn(COPY, code) ? COPY[code] : FAILED;
}

/** `list()` and `call(name, args)` against the published route; `dispose()` cancels and silences everything. */
export function createBrowserTools ({ endpoint, computerId, fetch: request = globalThis.fetch,
    uuid = () => globalThis.crypto.randomUUID(), wait = (ms) => new Promise((done) => setTimeout(done, ms)),
    timeout = setTimeout, clear = clearTimeout }) {
    let disposed = false;
    const controllers = new Set();
    async function post (body) {
        const own = new AbortController();
        controllers.add(own);
        const deadline = timeout(() => own.abort(), BROWSER_TOOLS_TIMEOUT_MS);
        try {
            const response = await request(endpoint, {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: own.signal,
                headers: { 'content-type': 'application/json' }, body: JSON.stringify({ computerId, ...body }),
            });
            return { ok: response.ok, data: await response.json().catch(() => null) };
        } catch {
            return { ok: false, data: null, transport: true };
        } finally {
            clear(deadline);
            controllers.delete(own);
        }
    }
    return {
        /** The tool names this computer offers now: `{ ok: true, tools }` or `{ ok: false, text }`; null once disposed. */
        async list () {
            if ( disposed ) return null;
            const { ok, data } = await post({ method: 'tools/list' });
            if ( disposed ) return null;
            if ( ok && data?.contract === BROWSER_TOOLS_CONTRACT && Array.isArray(data.tools) ) {
                return { ok: true, tools: data.tools.map((tool) => tool?.name).filter((name) => typeof name === 'string') };
            }
            return { ok: false, text: browserToolsFailure(data?.error?.code) };
        },
        /** One call: `{ ok, result }` with the receipt, or `{ ok: false, text }`; null once disposed. */
        async call (name, args) {
            const requestId = uuid();
            for ( let attempt = 1; ; attempt++ ) {
                if ( disposed ) return null;
                const { ok, data, transport } = await post({ method: 'tools/call', requestId, name, arguments: args });
                if ( disposed ) return null;
                const result = ok ? data?.result : null;
                const again = transport || (result?.ok === false && result.retryable === true && RETRYABLE.has(result.error));
                if ( again && attempt < ATTEMPTS ) { await wait(RETRY_MS); continue; }
                if ( ! ok ) return { ok: false, text: browserToolsFailure(data?.error?.code) };
                if ( ! result || typeof result.ok !== 'boolean' ) return { ok: false, text: FAILED };
                return result.ok ? { ok: true, result } : { ok: false, result, text: browserToolsFailure(result.error) };
            }
        },
        dispose () {
            if ( disposed ) return;
            disposed = true;
            for ( const controller of controllers ) controller.abort();
            controllers.clear();
        },
    };
}

// [tool, label, needs: 'session' (only with a live handle), 'none' (only without one) or 'any'].
const BUTTONS = [
    ['browser_launch', 'Launch', 'none'], ['browser_open_url', 'Open once', 'any'], ['browser_navigate', 'Go', 'session'],
    ['browser_snapshot', 'Read page', 'session'], ['browser_close', 'End session', 'session'],
];

/**
 * The Browser window's tools panel, inside `container`: an address, one button per offered tool, the page's controls
 * after a read (each a Click button), and one status line. `toggle()` shows or hides it; the first show lists the tools.
 */
export function mountBrowserToolsPanel (container, tools, { document: doc = globalThis.document } = {}) {
    const el = (tag, className, text) => {
        const node = doc.createElement(tag);
        if ( className ) node.className = className;
        if ( text !== undefined ) node.textContent = text;
        return node;
    };
    const panel = el('section', 'ezil-browser-tools');
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', BROWSER_TOOLS_LABEL);
    const head = el('div', 'ezil-browser-tools-head');
    const hide = el('button', 'ezil-browser-tools-hide', 'Hide');
    hide.type = 'button';
    head.append(el('span', 'ezil-browser-tools-title', BROWSER_TOOLS_LABEL), hide);
    const note = el('p', 'ezil-browser-tools-note',
        'A separate browser on this computer, with none of your sign-ins or tabs. Approved test addresses only.');
    const address = el('input', 'ezil-browser-tools-url');
    address.type = 'url';
    address.placeholder = 'https://universe-staging.ezil.work/…';
    address.setAttribute('aria-label', 'Test address');
    const actions = el('div', 'ezil-browser-tools-actions');
    const status = el('p', 'ezil-browser-tools-status');
    status.setAttribute('role', 'status');
    const controls = el('ul', 'ezil-browser-tools-elements');
    panel.append(head, note, address, actions, status, controls);
    container.appendChild(panel);

    let listed = false;
    let busy = false;
    let closed = false;
    // The one session handle this panel holds. Launch is offered only without one, so a handle is never overwritten
    // (the computer's app lane also holds at most one session and answers a second launch browser_busy).
    let sessionId = null;
    const buttons = new Map();
    const paint = () => {
        for ( const [tool, button] of buttons ) {
            const needs = BUTTONS.find(([name]) => name === tool)[2];
            button.disabled = busy || (needs === 'session' && ! sessionId) || (needs === 'none' && Boolean(sessionId));
        }
        for ( const button of controls.querySelectorAll('button') ) button.disabled = busy || ! sessionId;
    };
    const say = (text, tone = 'info') => { status.textContent = text; status.dataset.tone = tone; };
    const showControls = (elements = []) => {
        controls.replaceChildren();
        for ( const element of elements ) {
            const item = el('li');
            if ( element.kind === 'text_input' ) item.append(el('span', 'ezil-browser-tools-field', `Field: ${element.label}`));
            else {
                const click = el('button', 'ezil-browser-tools-click', `Click “${element.label}”`);
                click.type = 'button';
                click.dataset.tool = 'browser_click';
                click.dataset.kind = element.kind;
                click.addEventListener('click', () => { void run('browser_click', { sessionId, ref: element.ref }); });
                item.append(click);
            }
            controls.append(item);
        }
    };

    async function run (tool, args) {
        if ( busy || closed || (tool === 'browser_launch' && sessionId) ) return;
        busy = true;
        paint();
        say('Working…');
        const answer = await tools.call(tool, args);
        busy = false;
        if ( answer === null || closed ) return;
        if ( ! answer.ok ) {
            if ( answer.result?.error === 'browser_session_stale' ) { sessionId = null; showControls(); }
            say(answer.text, 'error');
        } else {
            const { result } = answer;
            if ( tool === 'browser_launch' || tool === 'browser_navigate' ) {
                sessionId = result.sessionId;
                showControls();
                say(`${result.title || 'Untitled'} · ${result.finalUrl}`);
            } else if ( tool === 'browser_open_url' ) {
                say(`Opened ${result.title || 'Untitled'} · ${result.finalUrl}`);
            } else if ( tool === 'browser_snapshot' ) {
                showControls(result.elements);
                say(`${result.title || 'Untitled'} · ${result.elements.length} controls`);
            } else if ( tool === 'browser_click' ) {
                showControls();
                say(`Clicked. ${result.title || 'Untitled'} · Read the page again to see its controls.`);
            } else if ( tool === 'browser_close' ) {
                sessionId = null;
                showControls();
                say('Session ended.');
            }
        }
        paint();
    }

    async function list () {
        say('Checking this computer…');
        const answer = await tools.list();
        if ( answer === null ) return;
        if ( ! answer.ok ) { say(answer.text, 'error'); return; }
        listed = true;
        for ( const [tool, label] of BUTTONS ) {
            if ( ! answer.tools.includes(tool) ) continue;
            const button = el('button', 'ezil-browser-tools-action', label);
            button.type = 'button';
            button.dataset.tool = tool;
            button.addEventListener('click', () => {
                const url = address.value.trim();
                if ( tool === 'browser_launch' || tool === 'browser_open_url' ) void run(tool, { url });
                else if ( tool === 'browser_navigate' ) void run(tool, { sessionId, url });
                else void run(tool, { sessionId });
            });
            buttons.set(tool, button);
            actions.append(button);
        }
        say('Enter an approved test address, then Launch.');
        paint();
    }

    hide.addEventListener('click', () => { panel.hidden = true; });
    return {
        panel,
        toggle () {
            panel.hidden = ! panel.hidden;
            if ( ! panel.hidden && ! listed ) void list();
        },
        /**
         * The window is closing: the panel goes, and a session it still holds is ended with its own handle (one
         * browser_close, nothing else). If that cannot reach the computer, the session ends there on its own after
         * 5 idle minutes (15 at most). Resolves once the close has been answered or given up.
         */
        async dispose () {
            if ( closed ) return;
            closed = true;
            panel.remove();
            const held = sessionId;
            sessionId = null;
            if ( held ) await tools.call('browser_close', { sessionId: held }).catch(() => null);
            tools.dispose();
        },
    };
}
