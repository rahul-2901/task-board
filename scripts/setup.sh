#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

VAULT_DIR="${VAULT_DIR:-${HOME}/obs}"
VAULT_NAME="${VAULT_NAME:-}"
CODE_DIR="${CODE_DIR:-$(dirname "${REPO_DIR}")}"
PORT="${PORT:-4173}"
BOARD_URL="${BOARD_URL:-}"
DIGEST_HOUR="${DIGEST_HOUR:-10}"
DIGEST_MINUTE="${DIGEST_MINUTE:-0}"
DIGEST_MODE="${DIGEST_MODE:-direct}"

SETUP_DASHBOARD=1
SETUP_RULE=1
SETUP_SKILL=1
SETUP_HOOKS=1
SETUP_DIGEST=1
START_SERVICES=1

usage() {
  cat <<'EOF'
Usage: ./scripts/setup.sh [options]

Sets up the Task Registry Board dashboard, Cursor agent rule, Cursor skill
(with chat-ID hooks), and weekday daily digest schedule.

Options:
  --vault-dir <path>        Obsidian vault / notes directory (default: ~/obs)
  --vault-name <name>       Obsidian vault name for deep links (default: basename of vault-dir)
  --code-dir <path>         Root directory for workspaces (default: parent of this repo)
  --port <port>             Local board HTTP port (default: 4173)
  --board-url <url>         URL referenced by rule & skill (default: http://127.0.0.1:<port>)
  --digest-hour <0-23>      Weekday daily digest hour, local time (default: 10)
  --digest-minute <0-59>    Weekday daily digest minute (default: 0)
  --digest-mode <mode>      direct or n8n (default: direct)
  --skip-dashboard          Skip npm install, vault dirs, HUD build, and board service
  --skip-rule               Skip installing ~/.cursor/rules/task-registry-check.mdc
  --skip-skill              Skip installing ~/.cursor/skills/task-registry/SKILL.md
  --skip-hooks              Skip installing ~/.cursor/hooks/* and hooks.json entries
  --skip-digest             Skip installing the weekday daily digest schedule
  --no-start                Write configs and plists without starting launchd services
  -h, --help                Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vault-dir) VAULT_DIR="$2"; shift 2 ;;
    --vault-name) VAULT_NAME="$2"; shift 2 ;;
    --code-dir) CODE_DIR="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --board-url) BOARD_URL="$2"; shift 2 ;;
    --digest-hour) DIGEST_HOUR="$2"; shift 2 ;;
    --digest-minute) DIGEST_MINUTE="$2"; shift 2 ;;
    --digest-mode) DIGEST_MODE="$2"; shift 2 ;;
    --skip-dashboard) SETUP_DASHBOARD=0; shift ;;
    --skip-rule) SETUP_RULE=0; shift ;;
    --skip-skill) SETUP_SKILL=0; shift ;;
    --skip-hooks) SETUP_HOOKS=0; shift ;;
    --skip-digest) SETUP_DIGEST=0; shift ;;
    --no-start) START_SERVICES=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ "$DIGEST_MODE" != "direct" && "$DIGEST_MODE" != "n8n" ]]; then
  echo "Invalid --digest-mode: ${DIGEST_MODE} (expected direct or n8n)" >&2
  exit 1
fi

VAULT_DIR="${VAULT_DIR%/}"
CODE_DIR="${CODE_DIR%/}"
VAULT_NAME="${VAULT_NAME:-$(basename "${VAULT_DIR}")}"
TASKS_DIR="${VAULT_DIR}/Tasks"
TRASH_DIR="${VAULT_DIR}/.trash"
DAILY_DIR="${VAULT_DIR}/Daily"
BOARD_URL="${BOARD_URL:-http://127.0.0.1:${PORT}}"
CURSOR_DIR="${HOME}/.cursor"

find_node() {
  local candidates=()
  if [[ -n "${NODE_BIN:-}" ]]; then
    candidates+=("${NODE_BIN}")
  fi
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  candidates+=(
    "/opt/homebrew/opt/node@24/bin/node"
    "/opt/homebrew/opt/node@22/bin/node"
    "/usr/local/opt/node@24/bin/node"
    "/usr/local/opt/node@22/bin/node"
  )

  for bin in "${candidates[@]}"; do
    if [[ -x "$bin" ]]; then
      if "$bin" -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 22 || (maj === 22 && min >= 13) ? 0 : 1);' 2>/dev/null; then
        printf '%s\n' "$bin"
        return 0
      fi
    fi
  done
  return 1
}

NODE_BIN="$(find_node)" || {
  echo "Node.js >= 22.13 is required. Install Node 22+ or 24+ (e.g. brew install node@24) and retry." >&2
  exit 1
}
NPM_BIN="$(dirname "${NODE_BIN}")/npm"
if [[ ! -x "${NPM_BIN}" ]]; then
  NPM_BIN="$(command -v npm)"
fi

render_template() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  REPO_DIR="$REPO_DIR" \
  VAULT_DIR="$VAULT_DIR" \
  VAULT_NAME="$VAULT_NAME" \
  TASKS_DIR="$TASKS_DIR" \
  TRASH_DIR="$TRASH_DIR" \
  DAILY_DIR="$DAILY_DIR" \
  CODE_DIR="$CODE_DIR" \
  BOARD_URL="$BOARD_URL" \
  CURSOR_DIR="$CURSOR_DIR" \
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [src, dst] = process.argv.slice(1);
    let text = fs.readFileSync(src, "utf8");
    const vars = {
      "{{REPO_DIR}}": process.env.REPO_DIR,
      "{{VAULT_DIR}}": process.env.VAULT_DIR,
      "{{VAULT_NAME}}": process.env.VAULT_NAME,
      "{{TASKS_DIR}}": process.env.TASKS_DIR,
      "{{TRASH_DIR}}": process.env.TRASH_DIR,
      "{{DAILY_DIR}}": process.env.DAILY_DIR,
      "{{CODE_DIR}}": process.env.CODE_DIR,
      "{{BOARD_URL}}": process.env.BOARD_URL,
      "{{CURSOR_DIR}}": process.env.CURSOR_DIR,
    };
    for (const [k, v] of Object.entries(vars)) {
      text = text.split(k).join(v);
    }
    fs.writeFileSync(dst, text, "utf8");
  ' "$src" "$dst"
}

load_launch_agent() {
  local label="$1"
  local plist="$2"
  local uid
  uid="$(id -u)"
  launchctl bootout "gui/${uid}/${label}" 2>/dev/null || true
  launchctl bootstrap "gui/${uid}" "$plist"
}

echo "Using Node: ${NODE_BIN} ($("${NODE_BIN}" -v))"
echo "Vault:      ${VAULT_DIR} (name: ${VAULT_NAME})"
echo "Board URL:  ${BOARD_URL} (port: ${PORT})"
echo

if [[ "$SETUP_DASHBOARD" -eq 1 ]]; then
  echo "==> Setting up dashboard"
  mkdir -p "${TASKS_DIR}" "${TRASH_DIR}" "${DAILY_DIR}"

  if [[ ! -f "${VAULT_DIR}/Tasks.base" ]]; then
    cp "${REPO_DIR}/templates/obsidian/Tasks.base" "${VAULT_DIR}/Tasks.base"
    echo "Created ${VAULT_DIR}/Tasks.base"
  else
    echo "Kept existing ${VAULT_DIR}/Tasks.base"
  fi

  if [[ ! -f "${REPO_DIR}/board-config.json" ]]; then
    cp "${REPO_DIR}/board-config.example.json" "${REPO_DIR}/board-config.json"
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const [cfgPath, hour, minute] = process.argv.slice(1);
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfg.dailyDigest = { ...(cfg.dailyDigest || {}), hour: Number(hour), minute: Number(minute), weekdays: [1, 2, 3, 4, 5] };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    ' "${REPO_DIR}/board-config.json" "${DIGEST_HOUR}" "${DIGEST_MINUTE}"
    echo "Created ${REPO_DIR}/board-config.json"
  else
    echo "Kept existing ${REPO_DIR}/board-config.json"
  fi

  if [[ ! -d "${REPO_DIR}/node_modules" ]]; then
    echo "Installing npm dependencies..."
    (cd "${REPO_DIR}" && "${NPM_BIN}" install)
  fi

  if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
    if [[ ! -x "${REPO_DIR}/reminder-hud" || "${REPO_DIR}/reminder-hud.swift" -nt "${REPO_DIR}/reminder-hud" ]]; then
      echo "Building macOS reminder-hud..."
      swiftc "${REPO_DIR}/reminder-hud.swift" -o "${REPO_DIR}/reminder-hud" -framework AppKit
    fi
  fi

  if [[ "$(uname -s)" == "Darwin" ]]; then
    mkdir -p "${HOME}/Library/LaunchAgents" "${HOME}/Library/Logs"
    BOARD_LABEL="com.task-registry.board"
    BOARD_PLIST="${HOME}/Library/LaunchAgents/${BOARD_LABEL}.plist"
    cat > "${BOARD_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BOARD_LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/server.mjs</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>HOST</key>
    <string>127.0.0.1</string>
    <key>PORT</key>
    <string>${PORT}</string>
    <key>TASKS_DIR</key>
    <string>${TASKS_DIR}</string>
    <key>TRASH_DIR</key>
    <string>${TRASH_DIR}</string>
    <key>VAULT_NAME</key>
    <string>${VAULT_NAME}</string>
    <key>DAILY_DIR</key>
    <string>${DAILY_DIR}</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>${HOME}/Library/Logs/task-board.log</string>

  <key>StandardErrorPath</key>
  <string>${HOME}/Library/Logs/task-board.err.log</string>
</dict>
</plist>
EOF
    echo "Wrote ${BOARD_PLIST}"
    if [[ "$START_SERVICES" -eq 1 ]]; then
      load_launch_agent "${BOARD_LABEL}" "${BOARD_PLIST}"
      echo "Started LaunchAgent ${BOARD_LABEL}"
    fi
  else
    echo "Non-macOS detected: start the board with:"
    echo "  PORT=${PORT} TASKS_DIR=${TASKS_DIR} TRASH_DIR=${TRASH_DIR} DAILY_DIR=${DAILY_DIR} VAULT_NAME=${VAULT_NAME} ${NODE_BIN} ${REPO_DIR}/server.mjs"
  fi
  echo
fi

if [[ "$SETUP_RULE" -eq 1 ]]; then
  echo "==> Installing Cursor agent rule"
  render_template \
    "${REPO_DIR}/templates/cursor/rules/task-registry-check.mdc" \
    "${CURSOR_DIR}/rules/task-registry-check.mdc"
  echo "Installed ${CURSOR_DIR}/rules/task-registry-check.mdc"
  echo
fi

if [[ "$SETUP_SKILL" -eq 1 ]]; then
  echo "==> Installing Cursor skill"
  render_template \
    "${REPO_DIR}/templates/cursor/skills/task-registry/SKILL.md" \
    "${CURSOR_DIR}/skills/task-registry/SKILL.md"
  echo "Installed ${CURSOR_DIR}/skills/task-registry/SKILL.md"
  echo
fi

if [[ "$SETUP_HOOKS" -eq 1 ]]; then
  echo "==> Installing Cursor chat-ID hooks"
  render_template \
    "${REPO_DIR}/templates/cursor/hooks/inject-chat-id.sh" \
    "${CURSOR_DIR}/hooks/inject-chat-id.sh"
  render_template \
    "${REPO_DIR}/templates/cursor/hooks/stamp-task-chat-id.sh" \
    "${CURSOR_DIR}/hooks/stamp-task-chat-id.sh"
  chmod +x "${CURSOR_DIR}/hooks/inject-chat-id.sh" "${CURSOR_DIR}/hooks/stamp-task-chat-id.sh"

  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const hooksPath = process.argv[1];
    let data = { version: 1, hooks: {} };
    if (fs.existsSync(hooksPath)) {
      data = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
      if (!data || typeof data !== "object") data = { version: 1, hooks: {} };
      if (!data.hooks || typeof data.hooks !== "object") data.hooks = {};
    }
    const ensure = (event, entry) => {
      const list = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
      const exists = list.some(
        (item) => item && item.command === entry.command && (item.matcher || "") === (entry.matcher || "")
      );
      if (!exists) list.push(entry);
      data.hooks[event] = list;
    };
    ensure("sessionStart", { command: "./hooks/inject-chat-id.sh" });
    ensure("postToolUse", { command: "./hooks/inject-chat-id.sh", matcher: "Read" });
    ensure("afterFileEdit", { command: "./hooks/stamp-task-chat-id.sh" });
    fs.writeFileSync(hooksPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  ' "${CURSOR_DIR}/hooks.json"
  echo "Updated ${CURSOR_DIR}/hooks.json"
  echo
fi

if [[ "$SETUP_DIGEST" -eq 1 ]]; then
  echo "==> Setting up weekday daily digest (${DIGEST_HOUR}:$(printf '%02d' "${DIGEST_MINUTE}"), mode: ${DIGEST_MODE})"
  chmod +x "${REPO_DIR}/scripts/trigger-daily-digest.sh"

  if [[ "$DIGEST_MODE" == "n8n" ]]; then
    TOKEN_DIR="${HOME}/.config/task-digest"
    TOKEN_FILE="${TOKEN_DIR}/token"
    mkdir -p "${TOKEN_DIR}"
    if [[ ! -f "${TOKEN_FILE}" ]]; then
      "$NODE_BIN" -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))' > "${TOKEN_FILE}"
      chmod 600 "${TOKEN_FILE}"
      echo "Generated n8n webhook token at ${TOKEN_FILE}"
    fi
  fi

  if [[ "$(uname -s)" == "Darwin" ]]; then
    mkdir -p "${HOME}/Library/LaunchAgents" "${HOME}/Library/Logs"
    DIGEST_LABEL="com.task-registry.digest"
    DIGEST_PLIST="${HOME}/Library/LaunchAgents/${DIGEST_LABEL}.plist"
    cat > "${DIGEST_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DIGEST_LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${REPO_DIR}/scripts/trigger-daily-digest.sh</string>
  </array>

  <key>EnvironmentVariables</key>
  <dict>
    <key>DIGEST_MODE</key>
    <string>${DIGEST_MODE}</string>
    <key>PORT</key>
    <string>${PORT}</string>
  </dict>

  <key>StartCalendarInterval</key>
  <array>
    <dict>
      <key>Weekday</key>
      <integer>1</integer>
      <key>Hour</key>
      <integer>${DIGEST_HOUR}</integer>
      <key>Minute</key>
      <integer>${DIGEST_MINUTE}</integer>
    </dict>
    <dict>
      <key>Weekday</key>
      <integer>2</integer>
      <key>Hour</key>
      <integer>${DIGEST_HOUR}</integer>
      <key>Minute</key>
      <integer>${DIGEST_MINUTE}</integer>
    </dict>
    <dict>
      <key>Weekday</key>
      <integer>3</integer>
      <key>Hour</key>
      <integer>${DIGEST_HOUR}</integer>
      <key>Minute</key>
      <integer>${DIGEST_MINUTE}</integer>
    </dict>
    <dict>
      <key>Weekday</key>
      <integer>4</integer>
      <key>Hour</key>
      <integer>${DIGEST_HOUR}</integer>
      <key>Minute</key>
      <integer>${DIGEST_MINUTE}</integer>
    </dict>
    <dict>
      <key>Weekday</key>
      <integer>5</integer>
      <key>Hour</key>
      <integer>${DIGEST_HOUR}</integer>
      <key>Minute</key>
      <integer>${DIGEST_MINUTE}</integer>
    </dict>
  </array>

  <key>StandardOutPath</key>
  <string>${HOME}/Library/Logs/task-digest.log</string>

  <key>StandardErrorPath</key>
  <string>${HOME}/Library/Logs/task-digest.err.log</string>
</dict>
</plist>
EOF
    echo "Wrote ${DIGEST_PLIST}"
    if [[ "$START_SERVICES" -eq 1 ]]; then
      load_launch_agent "${DIGEST_LABEL}" "${DIGEST_PLIST}"
      echo "Loaded LaunchAgent ${DIGEST_LABEL}"
    fi
  else
    echo "Non-macOS detected: add this crontab entry for weekday digests:"
    echo "  ${DIGEST_MINUTE} ${DIGEST_HOUR} * * 1-5 DIGEST_MODE=${DIGEST_MODE} PORT=${PORT} ${REPO_DIR}/scripts/trigger-daily-digest.sh"
  fi
  echo
fi

echo "Setup complete."
echo "Open the board at: ${BOARD_URL}"
