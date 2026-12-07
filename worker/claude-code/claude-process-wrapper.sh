#!/bin/sh
# claudeCode.claudeProcessWrapper for the official Claude Code extension.
#
# With a wrapper set, the extension starts `<wrapper> <its bundled claude> <CLI args...>`.
# On AWS desktops that bundled program sits on the noexec profile mount
# (/var/lib/ezil-profiles), so starting it directly fails with EACCES. At desktop
# start the host copies the installed program, verifies its pinned digest and binds
# it read-only at $pinned (infra/host-agent/lib/ezil_host/vendor_cli.py).
# This wrapper accepts exactly that version's bundled path as its first argument,
# drops it, and runs the image's copy with the remaining arguments and environment.
# Two layouts name the same version: a gallery (Open VSX) install keeps the target
# platform in the folder name, a direct install of the VSIX file does not.
# It never runs, copies or reads the profile's program. Any other first argument,
# including another extension version, is refused rather than run.
#
# Two official versions are accepted: $version, and $also, the release marketplace auto-update
# put on persisted profiles. The host copies and binds only the version code-server loads
# (the profile's extensions.json), at its own compiled digest (vendor_cli.ALSO_OFFICIAL) and its
# own path, so each version's extension runs exactly its own CLI. editor-state.sh pins whichever
# of the two is installed, so auto-update stops there. The managed panel serves the same one
# version: the host runs the CLI it bound here, so it relays only when that copy is present.
#
# Managed panel: when the host has bound this computer's per-boot panel socket at
# $panel_socket (the read-only bind of infra/host-agent/lib/ezil_host/panel_channel.py's
# CONTAINER_DIR), the CLI runs on the host instead. After the same recognition, the relay
# (panel-relay.mjs, run by code-server's own node) sends the remaining arguments and stdio
# over that socket, and no environment. The host checks the caller and rebuilds the argv
# and env itself; the guest never gets a credential. Without the socket (no owner intent is
# live for this computer) the user's own CLI runs as before, with their own sign-in.
#
# Either way the desktop's EZiL boot credentials (the OS AI proxy token, the editor bridge
# and profile editor tokens; editor-state.sh keeps them out of terminals too) are removed from
# the environment first, so neither the CLI nor its tools inherit them.
set -eu
version=2.1.334
pinned=/usr/local/lib/ezil/claude-code/2.1.334/claude
also=2.1.337
also_pinned=/usr/local/lib/ezil/claude-code/2.1.337/claude
panel_socket=/run/ezil/claude-panel/panel.sock
panel_node=/usr/lib/code-server/lib/node
panel_relay=/usr/local/lib/ezil/panel-relay.mjs
extensions="${CODE_SERVER_EXTENSIONS_DIR:-/var/lib/ezil-profiles/code-server-extensions}"

# The bundled path of version $1 in either layout?
bundled() {
  [ "$arg" = "$extensions/anthropic.claude-code-$1-linux-x64/resources/native-binary/claude" ] \
    || [ "$arg" = "$extensions/anthropic.claude-code-$1/resources/native-binary/claude" ]
}
arg="${1-}" match= cli=
if [ "$#" -ge 1 ]; then
  if bundled "$version"; then match=$version cli=$pinned
  elif bundled "$also"; then match=$also cli=$also_pinned
  fi
fi

if [ -n "$match" ]; then
  unset EZIL_AI_PROXY_TOKEN EZIL_AI_BASE_URL EZIL_EDITOR_BRIDGE_TOKEN EZIL_PROFILE_EDITOR_BOOT_TOKEN
  if [ -S "$panel_socket" ]; then
    # The host runs the one CLI version it bound into this desktop at start (its pinned copy here).
    # Any other installed version means the extension changed since then.
    if [ ! -x "$cli" ]; then
      echo "EZiL: Claude Code $match is installed but this computer's managed panel was started for another version. Restart the computer and try again." >&2
      exit 126
    fi
    if [ ! -x "$panel_node" ] || [ ! -f "$panel_relay" ]; then
      echo "EZiL: Claude Code cannot start here: this computer's managed panel relay is missing. Restart the computer and try again." >&2
      exit 126
    fi
    shift
    exec "$panel_node" "$panel_relay" "$panel_socket" "$@"
  fi
  if [ ! -x "$cli" ]; then
    echo "EZiL: Claude Code $match is installed but this computer has not enabled it yet. Restart the computer to finish setting it up." >&2
    exit 126
  fi
  shift
  exec "$cli" "$@"
fi

case "$arg" in
  */anthropic.claude-code-*/resources/native-binary/claude)
    installed="${arg%/resources/native-binary/claude}"
    echo "EZiL: Claude Code cannot start here: this computer provides Claude Code $version or $also, but the installed extension is ${installed##*/}. EZiL puts Claude Code $version back when the computer starts: restart the computer." >&2
    ;;
  *)
    echo "EZiL: Claude Code cannot start here: the launch request is not the Claude Code $version extension's." >&2
    ;;
esac
exit 126
