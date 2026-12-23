---
name: task-registry
description: Log, update, query, and resume cross-workspace engineering tasks stored as Markdown notes in {{TASKS_DIR}}/ (synced live with Obsidian Tasks.base and the local Kanban board at {{BOARD_URL}}). Use whenever the user asks to track a task, log a chat or sub-item, save an unsaved multi-root workspace before logging, mark something done/unreleased/released or needs-attention, track BNPL/apps scope, check what needs attention or what is unreleased, or resume a previous task across workspaces.
---

# Task Registry Skill

Single source of truth for cross-workspace tasks: `{{TASKS_DIR}}/*.md`.

All three interfaces share these exact Markdown files:
- **Cursor agents** (any workspace) read and write `{{TASKS_DIR}}/<slug>.md` directly.
- **Obsidian** views them via `{{VAULT_DIR}}/Tasks.base`.
- **Local browser Kanban board** runs at `{{BOARD_URL}}` and live-reloads via SSE whenever files change. Configured app tabs and reminder settings live in `{{REPO_DIR}}/board-config.json`.

## File Schema

Each task lives at `{{TASKS_DIR}}/<slug>.md`:

```markdown
---
title: Finish BrandLogo & Widgetbook stories
status: in-progress
attention: false
bnpl: true
apps_enabled: false
apps: []
next_step: Add dark theme story and run widgetbook build
workspace: {{CODE_DIR}}/BNPLApp.git/feat/design-system-dev-sync
branch: feat/design-system-dev-sync
release_target: ""
ticket: ""
tickets: {}
tags:
  - design-system
  - widgetbook
created: 2026-12-07
updated: 2026-12-07
---

## Summary
Short description of what this task is about and key context.

## Sub-items
- [ ] Chat: Fix dark theme token mismatch in BrandLogo
- [x] Chat: Scaffold initial Widgetbook stories

## Files
- [brand_logo.dart](cursor://file{{CODE_DIR}}/BNPLApp.git/feat/design-system-dev-sync/packages/design_system/lib/components/atomic/brand_logo/brand_logo.dart)
```

### Valid Status Values (4-Column Workflow)
- `todo` — queued work not yet started
- `in-progress` — actively being worked on
- `needs-attention` — blocked, waiting on review, or requires immediate follow-up
- `done` — work completed; use `done_states` list for release/merge state: `released`, `merged`, `unreleased`, `yet to be merged`

### Frontmatter Rules
- `next_step` lives in **frontmatter** (so it renders on Kanban cards and in Obsidian `Tasks.base` tables).
- `attention` (`true` / `false`) flags urgent items in any column (e.g., a `done` + `unreleased` task needing a release cut soon).
- `done_states` is an optional YAML list used when `status: done` (values: `released`, `merged`, `unreleased`, `yet to be merged`).
- `bnpl` (`true` / `false`) marks BNPL-scoped work.
- `apps_enabled` (`true` / `false`) toggles the expandable app-tabs row at the bottom of the Kanban card; `apps` lists selected app names (check `{{REPO_DIR}}/board-config.json` for the configured app names, e.g., `MB`, `TB`, `Gritzo`, `HK`, `HKVital`, `FuelOne`).
- `ticket` is an optional `http` or `https` URL. Older notes use this single field. The board still reads it, and keeps it as the first ticket URL for Obsidian `Tasks.base`.
- `tickets` is an optional YAML map of merge tickets. Keys are `BNPLApp` and app names such as `MB`, `TB`, `Gritzo`, `HK`, and `HKVital`. Each selected app and the BNPLApp repo can have its own ticket. When set, the board shows one labeled Ticket button per URL.
  ```yaml
  ticket: "https://redmine.healthkart.com/issues/18279"
  tickets:
    BNPLApp: "https://redmine.healthkart.com/issues/18279"
    HK: "https://redmine.healthkart.com/issues/18280"
  ```
- `created` and `updated` use local date `YYYY-MM-DD`.
- Quote strings containing colons, leading `-`, or special YAML characters (`title: "Fix: build error"`).
- Always preserve any extra frontmatter keys (e.g., `chat_id`, `pr_url`, `aliases`) and extra Markdown sections (e.g., `## Notes`) the user added in Obsidian.

### Chat ID Rules (Deterministic)
User hooks in `~/.cursor/hooks.json` inject the verified `conversation_id` on `sessionStart` and whenever you `Read` this skill or any `{{TASKS_DIR}}/*.md` file, and an `afterFileEdit` hook deterministically replaces `{{CHAT_ID}}` (full UUID) and `{{CHAT_ID_SHORT}}` (8-char prefix) in `{{TASKS_DIR}}/*.md` files on save.

- **Use the hook-injected `conversation_id`** (or write `{{CHAT_ID}}` when editing `{{TASKS_DIR}}/*.md` via `Write`/`StrReplace`, which is stamped automatically with the exact `conversation_id`).
- **Format for chat sub-items**: `- [ ] Chat \`<conversation_id>\`: <concise summary>` (or `- [ ] Chat \`{{CHAT_ID}}\`: <concise summary>`).
- **NEVER** guess a chat ID from `agent-transcripts/` `mtime` or directory listings.
- **NEVER** reuse a `.plan.md` filename suffix as a chat ID.
- If neither a hook-injected `conversation_id` is present nor you are writing via file-edit tools, omit the chat ID rather than guessing (write `- [ ] Chat: <concise summary>`).

## Workflows

### 1. Resolve Workspace (Including Unsaved Multi-Root Workspaces)
Before creating or matching a task:
- **Single-folder workspace**: use the workspace root path.
- **Multi-folder workspace** (2+ project folders in `Workspace Paths`, ignoring transient helper folders like `~/.cursor/plans`):
  1. Scan `{{CODE_DIR}}/*.code-workspace` and compare each file's resolved `folders[].path` set against the current workspace folders. If an existing `.code-workspace` matches, reuse its full path as `workspace`.
  2. If **no saved `.code-workspace` matches** (unsaved multi-root workspace), save one first:
     - Check `~/Library/Application Support/Cursor/Workspaces/*/workspace.json` for a matching resolved folder set so any existing `settings` from the untitled workspace are preserved (otherwise use `{}`).
     - Pick a clean filename `{{CODE_DIR}}/<workspace-name>.code-workspace` (derived from the task slug or feature name; never overwrite an unrelated existing `.code-workspace` file — append `-2`, etc. if needed).
     - Write standard VS Code / Cursor workspace JSON using paths relative to `{{CODE_DIR}}` for folders inside `{{CODE_DIR}}/`, and absolute paths for folders outside `{{CODE_DIR}}/`:
       ```json
       {
         "folders": [
           { "path": "muscleblaze" },
           { "path": "BNPLApp.git/cardless_emi" }
         ],
         "settings": {}
       }
       ```
     - Use `{{CODE_DIR}}/<workspace-name>.code-workspace` as `workspace`.
     - Do **not** force-reopen/reload the current Cursor window (which would interrupt the active chat); report the saved `.code-workspace` path and `cursor {{CODE_DIR}}/<workspace-name>.code-workspace`.

### 2. Log a Task or Chat Sub-item in the Current Workspace
1. Resolve `workspace` (Workflow 1), `branch` (`git branch --show-current`; for multi-root workspaces record the primary feature branch or `repo:branch` for repos on non-default branches), `bnpl` / `apps_enabled` / `apps` (infer if clearly BNPL or specific apps), and relevant `files` (`[filename](cursor://file/absolute/path)`).
2. **Scan `{{TASKS_DIR}}/*.md` for existing tasks matching the current workspace** (exact `workspace` path, matching saved `.code-workspace`, or shared project folder under `## Workspaces`), prioritizing active tasks (`status != "done"` or `done` tasks still marked `unreleased` / `yet to be merged`).
3. **Compare the current chat's context against each matching task** (`title`, `branch`, `next_step`, `## Summary`, `## Sub-items`, `## Files`, and `tags`). Do this on the first run, before any other work in the chat. Do not only report the scan and wait for the user to say what to do.
   - **If one or more existing tasks match the workspace** (and the user has **not** already explicitly stated whether to create a new task vs. add a sub-item to a specific task):
     - **DO NOT silently append a sub-item or modify the existing task.**
     - Briefly tell the user which existing task(s) matched the workspace and whether the current chat's topic/context matches or differs from them.
     - **Ask the user to confirm how to log it** (use `AskQuestion` when available, otherwise ask concisely) with clear options:
       1. **Add as a sub-item to `<existing task>`** (recommend first when the chat context closely matches that task).
       2. **Update `<existing task>` directly** (refresh `next_step`, `## Summary`, and `## Files` without adding a new sub-item — good when continuing the same workstream).
       3. **Create a new standalone task** (recommend first when the chat context is a separate topic/feature even though it shares the workspace).
     - Wait for the user's choice before writing or editing any `.md` file.
   - **If no existing task matches the workspace** (and the user has **not** already explicitly said to create a task or skip logging):
     - **DO NOT create a task yet, and do not stop after only reporting that nothing matched.**
     - Say that no task in the registry matches this workspace.
     - **Ask on that same first run** (use `AskQuestion` when available, otherwise ask concisely) with clear options:
       1. **Create a new task** for this chat (recommend first).
       2. **Do not log this chat**.
       3. **Add it to an existing task** (the user can name the task).
     - Wait for the user's choice before writing or editing any `.md` file.
   - **When adding as a sub-item** (after user confirmation or explicit user instruction):
     - Append under `## Sub-items` in that existing task note:
       ``- [ ] Chat `{{CHAT_ID}}`: <concise chat title / workstream summary>`` (or use the exact hook-injected `conversation_id`).
     - Add any newly relevant files under `## Files` (without duplicating existing entries), refresh `updated` to today's local date, and update `next_step` if appropriate.
     - Preserve all existing frontmatter keys, existing sub-items, and any user-authored Obsidian sections (`## Notes`, etc.).
   - **When creating a new standalone task** (after the user confirms creating a new one, or explicitly asks for a new task):
     - Pick a clean lowercase kebab-case `<slug>` from the title (never overwrite an existing file; append `-2`, `-3`, etc. if needed).
     - Write `{{TASKS_DIR}}/<slug>.md` using the schema above. Include `## Sub-items` if helpful.
4. Confirm with the task file path, how it was logged (new task / sub-item / updated existing task), status, saved `.code-workspace` path (if created), and `obsidian://open?vault={{VAULT_NAME}}&file=Tasks%2F<slug>` link.

### 3. Update or Move a Task
1. Read the existing `{{TASKS_DIR}}/<slug>.md` first.
2. Edit only the requested frontmatter fields (`status`, `done_states`, `next_step`, `attention`, `bnpl`, `apps_enabled`, `apps`, `release_target`, `ticket`, `tickets`, `tags`, `branch`, etc.), check off/add items in `## Sub-items` as needed, and set `updated` to today's local date (`YYYY-MM-DD`).
3. Leave unknown frontmatter properties and any user-authored Obsidian sections (`## Notes`, checklists, etc.) intact.
4. When moving a task to `done` (`unreleased` or `yet to be merged`), set `done_states` and `release_target` if known and clear `attention` unless follow-up is urgent. When marking `released`, include `released` in `done_states` and set `attention: false` unless explicitly kept true.

### 4. Query Tasks
When the user asks *"what needs my attention?"*, *"what is unreleased?"*, *"what BNPL tasks are active?"*, *"what is pending for MB/TB?"*, or *"list my active tasks"*:
1. Read all `.md` files in `{{TASKS_DIR}}/`.
2. Filter accordingly:
   - **Needs attention**: `status == "needs-attention"` or `attention == true`.
   - **Unreleased**: `status == "done"` with `unreleased` in `done_states` (or legacy `status == "unreleased"`).
   - **Active**: `status != "done"`.
   - **By scope/project**: match `bnpl`, `apps`, `workspace`, `branch`, `tags`, `sub_items`, or `title`.
3. Present a concise summary grouped by status showing: title, `next_step`, open sub-items count, `bnpl`/`apps`, `done_states` (if `done`), `workspace`/`branch`, `release_target` (if set), `updated`, and link to the note.

### 5. Resume a Task
When the user says *"resume <task>"* or *"pick up where I left off on <task>"*:
1. Locate and read the matching `{{TASKS_DIR}}/<slug>.md`.
2. Check its `workspace`, `branch`, `bnpl`/`apps`, `next_step`, `## Summary`, `## Sub-items`, `## Notes`, and `## Files`.
3. If `workspace` points to a `.code-workspace` file, read that file to resolve all member folders and inspect their git branches/status.
4. If the task belongs to the current workspace, verify the current git branch matches `branch` (warn if on a different branch), review open `## Sub-items`, inspect the listed files, and propose or begin the `next_step`.
5. If the task belongs to a different workspace, summarize its state (including open sub-items) and provide the workspace path (including `cursor <path>.code-workspace` if multi-root) and `cursor://file/...` links so the user can jump right in.

### 6. Delete / Archive a Task
Never permanently delete task notes unless the user explicitly asks for permanent removal. Move unwanted task files to `{{TRASH_DIR}}/` so they remain recoverable in Obsidian.
