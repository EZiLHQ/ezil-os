# Darling: macOS binaries in the desktop EZiL already streams

[Darling](https://github.com/darlinghq/darling) runs macOS programs on Linux by
loading Mach-O binaries and reimplementing the system libraries underneath them —
libSystem, CoreFoundation, Foundation, and AppKit by way of Cocotron. There is no
virtual machine and **no kernel module**: a userspace daemon, `darlingserver`, plays
the part `wineserver` plays for Wine. That is the whole reason this experiment
exists next to [xnulinux](../xnulinux/README.md), which needed its own kernel inside
an ARM64 host.

This directory is a proof of concept, not a feature. It answers one question with
evidence: can an EZiL worker run a macOS binary in the desktop it already streams?

Tracked in [#470](https://github.com/EZiLHQ/ezil-os/issues/470).

## What it proves today

Run on Ubuntu 24.04 (kernel `7.0.0-44-generic`), x86-64, 32 vCPU. Image built from
Darling's release `v0.1.20260608`; nothing Apple's is downloaded.

| Stage | Command | Result | Evidence |
|---|---|---|---|
| Image builds | `./poc build` | 1.6 GiB, ~50 s | 21 upstream debs, sha256-pinned |
| Prefix assembles | (any run) | ~6 s | 402 MiB system image copied |
| Mach-O binaries run | `./poc smoke` | pass, 5.9 s | `uname -s` → `Darwin`, `sw_vers` → `macOS 11.7.4`, `BuildVersion: Darling` |
| A Cocoa window draws | `./poc gui` | pass | X window `"EZiL Darling PoC" 480x342` with a coloured content view and an `NSTextField` rendering its string; capture `1280x800`, 156 colours |

`./poc smoke` also shows the boundary: inside the prefix `/usr/bin/uname` is
Darling's Darwin `uname`, while `/Volumes/SystemRoot/bin/uname` is the Linux one
underneath. That escape hatch is how a GUI process reaches host files here.

The GUI stage cross-builds [`gui/hello.m`](gui/hello.m) on the host and runs it under
`darlingserver`. It is a real `NSApplication` + `NSWindow` + `NSTextField` through
AppKit, so the window is drawn by Darling's AppKit, not by a stub — including the
text, which means CoreText and the control drawing path work:

![the captured window](gui/window.png)

*`gui/window.png`, captured by `./poc gui` on the host above. The title bar is blank
because there is no window manager on the bare Xvfb display to draw its text.* AppKit talks X11,
which is exactly the surface `worker/` already streams through Xvfb → x11vnc →
Guacamole (see [`worker/README.md`](../../worker/README.md)).

## Why the container looks over-provisioned

Each of these was needed; each was found by the stage failing without it.

| Requirement | Why |
|---|---|
| `--cap-add=SYS_ADMIN` | `darlingserver` unshares UTS/IPC/mount namespaces and mounts its own `/dev/shm`. Without it: `Cannot unshare UTS and IPC namespaces to create darling-init`. |
| `--security-opt seccomp=unconfined` | Docker's default profile blocks `unshare`, so `SYS_ADMIN` alone is not enough. |
| `--security-opt apparmor=unconfined` | The default profile blocks the `/dev/shm` mount: `Cannot mount new /dev/shm: Permission denied`. |
| `--cap-add=SYS_PTRACE` | `darlingserver` `ptrace()`s the processes it loads. |
| `DARLING_NOOVERLAYFS=1` | Darling assembles its prefix with overlayfs, and the upper directory lands on the container's own overlayfs root — the kernel refuses that with `EINVAL` (`Cannot mount overlay: Invalid argument`). The variable makes it copy the system image instead, which is where the ~6 s prefix assembly comes from. |
| `-extension MIT-SHM` on Xvfb | Darling's processes live in their own IPC namespace, so Xvfb's SysV shared-memory segments are invisible to them. With MIT-SHM on, the client fails to attach and the window comes up empty (`MESA: error: Failed to attach to x11 shm`). |

This is a wider container privilege than the worker's current sandbox, and it is the
main thing to solve before this could be a product. It belongs to the evaluation, not
to a deployment.

## Commands

```bash
./poc doctor   # docker, x86-64, disk, a host clang and ld64.lld for the GUI stage
./poc build    # the image
./poc smoke    # a Mach-O program reports Darwin
./poc gui      # cross-build the Cocoa sample, draw it, capture the screen
./poc shell    # an interactive Darwin shell
./poc clean    # image and .poc/ removed
```

Evidence lands in `.poc/runs/<stage>-<utc>/`: `shell.log`, `windows.txt`,
`screen.txt`, `root.png`. A stage prints one `EZIL-RESULT` line and exits non-zero
when it proved nothing — a blank capture or a Linux `uname` is a failure, not a pass.

`bash tests/run.sh` checks the harness itself with a stub Docker
([`tests/fake-docker.sh`](tests/fake-docker.sh)): every script parses, usage works,
the smoke stage fails on Linux output and on silence, the GUI stage fails on a
single-colour capture and without a toolchain. No daemon, image, or Mac needed.

## Measured app attempts

| App | What happened |
|---|---|
| `gui/hello.m` (this repo) | Window, coloured content view, `NSTextField` text. Works. |
| Ghostty `tip` (universal, 33 MiB) | Does not run. Two separate walls, below. |

Ghostty is a useful negative result because it is a modern, Swift-first GUI app:

- **Its DMG cannot even be mounted.** `hdiutil attach Ghostty.dmg` logs
  `Skipping partition of type Apple_APFS` and attaches an empty volume — Darling's
  `hdiutil` reads HFS+ images, and Apple has shipped APFS for years. The app was taken
  from the release's `ghostty-macos-universal.zip` instead.
- **The VibeDarling forks do not change that.** Checked against what this image
  pins: `VibeDarling/darling-installer` is the same commit Darling `v0.1.20260608`
  pins (`88764e6`), and `VibeDarling/darling-dmg` is that pin plus five commits —
  FUSE-free HFS extraction, `hdiutil` verify/fsck flags, gcc-15 fixes — with no APFS
  code at all (zero matches in 72 files; partitions are matched as `Apple_HFS`/
  `Apple_HFSX` only). Built that fork here and pointed it at `Ghostty.dmg`: the same
  `Skipping partition of type Apple_APFS` and `Error: No suitable partition found in
  file`, because its own usage line says it "automatically selects the first
  HFS+/HFSX partition".
- **dyld stops it before any code runs.** The binary links 46 dylibs; 10 of them are
  not in Darling's image: `SwiftUI`, `Combine`, `AppIntents`, `CoreTransferable`, and
  six Swift runtime libraries (`_Concurrency`, `_StringProcessing`, `System`, `Spatial`,
  `OSLog`, `UniformTypeIdentifiers`). The first one it asks for is fatal:

  ```
  dyld: Library not loaded: /System/Library/Frameworks/AppIntents.framework/Versions/A/AppIntents
    Referenced from: /Applications/Ghostty.app/Contents/MacOS/ghostty
    Reason: image not found
  ```

### What APFS support would take

It is a maintainable piece of work, if someone wants it. `darling-dmg` is 6.2k lines
of C++ across 64 files and builds in under a minute here; an APFS reader would sit
where the HFS layer sits (`HFSHighLevelVolume` and the btrees behind it) and be selected
in `DMGExtractor`'s partition matcher. The existing read-only Linux APFS readers are
licence-compatible with this repository: `apfs-fuse` is GPL-2.0-**or-later**, and
`libfsapfs` is LGPL-3.0-or-later, so either can be combined with Darling's GPL-3.0.

The estimate that matters is not the glue (a few hundred to a couple of thousand lines
behind the existing volume interface) but that APFS moves — snapshots, case
insensitivity, `decmpfs` compression — and this repository would own that forever.
It also buys app *installation*, not app *execution*: Ghostty would still stop at
`AppIntents` on the next line.

That is the shape of the gap, not a bug in the harness: Darling reimplements roughly
the macOS 11.7 framework set, and an app built against SwiftUI-era macOS asks for
frameworks that simply are not there.

## What still stands in the way

- **No macOS applications ship with Darling.** `/Applications` in the prefix is
  empty: there is no Finder, no TextEdit, no Safari. The GUI stage runs a program
  this repository builds; running a real `.app` needs one from an operator's own Mac.
- **Compiling Cocoa inside Darling needs Apple's Command Line Tools.** The image's
  `clang` is an `xcrun` shim pointing at `/Library/Developer/DarlingCLT`, which is
  not shipped. That is why [`gui/hello.m`](gui/hello.m) declares the few AppKit entry
  points it uses by hand and is linked on the host with `ld64.lld` against the
  frameworks in the image. Loading Xcode's dmg (`hdiutil` works) is the documented
  route for a full toolchain, and is out of scope for anything EZiL distributes.
- **A reused prefix hangs.** A second `darling shell` against a prefix that already
  exists blocks until killed. Every stage therefore runs in a fresh container, which
  is also how a per-workspace worker would use it, but a long-lived container needs
  the upstream fix.
- **AppKit is upstream's "basic, experimental" path.** A window, a coloured content
  view and a text field do render; nothing here tests menus, tables, scrolling or a
  real app's UI, and upstream says most GUI applications will not run yet.
- **Metal is not on this path.** Darling's Metal backend targets Vulkan; nothing in
  this PoC tests it, and the CPU-rendered window is the only rendering measured.

## If this went further

The shape that fits EZiL is a second desktop mode in `worker/`: instead of
`start-desktop.sh` starting Xvfb → fluxbox → Chrome, a `darling` mode would start
Xvfb → `darlingserver` → the user's application, and keep the existing
x11vnc/Guacamole stream and workspace persistence untouched. What it needs first is
the privilege reduction above, a decision about where an operator's `.app` comes
from, and a real application rendering correctly for longer than a screenshot.

## Licensing

Darling is **GPL-3.0** (its XNU and libSystem parts carry Apple's APSL-2.0); this
repository is AGPL-3.0, which GPLv3 permits combining. Nothing Apple's is downloaded,
stored or redistributed here: the image fetches Darling's own release debs at build
time from a pinned URL with a pinned sha256. See [`ATTRIBUTIONS.md`](../../ATTRIBUTIONS.md).
