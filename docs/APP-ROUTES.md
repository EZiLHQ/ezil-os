# App routes, link parameters and history

How the EZiL OS shell is addressed, as implemented on branch
`feat/os-app-code-a1-20261030` (lane A1) and integrated on
`feat/os-app-code-20261030` (§5's launch order, §6's compatibility cases
and return review, §7). This file describes behaviour that exists and is
tested. Where a rule is a choice this lane made inside the shared A1/A2
contract, it says so.

| Concern | Code | Tests |
|---|---|---|
| Server route `/app/<appId>` | `app/src/app/app/[appId]/page.tsx` → `app/src/app/os/page.tsx` | `app/src/app/os/page.test.ts` |
| App id allowlist, return URLs | `app/src/utils/constants.ts` | `app/src/utils/constants.test.ts` |
| Parsing a URL into an app link | `shell/ezil/app-link.js` | `shell/ezil/app-link-test.mjs` |
| The address bar (history) | `shell/ezil/app-history.js` | `shell/ezil/app-history-test.mjs`, `app-link-test.mjs`, `app-link-browser-test.mjs` |
| Launch context, relaunch hook | `shell/ezil/apps/registry.js`, `shell/ezil/boot.js` | `app-link-test.mjs` |
| Window focus/close events | `shell/src/UI/UIWindow.js` | `app-link-test.mjs`, `app-link-browser-test.mjs` |

## 1. Routes

The canonical URL of an open app is **`/app/<appId>`**, where `appId` is a
shell registry id (`APPS` in `shell/ezil/apps/registry.js`):
`desktop`, `code`, `files`, `settings`, `app-store`, `preview`,
`secure-browser`.
The one exception is the Browser: its registry id is `desktop`, and its URL
is **`/app/browser`** (§9). `/app/desktop` is a legacy spelling of the same
app. There is no `launcher` app in the registry today.

- **`/app/<appId>` renders the same document as `/os`.** Not a redirect: the
  `/app/[appId]` page calls the `/os` page component with `params.appId`.
  Same boot payload, same sign-in gate, same `?computer=<uuid>` handling
  (ownership-checked `computer.get`), same hydration contract. Route segment
  config (`dynamic = 'force-dynamic'`, `metadata`) is declared in both files.
- **An id outside the allowlist is a 404**, before any session lookup.
  `SHELL_APP_IDS` + `SHELL_APP_ALIASES` in `app/src/utils/constants.ts` are the
  allowlist; a test reads `registry.js` and `app-link.js` and fails if they
  drift apart.
- An allowlisted id that this boot cannot show (`secure-browser` outside the
  native Mac app) renders the shell and opens nothing, as `/os?app=<id>` did.
- **`/computer/<uuid>` is gone** (25 Nov 2026). It was a React page that
  showed one computer's desktop outside the shell. It answers 404 now. The
  one address for "open this computer" is `/app/browser?computer=<uuid>`
  (`computerViewerRoute` in `app/src/utils/constants.ts`), which is what a row
  on `/computers` loads. `/computers` itself is unchanged.
- **`/os` stays.** `/os?app=<id>` and `/os?settings=<tab>` are aliases. On
  boot the shell rewrites them in place (`replaceState`, no new entry) to
  `/app/<id>` and `/app/settings?tab=<tab>`. Every other query pair is kept
  byte for byte (so `computer`, `section`, anything unknown, and a value the
  parser rejected stay exactly as they were).
- **Billing deep links keep working.** `/os?settings=billing&upgrade=<tier>`
  (the pricing page, the in-app Billing links) and
  `/app/settings?tab=billing&upgrade=<tier>` both open Settings → Billing
  with the upgrade sheet. `upgrade` is dropped before Settings opens and
  `section=ai-credits` after it, and the URL becomes
  `/app/settings?tab=billing…` (§5 "Order", one-shot keys). Any other
  Settings link loses `upgrade` the same way.
- **Code's credit recovery link follows the plan.**
  `/os?settings=billing&section=ai-credits&reason=insufficient_credits` is the
  link Code shows outside an OS window when EZiL AI credits run out. Billing
  opens what its own summary calls for (`billingRecoveryAction`): the Standard
  upgrade on Free (Free includes Gemini 3.8 Flash only), and Add credits on a
  paid plan. Inside an OS window, Code asks through the Worker's billing
  bridge instead (`ui/Settings/billing-recovery.js`), and Settings opens with
  the same request in its launch context. No URL carries it.
- **Hosts that serve only `/os` are never rewritten.** The native Mac host
  (`provider: 'native-macos'`, which also refuses any query string) and the
  local runtime (`provider: 'local-vm'`) serve the shell at `/os` alone.
  There the shell never changes the path; Back/Forward still focus apps.
- No cookie is scoped to `Path=/os`, there is no service worker, and
  `app/next.config.ts` has no per-path CSP, so nothing else needs to know
  about the second path. `app/src/proxy.ts` needed no change.
- Assets are loaded from absolute `/os/...` URLs, so they resolve identically
  under `/app/<id>`. The Chromium suite serves the document only at `/os` and
  `/app/<id>` and fails on any request to a path it does not serve.
  Pre-existing and path-independent: `bundle.min.css` references jQuery UI's
  `images/ui-icons_*.png` sprites, which resolve to `/os/images/…` and are not
  shipped, so they 404 at `/os` exactly as at `/app/<id>`.

## 2. Link parameters

`parseAppLink(location, apps)` (`shell/ezil/app-link.js`) takes
`window.location`, a `"/path?query"` string, or the original bare `"?query"`
string. It returns `null` (open nothing) or
`{ id, initialTab?, project?, projectRejected?, pathRejected? }`.

- **Selecting the app.** Path form: the path names the app; an `app` key as
  well is a conflict (`null`). Alias form: `app=<id>`, or `settings=<tab>`
  alone for Settings. Settings' tab is `tab=` (path form) or `settings=`
  (alias form); both present and different is `null`. An unknown tab opens
  Settings at its default.
- **Duplicate keys reject the whole link.** Any repeated `app`, `settings`,
  `tab`, `project`, `repo` or `path` returns `null`.
- **Code's project** (`/app/code?project=<uuid>&repo=<uuid>[&path=<rel>]`,
  also accepted on the alias form). Parsed only; resolving it is a later
  lane. Both ids are required and must be lowercase canonical UUIDs
  (8-4-4-4-12 hex). Otherwise the project is dropped, Code still opens, and
  `projectRejected` says why: `project_missing`, `repo_missing`,
  `project_invalid`, `repo_invalid`.
  Result: `project: { projectId, repoId, path? }`.
- **A repository by its address** (founder 547ed35a, 2026-11-04):
  `/app/code?repo=<URL-encoded https repository URL>`, with no `project`.
  Navigation intent only: shape-checked here (https, no whitespace, query,
  fragment, userinfo, backslash or escape, at most 508 characters) and then
  canonicalised, authorised and resolved by the server
  (`app/src/server/works/repo-url.ts`): today a public
  `https://github.com/<owner>/<name>[.git]`, opened on the person's selected
  computer into the folder the computer's checkout returns. EZiL Git hosts are
  refused for now (`repo_url_unsupported`). A missing or private repository is
  "This repository doesn't exist." An address that is not plain https is
  `projectRejected: 'repo_url_invalid'`; beside a `project` it is
  `repo_invalid`. `path` is not read with an address.
  Result: `project: { repoUrl }`. Example:
  `/app/code?repo=https%3A%2F%2Fgithub.com%2FEZiLHQ%2Fezil-os.git`.
- **`path`.** A relative POSIX path, at most 255 UTF-8 bytes, segments
  matching `/^[A-Za-z0-9._-]+$/`, no `.` or `..` segment, no leading `/`, no
  backslash, no NUL/control character, no empty segment, and no
  percent-encoded separator (`%2F`, `%5C`, checked on the raw query value).
  An invalid path is dropped (the project is not) with `pathRejected`:
  `empty`, `encoded_separator`, `too_long`, `absolute`, `backslash`,
  `control`, `dot_segment`, `segment`.
- **Code's folder** (folder-url-sync, 2026-11-05): `/app/code?folder=<path>`,
  also on the alias form. Navigation intent only: `parseFolder` normalises it
  here, and the server walks it on the computer before anything opens
  (`worker/src/code-folder.ts`: outside the workspace, `.ezil/**` and a
  project's `projects/<uuid>/**` are refused; every component must be a real
  directory, never a link). Rules:
  - `<path>` is absolute (`/workspace/a`) or relative to `/workspace` (`a`,
    `./a`), the workspace root of an AWS computer and of a Cloudflare computer
    whose workspace is mounted. An unmounted Cloudflare computer's root is
    `/home/neko/project` (`REPO_OPEN_UNMOUNTED_ROOT`): there a `/workspace`
    link answers `outside` (default folder and the notice), and only an
    absolute `/home/neko/project/...` link opens. `/` may be written as is or
    as `%2F`; a space as `%20` (or `+`); a literal `+` as `%2B`; any other
    character percent-encoded as UTF-8. Spaces and Unicode are kept as they are.
  - `.`, empty segments and a trailing `/` go; `..` is resolved lexically, so
    `/workspace/a/../b` is `/workspace/b`. A `..` that climbs above `/` (or,
    relative, above `/workspace`) is `folderRejected: 'outside'`. Also refused:
    `empty`, `control`, `backslash`, `too_long` (2048 bytes, 64 segments, 255
    bytes a segment), `invalid` (a lone surrogate).
  - Beside `project`/`repo` (either form) the folder is
    `folderRejected: 'with_repository'` and dropped; the repository opens at its
    own folder with a visible notice. Until the server can confine a folder to
    the checkout, a folder is never sent beside a repository, and a local folder
    link never names one, so it never reaches Works or repo-open.
  - The address always WRITES the absolute path (`encodeQueryValue`: `/`
    readable). Precedence when Code mints: the address's folder, then this
    tab's record (`apps/code-folder.js`), then the computer's default.
  Result: `folder: '<absolute path>'` or `folderRejected: '<reason>'`. Example:
  `/app/code?folder=/workspace/sports/sports-web`.
- **Never read from the URL:** a ref, a user or account id, a token. (A
  repository address and Code's folder are read only as above.) Unknown keys are ignored by the parser and preserved
  in the address bar.
- **Writing `path`.** `/` is left unencoded in query values everywhere this
  codebase writes one (`appUrl` in `app-history.js`, `returnUrlFor` in
  `constants.ts`), so `path=src/main.ts` survives sign-in as written. A link
  that arrives with `path=src%2Fmain.ts` has its path dropped. Known
  asymmetry, by design of the server API: Next hands the page decoded search
  params, so a signed-out visitor's `src%2Fmain.ts` is re-serialised as
  `src/main.ts` on the way through sign-in and is then accepted.

## 3. Launch context (contract item 3)

The router calls `registry.launch(id, { ...registry.launchContext(ctx), initialTab?, view?, project?, historyMode })`.

- **`view`** is passed only for Code launched from a route (the boot's link,
  including a canonicalised `/os?app=code`, and Back/Forward):
  1. nothing if a Code window is already open: Back/Forward only focuses it
     and never resizes it. Its relaunch hook (`_ezil_relaunch`) still runs,
     with no `view`. The entry it lands on takes the view Code shows now
     instead (§5 "State"), so a reload of it reopens Code as it is on
     screen; else
  2. the view this history entry recorded (`history.state.ezilView`, when
     `history.state.ezilApp === 'code'`), else
  3. `'full'`.
  Rule 2 also applies to a reload, since `history.state` survives one. An
  entry written while Code was open records the view Code showed then, so a
  Code the user switched to windowed reloads windowed, whichever entry the
  switch happened on. This is this lane's reading of contract item 3 + 5.
  (Until 2026-10-30 an entry kept its recorded view while Back landed on it
  with Code open in another view; a reload then reopened the older view.)
- Dock, Start menu, App Store and Settings-drawer launches pass no `view`,
  `project` or `initialTab` (A2 decides Code's view). A click inside a
  window that a route opened does not inherit that route's keys
  (`gestureContext` in `registry.js`).
- **`historyMode`**: `'push'` (default: a user's click), `'replace'` (a route),
  `'none'` (restoring the native desktop's windows). See §5.

## 4. Single-instance relaunch (contract item 4)

Relaunching an app whose single-instance window exists calls
`el._ezil_relaunch?.(ctx)` on that window, after `showWindow()`, with the
same `ctx` object the caller passed. This also happens for a launch that
coalesced with one still opening. A throwing hook is logged and the launch
still returns the window. Settings keeps its existing `ezilActivateSettings`.

## 5. History (contract item 5)

`shell/ezil/app-history.js` is the only code that calls
`history.pushState`/`replaceState`. (`UIWindow.js` still contains Puter's
dashboard-mode URL code; it is gated on `window.is_dashboard_mode`, which
nothing sets.)

| Event | Effect |
|---|---|
| A user's click launches an app (dock, Start, App Store, Settings drawer, Settings → open a computer, spinner's "Settings") | **push** `/app/<id>` **before** the window is built; nothing if the address bar already names that app (its URL is rewritten in place only if the launch changed the app's own parameters, e.g. Settings opened at another tab). If the app does not open, the previous URL and state are put back (the extra entry stays, as a duplicate). A launch that resolves after a newer intent took the entry writes nothing for it ("Order" below). |
| Focus moves to another app's window | **replace** with that app's URL |
| A window closes | **replace** with the front app: the focused app window, else the visible one focused most recently, else `/os` |
| Code reports a view change (`ezil:app-view-changed`, `{appId, view}`) | **replace** state `ezilView` on the current entry, only if the entry is that app's |
| Code reports its folder (`ezil:app-params-changed`, `{appId: 'code', params, mode}`) | `mode: 'push'` (the person switched folder inside Code): **push** `/app/code?folder=<path>` (or bare `/app/code`), even when the address reads the same; `mode: 'replace'`: **replace** in place. Only if the entry is Code's, no click's launch is opening, and the params are Code's own keys with a normalised absolute folder. See "Code's folder" below. |
| Code's editor refused a Back/Forward (`ezil:app-history-undo`, `{appId: 'code'}`) | **traverse** back to the entry the editor still shows, once, only for the last traversal and only while the tab is still on the entry it landed on (Navigation API index); `detail.handled` says whether it did |
| Back/Forward (`popstate`) | focus that app's window, or launch it, with the entry's own parameters and `historyMode: 'replace'` (an already-open window gets no `view`, §3). If the window is open, the entry first takes the view it shows, in place, at the popstate itself ("State" below). Never closes a window, stops a computer, deletes state or pushes. An entry that names no usable app (`/os`, an invalid link) launches nothing. Either way, a launch still pending loses its say ("Order" below). |
| Boot with a link | **replace** (canonicalise) before launching; the billing link after its launch, its `upgrade` key already gone before it. Either launch is numbered ("Order" below). |

### Code's folder (folder-url-sync, 2026-11-05)

The address bar names the folder Code's editor shows, and each folder switch
made inside Code is its own history entry, so Back/Forward restore the folder
together with the address. Pieces: the Worker injects a bridge into
code-server's workbench document on both computers
(`worker/src/code-folder-bridge.ts`); `apps/code-folder.js` binds it;
`apps/code.js` announces; this module writes.

- **Why the shell pushes BEFORE the editor moves.** Measured in Chromium: a
  frame's own navigation that PUSHES shares its top-level part with the entry
  before it, so rewriting the address after it rewrites both (Back then shows
  the new address over the old folder). So the bridge cancels the editor's own
  push (Navigation API `navigate`, same document path, `folder`/`workspace`/
  `ew`) and asks the shell (`ezil.code.open`); Code announces `push`, this
  module pushes, and the editor is told to go (`ezil.code.go`) and REPLACES its
  document inside the new entry. The browser then files each editor document
  under its own entry, and Back/Forward reload it natively, through its own
  `beforeunload`. A browser without the Navigation API keeps the editor's own
  push; the address then follows each new document by `replace` (it ends right,
  but Back/Forward show the editor first).
- **What each switch writes.** A folder: `?folder=<path>`. Close Folder (the
  empty window), a workspace (several roots, a `.code-workspace`) or another
  scheme: bare `/app/code`, so a reload opens the default folder (the tab
  record is cleared or marked, as before). In a project's window, a folder
  inside its checkout writes the project's own keys alone (never `folder`
  beside them: §2 refuses that combination, so the shell never writes an
  address it would refuse on reload; a reload opens the project's folder),
  and one outside it is the person's own files (`folder` alone). Creating, renaming or deleting
  folders inside the root navigates nothing, so it writes nothing.
- **What a mint's first document writes.** The asked folder, or the default
  when nothing was asked: `replace` with that folder. A different one (the
  server refused the ask: `missing`, `symlink`, `outside`, AWS without the
  host walk: `unverified`, …): nothing; the visible notice says so and the
  address KEEPS the asked folder, so a reload or Try again asks the server for
  it again. An invalid link folder (`folderRejected`) asks nothing, says so,
  and the address then follows the editor.
- **Back/Forward.** The route hands Code the entry's `folder`. The browser is
  given `ROUTE_SETTLE_MS` (800 ms) to start restoring the editor (the bridge
  says `ezil.code.leaving` at once); if the editor does not move and still
  shows another folder, Code navigates it IN PLACE (`location.replace`, so its
  veto still runs) — but only to a folder this window's editor has already
  shown (walked by a mint, or opened in Code). Any other folder is never opened
  from an address: the address follows the editor instead.
- **Unsaved work.** Nothing here removes or re-inserts the editor frame. Every
  switch is a navigation of the live document, so code-server's own
  `beforeunload` (its veto while a backup is pending) runs. If the person
  answers "Stay", Chromium keeps the editor but still moves the address
  (measured); `LEAVING_SETTLE_MS` (3 s) after `leaving` with no new document,
  Code asks this module to undo that last traversal (`ezil:app-history-undo`),
  so the tab is back on the entry the editor shows and Back can be asked
  again. With no traversal to undo (an editor's own switch it then refused),
  the address is rewritten to what the editor shows. Known limit (independent
  review): `leaving` is sent at `beforeunload`, before the browser shows its
  dialog, so a "Stay" answered after more than 3 s leaves the address on the
  new entry for a few seconds until the address follows the editor again
  (measured: healed by about 10 s; no entry lost or rewritten).
- **Reload, reconnect, sign-in.** The address carries the folder, so a reload
  mints with it; a re-mint (restart, reconnect, Try again) asks for the folder
  the window shows; a signed-out link keeps its query through sign-in (§2
  "Writing `path`" applies to `folder` too).

Tests: `app-link-test.mjs` (parser vectors), `app-history-test.mjs`
(push/replace/refusals, the undo), `apps/code-folder-test.mjs` (open/go/
leaving, the fallback flag), `apps/code-test.mjs` (link folder over the tab
record; never with a project), `apps/code-history-browser-test.mjs` (Chromium,
the real bridge script: link, switch, Back/Forward, reload, reconnect, close,
workspace, nested, Unicode, relative, invalid, missing, repository, the veto),
`worker/src/code-folder-bridge.test.ts` (the bridge and where it is injected).

Scope and open gates (2026-11-05):

- **In this change: the person's own folders.** `?folder=` alone, in both
  directions, on both computers. The bridge rides the Worker: the Cloudflare
  code host, and the AWS code port. Verified against real code-server 4.141
  from the live desktop image (`e2e/code-folder-url-image.sh`) and in Chromium.
  The staging deploy and its signed-in acceptance are the release owner's step.
- **AWS link folders.** An AWS computer walks `folder` only with the host
  agent's `folder` op, which ships in an AMI. Until then the server answers
  `unverified`: the default folder opens with the notice, and the address keeps
  the ask. Code→address sync, Back/Forward and Close Folder need no AMI.
- **Repository links are unchanged.** `repo=`/`project=` open the
  server-authorised folder W, with the checkout at `W/repository`, exactly as
  before. `folder=` beside them is refused (`with_repository`).
- **Not implemented: the checkout as Code's folder, and repo+folder.** With
  workspace trust off (today), a repository's own `.vscode/settings.json` at
  Code's root applies: its terminal profile and env run when a terminal opens.
  Measured with trust on, using `e2e/code-trust-spike.sh` with the live image
  and a marker repository:
  - Restricted Mode keeps the checkout inert, but there is no terminal and
    there are no tasks until the person trusts it. Trusting it applies the
    repository's settings.
  - Trust is inherited from the longest trusted parent, and only trusted
    folders are stored. So once the person trusts `/workspace`, every checkout
    under it is trusted.
  - A checkout opened from a path outside `/workspace` stays restricted.
  - The choice is a product decision, still pending:
    - Restricted Mode with per-checkout trust as consent. This needs trust on
      for every user, checkouts outside `/workspace`, and an image and AMI.
    - W stays Code's folder, and the terminal starts in the checkout.
  - A repo+folder walk (no-follow, inside the checkout) comes after that
    decision.

Why the push happens first: in Chromium a frame navigation is filed under
the entry that was current when it started. The Code and Browser windows
start their iframes' navigations while they are built; committing after a
later push, those navigations pruned it (measured: `history.length` 3 → 2,
and Back skipped the app).

### Order: only the latest intent decides

Launches resolve out of order: a click on Code, whose window is slow to
build, then a click on Settings, which opens first. `app-history.js` numbers
every intent as it happens (one counter per controller, never reset): a
click's launch (`begin`), Back/Forward (whatever entry it lands on, `/os`
included), a route launch the boot starts (`route`), and a close or a focus
it writes for. A click, Back/Forward or boot route is also a **launch**
intent.

**What a pending launch may still write is decided by the entry's owner,
not by the latest number.** The current entry belongs to the intent that
last **took** it: wrote it (a click's push, or its replace in place when the
app's own parameters changed; a close or a focus that renamed it) or moved
to another entry (Back/Forward). An intent that wrote nothing took nothing:
a click on the app the entry already names, at the same parameters (while
that app's launch is still opening, it coalesces with it and shares its
window), a close behind the front window, the boot's `route` itself. A
pending launch keeps the owner it began under (its own click, if it took the
entry; else the owner it found) and writes for the entry only while that
owner still holds it. Its own late write (`end`, `commit`, `adopt`) takes
nothing. A failed click gives the entry back to the owner before it. (Until
2026-10-30, `commit` and `adopt` stood down once any newer intent had been
numbered. A click on Settings itself, made while the billing link opened
Settings, wrote nothing, yet it left the boot's entry uncanonicalised with
`upgrade` on it, and a reload reopened the upgrade sheet.)

**Which launch has the front is decided by the newest launch.** The newest
launch intent decides which launch names its app when it opens, and whose
window's late focus counts. A newer launch that took nothing still takes the
front, because its window is shown and re-asserted.

| Pending | When it resolves it writes | only if, since it began |
|---|---|---|
| A click's launch that opened a window (`end(el)`) | that app's URL (replace), if the entry does not already name it | it is still the newest launch (no newer click, Back/Forward or boot route): its window is in front. A close in between does not stop it. A newer click on the same app names the same URL itself. |
| A click's launch that opened nothing (`end(null)`) | the URL and state it replaced, and gives the address bar back | no newer intent took the entry (a close included: it has already named the front app), and it is still the newest launch. A newer launch that took nothing defers it: that is a click on the same app, which shares its window and outcome. When that launch fails too, the give-back runs with its own. The app's own parameters go back only if no later launch has set them. |
| A Back/Forward or boot route launch (`commit`), and the billing link's `adopt` after it | the entry's app and parameters, in place (`adopt`: the canonical spelling without the consumed keys) | no newer intent took the entry. A click on the app it opens, at the same parameters, wrote nothing and does not stop it. |
| A launched window's own late focus, until its launch settles | that app's URL (replace) | it is still the newest launch |

- **A launch that stands down writes nothing**: no push, no replace, no
  rollback, and it is not recorded as a focus either, even when its window
  ends up in front. The address bar names that window at its next focus
  that counts.
- **A failed launch gives back.** A click's launch that fails while it
  still holds the entry and is the newest launch is undone: the URL and
  state it replaced, and the address bar goes back to the intent it took
  it from. If that is an older click's launch still pending, that launch
  decides again (its `end`, its window's late focus and its `ensureOnTop`
  count). If that launch has failed meanwhile, it gives back in turn,
  provided the entry is still the one it held. So three clicks that end
  Settings fails, Code fails, Desktop opens leave `/app/browser`, and two
  that both fail leave the URL from before them, in either order. A close
  or Back/Forward in between ends the chain: nothing is given back over it.
- **Settling.** UIWindow focuses a restored window 80ms after `showWindow`,
  and `ensureOnTop` (`registry.js`) re-focuses a launched window at 120ms.
  Neither is the user's. Until `ensureOnTop` has run (it calls
  `settled(el)` on every path), a focus of that window counts only while its
  launch is the latest launch intent (a window two launches resolved with,
  in either order, belongs to the newer one). Every other focus counts as
  before.
- **The front window follows too.** `ensureOnTop` of a launch that a newer
  click or Back/Forward has superseded (`superseded(el)`) does not re-focus
  its window, so it cannot take the front back from the newer launch's
  window. The newest launch's own `ensureOnTop` always runs, and still
  overrides a late focus that landed on top of it.
- While any click's launch is pending, focus events write nothing (as
  before: the new window focuses itself while it is built, and a late focus
  of another window cannot be told from a click).
- **The boot's own route launches are numbered too** (`route`): its link
  and the billing link, as Back/Forward is. A click made while either opens
  decides if it takes the entry, by pushing or by rewriting it: the
  launch's `commit` writes nothing, and nor does the billing link's `adopt`
  after it. A click that failed gave the address bar back, and then both
  write. A click on the app being opened, such as Settings itself while
  the billing link opens it, writes nothing, so it takes nothing: the link
  still canonicalises its own entry to `/app/settings?tab=billing`.
- **One-shot keys.** The billing link's `upgrade` key opens the checkout
  or upgrade sheet. It leaves the address bar before the launch
  (`consume`), whatever happens next. `openUpgrade` travels in the launch
  ctx, so no entry, the boot's included, keeps the key for a reload to
  open the sheet again. This holds for every Settings link, not only the
  billing one. A plain link's canonical form keeps every other key,
  including `tab`, so `/os?app=settings&tab=billing&upgrade=pro` would
  otherwise reload as a billing link with its sheet. `section` is
  different: it is a place on the page,
  not an action (Billing focuses the AI credits card; no sheet, no
  request). Billing reads it from the address bar while it opens, in
  either spelling of the link (`settingsAliasSearch`, b5ca3501), so it
  stays until `adopt`. A click that takes the boot's entry while Settings
  opens leaves the entry behind with `section` on it, in the alias
  spelling (`/os?settings=billing&section=ai-credits`). A reload of that
  entry, or a Back to it that opens Settings anew, focuses the card again.
  That is the entry's own meaning, and never a sheet. Carrying `section`
  in the ctx instead would move Billing's reader for no change in what
  anyone sees. Unknown keys (`x=1`) stay, as everywhere (§2).

Known limits, not changed here:

- A superseded launch's window still takes the front with its own focus
  while it is built (UIWindow). If that happens more than about 120ms after
  the newer launch opened, after the newer `ensureOnTop` has run, it stays
  in front while the address bar keeps the newer intent, until the next
  focus that counts. A route launch's new window (Back/Forward, the boot's
  links) is the exception: no hold covers it and it is not settling until
  its `commit`, so its focus while built also writes its URL (the address
  bar follows the front). If the newer launch's `ensureOnTop` has not run
  yet, it puts both back (app-link-test, the boot's links held open).
- If the newer launch fails only after the older launch's `ensureOnTop` has
  already stood down, nothing re-asserts the older launch's window against
  a late focus of some other window.
- A click on a window that is still settling after a newer launch is
  ignored until it settles (at most 120ms).
- A launch that never resolves keeps every focus write off, as before.
- A failed launch's pushed entry stays behind the URL it gave back, as
  before (the current entry is rewritten, not removed). Back to it launches
  that app again.
- A reopen that coalesces with a launch whose window was closed meanwhile
  (`launchSingle`) resolves with that closed window, so the URL names an app
  with no window open.
- A plain click on Settings that coalesces with the billing link's launch
  shows Settings at its default tab (`ezilActivateSettings`). The entry is
  canonicalised to `tab=billing`, so a reload opens Billing. Base ba36b095
  behaves the same.

Tests: `app-history-test.mjs` ("order": the coordinator's two cases, three
launches in every end order with every open/fail outcome, the failure
cascade spelled out (with a close ending it, after both clicks or between
them), late focus, close and reopen, closing another window, a close that
renames nothing, Back and Forward while a launch is pending, overtaken Back
launches, the boot's link and billing link overtaken by a click, a click on
Settings itself while the billing link opens it, the independent review's
interleavings N1-N11 wired as `boot.js` calls `route`, `consume`,
parameters, positive controls) and `app-link-test.mjs` (the bundle through
`registry.launch`: a slow open, the 80/120ms focuses run by hand one at a
time, a Back launch; the address bar and the focused window are checked
after each; and through `boot.js`, its link and billing link held open
while a click lands: on Code, on Settings itself, or none. The address bar
Settings' `open` sees has no `upgrade`. With billing on, a reload of the
entry each race leaves hands Settings no `openUpgrade`, and a fresh link
hands it exactly once; a plain Settings link with `tab=billing&upgrade=pro`
loses the key before its launch and reloads with no `openUpgrade`).

Tests for "State" (the entry follows the screen): `app-history-test.mjs`
covers stand-in windows with and without `_ezil_view`: Back/Forward to an
open window, one that reports no view, a value that is not a view, an
accessor that throws, each write path listed above, and adopt as the
control. `app-link-test.mjs` runs the real bundle, with code.js's own full
view, top bar, relaunch hook and view event, nothing stubbed:
- E1 full from `/app/code`; Settings pushes E2; a focus of Code renames E2;
  Restore window on E2. Back to E1 leaves Code windowed and E1 says
  `'window'`. A reload booted from E1's URL and state opens Code windowed.
- The same for Forward, and both with no Restore (full) as the control.
- A click right after Back that makes the Back launch stand down.
- Back to a closed Code (its recorded view, `'full'` and `'window'`).
- Code minimised from full view.
- A failed click on Settings while Code changes view.
- Focus, close and click on Code's icon, each with a reload.

`code-test.mjs` pins `_ezil_view()`: `'window'` at open, `'full'` in full
view and while minimised from it, `'window'` when restored.
`app-link-browser-test.mjs` (Chromium) covers Back, Back, reload with Code
windowed, and full as the control.

**URLs written.** `/app/<id>` plus the app's own parameters (Code's
`project`/`repo`/`path` from its link and `folder` from its link or its editor, Settings' `tab` from its launch) plus
page-level `computer` (captured once at boot; the server picks the computer
from it on reload). Synthesised URLs carry only validated values.

**State.** Every write merges into `history.state`: unknown keys are kept
(Next.js keeps `__NA` and its route tree there, and its popstate handler
reloads the page on a non-null state without `__NA`; a later lane may add
e.g. `ezilProjectLaunchIntent`). Known keys: `ezilApp` (the entry's app) and
`ezilView` (that app's view; removed when the entry's app changes).

**The entry follows the screen.** Whenever this module writes an entry
naming an app whose window is open, `ezilView` is the view that window
shows at that moment. It is read from the window itself
(`el._ezil_view()`, Code's full-view state; see `docs/APP-CODE-FULL-VIEW.md`
§1). It is never a copy kept here, because a copy drifts: an open is not
announced, and a minimise is not a change of view. A window that reports no
view (every app but Code, a value that is not a view, an accessor that
throws) leaves the entry with no `ezilView` rather than a stale one.

- **Where.** Back/Forward landing on an open app writes in place, at the
  popstate itself, before its launch. A launch that then stands down (a
  click before its `commit`) leaves the entry right too. The same rule
  covers a route's `commit`, a focus, a close that names the front app,
  `sync`, a click on an app already open (its push), the in-place rewrite
  of a click at new parameters, and a failed click's give-back. (While that
  click was pending, the address bar named the clicked app, so a change of
  view then was recorded nowhere.)
- **Order.** None of these is a new intent, and none changes "Order" below.
  The popstate write is Back/Forward's own, made when it takes the entry.
  Every other write is one that "Order" already allows.
- **What keeps its recorded view.** An entry whose app has no window keeps
  it: the boot's `adopt` (a reload), and Back/Forward to a closed app, which
  launches with it (§3 rule 2). Code's `'full'` while minimised from full
  view is its desire (it re-enters full view when shown), not the
  `ezil-fullbleed` class, which is off while it is hidden.
- **Known limits.**
  - A click on a Code that is not open pushes its entry before the window
    exists, with no view. Nothing writes that entry again until the next
    focus, close, view change or traversal. So a reload of a dock-opened,
    windowed Code, before any of those, still opens full (§3 rule 3).
  - Entries behind the current one are refreshed when Back/Forward lands on
    them in the same document. After a reload, Back to such an entry is a
    full document load (see "Next.js" below), which opens its app with the
    view the entry recorded when it was last written.

**Events this relies on**, emitted by `shell/src/UI/UIWindow.js`:
`ezil:window-focus` (`{window}`, from `$.fn.focusWindow`) and
`ezil:window-closed` (`{window, app}`, from `delete_window_element`, the
funnel every close goes through). A2 dispatches `ezil:app-view-changed` and
never calls history APIs. The Code window also exposes `el._ezil_view()`
(`shell/ezil/apps/code.js`), which this module reads whenever it writes
that window's entry ("State" above).

**Next.js.** `/os` and `/app/<id>` are App Router pages. After hydration
Next patches `pushState`/`replaceState`, but a state that already carries
`__NA` takes the patch's pass-through branch
(`next/dist/client/components/app-router.js`). Every write here merges
`history.state`, so it does: Next's router is NOT told about these URL
changes and keeps the boot URL as its `canonicalUrl` until a Back/Forward,
when its own popstate handler traverses to `location.href` with the entry's
route tree (the tree of the document that wrote it).

- 🔴 Known risk: any Next router action on these pages (`router.refresh()`, a
  server action, a client `<Link>` navigation) would make Next's history
  updater write its stale `canonicalUrl` back into the address bar. Today
  the shell pages trigger none; their only `<Link>`s are on the stall and
  could-not-open screens, which leave the page.
- Deliberately not done: handing Next a state without its keys, so its
  patch re-adds them and dispatches a `restore`, would keep its router in
  step but run that router on every focus change. Without a real Next run
  proving the restore never refetches (a different route's tree would
  remount the page and destroy the shell), this lane did not take that on.
- Back/Forward to an entry written by a document that has since been
  reloaded is a full document load, which boots the shell at that entry's
  URL. Correction (3 Nov 2026, §9): measured in Chromium without Next's
  router, Forward after a reload to an entry the old document pushed was a
  same-document traversal of the reloaded document. Popstate focused or
  launched the entry's app, and no document was loaded. The suite models
  Next's `__NA` state keys, but Next's own popstate handler was not
  exercised. Under the real Next router this may differ, so neither outcome
  is assumed.

## 6. Sign-in return URLs

The `/os` page builds its return URL from the allowlisted literal
(`/os` or `/app/<id>`) plus the request's query (`returnUrlFor`), never from
the raw request path. `safeReturnUrl` (`app/src/utils/constants.ts`), used by
the login page, the login action, `/auth/callback`, `/auth/confirm` and the
Auth0 flow:

- accepts only this app's own return pages, with their query and hash:
  `/os`, `/app/<allowlisted id>`, `/computers`, `/billing/return`
  (`/computer/<uuid>` was one until that page was removed on 25 Nov 2026;
  it is now case 5);
- rejects `//`, `/\`, any backslash, schemes, control characters and
  whitespace. The path must equal an allowlisted page, which is also what
  refuses dot segments (`/app/../admin`) and encoded separators or dots
  (`/app/%2e%2e/x`, `/os%2fadmin`). The query is data (`%2F` there is
  ordinary encoding);
- has three outcomes: nothing supplied → `/os`; a failed `/app…` path → `/os`;
  anything else that failed → `/computers` (unchanged from before, and
  asserted by the Auth0, confirm and login tests).

The rule is five numbered cases, in this order, each commented in
`constants.ts` and pinned by its own test (`constants.test.ts`,
"compatibility decisions"):

| # | Input | Lands on |
|---|---|---|
| 1 | nothing: absent, `''`, `[]`, `['']` (a repeat counts by its first value) | `/os` |
| 2 | hostile shape: a scheme or non-path, `//`, `/\`, a backslash anywhere (query included), a control character or whitespace | `/computers` |
| 3 | a return page: `/os`, `/app/<registry id or alias>`, `/computers`, `/billing/return` | itself, byte for byte, query and hash included (`path=src/main.ts` keeps its `/`) |
| 4 | any other path under `/app` (`/app`, `/app/`, `/app/unknown`, `/app/Code`, `/app/../x`, `/app/%2e%2e/x`, `/app/code%2fx`, `/app/code%5cx`, `/app/code/x`) | `/os` |
| 5 | any other path (`/apps`, `/app%2fcode` included) | `/computers` |

Case 2 is decided before case 4 on purpose: `/app\..\admin` or `/app/code`
followed by a tab is a smuggling attempt, not an `/app` path the list could
not vouch for, so it lands on `/computers`. Case 2's `/computers` is also
asserted by four other suites, each with hostile or foreign input only:
`app/src/app/login/page.test.ts`,
`app/src/app/auth/auth0/callback/route.test.ts`,
`app/src/server/auth/auth0.test.ts` and
`app/src/app/auth/confirm/confirm-route.test.ts` (measured: case 2 → `/os`
turns all four red). None of them feeds a well-formed path that is not a
return page, so case 5, the new rejection, is pinned by `constants.test.ts`
alone (case 5 → `/os` leaves all four green).

**Compatibility with the rule before `/app/<id>`** (base `74ed2c92`: any
value starting with `/`, except `//` and `/\`, with no control character or
whitespace, came back as given):

| Path that base kept | Now | Why | Sent by anything in this repo? |
|---|---|---|---|
| `/` | `/computers` | Not a return page. `/` itself sends a signed-in visitor to `/os`, and a sign-in with no `returnUrl` lands on `/os` too. | No |
| `/pricing` | `/computers` | Marketing page. The pricing CTA sends `/os?settings=billing&upgrade=<tier>`. | No |
| `/login` | `/computers` | Would loop. | No |
| `/admin/*` | `/computers` | Admin pages are not return pages. `/admin/telemetry` sends a signed-out visitor to a bare `/login`. | No |
| `/os/`, `/os/<anything>` | `/computers` | Whole-path match: the shell is `/os`, exactly. | No |
| `/computers/` | `/computers` | Same page, without the slash. | No |
| `/app/<anything not allowlisted>` | `/os` | Case 4. Base kept it and the page then answered 404. | No |
| a backslash past the start (`/os?x=\y`, `/app\..\admin`) | `/computers` | Case 2 (base refused only a leading `/\`). | No |
| `/os%2fadmin`, `/os/../admin`, `/api/…`, `/auth/…` | `/computers` | Not return pages. | No |

The producer audit behind the last column (grep for `returnUrl=`,
`getReturnUrlQueryParam`, `RETURN_URL_PARAM` and `next=` in `app/src`,
`shell/ezil`, `landing`, `e2e`, `worker/src`): the `/os` and `/app/[appId]`
pages (`returnUrlFor` of the allowlisted literal), `computers/layout.tsx`
(`x-pathname`: `/computers`),
`billing/return/page.tsx` (`/billing/return?session_id=…`), the pricing CTA
(`/os?settings=billing&upgrade=<tier>`), `EZIL_ID_SIGN_IN_URL`
(`/auth/auth0/login?returnUrl=/os`), and the e2e scripts (`/computers`,
`/os`, `/os?settings=billing&upgrade=pro`). Every one is a case-3 page. Not
auditable from here: the `next` that Supabase's hosted email templates put
on `/auth/confirm` links. An absent `next` lands on `/os`.

### After sign-in: what each return opens (review, 2026-10-30)

Sign-in returns to the exact path and query: `/app/code?…` and
`/app/desktop?…` come back as written (`app/src/app/os/page.test.ts`, which
also runs the return through the shell's parser and `routeLaunchContext`).
The shell then rewrites `/app/desktop` to `/app/browser` in place (§9).
The return is a full document load, and the boot then opens the linked app
from the URL alone, with no click:

| Return to | The boot opens | What that open does |
|---|---|---|
| `/app/code` | Code, in full view (§3: a route with nothing recorded is `'full'`) | `code.js` `start_boot()` on open → `mintCodePreviewUrl` → `session.cancellableWake` → the server's `ensure()`, which **starts a stopped computer** |
| `/app/desktop`, `/app/browser` | the Browser, no view | `desktop-window.js` `start_boot()` on open → `session.openDesktop` → `cancellableWake` → `ensure()`: **starts or wakes the computer** |
| `/app/preview` | Preview (shell-local, so it resolves on the web) | `preview.js` `start_boot()` → `session.previewUrl` → `cancellableWake` → `ensure()`: **starts the computer** |
| `/app/settings`, `/app/app-store` | that window | nothing on the computer (Settings → Billing only reads) |
| `/app/files` | Files, on that folder | one `list`; a stopped computer shows its own state and is never started |
| `/app/secure-browser` (web) | nothing (native-only) | nothing |
| `/os` | nothing (login opens nothing, W3) | nothing |

**Finding: yes, a return path starts a computer without a click.** Every
page load at `/app/code`, `/app/desktop`/`/app/browser` or `/app/preview`
starts a stopped computer: a sign-in return, a reload, a bookmark, a
restored tab, and Back/Forward to the entry of a window that is no longer
open (§5 launches it). Not changed here, because it is not a clear bug:

- It is the behaviour `/os?app=<id>` already had at base (`boot.js` launched
  the linked app on boot), and §1/§3 make `/app/<id>` that same link.
- What is new is how often the address bar carries such a link: the shell
  now writes `/app/<id>` for the app in front, where base left `/os` in
  place. A reload of an ordinary session used to open nothing; now it
  reopens the front app and, for Code, the Browser and Preview, starts the
  computer.
- Settings → Stop closes every window on the computer first, so this tab's
  own address bar falls back to `/os` (or the app still in front). Earlier
  entries keep their `/app/browser` URLs, so Back to one relaunches the
  Browser. `session.holdAfterStop` blocks only hover warms; any window open
  releases it, a route launch included.
- Contrast for the owner: since lane A2, Code's return-from-away check no
  longer starts a stopped computer (docs/APP-CODE-FULL-VIEW.md §4), but
  reloading `/app/code` after an idle stop, or a stop from another device,
  does.
- A shell rebuild (`ensure_intact`) never relaunches from the URL
  (`appLinkHandled`), and Billing's deep link never touches the computer.

Owner decision (not taken here): keep it, or have a page load that starts
at a compute app ask before starting a stopped computer.

## 7. Known gaps and hand-offs

Closed at integration (branch `feat/os-app-code-20261030`, 2026-10-30):

- Billing's AI-credits deep link works on the path form:
  `shell/ezil/ui/Settings/tabs/billing.js` reads the query through
  `settingsAliasSearch`, so `/app/settings?tab=billing&section=ai-credits`
  opens the card exactly as `/os?settings=billing&section=ai-credits` does
  (`billing-test.mjs`). Billing reads the boot URL: Settings calls
  `onActivate` before its window resolves, and the route's history write
  comes after that. Only `upgrade` leaves the address bar before the launch
  (§5 "Order", one-shot keys).
- The stale "`/os` is one URL" comments in `shell/ezil/ui/app-drawer.js` and
  `shell/ezil/ui/Settings/index.js` are corrected.
- `appearance-browser-test.mjs`'s fixture serves `/app/<id>`, which its
  reload now requests.
- CI runs `app-history-test.mjs` and `full-view-test.mjs` (the "Shell unit
  suites" list in `.github/workflows/ci.yml`).

Still open:

- In-app links `href="/os?settings=billing…"` (`Settings/tabs/computers.js`
  609, 615 (Round 6's held-computer Upgrade), 688, 802;
  `Settings/tabs/usage.js` 39) and `/os` links in
  `app/src/app/billing/return/*`, `app/src/app/computers/_components/select-computers.tsx`
  still work through the alias, as full document loads.
- Settings does not report tab changes, so a URL's `tab` reflects the tab it
  was opened at.
- A page load at a compute app's URL starts a stopped computer with no
  click (§6, "After sign-in"). Owner decision.
- A click on a Code that is not open pushes its entry with no view, and a
  reload before any later write of that entry opens Code full, though Code
  opened windowed (§5 "State", known limits).
- Launch order (§5, "Order"): a superseded launch's window that is built
  more than about 120ms after the newer launch opened still takes the front
  (UIWindow's own focus) without the address bar, and a reopen that
  coalesces with a closed window's launch names an app with no window.
- The committed bundle (`app/public/os/`) does not match the sources
  (`shell/build-shell.sh --check` fails), so CI's shell job stops at
  "Committed bundle matches source". Regenerating it is a separate step.

## 8. Visual choices

None. This lane changes no pixels.

## 9. The Browser's address, and shared links (3 Nov 2026)

The founder asked for `/app/browser`, not `/app/desktop`: the app is a
browser, and "desktop" read as the whole OS. The app streams a full X
session, but its only focusable app is Chromium (`FOCUS_APPS` in
`desktop-window.js`). Its name is already "Browser" in the registry and in
the server's `SHELL_APPS`.

- **The id stays `desktop`.** It is DOM and wire plumbing:
  `.window[data-app="desktop"]`, telemetry sites, `SHELL_APPS` and the
  tests. Only the address changes. `routeName` (`app-link.js`) reads
  `ALIASES` backwards, and `appUrl` and `canonicalUrl` (`app-history.js`)
  write through it, so every URL the shell writes says `/app/browser`.
- **Legacy links keep working.** `/app/desktop`, `/os?app=desktop` and
  `/os?app=browser` parse to the same app. The boot rewrites them in place
  (`replaceState`, no new entry), keeping every other query pair and the
  hash byte for byte, as §1 does for any alias. Hosts that serve only `/os`
  are still never rewritten.
- **No server change.** `isShellAppId` and `safeReturnUrl` case 3 already
  accepted both spellings, and `returnUrlFor` keeps the path through
  sign-in. `/app/desktop` therefore returns to `/app/desktop` and is
  rewritten after the boot.
- **A shared link is the address bar.** There is no share or copy-link
  control. It grants nothing: the server checks the session and the
  computer's owner exactly as for any page load.
- **What the "OS desktop" still means.** Wording about the computer or the
  OS session ("Starting your desktop", the troubleshoot restart copy) is
  not the Browser's and is unchanged.

Measured in `shell/ezil/browser-route-browser-test.mjs`. That suite runs
in Chromium with the real bundle and the app's real `constants.ts` rules.
Its gate, its computer lookup and its sign-in are labelled fixtures, not
EZiL ID:

| Case | Result |
|---|---|
| Fresh `/app/browser?x=1`, signed out | `/login?returnUrl=/app/browser?x=1`; after sign-in, `/app/browser?x=1` with one Browser. Nothing is started before sign-in. |
| The same link, already signed in; refresh | `/app/browser`, one Browser, no new entry |
| `/app/desktop?computer=<own>&x=%41#top`, `/os?app=desktop`, `/os?app=browser&x=1` | rewritten to `/app/browser…` in place, query and hash kept |
| Back/Forward between the Browser and Settings, and after a reload | the entry's app is focused or launched, nothing is closed, never a second Browser. Forward after a reload was a same-document traversal in Chromium (§5, "Next.js"; Next's own popstate handler not exercised). |
| `/app/code?project=…&repo=…&path=src/main.ts` | unchanged |
| `/app/unknown`, `/app/Browser`, `/app/browser%2fx`, `/app/desktop.`, `/app/__proto__` | 404, nothing started |
| Another user's computer in the link (`?computer=<A's>` opened by B), signed in or after sign-in | the gate's "Couldn't open your computer"; nothing is started, and neither A's computer nor B's own is substituted. The real page is pinned by `os/page.test.ts` ("does not substitute another computer for an unowned target"). |
| A's link, signed in as A on another device | A's Browser |
| Forged return targets (`//evil.example/…`, `https://evil.example/…`, a backslash, `/app/unknown`) | `/computers`, `/computers`, `/computers`, `/os`; never another origin |

Open, and not changed here:

- **A page load at `/app/browser` (or `/app/desktop`) asks to start the
  signed-in user's own computer with no click** (§6, "After sign-in"): one
  request, then one retry. Opening the Browser from a shared link is
  therefore a compute start. It is only ever the user's own computer, never
  a second one or another user's. Whether such a load should ask first is
  still an owner decision.
- **A link copied from a session that picked a computer carries
  `computer=<uuid>`** (`PAGE_KEYS`). For anyone else it lands on "Couldn't
  open your computer… try again", which can never succeed for them. It is
  safe, but it is not the Browser they expected. A fix belongs to
  `app/src/app/os/page.tsx` (an explicit-click page, never a silent
  fallback to the default computer) and is not made in this lane.
- **The hash through sign-in** is the login page's behaviour. The browser
  carries `#frag` to `/login`, and the fixture's form drops it. The real
  login and callback pages decide this.
