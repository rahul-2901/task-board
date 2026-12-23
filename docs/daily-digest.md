# Daily digest

The daily digest is one read-only note for a weekday. The note is a snapshot of the Task Registry Board at the time the note is written. The Updates page shows those notes on a Monday–Friday calendar.

Three programs on this Mac do the work:

- `com.task-registry.board` serves the board at `http://127.0.0.1:4173`.
- `com.task-registry.digest` starts the digest at 10:00 local time, Monday to Friday.
- Optional: local n8n at `http://127.0.0.1:5678` can sit in front of the board via `n8n/daily-digest.workflow.json`.

```mermaid
flowchart LR
  launchd[com.task-registry.digest]
  script[trigger-daily-digest.sh]
  n8n[n8n 127.0.0.1:5678]
  board[Task Registry Board 127.0.0.1:4173]
  tasks[obs/Tasks]
  daily[obs/Daily]
  page[Updates page]
  launchd --> script
  script -->|"POST webhook X-Digest-Token"| n8n
  n8n -->|"POST /api/digests/run"| board
  tasks --> board
  board --> daily
  board -->|"SSE digests-changed"| page
  daily --> board
```

## What one note contains

The board writes `$DAILY_DIR/YYYY-MM-DD.md` (default: `~/obs/Daily/YYYY-MM-DD.md`). These files are not Kanban cards. Kanban cards stay in `$TASKS_DIR` (default: `~/obs/Tasks`).

A task is in one section only:

- Needs attention: `status` is `needs-attention`, or `attention` is true.
- Currently working on: `status` is `in-progress`, and the task is not in Needs attention.
- Completed: `status` is `done`, and `updated` is the note date.

An empty section says `None`. If the note for that date already exists, a later run does not replace the file.

The date is the latest Monday–Friday slot at or before the current time. The slot is 10:00. `dailyDigest` in `board-config.json` and `Hour` / `Minute` in `com.task-registry.digest` must match. If the Mac wakes on Saturday and Friday has no note, the run writes Friday. If several weekdays were missed, the run writes only the latest of those days. Older missed days stay empty. The text is the board at generation time, not a record of each missed day.

## Task Registry Board

`~/Library/LaunchAgents/com.task-registry.board.plist` starts the board at login and keeps the process running. The process listens on `127.0.0.1:4173` only.

| Path | Role |
| --- | --- |
| `POST /api/digests/run` | Write the note for the latest elapsed weekday, or return the existing note |
| `GET /api/digests?month=YYYY-MM` | List dates in that month that have a note |
| `GET /api/digests/YYYY-MM-DD` | Return one note |
| `GET /events` | Server-Sent Events |

The board watches `$TASKS_DIR` and `$DAILY_DIR` (defaults: `~/obs/Tasks` and `~/obs/Daily`). A new or changed `.md` file in Daily sends `digests-changed` on `/events`. The Updates page reloads the month when that event arrives. If a day dialog is open, the dialog reloads the same note. A file that does not end in `.md`, or a file whose name starts with `.`, does not send the event.

If nginx proxies `http://localhost/task-registry/` to port 4173, the page uses relative URLs so the calendar works at both origins.

The board does not check `X-Digest-Token`. A POST from this machine is accepted when the `Host` header is `127.0.0.1` or `localhost`. If the `Host` header is anything else, the board returns `403`.

## Optional local n8n

n8n does not build the note. If you choose `DIGEST_MODE=n8n`, n8n receives the webhook and calls the board.

Start n8n listening on `127.0.0.1:5678` with `N8N_WEBHOOK_URL=http://127.0.0.1:5678/`.

The workflow file is `n8n/daily-digest.workflow.json`. It has two nodes:

1. Webhook `POST /webhook/daily-task-digest`, with Header Auth.
2. HTTP Request `POST http://127.0.0.1:4173/api/digests/run`.

The header name is `X-Digest-Token`. The value is the contents of `~/.config/task-digest/token`. That file is mode `600`. The token is not a board API token. The board never reads the token.

Set up n8n once:

1. Open `http://127.0.0.1:5678` and create the owner account.
2. Import `n8n/daily-digest.workflow.json`.
3. Create a Header Auth credential named `Daily digest token`. Set the header name to `X-Digest-Token`. Set the value from `~/.config/task-digest/token`.
4. Attach that credential to the Webhook node.
5. Activate the workflow.

If the workflow is not active, the webhook returns an error and no note is written. Logs are `~/Library/Logs/n8n.log` and `~/Library/Logs/n8n.err.log`.

## How the daily run starts

`com.task-registry.digest` is not a long-running process. launchd starts `scripts/trigger-daily-digest.sh` at 10:00 on weekdays 1–5 (Monday–Friday).

By default (`DIGEST_MODE=direct`), the script posts directly to `http://127.0.0.1:4173/api/digests/run`. If `DIGEST_MODE=n8n` (or `~/.config/task-digest/token` exists in `auto` mode), it reads the token file and posts to the n8n webhook. curl retries 5 times, with 3 seconds between tries, so a wake can still succeed when the board or n8n is a few seconds behind. If all tries fail, the script exits non-zero and no note is written. launchd does not run the script again until the next weekday slot. You can start the script again with:

```bash
launchctl kickstart -p gui/$(id -u)/com.task-registry.digest
```

The log is `~/Library/Logs/task-digest.err.log`.

The Mac does not run this job while the Mac is asleep. If the Mac is asleep at 10:00, launchd runs the missed slot once when the Mac wakes. If the Mac slept through more than one weekday slot, launchd coalesces those slots into that one run. The board writes the latest elapsed weekday. If that date already has a note, the board writes nothing. The board does not fill older empty days.

You can also write the note without n8n:

```bash
curl -sS -X POST http://127.0.0.1:4173/api/digests/run
```

A second call for the same date returns `"created": false` and the same `generated_at`.
