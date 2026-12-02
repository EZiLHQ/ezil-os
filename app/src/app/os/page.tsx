import Link from 'next/link';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { env } from '@/env';
import { bootPayloadScript, buildShellBootPayload } from '@/server/shell/boot-payload';
import { shellFeaturesFor } from '@/server/shell/features';
import { Routes, computerViewerRoute, getReturnUrlQueryParam, returnUrlFor, shellAppRoute } from '@/utils/constants';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { AssignmentSignInNotice } from '../assignment/work-return/sign-in-notice';
import { embeddedCodeAttempt } from '@/utils/assignment-work-auth';
import { BootWatchdog } from './boot-watchdog';
import { HydrationSignal } from './hydration-signal';

/**
 * `/os` — the host page for the EZiL OS shell.
 *
 * It renders a document, not an application. Everything a user sees after the
 * first paint is drawn by `public/os/bundle.min.js` (built from `shell/` — a
 * fork of Puter's GUI, see ATTRIBUTIONS.md); this file's entire job is to put
 * that bundle on screen fast and hand it a boot payload so it never has to ask
 * the server who the user is.
 *
 * ── The budget, and what it actually costs ──────────────────────────────────
 * The rule that keeps it bounded is that this page NEVER AWAITS THE CONTAINER.
 * A cold desktop boot is ~22s (docs/PLATFORM-NOTES.md §11), so any page that
 * waits for `cloudflareGuacamole.previewUrl` before its first byte is a page
 * with a 22-second TTFB. This page calls only:
 *
 *   - `computer.getOrCreateDefault` — one indexed read for a returning user;
 *   - `cloudflareGuacamole.isConfigured` — a pure environment-variable read,
 *     no network at all;
 *
 * concurrently with each other (they cannot start before the session lookup —
 * both need the resolved user), so the wall clock is one Supabase auth round
 * trip plus one database round trip, not three in series. Booting the desktop
 * is the shell's job, over `POST /api/shell/desktop`, after the page is
 * already on screen.
 *
 * 🔴 MEASURED, `next start` on the dev host, median of 8 warm loads, an aim of
 * <200ms: TTFB 414ms; desktop + taskbar + window on screen at 488ms. The two
 * remaining terms are both pure network and both irreducible in this file:
 * `supabase.auth.getUser()` is 154ms and the computer lookup is 240ms against
 * a Supabase instance a long way from this host (a bare `select 1` on the same
 * pool is 120ms). 154 + 240 accounts for 394ms of the 414ms.
 *
 * So <200ms is NOT reachable here by rearranging awaits — the arithmetic is
 * out of room. It needs one of: local JWT verification instead of the Auth
 * round trip (this project already issues ES256 tokens, so
 * `supabase.auth.getClaims()` would verify in-process — a change to the app's
 * revocation semantics, not to this page); a cached/co-located database; or an
 * app deployed in the database's region, where that 240ms is single digits.
 * Do not claim the target is met until one of those has been measured.
 *
 * ── Three known costs, all deliberate ───────────────────────────────────────
 * 1. This page inherits the root layout (`src/app/layout.tsx`), so React and
 *    `TRPCReactProvider` are still shipped and hydrated even though this page
 *    has no UI of its own. That is what makes the hydration handshake below
 *    necessary. Removing them means giving `/os` its own root layout, which in
 *    Next's App Router requires moving EVERY route into route groups — a
 *    change that touches `/computers`, which has to keep
 *    working as the fallback. It is the right follow-up, but not a change to
 *    make in the same breath as landing the shell.
 * 2. 🔴 React hydrates this document, and until it has, the shell may not
 *    touch `<body>` or `#ezil-os-root`. See the mount point below and
 *    `hydration-signal.tsx`. This is not a style preference: getting it wrong
 *    produced a permanently blank page on 4 of 5 loads under load.
 * 3. 🔴 `<script src>` tags rendered by React execute on a real document load,
 *    but NOT when React inserts them during a client-side navigation. So the
 *    entry point into `/os` must be a full page load, never a `<Link>`
 *    prefetch-and-swap and never a server action's `redirect()` (which the
 *    App Router performs as a client-side navigation — this is what broke
 *    `/login?returnUrl=%2Fos`; see docs/PLATFORM-NOTES.md §17).
 *
 *    That constraint is now enforced in two independent places, because one
 *    of them is a convention and conventions do not survive contact with a
 *    new contributor:
 *      - the SENDERS use document loads. `login/actions.ts` returns the
 *        destination instead of redirecting to it and the form navigates with
 *        `window.location.assign`; `/auth/callback` is a route handler whose
 *        302 the browser follows itself.
 *      - the ARRIVAL checks. `<BootWatchdog>` below notices a page that was
 *        entered by a client-side navigation and has no boot payload, and
 *        reloads exactly once — and if the shell still does not appear, it
 *        SAYS SO instead of leaving the wallpaper up. A future `<Link>` here
 *        would cost one reload, not a dead page.
 */

export const metadata = {
    title: 'EZiL OS',
    description: 'Your computer, in your browser.',
};

/** Never prerender or cache: the payload is per-user and can create a row. */
export const dynamic = 'force-dynamic';

/**
 * Also the body of `/app/[appId]` (`../app/[appId]/page.tsx`), which renders
 * this same document for one app and passes its id as `params.appId`. `/os`
 * itself has no params. The id only decides where sign-in returns to; which
 * app opens is the shell's own reading of the URL (`shell/ezil/app-link.js`).
 */
export default async function Page({ params: routeParams, searchParams }: {
    params?: Promise<{ appId?: string }>;
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = await searchParams ?? {};
    const appId = (await routeParams)?.appId;
    // Built from the allowlisted id, never echoed from the request path.
    // `/app/[appId]` has already answered 404 for any other id;
    // `shellAppRoute` throws rather than build a return URL from one.
    const returnUrl = returnUrlFor(appId === undefined ? Routes.OS : shellAppRoute(appId), params);
    // The tRPC context is built here rather than reusing `src/trpc/server.ts`'s
    // `api` for one reason: this page needs the resolved user for the payload
    // AND for the auth gate, and `createTRPCContext` has already resolved it.
    // Going through `api` would mean a SECOND, independent
    // `supabase.auth.getUser()` — a whole extra network round trip to Supabase
    // Auth, on a page whose entire budget is 200ms. Same context, same
    // `protectedProcedure`, same ownership filters; just resolved once.
    const heads = new Headers(await headers());
    heads.set('x-trpc-source', 'rsc-os');
    const ctx = await createTRPCContext({ headers: heads });

    // The exact assigned Code entry, framed by its own Universe tab on staging. Its editor needs an OS session AND that
    // session's retained EZiL ID, so both absences get the same small document: it makes one bounded silent attempt in a
    // hidden child and reloads only this frame (`../assignment/work-return/silent-sign-in`). Every other entry, and
    // this one once the identity is kept, is the shell exactly as before.
    const framedAttempt = appId === 'code' && heads.get('sec-fetch-dest') === 'iframe' ? embeddedCodeAttempt(params) : null;
    const staged = framedAttempt !== null && (await import('@/server/git/assignment-enrollment')).assignmentEnrollmentEnabled();
    if (staged && ctx.user && !ctx.delegation) {
        const { retainedIdentity } = await import('@/server/auth/retained-identity');
        // Lost with a restart, expired, or inside its own minimum validity: `retainedIdentity` alone decides.
        if (!await retainedIdentity(ctx.user.id).then(() => true, () => false)) return <AssignmentSignInNotice attemptId={framedAttempt} />;
    }

    if (!ctx.user) {
        if (staged) return <AssignmentSignInNotice attemptId={framedAttempt} />;
        // Same gate as `src/app/computers/layout.tsx`. The pathname is known
        // here (`/os`, or `/app/<id>` for an allowlisted id), so it is used
        // directly rather than read back from `x-pathname`.
        redirect(`${Routes.LOGIN}?${getReturnUrlQueryParam(returnUrl)}`);
    }

    const user = ctx.user;
    const caller = appRouter.createCaller(ctx);

    if (appId === 'browser' && params.fromCode !== undefined) {
        const { fromCode, port } = params;
        if (Object.keys(params).some(key => key !== 'fromCode' && key !== 'port')
            || typeof fromCode !== 'string' || !/^guac-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/.test(fromCode)
            || typeof port !== 'string' || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) notFound();
        // This label came from a public hostname. It grants no access, and a stale
        // link must never select a default computer or create a new one.
        const computers = await caller.computer.list().catch(() => null);
        if (computers === null) return <CouldNotOpen />;
        const matches = computers.filter(computer => deriveGuacamoleSandboxId(user.id, computer.id) === fromCode);
        if (matches.length !== 1) notFound();
        const computerId = matches[0]!.id;
        if (port === '8181') redirect(computerViewerRoute(computerId));
        if (port === '3002') redirect(`/app/preview?computer=${computerId}`);
        if (port === '8443') redirect(`/app/code?computer=${computerId}`);
        return (
            <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black p-4 text-center text-offwhite">
                <h1 className="text-2xl font-semibold">Port {port} has no hosted preview</h1>
                <p>Run your web app on port 3002 to view it in this computer’s Preview.</p>
                <Link href={`/app/code?computer=${computerId}`} className="text-teal underline">Return to Code</Link>
            </main>
        );
    }

    // Concurrently, and neither touches a container: `getOrCreateDefault` is
    // one indexed read for a returning user, `isConfigured` reads environment
    // variables and returns.
    const [computerResult, providerResult] = await Promise.all([
        (params.computer !== undefined
            ? (typeof params.computer === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.computer)
                ? caller.computer.get({ id: params.computer }).then(computer => ({ computer, created: false }))
                : Promise.reject(new Error('Invalid computer target')))
            : caller.computer.getOrCreateDefault()).catch((err: unknown) => {
            console.error('[os] could not open a computer', {
                userId: user.id,
                error: err instanceof Error ? err.message : String(err),
            });
            return null;
        }),
        // A provider lookup failure is NOT fatal: the shell renders its honest
        // "desktop not configured" state and the page still paints.
        caller.cloudflareGuacamole.isConfigured().catch(() => null),
    ]);

    if (!computerResult) {
        // Signed in, but we could not produce a computer. Say so and send them
        // to the list, which is the fallback surface and does not depend on
        // any of this. Rendering the shell with no computer would be a desktop
        // that can never connect to anything.
        return <CouldNotOpen />;
    }

    const payload = buildShellBootPayload({
        user,
        computer: computerResult.computer,
        isNew: computerResult.created,
        provider: providerResult,
        shellFeatures: shellFeaturesFor(user.email, env),
    });

    return (
        <>
            {/*
              * A plain <link>, not a bundler `import`, because this file is a
              * build output of `shell/build-shell.sh` served from `public/` —
              * it is versioned with the shell, not with Next's CSS pipeline,
              * and importing it would inject the whole desktop's stylesheet
              * into the app's shared chunk. `precedence` lets React 19 hoist
              * it into <head>, so the fetch starts with the document rather
              * than after the body is parsed.
              */}
            {/* eslint-disable-next-line @next/next/no-css-tags */}
            <link rel="stylesheet" href="/os/bundle.min.css" precedence="default" />

            {/*
              * The shell's mount point — and its wallpaper, rendered here on
              * the server rather than appended by the bundle.
              *
              * 🔴 `data-awaits-hydration="react"` is a CONTRACT, not a hint.
              * It tells the shell that this page is a React document and that
              * it must not touch `<body>` or this element until
              * `<HydrationSignal>` below says React has committed. Without the
              * handshake the shell mutates first, React finds a tree it did
              * not render, reports minified error #418 and REGENERATES THE
              * WHOLE TREE — deleting the desktop and leaving a blank white
              * page. MEASURED on this production build with 900ms of latency
              * on `/_next/static/chunks/**`: 4 of 5 loads destroyed.
              * `suppressHydrationWarning` suppresses the warning, not the
              * regeneration; it is kept only to silence the innerHTML compare.
              *
              * `dangerouslySetInnerHTML` (with a constant string) is how React
              * is told this subtree is not its business: an element with it
              * gets no child fibers, so React neither hydrates nor reconciles
              * whatever the shell builds inside. The markup itself is the
              * `.desktop.ezil-desktop` root the shell would otherwise create —
              * `mount_desktop_root()` in `shell/ezil/boot.js` adopts an
              * existing one — so the wallpaper is painted from the HTML, with
              * no JavaScript at all, instead of after the 616KB bundle runs.
              * 🔴 The class pair is duplicated from `shell/ezil/ui/
              * ezil-shell.css`; change it here and there together.
              */}
            <div
                id="ezil-os-root"
                data-awaits-hydration="react"
                suppressHydrationWarning
                dangerouslySetInnerHTML={{ __html: '<div class="desktop ezil-desktop"></div>' }}
            />
            <HydrationSignal />

            {/*
              * 🔴 The wallpaper above is served whether or not the shell ever
              * boots, so on its own it is a full-screen claim that the OS is
              * on its way — the same "asserting health it has not confirmed"
              * failure this project closed on the desktop frame. This is what
              * makes that claim falsifiable: it draws nothing while the boot
              * is working, and replaces the silence with a real, worded
              * failure and a way out if it is not. Renders `null` until then.
              */}
            <BootWatchdog />

            {/*
              * Order is load-bearing: the payload must exist before the bundle
              * runs, and the icons before the bundle that draws them. The
              * inline script executes during parse, and `defer` preserves
              * document order between the two external ones while keeping
              * them off the parser's critical path. NOT `async` — `async`
              * would let the bundle run before its icons.
              */}
            <script dangerouslySetInnerHTML={{ __html: bootPayloadScript(payload) }} />
            <script src="/os/icons.js" defer />
            <script src="/os/bundle.min.js" defer />
        </>
    );
}

function CouldNotOpen() {
    return (
        <main className="flex h-screen w-screen flex-col items-center justify-center gap-4 bg-black p-4 text-center text-offwhite">
            <h1 className="text-2xl font-semibold">Couldn&apos;t open your computer</h1>
            <p className="text-gray-400">
                We couldn&apos;t reach your computer just now. Your files are unaffected — try again,
                or open it from your list.
            </p>
            <Link
                href={Routes.COMPUTERS}
                className="inline-flex items-center gap-2 rounded-md bg-teal px-4 py-2 text-sm font-medium text-black hover:opacity-90"
            >
                Your computer
            </Link>
        </main>
    );
}
