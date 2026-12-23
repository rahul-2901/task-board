# Task Registry Board

A local-first Kanban board and cross-workspace task registry backed by plain Markdown files. Tasks stay in sync across three places:

- **Local web board** (`http://127.0.0.1:4173`) with live SSE reload, drag-and-drop columns, BNPL/app scope filters, multi-ticket links, weekday daily digests, and an in-page Cursor chat scoped strictly to task notes.
- **Obsidian** (`Tasks/*.md`, `Daily/YYYY-MM-DD.md`, and `Tasks.base`).
- **Cursor agents** via an always-on rule, a `task-registry` skill, and chat-ID hooks.

## Prerequisites

- **Node.js >= 22.13** (Node 24 recommended: `brew install node@24`)
- **macOS** for `launchd` background services and the native reminder HUD (the Node server itself runs anywhere)
- Optional: **Obsidian** (point a vault at `~/obs` or pass `--vault-dir`) and **Cursor**

## Quick Setup

```bash
git clone <repo-url> task-registry-board
cd task-registry-board
./scripts/setup.sh
```

By default, `./scripts/setup.sh` sets up:

1. **Dashboard** — installs npm dependencies, creates `~/obs/Tasks`, `~/obs/.trash`, `~/obs/Daily`, copies `Tasks.base` and `board-config.json` if missing, builds `reminder-hud` on macOS, and installs + starts `com.task-registry.board` on `http://127.0.0.1:4173`.
2. **Agent rule** — installs `~/.cursor/rules/task-registry-check.mdc` so every new Cursor chat checks the registry once on the first turn.
3. **Skill & chat-ID hooks** — installs `~/.cursor/skills/task-registry/SKILL.md` plus `~/.cursor/hooks/inject-chat-id.sh` and `stamp-task-chat-id.sh` (merged into `~/.cursor/hooks.json`).
4. **Daily digest** — installs `com.task-registry.digest` to generate weekday snapshots at `10:00` local time via `POST /api/digests/run`.

### Common Setup Options

```bash
# Custom Obsidian vault path, port, and digest time
./scripts/setup.sh \
  --vault-dir ~/Documents/Obsidian/Work \
  --vault-name Work \
  --port 4173 \
  --digest-hour 10 \
  --digest-minute 0

# Only install the Cursor rule and skill
./scripts/setup.sh --skip-dashboard --skip-digest

# Write LaunchAgent plists without starting them
./scripts/setup.sh --no-start

# Use n8n webhook mode for daily digests instead of direct POST
./scripts/setup.sh --digest-mode n8n
```

Run `./scripts/setup.sh --help` for all flags.

## Manual Commands

### Run the dashboard in the foreground

```bash
npm install
npm start
```

Environment variables (all optional):

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `4173` | HTTP port |
| `TASKS_DIR` | `~/obs/Tasks` | Task markdown directory |
| `TRASH_DIR` | `~/obs/.trash` | Soft-delete destination |
| `DAILY_DIR` | `~/obs/Daily` | Daily digest markdown directory |
| `VAULT_NAME` | basename of vault | Obsidian vault name for `obsidian://` links |
| `CONFIG_PATH` | `./board-config.json` | Board apps, reminders, column order, digest time |

### Run tests

```bash
npm test
```

### Manage macOS LaunchAgents

```bash
# Restart the board
launchctl kickstart -k gui/$(id -u)/com.task-registry.board

# Trigger a daily digest run immediately
launchctl kickstart -p gui/$(id -u)/com.task-registry.digest

# Or trigger the digest directly via HTTP
curl -sS -X POST http://127.0.0.1:4173/api/digests/run

# Stop and unload services
launchctl bootout gui/$(id -u)/com.task-registry.board
launchctl bootout gui/$(id -u)/com.task-registry.digest
```

Logs are written to:

- `~/Library/Logs/task-board.log` / `task-board.err.log`
- `~/Library/Logs/task-digest.log` / `task-digest.err.log`

### Build the macOS reminder HUD manually

```bash
swiftc reminder-hud.swift -o reminder-hud -framework AppKit
```

## Task Note Format

Each task is a Markdown file in `$TASKS_DIR/<slug>.md`. Tasks support a single legacy `ticket` URL or multiple labeled merge tickets in `tickets` (one for `BNPLApp` and one per selected app):

```yaml
---
title: EMI pop up
status: done
attention: false
bnpl: true
apps_enabled: true
apps:
  - MB
  - HK
next_step: Need confirmation on automation suite
workspace: /path/to/workspace
branch: feat/emi-pop-up
release_target: ""
ticket: "https://redmine.healthkart.com/issues/18347"
tickets:
  BNPLApp: "https://redmine.healthkart.com/issues/18347"
  HK: "https://redmine.healthkart.com/issues/18279"
done_states:
  - unreleased
  - yet to be merged
tags:
  - emi
created: 2026-12-07
updated: 2026-12-23
---
```

## Daily Digest & Optional n8n

See [docs/daily-digest.md](docs/daily-digest.md) for how weekday snapshots work and how to optionally wire `n8n/daily-digest.workflow.json`.
