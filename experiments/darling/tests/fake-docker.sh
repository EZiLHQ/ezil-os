#!/usr/bin/env bash
# A stand-in for docker, so the harness's own logic can be tested without a daemon.
#
# It answers the subcommands `poc` uses and fakes the two things a stage asserts on:
# the Darwin shell's output, and the artifacts a GUI run leaves behind. What it
# prints is chosen by FAKE_DARLING_SCENARIO, so a test can check that the harness
# FAILS when the container only ever shows Linux.

set -uo pipefail

scenario=${FAKE_DARLING_SCENARIO:-darwin}

case "$1" in
version)
    echo "29.10.1"
    ;;
build)
    echo "Successfully built fake-image"
    ;;
image)
    case "$2" in
    inspect) exit 0 ;;
    rm) exit 0 ;;
    *) exit 0 ;;
    esac
    ;;
run)
    # Find the host directory mounted at /out, and whether this is a GUI run.
    host_out=""
    gui=no
    prev=""
    for arg in "$@"; do
        if [ "$prev" = "-v" ]; then
            case "$arg" in
            *:/out) host_out=${arg%:/out} ;;
            esac
        fi
        case "$arg" in
        */run.sh) gui=yes ;;
        esac
        prev=$arg
    done

    if [ "$gui" = yes ]; then
        mkdir -p "$host_out"
        case "$scenario" in
        blank)
            printf 'colors=1 stddev=0 size=1280x800\n' >"$host_out/screen.txt"
            printf '\n  Root window id: 0x21f (the root window) (has no name)\n     0 children.\n' \
                >"$host_out/windows.txt"
            ;;
        linux)
            printf 'Darwin was never reached\n' >"$host_out/shell.log"
            ;;
        *)
            printf 'colors=3 stddev=22299.6 size=1280x800\n' >"$host_out/screen.txt"
            printf '  Root window id: 0x21f (the root window) (has no name)\n' >"$host_out/windows.txt"
            printf '     0x400002 "EZiL Darling PoC": ("hello" "hello")  480x342+400+229  +400+229\n' \
                >>"$host_out/windows.txt"
            ;;
        esac
        printf '\x89PNG\r\n\x1a\nfake' >"$host_out/root.png"
        echo "EZIL-RESULT fake gui"
        exit 0
    fi

    # A shell run: the smoke stage reads this output.
    case "$scenario" in
    linux)
        echo "Setting up a new Darling prefix at /home/darling/.darling"
        echo "Linux"
        echo "Cannot mount overlay: Invalid argument"
        ;;
    blank)
        echo "Setting up a new Darling prefix at /home/darling/.darling"
        ;;
    *)
        echo "Setting up a new Darling prefix at /home/darling/.darling"
        echo "Darwin"
        echo "x86_64"
        echo "ProductName:    macOS"
        echo "ProductVersion: 11.7.4"
        echo "BuildVersion:   Darling"
        ;;
    esac
    exit 0
    ;;
*)
    echo "fake-docker: unsupported subcommand: $*" >&2
    exit 1
    ;;
esac
