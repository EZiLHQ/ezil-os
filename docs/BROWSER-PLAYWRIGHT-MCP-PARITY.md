# EZiL Browser ↔ official Playwright MCP parity

Contract `playwright-mcp/0.0.86+ezil.1`. Code's built-in `ezil-browser` MCP server lists the official Microsoft
Playwright MCP tools under their exact names, input schemas and annotations, and the official implementation itself
answers them. The calls run in the desktop's own Chrome ("EZiL Chromium"), never in a Chromium that Playwright
downloads or launches.

## Pinned upstream

| | |
|---|---|
| Package | `@playwright/mcp@0.0.86` (`sha512-4SL9OSINmik3+EObCYJIxH8BkhcqqGU6CM8XIgztW015iBVR9WR6Q0xF180Ery+xuEVyyK5r6nC2bOg3zjgCoA==`) |
| Implementation | `playwright-core@1.66.0-alpha-2026-11-18`, pinned exactly by that package (`sha512-VQ60tKPjqhf/3tHJGKuQ8Qn6e28Ziorhpmh4DGBZThgQp5geZeyKmuoJF2o/OwQBs5K7LNkhxNbOclBoAicqPg==`) |
| Catalog | `app/src/server/browser-tools/playwright-mcp-catalog.js`, generated from that server's own `tools/list` with `--caps=vision,pdf,devtools`: 45 tools, 25 of them default |
| Classes | `app/src/server/browser-tools/playwright-mcp.js` (Code); `worker/sidecar/mcp-playwright.mjs` keeps an equal copy (the test asserts it) |

## How a call travels

```
Code (any MCP client) ──stdio──▶ ezil-browser adapter (extensions/ezil-models/src/browser-mcp-stdio.ts)
   lists the pinned definitions; refuses unserved tools and stripped arguments without a sidecar call
        │  POST 127.0.0.1:9223/internal/code/browser/mcp/{status,call,release}
        │  boot capability, loopback only, no Origin; the sidecar derives the owner binding
        ▼
desktop sidecar (worker/sidecar/mcp-playwright.mjs)
   one session per (owner binding, Code lane, connection); official createConnection(config, contextGetter)
        │  connectOverCDP to the desktop Chrome's own CDP endpoint (the same EZIL_CDP_URL the sidecar uses)
        ▼
EZiL Chromium: a fresh browser context, behind the origin proxy, origin route, no downloads, no service workers
```

Upstream has no launch tool. The first `browser_navigate` to an approved origin (or `browser_tabs` `new` with a
`url`) starts the session, as upstream starts its browser. `browser_close` ends it, and the next navigate starts a new
one on the same connection.

## Matrix

**Matched**: the upstream schema is listed unchanged and upstream's implementation answers.

| Tool | Notes |
|---|---|
| `browser_navigate` | Starts the session. The URL is normalised as upstream normalises it. It must then be an approved http(s) origin with no credentials, and after launch it must be the session's origin. |
| `browser_navigate_back` | |
| `browser_click` | `target` refs come from the latest snapshot (`e12`), as upstream. |
| `browser_hover` | |
| `browser_type` | |
| `browser_press_key` | |
| `browser_select_option` | |
| `browser_fill_form` | |
| `browser_drag` | |
| `browser_handle_dialog` | Dialogs in session contexts are left to upstream; the desktop's own pages dismiss theirs as before. |
| `browser_resize` | |
| `browser_emulate_media` | |
| `browser_wait_for` | `time` above 15 s is refused (upstream allows 30), so that every call ends inside the sidecar's 22 s bound. |
| `browser_close` | Removes the session's whole context. Upstream keeps its context alive with a blank page. |

**Scoped**: listed with the upstream schema minus the named property, which a call may not carry.

| Tool | Removed | Why |
|---|---|---|
| `browser_snapshot` | `filename` | Writes a file on the desktop's disk |
| `browser_take_screenshot` | `filename` | Same; the image is returned inline as upstream returns it |
| `browser_find` | `filename` | Same |
| `browser_console_messages` | `filename` | Same |
| `browser_network_requests` | `filename` | Same |
| `browser_network_request` | `filename` | Same |
| `browser_tabs` | `isolatedContext` | Would open a second context outside the session's guards. `new` with a `url` is held to the session origin; at most 4 tabs. |

`arguments._meta` is refused on every tool, because upstream reads it before its schema drops unknown keys.

**Opt-in**: upstream's own opt-in `vision` capability, served only where the desktop sets
`EZIL_CODE_BROWSER_MCP_CAPS=vision`. Listed with the upstream schema unchanged.

`browser_mouse_move_xy`, `browser_mouse_click_xy`, `browser_mouse_drag_xy`, `browser_mouse_down`,
`browser_mouse_up`, `browser_mouse_wheel`

**Omitted**: never listed, and refused with `Tool "…" is not available in EZiL Browser.` if called.

| Tool | Upstream class | Reason |
|---|---|---|
| `browser_run_code_unsafe` | default | Runs arbitrary Playwright code in the host (sidecar) process |
| `browser_evaluate` | default | Runs caller JavaScript in the page; EZiL Browser sessions carry no script evaluation |
| `browser_file_upload` | default | Reads files from the host disk |
| `browser_drop` | default | Reads host files (`paths`) into the page |
| `browser_pdf_save` | opt-in `pdf` | Writes files on the host |
| `browser_start_recording`, `browser_stop_recording` | opt-in `devtools` | Records code on the host |
| `browser_start_tracing`, `browser_stop_tracing` | opt-in `devtools` | Writes trace files |
| `browser_start_video`, `browser_stop_video`, `browser_video_chapter`, `browser_video_show_actions`, `browser_video_hide_actions` | opt-in `devtools` | Writes video files |
| `browser_highlight`, `browser_hide_highlight`, `browser_annotate`, `browser_resume` | opt-in `devtools` | Debugging overlays and pausing |
| WebMCP page tools | dynamic | Upstream can list tools a page registers. They are off (`webmcp: false`) so that a page cannot add callable tools. |

In counts: 21 of upstream's 25 default tools are served (14 unchanged, 7 scoped), 6 more are opt-in, and 18 are
omitted.

`browser_open_url` is EZiL's own and stays listed beside them. It opens and closes one approved page.

## Where behaviour differs (measured)

- **Browser.** EZiL uses a fresh context on the desktop's own Chrome. It never sees the user's cookies, storage or tabs,
  and the user's profile is left as it was. Upstream by default launches its own browser with a persistent profile.
- **Origins.** Only approved origins (`EZIL_BROWSER_TEST_ALLOWED_ORIGINS`) can be opened, and once a session starts only
  its own origin. Every other request is aborted (`net::ERR_BLOCKED_BY_CLIENT`). A redirect elsewhere fails the
  navigation. `about:`, `data:` and `file:` URLs are refused. Popups to other origins close before they load.
  Unlike v1 sessions, pages run without the `sandbox` Content-Security-Policy header. That header suppresses dialogs and
  popups, so upstream's `browser_handle_dialog` and tabs could not work under it. The proxy and the origin route are the
  containment instead.
- **Output files.** Upstream writes snapshot files after each action and links to them. On EZiL those files go to a
  private per-session directory on the desktop, which is removed when the session ends, so Code cannot open the links.
  An explicit `browser_snapshot` is inline, as upstream.
- **Timeouts.** Navigation times out at 12 s (upstream 60 s) and actions at 5 s. Every call ends within 22 s; a call
  that outlives that ends its session.
- **Results** larger than 4 MiB are refused with a fixed error result.
- **Lifecycle.** A session ends after 5 min idle, after 15 min in total, when its context closes or when Chrome goes
  away. Code's two session slots are shared with the v1 session tools, and a full lane answers `browser_busy`. Each
  connection runs one call at a time. `browser_close` is a barrier: it goes past the queue, the calls still queued
  behind a running one are answered with an error and never sent (so a queued `browser_navigate` cannot reopen the
  browser), and calls made after it wait until it settles. Where the sidecar says `ordered` in its status, each call
  carries its place in the connection's sending order (`seq`), and the sidecar refuses a call sent before a close it has
  already seen, so a running call whose request is delivered after the close cannot reopen the session either.
- **Output directories.** Session output lives in this sidecar process's own 0700 directory under
  `<tmpdir>/ezil-sidecar-playwright-mcp-<uid>`, named by its PID and start time. SIGTERM and SIGINT end every session and
  remove it. At startup the sidecar removes at most 64 such directories whose process is gone or whose PID now belongs to
  another process. It never follows a link, and it leaves a live process's directory, or one it can't attribute, alone.
- **Refs after `browser_close`.** EZiL's next session starts at `e1`; upstream keeps its context and prefixes later
  pages' refs with their frame (`f1e2`). Both are accepted by the tools that take refs.
- **Stray rejections.** Upstream adds a process-wide `unhandledRejection` listener per backend and appends whatever it
  collects to tool results. EZiL removes that listener as each backend is created. So no rejection from elsewhere in the
  sidecar reaches a result unredacted, and the process behaves exactly as without the lane. Upstream's only other use of
  that listener is in `browser_run_code_unsafe`, which is omitted.
- **Desktop pages.** The lane names each context it creates. The legacy verbs, the observation read, the tab session
  and the profile-builder tab cap leave exactly those pages out, so they still act only on the user's own tabs. The
  lane's Chrome connection drops when its last session ends.

## Older desktops and the EZiL Browser app

- A sidecar without the lane answers `mcp/status` with 404 (`codePlaywrightMcp: false` in tests). Code then lists the
  v1 `ezil-browser-tools/1` tools exactly as before: `browser_open_url`, `browser_launch`, `browser_navigate`,
  `browser_snapshot`, `browser_click`, `browser_close` (with `sessionId`). The two catalogs share four names, so a
  connection serves one or the other, never both.
- The EZiL Browser app (`POST /api/shell/browser-tools`) and the Worker's `/browser-observe` relay keep v1 unchanged.
  Parity there is not part of this contract.

## Proof

- `e2e/code-browser-playwright-mcp.mjs` runs end to end on one machine: Code's adapter bundled as the VSIX bundles it,
  the real sidecar on 9223 and EZiL Chromium. The same scenario also runs through the pinned official CLI attached to a
  second Chrome from the same binary, and the two are compared.
  - Tool lists: deep-equal definitions.
  - All 32 steps, covering every one of the 21 served default tools: identical text after normalising the origin,
    output paths, timings, ref numbering and focus markers.
  - It passed against this host's Chrome 149 and against the Chrome 158 that the c47db3b5 desktop image ships.
  - The opt-in `vision` tools are compared by schema only; their behaviour is not exercised.
  - It also checks:
    - the session page is a target of the desktop Chrome
    - no Playwright-managed browser is running
    - refusals
    - another capability and another connection are denied
    - the user's cookie and localStorage survive the sessions and a Chrome restart
- `worker/sidecar/mcp-playwright.test.mjs` runs unit and HTTP-gate tests, plus real-Chrome tests when given a Chrome
  path.
- `extensions/ezil-models/tests/browser-mcp-playwright.test.ts` covers the adapter: listing, refusals, relay shape,
  serialisation, close, cancel, release and the v1 fallback.
- `e2e/code-browser-tools.mjs` checks the v1 fallback end to end.
