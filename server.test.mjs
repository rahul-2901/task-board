import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  parseTaskMarkdown,
  serializeNewTask,
  patchTaskMarkdown,
} from './markdown.mjs';
import {
  createTaskBoardServer,
  isWithinActiveHours,
  buildReminderPayload,
  assignDigestSections,
  latestElapsedDigestDate,
} from './server.mjs';

test('parses Obsidian block YAML lists, bnpl/apps, sub-items, and preserves unknown properties + extra sections', () => {
  const raw = `---
title: "Fix: Widgetbook build & theme"
status: in-progress
attention: true
bnpl: true
apps_enabled: true
apps:
  - MB
  - TB
next_step: "Verify dark mode story: run melos build"
workspace: /Users/dev/code/BNPLApp.git/feat/design-system-dev-sync
branch: feat/design-system-dev-sync
release_target: v2.14.0
tags:
  - design-system
  - widgetbook
created: 2026-12-01
updated: 2026-12-05
pr_url: https://github.com/org/repo/pull/42
aliases:
  - BrandLogo Story
---

## Summary
Finish BrandLogo stories and visual checks.

## Sub-items
- [ ] Chat: Fix dark theme tokens
- [x] Chat: Scaffold stories

## Notes
Custom Obsidian notes with a checklist:
- [ ] Check dark theme
- [x] Check light theme

## Files
- [brand_logo.dart](cursor://file/Users/dev/code/BNPLApp.git/feat/design-system-dev-sync/brand_logo.dart)
`;

  const parsed = parseTaskMarkdown('fix-widgetbook-build', raw);
  assert.equal(parsed.title, 'Fix: Widgetbook build & theme');
  assert.equal(parsed.status, 'in-progress');
  assert.equal(parsed.attention, true);
  assert.equal(parsed.bnpl, true);
  assert.equal(parsed.apps_enabled, true);
  assert.deepEqual(parsed.apps, ['MB', 'TB']);
  assert.equal(parsed.next_step, 'Verify dark mode story: run melos build');
  assert.deepEqual(parsed.tags, ['design-system', 'widgetbook']);
  assert.equal(parsed.summary, 'Finish BrandLogo stories and visual checks.');
  assert.deepEqual(parsed.sub_items, [
    { text: 'Chat: Fix dark theme tokens', done: false },
    { text: 'Chat: Scaffold stories', done: true },
  ]);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].label, 'brand_logo.dart');

  // Status-only patch should not mangle extra properties, sub-items, or ## Notes
  const patched = patchTaskMarkdown('fix-widgetbook-build', raw, {
    status: 'done',
    done_states: ['merged', 'unreleased'],
    updated: '2026-12-07',
  });
  assert.match(patched, /status: done/);
  assert.match(patched, /done_states:\n  - merged\n  - unreleased/);
  assert.match(patched, /bnpl: true/);
  assert.match(patched, /apps_enabled: true/);
  assert.match(patched, /updated: 2026-12-07/);
  assert.match(patched, /pr_url: https:\/\/github\.com\/org\/repo\/pull\/42/);
  assert.match(patched, /aliases:\n  - BrandLogo Story/);
  assert.match(patched, /## Sub-items\n- \[ \] Chat: Fix dark theme tokens/);
  assert.match(patched, /## Notes\nCustom Obsidian notes with a checklist:/);

  // Sub-items patch should update ## Sub-items while keeping ## Notes and ## Files intact
  const subPatched = patchTaskMarkdown('fix-widgetbook-build', patched, {
    sub_items: [
      { text: 'Chat: Fix dark theme tokens', done: true },
      { text: 'Chat: Scaffold stories', done: true },
      { text: 'Chat: Verify responsive preview', done: false },
    ],
  });
  assert.match(subPatched, /- \[x\] Chat: Fix dark theme tokens/);
  assert.match(subPatched, /- \[ \] Chat: Verify responsive preview/);
  assert.match(subPatched, /## Notes\nCustom Obsidian notes with a checklist:/);
  assert.match(subPatched, /## Files\n- \[brand_logo\.dart\]/);
});

test('parses inline flow arrays, defaults apps_enabled from apps, and supports legacy ## Next Step fallback', () => {
  const raw = `---
title: Legacy Task
status: todo
attention: false
apps: [MB, Gritzo]
tags: [alpha, "beta-two", 'gamma']
created: 2026-12-07
updated: 2026-12-07
---

## Summary
Old style task.

## Next Step
Pick up from legacy section.
`;
  const parsed = parseTaskMarkdown('legacy-task', raw);
  assert.deepEqual(parsed.tags, ['alpha', 'beta-two', 'gamma']);
  assert.equal(parsed.apps_enabled, true);
  assert.deepEqual(parsed.apps, ['MB', 'Gritzo']);
  assert.equal(parsed.next_step, 'Pick up from legacy section.');
});

test('maps legacy released/unreleased statuses to done with done_states', () => {
  const legacyReleased = `---
title: Legacy Released
status: released
created: 2026-12-07
updated: 2026-12-07
---`;
  const parsedReleased = parseTaskMarkdown('legacy-released', legacyReleased);
  assert.equal(parsedReleased.status, 'done');
  assert.deepEqual(parsedReleased.done_states, ['released', 'merged']);

  const legacyUnreleased = `---
title: Legacy Unreleased
status: unreleased
created: 2026-12-07
updated: 2026-12-07
---`;
  const parsedUnreleased = parseTaskMarkdown('legacy-unreleased', legacyUnreleased);
  assert.equal(parsedUnreleased.status, 'done');
  assert.deepEqual(parsedUnreleased.done_states, ['unreleased', 'merged']);
});

test('serializeNewTask produces valid round-trippable markdown with sub_items, bnpl, and apps', () => {
  const md = serializeNewTask({
    title: 'Ship release pipeline',
    status: 'done',
    done_states: ['merged', 'unreleased'],
    attention: true,
    bnpl: true,
    apps_enabled: true,
    apps: ['MB', 'TB'],
    next_step: '- cut tag v1.2.0',
    workspace: '/Users/dev/code/BNPLApp',
    branch: 'main',
    release_target: 'v1.2.0',
    ticket: 'https://jira.example.com/browse/HK-123',
    tags: ['ci-cd', 'release'],
    summary: 'All PRs merged.',
    sub_items: [
      { text: 'Chat: Fix Jenkinsfile trigger', done: true },
      { text: 'Chat: Cut release tag', done: false },
    ],
    files: ['/Users/dev/code/BNPLApp/Jenkinsfile'],
  });

  const parsed = parseTaskMarkdown('ship-release-pipeline', md);
  assert.equal(parsed.title, 'Ship release pipeline');
  assert.equal(parsed.status, 'done');
  assert.deepEqual(parsed.done_states, ['merged', 'unreleased']);
  assert.equal(parsed.attention, true);
  assert.equal(parsed.bnpl, true);
  assert.equal(parsed.apps_enabled, true);
  assert.deepEqual(parsed.apps, ['MB', 'TB']);
  assert.equal(parsed.next_step, '- cut tag v1.2.0');
  assert.equal(parsed.release_target, 'v1.2.0');
  assert.equal(parsed.ticket, 'https://jira.example.com/browse/HK-123');
  assert.deepEqual(parsed.tickets, { ticket: 'https://jira.example.com/browse/HK-123' });
  assert.deepEqual(parsed.tags, ['ci-cd', 'release']);
  assert.equal(parsed.summary, 'All PRs merged.');
  assert.equal(parsed.sub_items.length, 2);
  assert.equal(parsed.sub_items[0].done, true);
  assert.equal(parsed.files[0].url, 'cursor://file/Users/dev/code/BNPLApp/Jenkinsfile');
});

test('parses labeled tickets and keeps a legacy single ticket URL', () => {
  const labeled = `---
title: Multi ticket merge
status: in-progress
bnpl: true
apps_enabled: true
apps:
  - HK
  - MB
ticket: "https://redmine.healthkart.com/issues/18279"
tickets:
  BNPLApp: "https://redmine.healthkart.com/issues/18279"
  HK: "https://redmine.healthkart.com/issues/18280"
  MB: "https://redmine.healthkart.com/issues/18281"
created: 2026-12-23
updated: 2026-12-23
---`;
  const parsedLabeled = parseTaskMarkdown('multi-ticket-merge', labeled);
  assert.equal(parsedLabeled.ticket, 'https://redmine.healthkart.com/issues/18279');
  assert.deepEqual(parsedLabeled.tickets, {
    BNPLApp: 'https://redmine.healthkart.com/issues/18279',
    HK: 'https://redmine.healthkart.com/issues/18280',
    MB: 'https://redmine.healthkart.com/issues/18281',
  });

  const legacy = `---
title: Legacy ticket
status: todo
ticket: "https://redmine.healthkart.com/issues/18237"
created: 2026-12-11
updated: 2026-12-11
---`;
  const parsedLegacy = parseTaskMarkdown('legacy-ticket', legacy);
  assert.equal(parsedLegacy.ticket, 'https://redmine.healthkart.com/issues/18237');
  assert.deepEqual(parsedLegacy.tickets, {
    ticket: 'https://redmine.healthkart.com/issues/18237',
  });

  const patchedLegacy = patchTaskMarkdown('legacy-ticket', legacy, { next_step: 'Keep the old ticket' });
  const reparsedLegacy = parseTaskMarkdown('legacy-ticket', patchedLegacy);
  assert.equal(reparsedLegacy.ticket, 'https://redmine.healthkart.com/issues/18237');
  assert.equal(reparsedLegacy.next_step, 'Keep the old ticket');
  assert.equal(patchedLegacy.includes('tickets:'), false);

  const md = serializeNewTask({
    title: 'App and BNPL tickets',
    bnpl: true,
    apps_enabled: true,
    apps: ['HK'],
    tickets: {
      BNPLApp: 'https://redmine.healthkart.com/issues/19001',
      HK: 'https://redmine.healthkart.com/issues/19002',
    },
  });
  assert.match(md, /ticket: "https:\/\/redmine.healthkart.com\/issues\/19001"/);
  assert.match(md, /tickets:\n  BNPLApp: "https:\/\/redmine.healthkart.com\/issues\/19001"\n  HK: "https:\/\/redmine.healthkart.com\/issues\/19002"/);
  const parsedNew = parseTaskMarkdown('app-and-bnpl-tickets', md);
  assert.deepEqual(parsedNew.tickets, {
    BNPLApp: 'https://redmine.healthkart.com/issues/19001',
    HK: 'https://redmine.healthkart.com/issues/19002',
  });

  const patched = patchTaskMarkdown('app-and-bnpl-tickets', md, {
    tickets: {
      BNPLApp: 'https://redmine.healthkart.com/issues/19001',
      HK: 'https://redmine.healthkart.com/issues/19002',
      MB: 'https://redmine.healthkart.com/issues/19003',
    },
  });
  const parsedPatched = parseTaskMarkdown('app-and-bnpl-tickets', patched);
  assert.equal(parsedPatched.tickets.MB, 'https://redmine.healthkart.com/issues/19003');
});

test('HTTP API CRUD, /api/config apps list, slug deduplication, trash deletion, security headers, and SSE file watch', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-board-test-'));
  const tasksDir = path.join(tmpRoot, 'Tasks');
  const trashDir = path.join(tmpRoot, '.trash');
  const configPath = path.join(tmpRoot, 'board-config.json');

  const app = createTaskBoardServer({
    host: '127.0.0.1',
    port: 0,
    tasksDir,
    trashDir,
    configPath,
    vaultName: 'obs',
  });

  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 0. Configurable apps API
    const cfgRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(cfgRes.status, 200);
    const initialCfg = await cfgRes.json();
    assert.ok(initialCfg.apps.includes('MB'));

    const putCfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apps: ['MB', 'TB', 'Gritzo', 'CustomApp', 'mb'] }),
    });
    assert.equal(putCfgRes.status, 200);
    const savedCfg = await putCfgRes.json();
    assert.deepEqual(savedCfg.apps, ['MB', 'TB', 'Gritzo', 'CustomApp']);

    // 1. Create task with bnpl, apps, and sub_items
    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Test Kanban Sync',
        status: 'done',
        done_states: ['merged', 'unreleased'],
        bnpl: true,
        apps_enabled: true,
        apps: ['MB', 'TB'],
        next_step: 'Verify live reload',
        sub_items: [{ text: 'Chat: initial implementation', done: false }],
        tags: ['test', 'sync'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.task.slug, 'test-kanban-sync');
    assert.equal(created.task.bnpl, true);
    assert.deepEqual(created.task.apps, ['MB', 'TB']);
    assert.deepEqual(created.task.done_states, ['merged', 'unreleased']);
    assert.equal(created.task.sub_items.length, 1);

    // 2. Duplicate title creates deduplicated slug instead of overwriting
    const dupRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Kanban Sync' }),
    });
    assert.equal(dupRes.status, 201);
    const dup = await dupRes.json();
    assert.equal(dup.task.slug, 'test-kanban-sync-2');

    // 3. Patch status, apps, and sub_items
    const patchRes = await fetch(`${baseUrl}/api/tasks/test-kanban-sync`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'done',
        done_states: ['merged', 'released'],
        apps: ['MB', 'TB', 'Gritzo'],
        sub_items: [{ text: 'Chat: initial implementation', done: true }],
        tickets: {
          BNPLApp: 'https://redmine.healthkart.com/issues/19001',
          MB: 'https://redmine.healthkart.com/issues/19002',
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.task.status, 'done');
    assert.deepEqual(patched.task.done_states, ['merged', 'released']);
    assert.deepEqual(patched.task.apps, ['MB', 'TB', 'Gritzo']);
    assert.equal(patched.task.sub_items[0].done, true);
    assert.equal(patched.task.ticket, 'https://redmine.healthkart.com/issues/19001');
    assert.deepEqual(patched.task.tickets, {
      BNPLApp: 'https://redmine.healthkart.com/issues/19001',
      MB: 'https://redmine.healthkart.com/issues/19002',
    });

    // 4. Security: reject cross-origin PUT/POST
    const csrfRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ apps: ['Evil'] }),
    });
    assert.equal(csrfRes.status, 403);

    // 5. Security: reject forged Host header (DNS rebinding) & allow task-registry vhost
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/tasks',
          method: 'GET',
          headers: { Host: 'evil.example.com:4173' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    const vhostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/health',
          method: 'GET',
          headers: { Host: 'task-registry', Origin: 'http://task-registry' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(vhostStatus, 200);

    // 6. Security: reject path traversal slug
    const traversalRes = await fetch(`${baseUrl}/api/tasks/..%2Fsecret`, {
      method: 'DELETE',
    });
    assert.equal(traversalRes.status, 400);

    // 7. SSE live notification on direct disk edit
    const sseReceived = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE')), 3000);
      const req = http.get(`${baseUrl}/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: connected') && !buf.includes('event: tasks-changed')) {
            fs.writeFileSync(
              path.join(tasksDir, 'external-edit.md'),
              serializeNewTask({ title: 'External Obsidian Note', status: 'needs-attention' }),
              'utf8'
            );
          }
          if (buf.includes('event: tasks-changed')) {
            clearTimeout(timer);
            req.destroy();
            resolve(true);
          }
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.equal(sseReceived, true);

    // 8. Delete moves file to .trash/ instead of unlinking permanently
    const delRes = await fetch(`${baseUrl}/api/tasks/test-kanban-sync`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(tasksDir, 'test-kanban-sync.md')), false);
    assert.equal(fs.existsSync(path.join(trashDir, 'test-kanban-sync.md')), true);
  } finally {
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('reminder helpers (active hours & payload formatting) and reminder config + test endpoint', async () => {
  assert.equal(
    isWithinActiveHours(
      { activeHoursEnabled: true, activeStartHour: 9, activeEndHour: 21 },
      new Date(2026, 11, 10, 14, 0)
    ),
    true
  );
  assert.equal(
    isWithinActiveHours(
      { activeHoursEnabled: true, activeStartHour: 9, activeEndHour: 21 },
      new Date(2026, 11, 10, 23, 0)
    ),
    false
  );
  assert.equal(
    isWithinActiveHours(
      { activeHoursEnabled: true, activeStartHour: 22, activeEndHour: 6 },
      new Date(2026, 11, 10, 2, 0)
    ),
    true
  );
  assert.equal(
    isWithinActiveHours(
      { activeHoursEnabled: false, activeStartHour: 9, activeEndHour: 21 },
      new Date(2026, 11, 10, 3, 0)
    ),
    true
  );

  const sampleTasks = [
    { slug: 'a', title: 'Task A', status: 'in-progress', attention: false, updated: '2026-12-10' },
    { slug: 'b', title: 'Task B', status: 'needs-attention', attention: false, updated: '2026-12-09' },
    { slug: 'c', title: 'Task C', status: 'in-progress', attention: true, updated: '2026-12-08' },
    { slug: 'd', title: 'Task D', status: 'done', attention: false, updated: '2026-12-10' },
  ];
  const payload = buildReminderPayload(sampleTasks, {
    statuses: ['in-progress', 'needs-attention'],
    onlyAttention: false,
  });
  assert.equal(payload.taskCount, 3);
  assert.equal(payload.tasks[0].slug, 'c'); // attention: true ranked first
  assert.equal(payload.tasks[1].slug, 'b'); // needs-attention ranked second
  assert.match(payload.subtitle, /1 Needs Attention/);
  assert.match(payload.subtitle, /2 In Progress/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-board-rem-test-'));
  const tasksDir = path.join(tmpRoot, 'Tasks');
  const trashDir = path.join(tmpRoot, '.trash');
  const configPath = path.join(tmpRoot, 'board-config.json');
  const sentNotifications = [];

  const app = createTaskBoardServer({
    host: '127.0.0.1',
    port: 0,
    tasksDir,
    trashDir,
    configPath,
    vaultName: 'obs',
    enableReminderTimer: false,
    sendNotification: async (msg) => {
      sentNotifications.push(msg);
      return { ok: true };
    },
  });

  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Update reminder without clobbering apps
    const putRem = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reminder: {
          enabled: true,
          intervalMinutes: 180,
          statuses: ['in-progress', 'needs-attention'],
          sound: false,
        },
      }),
    });
    assert.equal(putRem.status, 200);
    const cfg = await putRem.json();
    assert.equal(cfg.reminder.intervalMinutes, 180);
    assert.equal(cfg.reminder.sound, false);
    assert.ok(cfg.apps.includes('MB'));
    assert.ok(cfg.reminderStatus.nextReminderAt > Date.now());

    // Create an active task and fire test reminder
    await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Concurrent Task 1', status: 'in-progress' }),
    });

    const testRes = await fetch(`${baseUrl}/api/reminders/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const resData = await testRes.json();
    assert.equal(resData.sent, true);
    assert.equal(resData.desktopNotified, true);
    assert.equal(resData.taskCount, 1);
    assert.equal(sentNotifications.length, 1);
    assert.match(sentNotifications[0].body, /Concurrent Task 1/);

    // Manual per-column priority ordering stays stable after updating a lower-priority task
    await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Concurrent Task 2', status: 'in-progress' }),
    });
    const orderRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        columnOrder: {
          'in-progress': ['concurrent-task-2', 'concurrent-task-1'],
        },
      }),
    });
    assert.equal(orderRes.status, 200);

    // Edit the second task (bumps its updated/mtimeMs) and confirm it does NOT jump to top
    await fetch(`${baseUrl}/api/tasks/concurrent-task-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ next_step: 'Updated step', updated: '2099-01-01' }),
    });
    const listRes = await fetch(`${baseUrl}/api/tasks`);
    const listData = await listRes.json();
    const inProgSlugs = listData.tasks
      .filter((t) => t.status === 'in-progress')
      .map((t) => t.slug);
    assert.deepEqual(inProgSlugs, ['concurrent-task-2', 'concurrent-task-1']);
  } finally {
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('digest sections keep a task in one bucket and completed only when updated that day', () => {
  const sections = assignDigestSections(
    [
      { title: 'Blocked release', status: 'needs-attention', attention: false, next_step: 'Wait for review', updated: '2026-12-14' },
      { title: 'Urgent progress', status: 'in-progress', attention: true, next_step: 'Fix crash', updated: '2026-12-14' },
      { title: 'Widgetbook', status: 'in-progress', attention: false, next_step: 'Add story', updated: '2026-12-14' },
      { title: 'Shipped today', status: 'done', attention: false, next_step: 'Cut tag', updated: '2026-12-14' },
      { title: 'Shipped earlier', status: 'done', attention: false, next_step: 'Done', updated: '2026-12-01' },
      { title: 'Queued', status: 'todo', attention: false, next_step: 'Start later', updated: '2026-12-14' },
    ],
    '2026-12-14'
  );
  assert.deepEqual(sections.attention, [
    'Blocked release — Wait for review',
    'Urgent progress — Fix crash',
  ]);
  assert.deepEqual(sections.working, ['Widgetbook — Add story']);
  assert.deepEqual(sections.completed, ['Shipped today — Cut tag']);
});

test('latest elapsed digest date is the most recent weekday slot at or before now', () => {
  const config = { hour: 18, minute: 0, weekdays: [1, 2, 3, 4, 5] };
  assert.equal(latestElapsedDigestDate(new Date(2026, 11, 14, 18, 1), config), '2026-12-14');
  assert.equal(latestElapsedDigestDate(new Date(2026, 11, 14, 10, 0), config), '2026-12-11');
  assert.equal(latestElapsedDigestDate(new Date(2026, 11, 12, 12, 0), config), '2026-12-11');
});

test('digest HTTP run is idempotent and rejects bad dates', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-board-digest-'));
  const tasksDir = path.join(tmpRoot, 'Tasks');
  const dailyDir = path.join(tmpRoot, 'Daily');
  const configPath = path.join(tmpRoot, 'board-config.json');
  const app = createTaskBoardServer({
    host: '127.0.0.1',
    port: 0,
    tasksDir,
    dailyDir,
    configPath,
    vaultName: 'obs',
    enableReminderTimer: false,
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Digest Sample', status: 'in-progress', next_step: 'Keep going' }),
    });

    const first = await fetch(`${baseUrl}/api/digests/run`, { method: 'POST' });
    assert.equal(first.status, 200);
    const created = await first.json();
    assert.equal(created.created, true);
    assert.match(created.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(created.digest.working.includes('Digest Sample — Keep going'));

    const second = await fetch(`${baseUrl}/api/digests/run`, { method: 'POST' });
    const again = await second.json();
    assert.equal(again.created, false);
    assert.equal(again.digest.generated_at, created.digest.generated_at);

    const month = created.date.slice(0, 7);
    const listRes = await fetch(`${baseUrl}/api/digests?month=${month}`);
    const list = await listRes.json();
    assert.deepEqual(list.dates, [created.date]);

    const badDate = await fetch(`${baseUrl}/api/digests/2026-02-31`);
    assert.equal(badDate.status, 400);
    const badMonth = await fetch(`${baseUrl}/api/digests?month=2026-13`);
    assert.equal(badMonth.status, 400);
    const traversal = await fetch(`${baseUrl}/api/digests/..%2Fsecret`);
    assert.equal(traversal.status, 400);

    const digestSse = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for digests-changed')), 3000);
      const req = http.get(`${baseUrl}/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: connected') && !buf.includes('event: digests-changed')) {
            fs.writeFileSync(path.join(dailyDir, '2099-01-05.md'), '---\ndate: 2099-01-05\n---\n', 'utf8');
          }
          if (buf.includes('event: digests-changed')) {
            clearTimeout(timer);
            req.destroy();
            resolve(true);
          }
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.equal(digestSse, true);
  } finally {
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function parseSseBlocks(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    events.push({ event, data: data ? JSON.parse(data) : null });
  }
  return events;
}

async function readSseUntil(res, eventName) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) return { events, reader };
    buf += decoder.decode(value, { stream: true });
    let splitAt = buf.indexOf('\n\n');
    while (splitAt >= 0) {
      const parsed = parseSseBlocks(buf.slice(0, splitAt));
      events.push(...parsed);
      buf = buf.slice(splitAt + 2);
      if (events.some((item) => item.event === eventName)) return { events, reader };
      splitAt = buf.indexOf('\n\n');
    }
  }
}

test('chat titles stay with a conversation, and a busy chat rejects another send', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'task-board-chat-'));
  let releaseHold = () => {};
  let holdGate = Promise.resolve();
  let holdNext = false;
  let seq = 0;
  const app = createTaskBoardServer({
    host: '127.0.0.1',
    port: 0,
    tasksDir: path.join(tmpRoot, 'Tasks'),
    trashDir: path.join(tmpRoot, '.trash'),
    dailyDir: path.join(tmpRoot, 'Daily'),
    configPath: path.join(tmpRoot, 'board-config.json'),
    chatStateDir: path.join(tmpRoot, 'agents'),
    enableReminderTimer: false,
    createChatAgent: async ({ name, agentId }) => {
      const id = agentId || `agent-test-${++seq}`;
      return {
        agentId: id,
        name,
        async send(message) {
          const waiting = holdNext;
          holdNext = false;
          return {
            supports(op) {
              return op === 'cancel';
            },
            async cancel() {},
            async *stream() {
              yield {
                type: 'assistant',
                message: { content: [{ type: 'text', text: `Echo: ${message}` }] },
              };
              yield {
                type: 'tool_call',
                name: 'edit',
                status: 'completed',
                args: { path: '/alpha.md' },
              };
              if (waiting) await holdGate;
            },
            async wait() {
              return { status: 'finished' };
            },
          };
        },
        async [Symbol.asyncDispose]() {},
      };
    },
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const first = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Rename the release task please' }),
    });
    assert.equal(first.status, 200);
    const firstEvents = parseSseBlocks(await first.text());
    const ready = firstEvents.find((item) => item.event === 'ready');
    const done = firstEvents.find((item) => item.event === 'done');
    assert.equal(ready.data.title, 'Rename the release task please');
    assert.equal(ready.data.renamed, false);
    assert.equal(done.data.agentId, 'agent-test-1');
    assert.ok(firstEvents.some((item) => item.event === 'tool' && item.data.text === 'Updated alpha.md'));

    const renamed = await fetch(`${baseUrl}/api/chat/${ready.data.agentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Release chat' }),
    });
    assert.equal(renamed.status, 200);

    const follow = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: ready.data.agentId, message: 'A later message that must not replace the title' }),
    });
    const followEvents = parseSseBlocks(await follow.text());
    assert.equal(followEvents.find((item) => item.event === 'done').data.title, 'Release chat');
    assert.equal(followEvents.find((item) => item.event === 'done').data.renamed, true);

    const loaded = await fetch(`${baseUrl}/api/chat/${ready.data.agentId}`);
    const transcript = await loaded.json();
    assert.equal(transcript.title, 'Release chat');
    assert.equal(transcript.messages[0].text, 'Rename the release task please');
    assert.ok(transcript.messages.some((message) => message.role === 'assistant' && message.text.startsWith('Echo:')));

    holdGate = new Promise((resolve) => {
      releaseHold = resolve;
    });
    holdNext = true;
    const held = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: ready.data.agentId, message: 'Hold this run' }),
    });
    const partial = await readSseUntil(held, 'assistant');
    const conflict = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: ready.data.agentId, message: 'This should wait' }),
    });
    assert.equal(conflict.status, 409);
    releaseHold();
    while (true) {
      const { done } = await partial.reader.read();
      if (done) break;
    }

    const reset = await fetch(`${baseUrl}/api/chat/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: ready.data.agentId }),
    });
    assert.equal(reset.status, 200);
    const missing = await fetch(`${baseUrl}/api/chat/${ready.data.agentId}`);
    assert.equal(missing.status, 404);
  } finally {
    releaseHold();
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
