#!/usr/bin/env bash
# The stages themselves: smoke, the two-boot verify, and the interactive boot.
#
# FAIL CLOSED, AND SAY WHICH WAY IT FAILED
#   pass     every assertion held and the proof is in the JSON beside the logs
#   fail     a boot ran and did not produce the required evidence
#   blocked  a prerequisite the PoC cannot supply (a kernel kit) is missing;
#            exit 3 so CI can tell "the harness is broken" from "the operator
#            has not built XNU yet"
#
# The two-boot test is the only thing here that proves anything about XNU:
# smoke proves the ARM64 Linux image boots and has the CPU and memory shape
# fki.ko demands, and nothing more.

FAILURES=()
VERDICT=pass

stage_fail() { FAILURES+=("$1"); }
stage_block() {
    VERDICT=blocked
    FAILURES+=("$1")
}

require_base() {
    local base=$POC_WORKDIR/disks/base
    [ -f "$base/Image" ] && [ -f "$base/initrd.img" ] && [ -f "$base/linux-root.ext4" ] ||
        die "the base disks are missing from $base; run ./poc build first (or drop --no-build)"
}

# A writable copy per run: a failed run must not be able to poison the next
# one, and the base image must stay the thing the manifest recorded.
prepare_run_disk() {
    local run_dir=$1
    cp --reflink=auto --sparse=always "$POC_WORKDIR/disks/base/linux-root.ext4" "$run_dir/guest.ext4" ||
        die "could not copy the base disk into $run_dir"
}

# Device, inode and size: what changes when the file is replaced. mtime is
# deliberately absent -- every boot writes to its root disk, so comparing mtime
# would report a replacement on a run where nothing was replaced, which is
# exactly the false failure this check must not produce. An in-place `cp` over
# the disk is not covered; recreating it is, and that is what a harness bug or
# an operator swap does.
disk_identity() { stat -c '%d:%i:%s' "$1"; }

record_stage() { # name ok seconds timeout log result
    jq -cn --arg name "$1" --argjson ok "$2" --argjson seconds "$3" --argjson timeout "$4" \
        --arg log "$5" --argjson result "${6:-null}" \
        '{name:$name,ok:$ok,seconds:$seconds,timeout_s:$timeout,log:$log,result:$result}' \
        >>"$RUN_DIR/stages.jsonl"
}

finish_result() { # run_dir mode
    local run_dir=$1 mode=$2 failures_json stage_json
    failures_json=$(
        if [ "${#FAILURES[@]}" -eq 0 ]; then
            printf '[]'
        else
            printf '%s\n' "${FAILURES[@]}" | jq -R . | jq -sc .
        fi
    )
    stage_json=$(jq -sc . "$run_dir/stages.jsonl" 2>/dev/null || printf '[]')
    jq -n \
        --arg at "$(now_iso)" \
        --arg verdict "$VERDICT" \
        --argjson ok "$([ "$VERDICT" = pass ] && printf true || printf false)" \
        --arg pin "$POC_XNULINUX_PIN" \
        --arg mode "$mode" \
        --argjson failures "$failures_json" \
        --argjson stages "${stage_json:-[]}" \
        '{at:$at,ok:$ok,verdict:$verdict,mode:$mode,upstream_pin:$pin,failures:$failures,stages:$stages}' \
        >"$run_dir/result.json"
}

# One boot's outcome, decided here and nowhere else. Timeout, nonzero emulator
# exit and a missing result are three different failures, and a result is only
# accepted when the exit status agrees with it: QEMU returns 0 after a guest
# poweroff, so anything else is a crash -- including one after the proof.
# Sets BOOT_JSON on success and BOOT_WHY on failure.
boot_outcome() { # rc boot_dir name seconds
    local rc=$1 boot_dir=$2 name=$3 secs=$4
    BOOT_JSON=""
    if [ "$POC_BOOT_TIMED_OUT" -eq 1 ]; then
        BOOT_WHY="$name: the boot did not finish within ${secs}s"
        return 1
    fi
    if [ "$rc" -ne 0 ]; then
        BOOT_WHY="$name: QEMU exited $rc (see $boot_dir/qemu.log)"
        return 1
    fi
    if ! BOOT_JSON=$(read_result "$boot_dir"); then
        BOOT_WHY="$name: no result from the guest (see $boot_dir/serial.log)"
        return 1
    fi
    return 0
}

# A stage's own verdict: did its assertions add a failure?
stage_ok() { # failures-before
    [ "${#FAILURES[@]}" -eq "$1" ] && printf true || printf false
}

# EL1 is not readable from user space, so the PoC asserts the flag that decides
# it and lets fki.ko be the authority on the result: it refuses to load at EL2.
assert_virtualization_off() { # boot_dir
    grep -q '^virt,virtualization=off' "$1/qemu.args" && return 0
    stage_fail "the QEMU command does not say virtualization=off, so EL1 is not guaranteed (see $1/qemu.args)"
}

assert_jq() { # boot_dir expression message
    local json
    json=$(read_result "$1") || {
        stage_fail "$3: no EZIL-RESULT line (the guest never reached the agent; see $1/serial.log)"
        return 1
    }
    if ! printf '%s' "$json" | jq -e "$2" >/dev/null 2>&1; then
        stage_fail "$3: $2 did not hold; the guest said: $json"
        return 1
    fi
    return 0
}

# ── smoke ───────────────────────────────────────────────────────────────────

cmd_smoke() {
    parse_common_args "$@"
    [ -n "$EZIL_POC_BOOT_CMD" ] || need_docker
    [ "$OPT_NO_BUILD" -eq 1 ] || {
        need_buildx
        [ -f "$POC_WORKDIR/images/manifest.json" ] || die "no images built; run ./poc build first"
    }
    require_base
    have jq || die "jq is not installed"

    RUN_DIR=$(run_dir_new)
    : >"$RUN_DIR/stages.jsonl"
    prepare_run_disk "$RUN_DIR"
    local secs=${OPT_TIMEOUT:-$(stage_timeout smoke)} start
    start=$(epoch)
    log "smoke: booting the ARM64 Linux guest (timeout ${secs}s)"
    boot_guest "$RUN_DIR" smoke "" "" "$secs"
    local rc=$? before=${#FAILURES[@]} json=""
    assert_virtualization_off "$RUN_DIR/boot-smoke"
    if boot_outcome "$rc" "$RUN_DIR/boot-smoke" smoke "$secs"; then
        json=$BOOT_JSON
        printf '%s' "$json" | jq -e '
            .ok == true
            and .arch == "aarch64"
            and .page_size == 4096
            and .pauth == true
            and .headers == true
            and (.mem_total_kb | tonumber) >= 6000000' >/dev/null 2>&1 ||
            stage_fail "smoke: the guest's preflight is not the shape fki.ko requires; it said: $json"
        record_stage smoke "$(stage_ok "$before")" "$(($(epoch) - start))" "$secs" "boot-smoke/serial.log" "$json"
    else
        record_stage smoke false "$(($(epoch) - start))" "$secs" "boot-smoke/serial.log" null
        stage_fail "$BOOT_WHY"
    fi

    [ "${#FAILURES[@]}" -eq 0 ] || VERDICT=fail
    finish_result "$RUN_DIR" smoke
    report_run "$RUN_DIR" smoke
    # A writable copy of a 16 GiB disk is not evidence worth keeping when the
    # run passed; a failing run keeps it, and --keep keeps both.
    if [ "$VERDICT" = pass ] && [ "$OPT_KEEP" -eq 0 ]; then
        rm -f "$RUN_DIR/guest.ext4"
    fi
    [ "$VERDICT" = pass ]
}

report_run() { # run_dir command
    local run_dir=$1 command=$2 name f
    name=$(basename "$run_dir")
    case "$VERDICT" in
        pass) log "$command: passed in $name" ;;
        blocked) warn "$command: blocked in $name; the missing input is named below" ;;
        *) warn "$command: failed; the reason is in $run_dir/result.json" ;;
    esac
    for f in "${FAILURES[@]}"; do
        [ -z "$f" ] || printf '  - %s\n' "$f" >&2
    done
}

# ── verify ──────────────────────────────────────────────────────────────────

cmd_verify() {
    parse_common_args "$@"
    [ -n "$EZIL_POC_BOOT_CMD" ] || need_docker
    require_base
    have jq || die "jq is not installed"

    RUN_DIR=$(run_dir_new)
    : >"$RUN_DIR/stages.jsonl"
    prepare_run_disk "$RUN_DIR"
    local disk=$RUN_DIR/guest.ext4 identity_before identity_after
    identity_before=$(disk_identity "$disk")

    # Stage 1: the image and the Linux boot. Cheap next to what follows, and it
    # is the stage that can tell "QEMU is misconfigured" from "XNU did not boot".
    local secs start json
    secs=${OPT_TIMEOUT:-$(stage_timeout smoke)}
    start=$(epoch)
    log "verify: stage 1/3, the ARM64 Linux guest (timeout ${secs}s)"
    boot_guest "$RUN_DIR" smoke "" "" "$secs"
    local rc=$? before=${#FAILURES[@]} json=""
    assert_virtualization_off "$RUN_DIR/boot-smoke"
    if boot_outcome "$rc" "$RUN_DIR/boot-smoke" smoke "$secs"; then
        json=$BOOT_JSON
        printf '%s' "$json" | jq -e '.ok == true and .arch == "aarch64" and .page_size == 4096 and .pauth == true' >/dev/null 2>&1 ||
            stage_fail "smoke: the guest is not the ARM64 4 KiB system the PoC requires; it said: $json"
        record_stage smoke "$(stage_ok "$before")" "$(($(epoch) - start))" "$secs" "boot-smoke/serial.log" "$json"
    else
        record_stage smoke false "$(($(epoch) - start))" "$secs" "boot-smoke/serial.log" null
        stage_fail "$BOOT_WHY"
    fi

    # Stage 2 and 3 need kc-free.bin and the disk built from it. Without a kit
    # there is nothing honest to run, so stop here and say so.
    if [ "${#FAILURES[@]}" -ne 0 ]; then
        VERDICT=fail
        finish_result "$RUN_DIR" verify
        report_run "$RUN_DIR" verify
        warn "verify: the Linux guest stage failed, so the XNU stages were not started"
        return 1
    fi

    local missing=()
    [ -f "$(poc_inputs)/kit/kc-free.bin" ] || missing+=("a kernel kit (--kit)")
    if [ ! -f "$(poc_inputs)/puredarwin.img" ] && [ ! -f "$(poc_inputs)/puredarwin-image.img" ]; then
        missing+=("a PureDarwin image (--puredarwin-image) or disk (--puredarwin-disk)")
    fi
    if [ "${#missing[@]}" -gt 0 ]; then
        local joined="" m
        for m in "${missing[@]}"; do
            if [ -z "$joined" ]; then joined=$m; else joined="$joined; $m"; fi
        done
        stage_block "xnu: the PoC was not given $joined"
        VERDICT=blocked
        finish_result "$RUN_DIR" verify
        report_run "$RUN_DIR" verify
        warn "verify: blocked, not failed: an input the PoC cannot make for itself is missing"
        return 3
    fi

    local challenge_a challenge_b token
    challenge_a=$(random_token)
    challenge_b=$(random_token)
    token=$(random_token)

    # Stage 2: boot A. Darwin writes the token and answers with a line that was
    # never sent to it.
    secs=${OPT_TIMEOUT:-$(stage_timeout xnu-a)}
    start=$(epoch)
    log "verify: stage 2/3, hosted XNU boot A: write, read back, halt (timeout ${secs}s)"
    boot_guest "$RUN_DIR" xnu-a "$challenge_a" "$token" "$secs"
    rc=$? before=${#FAILURES[@]} json=""
    if boot_outcome "$rc" "$RUN_DIR/boot-xnu-a" xnu-a "$secs"; then
        json=$BOOT_JSON
        check_xnu_a "$RUN_DIR/boot-xnu-a" "$json" "$challenge_a" "$token"
        record_stage xnu-a "$(stage_ok "$before")" "$(($(epoch) - start))" "$secs" "boot-xnu-a/serial.log" "$json"
    else
        record_stage xnu-a false "$(($(epoch) - start))" "$secs" "boot-xnu-a/serial.log" null
        stage_fail "$BOOT_WHY"
    fi

    # The disk has to be the same file before boot B: a replaced disk would make
    # the read-back prove nothing.
    identity_after=$(disk_identity "$disk")
    [ "$identity_after" = "$identity_before" ] ||
        stage_fail "the guest disk was replaced between the boots ($identity_before became $identity_after)"

    # Stage 3: boot B, new QEMU process, same disk, new challenge, and the token
    # is never sent to it.
    secs=${OPT_TIMEOUT:-$(stage_timeout xnu-b)}
    start=$(epoch)
    log "verify: stage 3/3, hosted XNU boot B: read the token from disk (timeout ${secs}s)"
    boot_guest "$RUN_DIR" xnu-b "$challenge_b" "" "$secs"
    rc=$? before=${#FAILURES[@]} json=""
    if boot_outcome "$rc" "$RUN_DIR/boot-xnu-b" xnu-b "$secs"; then
        json=$BOOT_JSON
        check_xnu_b "$RUN_DIR/boot-xnu-b" "$json" "$challenge_b" "$token"
        record_stage xnu-b "$(stage_ok "$before")" "$(($(epoch) - start))" "$secs" "boot-xnu-b/serial.log" "$json"
    else
        record_stage xnu-b false "$(($(epoch) - start))" "$secs" "boot-xnu-b/serial.log" null
        stage_fail "$BOOT_WHY"
    fi

    [ "${#FAILURES[@]}" -eq 0 ] || VERDICT=fail
    finish_result "$RUN_DIR" verify
    report_run "$RUN_DIR" verify

    if [ "$VERDICT" = pass ]; then
        log "verify: passed. boot A wrote a value, boot B read it back from the same disk."
        [ "$OPT_KEEP" -eq 1 ] || rm -f "$disk"
    else
        warn "verify: failed; the disk is kept at $disk for the next look"
    fi
    [ "$VERDICT" = pass ]
}

check_xnu_a() { # boot_dir json challenge token
    local boot_dir=$1 json=$2 challenge=$3 token=$4 response line echoed=0
    assert_jq "$boot_dir" '.ok == true' "xnu-a" || return 0
    assert_jq "$boot_dir" '.halt == "clean"' "xnu-a: the hosted system did not halt cleanly" || return 0
    response=$(printf '%s' "$json" | jq -r '.response // ""')
    case "$response" in
        EZIL-A\ *) ;;
        *) stage_fail "xnu-a: no EZIL-A response line (got: ${response:-none})"; return 0 ;;
    esac
    case "$response" in
        *"$challenge"*) ;;
        *) stage_fail "xnu-a: the response does not carry the challenge" ;;
    esac
    case "$response" in
        *"$token"*) ;;
        *) stage_fail "xnu-a: the response does not carry the token it was asked to write" ;;
    esac
    # The anti-echo check: the whole response must not be one of the lines the
    # harness sent, or a shell that merely prints its input would pass.
    while IFS= read -r line; do
        [ -z "$line" ] || [ "$line" != "$response" ] || echoed=1
    done < <(sent_lines "$boot_dir")
    [ "$echoed" -eq 0 ] || stage_fail "xnu-a: the response is one of the lines the harness sent; nothing was executed"
}

check_xnu_b() { # boot_dir json challenge token
    local boot_dir=$1 json=$2 challenge=$3 token=$4 response sent
    assert_jq "$boot_dir" '.ok == true' "xnu-b" || return 0
    assert_jq "$boot_dir" '.halt == "clean"' "xnu-b: the hosted system did not halt cleanly" || return 0
    response=$(printf '%s' "$json" | jq -r '.response // ""')
    case "$response" in
        EZIL-B\ *) ;;
        *) stage_fail "xnu-b: no EZIL-B response line (got: ${response:-none})"; return 0 ;;
    esac
    case "$response" in
        *"$challenge"*) ;;
        *) stage_fail "xnu-b: the response does not carry the new challenge" ;;
    esac
    case "$response" in
        *"$token"*) ;;
        *) stage_fail "xnu-b: the token written in boot A was not read back from the disk" ;;
    esac
    sent=$(sent_lines "$boot_dir")
    case "$sent" in
        *"$token"*) stage_fail "xnu-b: the harness sent boot A's token during boot B; the read-back proves nothing" ;;
        *) ;;
    esac
}

# ── boot (interactive) ──────────────────────────────────────────────────────

cmd_boot() {
    parse_common_args "$@"
    need_docker
    require_base
    RUN_DIR=$(run_dir_new)
    : >"$RUN_DIR/stages.jsonl"
    prepare_run_disk "$RUN_DIR"
    POC_SECOND_SERIAL="unix:/work/runs/$(basename "$RUN_DIR")/console.sock,server=on,wait=off"
    log "boot: the hosted console is on the socket; type at the Darwin prompt (Ctrl-a x to leave)"
    log "boot: the Linux console is in $RUN_DIR/boot-xnu-shell/serial.log"
    boot_guest "$RUN_DIR" xnu-shell "" "" 86400 &
    local boot_pid=$!
    sleep 5
    docker run --rm -it --init -v "$POC_WORKDIR:/work" "$POC_RUNNER_TAG" \
        python3 /opt/poc/bridge.py "/work/runs/$(basename "$RUN_DIR")/console.sock" || true
    docker kill "poc-xnu-shell-$$" >/dev/null 2>&1 || true
    kill "$boot_pid" 2>/dev/null || true
    warn "boot: session over; logs are in $RUN_DIR"
}
