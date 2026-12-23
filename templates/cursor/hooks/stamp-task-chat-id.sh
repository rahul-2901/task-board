#!/usr/bin/env bash
set -euo pipefail

TASKS_DIR="{{TASKS_DIR}}"
input=$(cat)

# Fast path: only inspect edits inside TASKS_DIR
case "$input" in
  *"$TASKS_DIR"/*)
    ;;
  *)
    exit 0
    ;;
esac

TASKS_DIR="$TASKS_DIR" printf '%s' "$input" | /usr/bin/python3 -c '
import json, os, sys, tempfile

try:
    payload = json.load(sys.stdin)
except Exception:
    sys.exit(0)

cid = payload.get("conversation_id") or payload.get("session_id") or ""
file_path = payload.get("file_path") or ""

if not isinstance(cid, str) or not cid or not isinstance(file_path, str) or not file_path:
    sys.exit(0)

tasks_root = os.path.realpath(os.environ["TASKS_DIR"])
target_path = os.path.realpath(file_path)

if not target_path.startswith(tasks_root + os.sep) or not target_path.endswith(".md"):
    sys.exit(0)

if not os.path.isfile(target_path):
    sys.exit(0)

with open(target_path, "r", encoding="utf-8") as f:
    original = f.read()

updated = original.replace("{{CHAT_ID}}", cid).replace("{{CHAT_ID_SHORT}}", cid[:8])

if updated != original:
    dir_name = os.path.dirname(target_path)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp-chatid-", suffix=".tmp", dir=dir_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tf:
            tf.write(updated)
        os.replace(tmp_path, target_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
' 2>/dev/null || true
