import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * 🔴 THE ENTRY CONTRACT FOR `/os`, pinned against the source that has to
 * honour it.
 *
 * `/os` is not a React route. It is the host document for a separate
 * jQuery/webpack application delivered as an inline boot payload plus two
 * `<script src>` tags, and **a `<script>` element React inserts during a
 * client-side navigation is never executed by the browser**
 * (docs/PLATFORM-NOTES.md §17). So any path into `/os` that is a client-side
 * navigation lands the user on a page that will never boot.
 *
 * `redirect()` inside a server action IS a client-side navigation — the
 * App Router performs it, not the browser. That is exactly how
 * `/login?returnUrl=%2Fos` produced a permanently dead page: MEASURED 30s
 * after sign-in, `bundleFetched: 0`, `window.ezil` undefined, no taskbar, no
 * visible text, and a full-screen wallpaper still on screen.
 *
 * These assertions read the source because the property is about which
 * MECHANISM the code uses, and no runtime assertion can see that: a test that
 * called the action would need a real Supabase session, and a test that
 * mocked one would be asserting against the mock. The failure mode this
 * guards is a future contributor "tidying up" the return value back into a
 * `redirect()`, which type-checks, lints, passes every behavioural test, and
 * breaks the login path.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.resolve(here, p), 'utf8').replace(/\r\n/g, '\n');

const actions = read('./actions.ts');
const callback = read('../auth/callback/route.ts');
const auth0Login = read('../auth/auth0/login/route.ts');
const auth0Callback = read('../auth/auth0/callback/route.ts');
const osPage = read('../os/page.tsx');
const loginPage = read('./page.tsx');
const pricingPage = read('../(marketing)/pricing/page.tsx');
const marketingLayout = read('../(marketing)/layout.tsx');
const marketingHome = read('../(marketing)/_components/home-page.tsx');
const rootPage = read('../page.tsx');

/** The body of one exported function, from its signature to the next one. */
function functionBody(source: string, name: string): string {
    const start = source.indexOf(`export async function ${name}(`);
    expect(start, `${name} not found`).toBeGreaterThan(-1);
    const rest = source.slice(start + 1);
    const next = rest.indexOf('\nexport ');
    return next === -1 ? rest : rest.slice(0, next);
}

/** Strip comments, so documenting the trap does not read as falling into it. */
function code(source: string): string {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter(line => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
        .join('\n');
}

describe('the sign-in path lands on a DOCUMENT load', () => {
    it('🔴 signInWithPassword does not call redirect()', () => {
        expect(code(functionBody(actions, 'signInWithPassword'))).not.toMatch(/\bredirect\(/);
    });

    it('it returns the destination instead, for the client to navigate to', () => {
        expect(functionBody(actions, 'signInWithPassword')).toMatch(/return \{ redirectTo: returnUrl \}/);
    });

    it('and the one sign-in action is a plain link into a route handler, never a soft navigation', () => {
        // "Continue with EZiL ID" is an <a>; the browser follows the route
        // handlers' 302s as document loads. Not a <Link>, not a server action.
        expect(code(loginPage)).toMatch(/<a className="ezil-lock-google" href=\{`\/auth\/auth0\/login\?/);
        expect(code(loginPage)).not.toMatch(/<Link[^>]*auth0/);
        expect(code(loginPage)).not.toMatch(/useRouter|router\.(push|replace)|'use client'/);
        for (const route of [auth0Login, auth0Callback]) {
            expect(route).toMatch(/export async function GET\(/);
            expect(route).toMatch(/NextResponse\.redirect\(/);
            expect(code(route)).not.toMatch(/'use server'/);
            expect(code(route)).not.toMatch(/from 'next\/navigation'/);
        }
        expect(auth0Callback).toMatch(/safeReturnUrl\(/);
    });

    it('the destination is narrowed to a same-origin path before it is returned', () => {
        // It reaches `window.location.assign`, so an unfiltered value is an
        // open redirect. See `safeReturnUrl` and its tests.
        expect(functionBody(actions, 'signInWithPassword')).toMatch(/safeReturnUrl\(/);
    });
});

describe('the OAuth path lands on a DOCUMENT load', () => {
    it('/auth/callback stays a route handler, whose 302 the browser follows', () => {
        expect(callback).toMatch(/export async function GET\(/);
        expect(callback).toMatch(/NextResponse\.redirect\(/);
        // A server action here would silently become a client-side navigation.
        expect(code(callback)).not.toMatch(/'use server'/);
        expect(code(callback)).not.toMatch(/from 'next\/navigation'/);
    });

    it('and it narrows returnUrl too', () => {
        expect(callback).toMatch(/safeReturnUrl\(/);
    });
});

describe('/os checks its own arrival, because senders are a convention', () => {
    it('renders the watchdog', () => {
        expect(code(osPage)).toMatch(/<BootWatchdog \/>/);
    });

    it('still emits the boot payload before the bundle, in that order', () => {
        const body = code(osPage);
        const payload = body.indexOf('bootPayloadScript(payload)');
        const icons = body.indexOf('src="/os/icons.js"');
        const bundle = body.indexOf('src="/os/bundle.min.js"');
        expect(payload).toBeGreaterThan(-1);
        expect(payload).toBeLessThan(icons);
        expect(icons).toBeLessThan(bundle);
    });

    it('nothing in the app links to /os with a client-side <Link>', () => {
        // Not a style rule: a <Link href="/os"> is the same defect as the
        // server-action redirect. If one is ever added deliberately, the
        // watchdog turns it into one reload rather than a dead page — but it
        // should be a deliberate act, so this fails first.
        const clientOsLink = /<Link[^>]*href=["'{]*\/os["'}]/;
        expect(clientOsLink.test('<Link href="/os">Open</Link>')).toBe(true);
        for (const [name, source] of Object.entries({ callback, auth0Login, auth0Callback, osPage, actions, loginPage, pricingPage, marketingLayout, marketingHome, rootPage })) {
            expect(code(source), name).not.toMatch(clientOsLink);
        }
    });

    it('marketing entry links remain document loads even when destinations come from copy', () => {
        const clientLink = /<Link\b/;
        expect(clientLink.test('<Link href="/login?next=/os">Upgrade</Link>')).toBe(true);
        expect(code(marketingHome)).toMatch(/<a\b/);
        for (const source of [pricingPage, marketingLayout, marketingHome, rootPage]) {
            expect(code(source)).not.toMatch(clientLink);
        }
    });
});

describe('/ redirects into /os, so its one known client-side sender must be a real link', () => {
    // `/` (the root route, `../page.tsx`) now redirects an authenticated
    // visitor straight into `Routes.OS` (see `../page-entry.test.ts`). That
    // is only safe as long as every client-side way of reaching `/` is a
    // real document load, not an App Router soft navigation — same reasoning
    // as the sign-in path above. The logo on this page is the one such
    // sender, so it must stay a plain `<a>`.

    it('🔴 the /login logo is a plain <a href={Routes.HOME}>, not a <Link>', () => {
        expect(code(loginPage)).toMatch(/<a href=\{Routes\.HOME\}/);
    });

    it('and Routes.HOME never appears on a <Link> anywhere in this file', () => {
        // If someone "tidies up" the <a> back into Next's <Link> for
        // consistency with the Terms/Privacy links below it, this fails:
        // that conversion turns the eventual /os redirect back into a soft
        // nav that never executes /os's <script src> tags.
        expect(code(loginPage)).not.toMatch(/<Link[^>]*href=\{Routes\.HOME\}/);
    });
});

/**
 * 🔴 NO PASSWORD SELF-SIGNUP: auth.signUp remains forbidden.
 *
 * Founder decision (2026-10-20): server-only admin createUser is allowed for
 * an Auth0 identity after its ID token and verified email pass validation.
 * Supabase OAuth and the invite tool also create accounts; this exception
 * does not permit a client or password auth.signUp call.
 *
 * Invited accounts use `bun tools/invite.ts add <email>`, which writes the
 * `ezil_os_access` row and then asks Supabase to send an invite. The invite
 * link's session takes the person from `/auth/invited` straight into `/os`;
 * no password is set there, and next time they continue with EZiL ID using
 * the same address (`server/auth/bridge.ts` links the account by email).
 * `signUpWithPassword` and the form's `'sign-up'` mode were deleted for this
 * (row A2).
 *
 * The sweep below reads every source file under `app/src` rather than the
 * three files this row touched, because the failure it guards is somebody
 * adding a NEW surface with a sign-up call on it — which no assertion against
 * a fixed list of files can see. It is a decision, not a lint rule: if
 * password self-service sign-up ever becomes the intent, revisit this block deliberately.
 */
const APP_SRC = path.resolve(here, '../..');

function* sourceFilesUnder(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            yield* sourceFilesUnder(full);
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
            // Test files are excluded: they are not app surfaces, and THIS
            // file has to be able to write the pattern down in order to
            // search for it.
            yield full;
        }
    }
}

describe('there is no password self-signup in the app', () => {
    it('🔴 nothing under app/src calls auth.signUp(', () => {
        const offenders: string[] = [];
        let scanned = 0;
        for (const file of sourceFilesUnder(APP_SRC)) {
            scanned += 1;
            // Comments are stripped, so a file that DOCUMENTS the removal (as
            // `actions.ts` does) does not read as reintroducing it.
            if (/\bauth\s*\.\s*signUp\s*\(/.test(code(readFileSync(file, 'utf8')))) {
                offenders.push(path.relative(APP_SRC, file));
            }
        }
        // The positive control: the sweep really did read the tree. Without
        // this, an empty walk would pass silently and prove nothing.
        expect(scanned).toBeGreaterThan(40);
        expect(offenders).toEqual([]);
    });

    it('the sign-up action is gone from actions.ts', () => {
        // `code()` first: `actions.ts` DOCUMENTS the deletion in a comment,
        // and documenting it must not read as doing it.
        expect(code(actions)).not.toMatch(/signUpWithPassword/);
        expect(code(actions)).not.toMatch(/signUp\b/);
        // Positive control: sign-IN is still there, so this is not passing
        // because the file failed to load.
        expect(actions).toMatch(/export async function signInWithPassword\(/);
        expect(actions).toMatch(/export async function signInWithGoogle\(/);
    });

    it('the login page has no sign-up mode, toggle or new-password branch', () => {
        const body = code(loginPage);
        expect(body).not.toMatch(/'sign-up'/);
        expect(body).not.toMatch(/setMode|Create account|Create one/);
        expect(body).not.toMatch(/new-password/);
        expect(body).not.toMatch(/minLength/);
        // Positive control: the page itself was read, and still signs in.
        expect(body).toMatch(/Continue with EZiL ID/);
    });
});

/**
 * 🔴 EZiL ID IS THE ONLY SIGN-IN THE UI OFFERS.
 *
 * Production signs in through EZiL ID (Auth0 at id.ezil.work,
 * `/auth/auth0/*`) only. Supabase-hosted Google OAuth, email and password,
 * magic links and password reset are not offered on any page. The server
 * handlers they used (`./actions.ts`, `/auth/callback`, `/auth/confirm`) stay
 * for now; this sweep is about what a person can click.
 *
 * Like the sign-up sweep above, it reads every component under `app/src`
 * rather than a fixed list, because the failure it guards is a NEW surface
 * bringing a second way in back. Client helpers and hooks are plain `.ts`,
 * which a component only has to import, so every `.ts` file is read for the
 * Supabase sign-in calls as well; the files allowed to keep one are named
 * below with the reason.
 */
const OTHER_SIGN_IN = [
    /Continue with Google|Sign in with Google|get started with Google/i,
    /type=(?:"password"|'password'|\{['"]password['"]\})/,
    /\bsignInWith(?:Google|Password|OAuth|Otp|IdToken)\b/,
    /\bresetPasswordForEmail\b|updateUser\(\s*\{\s*password/,
    /\/login\?method=email/,
];

/** A Supabase sign-in call, looked for in every `.ts` file. */
const SIGN_IN_CALL = /\bsignInWith(?:OAuth|Password|Otp)\b/;

/** The QA sign-in module, whose kept entry covers exactly these calls and nothing else in the file. */
const QA_SIGN_IN_MODULE = 'server/auth/qa-password-consent.ts';
const QA_KEPT_CALLS = ['signInWithPassword'];
/** The one route handler allowed to serve a password field, behind that module's gate. */
const QA_PASSWORD_ROUTE = 'app/auth/qa/password/route.ts';
/** Every sign-in call in a source, in order (comments stripped by the caller). */
const signInCalls = (source: string) => source.match(new RegExp(SIGN_IN_CALL.source, 'g')) ?? [];

/**
 * The `.ts` files that may keep one, each with a marker it must still carry,
 * so an entry cannot quietly turn into a pass for something else.
 */
const KEPT_SIGN_IN_CALLS: Record<string, string> = {
    // The server actions kept unreferenced on purpose (see the note at the top
    // of actions.ts), pinned by the document-load contract above.
    'app/login/actions.ts': "'use server'",
    // The local development CLI (`bun run dev:setup` / `dev:verify`), never
    // part of a page: it checks the setup-owned accounts on local Supabase.
    'dev/local-supabase.ts': 'passwordVerifier.auth.signInWithPassword(',
    'dev/verify-local-web.ts': 'client.auth.signInWithPassword(',
    // The QA-only staging sign-in into `/oauth/consent` for two pinned accounts
    // (`.receipts/chat-qa-pair-stage-20261206/ROUTE-CONTRACT.md`): default off,
    // a 404 unless its exact config and the os-staging origin hold, and it signs
    // in only an allowlisted address, never anyone else. Pinned below as well,
    // to exactly this one call (QA_KEPT_CALLS), not the whole file.
    [QA_SIGN_IN_MODULE]: 'supabase.auth.signInWithPassword({ email: account.email, password: input.password })',
};

describe('there is no sign-in UI other than EZiL ID', () => {
    it('the patterns recognise what they are looking for', () => {
        // Positive control for each pattern, so a typo cannot pass silently.
        const samples = ['<span>Continue with Google</span>', '<input type="password" />',
            "import { signInWithGoogle } from './actions';", 'await supabase.auth.updateUser({ password });',
            "href: '/login?method=email'"];
        samples.forEach((sample, index) => expect(sample).toMatch(OTHER_SIGN_IN[index]));
    });

    it('🔴 no component under app/src renders another sign-in option', () => {
        const offenders: string[] = [];
        const scanned: string[] = [];
        for (const file of sourceFilesUnder(APP_SRC)) {
            // Components, plus the marketing copy that feeds their links.
            if (!file.endsWith('.tsx') && !/pricing-content\.ts$/.test(file)) continue;
            const name = path.relative(APP_SRC, file).split(path.sep).join('/');
            scanned.push(name);
            const source = code(readFileSync(file, 'utf8'));
            for (const pattern of OTHER_SIGN_IN) {
                if (pattern.test(source)) offenders.push(`${name}: ${pattern}`);
            }
        }
        // Positive control: the walk reached the surfaces that used to offer them.
        expect(scanned.length).toBeGreaterThan(20);
        expect(scanned).toEqual(expect.arrayContaining(['app/login/page.tsx', 'app/auth/invited/page.tsx', 'app/(marketing)/pricing/pricing-content.ts']));
        expect(offenders).toEqual([]);
    });

    it('the sign-in call pattern recognises each Supabase method', () => {
        for (const sample of ['await supabase.auth.signInWithOAuth({ provider })', 'auth.signInWithPassword(credentials)',
            'await supabase.auth.signInWithOtp({ email })']) {
            expect(sample).toMatch(SIGN_IN_CALL);
        }
    });

    it('🔴 no .ts helper or hook under app/src calls a Supabase sign-in method', () => {
        const offenders: string[] = [];
        const scanned: string[] = [];
        for (const file of sourceFilesUnder(APP_SRC)) {
            if (!file.endsWith('.ts')) continue;
            const name = path.relative(APP_SRC, file).split(path.sep).join('/');
            scanned.push(name);
            if (name in KEPT_SIGN_IN_CALLS) continue;
            if (SIGN_IN_CALL.test(code(readFileSync(file, 'utf8')))) offenders.push(name);
        }
        // Positive control: the walk reached the browser client and every
        // kept file, so an exception names a file that is really there.
        expect(scanned.length).toBeGreaterThan(40);
        expect(scanned).toEqual(expect.arrayContaining(['utils/supabase/client.ts', ...Object.keys(KEPT_SIGN_IN_CALLS)]));
        expect(offenders).toEqual([]);
    });

    it('each kept sign-in call is still the one it was kept for', () => {
        for (const [name, marker] of Object.entries(KEPT_SIGN_IN_CALLS)) {
            const source = readFileSync(path.join(APP_SRC, name), 'utf8');
            expect(source, name).toContain(marker);
            expect(code(source), name).toMatch(SIGN_IN_CALL);
        }
    });

    it('🔴 the QA module is kept for exactly one sign-in call, signInWithPassword, not as a whole file', () => {
        // Positive control: the counter sees every call, so a second one could not hide behind the first.
        expect(signInCalls('a.signInWithPassword(x); b.signInWithOtp(y); c.signInWithPassword(z)'))
            .toEqual(['signInWithPassword', 'signInWithOtp', 'signInWithPassword']);
        const source = code(readFileSync(path.join(APP_SRC, QA_SIGN_IN_MODULE), 'utf8'));
        expect(signInCalls(source)).toEqual(QA_KEPT_CALLS);
        expect(source).toContain(KEPT_SIGN_IN_CALLS[QA_SIGN_IN_MODULE]);
    });

    it('🔴 the only .ts file that serves a password field is the gated QA route, which never calls Supabase itself', () => {
        // The component sweep above reads `.tsx` only; a route handler can return a form as a string. So every `.ts`
        // file is read for a password input too, and exactly the QA route may have one. Password reset and change
        // (`resetPasswordForEmail`, `updateUser({ password`) are refused in every `.ts` file, the QA route included.
        const withPasswordField: string[] = [];
        const withPasswordChange: string[] = [];
        let scanned = 0;
        for (const file of sourceFilesUnder(APP_SRC)) {
            if (!file.endsWith('.ts')) continue;
            scanned += 1;
            const name = path.relative(APP_SRC, file).split(path.sep).join('/');
            const source = code(readFileSync(file, 'utf8'));
            if (OTHER_SIGN_IN[1]!.test(source)) withPasswordField.push(name);
            if (OTHER_SIGN_IN[3]!.test(source)) withPasswordChange.push(name);
        }
        expect(scanned).toBeGreaterThan(40);
        expect(withPasswordField).toEqual([QA_PASSWORD_ROUTE]);
        expect(withPasswordChange).toEqual([]);
        const route = code(readFileSync(path.join(APP_SRC, QA_PASSWORD_ROUTE), 'utf8'));
        // Each handler asks the gate (exact config, then the os-staging origin) before it reads anything else.
        const firstStatement = (handler: string) => {
            const start = route.indexOf(`export async function ${handler}(`);
            expect(start, handler).toBeGreaterThan(-1);
            return route.slice(start).split('\n')[1]!.trim();
        };
        expect(firstStatement('GET')).toBe('if (!gate(request)) return notFound();');
        expect(firstStatement('POST')).toBe('const config = gate(request);');
        // Every other method Next routes is exported too (so Next's automatic 204/405 never answers) and gated first.
        expect(firstStatement('OPTIONS')).toBe('return otherMethod(request, 204);');
        for (const handler of ['PUT', 'PATCH', 'DELETE']) expect(firstStatement(handler)).toBe('return otherMethod(request, 405);');
        expect(route).toMatch(/function otherMethod\(request: NextRequest, status: 204 \| 405\): NextResponse \{\n\s*if \(!gate\(request\)\) return notFound\(\);/);
        expect(route).toMatch(/const config = readQaSignInConfig\(\);\n\s*return config && isQaStageOrigin\(request\.headers, request\.url\) \? config : null;/);
        // The sign-in call lives in the module pinned in KEPT_SIGN_IN_CALLS, behind its allowlist.
        expect(route).not.toMatch(SIGN_IN_CALL);
    });

    it('the deleted Google and email/password form stays deleted', () => {
        expect(existsSync(path.resolve(here, './login-form.tsx'))).toBe(false);
        // Positive control: the page beside it is really there.
        expect(existsSync(path.resolve(here, './page.tsx'))).toBe(true);
    });
});
