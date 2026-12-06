/**
 * The desktop's own pages, as a legacy (playwright-core 1.62) connection sees them.
 *
 * `connectOverCDP` adopts into a connection's default context the pages of every browser context another CDP client
 * created. Code's official Playwright MCP sessions (`mcp-playwright.mjs`) hold a connection of their own, so their
 * tabs and popups appear here beside the desktop user's tabs, and the legacy surfaces (the verbs' active tab, the
 * observation and tab-session reads, the profile-builder tab cap and the dialog policy) must not take them for the
 * user's. The lane names each browser context it creates (`claimBrowserContext`, by its CDP id), and a page whose
 * browser context is one of those is the lane's. A page's context never changes, so each page's id is kept. With no
 * lane context open nothing is looked up, and where a page's id can't be read (no CDP session, a page going away) it
 * counts as the desktop's, as every page always did.
 *
 * Plain ESM with no Playwright import, so the modules that use it load where the sidecar's dependencies are absent.
 */

const laneContexts = new Set();
const contextIds = new WeakMap();

/** The Playwright MCP lane names a browser context it created; the legacy surfaces leave its pages alone. */
export function claimBrowserContext (id) {
    if (typeof id === 'string' && id) laneContexts.add(id);
}

/** The lane's context is gone. */
export function releaseBrowserContext (id) {
    laneContexts.delete(id);
}

async function contextIdOf (context, page) {
    if (contextIds.has(page)) return contextIds.get(page);
    if (typeof context?.newCDPSession !== 'function') return null;
    let session;
    try {
        session = await context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        const id = typeof targetInfo?.browserContextId === 'string' ? targetInfo.browserContextId : null;
        if (id) contextIds.set(page, id);
        return id;
    } catch {
        return null;
    } finally {
        // Not awaited: detaching from a page waits for its open dialog to close, and the dialog policy decides that.
        void session?.detach().catch(() => undefined);
    }
}

/** Those of `pages` (pages of `context`) that are the lane's. */
export async function lanePages (context, pages) {
    if (!laneContexts.size) return new Set();
    const ids = await Promise.all(pages.map(page => contextIdOf(context, page)));
    return new Set(pages.filter((page, index) => ids[index] !== null && laneContexts.has(ids[index])));
}

/** Whether one page of `context` is the lane's. */
export async function lanePage (context, page) {
    return (await lanePages(context, [page])).has(page);
}

/** The desktop user's own tabs: the open pages of the connection's first (default) context, less the lane's. */
export async function desktopTabs (browser) {
    const [context] = browser.contexts();
    const pages = (context?.pages() ?? []).filter(page => !page.isClosed());
    const lane = await lanePages(context, pages);
    return pages.filter(page => !lane.has(page));
}

/** The open pages the legacy surfaces always listed (the first context's, then the connection's own), less the lane's. */
export async function desktopPages (browser) {
    const [, ...own] = browser.contexts();
    return [...await desktopTabs(browser), ...own.flatMap(context => context.pages()).filter(page => !page.isClosed())];
}
