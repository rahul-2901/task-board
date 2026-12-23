#!/usr/bin/env bash
set -euo pipefail

TASKS_DIR="{{TASKS_DIR}}"
input=$(cat)

# Fast path: avoid spawning python3 for unrelated Read tool calls
case "$input" in
  *sessionStart*|*task-registry*|*"$TASKS_DIR"*)
    ;;
  *)
    printf '{}\n'
    exit 0
    ;;
esac

TASKS_DIR="$TASKS_DIR" printf '%s' "$input" | /usr/bin/python3 -c '
import json, os, sys

tasks_dir = os.environ["TASKS_DIR"]
try:
    payload = json.load(sys.stdin)
except Exception:
    print("{}")
    sys.exit(0)

cid = payload.get("conversation_id") or payload.get("session_id") or ""
if not isinstance(cid, str) or not cid:
    print("{}")
    sys.exit(0)

event = payload.get("hook_event_name") or ""

if event == "sessionStart":
    print(json.dumps({
        "additional_context": (
            f"Current Cursor chat_id (conversation_id): {cid}. "
            f"When logging tasks or chat sub-items to {tasks_dir}/, "
            "use this exact UUID (or {{CHAT_ID}} when editing markdown files)."
        )
    }))
    sys.exit(0)

if event == "postToolUse":
    tool_input = json.dumps(payload.get("tool_input") or "")
    if tasks_dir in tool_input or "task-registry" in tool_input:
        print(json.dumps({
            "additional_context": (
                f"Verified Cursor chat_id (conversation_id) for this session: {cid}. "
                f"Use this exact UUID when logging or updating {tasks_dir}/*.md "
                "(or write {{CHAT_ID}} which is auto-stamped on save)."
            )
        }))
        sys.exit(0)

print("{}")
' 2>/dev/null || printf '{}\n'
