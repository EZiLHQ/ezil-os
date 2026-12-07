"""Host-side delivery of the managed panel's owner intent (`pi1`, panel_intent.py).

The Worker signs an intent for one owner-attested operation (worker/src/aws-panel-intent.ts)
and delivers it over the authenticated control path: `POST /__ezil/control/panel-intent/<sha256>`
with the gw1 header (edge.py), the body's sha256 in the signed path. The edge hands the body
here, and this module:

  * accepts exactly {"v": 1, "intent": {...}, "mac": "<hex>"} and nothing else;
  * verifies it with panel_intent.verify under THIS epoch's control key, for this host's
    computer, generation, lease epoch and boot, inside its window: the same check every
    launch makes, so a delivered intent the gate would refuse is never stored;
  * keeps ONE intent per operation: redelivering the identical intent is idempotent, any
    other intent for an operation already seen is refused (a replayed or re-signed request
    cannot extend or widen an operation), and a newer operation replaces the current one;
  * stores it atomically (temp, fsync, rename, fsync dir) as runDir/panel-intent/intent.json,
    root-owned 0600 in a 0700 directory. runDir is the host's tmpfs; the guest only ever sees
    runDir/panel/<computer>/g<gen>/<boot> (panel_channel.socket_dir), never this directory.

`stored_source(run_dir)` is the IntentGate `source` for the stored intent.
The MAC is never logged or echoed; the reply names only the operation and its window end.

IntentStore is the same store for another intent kind (codex_intent.py: `ci1` in
runDir/codex-intent, with its own codes). With keep_body it also keeps the delivered body bytes
verbatim, for the Codex grant request (contract §4: the body is re-sent exactly as delivered).
"""
import json
import os
import stat
import threading

from . import panel_intent
from .fsops import DIR_FLAGS, Refused, read_regular_at, write_file_durable_at

STORE_DIR = "panel-intent"
STORE_FILE = "intent.json"
MAX_BODY = 4096
MAX_STORE = 1 << 16
MAX_SEEN = 256
BODY_KEYS = {"v", "intent", "mac"}


def current_boot_id():
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
        return f.read().strip()


class IntentStore:
    def __init__(self, store_dir, kind, prefix, keep_body=False):
        """prefix names this store's own refusals: <prefix>_body_invalid, _store_invalid, _replayed, _stale,
        _store_full. The verifier's refusals are the kind's codes."""
        self.store_dir, self.kind, self.prefix, self.keep_body = store_dir, kind, prefix, keep_body
        self._lock = threading.Lock()

    def _code(self, what):
        return f"{self.prefix}_{what}"

    def parse_body(self, body):
        """The delivered (intent, mac) of a body of exactly BODY_KEYS; Refused otherwise."""
        if not isinstance(body, (bytes, bytearray)) or not 0 < len(body) <= MAX_BODY:
            raise Refused(self._code("body_invalid"))
        try:
            doc = json.loads(body)
        except ValueError:
            raise Refused(self._code("body_invalid")) from None
        if not isinstance(doc, dict) or set(doc) != BODY_KEYS or doc["v"] != 1 or type(doc["v"]) is not int:
            raise Refused(self._code("body_invalid"))
        return doc["intent"], doc["mac"]

    def _open_store(self, run_dir, create):
        """The store directory as an fd: a real, root-owned 0700 directory directly in runDir."""
        root = os.open(run_dir, DIR_FLAGS)
        try:
            if create:
                try:
                    os.mkdir(self.store_dir, 0o700, dir_fd=root)
                except FileExistsError:
                    pass
            try:
                fd = os.open(self.store_dir, DIR_FLAGS, dir_fd=root)
            except FileNotFoundError:
                return None
            except OSError:
                raise Refused(self._code("store_invalid")) from None
        finally:
            os.close(root)
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
            os.close(fd)
            raise Refused(self._code("store_invalid"))
        return fd

    def _read(self, dfd):
        raw = read_regular_at(dfd, STORE_FILE, limit=MAX_STORE)
        if raw is None:
            try:
                os.stat(STORE_FILE, dir_fd=dfd, follow_symlinks=False)
            except FileNotFoundError:
                return None
            raise Refused(self._code("store_invalid"))
        try:
            doc = json.loads(raw)
        except ValueError:
            raise Refused(self._code("store_invalid")) from None
        seen = doc.get("seen") if isinstance(doc, dict) else None
        current = doc.get("current") if isinstance(doc, dict) else None
        want = {"intent", "mac", "body"} if self.keep_body else {"intent", "mac"}
        if not (isinstance(seen, dict) and all(isinstance(k, str) and type(v) is int for k, v in seen.items())
                and isinstance(current, dict) and set(current) == want
                and (not self.keep_body or isinstance(current["body"], str))):
            raise Refused(self._code("store_invalid"))
        return doc

    def deliver(self, run_dir, key, binding, body, now_ms):
        """Verify and store one delivered intent. Returns {"state": "stored"|"unchanged",
        "operationId", "notAfter"}; Refused with the verifier's or the store's code otherwise."""
        intent, mac = self.parse_body(body)
        intent = panel_intent.verify(intent, mac, key, binding, now_ms, self.kind)
        op = intent["operationId"]
        with self._lock:
            dfd = self._open_store(run_dir, create=True)
            try:
                doc = self._read(dfd) or {"current": None, "seen": {}}
                current = doc["current"]
                if current is not None and current["intent"] == intent and current["mac"] == mac:
                    return {"state": "unchanged", "operationId": op, "notAfter": intent["notAfter"]}
                if op in doc["seen"]:
                    raise Refused(self._code("replayed"))
                if current is not None and isinstance(current.get("intent"), dict) \
                        and isinstance(current["intent"].get("notBefore"), int) \
                        and current["intent"]["notBefore"] > intent["notBefore"] \
                        and current["intent"].get("notAfter", 0) > now_ms:
                    raise Refused(self._code("stale"))
                seen = {k: v for k, v in doc["seen"].items() if v > now_ms}
                seen[op] = intent["notAfter"]
                if len(seen) > MAX_SEEN:
                    raise Refused(self._code("store_full"))
                entry = {"intent": intent, "mac": mac}
                if self.keep_body:
                    # Verbatim: json.loads above accepted these bytes, so they are valid UTF-8.
                    entry["body"] = bytes(body).decode("utf-8")
                data = json.dumps({"current": entry, "seen": seen}, sort_keys=True).encode()
                write_file_durable_at(dfd, STORE_FILE, data, mode=0o600)
            finally:
                os.close(dfd)
        return {"state": "stored", "operationId": op, "notAfter": intent["notAfter"]}

    def _current(self, run_dir):
        with self._lock:
            try:
                dfd = self._open_store(run_dir, create=False)
            except (Refused, OSError):
                return None
            if dfd is None:
                return None
            try:
                doc = self._read(dfd)
            except Refused:
                return None
            finally:
                os.close(dfd)
        return None if doc is None else doc["current"]

    def load(self, run_dir):
        """The stored (intent, mac), or None when nothing was delivered. Not verified here:
        IntentGate verifies on every use."""
        current = self._current(run_dir)
        return None if current is None else (current["intent"], current["mac"])

    def load_body(self, run_dir):
        """The stored delivery body, verbatim, as bytes (keep_body stores only), or None. Not verified here."""
        current = self._current(run_dir) if self.keep_body else None
        return None if current is None else current["body"].encode("utf-8")

    def stored_source(self, run_dir):
        """IntentGate's `source`: the intent last delivered over the control path, or None."""
        return lambda: self.load(run_dir)


PANEL = IntentStore(STORE_DIR, panel_intent.PI1, "panel_intent")


def parse_body(body):
    return PANEL.parse_body(body)


def deliver(run_dir, key, binding, body, now_ms):
    return PANEL.deliver(run_dir, key, binding, body, now_ms)


def load(run_dir):
    return PANEL.load(run_dir)


def stored_source(run_dir):
    return PANEL.stored_source(run_dir)
