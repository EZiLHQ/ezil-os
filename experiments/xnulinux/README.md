# The xnulinux proof of concept

An experiment, not a feature: can EZiL-OS run a macOS userspace on its Linux
hosts, and does a value written to it survive a reboot?

Upstream [xnulinux](https://github.com/AFK-surf/xnulinux) loads XNU — Apple's
open-source kernel — as a module (`xnu.ko`) inside an unmodified ARM64 Linux
kernel and boots a userspace beside Linux on the same CPUs. This package tests
the part that decides whether hosted macOS apps are even on the table: whether
XNU runs under QEMU here, and whether the disk it writes to keeps what it wrote.

[EZiL issue #457](https://github.com/EZiLHQ/ezil-os/issues/457) is the research
and the acceptance criteria. TextEdit in a browser tab is the milestone *after*
this one; nothing here streams a desktop.

## What a pass means

`./poc verify` boots the same writable disk twice, in two separate QEMU
processes, and requires all of this:

| Stage | Evidence a pass needs |
| --- | --- |
| `smoke` | From inside the running guest: `aarch64`, 4096-byte pages, pointer authentication (Linux reports it as the `paca` and `pacg` capabilities — there is no `pauth` token), matching kernel headers, and at least 6 GB visible to Linux. The host also asserts the QEMU flag that decides the exception level; see the memory table. |
| `xnu-a` | The hosted system answers on its console, writes a random token to its own disk, flushes it, reads it back, and prints a line carrying the challenge **and** the token. That line was never sent to it. It then halts, and both the boot's exit status and XNU's own `halted` record have to agree. |
| `xnu-b` | A new QEMU process, the same disk, a new challenge, and **the token is never sent to it**. It must print the new challenge **and** the token it read from disk, then halt cleanly. |

Anything else fails the run. A missing result, a panic, a timeout, a replaced
disk, a response that is one of the lines the harness sent, or a token that
appears in boot B's own commands all exit non-zero and are named in
`result.json`.

## What to install beforehand

| Layer | Requirement | How |
| --- | --- | --- |
| Host OS | Ubuntu 24.04 LTS x86-64 (tested reference). 26.04 works. | — |
| Docker | Engine 29.x or newer, `docker-buildx-plugin`, daemon reachable by the account running `./poc` | below |
| Capacity | 32 GiB RAM (the guest reserves 16 GiB), 40 GiB free disk, 4+ CPUs | `./poc doctor` measures all three |
| Tools | `bash`, `curl`, `git`, `jq`, `tar` | `sudo apt-get install -y jq` |

```bash
# Docker's own packages, not Ubuntu's docker.io: the PoC needs buildx.
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg |
    sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" |
    sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin
sudo usermod -aG docker "$USER"   # log in again, or prefix docker commands with sudo
./poc doctor
```

ARM64 emulation is what makes this possible on an x86 host and it is the first
thing to break. `./poc doctor` runs a real `linux/arm64` binary, not a cached
build, and names the fix:

```bash
sudo docker run --privileged --rm tonistiigi/binfmt --install arm64
```

The runner image is built for the host's own architecture — QEMU and the disk
tools run natively, and only the guest is emulated — so an ARM64 workstation
needs no amd64 emulation and an x86-64 one needs no arm64 hardware.

No KVM, no privileged containers, no `/dev` passthrough: `-M virt` with
`virtualization=off` boots the guest at EL1 under TCG, which is the level
`fki.ko` insists on, and the disk is assembled with `mke2fs -d` rather than by
mounting a loop device.

## What you supply

Two inputs the PoC cannot make for itself. Both are upstream builds, both are
baked into the guest disk by `./poc build`, and neither is redistributed here.

### Kernel kit (`--kit`)

The kernel collection and kexts: `kc-free.bin` and the arm64e objects beside
it. Upstream builds it with `scripts/vm-xnu-rebuild.sh` and then
`scripts/free-kc/build.sh`, which writes `/lib/firmware/xnu/kc-free.bin`;
`scripts/apple-kc/package.sh KIT` writes the ~95 MB kit. Pass that directory
(`--kit PATH`) or a tarball of it.

This is a whole XNU build, which is why it is an input and not a stage: doing
it inside an emulated guest would take hours and would prove nothing that the
two boots do not already prove.

### PureDarwin image (`--puredarwin-image`) or disk (`--puredarwin-disk`)

PureDarwin is the userspace that boots without any Apple binary. Its arm64
image comes from the fork's Nix build (upstream's
[`docs/free-kc.md`](https://github.com/AFK-surf/xnulinux/blob/main/docs/free-kc.md)):

```bash
nix build 'git+https://github.com/AFK-surf/PureDarwin?submodules=1&rev=b3b4b2812fdd1c5c251dc3089b5a1a9e00d29970#image-arm64-virt-minimal'
./poc build --puredarwin-image ./result
```

The guest turns it into the HFS+ disk with upstream's `puredarwin-root.sh` and
`mk-puredarwin-disk.sh` on the first XNU boot. If you already have a disk and
the `MAC_CONF` those scripts printed, pass `--puredarwin-disk DISK
--puredarwin-conf CONF` and skip that step.

## Commands

```bash
./poc doctor     # host, Docker, ARM64 execution, memory, disk, inputs
./poc build      # runner image, ARM64 guest image, boot disk from it  [--kit, --puredarwin-*]
./poc smoke      # boot the guest and collect its preflight from inside
./poc boot       # interactive session on the hosted Darwin console
./poc verify     # the two-boot test; writes result.json
./poc clean      # remove .poc
```

Exit codes: `0` pass, `1` a stage failed or the harness broke, `3` **blocked** —
an input only the operator can supply is missing. Blocked is not a failure and
is not a pass: the stages that did run are recorded, and the missing input is
named.

`verify` writes `runs/<timestamp>.XXXXXX/`: `result.json`, `stages.jsonl`, one
directory per boot with `serial.log`, `result.log`, `qemu.args` and `qemu.log`.
A failing run keeps its writable disk; a passing one deletes it unless
`--keep`.

## The guest, and why the memory layout looks like that

| Setting | Value | Why |
| --- | --- | --- |
| `-machine virt,virtualization=off` | EL1 | `fki.ko` refuses a kernel running at EL2 under VHE. EL1 is not readable from user space and arm64 does not print it at boot, so the host asserts the flag and the module is the authority: a wrong level shows up as `fki.ko` refusing to load, named in the failure. |
| `-cpu max,pauth-impdef=on` | PAC | XNU's arm64e kexts need pointer authentication; `max` is the only TCG CPU with it. |
| `-m 16384`, `mem=7G` | 16 GiB / 7 GiB | The hosted kernel gets one physically contiguous 8 GiB block above `0x200000000`; Linux never manages it, and `mem=` keeps its own kernel and page cache out of it. |
| `nokaslr` | — | The arm64 EFI stub randomises the kernel's physical load address across all RAM before `mem=` applies, which can land it inside the carve-out. |
| `log_buf_len=128M` | — | XNU's console travels through the kernel log; the default ring buffer drops it mid-boot. |
| `GPU=off` | CPU rendering | No virtio-gpu Venus render node under TCG. Metal on the CPU is upstream's fallback. |

All of it is overridable (`EZIL_POC_VM_MB`, `EZIL_POC_LINUX_MEM`,
`EZIL_POC_CARVE_BASE`, `EZIL_POC_CARVE_MB`, `EZIL_POC_XNU_RAM_MB`,
`EZIL_POC_CPUS`), because the first real run is what measures them.

One more thing the guest supplies, as its own module
(`guest/topwin/topwin.c`): the top window's L1 table. `xnu.ko`'s native path
links the hosted kernel at its own high address and asks `fki_window_l1()`
for the L1 table covering it — but `fki_window_l1()` only *reads* TTBR1's
top level-0 slot, it never allocates the table, so the host kernel must
already have one there. Upstream's tested hosts (Linux 7.0) evidently do;
this guest's stock 6.8 kernel maps nothing in that top window — its vmemmap
starts at `0xfffffc0000000000`, every other region sits below it — so the
first boot stopped at `xnu: no L1 table for the top window` before the
hosted kernel ever started. `topwin` installs one zeroed page there when
the slot is empty, accepts a slot the host already provides, and refuses to
touch anything else. The kernel's own level-0 table is write-protected
rodata — the module's first version read the slot fine and took a kernel
fault on the write — and arm64's `set_memory_ro/rw` cannot help, because
they refuse any address outside a vmalloc area. But the read-only bit lives
in the linear-map PTE of that page, and every table below the rodata
level-0 table is writable kernel memory, so the module walks down there —
the same walk `fki_window_l1()` itself makes — clears `PTE_RDONLY` for the
one write, and puts it straight back. It never removes the entry: the
hosted kernel's own entries live in that table until it halts.

## How the two boots talk to the hosted system

The host has no path into the guest's filesystem, and adding one (a mount, ssh,
a shared folder) would mean a different guest setup per stage and another thing
that can differ from the run being measured. So the kernel command line carries
the stage, the challenge and — in boot A only — the token, and the guest agent
prints one `EZIL-RESULT` JSON line per boot.

The kernel collection is installed into the guest's `/lib/firmware/xnu/` and
passed as `IMAGE=xnu/kc-free.bin`, because `fki_blob_get` reads it with
`request_firmware()` — which resolves that path against `/lib/firmware`, so an
absolute path returns `ENOENT` and the hosted kernel never starts.

Inside the guest the channel is upstream's documented ABI, not upstream's code:
a line written to `/dev/xnu-chan0` is typed into the hosted console, and what
the hosted console prints appears in the kernel log as `fki: darwin console:`.
The agent writes the former and reads the latter.

`EZIL_POC_BOOT_CMD` replaces QEMU with an executable that writes the same three
files. It exists for `tests/run.sh` and nothing else; a production run never
sets it.

## Tests

```bash
tests/run.sh    # 24 assertions, no Docker, no QEMU, about 6 seconds
```

They cover the failures that would otherwise pass quietly: no result at all, a
panic recorded as a clean halt, a token boot B did not read back, a response
that is a line the harness sent, a token smuggled into boot B, a disk replaced
between the boots, a boot past its timeout, and a missing input recorded as
`blocked`. They also run `bash -n` over every script in the package.

## CI

- [`.github/workflows/xnulinux-poc.yml`](../../.github/workflows/xnulinux-poc.yml)
  — on a pull request that touches this package: the harness tests, then the
  runner and guest images, then `./poc smoke`. Not a required check.
- [`.github/workflows/xnulinux-verify.yml`](../../.github/workflows/xnulinux-verify.yml)
  — manual dispatch only, because it needs a kernel kit and hours of emulation.

## Measured, and not measured

Measured on the machine this package was written on — Ubuntu 26.04, x86-64,
32 CPUs, 62 GiB RAM, Docker 29.10.1, QEMU 8.2.2 (the runner image's), kernel
6.8.0-151-generic in the guest:

- `./poc doctor` — 10 checks pass, one warning for the absent kernel kit.
- `tests/run.sh` — 42 passed, 0 failed.
- `./poc build` — the runner image (for the host: `linux/amd64` here) and the
  guest image (`linux/arm64`) build, and the 16 GiB ext4 boot disk is assembled
  from the guest filesystem with 1.7 GB in use. Cold build of the guest image:
  about 11 minutes, nearly all of it the emulated `apt-get`.
- `./poc smoke` — **passes**. The guest reaches multi-user and the agent's
  result in **58 s** of guest time, and reports `aarch64`, 4096-byte pages,
  `paca`/`pacg`, matching kernel headers, **6,494,260 kB** visible to Linux
  (`mem=7G` of a 16 GiB machine) and `psci_method=hvc`.
- `./poc verify` with both inputs — **passes end to end** (run
  `20261203T210010Z`): the guest accepts the carve-out, builds `fki.ko` and
  `xnu.ko` against its own headers, makes the PureDarwin disk, and boots the
  hosted kernel. Boot A: the hosted PureDarwin console answers in **592 s**,
  writes the token to `/srv/ezil-token.txt` on the hosted HFS+ disk, and
  halts **clean** (`the hosted system halted: run ended`), 637 s in all. Boot
  B: the same disk, the same token read back, **294 s**, halt clean. Both
  answers arrive as `uname -s` → `Darwin`. The two-boot persistence the
  harness exists to prove is a `pass` in `result.json`.

Three real defects came out of those runs, all of them the kind a plan cannot
predict: QEMU exits before the guest starts if the NIC's option ROM is missing
(the runner image has no iPXE, so the device says `romfile=`); `jq` without
`-n` reads the agent's own `/dev/null` stdin and prints nothing, so the result
line arrives empty; and Linux names pointer authentication `paca`/`pacg` in
`/proc/cpuinfo`, not `pauth`.

The XNU stages are measured now: the first runs with real inputs stopped at
five distinct points, each recorded in the commit history — `xnu-ko`'s
modpost needs `KBUILD_EXTRA_SYMBOLS`, the collection must go through
`/lib/firmware` (see above), the host must provide the top window's L1 table
(see `topwin`), the minimal PureDarwin rootfs has no `/srv`, and the stage
emit's `jq` said `eq` where it wanted `==`. The run above passes them all.

🔴 **Not measured here:** anything the free PureDarwin route does not cover.
The GPU bridge (`GPU=off` throughout — no virtio-gpu Venus render node
exists under TCG), Apple's own system disk and kernel collection
(`kc-free.bin` is the only collection linked), performance beyond the fact
that a TCG-emulated hosted boot answers its console in 592 s — upstream
reports 31–48 s native on Apple Silicon, so these numbers describe the
x86-64 emulation loop, not the hosted system. Those need an ARM64 host,
which is what the issue this PoC answers asks for next.
