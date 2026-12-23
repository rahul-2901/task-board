export const VALID_STATUSES = [
  'todo',
  'in-progress',
  'needs-attention',
  'done',
];

export const VALID_DONE_STATES = [
  'released',
  'merged',
  'unreleased',
  'yet to be merged',
];

const KNOWN_KEYS = new Set([
  'title',
  'status',
  'attention',
  'bnpl',
  'apps_enabled',
  'apps',
  'next_step',
  'workspace',
  'branch',
  'release_target',
  'ticket',
  'tickets',
  'done_states',
  'tags',
  'created',
  'updated',
]);

export function localDateString(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function slugify(input) {
  const base = String(input || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return base || 'task';
}

export function isValidSlug(slug) {
  return (
    typeof slug === 'string' &&
    slug.length > 0 &&
    slug.length <= 160 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug) &&
    !slug.includes('..')
  );
}

/**
 * Splits raw markdown into { hasFrontmatter, frontmatterRaw, body, eol }.
 */
function splitFrontmatter(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalized = raw.replace(/\r\n/g, '\n');

  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { hasFrontmatter: false, frontmatterRaw: '', body: normalized, eol };
  }

  const lines = normalized.split('\n');
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---' || lines[i] === '...') {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return { hasFrontmatter: false, frontmatterRaw: '', body: normalized, eol };
  }

  const frontmatterRaw = lines.slice(1, endIdx).join('\n');
  const body = lines.slice(endIdx + 1).join('\n').replace(/^\n+/, '');
  return { hasFrontmatter: true, frontmatterRaw, body, eol };
}

function unquoteYamlString(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseFlowArray(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let current = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      current += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          current += "''";
          i++;
          continue;
        }
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteYamlString(current);
      if (val !== '') items.push(val);
      current = '';
      continue;
    }
    current += ch;
  }

  const last = unquoteYamlString(current);
  if (last !== '') items.push(last);
  return items;
}

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('[') && s.endsWith(']')) {
    return parseFlowArray(s);
  }
  return unquoteYamlString(s);
}

/**
 * Parses YAML frontmatter into:
 * - values: map of parsed known/top-level values
 * - extraEntries: array of { key, rawLines } for unknown top-level keys (preserved verbatim)
 */
function parseFrontmatterEntries(frontmatterRaw) {
  const values = {};
  const extraEntries = [];
  if (!frontmatterRaw.trim()) {
    return { values, extraEntries };
  }

  const lines = frontmatterRaw.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }

    const match = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    if (!match) {
      extraEntries.push({ key: null, rawLines: [line] });
      i++;
      continue;
    }

    const key = match[1];
    const rest = match[2];
    const entryLines = [line];
    i++;

    while (i < lines.length) {
      const next = lines[i];
      if (next === '') {
        let j = i + 1;
        while (j < lines.length && lines[j] === '') j++;
        if (j < lines.length && (/^\s+/.test(lines[j]) || /^\s*-\s*/.test(lines[j]))) {
          entryLines.push(next);
          i++;
          continue;
        }
        break;
      }
      if (/^[A-Za-z0-9_-]+\s*:/.test(next) && !/^\s/.test(next)) {
        break;
      }
      if (/^\s+/.test(next) || /^\s*-\s/.test(next) || /^\s*-\s*$/.test(next)) {
        entryLines.push(next);
        i++;
      } else {
        break;
      }
    }

    if (!KNOWN_KEYS.has(key)) {
      extraEntries.push({ key, rawLines: entryLines });
      continue;
    }

    const trimmedRest = rest.trim();

    if (/^[|>][+-]?$/.test(trimmedRest)) {
      const folded = trimmedRest.startsWith('>');
      const contentLines = entryLines.slice(1);
      const nonEmpty = contentLines.filter((l) => l.trim() !== '');
      const indent = nonEmpty.length
        ? Math.min(...nonEmpty.map((l) => l.match(/^(\s*)/)[1].length))
        : 0;
      const stripped = contentLines.map((l) => l.slice(indent));
      values[key] = folded
        ? stripped.join('\n').replace(/([^\n])\n([^\n])/g, '$1 $2').trim()
        : stripped.join('\n').trim();
      continue;
    }

    if (key === 'tickets' && (trimmedRest === '' || trimmedRest === '{}') && entryLines.length === 1) {
      values[key] = {};
      continue;
    }

    if (trimmedRest === '' && entryLines.length > 1) {
      if (key === 'tickets') {
        const map = {};
        const listItems = [];
        let sawMap = false;
        for (const sub of entryLines.slice(1)) {
          const mapMatch = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(sub);
          if (mapMatch) {
            sawMap = true;
            const url = unquoteYamlString(mapMatch[2].trim());
            if (mapMatch[1] && url) map[mapMatch[1]] = url;
            continue;
          }
          const itemMatch = /^\s*-\s+(.*)$/.exec(sub);
          if (itemMatch) {
            const val = unquoteYamlString(itemMatch[1]);
            if (val !== '') listItems.push(val);
          }
        }
        values[key] = sawMap ? map : listItems;
        continue;
      }

      const listItems = [];
      for (const sub of entryLines.slice(1)) {
        const itemMatch = /^\s*-\s+(.*)$/.exec(sub);
        if (itemMatch) {
          const val = unquoteYamlString(itemMatch[1]);
          if (val !== '') listItems.push(val);
        }
      }
      values[key] = listItems;
      continue;
    }

    values[key] = parseYamlScalar(trimmedRest);
  }

  return { values, extraEntries };
}

function normalizeStringList(rawList, stripHash = false) {
  const clean = (item) => {
    const s = String(item).trim();
    return stripHash ? s.replace(/^#/, '') : s;
  };
  if (Array.isArray(rawList)) {
    return Array.from(new Set(rawList.map(clean).filter(Boolean)));
  }
  if (typeof rawList === 'string' && rawList.trim()) {
    return Array.from(new Set(rawList.split(',').map(clean).filter(Boolean)));
  }
  return [];
}

function normalizeTags(rawTags) {
  return normalizeStringList(rawTags, true);
}

function normalizeApps(rawApps) {
  return normalizeStringList(rawApps, false);
}

export function normalizeTickets(rawTickets, legacyTicket = '') {
  const tickets = {};
  const add = (key, value) => {
    const scope = String(key || '').trim();
    const url = String(value ?? '').trim();
    if (!scope || !url) return;
    tickets[scope] = url;
  };

  if (rawTickets && typeof rawTickets === 'object' && !Array.isArray(rawTickets)) {
    for (const [key, value] of Object.entries(rawTickets)) {
      add(key, value);
    }
  } else if (Array.isArray(rawTickets)) {
    rawTickets.forEach((item, index) => {
      const text = String(item ?? '').trim();
      if (!text) return;
      const labeled = /^([A-Za-z0-9_-]+)\s*[:=]\s*(\S+)$/.exec(text);
      if (labeled) {
        add(labeled[1], labeled[2]);
      } else {
        add(index === 0 ? 'ticket' : `ticket-${index + 1}`, text);
      }
    });
  } else if (typeof rawTickets === 'string' && rawTickets.trim()) {
    add('ticket', rawTickets);
  }

  const legacy = String(legacyTicket ?? '').trim();
  if (legacy && !Object.values(tickets).includes(legacy) && !tickets.ticket) {
    tickets.ticket = legacy;
  }
  return tickets;
}

export function primaryTicketUrl(tickets, legacyTicket = '') {
  const normalized = normalizeTickets(tickets, legacyTicket);
  if (normalized.BNPLApp) return normalized.BNPLApp;
  const labeled = Object.entries(normalized).find(([key]) => key !== 'ticket');
  if (labeled) return labeled[1];
  return normalized.ticket || String(legacyTicket ?? '').trim();
}

function ticketsForWrite(task) {
  return normalizeTickets(task.tickets, task.ticket);
}

function normalizeDoneStates(rawDoneStates) {
  const normalized = normalizeStringList(rawDoneStates, false).map((state) =>
    state.toLowerCase()
  );
  const allowed = new Set(VALID_DONE_STATES);
  return Array.from(new Set(normalized.filter((state) => allowed.has(state))));
}

function legacyDoneStatesForStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'released') return ['released', 'merged'];
  if (s === 'unreleased') return ['unreleased', 'merged'];
  return [];
}

function normalizeStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'released' || s === 'unreleased') return 'done';
  return VALID_STATUSES.includes(s) ? s : 'todo';
}

function normalizeBoolean(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return Boolean(val);
}

/**
 * Finds the start/end line indices of a level-2 markdown section (`## Heading`).
 */
function findSectionRange(lines, headingName) {
  const target = headingName.toLowerCase();
  let start = -1;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      if (start !== -1) {
        return { headingLine: start, contentStart: start + 1, contentEnd: i };
      }
      if (match[1].toLowerCase() === target) {
        start = i;
      }
    }
  }

  if (start !== -1) {
    return { headingLine: start, contentStart: start + 1, contentEnd: lines.length };
  }
  return null;
}

function extractSectionText(body, headingName) {
  const lines = body.split('\n');
  const range = findSectionRange(lines, headingName);
  if (!range) return '';
  return lines.slice(range.contentStart, range.contentEnd).join('\n').trim();
}

export function parseSubItemsSection(sectionText) {
  if (!sectionText.trim()) return [];
  const items = [];
  for (const rawLine of sectionText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const checkboxMatch = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (checkboxMatch) {
      const done = checkboxMatch[1].toLowerCase() === 'x';
      const text = checkboxMatch[2].trim();
      if (text) items.push({ text, done });
      continue;
    }
    const bulletMatch = /^[-*]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text) items.push({ text, done: false });
      continue;
    }
    items.push({ text: line, done: false });
  }
  return items;
}

export function normalizeSubItemsInput(subItemsInput) {
  if (!Array.isArray(subItemsInput)) return [];
  const items = [];
  for (const item of subItemsInput) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) items.push({ text, done: false });
      continue;
    }
    if (item && typeof item === 'object') {
      const text = String(item.text || '').trim().replace(/\r?\n/g, ' ');
      if (!text) continue;
      items.push({ text, done: Boolean(item.done) });
    }
  }
  return items;
}

function formatSubItemsSection(subItems) {
  if (!subItems || subItems.length === 0) return '';
  return subItems
    .map((item) => `- [${item.done ? 'x' : ' '}] ${item.text}`)
    .join('\n');
}

export function parseFilesSection(sectionText) {
  if (!sectionText.trim()) return [];
  const files = [];
  for (const rawLine of sectionText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const cleaned = line.replace(/^[-*]\s+/, '').trim();
    if (!cleaned) continue;

    const mdLink = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(cleaned);
    if (mdLink) {
      const label = mdLink[1].trim();
      const url = mdLink[2].trim();
      const filePath = url.startsWith('cursor://file')
        ? decodeURIComponent(url.slice('cursor://file'.length))
        : url;
      files.push({ label, url, path: filePath });
      continue;
    }

    if (cleaned.startsWith('cursor://file')) {
      const filePath = decodeURIComponent(cleaned.slice('cursor://file'.length));
      const label = filePath.split('/').filter(Boolean).pop() || filePath;
      files.push({ label, url: cleaned, path: filePath });
      continue;
    }

    if (cleaned.startsWith('/')) {
      const label = cleaned.split('/').filter(Boolean).pop() || cleaned;
      const url = `cursor://file${encodeURI(cleaned)}`;
      files.push({ label, url, path: cleaned });
      continue;
    }

    files.push({ label: cleaned, url: cleaned, path: cleaned });
  }
  return files;
}

export function normalizeFilesInput(filesInput) {
  if (!Array.isArray(filesInput)) return [];
  const result = [];
  for (const item of filesInput) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('cursor://file')) {
        const filePath = decodeURIComponent(trimmed.slice('cursor://file'.length));
        const label = filePath.split('/').filter(Boolean).pop() || filePath;
        result.push({ label, url: trimmed, path: filePath });
      } else if (trimmed.startsWith('/')) {
        const label = trimmed.split('/').filter(Boolean).pop() || trimmed;
        result.push({ label, url: `cursor://file${encodeURI(trimmed)}`, path: trimmed });
      } else {
        result.push({ label: trimmed, url: trimmed, path: trimmed });
      }
      continue;
    }
    if (item && typeof item === 'object') {
      const rawPath = String(item.path || '').trim();
      const rawUrl = String(item.url || '').trim();
      let url = rawUrl;
      let filePath = rawPath;

      if (!url && filePath) {
        url = filePath.startsWith('/')
          ? `cursor://file${encodeURI(filePath)}`
          : filePath;
      }
      if (!filePath && url) {
        filePath = url.startsWith('cursor://file')
          ? decodeURIComponent(url.slice('cursor://file'.length))
          : url;
      }
      if (!url && !filePath) continue;

      const label =
        String(item.label || '').trim() ||
        filePath.split('/').filter(Boolean).pop() ||
        url;
      result.push({ label, url, path: filePath });
    }
  }
  return result;
}

function formatFilesSection(files) {
  if (!files || files.length === 0) return '';
  return files.map((f) => `- [${f.label}](${f.url})`).join('\n');
}

/**
 * Surgically updates or inserts a `## Heading` section in a markdown body
 * without disturbing any other sections or content.
 */
function upsertSection(body, headingName, newContent) {
  const trimmedContent = String(newContent || '').trim();
  const lines = body ? body.split('\n') : [];
  const range = findSectionRange(lines, headingName);

  if (range) {
    const before = lines.slice(0, range.headingLine);
    const after = lines.slice(range.contentEnd);

    if (!trimmedContent) {
      return [...before, ...after].join('\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    const replacement = [`## ${headingName}`, trimmedContent, ''];
    return [...before, ...replacement, ...after]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  if (!trimmedContent) {
    return body.trim();
  }

  const block = `## ${headingName}\n${trimmedContent}`;
  if (!body.trim()) {
    return block;
  }

  if (headingName.toLowerCase() === 'summary') {
    return `${block}\n\n${body.trim()}`;
  }

  return `${body.trim()}\n\n${block}`;
}

function formatYamlString(value) {
  const s = String(value ?? '');
  if (s === '') return '""';
  const needsQuotes =
    /^[\s]|[\s]$/.test(s) ||
    /^-(\s|$)/.test(s) ||
    /^(true|false|null|~|\d+(\.\d+)?)$/i.test(s) ||
    /[:#\[\]{}&*!|>'"%@`,?]/.test(s) ||
    s.includes('\n');
  if (needsQuotes) {
    return JSON.stringify(s);
  }
  return s;
}

function pushYamlList(lines, key, list) {
  if (!list || list.length === 0) {
    lines.push(`${key}: []`);
  } else {
    lines.push(`${key}:`);
    for (const item of list) {
      lines.push(`  - ${formatYamlString(item)}`);
    }
  }
}

function pushYamlMap(lines, key, map) {
  const entries = Object.entries(map || {}).filter(([, value]) => String(value || '').trim());
  if (entries.length === 0) {
    lines.push(`${key}: {}`);
    return;
  }
  lines.push(`${key}:`);
  for (const [entryKey, value] of entries) {
    lines.push(`  ${entryKey}: ${formatYamlString(value)}`);
  }
}

function labeledTickets(tickets) {
  return Object.fromEntries(
    Object.entries(tickets || {}).filter(([key, value]) => key !== 'ticket' && String(value || '').trim())
  );
}

function serializeFrontmatter(task, extraEntries = []) {
  const lines = ['---'];
  lines.push(`title: ${formatYamlString(task.title)}`);
  lines.push(`status: ${normalizeStatus(task.status)}`);
  lines.push(`attention: ${task.attention ? 'true' : 'false'}`);
  lines.push(`bnpl: ${task.bnpl ? 'true' : 'false'}`);
  lines.push(`apps_enabled: ${task.apps_enabled ? 'true' : 'false'}`);
  pushYamlList(lines, 'apps', normalizeApps(task.apps));
  lines.push(`next_step: ${formatYamlString(task.next_step ?? '')}`);
  lines.push(`workspace: ${formatYamlString(task.workspace ?? '')}`);
  lines.push(`branch: ${formatYamlString(task.branch ?? '')}`);
  lines.push(`release_target: ${formatYamlString(task.release_target ?? '')}`);
  const tickets = ticketsForWrite(task);
  lines.push(`ticket: ${formatYamlString(primaryTicketUrl(tickets, task.ticket))}`);
  if (Object.keys(labeledTickets(tickets)).length > 0) {
    pushYamlMap(lines, 'tickets', tickets);
  }
  pushYamlList(lines, 'done_states', normalizeDoneStates(task.done_states));
  pushYamlList(lines, 'tags', normalizeTags(task.tags));
  lines.push(`created: ${formatYamlString(task.created || localDateString())}`);
  lines.push(`updated: ${formatYamlString(task.updated || localDateString())}`);

  for (const extra of extraEntries) {
    lines.push(...extra.rawLines);
  }

  lines.push('---');
  return lines.join('\n');
}

export function parseTaskMarkdown(slug, raw, mtimeMs = 0) {
  const { frontmatterRaw, body, eol } = splitFrontmatter(raw);
  const { values, extraEntries } = parseFrontmatterEntries(frontmatterRaw);

  const summary = extractSectionText(body, 'Summary');
  const subItemsText = extractSectionText(body, 'Sub-items');
  const filesText = extractSectionText(body, 'Files');
  const legacyNextStep = extractSectionText(body, 'Next Step');

  const title =
    typeof values.title === 'string' && values.title.trim()
      ? values.title.trim()
      : slug.replace(/[-_]+/g, ' ');

  const nextStep =
    values.next_step !== undefined && values.next_step !== ''
      ? String(values.next_step)
      : legacyNextStep;

  const created =
    values.created ? String(values.created).trim() : localDateString();
  const updated =
    values.updated ? String(values.updated).trim() : created;
  const doneStates = normalizeDoneStates(values.done_states);
  const legacyDoneStates = legacyDoneStatesForStatus(values.status);
  const effectiveDoneStates =
    doneStates.length > 0 ? doneStates : legacyDoneStates;

  const apps = normalizeApps(values.apps);
  const appsEnabled =
    values.apps_enabled !== undefined
      ? normalizeBoolean(values.apps_enabled)
      : apps.length > 0;

  return {
    slug,
    title,
    status: normalizeStatus(values.status),
    attention: normalizeBoolean(values.attention),
    bnpl: normalizeBoolean(values.bnpl),
    apps_enabled: appsEnabled,
    apps,
    next_step: nextStep,
    workspace: values.workspace ? String(values.workspace) : '',
    branch: values.branch ? String(values.branch) : '',
    release_target: values.release_target ? String(values.release_target) : '',
    ticket: primaryTicketUrl(values.tickets, values.ticket),
    tickets: normalizeTickets(values.tickets, values.ticket),
    done_states: effectiveDoneStates,
    tags: normalizeTags(values.tags),
    created,
    updated,
    summary,
    sub_items: parseSubItemsSection(subItemsText),
    files: parseFilesSection(filesText),
    mtimeMs,
    _meta: {
      body,
      extraEntries,
      eol,
    },
  };
}

export function stripInternalMeta(task) {
  const { _meta, ...publicTask } = task;
  return publicTask;
}

/**
 * Serializes a brand-new task object to Markdown.
 */
export function serializeNewTask(input) {
  const today = localDateString();
  const apps = normalizeApps(input.apps);
  const appsEnabled =
    input.apps_enabled !== undefined
      ? normalizeBoolean(input.apps_enabled)
      : apps.length > 0;

  const task = {
    title: String(input.title || '').trim() || 'Untitled Task',
    status: normalizeStatus(input.status),
    attention: normalizeBoolean(input.attention),
    bnpl: normalizeBoolean(input.bnpl),
    apps_enabled: appsEnabled,
    apps,
    next_step: String(input.next_step ?? '').trim(),
    workspace: String(input.workspace ?? '').trim(),
    branch: String(input.branch ?? '').trim(),
    release_target: String(input.release_target ?? '').trim(),
    ticket: primaryTicketUrl(input.tickets, input.ticket),
    tickets: normalizeTickets(input.tickets, input.ticket),
    done_states: normalizeDoneStates(input.done_states),
    tags: normalizeTags(input.tags),
    created: String(input.created || today).trim(),
    updated: String(input.updated || today).trim(),
  };

  let body = '';
  const summary = String(input.summary ?? '').trim();
  const subItems = normalizeSubItemsInput(input.sub_items);
  const files = normalizeFilesInput(input.files);

  if (summary) {
    body = upsertSection(body, 'Summary', summary);
  }
  if (subItems.length > 0) {
    body = upsertSection(body, 'Sub-items', formatSubItemsSection(subItems));
  }
  if (files.length > 0) {
    body = upsertSection(body, 'Files', formatFilesSection(files));
  }

  const fm = serializeFrontmatter(task, []);
  return body ? `${fm}\n\n${body}\n` : `${fm}\n`;
}

/**
 * Applies a partial patch onto an existing parsed markdown file,
 * preserving unknown frontmatter keys and untouched body content verbatim.
 */
export function patchTaskMarkdown(slug, existingRaw, patch) {
  const parsed = parseTaskMarkdown(slug, existingRaw);
  const { body: originalBody, extraEntries, eol } = parsed._meta;

  const nextApps = patch.apps !== undefined ? normalizeApps(patch.apps) : parsed.apps;
  const nextAppsEnabled =
    patch.apps_enabled !== undefined
      ? normalizeBoolean(patch.apps_enabled)
      : parsed.apps_enabled;
  const nextTickets =
    patch.tickets !== undefined
      ? normalizeTickets(patch.tickets, patch.ticket !== undefined ? patch.ticket : '')
      : patch.ticket !== undefined
        ? normalizeTickets(
            {
              ...parsed.tickets,
              ticket: String(patch.ticket).trim(),
            },
            ''
          )
        : parsed.tickets;

  const updatedTask = {
    title: patch.title !== undefined ? String(patch.title).trim() || parsed.title : parsed.title,
    status: patch.status !== undefined ? normalizeStatus(patch.status) : parsed.status,
    attention: patch.attention !== undefined ? normalizeBoolean(patch.attention) : parsed.attention,
    bnpl: patch.bnpl !== undefined ? normalizeBoolean(patch.bnpl) : parsed.bnpl,
    apps_enabled: nextAppsEnabled,
    apps: nextApps,
    next_step: patch.next_step !== undefined ? String(patch.next_step).trim() : parsed.next_step,
    workspace: patch.workspace !== undefined ? String(patch.workspace).trim() : parsed.workspace,
    branch: patch.branch !== undefined ? String(patch.branch).trim() : parsed.branch,
    release_target:
      patch.release_target !== undefined
        ? String(patch.release_target).trim()
        : parsed.release_target,
    tickets: nextTickets,
    ticket: primaryTicketUrl(nextTickets),
    done_states:
      patch.done_states !== undefined
        ? normalizeDoneStates(patch.done_states)
        : parsed.done_states,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : parsed.tags,
    created: parsed.created,
    updated: patch.updated !== undefined ? String(patch.updated).trim() : localDateString(),
  };

  let nextBody = originalBody;
  const bodyChanged =
    patch.summary !== undefined ||
    patch.sub_items !== undefined ||
    patch.files !== undefined;

  if (patch.summary !== undefined) {
    nextBody = upsertSection(nextBody, 'Summary', String(patch.summary ?? ''));
  }
  if (patch.sub_items !== undefined) {
    const normalizedSubItems = normalizeSubItemsInput(patch.sub_items);
    nextBody = upsertSection(nextBody, 'Sub-items', formatSubItemsSection(normalizedSubItems));
  }
  if (patch.files !== undefined) {
    const normalizedFiles = normalizeFilesInput(patch.files);
    nextBody = upsertSection(nextBody, 'Files', formatFilesSection(normalizedFiles));
  }

  const fm = serializeFrontmatter(updatedTask, extraEntries);
  const finalBody = bodyChanged ? nextBody : originalBody.replace(/\n+$/, '');
  const combined = finalBody ? `${fm}\n\n${finalBody}\n` : `${fm}\n`;

  return eol === '\r\n' ? combined.replace(/\n/g, '\r\n') : combined;
}
