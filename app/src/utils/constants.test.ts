import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
    OAUTH_CONSENT_PATH, Routes, SHELL_APP_ALIASES, SHELL_APP_IDS, computerViewerRoute, getReturnUrlQueryParam, isAuthorizationId,
    isOAuthConsentReturn, isShellAppId, oauthConsentRoute, returnUrlFor, safeReturnUrl, shellAppRoute,
} from './constants';

/**
 * The OAuth consent page as a sign-in return (`isOAuthConsentReturn`): the one return whose query is matched
 * exactly, because `authorization_id` is all that page reads and auth-js puts it into an Auth URL unencoded.
 */
describe('safeReturnUrl — the OAuth consent page, exactly', () => {
    const ID = 'AbC123_-xyz';
    const CONSENT = `/oauth/consent?authorization_id=${ID}`;

    it('keeps the exact consent URL byte for byte', () => {
        expect(OAUTH_CONSENT_PATH).toBe('/oauth/consent');
        expect(oauthConsentRoute(ID)).toBe(CONSENT);
        expect(safeReturnUrl(CONSENT)).toBe(CONSENT);
        expect(safeReturnUrl(`/oauth/consent?authorization_id=${'a'.repeat(128)}`)).toBe(`/oauth/consent?authorization_id=${'a'.repeat(128)}`);
    });

    it('survives the sign-in round trip (`/login` → `/auth/auth0/login` → callback narrow it twice)', () => {
        const carried = new URLSearchParams(getReturnUrlQueryParam(CONSENT)).get('returnUrl');
        expect(safeReturnUrl(carried)).toBe(CONSENT);
        expect(safeReturnUrl(safeReturnUrl(carried))).toBe(CONSENT);
    });

    it.each([
        ['the bare path', '/oauth/consent'],
        ['an empty id', '/oauth/consent?authorization_id='],
        ['a trailing slash', `/oauth/consent/?authorization_id=${ID}`],
        ['an extra parameter after', `${CONSENT}&returnUrl=https://evil.example`],
        ['an extra parameter before', `/oauth/consent?x=1&authorization_id=${ID}`],
        ['a repeated id', `${CONSENT}&authorization_id=other`],
        ['a hash', `${CONSENT}#frag`],
        ['an empty hash', `${CONSENT}#`],
        ['a traversal id', '/oauth/consent?authorization_id=../user'],
        ['an encoded traversal id', '/oauth/consent?authorization_id=%2e%2e%2fuser'],
        ['an encoded id', `/oauth/consent?authorization_id=${ID}%2F`],
        ['a slash in the id', `/oauth/consent?authorization_id=${ID}/consent`],
        ['a dot in the id', '/oauth/consent?authorization_id=a.b'],
        ['an overlong id', `/oauth/consent?authorization_id=${'a'.repeat(129)}`],
        ['another case', `/OAuth/consent?authorization_id=${ID}`],
        ['the decision route', `/oauth/consent/decision?authorization_id=${ID}`],
        ['a dot segment', `/oauth/../oauth/consent?authorization_id=${ID}`],
        ['an encoded separator', `/oauth%2fconsent?authorization_id=${ID}`],
        ['another key', `/oauth/consent?authorization_ID=${ID}`],
    ])('refuses %s (lands on /computers, like any rejected path)', (_label, url) => {
        expect(isOAuthConsentReturn(url)).toBe(false);
        expect(safeReturnUrl(url), url).toBe(Routes.COMPUTERS);
    });

    it.each([
        ['an absolute URL', `https://evil.example${CONSENT}`],
        ['protocol-relative', `//evil.example${CONSENT}`],
        ['a backslash', `/\\evil.example${CONSENT}`],
        ['a backslash in the id', `/oauth/consent?authorization_id=a\\b`],
        ['a tab before', `\t${CONSENT}`],
        ['a newline in the id', `/oauth/consent?authorization_id=${ID}\nLocation: https://evil.example`],
        ['a space in the id', `/oauth/consent?authorization_id=${ID} x`],
        ['javascript', `javascript:${CONSENT}`],
    ])('refuses %s as a hostile shape', (_label, url) => {
        expect(safeReturnUrl(url), JSON.stringify(url)).toBe(Routes.COMPUTERS);
    });

    it('a repeated returnUrl counts by its first value only', () => {
        expect(safeReturnUrl([CONSENT, 'https://evil.example'])).toBe(CONSENT);
        expect(safeReturnUrl(['https://evil.example', CONSENT])).toBe(Routes.COMPUTERS);
    });

    it('validates authorization ids strictly and builds no route for a bad one', () => {
        expect(isAuthorizationId(ID)).toBe(true);
        for (const value of ['', '../x', 'a/b', 'a.b', 'a%2f', 'a b', 'a'.repeat(129), null, undefined, 42, [ID]]) {
            expect(isAuthorizationId(value), JSON.stringify(value)).toBe(false);
        }
        expect(() => oauthConsentRoute('../user')).toThrow();
    });
});

/**
 * `returnUrl` is attacker-controlled: it is a query parameter on a link that
 * anyone can send to anyone. It ends up in a navigation primitive — since the
 * sign-in path moved off `redirect()` and onto `window.location.assign` (see
 * `app/login/actions.ts` and docs/PLATFORM-NOTES.md §17), literally in the
 * address bar. An unfiltered value is an open redirect out of a page the user
 * has just typed their password into.
 */
describe('safeReturnUrl', () => {
    it('keeps ordinary same-origin paths, including the ones this app uses', () => {
        expect(safeReturnUrl('/os')).toBe('/os');
        expect(safeReturnUrl(Routes.COMPUTERS)).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('/app/browser?computer=9d5b0a1e-0000-4000-8000-000000000000')).toBe(
            '/app/browser?computer=9d5b0a1e-0000-4000-8000-000000000000',
        );
        expect(safeReturnUrl('/computers?created=1#top')).toBe('/computers?created=1#top');
    });

    it('🔴 refuses an absolute URL to another origin', () => {
        expect(safeReturnUrl('https://evil.example/steal')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('http://evil.example')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('javascript:alert(1)')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('data:text/html,<script>1</script>')).toBe(Routes.COMPUTERS);
    });

    it('🔴 refuses protocol-relative and backslash forms, which LOOK like paths', () => {
        // The browser reads "//evil.example" as "https://evil.example". This
        // is the one that gets past a `startsWith('/')` check.
        expect(safeReturnUrl('//evil.example/steal')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('/\\evil.example')).toBe(Routes.COMPUTERS);
    });

    it('refuses control characters and whitespace used to smuggle a second URL', () => {
        expect(safeReturnUrl('/os\n\rLocation: https://evil.example')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('/ /evil.example')).toBe(Routes.COMPUTERS);
        expect(safeReturnUrl('\t//evil.example')).toBe(Routes.COMPUTERS);
    });

    /**
     * 🔴 Two DIFFERENT fallbacks, deliberately. An absent `returnUrl` is an
     * ordinary sign-in with nothing to reject, and lands on `Routes.OS` — the
     * product's entry point. A `returnUrl` that WAS supplied but is malformed
     * (not absent — present and wrong) is treated as anomalous and lands on
     * the more conservative `Routes.COMPUTERS`, not the shell.
     *
     * Both directions: flip the first branch's `Routes.OS` back to
     * `Routes.COMPUTERS` and this test goes red (login stops landing in the
     * OS by default). Delete the branch split entirely (route everything
     * through one fallback) and either this test or the malformed-input test
     * below goes red, because the two groups no longer disagree.
     */
    it('🔴 an absent or empty returnUrl lands on the OS — the default entry point', () => {
        expect(safeReturnUrl(undefined)).toBe(Routes.OS);
        expect(safeReturnUrl(null)).toBe(Routes.OS);
        expect(safeReturnUrl('')).toBe(Routes.OS);
        // No value survived the repeated-param collapse below either.
        expect(safeReturnUrl([])).toBe(Routes.OS);
    });

    it('a returnUrl that was supplied but is malformed lands on /computers, not the OS', () => {
        // Present, but not a path at all — different from "nothing supplied".
        expect(safeReturnUrl('relative/path')).toBe(Routes.COMPUTERS);
    });

    it('takes the first value when a query string repeats the parameter', () => {
        // `?returnUrl=/os&returnUrl=https://evil.example` must not widen.
        expect(safeReturnUrl(['/os', 'https://evil.example'])).toBe('/os');
        expect(safeReturnUrl(['https://evil.example', '/os'])).toBe(Routes.COMPUTERS);
    });

    it('round-trips with the builder that produces these links', () => {
        const qs = getReturnUrlQueryParam(Routes.OS);
        const value = new URLSearchParams(qs).get('returnUrl');
        expect(safeReturnUrl(value)).toBe(Routes.OS);
    });
});

const P = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const R = '12345678-9abc-4def-8123-456789abcdef';

describe('safeReturnUrl — the OS routes (docs/APP-ROUTES.md)', () => {
    it('keeps /os and /app/<shell app id> with their whole query', () => {
        for (const url of [
            '/os', '/os?app=code', `/os?app=code&computer=${P}`, '/os?settings=billing&upgrade=pro',
            '/app/code', `/app/code?project=${P}&repo=${R}&path=src`, `/app/code?project=${P}&repo=${R}&path=src/main.ts`,
            '/app/settings?tab=billing', '/app/browser', '/app/desktop?computer=x#top', '/app/app-store', '/app/preview',
            // A query is data, not a path: these are only ever query values.
            '/os?next=//evil.example', '/app/code?path=src%2Fmain.ts', '/app/settings?tab=..',
            '/billing/return?session_id=cs_test_1',
        ]) {
            expect(safeReturnUrl(url), url).toBe(url);
        }
    });

    it('🔴 an /app path it cannot vouch for lands on the OS itself', () => {
        for (const url of [
            '/app/unknown', '/app/../admin', '/app/%2e%2e/x', '/app/%2E%2E/x', '/app/code/../../admin', '/app/./code',
            '/app/code%2f..%2fadmin', '/app/code%5cx', '/app', '/app/', '/app/code/', '/app/code/x', '/app/Code',
            '/app/__proto__', '/app/constructor', '/app/hasOwnProperty',
        ]) {
            expect(safeReturnUrl(url), url).toBe(Routes.OS);
        }
    });

    it('🔴 hostile shapes and pages this app never returns to land on /computers', () => {
        for (const url of [
            '//evil.com', '//evil.com/app/code', '/\\evil', '/app\\..\\admin', '/os?x=\\y', 'https://evil', 'https://evil/app/code',
            'javascript:alert(1)', '/os/../admin', '/os/%2e%2e/admin', '/os%2fadmin', '/computers/../admin', '/admin', '/pricing',
            '/login', '/os/', '/os/bundle.min.js', '/computer/not-a-uuid', '/computer/../os', '/api/trpc/x', '/osx',
        ]) {
            expect(safeReturnUrl(url), url).toBe(Routes.COMPUTERS);
        }
    });

    it('positive controls for every page this app sends back through login', () => {
        // The producers: `/os` + `/app/[appId]` pages, `computers/layout.tsx`,
        // `billing/return/page.tsx`, the pricing CTA.
        expect(safeReturnUrl('/computers')).toBe('/computers');
        expect(safeReturnUrl('/billing/return?session_id=cs_1')).toBe('/billing/return?session_id=cs_1');
        expect(safeReturnUrl('/os?settings=billing&upgrade=standard')).toBe('/os?settings=billing&upgrade=standard');
    });
});

/**
 * One test per numbered case in `safeReturnUrl` (docs/APP-ROUTES.md §6). Each
 * negative group sits next to a positive control that differs from it in the
 * one thing the case decides.
 */
describe('safeReturnUrl — compatibility decisions (docs/APP-ROUTES.md §6)', () => {
    it('case 1: nothing supplied lands on /os; a repeat counts by its first value', () => {
        for (const value of [undefined, null, '', [], ['']]) expect(safeReturnUrl(value), JSON.stringify(value)).toBe(Routes.OS);
        expect(safeReturnUrl(['/app/code', 'https://evil.example'])).toBe('/app/code');
        expect(safeReturnUrl(['https://evil.example', '/app/code'])).toBe(Routes.COMPUTERS);
    });

    /**
     * Case 2 is also what four other suites pin, each with hostile or foreign
     * input only (scheme, `//`, `/\`, a control character):
     *   app/src/app/login/page.test.ts                  ("rejects a foreign return URL")
     *   app/src/app/auth/auth0/callback/route.test.ts   (signed-cookie and query destinations)
     *   app/src/server/auth/auth0.test.ts               ("sanitises returnUrl")
     *   app/src/app/auth/confirm/confirm-route.test.ts  (hostile `next`)
     * Measured: case 2 -> /os turns all four red; case 5 -> /os leaves all
     * four green.
     */
    it('case 2: hostile shapes land on /computers, decided BEFORE the /app fallback', () => {
        // Positive control: the same /app pages, clean, are kept.
        expect(safeReturnUrl('/app/code')).toBe('/app/code');
        expect(safeReturnUrl('/app/code?path=src')).toBe('/app/code?path=src');
        for (const url of [
            // Schemes and non-paths.
            'https://evil.example', 'https://evil.example/app/code', 'javascript:alert(1)', 'data:text/html,x', 'app/code', '.',
            // Protocol-relative and backslash, path or query.
            '//evil.example', '//evil.example/app/code', '/\\evil.example', '/app\\..\\admin', '/app/code\\x', '/app/code?path=\\x', '/os?x=\\y',
            // Control characters and whitespace, including inside an /app path.
            '/app/code\t', '/app/code\n', '/app/\u0000code', '/app/ code', '/app/code\u007f', '/app/code?x=a b', ' /app/code',
        ]) {
            expect(safeReturnUrl(url), JSON.stringify(url)).toBe(Routes.COMPUTERS);
        }
    });

    it('case 3: every return page is kept byte for byte, query and hash included', () => {
        for (const url of [
            '/os', '/os?app=code', '/os?settings=billing&upgrade=pro#x',
            ...[...SHELL_APP_IDS, ...Object.keys(SHELL_APP_ALIASES)].map(id => `/app/${id}`),
            // `/` in a query value stays unencoded (what `returnUrlFor` writes); `%2F` there is data.
            `/app/code?project=${P}&repo=${R}&path=src/main.ts`, `/app/code?project=${P}&repo=${R}&path=src%2Fmain.ts`,
            '/app/desktop?computer=11111111-1111-4111-8111-111111111111', '/app/settings?tab=billing&section=ai-credits',
            '/computers', '/computers?created=1#top',
            '/billing/return', '/billing/return?session_id=cs_test_1',
        ]) {
            expect(safeReturnUrl(url), url).toBe(url);
        }
    });

    it('case 4: a rejected /app path lands on /os', () => {
        for (const url of [
            '/app', '/app/', '/app?x=1', '/app/unknown', '/app/launcher', '/app/Code', '/app/CODE', '/app/code/', '/app/code/x',
            '/app/../x', '/app/../os', '/app/./code', '/app/%2e%2e/x', '/app/%2E%2E/x', '/app/code%2fx', '/app/code%2F..%2Fadmin', '/app/code%5cx', '/app/%63ode',
            '/app/__proto__', '/app/constructor', '/app/hasOwnProperty',
        ]) {
            expect(safeReturnUrl(url), url).toBe(Routes.OS);
        }
        // Not under /app: a prefix match on the string would get these wrong.
        for (const url of ['/apps', '/application', '/app%2fcode', '/appcode']) expect(safeReturnUrl(url), url).toBe(Routes.COMPUTERS);
    });

    /**
     * Case 5. Base (before `/app/<id>`) kept every path that passed the shape
     * checks; these pages now land on /computers. No producer in this
     * repository sends them (docs/APP-ROUTES.md §6). Only this test pins
     * case 5: the four suites named at case 2 feed hostile shapes only.
     */
    it('case 5: any other rejected path lands on /computers, including pages base used to keep', () => {
        // Positive controls: the exact pages next to the refused shapes below.
        for (const url of ['/os', '/computers', '/billing/return']) {
            expect(safeReturnUrl(url), url).toBe(url);
        }
        for (const url of [
            // Kept by base, refused now (the compatibility table).
            '/', '/?x=1', '/pricing', '/login', '/admin', '/admin/users', '/os/', '/os/x', '/computers/', '/billing/return/',
            // Never return pages.
            '/os%2fadmin', '/os/../admin', '/os/%2e%2e/admin', '/osx', '/computers/../admin', '/computer/not-a-uuid', '/computer/../os',
            '/computer/9d5b0a1e-0000-4000-8000-000000000000/x', '/api/trpc/x', '/auth/callback', '/os/bundle.min.js',
        ]) {
            expect(safeReturnUrl(url), url).toBe(Routes.COMPUTERS);
        }
    });

    /**
     * 🔴 `/computer/<uuid>` was a return page until its page was removed
     * (2026-11-25). A sign-in that still carries one must land on the list,
     * never on a path that now answers 404. Restore the `/computer/` branch
     * in `isReturnPath` and this goes red.
     */
    it('🔴 the removed /computer/<uuid> page is no longer a return page', () => {
        for (const url of [
            '/computer', '/computer/', '/computer/9d5b0a1e-0000-4000-8000-000000000000',
            '/computer/9D5B0A1E-0000-4000-8000-000000000000', '/computer/9d5b0a1e-0000-4000-8000-000000000000?x=1',
        ]) {
            expect(safeReturnUrl(url), url).toBe(Routes.COMPUTERS);
        }
        expect(Object.values(Routes)).not.toContain('/computer');
    });
});

describe('computerViewerRoute — where "open this computer" goes', () => {
    const ID = '9d5b0a1e-0000-4000-8000-000000000000';

    it('is the shell Browser app on that computer, and survives sign-in byte for byte', () => {
        expect(computerViewerRoute(ID)).toBe(`/app/browser?computer=${ID}`);
        expect(safeReturnUrl(computerViewerRoute(ID))).toBe(`/app/browser?computer=${ID}`);
        expect(computerViewerRoute(ID.toUpperCase())).toBe(`/app/browser?computer=${ID.toUpperCase()}`);
    });

    it('🔴 never builds a path from anything but a computer id', () => {
        for (const id of ['', 'not-a-uuid', `${ID}/x`, `${ID}&app=code`, `${ID}#x`, '../os', ` ${ID}`, `${ID}\n`]) {
            expect(() => computerViewerRoute(id), id).toThrow('Not a computer id');
        }
    });
});

describe('the /app/<id> allowlist', () => {
    it('accepts exactly the registry ids and aliases', () => {
        for (const id of [...SHELL_APP_IDS, 'browser']) {
            expect(isShellAppId(id), id).toBe(true);
            expect(shellAppRoute(id)).toBe(`/app/${id}`);
        }
        for (const id of ['unknown', '', 'Code', 'code/x', '../os', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'launcher', 1, null, undefined]) {
            expect(isShellAppId(id), String(id)).toBe(false);
        }
        expect(() => shellAppRoute('unknown')).toThrow();
    });

    it('🔴 matches the shell registry and its aliases (drift guard)', () => {
        // `shell/ezil/apps/registry.js` cannot be imported here (it pulls in
        // the whole jQuery shell), so its APPS ids are read from source.
        const registry = readFileSync(new URL('../../../shell/ezil/apps/registry.js', import.meta.url), 'utf8');
        const apps = registry.slice(registry.indexOf('export const APPS = ['), registry.indexOf('\n];', registry.indexOf('export const APPS = [')));
        const ids = [...apps.matchAll(/^\s*(?:\{\s*)?id: '([a-z0-9-]+)'/gm)].map(match => match[1]);
        expect(ids.length).toBeGreaterThan(3);
        expect([...SHELL_APP_IDS].sort()).toEqual([...ids].sort());
        const link = readFileSync(new URL('../../../shell/ezil/app-link.js', import.meta.url), 'utf8');
        const aliases = /ALIASES = Object\.freeze\(\{([^}]*)\}\)/.exec(link)?.[1] ?? '';
        expect(Object.fromEntries([...aliases.matchAll(/([a-z0-9-]+): '([a-z0-9-]+)'/g)].map(match => [match[1], match[2]])))
            .toEqual(SHELL_APP_ALIASES);
    });
});

describe('returnUrlFor', () => {
    it('keeps / readable in values and encodes everything else', () => {
        expect(returnUrlFor('/app/code', { project: P, repo: R, path: 'src/main.ts' })).toBe(`/app/code?project=${P}&repo=${R}&path=src/main.ts`);
        expect(returnUrlFor('/os', { app: ['code', 'browser'], q: 'a b&c=d', e: undefined })).toBe('/os?app=code&app=browser&q=a%20b%26c%3Dd');
        expect(returnUrlFor('/os', {})).toBe('/os');
        expect(returnUrlFor('/os', { path: '\\evil' })).toBe('/os?path=%5Cevil');
    });

    it('round-trips through getReturnUrlQueryParam and safeReturnUrl unchanged', () => {
        for (const url of [returnUrlFor('/app/code', { project: P, repo: R, path: 'src/main.ts' }), returnUrlFor('/app/settings', { tab: 'billing' })]) {
            expect(safeReturnUrl(new URLSearchParams(getReturnUrlQueryParam(url)).get('returnUrl'))).toBe(url);
        }
    });
});
