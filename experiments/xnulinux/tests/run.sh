#!/usr/bin/env bash
# The harness's own tests. No Docker, no QEMU, no ARM64 hardware: they drive
# `./poc verify` through EZIL_POC_BOOT_CMD, which is the seam lib/common.sh
# documents, and they assert on the verdicts it must and must not reach.
#
#   tests/run.sh
#
# WHY EACH FAILURE CASE IS HERE: a two-boot test is only worth running if it
# fails when the thing it claims to measure did not happen. The list below is
# every way the earlier draft of this harness could have gone green anyway:
# a missing result, a panic read as a halt, a replaced disk, a shell that echoes
# its input, and a token smuggled from boot A into boot B.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/.." && pwd)
poc=$root/poc
fake=$here/fake-boot.sh
pass=0
fail=0
workdir=""

t_ok() {
    pass=$((pass + 1))
    printf 'ok   %s\n' "$1"
}

t_bad() {
    fail=$((fail + 1))
    printf 'FAIL %s\n' "$1"
    [ -z "${out:-}" ] || printf '%s\n' "$out" | sed 's/^/     /' | tail -8
}

t_check() { # name command...
    local name=$1
    shift
    if "$@" >/dev/null 2>&1; then t_ok "$name"; else t_bad "$name"; fi
}

new_workdir() { # with-inputs
    local w
    w=$(mktemp -d)
    mkdir -p "$w/disks/base" "$w/runs"
    printf 'Image' >"$w/disks/base/Image"
    printf 'initrd' >"$w/disks/base/initrd.img"
    printf 'disk' >"$w/disks/base/linux-root.ext4"
    if [ "${1:-yes}" = yes ]; then
        mkdir -p "$w/inputs/kit"
        printf 'kc' >"$w/inputs/kit/kc-free.bin"
        printf 'image' >"$w/inputs/puredarwin-image.img"
    fi
    printf '%s' "$w"
}

result_of() { # workdir -> the newest run's result.json
    local newest
    newest=$(ls -1dt "$1"/runs/*/ 2>/dev/null | head -1)
    [ -n "$newest" ] && printf '%s' "$newest/result.json"
}

run_verify() { # workdir mode timeout
    out=$(EZIL_POC_BOOT_CMD="$fake" FAKE_MODE="$2" "$poc" verify --no-build \
        --workdir "$1" --timeout "$3" 2>&1)
    status=$?
}

expect_status() { [ "$status" -eq "$1" ] || t_bad "$2: exit $status, expected $1"; }
expect_words() { case "$out" in *"$1"*) t_ok "$2" ;; *) t_bad "$2: did not say: $1" ;; esac; }
expect_result() { # workdir jq-expr name
    local r
    r=$(result_of "$1")
    if [ -n "$r" ] && jq -e "$2" "$r" >/dev/null 2>&1; then
        t_ok "$3"
    else
        t_bad "$3: result.json does not satisfy $2"
    fi
}

# ── the scripts themselves ──────────────────────────────────────────────────

bash_n() { bash -n "$1" 2>/dev/null; }
for script in "$poc" "$root"/lib/*.sh "$root"/runner/*.sh "$root"/guest/agent.sh "$fake" "$here"/run.sh; do
    t_check "$(basename "$script") parses under bash -n" bash_n "$script"
done

# The top-window contract: xnu.ko's native path needs an L1 table in TTBR1's
# top slot that neither fki.ko nor this kernel ever creates. The guest ships
# its own module for it, and the tests pin the parts a silent break would
# take away: the slot, the refusal to overwrite, the copy into the image, the
# load order (fki first, then topwin, then xnu.ko much later in
# scripts/xnulinux-boot.sh), and the protection dance around the one write --
# the kernel's level-0 table is write-protected rodata, so the module must
# lift that with set_memory_rw and put it back.
t_check "topwin installs TTBR1's top slot" grep -q 'TOPWIN_SLOT 511' "$root/guest/topwin/topwin.c"
t_check "topwin refuses a slot it does not own" grep -q 'return -EPERM' "$root/guest/topwin/topwin.c"
t_check "topwin walks the tables the fki way" grep -q 'GENMASK_ULL(47, 12)' "$root/guest/topwin/topwin.c"
t_check "topwin lifts the write protection for the write" grep -q 'topwin_pte_write(l0, (unsigned long)l0, true)' "$root/guest/topwin/topwin.c"
t_check "topwin puts the write protection back" grep -q 'topwin_pte_write(l0, (unsigned long)l0, false)' "$root/guest/topwin/topwin.c"
t_check "topwin drops a contiguous hint rather than corrupt one" grep -q 'PTE_CONT' "$root/guest/topwin/topwin.c"
t_check "the guest image carries topwin" grep -q 'COPY topwin/ /opt/ezil-poc/topwin/' "$root/guest/Dockerfile"

# The operator channel contract for ./poc boot: the `virt` machine has one
# PL011 UART (pl011@9000000, nothing else in its device tree), so the agent's
# channel is a named virtio-serial port on both ends. The first live attempt
# read a /dev/ttyAMA1 that cannot exist on this machine.
t_check "the operator channel is a virtio port in the guest" grep -q 'CONTROL=/dev/virtio-ports/ezil.operator' "$root/guest/agent.sh"
t_check "the operator channel is a virtio port on the wire" grep -q 'virtserialport,chardev=op,name=ezil.operator' "$root/lib/qemu.sh"
t_check "the operator port is opened once, both directions" grep -q 'exec 3<>"\$CONTROL"' "$root/guest/agent.sh"
topwin_order() {
    awk '/insmod .*fki-ko\/fki\.ko/{fki=NR}
         /insmod \/opt\/ezil-poc\/topwin\/topwin\.ko/{topwin=NR}
         END{exit !(fki && topwin && fki < topwin)}' "$root/guest/agent.sh"
}
t_check "the agent loads topwin after fki" topwin_order

# The stage emit's jq program only runs once the hosted system has answered --
# the first real run reached it with "eq" where jq wants "==", and the stage
# result was lost to a parse error. Compile the real program, not a copy: pull
# it out of agent.sh, substitute its $variables, and let jq parse it.
emit_jq_compiles() {
    prog=$(grep -o 'if \$halt [^*]*end' "$root/guest/agent.sh" | head -1)
    [ -n "$prog" ] || return 1
    prog=$(printf '%s' "$prog" | sed 's/\$[A-Za-z_][A-Za-z_0-9]*/1/g')
    jq -n --exit-status "$prog" >/dev/null 2>&1
}
t_check "the stage emit's jq program parses" emit_jq_compiles

"$poc" --help >/dev/null 2>&1
t_check "--help exits 0" test $? -eq 0
out=$("$poc" bogus 2>&1)
status=$?
expect_status 2 "an unknown command exits 2"

# ── the two-boot verdicts ───────────────────────────────────────────────────

workdir=$(new_workdir yes)
run_verify "$workdir" pass 30
expect_status 0 "a clean two-boot run exits 0"
args_file=$(ls -1dt "$workdir"/runs/*/boot-xnu-a/qemu.args | head -1)
t_check "the advertised XNU RAM reaches the guest" grep -q 'ezil.ram_mb=7900' "$args_file"
expect_result "$workdir" '.verdict == "pass" and .ok == true' "a clean run records verdict pass"
expect_result "$workdir" '[.stages[].name] == ["smoke","xnu-a","xnu-b"]' "a clean run records the three stages, in order"
token_a=$(jq -r '.stages[1].result.response | split(" ")[2]' "$(result_of "$workdir")")
token_b=$(jq -r '.stages[2].result.response | split(" ")[2]' "$(result_of "$workdir")")
t_check "boot B read the value boot A wrote" test "$token_a" = "$token_b"

run_verify "$workdir" wrong-token 30
expect_status 1 "a token boot B did not read back exits 1"
expect_words "was not read back from the disk" "the wrong token is named"

run_verify "$workdir" no-result 30
expect_status 1 "a boot with no result exits 1"
expect_words "no result from the guest" "the missing result is named"

run_verify "$workdir" panic 30
expect_status 1 "a panic exits 1"
expect_words "did not halt cleanly" "the unclean halt is named"

run_verify "$workdir" echo 30
expect_status 1 "a response that is a sent line exits 1"
expect_words "nothing was executed" "the echo is named"

run_verify "$workdir" smuggle 30
expect_status 1 "a token smuggled into boot B exits 1"
expect_words "proves nothing" "the smuggled token is named"

run_verify "$workdir" replace-disk 30
expect_status 1 "a replaced disk exits 1"
expect_words "replaced between the boots" "the replaced disk is named"

# A boot writes to its disk; that is not a replacement.
run_verify "$workdir" touch-disk 30
expect_status 0 "a disk written by the boot is not a replaced disk"

# A valid result and a nonzero emulator exit disagree; the exit wins.
run_verify "$workdir" exit-7 30
expect_status 1 "a boot that printed its proof and then failed exits 1"
expect_words "QEMU exited 7" "the emulator's exit status is named"

run_verify "$workdir" timeout-b 3
expect_status 1 "a boot past its timeout exits 1"
expect_words "did not finish within" "the timeout is named"

# The runner executes on the host, so its platform follows the host: on an
# ARM64 machine an amd64 runner would need emulation for no reason.
host_arch() { ( . "$root/lib/common.sh" && printf '%s' "$POC_HOST_ARCH" ); }
expected_arch=amd64
[ "$(uname -m)" = aarch64 ] && expected_arch=arm64
t_check "the runner is built for the host architecture" test "$(host_arch)" = "$expected_arch"

# Whichever PureDarwin source is given now is the only one staged: the guest
# prefers a ready disk, so a leftover disk would shadow a newly staged image.
stage_inputs_with() { # workdir image disk conf
    (
        . "$root/lib/common.sh"
        . "$root/lib/images.sh"
        POC_WORKDIR=$1
        OPT_KIT=""
        OPT_PUREDARWIN_IMAGE=$2
        OPT_PUREDARWIN_DISK=$3
        OPT_PUREDARWIN_CONF=$4
        stage_inputs
    ) >/dev/null 2>&1
}
staged=$(mktemp -d)
mkdir -p "$staged"
printf 'image' >"$staged/os.img"
printf 'disk' >"$staged/os.disk"
printf 'ROOT_UUID=1\n' >"$staged/os.conf"
stage_inputs_with "$staged" "$staged/os.img" "" ""
stage_inputs_with "$staged" "" "$staged/os.disk" "$staged/os.conf"
t_check "a staged disk replaces a staged image" test ! -f "$staged/inputs/puredarwin-image.img"
t_check "the staged disk is the one just given" test -f "$staged/inputs/puredarwin.img"
stage_inputs_with "$staged" "$staged/os.img" "" ""
t_check "a staged image replaces a staged disk" test ! -f "$staged/inputs/puredarwin.img"
t_check "the staged image is the one just given" test -f "$staged/inputs/puredarwin-image.img"

# The disk cache key must move when the staged inputs do: a build without a kit
# followed by one with it has to reassemble the disk, not reuse the bare one.
fingerprint() { # workdir
    (
        . "$root/lib/common.sh"
        . "$root/lib/images.sh"
        POC_WORKDIR=$1
        inputs_fingerprint
    )
}
cache=$(mktemp -d)
mkdir -p "$cache/inputs"
before=$(fingerprint "$cache")
mkdir -p "$cache/inputs/kit"
printf 'kc' >"$cache/inputs/kit/kc-free.bin"
after=$(fingerprint "$cache")
t_check "the disk cache key changes when a kernel kit is staged" test "$before" != "$after"
t_check "the disk cache key is stable when nothing changes" test "$after" = "$(fingerprint "$cache")"

# ── blocked, not failed ─────────────────────────────────────────────────────

workdir=$(new_workdir no)
run_verify "$workdir" pass 30
expect_status 3 "missing inputs exit 3"
expect_result "$workdir" '.verdict == "blocked"' "missing inputs record verdict blocked, not fail"
expect_words "not given" "the missing input is named"

# ── a stage that cannot run stops the run ───────────────────────────────────

workdir=$(new_workdir yes)
out=$(EZIL_POC_BOOT_CMD="$fake" FAKE_MODE=no-result "$poc" verify --no-build --workdir "$workdir" --timeout 30 2>&1)
status=$?
expect_status 1 "a failed Linux stage exits 1"
expect_words "the XNU stages were not started" "the run stops instead of booting XNU on a broken guest"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
