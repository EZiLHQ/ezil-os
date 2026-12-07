# EBuilder — Cloudflare Sandbox browser-desktop image (Apache Guacamole)
#
# Extends the Cloudflare Sandbox base image (Ubuntu 22.04) with a real,
# headless-but-viewable browser desktop served through **genuine Apache
# Guacamole** (NOT noVNC):
#
#   Xvfb        — virtual X display (:99)
#   fluxbox     — lightweight window manager
#   x11vnc      — VNC server bound to the Xvfb display (port 5901); this is the
#                 backend that guacd connects to (never exposed to the browser)
#   guacd       — Apache Guacamole native proxy daemon (port 4822): speaks the
#                 Guacamole protocol to the web app and RFB/VNC to x11vnc
#   Tomcat 9    — servlet container hosting the Apache Guacamole HTML5 client
#                 web application at /guacamole/ (port 8080) — this is what the
#                 Worker fronts via proxyToSandbox()
#   Google Chrome — the actual browser shown in the EBuilder canvas
#
# The browser talks HTML5 (Guacamole.js + WebSocket tunnel) to the Guacamole web
# app on 8080; there is no noVNC/websockify anywhere in this image.
#
# NOTE: the base image keeps its own entrypoint (internal Bun server on port
# 3000). We do NOT override CMD/ENTRYPOINT — the Worker launches the desktop
# via sandbox.startProcess('/usr/local/bin/start-desktop.sh').
#
# The SDK version in package.json (@cloudflare/sandbox@0.12.1) MUST match this
# base image tag.
#
# ── Pinned Neko + VS Code source stage (alternate `neko` desktop mode) ────────
# The pinned Neko/neko-apps runtime is provided by the project-owned, immutable
# ezil-neko-vscode image (built by infra/neko-standalone/scripts/build.sh at the
# pinned SHAs neko=d74052bb / neko-apps=049931d7). We reference it as a build
# stage and COPY only the runtime artifacts we need into the Ubuntu 22.04
# Sandbox base below. Never pushed to any registry; resolved from the local
# build host's image store (wrangler builds the container image locally before
# pushing to registry.cloudflare.com).
#
# `-ezil-brand2` is a SECOND local, project-owned, never-pushed tag: it is
# `ezil-neko-vscode:d74052bb-049931d7` with EZiL's branding overlay applied
# (worker/assets/neko-branding/Dockerfile) — the upstream n.eko wordmark
# (img/logo.800bec71.svg — a cat-silhouette mark, confirmed by inspecting its
# path data), favicons/tile icons, PWA manifest, mask icon, and the
# `chat.mp3` notification chime (the literal "n.eko sound", played via
# `new Audio("chat.mp3").play()` on the built-in chat plugin's newMessage
# event) are replaced. No EZiL logo graphic exists anywhere in this
# repository as of this commit, so the replacements are neutral/blank
# placeholders in EZiL's real palette (--color-charcoal #161616 /
# --color-teal #00adb5), not an invented mark — see that Dockerfile's header
# comment. Rebuild it with:
#   docker build -t ezil-neko-vscode:d74052bb-049931d7-ezil-brand3 \
#     -f worker/assets/neko-branding/Dockerfile worker/assets/neko-branding
# before building this Dockerfile, exactly like the upstream tag it overlays.
#
# 🔴 THE `brandN` SUFFIX IS LOAD-BEARING AND ITS TEST CANNOT SEE IT.
#    `scripts/neko-branding.test.ts` asserts only that this tag CONTAINS
#    `ezil-brand` and `d74052bb-049931d7`. Every `brandN` satisfies both, so a
#    stale suffix here is invisible to the suite: the worker image would build
#    from the OLD overlay, ship none of the newer overlay's files, and nothing
#    would go red. That is exactly how a feature ends up green-tested and
#    absent from the artifact.
#
#    brand1 -> brand2 adds the mobile on-screen-keyboard client script
#    (`/var/www/ezil-mobile.js`, ~18 KB, plus its <script> tag in
#    `/var/www/index.html`). Verified present in brand2 and absent from brand1.
#
#    brand2 -> brand3 adds the BLACK-PICTURE DETECTOR to that same script
#    (~36 KB now). It is the only code in the product that can read the decoded
#    picture, because the `<video>` is in the container's origin and the shell's
#    is not. Verified by grep INSIDE both images: `picture_black` appears 4x in
#    brand3's `/var/www/ezil-mobile.js` and 0x in brand2's. Ship brand2 and the
#    product goes back to being unable to see its own worst failure.
#    The overlay Dockerfile has its own build-time gate (`test -s
#    /var/www/ezil-mobile.js`), but that gate only runs when the new tag is
#    ACTUALLY BEING BUILT — it cannot catch this line never being bumped.
#
#    So: whenever `worker/assets/neko-branding/**` changes, rebuild the overlay
#    under a NEW `brandN` tag and bump this line in the same commit.
#
# GHCR, not a local-only tag: `docker/neko/build.sh` + `.github/workflows/
# image.yml` (row T3) publish the bare base and this overlay to
# ghcr.io/ezilhq/ezil-neko-vscode so a clean machine can build this
# Dockerfile without first building the base by hand. The `-ezil-brand8`
# suffix is not yet a key in `deploy/images.env` (that file only carries the
# BARE base tag) — see the workflow's own hand-off comment before bumping
# either place on its own.
ARG NEKO_IMAGE=ghcr.io/ezilhq/ezil-neko-vscode:d74052bb-049931d7-ezil-brand9
FROM ${NEKO_IMAGE} AS neko

FROM docker.io/cloudflare/sandbox:0.12.1

ENV DEBIAN_FRONTEND=noninteractive
# GUACAMOLE_HOME is where the Guacamole web app reads guacamole.properties and
# user-mapping.xml. Tomcat layout follows the Debian tomcat9 package.
ENV GUACAMOLE_HOME=/etc/guacamole
ENV CATALINA_HOME=/usr/share/tomcat9
ENV CATALINA_BASE=/var/lib/tomcat9

# Apache Guacamole client version. MUST match the apt guacd version (1.3.0 in
# Ubuntu 22.04) so the guacd <-> web-app Guacamole protocol is compatible.
ARG GUAC_VERSION=1.3.0

# Desktop backend (Xvfb + Chrome + x11vnc) and the real Apache Guacamole stack.
# Ubuntu's `chromium-browser` apt package is a snap transitional stub that does
# NOT work inside a container, so we install Google Chrome from the official
# .deb instead. guacd + libguac-client-vnc0 provide the native Guacamole proxy
# with VNC support; tomcat9 + a JRE host the HTML5 client web app.
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      xclip \
      fluxbox \
      guacd \
      libguac-client-vnc0 \
      tomcat9 \
      default-jre-headless \
      python3 \
      wget \
      curl \
      unzip \
      ca-certificates \
      dbus-x11 \
      x11-utils \
      xdotool \
      x11-xkb-utils \
      x11-xserver-utils \
      fontconfig \
      fonts-liberation \
      fonts-noto-core \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      xterm \
  && wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -O /tmp/chrome.deb \
  && apt-get install -y --no-install-recommends /tmp/chrome.deb \
  && rm -f /tmp/chrome.deb \
  && test -x /usr/sbin/guacd \
  && fc-cache -f \
  && rm -rf /var/lib/apt/lists/*

# Apache Guacamole HTML5 client web application (version-matched to guacd).
# Exploded at build time into webapps/guacamole/ so Tomcat serves /guacamole/
# quickly on boot (no first-request .war unpack). The Debian ROOT app is removed
# and replaced with a Guacamole-branded auto-connect landing page (see below).
RUN wget -q "https://archive.apache.org/dist/guacamole/${GUAC_VERSION}/binary/guacamole-${GUAC_VERSION}.war" \
        -O /tmp/guacamole.war \
  && rm -rf /var/lib/tomcat9/webapps/ROOT /var/lib/tomcat9/webapps/guacamole \
  && mkdir -p /var/lib/tomcat9/webapps/guacamole \
  && unzip -q /tmp/guacamole.war -d /var/lib/tomcat9/webapps/guacamole \
  && rm -f /tmp/guacamole.war \
  && test -f /var/lib/tomcat9/webapps/guacamole/guacamole.css

# Guacamole configuration (GUACAMOLE_HOME): point the web app at the local guacd
# and define a single VNC connection to the x11vnc-backed desktop, plus a preview
# user for the auto-connect landing page.
COPY guacamole/guacamole.properties /etc/guacamole/guacamole.properties
COPY guacamole/user-mapping.xml     /etc/guacamole/user-mapping.xml

# Root landing page (context "/"): a Guacamole-branded page that authenticates
# with the preview user via the Guacamole REST API and deep-links straight into
# the single desktop connection, so the EBuilder canvas shows the live desktop
# with no manual login. On any failure it falls back to the genuine Guacamole
# login UI at /guacamole/. This page loads ONLY Apache Guacamole resources — no
# noVNC assets are ever referenced.
COPY guacamole/root-index.html /var/lib/tomcat9/webapps/ROOT/index.html

COPY scripts/start-desktop.sh /usr/local/bin/start-desktop.sh
COPY scripts/start-neko.sh /usr/local/bin/start-neko.sh
# The Option D app-preview dev-server launcher (ported from the Azure
# reference `Sandboxes/infra/sandbox-desktop/start-devserver.sh`). Invoked by
# start-neko.sh's `launch_devserver` at the very END of boot — after the
# window-ready gate and after `neko serve` binds — so nothing the dev server
# does can stop the desktop coming up. See that script's "Dev server (Option D
# app preview)" section; it used to be invoked before the gate, and that is
# what broke the desktop in production on 2026-08-02.
COPY scripts/start-devserver.sh /usr/local/bin/start-devserver.sh
# Idempotent code-server launcher (pid-file + port probe), ported from the
# Sandboxes reference — see that file's own doc comment. Not on start-neko.sh's
# own mandatory boot path (which supervises code-server directly for restart-
# budget/health-file parity with the native browser — see start-neko.sh's
# "code-server" launch section), but shipped here as a standalone, idempotent
# utility for on-demand/manual relaunch.
COPY scripts/start-codeserver.sh /usr/local/bin/start-codeserver.sh
COPY scripts/editor-state.sh /usr/local/bin/editor-state.sh
# The private unattended Code workbench (docs/UNATTENDED-CODE.md): launched by
# start-neko.sh after the readiness verdict, fail-closed, never part of boot.
COPY scripts/start-unattended-workbench.sh /usr/local/bin/start-unattended-workbench.sh
COPY scripts/profile-workbench-request.cjs /usr/local/bin/profile-workbench-request.cjs
COPY scripts/ezil-restore-deps.sh /usr/local/bin/ezil-restore-deps.sh
RUN chmod +x /usr/local/bin/start-desktop.sh /usr/local/bin/start-neko.sh /usr/local/bin/start-devserver.sh /usr/local/bin/start-codeserver.sh /usr/local/bin/ezil-restore-deps.sh /usr/local/bin/start-unattended-workbench.sh
# ── Alternate `neko` desktop mode (Phase 1, opt-in via desktopMode) ──────────
# Guacamole above remains the default/rollback path — nothing above this
# comment is changed by Neko's presence. The pinned Neko + VS Code runtime
# (neko=d74052bb / neko-apps=049931d7) is baked in here by COPYing the runtime
# artifacts from the `neko` build stage (the project-owned ezil-neko-vscode
# image) into this Ubuntu 22.04 Sandbox base. start-neko.sh launches the stack
# (Xvfb + openbox + VS Code + `neko serve`) on port 8181; it still fails closed
# with a clear error if the neko binary is somehow absent, rather than silently
# degrading to Guacamole.
#
# Runtime dependency packages for the Neko Go server (gstreamer / gtk3 / X11
# capture libs), its window manager (openbox), audio (pulseaudio), and the
# pinned VS Code Electron build (nss / asound / gbm / xshmfence). Verified with
# a compatibility experiment: the Debian-13-built `neko` binary and its shared
# libraries resolve cleanly and execute on this Ubuntu 22.04 base.
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgstreamer1.0-0 \
      libgstreamer-plugins-base1.0-0 \
      gstreamer1.0-plugins-base \
      gstreamer1.0-plugins-good \
      libgtk-3-0 \
      libxtst6 \
      libxfixes3 \
      libxrandr2 \
      liborc-0.4-0 \
      libffi8 \
      libxcvt0 \
      openbox \
      pulseaudio \
      libnss3 \
      libasound2 \
      libgbm1 \
      libxshmfence1 \
      libsecret-1-0 \
      wmctrl \
      tmux \
  && rm -rf /var/lib/apt/lists/*
# `tmux` (above): users keep long-running terminal jobs in tmux sessions, and
# the Worker holds an idle stop while any session exists (src/tmux-keepalive.ts).
# Without it in the image every user had to `apt-get install tmux` first.
# `wmctrl` (above) gives start-neko.sh a deterministic, machine-checkable way to
# list/activate windows by class (`wmctrl -l`, `wmctrl -x -a`) for focus/app
# switching between VS Code and the isolated Chromium instance, on top of the
# pinned openbox config's built-in Alt+Tab keybinding. `xdotool` (already
# installed above for the Guacamole stage) is reused for the same purpose —
# both binaries land in this single shared final image regardless of which
# desktop mode is started at runtime.
#
# Chromium-family binary: intentionally NOT reinstalled here. Google Chrome
# (google-chrome-stable, providing /usr/bin/google-chrome{,-stable}) is already
# installed above for the Guacamole desktop stage and is part of this same
# final image layer, so start-neko.sh reuses that existing binary for the
# isolated Chromium application rather than adding a second browser package.

# Neko runtime artifacts from the pinned build stage:
#   /usr/bin/neko    — the Neko Go application server
#   /var/www         — the Neko HTML5 client bundle (served on 8181)
#   /etc/neko        — neko.yaml, xorg.conf, openbox.xml, plugins
#
# NOTE: the pinned image's /usr/share/code (Electron VS Code) is deliberately
# NOT copied — see the code-server install below, which replaces it in this
# SAME commit. The two must never coexist: Electron VS Code was a second
# Chromium-family renderer compositing into this same Xvfb display, captured
# by the same software vp8enc encoder as the native browser, plus its own
# extension host — on a machine this container no longer runs (see the
# instance_type history in wrangler.toml). code-server serves the IDE over
# plain HTTP and renders nothing into Xvfb.
COPY --from=neko /usr/bin/neko   /usr/bin/neko
# Neko reads and writes the X clipboard ONLY through xclip (m1k1o/neko@d74052bb
# server/internal/desktop/clipboard.go:49,82,133). Without it every clipboard sync
# fails with "could not get clipboard content" (seen 2026-10-22).
RUN command -v xclip >/dev/null || { echo 'xclip is required by the Neko clipboard' >&2; exit 1; }
COPY --from=neko /var/www        /var/www
COPY --from=neko /etc/neko       /etc/neko
COPY scripts/neko-client.js /var/www/ezil-input.js
RUN sed -i 's#</head>#<script defer src="ezil-input.js"></script></head>#' /var/www/index.html \
  && grep -q 'src="ezil-input.js"' /var/www/index.html
RUN chmod +x /usr/bin/neko \
  && if ldd /usr/bin/neko | grep -qi "not found"; then echo "ERROR: neko has unresolved shared libraries:" >&2; ldd /usr/bin/neko | grep -i "not found" >&2; exit 1; fi \
  && test -x /usr/bin/neko \
  && test -d /var/www \
  && test -f /etc/neko/neko.yaml
# The pinned (legacy-protocol) Neko syncs the clipboard itself over
# control/clipboard once the browser exposes navigator.clipboard read+write to
# its frame: the shell iframe allow= plus the app Permissions-Policy, then the
# user's normal permission grant. It has no server clipboard flag (that is
# Neko v3). Fail the build if a Neko swap drops this client path.
RUN grep -rl 'clipboard_read_available' /var/www/js >/dev/null \
  && grep -rl 'clipboard.readText' /var/www/js >/dev/null \
  && grep -rl 'clipboard.writeText' /var/www/js >/dev/null

# ── Pinned code-server + bundled Copilot Chat (EZiL Chat) ────────────────────
# Update the release and digest together; patches are exact-count gated against
# this bundle. Keep defaultChatAgent: anonymous BYOK setup depends on it.
# The launchers bind 0.0.0.0:8443 behind the authenticated code bridge.
ARG CODE_SERVER_VERSION=4.141.0
ARG CODE_SERVER_SHA256=f384beb4f3ba207e0bca27d0dbd36dd825d5aa909d78c6d4baa8703eaf6b77ba
RUN curl --fail --location --silent --show-error \
      "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server_${CODE_SERVER_VERSION}_amd64.deb" \
      --output /tmp/code-server.deb \
  && echo "${CODE_SERVER_SHA256}  /tmp/code-server.deb" | sha256sum --check --strict \
  && dpkg -i /tmp/code-server.deb \
  && rm -f /tmp/code-server.deb \
  && test -x /usr/bin/code-server \
  && code-server --version | grep -q "^${CODE_SERVER_VERSION} "
RUN node -e "const j=require('/usr/lib/code-server/lib/vscode/extensions/copilot/package.json');if(j.publisher!=='GitHub'||j.name!=='copilot-chat'||j.version!=='0.69.0'||!j.contributes?.languageModelChatProviders)throw new Error('expected bundled GitHub.copilot-chat 0.69.0 with languageModelChatProviders');if(!require('/usr/lib/code-server/lib/vscode/product.json').defaultChatAgent)throw new Error('defaultChatAgent missing')"

# MIT upstream code; exact anchors, copyright and modification notices are
# documented in copilot-chat/PATCHES.md. Statsbeat reads its switch at load time.
COPY copilot-chat/patch-copilot-chat.sh /usr/local/lib/ezil/patch-copilot-chat.sh
COPY copilot-chat/project-explorer.cjs /usr/local/lib/ezil/project-explorer.cjs
COPY copilot-chat/PATCHES.md /usr/local/lib/ezil/PATCHES.md
COPY copilot-chat/chat-bridge.js /usr/local/lib/ezil/chat-bridge.js
RUN chmod 0755 /usr/local/lib/ezil/patch-copilot-chat.sh \
  && /usr/local/lib/ezil/patch-copilot-chat.sh /usr/lib/code-server/lib/vscode \
  && /usr/local/lib/ezil/patch-copilot-chat.sh --verify /usr/lib/code-server/lib/vscode
# telemetry.telemetryLevel is application-scoped, so the Machine settings seed cannot turn
# extension telemetry off in the web workbench; the product switch does, for every user.
RUN node -e "const f='/usr/lib/code-server/lib/vscode/product.json',fs=require('fs'),j=JSON.parse(fs.readFileSync(f,'utf8'));if(j.enableTelemetry!==true)throw new Error('expected enableTelemetry true in the pinned product.json');j.enableTelemetry=false;fs.writeFileSync(f,JSON.stringify(j,null,'\\t'));if(JSON.parse(fs.readFileSync(f,'utf8')).enableTelemetry!==false||!j.defaultChatAgent)throw new Error('product.json telemetry switch failed')"
ENV APPLICATION_INSIGHTS_NO_STATSBEAT=true

# Built-in vendor ezil survives ephemeral user extension directories. The VSIX
# is built from extensions/ezil-models outside this Docker build context.
COPY ezil-models/dist/ezil-models-0.1.0.vsix /tmp/ezil-models.vsix
RUN mkdir -p /tmp/ezil-models \
  && unzip -q /tmp/ezil-models.vsix 'extension/*' -d /tmp/ezil-models \
  && mv /tmp/ezil-models/extension /usr/lib/code-server/lib/vscode/extensions/ezil.ezil-models \
  && rm -rf /tmp/ezil-models /tmp/ezil-models.vsix \
  && node -e "const j=require('/usr/lib/code-server/lib/vscode/extensions/ezil.ezil-models/package.json');if(j.publisher!=='ezil'||j.name!=='ezil-models'||!(j.contributes.languageModelChatProviders||[]).some(p=>p.vendor==='ezil'))throw new Error('expected ezil.ezil-models with vendor ezil');console.log('built-in ezil-models',j.version)" \
  && test -f /usr/lib/code-server/lib/vscode/extensions/ezil.ezil-models/dist/extension.js
COPY ezil-models/models.json /etc/ezil/models.json
ENV EZIL_MODELS_CONFIG=/etc/ezil/models.json
RUN node -e "const fs=require('fs'),raw=fs.readFileSync('/etc/ezil/models.json','utf8'),j=JSON.parse(raw);if(!j.providers||!Object.keys(j.providers).length||!Array.isArray(j.models)||!j.models.length)throw new Error('models.json needs providers and models');if(/ANTHROPIC_|OPENAI_|AZURE_|sk-[A-Za-z0-9]{8}|[0-9a-f]{32}/.test(raw))throw new Error('models.json contains a direct-provider reference or literal secret');for(const p of Object.values(j.providers)){if(p.type!=='ezil-gateway'||p.baseUrl!=='{env:EZIL_AI_BASE_URL}'||p.apiKey!=='{env:EZIL_AI_PROXY_TOKEN}'||Object.keys(p).some(k=>!['type','baseUrl','apiKey','catalogImageInput'].includes(k)))throw new Error('providers must use only the EZiL gateway environment references and verified catalog image opt-in');if(p.catalogImageInput!==true)throw new Error('built-in Gateway providers must opt in to verified catalog image inputs');}if(j.models.filter(m=>m.default===true).length!==1||j.models.some(m=>!j.providers[m.provider]))throw new Error('models need valid providers and exactly one default');console.log('models.json gateway-only config verified')"

# ── Official Claude Code extension's process wrapper ──────────────────────────
# AWS desktops mount the editor extensions dir noexec, so the official Claude
# Code extension's bundled CLI fails with EACCES there. The image does not carry
# the vendor's program: the AWS host copies the one the user installed, verifies
# its pinned digest and binds it read-only at the wrapper's pinned path
# (infra/host-agent/lib/ezil_host/vendor_cli.py). editor-state.sh sets the
# machine-scoped claudeCode.claudeProcessWrapper to this wrapper only when the
# extensions dir is noexec. The wrapper never runs anything from the profile.
# Keep the version here, in the wrapper and in vendor_cli.py together.
ARG CLAUDE_CODE_VERSION=2.1.334
COPY claude-code/claude-process-wrapper.sh /usr/local/lib/ezil/claude-process-wrapper
# The managed panel relay the wrapper runs when the host binds the panel socket
# (infra/host-agent/lib/ezil_host/panel_channel.py); it carries argv and stdio only.
COPY claude-code/panel-relay.mjs /usr/local/lib/ezil/panel-relay.mjs
RUN chown root:root /usr/local/lib/ezil/claude-process-wrapper \
  && chmod 0755 /usr/local/lib/ezil/claude-process-wrapper \
  && grep -qx "version=${CLAUDE_CODE_VERSION}" /usr/local/lib/ezil/claude-process-wrapper \
  && grep -qx "pinned=/usr/local/lib/ezil/claude-code/${CLAUDE_CODE_VERSION}/claude" /usr/local/lib/ezil/claude-process-wrapper \
  && test ! -e "/usr/local/lib/ezil/claude-code/${CLAUDE_CODE_VERSION}/claude" \
  && command -v findmnt >/dev/null
# The EZiL Claude Code setup skill (repository skills/ezil-provider-setup, release r5 = the EZiL CLI's
# skills/ezil-provider-setup/SKILL.md at 5689e8ec (r4) with steps 5-6 pointing the member at Open Claude Code with EZiL
# for the editor panel and reporting the CLI check and the panel apart, and the stock Codex section restated; it runs
# `ezil setup claude`, so no helper file), its
# distinct ezil-claude-code entry (d3: the same bytes, frontmatter name changed), and the desktop-start seed that keeps
# copies current from them (claude-code/ezil-skill-seed.mjs, run by editor-state.sh before code-server opens; exact
# published copies in the opened folder and its Open-in-OS checkouts too, unless EZIL_SKILL_SEED_WORKSPACE=off).
# Files only: the seed never runs the skill or contacts anything.
# The pins here and in the seed must change together with a new release.
COPY claude-code/skills/ /usr/local/lib/ezil/skills/
COPY claude-code/ezil-skill-seed.mjs /usr/local/lib/ezil/ezil-skill-seed.mjs
RUN chown -R root:root /usr/local/lib/ezil/skills /usr/local/lib/ezil/ezil-skill-seed.mjs \
  && chmod -R u=rwX,go=rX /usr/local/lib/ezil/skills /usr/local/lib/ezil/ezil-skill-seed.mjs \
  && printf '%s  %s\n' \
    c6454e055c6112d6e891170242139aa2b6569ed909c7e0030c9958c02beea29b /usr/local/lib/ezil/skills/ezil-provider-setup/SKILL.md \
    cb86d5deaa9bbc90b99a0e530f1837ae182b21dac700b02e034d33a633c39de4 /usr/local/lib/ezil/skills/ezil-claude-code/SKILL.md \
    | sha256sum -c --quiet - \
  && test "$(find /usr/local/lib/ezil/skills -type f | wc -l)" = 2

# ── EZiL OS desktop assets + deterministic validators ────────────────────────
# Explicit Openbox config (app-switch keybindings + root menu), the mandatory
# native-browser landing page (deterministic, non-blank content/title), and the
# machine-checkable validation scripts. These are installed into the FINAL image
# so start-neko.sh and any in-container validation pass can use them directly.
COPY assets/ebuilder-openbox.xml /etc/neko/ebuilder-openbox.xml
COPY assets/ebuilder-menu.xml    /etc/neko/ebuilder-menu.xml
COPY assets/browser-home.html    /usr/local/share/ezil/browser-home.html
COPY scripts/validate-neko-focus.sh          /usr/local/bin/validate-neko-focus.sh
COPY scripts/validate-neko-desktop.sh        /usr/local/bin/validate-neko-desktop.sh
COPY scripts/validate-neko-browser-window.sh /usr/local/bin/validate-neko-browser-window.sh
RUN chmod +x /usr/local/bin/validate-neko-focus.sh \
             /usr/local/bin/validate-neko-desktop.sh \
             /usr/local/bin/validate-neko-browser-window.sh \
  && test -f /etc/neko/ebuilder-openbox.xml \
  && test -f /etc/neko/ebuilder-menu.xml \
  && test -f /usr/local/share/ezil/browser-home.html

# ── Wave 4B2A: in-container workspace bootstrap bundle ───────────────────────
# Self-contained ESM bundle (built by bootstrap/build-bootstrap.sh; pulls in the
# pure workspace-bridge startup path + @ezil/workspace-engine, and NOTHING from
# the Next.js app / db / tRPC layer). start-neko.sh runs it with the base image's
# `bun` (/usr/local/bin/bun) BEFORE launching VS Code — ONLY when a sealed
# startup delivery is present in the container startup env — to hydrate
# /home/neko/project from the durable branch BEFORE readiness. Fails closed.
COPY bootstrap/dist/workspace-bootstrap.mjs /usr/local/lib/ezil/workspace-bootstrap.mjs
RUN test -f /usr/local/lib/ezil/workspace-bootstrap.mjs

# ── Wave A2: starter workspace template ──────────────────────────────────────
# Baked-in starter project, copied into every genuinely-new (empty) workspace
# by `seedWorkspaceIfAbsent`/`ensureWorkspaceHydratedFromR2`'s `copyTemplate`
# (`src/index.ts`, `src/workspace-seed.ts`) — the ONLY thing standing between
# a new user and a completely empty desktop on first boot. This directory was
# previously referenced by that copy step (`cp -a
# /opt/ezil-sandbox-template/.`) but never actually shipped in the image, so
# the guarded `[ -d ... ] || true` check silently no-op'd on every boot; see
# `src/workspace-seed.ts`'s `buildTemplateCopyCommand`/`templateWasMissing`
# for the loud-failure signal that now catches this if it ever regresses.
# Deliberately tiny — source only, no `node_modules` (`bun install`
# regenerates it on first dev-server launch; see `docs/PLATFORM-NOTES.md` §2
# on why object storage must never see `node_modules`). The `dev` script MUST
# stay `next dev --port 3002` — this is the exact command `desktop-mode.ts`'s
# `APP_PREVIEW_PORT` doc comment and this file's own EXPOSE 3002 comment below
# both reference by name. `next.config.js`'s `turbopack.root: '/'` is likewise
# required, not optional: start-neko.sh symlinks node_modules to local disk
# OUTSIDE this workspace root, and Next 16's Turbopack dev server fatals on
# any node_modules symlink escaping its detected project root without it
# (`Symlink [project]/node_modules is invalid, it points out of the
# filesystem root`) — see that file's own doc comment for the full trace.
COPY sandbox-template /opt/ezil-sandbox-template
RUN test -f /opt/ezil-sandbox-template/package.json \
  && test -f /opt/ezil-sandbox-template/README.md \
  && test -f /opt/ezil-sandbox-template/pages/index.js \
  && test -f /opt/ezil-sandbox-template/next.config.js

# ── Browser sidecar: the desktop browser's narrow automation surface ─────────
# `worker/sidecar/` — a small Node service that connects to Chrome's CDP port
# on container loopback (`--remote-debugging-port=9222`, added to the Chrome
# launch in start-neko.sh) with `playwright-core`'s `connectOverCDP`, and
# serves a FIXED verb set on 0.0.0.0:9223. Launched by start-neko.sh's
# `launch_browser_sidecar`, after the boot readiness verdict, so it can never
# affect whether the desktop comes up.
#
# 🔴 THE TWO PORTS ARE NOT THE SAME KIND OF THING.
#    9222 is CDP: unauthenticated and TOTAL — whatever reaches it reads every
#    page, exfiltrates the profile's cookies and runs arbitrary JS in any
#    origin. It stays on 127.0.0.1 (Chromium M113+ forces that anyway) and is
#    deliberately NOT `EXPOSE`d below, not `exposePort()`d by the Worker, and
#    not proxied by anything.
#    9223 is the sidecar: navigate / snapshot / click / type / get_text /
#    screenshot / console / network / wait_for, with NO CDP passthrough verb —
#    see `sidecar/README.md` and the pinned wire contract it names. It is
#    reached by `sandbox.containerFetch` from an HMAC-gated Worker route, NOT
#    through `src/preview-bridge.ts` (which accepts 3002 and 8443 by design).
#
# `playwright-core` — not `playwright` — on purpose: we connect to a browser
# that is already running, so none of the browser DOWNLOADS the full package
# pulls in are wanted. `--omit=dev` keeps it to the pinned dependencies. The
# versions are pinned in `sidecar/package.json`; `npm ci` is not used because
# there is no lockfile to keep in step with two exact pins.
#
# Code's official Playwright MCP lane (`sidecar/mcp-playwright.mjs`) runs the
# pinned `@playwright/mcp` 0.0.86, which pins playwright-core (and `playwright`)
# 1.66.0-alpha-2026-11-18 exactly. npm nests that core under
# `@playwright/mcp/node_modules` (the legacy verbs keep the top-level 1.62.1)
# and hoists `playwright` with its own nested copy; neither package has an
# install script, and the check below fails the build if the install added
# anything to Playwright's browser cache. The lane, like the verbs, only ever
# connects to this desktop's Chrome over CDP.
#
# The `node -e` checks run inside the image: verbs.mjs's LOAD-TIME
# route/contract conformance check (it throws when the served routes and
# `sidecar/contract.mjs` have drifted) with the verb COUNT, so a server whose
# wire has drifted from its own declaration fails the BUILD rather than failing
# to be noticed; then the pins as the code resolves them — the legacy
# playwright-core and, through the lane's own loader, @playwright/mcp and the
# core it nests. Both import modules without binding any port. The Playwright
# MCP routes are not verbs: they stay outside `VERBS`, so the count stays 10.
COPY sidecar /opt/ezil-sidecar
RUN cd /opt/ezil-sidecar \
  && browsers="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
  && before="$(ls -A "$browsers" 2>/dev/null || true)" \
  && npm install --omit=dev --no-audit --no-fund \
  && test "$(ls -A "$browsers" 2>/dev/null || true)" = "$before" \
  && test -f /opt/ezil-sidecar/server.mjs \
  && test -d /opt/ezil-sidecar/node_modules/playwright-core \
  && test -d /opt/ezil-sidecar/node_modules/@playwright/mcp \
  && test -d /opt/ezil-sidecar/node_modules/@playwright/mcp/node_modules/playwright-core \
  && node --check /opt/ezil-sidecar/server.mjs \
  && node --check /opt/ezil-sidecar/verbs.mjs \
  && node --check /opt/ezil-sidecar/browser.mjs \
  && node --check /opt/ezil-sidecar/redact.mjs \
  && node --check /opt/ezil-sidecar/page-scripts.mjs \
  && node --check /opt/ezil-sidecar/mcp-playwright.mjs \
  && node --check /opt/ezil-sidecar/desktop-pages.mjs \
  && node -e "import('/opt/ezil-sidecar/verbs.mjs').then(m=>{const n=Object.keys(m.VERBS).length;if(n!==10)throw new Error('expected 10 verbs, got '+n);console.log('sidecar verbs ok:',n)})" \
  && node -e "const legacy=require('module').createRequire('/opt/ezil-sidecar/package.json')('playwright-core/package.json').version;if(legacy!=='1.62.1')throw new Error('legacy playwright-core '+legacy);import('/opt/ezil-sidecar/mcp-playwright.mjs').then(m=>{m.loadPlaywrightMcp();console.log('sidecar pins ok: playwright-core',legacy,'and @playwright/mcp',m.PLAYWRIGHT_MCP_PIN.version,'on playwright-core',m.PLAYWRIGHT_MCP_PIN.coreVersion)})"

# Bake opencode into the system image before the npm inventory and manifest:
# user installs exceed the per-computer system-layer save limit. Use the
# global CLI prefix inventoried below, in the base image's root context.
# Check both shell modes without changing the existing PATH order.
RUN npm install --global --prefix /usr/local --no-audit --no-fund opencode-ai@1.19.0 \
  && npm cache clean --force \
  && test -x /usr/local/bin/opencode \
  && bash -c 'test "$(command -v opencode)" = /usr/local/bin/opencode' \
  && bash -lc 'test "$(command -v opencode)" = /usr/local/bin/opencode'

# The official EZiL CLI (EZiLHQ/ezil-cli prerelease standalone-20261206.1, source 5689e8ec), baked the same way so
# `ezil setup claude` is on every Code terminal's PATH after a normal boot. Only the exact release asset is fetched,
# and the build refuses unless the archive and the CLI entry match their pins; the install is offline, with no
# lifecycle scripts. The pins must change together with a new release.
RUN curl -q --proto '=https' --tlsv1.2 -fsSL --max-time 60 -o /tmp/ezil-cli.tgz \
    https://github.com/EZiLHQ/ezil-cli/releases/download/standalone-20261206.1/ezil-cli-0.3.0-standalone.20261206.1.tar.gz \
  && echo 'a5732d806d720d4abb7dc751b6b9e6f6f1951aaf0e4695571fddd23f46a03ba9  /tmp/ezil-cli.tgz' | sha256sum -c --quiet - \
  && npm install --global --prefix /usr/local --offline --ignore-scripts --no-audit --no-fund /tmp/ezil-cli.tgz \
  && rm -f /tmp/ezil-cli.tgz \
  && npm cache clean --force \
  && echo '7952a4c98adce5cc517bbc13c4fe24726bc32157346d36e6333bb309668610ac  /usr/local/lib/node_modules/@ezilhq/cli/dist/ezil.js' | sha256sum -c --quiet - \
  && test -x /usr/local/bin/ezil \
  && bash -c 'test "$(command -v ezil)" = /usr/local/bin/ezil && test "$(ezil --version)" = "ezil 0.3.0-standalone.20261206.1"' \
  && bash -lc 'test "$(command -v ezil)" = /usr/local/bin/ezil'

# The official MIT OpenCode IDE extension launches the CLI already baked above.
# Install it as a built-in so both new and restored Code profiles see it without
# writing into their ephemeral/user extension directory or changing saved choices.
COPY opencode/dist/sst-dev.opencode-1.0.0.vsix /tmp/opencode.vsix
COPY opencode/LICENSE /tmp/opencode.LICENSE
RUN echo 'ddec815ab9a4a481b351e1ea297996688a443d9ac02cb21b7d9b423ce315e0c4  /tmp/opencode.vsix' | sha256sum --check --strict \
  && mkdir -p /tmp/opencode-extension \
  && unzip -q /tmp/opencode.vsix 'extension/*' -d /tmp/opencode-extension \
  && mv /tmp/opencode-extension/extension /usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode \
  && mv /tmp/opencode.LICENSE /usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode/LICENSE.txt \
  && rm -rf /tmp/opencode-extension /tmp/opencode.vsix \
  && node -e "const j=require('/usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode/package.json');if(j.publisher!=='sst-dev'||j.name!=='opencode'||j.version!=='1.0.0'||j.license!=='MIT'||j.main!=='./dist/extension.js')throw new Error('unexpected OpenCode IDE extension');" \
  && test -f /usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode/dist/extension.js \
  && test -f /usr/lib/code-server/lib/vscode/extensions/sst-dev.opencode/LICENSE.txt

# OpenCode reaches EZiL AI only through this computer's loopback relay (worker/opencode/README.md).
# OpenCode's managed scope (/etc/opencode, read last) declares the EZiL provider and its relay
# address; opencode.jsonc links to the per-caller catalog the relay writes after a verified
# read, so no model is listed before one. No credential is in either file. The static file
# references no file and no environment variable (OpenCode refuses to start on a missing
# {file:}), and its apiKey is a non-secret placeholder the relay refuses. The catalog replaces
# it with the relay key file, which the relay writes at each start and accepts from OpenCode
# alone (never the proxy token).
COPY opencode/ezil-opencode-relay.mjs /usr/local/lib/ezil/opencode/ezil-opencode-relay.mjs
COPY opencode/managed/opencode.json /etc/opencode/opencode.json
RUN chmod 0644 /usr/local/lib/ezil/opencode/ezil-opencode-relay.mjs /etc/opencode/opencode.json \
  && ln -s /run/ezil/opencode/catalog.jsonc /etc/opencode/opencode.jsonc \
  && node --check /usr/local/lib/ezil/opencode/ezil-opencode-relay.mjs \
  && node -e "const j=require('/etc/opencode/opencode.json'),p=j.provider&&j.provider.ezil,raw=require('fs').readFileSync('/etc/opencode/opencode.json','utf8');if(Object.keys(j).join()!=='\$schema,provider'||Object.keys(j.provider).join()!=='ezil'||p.npm!=='@ai-sdk/anthropic'||Object.keys(p.options).join()!=='baseURL,apiKey'||p.options.baseURL!=='http://127.0.0.1:47631/v1'||p.options.apiKey!=='ezil-relay-not-ready'||p.models||/\{(env|file):/.test(raw))throw new Error('unexpected managed OpenCode config');console.log('managed OpenCode config verified')"

# Required so `wrangler dev` can proxy the exposed port locally. 8080 serves the
# Apache Guacamole HTML5 client (Tomcat); guacd (4822) and x11vnc (5901) stay
# internal to the container. 8181 serves the alternate `neko` mode's HTTP UI +
# WebSocket signaling (see NEKO_PORT in src/index.ts). 3002 is the Option D
# app-preview port (`APP_PREVIEW_PORT` in src/desktop-mode.ts) — the user's own
# dev server, reverse-proxied (token/cookie-gated) via src/preview-bridge.ts.
# Deliberately NOT 3000: the base image's own control-plane Bun server (see
# the base-image doc comment at the top of this file) reserves port 3000 —
# the @cloudflare/sandbox SDK's validatePort()/exposePort() throw
# SandboxSecurityError for it — so the dev server MUST listen elsewhere
# (ezil-sandbox-template runs `next dev --port 3002` for exactly this reason).
# start-neko.sh launches scripts/start-devserver.sh (ported from the Azure
# reference) once neko is already serving, which is what actually listens on
# this port — see that script's doc comment for package-manager detection,
# phase reporting, and why its call site is last in the boot sequence.
# System-layer persistence (src/system-persist.ts): what this image itself
# ships, so a computer's saved changes outside /workspace can tell "the user
# installed it" from "the image has it", and an image update can be detected
# (content fingerprint: packages, global npm modules, runtimes, OS release).
RUN set -eu; \
    apt-mark showmanual | sort -u > /etc/ezil-image-apt-manual.txt; \
    { for d in /usr/local/lib/node_modules/*; do n="$(basename "$d")"; \
        case "$n" in @*) for m in "$d"/*; do [ -e "$m" ] && echo "$n/$(basename "$m")"; done ;; .*) ;; *) echo "$n" ;; esac; \
      done; } 2>/dev/null | sort -u > /etc/ezil-image-npm-global.txt
# The workbench's static URL carries a content id of the served code-server files
# (copilot-chat/PATCHES.md "static-id"). Re-check it after every layer that could
# have edited them, so a stale id (an old URL for new bytes) fails the build.
RUN /usr/local/lib/ezil/patch-copilot-chat.sh --verify /usr/lib/code-server/lib/vscode >/dev/null
# Baked LAST so it describes the finished image: every entry under the system
# roots (kind/size/mtime/link) plus /etc/ezil-image-id, a fingerprint of the
# installed package set (stable across rebuilds of the same packages).
COPY scripts/ezil-image-manifest.py /usr/local/lib/ezil/ezil-image-manifest.py
RUN python3 /usr/local/lib/ezil/ezil-image-manifest.py && test -s /etc/ezil-image-id && test -s /etc/ezil-image-manifest.tsv

EXPOSE 8080
EXPOSE 8181
EXPOSE 3002
# code-server (see the install step above); 0.0.0.0:8443, reached via src/preview-bridge.ts.
EXPOSE 8443

# The browser sidecar's narrow automation surface (`sidecar/`, see the COPY
# above). Reached by `sandbox.containerFetch` from the Worker's HMAC-gated
# `POST /sandbox/:name/browser/:verb` route — NOT by `exposePort()` (which
# would mint an unauthenticated public preview hostname for a surface that can
# drive the user's logged-in browser) and NOT through `src/preview-bridge.ts`,
# which accepts 3002 and 8443 by design.
#
# 🔴 9222 — Chrome's CDP port — is DELIBERATELY ABSENT from this file, and must
#    stay absent. CDP is unauthenticated and total. It lives on 127.0.0.1 only
#    (Chromium M113+ pins it there regardless of flags) and the sidecar is the
#    only thing that talks to it.
EXPOSE 9223
