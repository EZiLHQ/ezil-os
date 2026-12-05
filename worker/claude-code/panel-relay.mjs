// Guest end of the managed Claude Code panel channel.
//
// Usage (from claude-process-wrapper.sh only): node panel-relay.mjs <socket> <CLI args...>
//
// The host binds this computer's per-boot panel socket read-only into the guest
// (infra/host-agent/lib/ezil_host/panel_channel.py). The host checks the caller, rebuilds
// the argv and env itself and runs the CLI in its own isolated runtime; this relay only
// carries the extension's arguments, its working folder and stdio. It sends no environment,
// no path of the extension's bundled program and nothing else: the request is exactly
// {"argv": [...], "cwd": "<folder>"}. The host runs in that folder only if it is the
// workspace or below it.
//
// Frames: [u8 type][u32be length][payload], payload at most 1 MiB.
//   relay -> host: OPEN (JSON {argv}), STDIN, STDIN_EOF
//   host -> relay: STDOUT, STDERR, EXIT (i32be), ERROR (fixed ASCII code)
// The relay exits with EXIT's code. On ERROR, a closed or unreachable socket or a bad
// frame it prints one fixed "EZiL: ..." line to stderr and exits 126.
import net from 'node:net';

const OPEN = 1, STDIN = 2, STDIN_EOF = 3, STDOUT = 4, STDERR = 5, EXIT = 6, ERROR = 7;
const MAX_FRAME = 1 << 20;
const MESSAGES = {
    namespace: 'Claude Code cannot start here: the request did not come from this computer\'s desktop.',
    stale: 'Claude Code cannot start here: this computer has restarted. Reload the editor window.',
    busy: 'Claude Code is already running in another panel on this computer. Close it and try again.',
    refused: 'Claude Code cannot start here: this computer runs Claude Code only as the managed panel, and the requested options are not available.',
    too_large: 'Claude Code stopped: the managed panel refused an oversized request.',
    protocol: 'Claude Code stopped: the managed panel refused an invalid request.',
    launch_failed: 'Claude Code could not start on this computer. Try again later.',
    not_authorized: 'Claude Code is not enabled for this session. Open Claude Code from EZiL OS to start it.',
};
const UNREACHABLE = 'Claude Code cannot start here: the managed panel is not reachable on this computer. Restart the computer and try again.';
const CLOSED = 'Claude Code stopped: the managed panel closed the connection.';
const REFUSED = 'Claude Code cannot start here: the managed panel refused the request.';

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
    if (message) process.stderr.write(`EZiL: ${message}\n`);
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
