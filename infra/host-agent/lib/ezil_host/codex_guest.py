"""Guest-side programs of the managed Codex panel, published by the host inside the verified Codex tree.

vendor_codex publishes the official extension's bin/linux-x86_64 tree read-only over the extension's own folder
(contract §1). In that published copy:
  * `codex` is WRAPPER below (#!/bin/sh), the program the extension starts (its only launch site,
    startCodexProcess, runs `<extension>/bin/linux-x86_64/codex <argv>`);
  * `codex.vendor` is the vendor's own binary, byte for byte the manifest's `codex`;
  * `codex-relay.mjs` is RELAY below.

The wrapper (contract §3), in both modes, first unsets the desktop's EZiL boot credentials
(EZIL_AI_PROXY_TOKEN EZIL_AI_BASE_URL EZIL_EDITOR_BRIDGE_TOKEN EZIL_PROFILE_EDITOR_BOOT_TOKEN). Then:
  * ON, the per-boot socket /run/ezil/codex-panel/panel.sock is present (the host's read-only bind, served only
    while a ci1 owner intent is live): exec code-server's node with the relay, the socket and the same argv. The
    relay sends only {argv, cwd} (never environment) and carries stdio; the host checks the caller and the argv
    and runs Codex in its own isolated runtime (codex_launch, panel_channel, panel_runtime);
  * OFF, no socket: exec `codex.vendor` with the same argv and environment, so stdio and the exit code pass
    through and the user's own ~/.codex sign-in is used, unchanged.

Both programs are constants pinned by sha256 here; vendor_codex writes them into the private temp tree before
the atomic rename and refuses to publish (or reuse) a tree whose copies differ.
"""
import hashlib

WRAPPER_NAME = "codex"
VENDOR_NAME = "codex.vendor"
RELAY_NAME = "codex-relay.mjs"
GUEST_SOCKET = "/run/ezil/codex-panel/panel.sock"
GUEST_NODE = "/usr/lib/code-server/lib/node"

WRAPPER = b"""#!/bin/sh
# EZiL: the `codex` the official Codex extension starts, inside the host-verified copy of its
# bin/linux-x86_64 tree (infra/host-agent/lib/ezil_host/codex_guest.py, vendor_codex.py).
# The vendor's own binary is codex.vendor next to this file.
#
# The desktop's EZiL boot credentials never reach Codex or its tools, in either mode.
unset EZIL_AI_PROXY_TOKEN EZIL_AI_BASE_URL EZIL_EDITOR_BRIDGE_TOKEN EZIL_PROFILE_EDITOR_BOOT_TOKEN
case "$0" in
  */*) here="${0%/*}" ;;
  *) here=. ;;
esac
socket=/run/ezil/codex-panel/panel.sock
node=/usr/lib/code-server/lib/node
# Codex with EZiL (an owner intent is live for this computer and boot): Codex runs on the host. The relay sends
# only the arguments and the working folder, never the environment, and carries stdio over the socket.
if [ -S "$socket" ]; then
  if [ ! -x "$node" ] || [ ! -f "$here/codex-relay.mjs" ]; then
    echo "EZiL: Codex with EZiL cannot start here: this computer's relay is missing. Restart the computer and try again." >&2
    exit 126
  fi
  exec "$node" "$here/codex-relay.mjs" "$socket" "$@"
fi
# Otherwise the user's own Codex, with their own sign-in: same arguments, same environment, same stdio.
exec "$here/codex.vendor" "$@"
"""

RELAY = b"""// EZiL: guest end of the managed Codex panel channel ("Codex with EZiL").
//
// Usage (from the codex wrapper only): node codex-relay.mjs <socket> <codex args...>
//
// The host binds this computer's per-boot Codex socket read-only into the guest
// (infra/host-agent/lib/ezil_host/panel_channel.py, the codex-panel directory). The host checks the
// caller and the arguments, builds the environment itself and runs Codex in its own isolated runtime;
// this relay only carries the extension's arguments, its working folder and stdio. It sends no
// environment and nothing else: the request is exactly {"argv": [...], "cwd": "<folder>"}.
//
// Frames: [u8 type][u32be length][payload], payload at most 1 MiB.
//   relay -> host: OPEN (JSON {argv, cwd}), STDIN, STDIN_EOF
//   host -> relay: STDOUT, STDERR, EXIT (i32be), ERROR (fixed ASCII code)
// The relay exits with EXIT's code. On ERROR, a closed or unreachable socket or a bad frame it
// prints one fixed "EZiL: ..." line to stderr and exits 126.
import net from 'node:net';

const OPEN = 1, STDIN = 2, STDIN_EOF = 3, STDOUT = 4, STDERR = 5, EXIT = 6, ERROR = 7;
const MAX_FRAME = 1 << 20;
const MESSAGES = {
    namespace: 'Codex with EZiL cannot start here: the request did not come from this computer\\'s desktop.',
    stale: 'Codex with EZiL cannot start here: this computer has restarted. Reload the editor window.',
    busy: 'Codex with EZiL is already running in other panels on this computer. Close one and try again.',
    refused: 'Codex with EZiL cannot start here: the extension asked for options that Codex with EZiL does not run.',
    too_large: 'Codex with EZiL stopped: it refused an oversized request.',
    protocol: 'Codex with EZiL stopped: it refused an invalid request.',
    launch_failed: 'Codex with EZiL could not start on this computer. Try again later.',
    not_authorized: 'Codex with EZiL is not enabled for this session. Open Codex with EZiL from EZiL OS to start it.',
};
const UNREACHABLE = 'Codex with EZiL cannot start here: it is not reachable on this computer. Restart the computer and try again.';
const CLOSED = 'Codex with EZiL stopped: the host closed the connection.';
const REFUSED = 'Codex with EZiL cannot start here: the host refused the request.';

const [socketPath, ...args] = process.argv.slice(2);
let finished = false;

function frame(type, payload = Buffer.alloc(0)) {
    const head = Buffer.alloc(5);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(payload.length, 1);
    return Buffer.concat([head, payload]);
}

function finish(code, message) {
    if (finished) return;
    finished = true;
    process.exitCode = code;
    process.stdin.destroy();
    sock.destroy();
    if (message) process.stderr.write(`EZiL: ${message}\\n`);
}

let connected = false;
const sock = net.createConnection({ path: socketPath ?? '' });
sock.on('error', () => finish(126, connected ? CLOSED : UNREACHABLE));
sock.on('close', () => finish(126, connected ? CLOSED : UNREACHABLE));

sock.on('connect', () => {
    connected = true;
    sock.write(frame(OPEN, Buffer.from(JSON.stringify({ argv: args, cwd: process.cwd() }), 'utf8')));
    process.stdin.on('data', (chunk) => {
        for (let at = 0; at < chunk.length; at += MAX_FRAME) {
            if (!sock.write(frame(STDIN, chunk.subarray(at, at + MAX_FRAME)))) {
                process.stdin.pause();
                sock.once('drain', () => process.stdin.resume());
            }
        }
    });
    // Only a frame: closing the socket here would tell the host the panel is gone.
    process.stdin.on('end', () => { if (!finished) sock.write(frame(STDIN_EOF)); });
    process.stdin.on('error', () => { if (!finished) sock.write(frame(STDIN_EOF)); });
});

let buf = Buffer.alloc(0);
sock.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (!finished && buf.length >= 5) {
        const type = buf.readUInt8(0);
        const length = buf.readUInt32BE(1);
        if (length > MAX_FRAME) return finish(126, MESSAGES.protocol);
        if (buf.length < 5 + length) return;
        const payload = buf.subarray(5, 5 + length);
        buf = buf.subarray(5 + length);
        if (type === STDOUT || type === STDERR) {
            const out = type === STDOUT ? process.stdout : process.stderr;
            if (!out.write(payload)) {
                sock.pause();
                out.once('drain', () => sock.resume());
            }
        } else if (type === EXIT && length === 4) {
            return finish(payload.readInt32BE(0) & 0xff);
        } else if (type === ERROR) {
            return finish(126, Object.hasOwn(MESSAGES, payload.toString('latin1')) ? MESSAGES[payload.toString('latin1')] : REFUSED);
        } else {
            return finish(126, MESSAGES.protocol);
        }
    }
});
"""

WRAPPER_SHA256 = "f8986a3aa3532172506101b3c91fe530e7ade3f95b8d8f0cb7ce363dfd5ba8a0"
RELAY_SHA256 = "46db4ed34b4ec539261d08cab374aa10bded0f9e554e6649879b2e70d781398d"


def digest(data):
    return hashlib.sha256(data).hexdigest()


# (published name, mode, bytes, pinned sha256): what vendor_codex adds to the published tree.
EXTRAS = ((WRAPPER_NAME, 0o755, WRAPPER, WRAPPER_SHA256), (RELAY_NAME, 0o644, RELAY, RELAY_SHA256))
