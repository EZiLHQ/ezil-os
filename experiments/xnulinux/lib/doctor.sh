#!/usr/bin/env bash
# ./poc doctor: the checks that have to pass before an expensive build starts.
#
# Every failing check prints the command that fixes it. A check that cannot run
# because an earlier one failed is not silently skipped: it is reported as
# "blocked", which is neither a pass nor a warning.

DOC_IDS=()
DOC_STATUS=()
DOC_DETAIL=()
DOC_FIX=()

doc_check() {
    DOC_IDS+=("$1")
    DOC_STATUS+=("$2")
    DOC_DETAIL+=("$3")
    DOC_FIX+=("${4:-}")
}

doc_failed() {
    local i
    for i in "${!DOC_STATUS[@]}"; do
        [ "${DOC_STATUS[$i]}" = fail ] && return 0
    done
    return 1
}

doc_tally() {
    local i
    DOC_PASS=0
    DOC_WARN=0
    DOC_FAIL=0
    for i in "${!DOC_STATUS[@]}"; do
        case "${DOC_STATUS[$i]}" in
            pass) DOC_PASS=$((DOC_PASS + 1)) ;;
            warn) DOC_WARN=$((DOC_WARN + 1)) ;;
            fail) DOC_FAIL=$((DOC_FAIL + 1)) ;;
        esac
    done
}

doc_json() {
    local i
    {
        printf '{"ok":%s,"checks":[' "$([ "$DOC_FAIL" -eq 0 ] && printf true || printf false)"
        for i in "${!DOC_IDS[@]}"; do
            [ "$i" -eq 0 ] || printf ','
            jq -cn --arg id "${DOC_IDS[$i]}" --arg status "${DOC_STATUS[$i]}" \
                --arg detail "${DOC_DETAIL[$i]}" --arg fix "${DOC_FIX[$i]}" \
                '{id:$id,status:$status,detail:$detail,fix:$fix}'
        done
        printf ']}\n'
    }
}

doc_print() {
    local i
    printf '\n'
    for i in "${!DOC_IDS[@]}"; do
        printf '  %-7s %-14s %s\n' "${DOC_STATUS[$i]}" "${DOC_IDS[$i]}" "${DOC_DETAIL[$i]}"
        [ -z "${DOC_FIX[$i]}" ] || printf '        %s\n' "${DOC_FIX[$i]}"
    done
    printf '\n'
    printf '%s passed, %s failed, %s warnings\n' "$DOC_PASS" "$DOC_FAIL" "$DOC_WARN"
}

cmd_doctor() {
    parse_common_args "$@"
    mkdir_p "$POC_WORKDIR"
    have jq || die "jq is not installed (sudo apt-get install -y jq)"

    # ── the host ────────────────────────────────────────────────────────────
    local os_name="unknown" os_id=""
    if [ -r /etc/os-release ]; then
        os_id=$(. /etc/os-release && printf '%s' "${ID:-}")
        os_name=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-unknown}")
    fi
    case "$os_id" in
        ubuntu) doc_check os pass "$os_name" "" ;;
        "") doc_check os fail "not a Linux distribution this check recognises" "use Ubuntu 24.04 LTS (README.md, \"What to install beforehand\")" ;;
        *) doc_check os warn "$os_name (tested on Ubuntu 24.04 LTS)" "" ;;
    esac

    local arch
    arch=$(uname -m)
    case "$arch" in
        x86_64 | aarch64) doc_check arch pass "$arch" "" ;;
        *) doc_check arch fail "$arch" "an x86-64 or arm64 Linux host is required" ;;
    esac

    local cpus
    cpus=$(nproc --all 2>/dev/null || printf 1)
    if [ "$cpus" -ge 4 ]; then
        doc_check cpus pass "$cpus" ""
    elif [ "$cpus" -ge 2 ]; then
        doc_check cpus warn "$cpus (4 or more recommended: emulation is CPU-bound)" ""
    else
        doc_check cpus fail "$cpus" "give the host at least 2 CPUs"
    fi

    # The requirement follows the guest this run will actually start: a fixed
    # floor rejected a 16 GiB CI runner that only boots an 8 GiB guest, and a
    # check that fails for a configuration it was never asked about is a check
    # people learn to ignore.
    local mem_kb mem_gib need_gib
    mem_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
    mem_gib=$((mem_kb / 1024 / 1024))
    need_gib=$((POC_VM_MB / 1024 + 4))
    if [ "$mem_gib" -ge $((need_gib + 8)) ]; then
        doc_check memory pass "${mem_gib} GiB (a ${POC_VM_MB} MB guest needs ${need_gib} GiB)" ""
    elif [ "$mem_gib" -ge "$need_gib" ]; then
        doc_check memory warn "${mem_gib} GiB: ${need_gib} GiB for a ${POC_VM_MB} MB guest, little headroom" "close other work, or lower EZIL_POC_VM_MB"
    else
        doc_check memory fail "${mem_gib} GiB, and a ${POC_VM_MB} MB guest needs ${need_gib} GiB" "lower EZIL_POC_VM_MB, or run on a host with at least ${need_gib} GiB"
    fi

    # ── disk ────────────────────────────────────────────────────────────────
    local free_gib
    free_gib=$(df -Pk "$POC_WORKDIR" | awk 'NR == 2 { print int($4 / 1024 / 1024) }')
    if [ "$free_gib" -ge 40 ]; then
        doc_check disk pass "${free_gib} GiB free in $POC_WORKDIR" ""
    elif [ "$free_gib" -ge 20 ]; then
        doc_check disk warn "${free_gib} GiB free in $POC_WORKDIR (40 GiB recommended)" "the first cold build measures the real figure; README.md records it"
    else
        doc_check disk fail "${free_gib} GiB free in $POC_WORKDIR" "free at least 20 GiB, or pass --workdir on a larger filesystem"
    fi

    # ── docker ──────────────────────────────────────────────────────────────
    if ! have docker; then
        doc_check docker-cli fail "docker is not installed" \
            "sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin (docs.docker.com/engine/install/ubuntu)"
        doc_check docker-daemon blocked "no docker CLI to talk to" ""
        doc_check buildx blocked "no docker CLI" ""
        doc_check arm64-exec blocked "no docker CLI" ""
    else
        doc_check docker-cli pass "$(docker --version 2>/dev/null | head -1)" ""
        local info
        if info=$(docker info --format '{{.ServerVersion}} {{.DockerRootDir}}' 2>/dev/null); then
            doc_check docker-daemon pass "Docker ${info% *}, root ${info#* }" ""
            local root_dir root_free
            root_dir=${info#* }
            root_free=$(df -Pk "$root_dir" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024 / 1024) }')
            if [ -n "${root_free:-}" ] && [ "$root_free" -lt 20 ]; then
                doc_check docker-disk fail "${root_free} GiB free on $root_dir" "free space, or move Docker's root (daemon.json \"data-root\")"
            else
                doc_check docker-disk pass "${root_free:-?} GiB free on $root_dir" ""
            fi
        else
            doc_check docker-daemon fail "the daemon is not reachable" "sudo systemctl start docker; add the account to the docker group and log in again"
            doc_check docker-disk blocked "no daemon" ""
        fi
        if docker buildx version >/dev/null 2>&1; then
            doc_check buildx pass "$(docker buildx version | head -1)" ""
        else
            doc_check buildx fail "docker buildx is not available" "sudo apt-get install -y docker-buildx-plugin"
        fi
        # The one check that proves the builder really executes ARM64 code: a
        # multi-platform build that only *builds* can be satisfied by caching.
        if timeout 300 docker run --rm --platform linux/arm64 "$POC_PROBE_IMAGE" uname -m >/dev/null 2>&1; then
            doc_check arm64-exec pass "linux/arm64 binaries execute" ""
        else
            doc_check arm64-exec fail "linux/arm64 binaries do not execute here" \
                "docker run --privileged --rm tonistiigi/binfmt --install arm64"
        fi
    fi

    # ── inputs ──────────────────────────────────────────────────────────────
    if [ -z "$OPT_KIT" ]; then
        doc_check kit warn "no kernel kit given" \
            "smoke works without one; verify needs --kit (see README.md, \"What you supply\")"
    elif [ -d "$OPT_KIT" ] && [ -f "$OPT_KIT/kc-free.bin" ]; then
        doc_check kit pass "$OPT_KIT" ""
    elif [ -f "$OPT_KIT" ]; then
        doc_check kit pass "$OPT_KIT (archive)" ""
    else
        doc_check kit fail "$OPT_KIT does not exist or holds no kc-free.bin" "point --kit at the directory scripts/apple-kc/package.sh wrote"
    fi

    doc_tally
    if [ "$OPT_JSON" -eq 1 ]; then
        doc_json
    else
        doc_print
    fi
    doc_failed && return 1
    return 0
}
