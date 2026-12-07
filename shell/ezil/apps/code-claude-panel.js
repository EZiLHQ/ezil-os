// EZiL-authored. "Open Claude Code with EZiL": the owner's deliberate start (or renewal) of the managed Claude Code
// panel on this computer, on the EZiL AI plan. One click is one POST to the published `claudePanelIntent` route
// (app/src/app/api/shell/claude-panel-intent/route.ts), which issues a fresh owner intent through the Worker.
// Nothing here runs on a timer and nothing is retried: when the answer's `notAfter` passes, the panel's next message
// says the session ended, and the owner chooses this again. The personal route (the extension's own Anthropic
// sign-in inside the editor) is the user's; this never reads or changes it.
export const CLAUDE_PANEL_LABEL = 'Open Claude Code with EZiL';
export const CLAUDE_PANEL_SHORT = 'Claude Code with EZiL';
export const CLAUDE_PANEL_HINT = 'Runs the Claude Code panel in this editor on your EZiL AI plan. '
    + 'Your own Claude sign-in is not used or changed.';
export const CLAUDE_PANEL_TIMEOUT_MS = 30_000;
// A console-like prompt glyph: the Claude Code panel is a terminal agent in the editor.
export const CLAUDE_PANEL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7l5 5-5 5"/>'
    + '<line x1="12" y1="17" x2="19" y2="17"/></svg>';

const COPY = {
    UNAUTHORIZED: `Your EZiL sign-in has expired. Reload EZiL OS, then choose ${CLAUDE_PANEL_LABEL} again.`,
    NOT_FOUND: 'This computer was not found. Reload EZiL OS.',
    claude_panel_unsupported: 'Claude Code with EZiL is not available on this computer.',
    claude_panel_not_enabled: 'Claude Code with EZiL is not turned on yet.',
    claude_panel_model_not_offered: 'Claude Code with EZiL could not start: its models are not offered right now. Try again later.',
    claude_panel_computer_changed: 'Your computer changed while Claude Code with EZiL was starting. Try again.',
};
const FAILED = 'Claude Code with EZiL could not start. Make sure your computer is running, then try again.';
/** The telemetry site of a failed start (app/src/server/telemetry/incident-labels.ts KNOWN_SITES). */
export const CLAUDE_PANEL_SITE = 'ezil-os:apps/code#claudePanel';

const defaultTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** What the Code window says for one answer: `{ tone: 'on' | 'error', text }`. */
export function claudePanelMessage (ok, data, formatTime = defaultTime) {
    if ( ok && data?.ok === true && Number.isSafeInteger(data.notAfter) ) {
        const until = formatTime(data.notAfter);
        return { tone: 'on', text: `Claude Code with EZiL is on until ${until}. In a few seconds, open the Claude Code panel `
            + `in the editor. If it shows a sign-in screen, close it and open it again. To keep going after ${until}, `
            + `choose ${CLAUDE_PANEL_LABEL} again.` };
    }
    const code = data?.error?.code;
    return { tone: 'error', text: (typeof code === 'string' && Object.hasOwn(COPY, code)) ? COPY[code] : FAILED };
}

/**
 * The operator code for an answer that did not start the panel, or null when the notice already names a state the
 * owner can see and act on (signed out, computer gone, not available or not turned on here). Never the answer's text.
 */
export function claudePanelFailure (ok, data) {
    if ( ok && data?.ok === true && Number.isSafeInteger(data.notAfter) ) return null;
    const code = data?.error?.code;
    if ( code === 'claude_panel_model_not_offered' || code === 'claude_panel_computer_changed' ) return code;
    return (typeof code === 'string' && Object.hasOwn(COPY, code)) ? null : 'claude_panel_start_failed';
}

/** `open()` sends one request (ignored while one is pending); `notice(message)` and `busy(bool)` paint it. `report(event)`
 * receives one metadata-only telemetry event per failed start (`claudePanelFailure`); it can never change the notice. */
export function createClaudePanelAction ({ endpoint, computerId, notice, busy = () => {}, report = () => {},
    fetch: request = globalThis.fetch, formatTime = defaultTime, timeout = setTimeout, clear = clearTimeout }) {
    let disposed = false;
    let controller = null;
    const open = async () => {
        if ( disposed || controller ) return;
        const own = new AbortController();
        controller = own;
        busy(true);
        const deadline = timeout(() => own.abort(), CLAUDE_PANEL_TIMEOUT_MS);
        let message, failure;
        try {
            const response = await request(endpoint, {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: own.signal,
                headers: { 'content-type': 'application/json' }, body: JSON.stringify({ computerId }),
            });
            const data = await response.json().catch(() => null);
            message = claudePanelMessage(response.ok, data, formatTime);
            failure = claudePanelFailure(response.ok, data);
        } catch {
            message = { tone: 'error', text: FAILED };
            failure = 'claude_panel_start_failed';
        } finally {
            clear(deadline);
            if ( controller === own ) controller = null;
        }
        if ( disposed ) return;
        busy(false);
        notice(message);
        if ( failure ) {
            try { report({ eventClass: 'api_failure', site: CLAUDE_PANEL_SITE, code: failure, outcome: 'error' }); }
            catch { /* optional telemetry cannot change the notice */ }
        }
    };
    return {
        open,
        dispose () { if ( disposed ) return; disposed = true; controller?.abort(); controller = null; },
    };
}
