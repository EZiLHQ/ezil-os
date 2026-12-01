/**
 * Profile Builder's browser readiness probe: one closed answer about the desktop Chrome's CDP link, never page content.
 *
 * The probe connects (bounded) to the Chrome that is already running. It opens no page, context or tab, reads no page,
 * and never starts Chrome. A sidecar that warmed up before Chrome did stays disconnected until something connects, so
 * `isConnected()` alone could report "not ready" forever; this is the bounded connect that answers truthfully.
 */

export const READINESS_KIND = 'check_browser_readiness';
/** The Worker holds the desktop's lifecycle queue while this answers, so a probe stays short; a pending connect continues. */
export const READINESS_CONNECT_MS = 750;
const BINDING = /^[0-9a-f]{64}$/;

const READY = Object.freeze({ ok: true, observed: 'browser_ready' });
const NOT_READY = Object.freeze({ ok: false, error: 'browser_not_ready' });

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The Worker's forwarded body exactly: the receiver's binding and the fixed action, nothing else. */
export function isReadinessProbe (input) {
    return plain(input) && Object.keys(input).length === 2 && typeof input.binding === 'string' && BINDING.test(input.binding)
        && plain(input.action) && Object.keys(input.action).length === 1 && input.action.kind === READINESS_KIND;
}

/** Built from closed fields only: whatever the probe returned, nothing else leaves. */
export function readinessPayload (value) {
    return value?.ok === true && value.observed === 'browser_ready' ? READY : NOT_READY;
}

export async function probeBrowserReadiness (surface, timeoutMs = READINESS_CONNECT_MS) {
    let timer;
    const expired = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
        const connected = Promise.resolve().then(() => surface.connect()).then(() => surface.isConnected() === true, () => false);
        return await Promise.race([connected, expired]) ? READY : NOT_READY;
    } finally {
        clearTimeout(timer);
    }
}
