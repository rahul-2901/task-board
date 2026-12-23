import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChatService, defaultChatStateDir } from './chat.mjs';
import {
  VALID_STATUSES,
  isValidSlug,
  slugify,
  parseTaskMarkdown,
  stripInternalMeta,
  serializeNewTask,
  patchTaskMarkdown,
} from './markdown.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_APPS = ['MB', 'TB', 'Gritzo', 'HK', 'HKVital', 'FuelOne'];

const DEFAULT_REMINDER = {
  enabled: true,
  intervalMinutes: 150, // 2.5 hours (between 2-3 hrs)
  statuses: ['in-progress', 'needs-attention'],
  onlyAttention: false,
  activeHoursEnabled: true,
  activeStartHour: 9,
  activeEndHour: 21,
  sound: true,
};

const DEFAULT_DAILY_DIGEST = {
  hour: 10,
  minute: 0,
  weekdays: [1, 2, 3, 4, 5], // Monday–Friday, Date#getDay()
};

const DEFAULT_VAULT_DIR = path.join(os.homedir(), 'obs');

const DEFAULT_CONFIG = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 4173),
  tasksDir: process.env.TASKS_DIR || path.join(DEFAULT_VAULT_DIR, 'Tasks'),
  trashDir: process.env.TRASH_DIR || path.join(DEFAULT_VAULT_DIR, '.trash'),
  vaultName: process.env.VAULT_NAME || path.basename(DEFAULT_VAULT_DIR),
  dailyDir: process.env.DAILY_DIR || path.join(DEFAULT_VAULT_DIR, 'Daily'),
  configPath: process.env.CONFIG_PATH || path.join(__dirname, 'board-config.json'),
  chatStateDir: process.env.CHAT_STATE_DIR || defaultChatStateDir(),
  createChatAgent: null,
  indexHtmlPath: path.join(__dirname, 'index.html'),
  enableReminderTimer: true,
  sendNotification: null,
};

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', reject);
  });
}

async function handleChatSend(req, res, chat) {
  const body = await readJsonBody(req);
  const abort = new AbortController();
  let started = false;
  let finished = false;
  res.on('close', () => {
    if (!finished) abort.abort();
  });
  await chat.send({
    agentId: body.agentId,
    message: body.message,
    title: body.title,
    signal: abort.signal,
    onReady() {
      started = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    },
    onEvent(event, data) {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  });
  if (started && !res.writableEnded) {
    finished = true;
    res.end();
  }
}

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${path.basename(filePath)}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function normalizeConfiguredApps(rawApps) {
  if (!Array.isArray(rawApps)) return [...DEFAULT_APPS];
  const seen = new Set();
  const result = [];
  for (const item of rawApps) {
    const name = String(item || '').trim().slice(0, 40);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

function normalizeReminderConfig(rawReminder) {
  const src = rawReminder && typeof rawReminder === 'object' ? rawReminder : {};

  const rawInterval = Number(src.intervalMinutes);
  const intervalMinutes = Number.isFinite(rawInterval)
    ? Math.max(5, Math.min(1440, Math.round(rawInterval)))
    : DEFAULT_REMINDER.intervalMinutes;

  const rawStatuses = Array.isArray(src.statuses) ? src.statuses : DEFAULT_REMINDER.statuses;
  const statuses = Array.from(
    new Set(
      rawStatuses
        .map((s) => String(s || '').trim().toLowerCase())
        .filter((s) => VALID_STATUSES.includes(s))
    )
  );

  const clampHour = (val, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(23, Math.floor(n)));
  };

  return {
    enabled:
      src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_REMINDER.enabled,
    intervalMinutes,
    statuses: statuses.length > 0 ? statuses : [...DEFAULT_REMINDER.statuses],
    onlyAttention:
      src.onlyAttention !== undefined
        ? Boolean(src.onlyAttention)
        : DEFAULT_REMINDER.onlyAttention,
    activeHoursEnabled:
      src.activeHoursEnabled !== undefined
        ? Boolean(src.activeHoursEnabled)
        : DEFAULT_REMINDER.activeHoursEnabled,
    activeStartHour: clampHour(src.activeStartHour, DEFAULT_REMINDER.activeStartHour),
    activeEndHour: clampHour(src.activeEndHour, DEFAULT_REMINDER.activeEndHour),
    sound: src.sound !== undefined ? Boolean(src.sound) : DEFAULT_REMINDER.sound,
  };
}

function normalizeColumnOrder(rawOrder) {
  const result = {};
  for (const status of VALID_STATUSES) {
    result[status] = [];
  }
  if (!rawOrder || typeof rawOrder !== 'object' || Array.isArray(rawOrder)) {
    return result;
  }
  for (const status of VALID_STATUSES) {
    const rawList = rawOrder[status];
    if (!Array.isArray(rawList)) continue;
    const seen = new Set();
    const cleaned = [];
    for (const item of rawList) {
      const slug = String(item || '').trim();
      if (!isValidSlug(slug) || seen.has(slug)) continue;
      seen.add(slug);
      cleaned.push(slug);
    }
    result[status] = cleaned;
  }
  return result;
}

function normalizeDailyDigest(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const hour = Number(src.hour);
  const minute = Number(src.minute);
  const weekdays = Array.isArray(src.weekdays)
    ? Array.from(
        new Set(
          src.weekdays
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
        )
      ).sort((a, b) => a - b)
    : [...DEFAULT_DAILY_DIGEST.weekdays];
  return {
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DAILY_DIGEST.hour,
    minute:
      Number.isInteger(minute) && minute >= 0 && minute <= 59
        ? minute
        : DEFAULT_DAILY_DIGEST.minute,
    weekdays: weekdays.length > 0 ? weekdays : [...DEFAULT_DAILY_DIGEST.weekdays],
  };
}

function loadBoardConfig(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return {
        apps: normalizeConfiguredApps(parsed.apps),
        reminder: normalizeReminderConfig(parsed.reminder),
        columnOrder: normalizeColumnOrder(parsed.columnOrder),
        dailyDigest: normalizeDailyDigest(parsed.dailyDigest),
      };
    }
  } catch {
    // Fall back to default config if malformed
  }
  return {
    apps: [...DEFAULT_APPS],
    reminder: { ...DEFAULT_REMINDER, statuses: [...DEFAULT_REMINDER.statuses] },
    columnOrder: normalizeColumnOrder(null),
    dailyDigest: normalizeDailyDigest(null),
  };
}

function saveBoardConfig(configPath, patch) {
  const current = loadBoardConfig(configPath);
  const normalized = {
    apps:
      patch.apps !== undefined
        ? normalizeConfiguredApps(patch.apps)
        : current.apps,
    reminder:
      patch.reminder !== undefined
        ? normalizeReminderConfig({ ...current.reminder, ...patch.reminder })
        : current.reminder,
    columnOrder:
      patch.columnOrder !== undefined
        ? normalizeColumnOrder({ ...current.columnOrder, ...patch.columnOrder })
        : current.columnOrder,
    dailyDigest:
      patch.dailyDigest !== undefined
        ? normalizeDailyDigest(patch.dailyDigest)
        : current.dailyDigest,
  };
  atomicWriteFile(configPath, JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

export function isWithinActiveHours(reminder, date = new Date()) {
  if (!reminder.activeHoursEnabled) return true;
  const hour = date.getHours();
  const start = reminder.activeStartHour;
  const end = reminder.activeEndHour;
  if (start === end) return true;
  if (start < end) {
    return hour >= start && hour < end;
  }
  // Overnight window (e.g. 22:00 -> 06:00)
  return hour >= start || hour < end;
}

export function buildReminderPayload(tasks, reminder) {
  const allowedStatuses = new Set(reminder.statuses || DEFAULT_REMINDER.statuses);
  const matching = (tasks || []).filter((t) => {
    if (!allowedStatuses.has(t.status)) return false;
    if (reminder.onlyAttention && !(t.attention || t.status === 'needs-attention')) {
      return false;
    }
    return true;
  });

  if (matching.length === 0) {
    return {
      taskCount: 0,
      title: 'Task Registry',
      subtitle: 'No active tasks matching reminder filter',
      body: '',
      tasks: [],
    };
  }

  const priorityRank = (t) => {
    if (t.attention) return 0;
    if (t.status === 'needs-attention') return 1;
    if (t.status === 'in-progress') return 2;
    if (t.status === 'todo') return 3;
    return 4;
  };

  const sorted = [...matching].sort((a, b) => {
    const rankDiff = priorityRank(a) - priorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    return String(b.updated || '').localeCompare(String(a.updated || ''));
  });

  const statusLabels = {
    'needs-attention': 'Needs Attention',
    'in-progress': 'In Progress',
    todo: 'To Do',
    done: 'Done',
  };
  const counts = {};
  for (const t of sorted) {
    counts[t.status] = (counts[t.status] || 0) + 1;
  }
  const subtitleParts = ['needs-attention', 'in-progress', 'todo', 'done']
    .filter((s) => counts[s])
    .map((s) => `${counts[s]} ${statusLabels[s] || s}`);

  const maxLines = 4;
  const preview = sorted.slice(0, maxLines).map((t) => {
    const prefix = t.attention || t.status === 'needs-attention' ? '[!] ' : '• ';
    const title = String(t.title || t.slug).slice(0, 70);
    return `${prefix}${title}`;
  });
  if (sorted.length > maxLines) {
    preview.push(`+${sorted.length - maxLines} more on board`);
  }

  return {
    taskCount: sorted.length,
    title: `Task Registry — ${sorted.length} ${sorted.length === 1 ? 'Active Task' : 'Active Tasks'}`,
    subtitle: subtitleParts.join(' · '),
    body: preview.join('\n'),
    tasks: sorted.map((t) => ({
      slug: t.slug,
      title: t.title,
      status: t.status,
      attention: Boolean(t.attention),
      next_step: t.next_step || '',
    })),
  };
}

const DIGEST_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DIGEST_MONTH_RE = /^(\d{4})-(\d{2})$/;

export function isValidDigestDate(value) {
  const match = DIGEST_DATE_RE.exec(String(value || ''));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(year, month - 1, day);
  return dt.getFullYear() === year && dt.getMonth() === month - 1 && dt.getDate() === day;
}

export function isValidDigestMonth(value) {
  const match = DIGEST_MONTH_RE.exec(String(value || ''));
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

function localDateString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function latestElapsedDigestDate(now, digestConfig) {
  const config = normalizeDailyDigest(digestConfig);
  const weekdays = new Set(config.weekdays);
  for (let i = 0; i < 7; i++) {
    const day = new Date(now);
    day.setDate(day.getDate() - i);
    day.setHours(0, 0, 0, 0);
    if (!weekdays.has(day.getDay())) continue;
    const slot = new Date(day);
    slot.setHours(config.hour, config.minute, 0, 0);
    if (slot.getTime() <= now.getTime()) return localDateString(day);
  }
  return null;
}

function digestLine(task) {
  const title = String(task.title || task.slug || '').replace(/\s+/g, ' ').trim();
  const next = String(task.next_step || '').replace(/\s+/g, ' ').trim();
  return next ? `${title} — ${next}` : title;
}

export function assignDigestSections(tasks, date) {
  const attention = [];
  const working = [];
  const completed = [];
  for (const task of tasks || []) {
    const needsAttention = task.status === 'needs-attention' || task.attention === true;
    if (needsAttention) {
      attention.push(digestLine(task));
      continue;
    }
    if (task.status === 'in-progress') {
      working.push(digestLine(task));
      continue;
    }
    if (task.status === 'done' && String(task.updated || '') === date) {
      completed.push(digestLine(task));
    }
  }
  const orNone = (lines) => (lines.length > 0 ? lines : ['None']);
  return {
    completed: orNone(completed),
    working: orNone(working),
    attention: orNone(attention),
  };
}

function serializeDigestMarkdown(digest) {
  const section = (heading, lines) => {
    const body =
      lines.length === 1 && lines[0] === 'None'
        ? 'None'
        : lines.map((line) => `- ${line}`).join('\n');
    return `## ${heading}\n${body}`;
  };
  return [
    '---',
    `date: ${digest.date}`,
    `generated_at: ${JSON.stringify(digest.generated_at)}`,
    '---',
    '',
    section('Completed', digest.completed),
    '',
    section('Working', digest.working),
    '',
    section('Needs Attention', digest.attention),
    '',
  ].join('\n');
}

export function parseDigestMarkdown(raw) {
  const text = String(raw || '');
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  let date = '';
  let generated_at = '';
  if (fm) {
    const dateMatch = fm[1].match(/^date:\s*(\S+)/m);
    const generatedMatch = fm[1].match(/^generated_at:\s*(.+)$/m);
    date = dateMatch ? dateMatch[1].trim() : '';
    if (generatedMatch) {
      const rawValue = generatedMatch[1].trim();
      try {
        generated_at = JSON.parse(rawValue);
      } catch {
        generated_at = rawValue.replace(/^"|"$/g, '');
      }
    }
  }
  const body = fm ? text.slice(fm[0].length) : text;
  const section = (heading) => {
    const re = new RegExp(`## ${heading}\\r?\\n([\\s\\S]*?)(?=\\r?\\n## |$)`);
    const match = body.match(re);
    if (!match) return ['None'];
    const block = match[1].trim();
    if (!block || block === 'None') return ['None'];
    return block
      .split(/\r?\n/)
      .map((line) => line.replace(/^- /, '').trim())
      .filter(Boolean);
  };
  return {
    date,
    generated_at,
    completed: section('Completed'),
    working: section('Working'),
    attention: section('Needs Attention'),
  };
}

function digestFilePath(dailyDir, date) {
  if (!isValidDigestDate(date)) return null;
  const root = path.resolve(dailyDir);
  const full = path.resolve(root, `${date}.md`);
  if (full !== path.join(root, `${date}.md`)) return null;
  return full;
}

export function listDigestDates(dailyDir, month) {
  if (!isValidDigestMonth(month) || !fs.existsSync(dailyDir)) return [];
  const prefix = `${month}-`;
  return fs
    .readdirSync(dailyDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.md'))
    .map((name) => name.slice(0, -3))
    .filter((date) => isValidDigestDate(date))
    .sort();
}

export function runDailyDigest({ tasksDir, dailyDir, digestConfig, now = new Date() }) {
  const date = latestElapsedDigestDate(now, digestConfig);
  if (!date) {
    return { created: false, date: null, digest: null, reason: 'no-elapsed-slot' };
  }
  const filePath = digestFilePath(dailyDir, date);
  if (!filePath) {
    return { created: false, date, digest: null, reason: 'invalid-date' };
  }
  if (fs.existsSync(filePath)) {
    const digest = parseDigestMarkdown(fs.readFileSync(filePath, 'utf8'));
    return { created: false, date, digest };
  }
  const { tasks } = loadAllTasks(tasksDir);
  const sections = assignDigestSections(tasks, date);
  const digest = {
    date,
    generated_at: now.toISOString(),
    ...sections,
  };
  atomicWriteFile(filePath, serializeDigestMarkdown(digest));
  return { created: true, date, digest };
}

const HUD_BINARY_PATH = path.join(__dirname, 'reminder-hud');
const REMINDER_SOUND_PATH = '/System/Library/Sounds/Glass.aiff';
const BOARD_OPEN_URL = process.env.BOARD_OPEN_URL || 'http://localhost/task-registry/';
let activeHudChild = null;

function sendMacOsNotification({ title, subtitle, body, sound }) {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') {
      resolve({ ok: false, error: 'macOS notifications only supported on darwin' });
      return;
    }

    let hudSpawned = false;
    let soundSpawned = false;

    // 1. Reliable audio via afplay (independent of Notification Center permissions)
    if (sound && fs.existsSync(REMINDER_SOUND_PATH)) {
      try {
        const audioChild = spawn('/usr/bin/afplay', [REMINDER_SOUND_PATH], {
          stdio: 'ignore',
          detached: true,
        });
        audioChild.unref();
        soundSpawned = true;
      } catch {
        // ignore audio spawn error
      }
    }

    // 2. Native floating macOS HUD banner (works even when browser is closed & Notification Center suppresses osascript)
    if (fs.existsSync(HUD_BINARY_PATH)) {
      try {
        if (activeHudChild && !activeHudChild.killed) {
          try {
            activeHudChild.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
        const hudChild = spawn(
          HUD_BINARY_PATH,
          [title, subtitle || '', body || '', BOARD_OPEN_URL, '18'],
          {
            stdio: 'ignore',
            detached: true,
          }
        );
        activeHudChild = hudChild;
        hudChild.once('exit', () => {
          if (activeHudChild === hudChild) activeHudChild = null;
        });
        hudChild.unref();
        hudSpawned = true;
      } catch {
        // fall through to osascript
      }
    }

    // 3. Best-effort Notification Center entry (silent if afplay already chimed)
    const script = [
      'on run argv',
      '  set msg to item 1 of argv',
      '  set ttl to item 2 of argv',
      '  set sub to item 3 of argv',
      '  set snd to item 4 of argv',
      '  if snd is "" then',
      '    display notification msg with title ttl subtitle sub',
      '  else',
      '    display notification msg with title ttl subtitle sub sound name snd',
      '  end if',
      'end run',
    ].join('\n');

    const soundName = sound && !soundSpawned ? 'Glass' : '';
    execFile(
      '/usr/bin/osascript',
      ['-e', script, '--', body || subtitle || title, title, subtitle || '', soundName],
      { timeout: 5000 },
      (err) => {
        if (hudSpawned || !err) {
          resolve({ ok: true, hud: hudSpawned, sound: soundSpawned });
        } else {
          resolve({ ok: false, error: err.message });
        }
      }
    );
  });
}

function moveToTrash(sourcePath, trashDir, slug) {
  fs.mkdirSync(trashDir, { recursive: true });
  let destPath = path.join(trashDir, `${slug}.md`);
  if (fs.existsSync(destPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    destPath = path.join(trashDir, `${slug}-${stamp}.md`);
  }
  try {
    fs.renameSync(sourcePath, destPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      fs.copyFileSync(sourcePath, destPath);
      fs.unlinkSync(sourcePath);
    } else {
      throw err;
    }
  }
  return destPath;
}

function resolveTaskPath(tasksDir, slug) {
  if (!isValidSlug(slug)) {
    return null;
  }
  const baseDir = path.resolve(tasksDir);
  const resolved = path.resolve(baseDir, `${slug}.md`);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  return resolved;
}

function pickUniqueSlug(tasksDir, desiredSlug) {
  const base = isValidSlug(desiredSlug) ? desiredSlug : slugify(desiredSlug);
  let candidate = base;
  let counter = 2;
  while (fs.existsSync(path.join(tasksDir, `${candidate}.md`))) {
    candidate = `${base}-${counter}`;
    counter++;
  }
  return candidate;
}

function loadAllTasks(tasksDir, columnOrder = null) {
  fs.mkdirSync(tasksDir, { recursive: true });
  const entries = fs.readdirSync(tasksDir, { withFileTypes: true });
  const tasks = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (!entry.name.endsWith('.md')) continue;

    const slug = entry.name.slice(0, -3);
    if (!isValidSlug(slug)) continue;

    const fullPath = path.join(tasksDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const task = stripInternalMeta(parseTaskMarkdown(slug, raw, stat.mtimeMs));
      tasks.push(task);
    } catch {
      // Skip files that disappeared mid-read during atomic saves
    }
  }

  // Respect manual per-column priority order; never rearrange on updated/mtimeMs.
  // Stable fallback for unordered tasks: created ASC, then slug ASC.
  const orderIndex = new Map();
  if (columnOrder && typeof columnOrder === 'object') {
    for (const status of VALID_STATUSES) {
      const list = Array.isArray(columnOrder[status]) ? columnOrder[status] : [];
      list.forEach((slug, idx) => {
        orderIndex.set(`${status}:${slug}`, idx);
      });
    }
  }

  tasks.sort((a, b) => {
    const aIdx = orderIndex.has(`${a.status}:${a.slug}`)
      ? orderIndex.get(`${a.status}:${a.slug}`)
      : Number.POSITIVE_INFINITY;
    const bIdx = orderIndex.has(`${b.status}:${b.slug}`)
      ? orderIndex.get(`${b.status}:${b.slug}`)
      : Number.POSITIVE_INFINITY;
    if (aIdx !== bIdx) return aIdx - bIdx;
    const createdCmp = String(a.created || '').localeCompare(String(b.created || ''));
    if (createdCmp !== 0) return createdCmp;
    return String(a.slug || '').localeCompare(String(b.slug || ''));
  });

  const workspaces = Array.from(
    new Set(tasks.map((t) => t.workspace).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  const tags = Array.from(
    new Set(tasks.flatMap((t) => t.tags || []).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  return { tasks, workspaces, tags };
}

export function createTaskBoardServer(userConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...userConfig };
  fs.mkdirSync(config.tasksDir, { recursive: true });
  const chat = createChatService({
    tasksDir: config.tasksDir,
    stateDir: config.chatStateDir,
    createAgent: config.createChatAgent || undefined,
  });

  const sseClients = new Set();
  let debounceTimer = null;
  let digestDebounceTimer = null;
  let watcher = null;
  let digestWatcher = null;
  let boundPort = config.port;
  let reminderIntervalHandle = null;
  const notifier =
    typeof config.sendNotification === 'function'
      ? config.sendNotification
      : sendMacOsNotification;

  const reminderState = {
    lastSentAt: null,
    nextReminderAt: null,
    lastError: null,
  };

  function scheduleNextReminder(fromMs = Date.now()) {
    const { reminder } = loadBoardConfig(config.configPath);
    if (!reminder.enabled) {
      reminderState.nextReminderAt = null;
      return;
    }
    reminderState.nextReminderAt = fromMs + reminder.intervalMinutes * 60 * 1000;
  }

  function broadcastSseEvent(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function broadcastTasksChanged(reason = 'fs') {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      broadcastSseEvent('tasks-changed', { ts: Date.now(), reason });
    }, 120);
  }

  function broadcastDigestsChanged(reason = 'fs') {
    if (digestDebounceTimer) clearTimeout(digestDebounceTimer);
    digestDebounceTimer = setTimeout(() => {
      digestDebounceTimer = null;
      broadcastSseEvent('digests-changed', { ts: Date.now(), reason });
    }, 120);
  }

  async function triggerReminder({ force = false } = {}) {
    const { reminder } = loadBoardConfig(config.configPath);
    const now = new Date();
    if (!force && !reminder.enabled) {
      return { ok: true, sent: false, reason: 'disabled', taskCount: 0 };
    }
    if (!force && !isWithinActiveHours(reminder, now)) {
      return { ok: true, sent: false, reason: 'outside-active-hours', taskCount: 0 };
    }

    const { tasks } = loadAllTasks(config.tasksDir);
    const payload = buildReminderPayload(tasks, reminder);

    if (payload.taskCount === 0) {
      if (!force && reminder.enabled) {
        scheduleNextReminder(now.getTime());
      }
      return {
        ok: true,
        sent: false,
        reason: 'no-matching-tasks',
        ...payload,
      };
    }

    const notifyRes = await notifier({
      title: payload.title,
      subtitle: payload.subtitle,
      body: payload.body,
      sound: reminder.sound,
    });

    const sentAt = now.getTime();
    reminderState.lastSentAt = sentAt;
    reminderState.lastError = notifyRes && notifyRes.ok ? null : (notifyRes && notifyRes.error) || null;
    if (reminder.enabled) {
      scheduleNextReminder(sentAt);
    }

    broadcastSseEvent('reminder', {
      ts: sentAt,
      force,
      title: payload.title,
      subtitle: payload.subtitle,
      body: payload.body,
      taskCount: payload.taskCount,
      tasks: payload.tasks,
      nextReminderAt: reminderState.nextReminderAt,
    });

    return {
      ok: true,
      sent: true,
      desktopNotified: Boolean(notifyRes && notifyRes.ok),
      desktopError: notifyRes && !notifyRes.ok ? notifyRes.error : null,
      sentAt,
      nextReminderAt: reminderState.nextReminderAt,
      ...payload,
    };
  }

  function startReminderLoop() {
    scheduleNextReminder(Date.now());
    if (!config.enableReminderTimer) return;
    reminderIntervalHandle = setInterval(() => {
      const { reminder } = loadBoardConfig(config.configPath);
      if (!reminder.enabled) {
        reminderState.nextReminderAt = null;
        return;
      }
      const nowMs = Date.now();
      if (!reminderState.nextReminderAt) {
        scheduleNextReminder(nowMs);
        return;
      }
      if (nowMs >= reminderState.nextReminderAt) {
        triggerReminder({ force: false }).catch(() => {
          // Avoid unhandled timer rejection
        });
      }
    }, 60 * 1000);
    reminderIntervalHandle.unref();
  }

  function startDirWatcher(dir, onChange) {
    fs.mkdirSync(dir, { recursive: true });
    const handle = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (filename) {
        const name = String(filename);
        if (name.startsWith('.') || !name.endsWith('.md')) return;
      }
      onChange();
    });
    handle.on('error', () => {
      // Ignore transient watcher errors
    });
    return handle;
  }

  function startWatcher() {
    try {
      watcher = startDirWatcher(config.tasksDir, () => broadcastTasksChanged('watch'));
    } catch {
      watcher = null;
    }
    try {
      digestWatcher = startDirWatcher(config.dailyDir, () => broadcastDigestsChanged('watch'));
    } catch {
      digestWatcher = null;
    }
  }

  const heartbeatInterval = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000);
  heartbeatInterval.unref();

  function isAllowedHost(hostHeader) {
    if (!hostHeader) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return (
      normalized === `localhost:${boundPort}` ||
      normalized === `127.0.0.1:${boundPort}` ||
      normalized === `[::1]:${boundPort}` ||
      normalized === 'localhost' ||
      normalized === '127.0.0.1' ||
      normalized === '[::1]' ||
      normalized === 'task-registry' ||
      normalized === 'task-registry:80'
    );
  }

  function isAllowedOrigin(req) {
    const allowedOrigins = new Set([
      `http://localhost:${boundPort}`,
      `http://127.0.0.1:${boundPort}`,
      'http://localhost',
      'http://127.0.0.1',
      'http://task-registry',
    ]);
    const origin = req.headers.origin;
    if (origin) {
      return allowedOrigins.has(origin.trim().toLowerCase());
    }
    const referer = req.headers.referer;
    if (referer) {
      try {
        const parsed = new URL(referer);
        return allowedOrigins.has(parsed.origin.toLowerCase());
      } catch {
        return false;
      }
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden host header' });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;

      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) && !isAllowedOrigin(req)) {
        sendJson(res, 403, { error: 'Forbidden cross-origin request' });
        return;
      }

      // Serve UI
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(config.indexHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          tasksDir: config.tasksDir,
          trashDir: config.trashDir,
          vaultName: config.vaultName,
          statuses: VALID_STATUSES,
        });
        return;
      }

      // SSE endpoint
      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // GET /api/config
      if (method === 'GET' && pathname === '/api/config') {
        const boardConfig = loadBoardConfig(config.configPath);
        sendJson(res, 200, {
          ...boardConfig,
          reminderStatus: { ...reminderState },
        });
        return;
      }

      // PUT /api/config
      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        if (
          body.apps === undefined &&
          body.reminder === undefined &&
          body.columnOrder === undefined
        ) {
          sendJson(res, 400, {
            error: 'Provide apps, reminder, and/or columnOrder to update config',
          });
          return;
        }
        if (body.apps !== undefined && !Array.isArray(body.apps)) {
          sendJson(res, 400, { error: 'apps must be an array of app names' });
          return;
        }
        if (
          body.reminder !== undefined &&
          (!body.reminder || typeof body.reminder !== 'object' || Array.isArray(body.reminder))
        ) {
          sendJson(res, 400, { error: 'reminder must be an object' });
          return;
        }
        if (
          body.columnOrder !== undefined &&
          (!body.columnOrder ||
            typeof body.columnOrder !== 'object' ||
            Array.isArray(body.columnOrder))
        ) {
          sendJson(res, 400, { error: 'columnOrder must be an object' });
          return;
        }
        const saved = saveBoardConfig(config.configPath, {
          apps: body.apps,
          reminder: body.reminder,
          columnOrder: body.columnOrder,
        });
        if (body.reminder !== undefined) {
          scheduleNextReminder(Date.now());
        }
        broadcastTasksChanged('config');
        sendJson(res, 200, {
          ...saved,
          reminderStatus: { ...reminderState },
        });
        return;
      }

      // POST /api/reminders/test
      if (method === 'POST' && pathname === '/api/reminders/test') {
        const result = await triggerReminder({ force: true });
        sendJson(res, 200, result);
        return;
      }

      // POST /api/digests/run
      if (method === 'POST' && pathname === '/api/digests/run') {
        const boardConfig = loadBoardConfig(config.configPath);
        const result = runDailyDigest({
          tasksDir: config.tasksDir,
          dailyDir: config.dailyDir,
          digestConfig: boardConfig.dailyDigest,
        });
        if (result.created) broadcastDigestsChanged('run');
        sendJson(res, 200, result);
        return;
      }

      // GET /api/digests?month=YYYY-MM
      if (method === 'GET' && pathname === '/api/digests') {
        const month = url.searchParams.get('month') || '';
        if (!isValidDigestMonth(month)) {
          sendJson(res, 400, { error: 'month must be YYYY-MM' });
          return;
        }
        sendJson(res, 200, {
          month,
          dates: listDigestDates(config.dailyDir, month),
        });
        return;
      }

      // GET /api/digests/YYYY-MM-DD
      const digestMatch = /^\/api\/digests\/([^/]+)$/.exec(pathname);
      if (digestMatch && method === 'GET') {
        const date = decodeURIComponent(digestMatch[1]);
        if (!isValidDigestDate(date)) {
          sendJson(res, 400, { error: 'date must be YYYY-MM-DD' });
          return;
        }
        const filePath = digestFilePath(config.dailyDir, date);
        if (!filePath || !fs.existsSync(filePath)) {
          sendJson(res, 404, { error: 'Digest not found' });
          return;
        }
        const digest = parseDigestMarkdown(fs.readFileSync(filePath, 'utf8'));
        sendJson(res, 200, { digest });
        return;
      }

      if (method === 'POST' && pathname === '/api/chat') {
        await handleChatSend(req, res, chat);
        return;
      }

      if (method === 'POST' && pathname === '/api/chat/reset') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await chat.reset(body.agentId));
        return;
      }

      if (method === 'POST' && pathname === '/api/chat/cancel') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await chat.cancel(body.agentId));
        return;
      }

      const chatMatch = /^\/api\/chat\/([^/]+)$/.exec(pathname);
      if (chatMatch) {
        const agentId = decodeURIComponent(chatMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, chat.get(agentId));
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await chat.rename(agentId, body.title));
          return;
        }
      }

      // GET /api/tasks
      if (method === 'GET' && pathname === '/api/tasks') {
        const boardConfig = loadBoardConfig(config.configPath);
        const data = loadAllTasks(config.tasksDir, boardConfig.columnOrder);
        sendJson(res, 200, {
          ...data,
          configuredApps: boardConfig.apps,
          columnOrder: boardConfig.columnOrder,
          reminder: boardConfig.reminder,
          reminderStatus: { ...reminderState },
          vaultName: config.vaultName,
          tasksDir: config.tasksDir,
        });
        return;
      }

      // POST /api/tasks
      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody(req);
        const title = String(body.title || '').trim();
        if (!title) {
          sendJson(res, 400, { error: 'Title is required' });
          return;
        }
        if (body.status !== undefined && !VALID_STATUSES.includes(String(body.status))) {
          sendJson(res, 400, {
            error: `Invalid status. Expected one of: ${VALID_STATUSES.join(', ')}`,
          });
          return;
        }

        const desiredSlug = body.slug ? slugify(body.slug) : slugify(title);
        const slug = pickUniqueSlug(config.tasksDir, desiredSlug);
        const filePath = resolveTaskPath(config.tasksDir, slug);
        if (!filePath) {
          sendJson(res, 400, { error: 'Invalid slug' });
          return;
        }

        const markdown = serializeNewTask({ ...body, title });
        atomicWriteFile(filePath, markdown);
        const stat = fs.statSync(filePath);
        const createdTask = stripInternalMeta(parseTaskMarkdown(slug, markdown, stat.mtimeMs));
        broadcastTasksChanged('create');
        sendJson(res, 201, { task: createdTask });
        return;
      }

      // /api/tasks/:slug
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        const slug = decodeURIComponent(taskMatch[1]);
        const filePath = resolveTaskPath(config.tasksDir, slug);
        if (!filePath) {
          sendJson(res, 400, { error: 'Invalid task slug' });
          return;
        }

        if (method === 'GET') {
          if (!fs.existsSync(filePath)) {
            sendJson(res, 404, { error: 'Task not found' });
            return;
          }
          const stat = fs.statSync(filePath);
          const raw = fs.readFileSync(filePath, 'utf8');
          const task = stripInternalMeta(parseTaskMarkdown(slug, raw, stat.mtimeMs));
          sendJson(res, 200, { task });
          return;
        }

        if (method === 'PATCH') {
          if (!fs.existsSync(filePath)) {
            sendJson(res, 404, { error: 'Task not found' });
            return;
          }
          const body = await readJsonBody(req);
          if (body.status !== undefined && !VALID_STATUSES.includes(String(body.status))) {
            sendJson(res, 400, {
              error: `Invalid status. Expected one of: ${VALID_STATUSES.join(', ')}`,
            });
            return;
          }
          const existingRaw = fs.readFileSync(filePath, 'utf8');
          const updatedMarkdown = patchTaskMarkdown(slug, existingRaw, body);
          atomicWriteFile(filePath, updatedMarkdown);
          const stat = fs.statSync(filePath);
          const updatedTask = stripInternalMeta(
            parseTaskMarkdown(slug, updatedMarkdown, stat.mtimeMs)
          );
          broadcastTasksChanged('update');
          sendJson(res, 200, { task: updatedTask });
          return;
        }

        if (method === 'DELETE') {
          if (!fs.existsSync(filePath)) {
            sendJson(res, 404, { error: 'Task not found' });
            return;
          }
          const trashedTo = moveToTrash(filePath, config.trashDir, slug);
          broadcastTasksChanged('delete');
          sendJson(res, 200, { ok: true, slug, trashedTo });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const statusCode = err && err.statusCode ? err.statusCode : 500;
      sendJson(res, statusCode, {
        error: err && err.message ? err.message : 'Internal server error',
      });
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
        startWatcher();
        startReminderLoop();
        resolve({ host: config.host, port: boundPort });
      });
    });
  }

  function close() {
    clearInterval(heartbeatInterval);
    if (reminderIntervalHandle) {
      clearInterval(reminderIntervalHandle);
      reminderIntervalHandle = null;
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    if (digestDebounceTimer) clearTimeout(digestDebounceTimer);
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    if (digestWatcher) {
      digestWatcher.close();
      digestWatcher = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    return chat.dispose().then(
      () => new Promise((resolve) => server.close(() => resolve()))
    );
  }

  return { server, start, close };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const instance = createTaskBoardServer();
  instance
    .start()
    .then(({ host, port }) => {
      console.log(`Task Registry Board running at http://${host}:${port}`);
      console.log(`Watching tasks in ${DEFAULT_CONFIG.tasksDir}`);
      console.log(`Watching daily notes in ${DEFAULT_CONFIG.dailyDir}`);
    })
    .catch((err) => {
      console.error('Failed to start Task Registry Board:', err);
      process.exit(1);
    });

  const shutdown = () => {
    instance.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
