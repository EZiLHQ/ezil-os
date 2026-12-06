# `worker/sidecar` — the browser's narrow automation surface

A small Node service, baked into the desktop image at `/opt/ezil-sidecar`,
launched by `scripts/start-neko.sh` (`launch_browser_sidecar`) after the boot
readiness verdict is already decided.

```
Chrome (neko desktop) ──CDP──▶ 127.0.0.1:9222        loopback only, never exposed
                                     ▲
                       playwright-core connectOverCDP
                                     │
 sidecar (this) ────────────── 0.0.0.0:9223          reached by sandbox.containerFetch
```

## The one rule

**There is no CDP passthrough verb, and none may be added.** Not `evaluate`,
not `raw`, not `send`, not "just forward this one command". CDP is
unauthenticated and total: whatever can speak it reads every page, exfiltrates
the profile's cookies, and runs arbitrary JS in any origin the browser has ever
been logged into. The sidecar's entire value is that the surface reachable from
outside the container is the verb list below and nothing else. A passthrough
verb does not extend it, it deletes its reason to exist — at which point the
CDP port might as well have been bound to `0.0.0.0` and the sidecar deleted.

`/navigate` refusing `javascript:` and `data:` is the same rule: both are
arbitrary script execution wearing a URL.

## The wire is pinned, not described

`EZiL-Works: apps/api/src/routes/mcp/browser-sidecar.contract.json`.

That file is the contract. This README is commentary. The producer lives here,
the consumer lives in the other repository, and neither describes the wire in
prose — both assert their own types against the same JSON, because the failure
this prevents (a client and a server agreeing on nothing, with a fully green
client suite) is on the record in the legacy Universe MCP.

`worker/src/browser-sidecar-contract.test.ts` is this side's assertion.

## Verbs

| Verb | Request | Response |
|---|---|---|
| `GET /health` | — | `ok, chromeConnected, cdpUrl` |
| `POST /navigate` | `url` | `ok, url, title` |
| `POST /snapshot` | — | `ok, snapshot, url, title` |
| `POST /click` | `ref` | `ok, url` |
| `POST /type` | `ref, text, submit?` | `ok, url, redacted` |
| `POST /get_text` | `ref?` | `ok, markdown, url` |
| `POST /screenshot` | `ref?, fullPage?` | `ok, pngBase64, sha256, byteSize, width, height` |
| `POST /console` | `level?` | `ok, entries` |
| `POST /network` | `filter?` | `ok, requests` |
| `POST /wait_for` | `text?, time?` | `ok, matched` |

Errors are `{ok:false, error, detail?}` with `error` one of `chrome_unreachable`,
`bad_ref`, `stale_ref`, `navigation_failed`, `timeout`, `bad_request`.

A verb-level failure answers **HTTP 200** with `ok:false` — the contract makes
`ok` the channel, and folding verb failure into transport failure is how a
caller ends up reporting "the sidecar is down" for a typo in a ref. Only
genuinely non-contract conditions (unknown path 404, wrong method 405,
oversized body 413) use a non-2xx status, and those carry the error shape too.

## Perception model: snapshot first

`/snapshot` returns an accessibility tree with exact refs — roughly 200–400
tokens where a screenshot is 3 000–5 000, and the ref is exact where a
coordinate is approximate. `click` and `type` take refs, so the agent never
guesses a selector. `/screenshot` is the escape hatch for genuinely visual
questions, not the default way to look at a page.

**Refs are valid only within the snapshot that produced them, and they reset on
navigation.** The sidecar remembers which refs it issued and under which
generation, so:

- a ref it never issued → `bad_ref` — you guessed;
- a ref from an earlier snapshot, or one whose element has gone → `stale_ref` —
  re-snapshot.

Collapsing those two would make a recoverable state look like a mistake.

## Redaction

A value typed into an `input[type=password]` must never appear in **any**
response — not in `/type`'s echo (there is none; `redacted: true` says why),
not in a snapshot, not in `/get_text`, not in `/console` or `/network`, and a
screenshot masks the field.

There are exactly **two** guards, because there are two kinds of response:

1. **Text** — `redactDeep` in `redact.mjs`, called from `respond()` in
   `server.mjs`, which is the only place in this process that writes a body.
   The verb handlers deliberately do **not** redact; they emit what they see.
   One guard, one place, so deleting it goes red.
2. **Pixels** — Playwright's `mask` in `/screenshot`'s handler. A password is
   not text in a PNG, so this is a genuinely different mechanism and has its
   own proof.

### Mutation procedure (run it; do not take the test's word for it)

Text guard:

```bash
cd worker/sidecar
bun test redaction.test.mjs            # green

# mutate: make the choke point a no-op
sed -i 's|^export function redactSecrets (text, secrets) {|export function redactSecrets (text, secrets) { return text;|' redact.mjs
bun test redaction.test.mjs            # MUST be red
git checkout redact.mjs
```

Screenshot guard: the container suite
(`worker/src/browser-sidecar.container.test.ts`) captures the same page twice
with a 4-character and a 20-character password in the field and asserts the two
PNGs are **byte identical** — a masked box is the same box, unmasked dots are
not. Remove `mask` from the screenshot options in `verbs.mjs` and that test goes
red.

## Code's official Playwright MCP lane (`mcp-playwright.mjs`)

`POST /internal/code/browser/mcp/{status,call,release}` hosts the pinned
official Playwright MCP server (`@playwright/mcp` 0.0.86, on the playwright-core
1.66.0-alpha-2026-11-18 it pins exactly) inside this process. Code's
`ezil-browser` stdio built-in lists the tools from
`app/src/server/browser-tools/playwright-mcp.js` and relays each `tools/call`
here; every tool runs upstream's own code (`createConnection` with a context
getter) and the reply carries upstream's CallToolResult unchanged. The routes
are not verbs: they stay outside `VERBS` (still 10) and have no CDP
passthrough. The lane opens its own `connectOverCDP` to the same endpoint as
the verbs — this desktop's Chrome; it never launches a browser, and it drops
that connection when its last session ends.

**Gate** — exactly that of Code's session tools: served only where
`EZIL_CODE_BROWSER_SESSIONS=on` (and `createSidecarServer`'s
`codePlaywrightMcp` is not `false`, which answers 404 so Code falls back to
the session tools); a loopback peer; no `Origin`; `Authorization: Bearer` with
this boot's `EZIL_CODE_BROWSER_MCP_TOKEN`. The binding is derived here from
that capability and a body naming `binding` is refused (400). Bodies are at
most 16 KiB.

| Operation | Body | Reply |
|---|---|---|
| `status` | `{}` | `{ok:true, enabled:true, contract:'playwright-mcp/0.0.86+ezil.1', capabilities}` — `['vision']` when `EZIL_CODE_BROWSER_MCP_CAPS=vision`, else `[]` |
| `call` | `{requestId, connectionId, name, arguments?}` | `{ok:true, runId, result}` (upstream's `{content, isError?}`), or `{ok:false, runId, error, stage, retryable}` |
| `release` | `{requestId, connectionId}` | `{ok:true, runId, released:true}` |

`requestId` is a UUID used once (a repeat is `request_pending` while it runs,
`request_conflict` after; no result is kept to replay). `connectionId`
(`^[A-Za-z0-9_-]{22}$`) names Code's stdio connection; Code calls `release`
when it ends.

**Sessions** are keyed by (binding, lane `code`, connectionId); under any other
key a session does not exist. The first `browser_navigate` (or `browser_tabs`
`new` with a `url`) to an approved origin launches one: a fresh context on this
Chrome with the context-local proxy that serves only that origin, a context
route that aborts every other request, no downloads, no service workers and at
most 4 tabs. Tabs and popups upstream opens are in that context and inherit it
all; a redirect hop elsewhere is refused by the proxy. Without a session,
`browser_close` answers upstream's own close text, `browser_tabs` `list` its
empty list, and every other tool upstream's "No open tabs" error.
`browser_close` runs upstream's close and then ends the session (at once, if a
call is still running); the same connection's next navigate launches afresh.
Sessions end on close, release, idle (5 min), lifetime (15 min), a closed
context and a Chrome disconnect, and share the Code lane's two-session cap with
the session tools (`shared` in both registries).

**Bounds** — every call, a launch included, is answered within 22 s (under
Code's 25 s request timeout): upstream's action timeout is 5 s and its
navigation timeout 12 s. A call that outlives the bound ends its session and
answers `navigation_timeout` (navigations) or `connection_lost`. Results over
4 MiB are refused with fixed text.

**Refused before upstream**, as an upstream-style error result
(`### Error\n…`, `isError: true`) with fixed text: tools not served (omitted,
an opt-in that is off, unknown — so no WebMCP page tool), `filename` and
`isolatedContext`, `arguments._meta` (upstream reads it before its schema drops
unknown keys), `browser_wait_for` `time` above 15 s (upstream allows 30), and a
navigation URL that is not an approved http(s) origin without credentials, or,
once launched, not the session's own origin. URLs are normalised first exactly
as upstream does (`example.com` → `https://example.com`).

**Files** — upstream's automatic output (post-action snapshots, console logs,
screenshots) goes only to a per-session 0700 directory under the system temp
directory, removed on release; nothing is written to this process's working
directory, and there is no workspace-roots request.

**Unhandled rejections** — upstream's backend adds a process-wide
`unhandledRejection` listener that would append any unhandled rejection in this
process (a verb, the app lane, another session), with its stack, to its next
result and keep the process from exiting on it. The lane removes that listener,
by identity, as soon as the backend exists, so this process behaves exactly as
without the lane (Node's default: it exits) and no result carries one.
Upstream reads what that listener collects only there and in the omitted
`browser_run_code_unsafe`.

**The lane's pages and the legacy surfaces** — connectOverCDP adopts into the
verbs' default context the pages of browser contexts another client created,
so the lane's tabs appear there beside the user's. The lane names each browser
context it creates, by its CDP id read through the context's first tab (a
context it can't name is not used: the launch fails), and `desktop-pages.mjs`
leaves exactly those pages out of the verbs' active tab, the observation and
tab-session reads and the profile-builder tab cap; with no lane context open
nothing is looked up. Playwright also dismisses every dialog nothing claims, so
`browser.mjs` claims its default context's dialogs: a dialog of the lane's
pages is left for `browser_handle_dialog`, and every other is settled exactly
as before (dismissed; a `beforeunload` accepted).

Tests: `mcp-playwright.test.mjs` — unit and HTTP tests under bun and node;
the real-Chrome tests under node only, with `EZIL_TEST_CHROMIUM=<chrome>` or
`node worker/sidecar/mcp-playwright.test.mjs <chrome>`.

## Running it by hand

```bash
EZIL_CDP_PORT=9222 EZIL_SIDECAR_PORT=9223 node server.mjs
curl -s localhost:9223/health
curl -s -XPOST localhost:9223/snapshot -d '{}' -H 'content-type: application/json'
```

## What it must never do to the desktop

`connectOverCDP` **adopts** the running browser: it does not launch one, does
not create a context, does not open a tab. The page an agent drives is the page
the user is watching. That also makes this process a guest — it must not resize
the window, change the viewport, or close pages it did not open. The desktop's
pinned window geometry is maintained by the boot gate and
`validate-neko-browser-window.sh`, and nothing here has any business fighting
either.
