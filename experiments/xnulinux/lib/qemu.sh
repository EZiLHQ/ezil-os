#!/usr/bin/env bash
# One QEMU boot of the guest image, and the two ways a result can come back.
#
# The guest is a real Ubuntu 24.04 ARM64 system under full-system TCG: 16 GiB of
# RAM, the first 7 GiB visible to Linux, the 8 GiB above 0x200000000 reserved
# for the hosted kernel. Nothing here needs KVM, a device passthrough or root on
# the host: the `virt` machine with `virtualization=off` boots Linux at EL1,
# which is what fki.ko insists on.

qemu_append() { # stage challenge token
    printf 'root=/dev/vda rw console=ttyAMA0 mem=%s nokaslr log_buf_len=128M loglevel=4' "$POC_LINUX_MEM"
    printf ' ezil.stage=%s' "$1"
    [ -z "${2:-}" ] || printf ' ezil.challenge=%s' "$2"
    [ -z "${3:-}" ] || printf ' ezil.token=%s' "$3"
    printf ' ezil.carve_base=%s ezil.carve_mb=%s ezil.cpus=%s ezil.ram_mb=%s ezil.console_timeout=%s' \
        "$POC_CARVE_BASE" "$POC_CARVE_MB" "$POC_CPUS" "$POC_XNU_RAM_MB" "$POC_CONSOLE_TIMEOUT"
}

qemu_args() { # boot_dir stage challenge token serial_spec
    local boot_dir=$1 stage=$2 challenge=${3:-} token=${4:-} serial=${5:-file:$1/serial.log}
    # The writable disk is one per run, beside the per-boot directories: boot A
    # and boot B both attach it, which is what makes persistence the thing being
    # tested rather than a fresh disk each time.
    local disk
    disk=$(dirname "$boot_dir")/guest.ext4
    # romfile= (empty) on the NIC: the runner image carries no QEMU option ROM,
    # and a virtio NIC needs none. Without it QEMU exits before the guest starts
    # with "failed to find romfile efi-virtio.rom".
    printf '%s\n' \
        -machine virt,virtualization=off,gic-version=3 \
        -cpu max,pauth-impdef=on \
        -smp 2 \
        -m "$POC_VM_MB" \
        -kernel /work/disks/base/Image \
        -initrd /work/disks/base/initrd.img \
        -append "$(qemu_append "$stage" "$challenge" "$token")" \
        -drive "if=none,id=root,file=$disk,format=raw,cache=writeback" \
        -device virtio-blk-pci,drive=root \
        -device virtio-serial-pci \
        -chardev "file,id=res,path=$boot_dir/result.log" \
        -device "virtserialport,chardev=res,name=ezil.result" \
        -netdev user,id=net0 \
        -device virtio-net-pci,netdev=net0,romfile= \
        -serial "$serial" \
        -display none \
        -monitor none \
        -no-reboot
    # `poc boot` attaches the operator's channel as a second virtio-serial
    # port, not a second -serial: the `virt` machine has one PL011 UART only,
    # so a second serial has no guest-side device to land on. POC_SECOND_SERIAL
    # carries the unix socket QEMU serves; the bridge in runner/ talks to it.
    if [ -n "${POC_SECOND_SERIAL:-}" ]; then
        printf '%s\n' \
            -chardev "socket,id=op,path=$POC_SECOND_SERIAL,server=on,wait=off" \
            -device "virtserialport,chardev=op,name=ezil.operator"
    fi
}

# boot_guest RUN_DIR STAGE CHALLENGE TOKEN SECONDS
#
# Returns QEMU's own status in POC_BOOT_STATUS, and 124 in POC_BOOT_TIMED_OUT
# when the clock ran out first. Both are facts the caller has to act on: a
# timed-out boot is not a slow pass.
boot_guest() {
    local run_dir=$1 stage=$2 challenge=${3:-} token=${4:-} secs=$5
    local boot_dir=$run_dir/boot-$stage
    mkdir_p "$boot_dir"
    POC_BOOT_TIMED_OUT=0
    qemu_args "/work/runs/$(basename "$run_dir")/boot-$stage" "$stage" "$challenge" "$token" \
        >"$boot_dir/qemu.args"

    local rc=0
    if [ -n "$EZIL_POC_BOOT_CMD" ]; then
        # The harness tests' seam; see lib/common.sh. It gets the run directory,
        # the stage, the challenge and the token, and it writes the same three
        # files QEMU would.
        timeout --foreground "$secs" "$EZIL_POC_BOOT_CMD" "$boot_dir" "$stage" "$challenge" "$token" ||
            rc=$?
    else
        local args=()
        readarray -t args <"$boot_dir/qemu.args"
        docker run --rm --init --name "poc-$stage-$$" -v "$POC_WORKDIR:/work" \
            "$POC_RUNNER_TAG" qemu-system-aarch64 "${args[@]}" \
            >"$boot_dir/qemu.log" 2>&1 &
        local pid=$!
        local waited=0
        while kill -0 "$pid" 2>/dev/null; do
            if [ "$waited" -ge "$secs" ]; then
                docker kill "poc-$stage-$$" >/dev/null 2>&1 || true
                kill "$pid" 2>/dev/null || true
                POC_BOOT_TIMED_OUT=1
                rc=124
                break
            fi
            sleep 1
            waited=$((waited + 1))
        done
        if [ "$POC_BOOT_TIMED_OUT" -eq 0 ]; then
            wait "$pid"
            rc=$?
        fi
    fi
    [ "$rc" -ne 124 ] || POC_BOOT_TIMED_OUT=1
    POC_BOOT_STATUS=$rc
    # The status is the return value AND stays in POC_BOOT_STATUS: the callers
    # read $?, and one that reads the variable instead gets the same answer.
    return "$rc"
}

# The result comes back on two channels and the virtio one wins: a JSON line on
# a chardev file cannot be scrambled by a kernel print landing in the middle of
# it, which is exactly what happens on a serial console during a boot.
read_result() { # boot_dir
    local boot_dir=$1 line
    if [ -s "$boot_dir/result.log" ]; then
        line=$(grep -a '^EZIL-RESULT ' "$boot_dir/result.log" | tail -1 | sed 's/^EZIL-RESULT //')
        if [ -n "$line" ] && printf '%s' "$line" | jq -e . >/dev/null 2>&1; then
            printf '%s' "$line" | jq -c .
            return 0
        fi
    fi
    [ -s "$boot_dir/serial.log" ] || return 1
    line=$(grep -a 'EZIL-RESULT {' "$boot_dir/serial.log" | tail -1 |
        sed -e 's/.*EZIL-RESULT //' -e 's/\r$//')
    [ -n "$line" ] || return 1
    printf '%s' "$line" | jq -c . 2>/dev/null || return 1
}

# Every command the agent typed into the hosted system, as the agent recorded
# it. The two-boot test needs these: boot B must prove it never received boot
# A's token, and the only way to prove that is to look at what was sent.
sent_lines() { # boot_dir
    grep -a '^EZIL-SEND ' "$1/serial.log" 2>/dev/null | sed 's/^EZIL-SEND //' | tr -d '\r' || true
}
