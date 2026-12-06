// computer-update-link.js — EZiL-authored. Code's way to Settings → Computer when the server refuses an open as
// `computer_rebase_required` (shown as `computer_update_required`): Settings → Computer says whether the update can run.

export const COMPUTER_UPDATE_LABEL = 'Open Settings → Computer';

/** Whether Code's failure `reason` is the one its opening panel answers with [Open Settings → Computer]. */
export function offersComputerSettings (reason) {
    return reason === 'computer_update_required';
}

/**
 * Open Settings → Computer in this desktop for `computer`, or bring the open Settings window to that tab: a click's
 * launch, so `../app-history.js` pushes `/app/settings?tab=computers` and Back returns to Code. Never a new browser tab
 * or a page load. That tab shows the current computer (`launchContext`), so this opens it only while that is still
 * `computer`, checked once the registry has loaded; it never switches computers, and never starts or updates one.
 * Resolves to the Settings window, or null. The registry is loaded on use (it imports the Code window's module);
 * `load` is a seam for tests.
 */
export async function openComputerSettings (ctx, computer, { load = () => import('./registry.js') } = {}) {
    const { launch, launchContext, gestureContext } = await load();
    const next = launchContext(ctx);
    if ( typeof computer?.id !== 'string' || ! computer.id || next.computer?.id !== computer.id ) return null;
    return launch('settings', { ...gestureContext(next), initialTab: 'computers' });
}
