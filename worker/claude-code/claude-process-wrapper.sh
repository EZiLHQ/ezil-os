#!/bin/sh
# claudeCode.claudeProcessWrapper for the official Claude Code extension.
#
# With a wrapper set, the extension starts `<wrapper> <its bundled claude> <CLI args...>`.
# On AWS desktops that bundled program sits on the noexec profile mount
# (/var/lib/ezil-profiles), so starting it directly fails with EACCES. The image
# carries the same version's CLI on root-owned image storage (worker/Dockerfile).
# This wrapper accepts exactly that version's bundled path as its first argument,
# drops it, and runs the image's copy with the remaining arguments and environment.
# Two layouts name the same version: a gallery (Open VSX) install keeps the target
# platform in the folder name, a direct install of the VSIX file does not.
# It never runs, copies or reads the profile's program. Any other first argument,
# including another extension version, is refused rather than run.
set -eu
version=2.1.334
pinned=/usr/local/lib/ezil/claude-code/2.1.334/claude
extensions="${CODE_SERVER_EXTENSIONS_DIR:-/var/lib/ezil-profiles/code-server-extensions}"
gallery="$extensions/anthropic.claude-code-$version-linux-x64/resources/native-binary/claude"
direct="$extensions/anthropic.claude-code-$version/resources/native-binary/claude"

if [ "$#" -ge 1 ] && { [ "$1" = "$gallery" ] || [ "$1" = "$direct" ]; }; then
  shift
  exec "$pinned" "$@"
fi

case "${1-}" in
  */anthropic.claude-code-*/resources/native-binary/claude)
    installed="${1%/resources/native-binary/claude}"
    echo "EZiL: Claude Code cannot start here: this computer provides Claude Code $version, but the installed extension is ${installed##*/}. In Extensions, open Claude Code, choose Install Specific Version, pick $version, and turn off Auto Update for it." >&2
    ;;
  *)
    echo "EZiL: Claude Code cannot start here: the launch request is not the Claude Code $version extension's." >&2
    ;;
esac
exit 126
