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

_lock = threading.Lock()


def current_boot_id():
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
        return f.read().strip()


def parse_body(body):
    """The delivered (intent, mac) of a body of exactly BODY_KEYS; Refused otherwise."""
    if not isinstance(body, (bytes, bytearray)) or not 0 < len(body) <= MAX_BODY:
        raise Refused("panel_intent_body_invalid")
    try:
        doc = json.loads(body)
    except ValueError:
        raise Refused("panel_intent_body_invalid") from None
    if not isinstance(doc, dict) or set(doc) != BODY_KEYS or doc["v"] != 1 or type(doc["v"]) is not int:
        raise Refused("panel_intent_body_invalid")
    return doc["intent"], doc["mac"]


def _open_store(run_dir, create):
    """The store directory as an fd: a real, root-owned 0700 directory directly in runDir."""
    root = os.open(run_dir, DIR_FLAGS)
    try:
        if create:
            try:
                os.mkdir(STORE_DIR, 0o700, dir_fd=root)
            except FileExistsError:
                pass
        try:
            fd = os.open(STORE_DIR, DIR_FLAGS, dir_fd=root)
        except FileNotFoundError:
            return None
        except OSError:
            raise Refused("panel_intent_store_invalid") from None
    finally:
        os.close(root)
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
        os.close(fd)
        raise Refused("panel_intent_store_invalid")
    return fd


def _read(dfd):
    raw = read_regular_at(dfd, STORE_FILE, limit=MAX_STORE)
    if raw is None:
        try:
            os.stat(STORE_FILE, dir_fd=dfd, follow_symlinks=False)
        except FileNotFoundError:
            return None
        raise Refused("panel_intent_store_invalid")
    try:
        doc = json.loads(raw)
    except ValueError:
        raise Refused("panel_intent_store_invalid") from None
    seen = doc.get("seen") if isinstance(doc, dict) else None
    current = doc.get("current") if isinstance(doc, dict) else None
    if not (isinstance(seen, dict) and all(isinstance(k, str) and type(v) is int for k, v in seen.items())
            and isinstance(current, dict) and set(current) == {"intent", "mac"}):
        raise Refused("panel_intent_store_invalid")
    return doc


def deliver(run_dir, key, binding, body, now_ms):
    """Verify and store one delivered intent. Returns {"state": "stored"|"unchanged",
    "operationId", "notAfter"}; Refused with the verifier's or the store's code otherwise."""
    intent, mac = parse_body(body)
    intent = panel_intent.verify(intent, mac, key, binding, now_ms)
    op = intent["operationId"]
    with _lock:
        dfd = _open_store(run_dir, create=True)
        try:
            doc = _read(dfd) or {"current": None, "seen": {}}
            current = doc["current"]
            if current is not None and current["intent"] == intent and current["mac"] == mac:
                return {"state": "unchanged", "operationId": op, "notAfter": intent["notAfter"]}
            if op in doc["seen"]:
                raise Refused("panel_intent_replayed")
            if current is not None and isinstance(current.get("intent"), dict) \
                    and isinstance(current["intent"].get("notBefore"), int) \
                    and current["intent"]["notBefore"] > intent["notBefore"] \
                    and current["intent"].get("notAfter", 0) > now_ms:
                raise Refused("panel_intent_stale")
            seen = {k: v for k, v in doc["seen"].items() if v > now_ms}
            seen[op] = intent["notAfter"]
            if len(seen) > MAX_SEEN:
                raise Refused("panel_intent_store_full")
            data = json.dumps({"current": {"intent": intent, "mac": mac}, "seen": seen}, sort_keys=True).encode()
            write_file_durable_at(dfd, STORE_FILE, data, mode=0o600)
        finally:
            os.close(dfd)
    return {"state": "stored", "operationId": op, "notAfter": intent["notAfter"]}


def load(run_dir):
    """The stored (intent, mac), or None when nothing was delivered. Not verified here:
    IntentGate verifies on every use."""
    with _lock:
        try:
            dfd = _open_store(run_dir, create=False)
        except (Refused, OSError):
            return None
        if dfd is None:
            return None
        try:
            doc = _read(dfd)
        except Refused:
            return None
        finally:
            os.close(dfd)
    if doc is None:
        return None
    return doc["current"]["intent"], doc["current"]["mac"]


def stored_source(run_dir):
    """IntentGate's `source`: the intent last delivered over the control path, or None."""
    return lambda: load(run_dir)
