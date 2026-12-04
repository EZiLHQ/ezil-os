#!/usr/bin/env bash
# The guest half of the harness: one run per boot, told what to do by the
# kernel command line.
#
#   ezil.stage=smoke            check the shape of this kernel and stop
#   ezil.stage=xnu-a            boot the hosted kernel, write a token, halt
#   ezil.stage=xnu-b            boot it again, read the token back, halt
#   ezil.stage=xnu-shell        boot it and hand the console to the operator
#
# WHY THE COMMAND LINE: the host has no path into the guest's filesystem, and
# adding one (a mount, ssh, a shared folder) would mean a different guest setup
# for every stage and another thing that can differ from the run being measured.
# The command line is already there, already per-boot, and it is what the host
# controls: a challenge that appears nowhere else is how boot B proves it was
# not handed boot A's token.
#
# Every stage ends by printing one EZIL-RESULT line, on the serial console and
# on the virtio-serial port when it exists. The host treats an absent line as a
# failure: see lib/stages.sh.
set -uo pipefail

CONSOLE=/dev/ttyAMA0
# The operator channel for `./poc boot` is a virtio-serial port, not a second
# UART: the QEMU `virt` machine has exactly one PL011 (its device tree, dumped
# with dumpdtb, carries pl011@9000000 and no other), so a second -serial goes
# nowhere and /dev/ttyAMA1 never exists. The result channel is the precedent:
# a named virtserialport on the same bus.
CONTROL=/dev/virtio-ports/ezil.operator
RESULT_PORT=/dev/virtio-ports/ezil.result
REPO=/opt/xnulinux
INPUTS=/opt/ezil-poc/inputs
WORK=/srv/xnu
TOKEN_FILE=$WORK/ezil-token.txt

cmdline_get() {
    tr ' ' '\n' </proc/cmdline | sed -n "s/^$1=//p" | head -1
}

STAGE=$(cmdline_get ezil.stage)
STAGE=${STAGE:-none}
CHALLENGE=$(cmdline_get ezil.challenge)
TOKEN=$(cmdline_get ezil.token)
CARVE_BASE=$(cmdline_get ezil.carve_base)
CARVE_BASE=${CARVE_BASE:-0x200000000}
CARVE_MB=$(cmdline_get ezil.carve_mb)
CARVE_MB=${CARVE_MB:-8156}
CPUS=$(cmdline_get ezil.cpus)
CPUS=${CPUS:-1}
RAM_MB=$(cmdline_get ezil.ram_mb)
RAM_MB=${RAM_MB:-7900}
CONSOLE_TIMEOUT=$(cmdline_get ezil.console_timeout)
CONSOLE_TIMEOUT=${CONSOLE_TIMEOUT:-1800}

# ── the two output channels ────────────────────────────────────────────────

emit() { # one JSON object
    local line="EZIL-RESULT $1"
    printf '%s\n' "$line" >"$CONSOLE" 2>/dev/null || true
    if [ -w "$RESULT_PORT" ]; then
        printf '%s\n' "$line" >"$RESULT_PORT" 2>/dev/null || true
    fi
}

emit_object() { # ok(0/1) extra-json
    # -n: without it jq reads the agent's own stdin (which is /dev/null) and
    # prints nothing at all, and the result line arrives empty.
    emit "$(jq -cn --arg stage "$STAGE" --argjson ok "$1" --argjson extra "$2" \
        '{stage:$stage,ok:$ok} + $extra')"
}

emit_failure() { # message
    emit "$(jq -cn --arg stage "$STAGE" --arg error "$1" '{stage:$stage,ok:false,error:$error}')"
}

finish() { # exit-status
    sync
    poweroff -f >/dev/null 2>&1 || true
    exit "$1"
}

# ── the Linux side of the preflight ────────────────────────────────────────

preflight_json() {
    local arch page features pauth=0 headers=false mem kernel psci
    arch=$(uname -m)
    page=$(getconf PAGESIZE)
    features=$(sed -n 's/^Features[[:space:]]*: //p' /proc/cpuinfo | head -1)
    # Linux names the two pointer-authentication capabilities paca (address)
    # and pacg (generic); there is no "pauth" token. fki.ko wants FEAT_PAuth,
    # which is exactly this pair. Checked separately: one glob that spans both
    # tokens eats the separator between them and matches neither.
    case " $features " in
        *" paca "*) pauth=$((pauth + 1)) ;;
    esac
    case " $features " in
        *" pacg "*) pauth=$((pauth + 1)) ;;
    esac
    [ "$pauth" -eq 2 ] && pauth=1 || pauth=0
    [ -d "/lib/modules/$(uname -r)/build" ] && headers=true
    mem=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
    kernel=$(uname -r)
    # The exception level is not visible from user space and arm64 does not
    # print it at boot. The PoC asserts the QEMU flag that decides it
    # (virtualization=off) on the host side, and fki.ko refuses to load at EL2
    # anyway: that refusal is the real gate, and it is loud.
    psci=unknown
    [ -r /proc/device-tree/psci/method ] && psci=$(tr -d '\0' </proc/device-tree/psci/method)
    jq -cn --arg arch "$arch" --argjson page_size "$page" \
        --argjson pauth "$pauth" --argjson headers "$headers" --argjson mem "$mem" \
        --arg kernel "$kernel" --arg features "$features" --arg psci "$psci" \
        '{arch:$arch,page_size:$page_size,pauth:($pauth == 1),
          headers:$headers,mem_total_kb:$mem,kernel:$kernel,cpu_features:$features,
          psci_method:$psci,cpus:1}'
}

stage_smoke() {
    local json ok
    json=$(preflight_json)
    ok=$(printf '%s' "$json" |
        jq -r '(.arch == "aarch64") and (.page_size == 4096)
               and (.pauth == true) and (.headers == true) and (.mem_total_kb >= 6000000)')
    emit_object "$ok" "$json"
    finish 0
}

# ── the hosted system's console ────────────────────────────────────────────

send_line() { # one line for the hosted system's shell
    printf 'EZIL-SEND %s\n' "$1" >"$CONSOLE" 2>/dev/null || true
    printf '%s\n' "$1" >/dev/xnu-chan0 || return 1
}

darwin_since() { # epoch
    journalctl -k --no-pager -n 500 --since "@$1" -o cat 2>/dev/null |
        sed -n 's/^fki: darwin console: //p'
}

wait_for_darwin() { # epoch regex seconds
    local since=$1 re=$2 seconds=$3 deadline line
    deadline=$(($(date +%s) + seconds))
    while [ "$(date +%s)" -lt "$deadline" ]; do
        line=$(darwin_since "$since" | grep -E -- "$re" | tail -1)
        [ -z "$line" ] || {
            printf '%s' "$line"
            return 0
        }
        sleep 2
    done
    return 1
}

# A background job that has exited stays a zombie until it is waited on, and
# kill -0 succeeds on a zombie: read its state instead.
boot_script_alive() {
    local state
    state=$(awk '{ print $3 }' "/proc/$BOOT_PID/stat" 2>/dev/null) || return 1
    [ "$state" != Z ]
}

probe_console() { # seconds
    local deadline=$(( $(date +%s) + $1 ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
        boot_script_alive || {
            echo "the boot script exited before the hosted console answered; its last words:" >&2
            tail -5 "$WORK/boot.log" >&2
            return 1
        }
        send_line 'echo EZIL-PROBE' >/dev/null 2>&1 || true
        sleep 10
        darwin_since "$2" | grep -qx 'EZIL-PROBE' && return 0
    done
    return 1
}

# ── preparing the hosted boot ──────────────────────────────────────────────

build_modules() {
    local kdir
    kdir="/lib/modules/$(uname -r)/build"
    [ -d "$kdir" ] || {
        echo "no kernel headers at $kdir" >&2
        return 1
    }
    make -s -C "$kdir" M="$REPO/fki-ko" modules >&2 || return 1
    # xnu.ko calls fki's interface, so its modpost needs fki.ko's symbols:
    # without this flag every fki_* symbol comes back "undefined" and the
    # build stops at Module.symvers. Upstream's boot script passes the same.
    make -s -C "$kdir" M="$REPO/xnu-ko" "KBUILD_EXTRA_SYMBOLS=$REPO/fki-ko/Module.symvers" modules >&2 || return 1
    # The PoC's own module, built from this repository's source: the guest's
    # stock 6.8 kernel maps nothing in TTBR1's top window, and xnu.ko's native
    # path requires an L1 table there (guest/topwin/topwin.c has the why).
    make -s -C "$kdir" M=/opt/ezil-poc/topwin modules >&2 || return 1
}

prepare_modules() {
    build_modules || return 1
    if [ ! -d /sys/module/fki ]; then
        if ! insmod "$REPO/fki-ko/fki.ko" carve_base="$CARVE_BASE" carve_mb="$CARVE_MB" >&2; then
            # insmod only has the errno's words; fki's own line is the one that says
            # what is wrong with the carve-out.
            dmesg | grep -a 'fki:' | tail -5 >&2
            return 1
        fi
        [ -d /sys/module/fki ] || {
            echo "fki.ko loaded but /sys/module/fki is absent" >&2
            return 1
        }
    fi
    if [ -d /sys/module/topwin ]; then
        return 0
    fi
    if ! insmod /opt/ezil-poc/topwin/topwin.ko >&2; then
        dmesg | grep -a 'topwin:' | tail -5 >&2
        return 1
    fi
    [ -d /sys/module/topwin ] || {
        echo "topwin.ko loaded but /sys/module/topwin is absent" >&2
        return 1
    }
}

# The disk is made once and then reused: boot B attaches exactly the file boot A
# wrote to, which is the whole point of the second boot.
prepare_disk() {
    mkdir -p "$WORK"
    if [ -f "$WORK/puredarwin.img" ] && [ -f "$WORK/puredarwin.conf" ]; then
        return 0
    fi
    if [ -f "$INPUTS/puredarwin.img" ] && [ -f "$INPUTS/puredarwin.conf" ]; then
        cp --reflink=auto "$INPUTS/puredarwin.img" "$WORK/puredarwin.img" || return 1
        cp "$INPUTS/puredarwin.conf" "$WORK/puredarwin.conf" || return 1
        return 0
    fi
    if [ -f "$INPUTS/puredarwin-image.img" ]; then
        "$REPO/scripts/puredarwin-root.sh" "$INPUTS/puredarwin-image.img" "$WORK/root.tar.gz" >&2 || return 1
        # stdout only: xnulinux-boot.sh sources this file, and the disk script's
        # stderr (sudo's hostname warnings) is not shell. The first run of this
        # captured stderr into the conf and the boot died on line 1 before the
        # hosted kernel ever started.
        "$REPO/scripts/mk-puredarwin-disk.sh" "$WORK/root.tar.gz" "$WORK/puredarwin.img" >"$WORK/puredarwin.conf" || return 1
        [ -s "$WORK/puredarwin.img" ] || return 1
        grep -q '^ROOT_UUID=' "$WORK/puredarwin.conf" || {
            echo "puredarwin.conf has no ROOT_UUID:" >&2
            head -5 "$WORK/puredarwin.conf" >&2
            return 1
        }
        grep -q '^BOOT_UUID=' "$WORK/puredarwin.conf" || {
            echo "puredarwin.conf has no BOOT_UUID:" >&2
            head -5 "$WORK/puredarwin.conf" >&2
            return 1
        }
        return 0
    fi
    echo "no PureDarwin image or disk in $INPUTS" >&2
    return 1
}

# fki_blob_get reads the collection with request_firmware(), which resolves
# image= against /lib/firmware -- an absolute path is looked up under there and
# comes back ENOENT, which is exactly how the first XNU boot failed. Upstream's
# own build writes /lib/firmware/xnu/kc-free.bin and boots IMAGE=xnu/kc-free.bin.
install_collection() {
    mkdir -p /lib/firmware/xnu
    cp "$INPUTS/kit/kc-free.bin" /lib/firmware/xnu/kc-free.bin || return 1
    [ -s /lib/firmware/xnu/kc-free.bin ] || return 1
}

BOOT_PID=""
boot_hosted() {
    # The upstream script owns the memory reservation retries, the module
    # parameters and the halt status; the PoC only supplies where things are.
    (
        cd "$REPO" || exit 1
        MAC_CONF="$WORK/puredarwin.conf" \
            DISK="$WORK/puredarwin.img" \
            IMAGE=xnu/kc-free.bin \
            TRUSTCACHE= \
            GPU=off \
            CPUS="$CPUS" \
            RAM_MB="$RAM_MB" \
            scripts/xnulinux-boot.sh --wait
    ) >"$WORK/boot.log" 2>&1 &
    BOOT_PID=$!
}

await_halt() { # seconds -> 0 clean
    local deadline=$(( $(date +%s) + $1 ))
    while kill -0 "$BOOT_PID" 2>/dev/null; do
        [ "$(date +%s)" -lt "$deadline" ] || return 2
        sleep 2
    done
    wait "$BOOT_PID"
    return $?
}

# ── the XNU stages ─────────────────────────────────────────────────────────

stage_xnu() { # a|b
    local which=$1 start response rc
    start=$(date +%s)

    if ! preflight_ok; then
        emit_failure "the Linux guest is not the shape fki.ko requires: $(preflight_json)"
        finish 1
    fi
    if ! prepare_modules 2>"$WORK/modules.err"; then
        emit_failure "the xnulinux modules did not build or load: $(tail -3 "$WORK/modules.err" | tr '\n' ' ')"
        finish 1
    fi
    if ! prepare_disk 2>"$WORK/disk.err"; then
        emit_failure "the PureDarwin disk is not available: $(tail -3 "$WORK/disk.err" | tr '\n' ' ')"
        finish 1
    fi
    if ! install_collection; then
        emit_failure "the kernel collection could not be installed into /lib/firmware/xnu"
        finish 1
    fi

    boot_hosted
    if ! probe_console "$CONSOLE_TIMEOUT" "$start"; then
        emit_failure "the hosted system did not answer on its console within ${CONSOLE_TIMEOUT}s (boot log: $WORK/boot.log)"
        finish 1
    fi

    if [ "$which" = a ]; then
        send_line "EZIL_CHAL=$CHALLENGE" || {
            emit_failure "the console channel refused a command"
            finish 1
        }
        # /srv is not in the minimal PureDarwin rootfs, and without the
        # directory the write is a "no such file" on the hosted console and
        # the token never reaches the disk that boot B attaches.
        send_line "mkdir -p /srv; printf '%s' '$TOKEN' > /srv/ezil-token.txt; sync" || finish 1
        send_line 'echo EZIL-A $EZIL_CHAL $(cat /srv/ezil-token.txt) $(uname -s)' || finish 1
        response=$(wait_for_darwin "$start" '^EZIL-A ' 1800) || {
            emit_failure "no EZIL-A response from the hosted system within 1800s"
            finish 1
        }
    else
        send_line "EZIL_CHAL=$CHALLENGE" || finish 1
        send_line 'echo EZIL-B $EZIL_CHAL $(cat /srv/ezil-token.txt) $(uname -s)' || finish 1
        response=$(wait_for_darwin "$start" '^EZIL-B ' 1800) || {
            emit_failure "no EZIL-B response from the hosted system within 1800s"
            finish 1
        }
    fi

    send_line halt >/dev/null 2>&1 || true
    rc=1
    await_halt 900
    rc=$?
    local halted=no
    # grep -c, not -q: under pipefail the first command in the pipe fails with
    # SIGPIPE when grep exits early, and a clean halt would read as a failure.
    if [ "$rc" -eq 0 ] &&
        [ "$(journalctl -k --no-pager --since "@$start" -o cat | grep -ac 'xnu: the hosted system halted')" -gt 0 ]; then
        halted=yes
    fi
    emit_object "$([ "$halted" = yes ] && printf true || printf false)" \
        "$(jq -cn --arg response "$response" --arg halt "$halted" --argjson seconds "$(( $(date +%s) - start ))" \
            '{response:$response,halt:(if $halt == "yes" then "clean" else "unclean" end),seconds:$seconds}')"
    finish 0
}

stage_shell() {
    start=$(date +%s)
    prepare_modules 2>"$WORK/modules.err" || {
        emit_failure "the xnulinux modules did not build or load: $(tail -3 "$WORK/modules.err" | tr '\n' ' ')"
        finish 1
    }
    prepare_disk 2>"$WORK/disk.err" || {
        emit_failure "the PureDarwin disk is not available: $(tail -3 "$WORK/disk.err" | tr '\n' ' ')"
        finish 1
    }
    install_collection || {
        emit_failure "the kernel collection could not be installed into /lib/firmware/xnu"
        finish 1
    }
    boot_hosted
    probe_console "$CONSOLE_TIMEOUT" "$start" || true
    # The operator's channel: what is typed on the port goes to the hosted
    # console, and what the hosted console prints comes back. A virtio-serial
    # port is exclusive-open -- the second open, even read-only after a
    # write-only one, comes back EBUSY, which is exactly how the first live
    # session ended -- so it is opened once, both directions on fd 3.
    exec 3<>"$CONTROL" || {
        emit_failure "the operator channel could not be opened: $CONTROL"
        finish 1
    }
    (
        journalctl -k -f -n 0 -q -o cat 2>/dev/null |
            sed -un 's/^fki: darwin console: //p' >&3
    ) &
    while IFS= read -r line <&3; do
        printf '%s\n' "$line" >/dev/xnu-chan0 || break
    done
    emit_failure "the operator session ended"
    finish 0
}

preflight_ok() {
    local json
    json=$(preflight_json)
    printf '%s' "$json" |
        jq -e '(.arch == "aarch64") and (.page_size == 4096)
               and (.pauth == true) and (.headers == true)' >/dev/null
}

# ── entry ──────────────────────────────────────────────────────────────────

# BuildKit bind-mounts /etc/resolv.conf read-only, so the image cannot carry one;
# QEMU's user-mode network has a fixed resolver and this is where it is written.
[ -s /etc/resolv.conf ] || printf 'nameserver 10.0.2.3\n' >/etc/resolv.conf

mkdir -p "$WORK"
case "$STAGE" in
    smoke) stage_smoke ;;
    xnu-a) stage_xnu a ;;
    xnu-b) stage_xnu b ;;
    xnu-shell) stage_shell ;;
    *)
        emit_object false '{"note":"no stage on the kernel command line"}'
        ;;
esac
