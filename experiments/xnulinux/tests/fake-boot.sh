#!/usr/bin/env bash
# A stand-in for QEMU, for tests/harness.test.sh only.
#
# It writes the same three files a real boot writes (serial.log, result.log and
# nothing else) and it can be told to misbehave in each of the ways the harness
# has to catch. Reaching it is what EZIL_POC_BOOT_CMD exists for; production
# runs never set that variable.
set -uo pipefail

# A long wait that does not hold the caller's stdout open after the signal:
# `sleep 300` would outlive the timeout and keep a pipe to the test runner busy.
wait_forever() {
    trap 'exit 143' TERM INT
    local i=0
    while [ "$i" -lt 300 ]; do
        sleep 1
        i=$((i + 1))
    done
}

boot_dir=$1
stage=$2
challenge=${3:-}
token=${4:-}
run_dir=$(dirname "$boot_dir")
record=$run_dir/fake-token
mode=${FAKE_MODE:-pass}

mkdir -p "$boot_dir"
: >"$boot_dir/serial.log"
: >"$boot_dir/result.log"

send() {
    printf 'EZIL-SEND %s\n' "$1" >>"$boot_dir/serial.log"
}

emit() {
    printf 'EZIL-RESULT %s\n' "$1" >>"$boot_dir/serial.log"
    printf 'EZIL-RESULT %s\n' "$1" >>"$boot_dir/result.log"
}

case "$stage" in
    smoke)
        [ "$mode" = no-result ] && exit 0
        emit '{"stage":"smoke","ok":true,"arch":"aarch64","page_size":4096,"pauth":true,"headers":true,"mem_total_kb":7103412,"kernel":"6.8.0-51-generic","cpus":1}'
        ;;
    xnu-a)
        [ "$mode" = no-result ] && exit 0
        [ "$mode" = timeout-a ] && wait_forever
        [ "$mode" = replace-disk ] && : >"$run_dir/guest.ext4"
        # A real boot writes to its root disk, so mtime always moves: this must
        # not look like a replacement.
        [ "$mode" = touch-disk ] && touch "$run_dir/guest.ext4"
        printf '%s' "$token" >"$record"
        send "EZIL_CHAL=$challenge"
        send "printf '%s' '$token' > /srv/ezil-token.txt; sync"
        send 'echo EZIL-A $EZIL_CHAL $(cat /srv/ezil-token.txt) $(uname -s)'
        response="EZIL-A $challenge $token Darwin"
        if [ "$mode" = echo ]; then
            send "$response"
        fi
        if [ "$mode" = panic ]; then
            emit '{"stage":"xnu-a","ok":true,"response":"","halt":"unclean","seconds":9}'
            exit 0
        fi
        [ "$mode" = no-halt ] && response=''
        emit "$(jq -cn --arg r "$response" --argjson s 42 \
            '{stage:"xnu-a",ok:true,response:$r,halt:"clean",seconds:$s}')"
        ;;
    xnu-b)
        [ "$mode" = no-result ] && exit 0
        [ "$mode" = timeout-b ] && wait_forever
        stored=$(cat "$record" 2>/dev/null || printf 'missing')
        [ "$mode" = wrong-token ] && stored=0123456789abcdef0123456789abcdef
        send "EZIL_CHAL=$challenge"
        send 'echo EZIL-B $EZIL_CHAL $(cat /srv/ezil-token.txt) $(uname -s)'
        [ "$mode" = smuggle ] && send "printf '%s' '$stored' > /srv/ezil-token.txt"
        emit "$(jq -cn --arg r "EZIL-B $challenge $stored Darwin" --argjson s 37 \
            '{stage:"xnu-b",ok:true,response:$r,halt:"clean",seconds:$s}')"
        # A guest that prints its proof and then crashes the emulator: the
        # result alone must not make this a pass.
        [ "$mode" = exit-7 ] && exit 7
        ;;
    *)
        exit 0
        ;;
esac

exit 0
