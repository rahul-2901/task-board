#!/usr/bin/env bash
set -euo pipefail

MODE="${DIGEST_MODE:-auto}"
PORT="${PORT:-4173}"
BOARD_URL="${BOARD_URL:-http://127.0.0.1:${PORT}}"
WEBHOOK_URL="${N8N_WEBHOOK_URL:-http://127.0.0.1:5678/webhook/daily-task-digest}"
TOKEN_FILE="${DIGEST_TOKEN_FILE:-${HOME}/.config/task-digest/token}"

if [[ "$MODE" == "auto" ]]; then
  if [[ -f "$TOKEN_FILE" ]]; then
    MODE="n8n"
  else
    MODE="direct"
  fi
fi

if [[ "$MODE" == "n8n" ]]; then
  if [[ ! -f "$TOKEN_FILE" ]]; then
    echo "Missing ${TOKEN_FILE}" >&2
    exit 1
  fi
  TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
  curl --silent --show-error --fail \
    --retry 5 \
    --retry-delay 3 \
    --retry-all-errors \
    --max-time 30 \
    -X POST \
    -H "X-Digest-Token: ${TOKEN}" \
    "${WEBHOOK_URL}"
  echo
else
  curl --silent --show-error --fail \
    --retry 5 \
    --retry-delay 3 \
    --retry-all-errors \
    --max-time 30 \
    -X POST \
    "${BOARD_URL%/}/api/digests/run"
  echo
fi
