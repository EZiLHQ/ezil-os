// Install state is read from the signed-in user's app records. The shell keeps
// the most recent response in memory so the store and dock paint the same list.
import session from '../session.js';
import trpc from '../ui/Settings/trpc.js';

const snapshots = new Map();
const requests = new Map();

export function appRecords (computerId) {
    return snapshots.get(computerId) ?? [];
}

export function hasAppRecords (computerId) {
    return snapshots.has(computerId);
}

export async function appRequest (operation, input) {
    const read = operation === 'catalog' || operation === 'status';
    const send = () => trpc[read ? 'query' : 'mutate'](`apps.${operation}`, input);
    let res = await send();
    if (!read && !res.ok && ['runtime_not_running', 'apps_workspace_not_ready'].includes(res.message)) {
        const boot = await session.openDesktop(input.computerId);
        if (!boot.ok) throw new Error(boot.reason || boot.errorCode);
        res = await send();
    }
    if (!res.ok) throw new Error(res.message || res.code);
    return res.data;
}

export async function refreshAppRecords (computerId) {
    if (!computerId) return;
    const request = Symbol();
    requests.set(computerId, request);
    let records;
    try {
        records = await appRequest('status', { computerId });
    } catch (err) {
        if (requests.get(computerId) === request) throw err;
        return;
    }
    if (requests.get(computerId) !== request) return;
    snapshots.set(computerId, records);
    window.dispatchEvent(new CustomEvent('ezil:app-records', { detail: { computerId } }));
}

export function storeAppKey (id) {
    return `installed-${id}`;
}

export function appErrorMessage (error) {
    const message = error?.message ?? String(error);
    const reasons = {
        apps_unsupported_provider: 'This computer’s provider does not support app installations.',
        apps_checksum_mismatch: 'The download did not match its published checksum. The app was refused.',
        apps_uninstall_first: 'Uninstall the current version before installing a different release.',
        apps_operation_in_progress: 'Another change is in progress. Check the app’s status before trying again.',
        apps_download_failed: 'The computer could not download the app from its publisher.',
        apps_preview_port_in_use: 'Another server is using the Preview port on this computer.',
        apps_result_unknown: 'The computer has not confirmed the result yet. Check the app’s status in Your apps.',
        apps_storage_unavailable: 'Storage for installed apps is unavailable. Try again later.',
    };
    return Object.hasOwn(reasons, message) ? `${reasons[message]} (${message})` : message;
}
