// computer-update-link.js — EZiL-authored. The Settings link Code offers when the server refuses an open as
// `computer_rebase_required` (shown as `computer_update_required`): Settings → Computer says whether the update can run.

export const COMPUTER_UPDATE_LABEL = 'Open Settings → Computer';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `{label, href}` for that one failure, or null. The href is built on the page's own https origin (never a URL from
 * the server's answer): `/app/settings?tab=computers`, plus `computer=<uuid>` for the computer Code opened when its id
 * is a canonical lowercase UUID (the OS page owner-checks it, app/src/app/os/page.tsx), so Settings checks that
 * computer and not the default one. Anything else falls back to the tab alone.
 */
export function computerUpdateLink ({ origin, reason, computerId } = {}) {
    if ( reason !== 'computer_update_required' || typeof origin !== 'string' ) return null;
    let base;
    try { base = new URL(origin); } catch { return null; }
    if ( base.protocol !== 'https:' || base.origin !== origin ) return null;
    const query = new URLSearchParams({ tab: 'computers' });
    if ( typeof computerId === 'string' && UUID.test(computerId) ) query.set('computer', computerId);
    return { label: COMPUTER_UPDATE_LABEL, href: new URL(`/app/settings?${query}`, base).href };
}
