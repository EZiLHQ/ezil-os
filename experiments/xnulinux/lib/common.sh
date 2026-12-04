#!/usr/bin/env bash
# Shared state, paths, pins and small helpers for ./poc. Sourced, never executed.
#
# Everything the PoC needs to agree on lives here and nowhere else: the pinned
# upstream commit, the pinned base images, the guest's memory layout, and where
# results go. A value repeated in two files is a value that will drift.

POC_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Upstream is GPL-2.0-only for the Linux side and APSL-2.0 for xnu.ko. Nothing
# is vendored: the guest clones this commit at run time, so no upstream code is
# ever part of this repository. See README.md, "Licensing".
POC_XNULINUX_PIN=${EZIL_POC_XNULINUX_PIN:-6065357cd5b780fb088e0774bffecc2068e84ad0}

# Pinned by index digest, not by tag: a moved tag would otherwise silently
# change what was tested. Digests read from the registry on 2026-12-02.
POC_BASE_IMAGE=${EZIL_POC_BASE_IMAGE:-ubuntu:24.04@sha256:261d8cb462e9e7dba34577fd5e443220b1d9cc650157958bbab4523a5c5124e2}
POC_PROBE_IMAGE=${EZIL_POC_PROBE_IMAGE:-alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f}

POC_RUNNER_TAG=${EZIL_POC_RUNNER_TAG:-ezil-xnulinux-runner:1}

# The runner executes on the host: it is QEMU and the disk tools, so it is built
# for the host's own architecture and a native ARM64 machine gets native QEMU.
# Only the guest is fixed at linux/arm64 -- that is the thing being emulated.
case "$(uname -m)" in
    x86_64) POC_HOST_ARCH=amd64 ;;
    aarch64 | arm64) POC_HOST_ARCH=arm64 ;;
    *) POC_HOST_ARCH=unknown ;;
esac
POC_GUEST_TAG=${EZIL_POC_GUEST_TAG:-ezil-xnulinux-guest:${POC_XNULINUX_PIN:0:12}}

# Memory layout, taken from upstream scripts/vm-install-fki-service.sh: the
# Linux guest is limited to the first 7 GiB by `mem=`, and fki.ko takes the
# 8 GiB above 0x200000000 as the hosted kernel's DRAM. XNU gets 7900 MB of it
# (upstream's default), one hosted CPU, and no GPU bridge (CPU rendering).
# These are all overridable because the first real run is what measures them.
POC_VM_MB=${EZIL_POC_VM_MB:-16384}
POC_LINUX_MEM=${EZIL_POC_LINUX_MEM:-7G}
POC_CARVE_BASE=${EZIL_POC_CARVE_BASE:-0x200000000}
POC_CARVE_MB=${EZIL_POC_CARVE_MB:-8156}
POC_CPUS=${EZIL_POC_CPUS:-1}
POC_CONSOLE_TIMEOUT=${EZIL_POC_CONSOLE_TIMEOUT:-1800}
POC_XNU_RAM_MB=${EZIL_POC_XNU_RAM_MB:-7900}

POC_DISK_MB=${EZIL_POC_DISK_MB:-16384}

# Where images, disks and runs go. Files under here are written by containers
# running as root (the ARM64 guest filesystem has to keep ownership and setuid
# bits), so `./poc clean` removes them through a container rather than `sudo`.
POC_WORKDIR=${EZIL_POC_WORKDIR:-$POC_ROOT/.poc}

POC_UPSTREAM_URL=${EZIL_POC_UPSTREAM_URL:-https://github.com/AFK-surf/xnulinux}

# A boot seam exists for the harness tests and only for them: set
# EZIL_POC_BOOT_CMD to an executable and `poc` calls it instead of QEMU. It
# receives (run_dir stage challenge token). Production paths never set it.
EZIL_POC_BOOT_CMD=${EZIL_POC_BOOT_CMD:-}

log() { printf '%s\n' "$*"; }
warn() { printf 'poc: %s\n' "$*" >&2; }
die() {
    printf 'poc: %s\n' "$*" >&2
    exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
epoch() { date -u +%s; }

# 32 hex characters: long enough that a harness cannot guess it, short enough to
# fit in a kernel command line next to everything else.
random_token() {
    od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# stage -> timeout in seconds. A boot that has not produced its proof by then is
# a failure, not a reason to wait longer: the harness owns the clock.
stage_timeout() {
    case "$1" in
        smoke) printf '%s' "${POC_SMOKE_TIMEOUT:-1800}" ;;
        xnu-a | xnu-b) printf '%s' "${POC_XNU_TIMEOUT:-7200}" ;;
        *) printf '%s' 600 ;;
    esac
}

mkdir_p() { mkdir -p "$@"; }

need_docker() {
    have docker || die "docker is not installed. See README.md, \"What to install beforehand\"."
    docker info >/dev/null 2>&1 ||
        die "the Docker daemon is not reachable. Start it (sudo systemctl start docker) and check the account is in the docker group."
}

need_buildx() {
    docker buildx version >/dev/null 2>&1 ||
        die "docker buildx is missing (install docker-buildx-plugin). See README.md, \"What to install beforehand\"."
}

# Runs a command in the runner image with the work directory mounted at /work.
# Nothing else is mounted: a PoC run must not be able to reach the checkout.
runner() {
    docker run --rm --init -v "$POC_WORKDIR:/work" "$POC_RUNNER_TAG" "$@"
}

parse_common_args() {
    OPT_WORKDIR=""
    OPT_JSON=0
    OPT_NO_BUILD=0
    OPT_KEEP=0
    OPT_TIMEOUT=""
    OPT_KIT=${EZIL_POC_KIT:-}
    OPT_PUREDARWIN_IMAGE=${EZIL_POC_PUREDARWIN_IMAGE:-}
    OPT_PUREDARWIN_DISK=${EZIL_POC_PUREDARWIN_DISK:-}
    OPT_PUREDARWIN_CONF=${EZIL_POC_PUREDARWIN_CONF:-}
    while [ $# -gt 0 ]; do
        case "$1" in
            --workdir)
                [ $# -ge 2 ] || die "--workdir needs a directory"
                OPT_WORKDIR=$2
                shift 2
                ;;
            --json)
                OPT_JSON=1
                shift
                ;;
            --no-build)
                OPT_NO_BUILD=1
                shift
                ;;
            --keep)
                OPT_KEEP=1
                shift
                ;;
            --timeout)
                [ $# -ge 2 ] || die "--timeout needs a number of seconds"
                OPT_TIMEOUT=$2
                shift 2
                ;;
            --kit)
                [ $# -ge 2 ] || die "--kit needs a directory or tarball"
                OPT_KIT=$2
                shift 2
                ;;
            --puredarwin-image)
                [ $# -ge 2 ] || die "--puredarwin-image needs a path"
                OPT_PUREDARWIN_IMAGE=$2
                shift 2
                ;;
            --puredarwin-disk)
                [ $# -ge 2 ] || die "--puredarwin-disk needs a path"
                OPT_PUREDARWIN_DISK=$2
                shift 2
                ;;
            --puredarwin-conf)
                [ $# -ge 2 ] || die "--puredarwin-conf needs a path"
                OPT_PUREDARWIN_CONF=$2
                shift 2
                ;;
            -h | --help)
                usage
                exit 0
                ;;
            *)
                die "unknown option: $1"
                ;;
        esac
    done
    if [ -n "$OPT_WORKDIR" ]; then
        mkdir_p "$OPT_WORKDIR"
        POC_WORKDIR=$(cd "$OPT_WORKDIR" && pwd)
    fi
}

# Where the staged inputs live. A function, not a variable: --workdir changes
# POC_WORKDIR after this file is sourced, and a variable computed at source time
# would point at the old directory for the rest of the run.
poc_inputs() { printf '%s/inputs' "$POC_WORKDIR"; }

# One directory per run, and never a shared one: two runs inside the same second
# must not write into each other's logs and verdicts.
run_dir_new() {
    local dir
    mkdir_p "$POC_WORKDIR/runs"
    dir=$(mktemp -d "$POC_WORKDIR/runs/$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")
    printf '%s' "$dir"
}
