/**
 * The desktop's own pages, as a legacy (playwright-core 1.62) connection sees them.
 *
 * `connectOverCDP` adopts into a connection's default context the pages of every browser context another CDP client
 * created: Code's official Playwright MCP sessions (`mcp-playwright.mjs`) hold a connection of their own, so their
 * tabs and popups appear here beside the desktop user's tabs. The legacy surfaces (the verbs' active tab, the
 * observation and tab-session reads, the profile-builder tab cap and the dialog policy) must not take them for the
 * user's. A page of the default context is another client's when its browser context is one a CDP client created:
 * `Target.getBrowserContexts` lists every such context, whichever client made it, and never the desktop's own default
 * context (nor an incognito window Chrome itself opened). A page's context never changes, so each verdict is kept.
 * Contexts this connection created itself (its disposable sessions) are contexts of their own here, listed as before.
 * Where the check can't be made (no CDP session, a page going away), a page counts as the desktop's, as it always did.
 *
 * Plain ESM with no Playwright import, so the modules that use it load where the sidecar's dependencies are absent.
 */

const verdicts = new WeakMap();

async function createdContexts (browser) {
    if (typeof browser?.newBrowserCDPSession !== 'function') return null;
    let session;
    try {
        session = await browser.newBrowserCDPSession();
        const { browserContextIds } = await session.send('Target.getBrowserContexts');
        return Array.isArray(browserContextIds) ? browserContextIds : null;
    } catch {
        return null;
    } finally {
        void session?.detach().catch(() => undefined);
    }
}

async function contextIdOf (context, page) {
    if (typeof context?.newCDPSession !== 'function') return null;
    let session;
    try {
        session = await context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        return typeof targetInfo?.browserContextId === 'string' ? targetInfo.browserContextId : null;
    } catch {
        return null;
    } finally {
        // Not awaited: detaching from a page waits for its open dialog to close, and the dialog policy decides that.
        void session?.detach().catch(() => undefined);
    }
}

/** Those of `pages` (pages of the connection's default context `context`) that another client's browser context owns. */
export async function foreignPages (browser, context, pages) {
    const unknown = pages.filter(page => !verdicts.has(page));
    if (unknown.length) {
        const created = await createdContexts(browser);
        if (created) {
            await Promise.all(unknown.map(async page => {
                const id = await contextIdOf(context, page);
                if (id) verdicts.set(page, created.includes(id));
            }));
        }
    }
    return new Set(pages.filter(page => verdicts.get(page) === true));
}

/** Whether one page of the connection's default context `context` belongs to another client's browser context. */
export async function foreignPage (browser, context, page) {
    return (await foreignPages(browser, context, [page])).has(page);
}

/** The desktop user's own tabs: the open pages of the connection's default context, less another client's. */
export async function desktopTabs (browser) {
    const [context] = browser.contexts();
    const pages = (context?.pages() ?? []).filter(page => !page.isClosed());
    const foreign = await foreignPages(browser, context, pages);
    return pages.filter(page => !foreign.has(page));
}

/** The open pages the legacy surfaces always listed (the default context's first, then this connection's own), less another client's. */
export async function desktopPages (browser) {
    const [, ...own] = browser.contexts();
    return [...await desktopTabs(browser), ...own.flatMap(context => context.pages()).filter(page => !page.isClosed())];
}
