#!/usr/bin/env bash
# The harness's own rules, checked without Docker, without the image and without a
# Darwin toolchain: syntax, the argument handling, and above all that each stage
# FAILS when the thing it is supposed to prove is absent.

set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
poc_root=$(cd "$here/.." && pwd)
fake="$here/fake-docker.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

export EZIL_DARLING_DOCKER="bash $fake"
export EZIL_DARLING_STATE="$tmp/state"
mkdir -p "$EZIL_DARLING_STATE/sysroot/System/Library/Frameworks"

# A clang and a linker that only have to produce the files the harness expects.
cat >"$tmp/clang" <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do
    if [ "$1" = "-o" ]; then echo object >"$2"; fi
    shift
done
exit 0
EOF
cat >"$tmp/ld64" <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do
    if [ "$1" = "-o" ]; then printf 'binary' >"$2"; fi
    shift
done
exit 0
EOF
chmod +x "$tmp/clang" "$tmp/ld64"
export EZIL_DARLING_CLANG="$tmp/clang"
export EZIL_DARLING_LD64="$tmp/ld64"

failures=0
ok() { printf 'ok   %s\n' "$1"; }
no() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
check() { if [ "$1" -eq 0 ]; then ok "$2"; else no "$2"; fi }
refute() { if [ "$1" -ne 0 ]; then ok "$2"; else no "$2"; fi }

# 1. Every script parses.
for script in "$poc_root/poc" "$poc_root/gui/run.sh" "$fake"; do
    bash -n "$script"
    check $? "bash -n $(basename "$script")"
done

# 2. Usage is reachable and names the stages.
out=$("$poc_root/poc" --help 2>&1)
check $? "--help exits 0"
case "$out" in
*"poc gui"*) ok "--help lists the gui stage" ;;
*) no "--help lists the gui stage" ;;
esac

# 3. An unknown command is a usage error, not a silent success.
"$poc_root/poc" nonsense >/dev/null 2>&1
refute $? "unknown command exits non-zero"

# 4. Smoke passes on Darwin output.
FAKE_DARLING_SCENARIO=darwin "$poc_root/poc" smoke >"$tmp/smoke-ok.log" 2>&1
check $? "smoke passes when the container reports Darwin"
grep -q 'EZIL-RESULT smoke=pass' "$tmp/smoke-ok.log"
check $? "smoke prints a pass result"

# 5. Smoke fails when the container only ever reports Linux. This is the rule that
#    keeps the stage from passing on a prefix that never brought a Mach-O binary up.
FAKE_DARLING_SCENARIO=linux "$poc_root/poc" smoke >"$tmp/smoke-bad.log" 2>&1
refute $? "smoke fails when the container reports Linux"
grep -q 'EZIL-RESULT smoke=fail' "$tmp/smoke-bad.log"
check $? "smoke names the failure"

# 6. Smoke fails when nothing was reported at all.
FAKE_DARLING_SCENARIO=blank "$poc_root/poc" smoke >"$tmp/smoke-blank.log" 2>&1
refute $? "smoke fails when the container reports nothing"

# 7. GUI passes on a window plus a capture with pixels in it.
FAKE_DARLING_SCENARIO=darwin "$poc_root/poc" gui >"$tmp/gui-ok.log" 2>&1
check $? "gui passes when a window and a capture exist"
grep -q 'EZIL-RESULT gui=pass' "$tmp/gui-ok.log"
check $? "gui prints a pass result"

# 8. GUI fails on a blank screen: a window that never drew is not a result.
FAKE_DARLING_SCENARIO=blank "$poc_root/poc" gui >"$tmp/gui-blank.log" 2>&1
refute $? "gui fails when the capture is a single colour"

# 9. GUI fails, with the reason, when there is no Darwin toolchain on the host.
EZIL_DARLING_CLANG="$tmp/does-not-exist" "$poc_root/poc" gui >"$tmp/gui-noclang.log" 2>&1
refute $? "gui fails without a host clang"
grep -qi 'needs a host clang' "$tmp/gui-noclang.log"
check $? "gui says what is missing"

echo
if [ "$failures" -eq 0 ]; then
    echo "darling poc: all checks passed"
else
    echo "darling poc: $failures check(s) failed"
fi
exit "$failures"
