#!/usr/bin/env bash
# Inside the container: put the Cocoa binary on the display and photograph it.
#
# /out is the run directory on the host. It already holds `hello`, the Mach-O
# binary the host cross-built; this script copies it into the prefix (the Darwin
# filesystem darlingserver assembled), starts Xvfb, runs it through `darling shell`
# and captures the X root window.
#
# Two options are not optional:
#   -extension MIT-SHM   Darling runs in its own IPC namespace, so Xvfb's SysV
#                        shared-memory segments are invisible to it; with MIT-SHM on,
#                        the client fails to attach and draws nothing.
#   DARLING_NOOVERLAYFS  the container's root is overlayfs already, and an overlay
#                        whose upper directory is overlayfs is refused by the kernel.

set -uo pipefail

out="${1:-/out}"
title="EZiL Darling PoC"

Xvfb :99 -screen 0 1280x800x24 -extension MIT-SHM >/tmp/xvfb.log 2>&1 &
xvfb_pid=$!

for _ in $(seq 1 60); do
    xdpyinfo -display :99 >/dev/null 2>&1 && break
    sleep 0.25
done
if ! xdpyinfo -display :99 >/dev/null 2>&1; then
    echo "EZIL-RESULT window=no xvfb=no"
    echo "Xvfb never came up; see /tmp/xvfb.log in the container"
    exit 1
fi

# The session stays open for a minute so the window outlives this script's capture.
{
    echo "cp /Volumes/SystemRoot$out/hello /tmp/hello"
    echo "chmod 755 /tmp/hello"
    echo "/tmp/hello > /Volumes/SystemRoot$out/gui.log 2>&1 &"
    echo "sleep 60"
    echo "exit"
} | timeout -k 5 180 darling shell >"$out/shell.log" 2>&1 &
shell_pid=$!

window=no
for _ in $(seq 1 90); do
    xwininfo -root -tree -display :99 >"$out/windows.txt" 2>&1
    if grep -q "$title" "$out/windows.txt"; then
        window=yes
        break
    fi
    sleep 1
done

# A window that exists is not a window that has painted: the first frame arrives a
# moment after makeKeyAndOrderFront:, so capture until the image stops being blank
# rather than racing the first draw.
for _ in $(seq 1 20); do
    import -display :99 -window root "$out/root.png" >"$out/import.log" 2>&1
    identify -format 'colors=%k stddev=%[standard-deviation] size=%wx%h\n' "$out/root.png" \
        >"$out/screen.txt" 2>&1
    grep -qE 'colors=([2-9]|[1-9][0-9]+)' "$out/screen.txt" && break
    sleep 1
done

kill "$shell_pid" 2>/dev/null
pkill -f "darling shell" 2>/dev/null
kill "$xvfb_pid" 2>/dev/null

echo "EZIL-RESULT window=$window $(cat "$out/screen.txt" 2>/dev/null)"
grep -q 'colors=' "$out/screen.txt" 2>/dev/null && [ "$window" = yes ]
