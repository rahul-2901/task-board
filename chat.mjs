import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTasksFileSystem, findTaskPath } from './tasks-fs.mjs';

export const CHAT_TOOLS = ['read', 'edit', 'grep', 'glob', 'ls'];

export const CHAT_PROMPT = [
  'You are the task registry assistant.',
  'You can read and edit markdown task notes in this workspace only.',
  'Edit a task note only when the user asks you to change a task.',
  'Follow the YAML frontmatter the board already uses: title, status (todo, in-progress, needs-attention, done), attention, bnpl, apps_enabled, apps, next_step, workspace, branch, release_target, ticket, tickets, tags, created, updated, and done_states when status is done (released, merged, unreleased, yet to be merged).',
  'ticket is the first ticket URL. tickets is a YAML map of merge tickets keyed by BNPLApp and app names such as MB, TB, Gritzo, HK, and HKVital. Keep an older single ticket URL when tickets is absent.',
  'Preserve unknown frontmatter keys and extra markdown sections.',
  'Do not create, edit, or delete daily updates, board configuration, reminders, or any file that is not one of these task notes.',
  'Do not delete task notes.',
].join(' ');

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const TITLE_LIMIT = 120;
const AUTO_TITLE_LIMIT = 60;

export function defaultChatStateDir() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'task-registry-board', 'agents');
}

export function defaultChatTitle(message) {
  const line = String(message || '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) || 'New chat';
  if (line.length <= AUTO_TITLE_LIMIT) return line;
  return line.slice(0, AUTO_TITLE_LIMIT - 1).trimEnd() + '…';
}

export function createChatService({
  tasksDir,
  stateDir,
  createAgent,
  model = process.env.CURSOR_CHAT_MODEL || 'composer-2.5',
} = {}) {
  if (!tasksDir) throw new Error('tasksDir is required');
  if (!stateDir) throw new Error('stateDir is required');

  const titlesPath = path.join(stateDir, 'titles.json');
  const live = new Map();
  const runs = new Map();
  const busy = new Set();
  let store = null;
  let fileChain = Promise.resolve();

  function enqueue(fn) {
    const run = fileChain.then(fn, fn);
    fileChain = run.then(() => {}, () => {});
    return run;
  }

  function readCatalog() {
    try {
      const parsed = JSON.parse(fs.readFileSync(titlesPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.agents) return { version: 1, agents: {} };
      return { version: 1, agents: parsed.agents };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { version: 1, agents: {} };
      throw err;
    }
  }

  function writeCatalog(catalog) {
    fs.mkdirSync(stateDir, { recursive: true });
    const tmpPath = path.join(stateDir, `.titles-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, titlesPath);
  }

  function readRecord(agentId) {
    const catalog = readCatalog();
    return catalog.agents[agentId] || null;
  }

  async function saveRecord(agentId, record) {
    await enqueue(async () => {
      const catalog = readCatalog();
      catalog.agents[agentId] = {
        title: record.title,
        renamed: Boolean(record.renamed),
        messages: Array.isArray(record.messages) ? record.messages : [],
      };
      writeCatalog(catalog);
    });
  }

  async function removeRecord(agentId) {
    await enqueue(async () => {
      const catalog = readCatalog();
      delete catalog.agents[agentId];
      writeCatalog(catalog);
    });
  }

  function localOptions() {
    return {
      cwd: stateDir,
      ...(store ? { store } : {}),
      fs: () => createTasksFileSystem(tasksDir),
    };
  }

  async function openAgent({ agentId, name }) {
    const factory = createAgent || defaultCreateAgent;
    const agent = await factory({
      agentId,
      name,
      tasksDir,
      stateDir,
      model,
      tools: CHAT_TOOLS,
      systemPrompt: CHAT_PROMPT,
      getStore: () => store,
      setStore: (next) => {
        store = next;
      },
    });
    if (!agent || typeof agent.send !== 'function' || !agent.agentId) {
      throw httpError(500, 'Chat agent did not start');
    }
    return agent;
  }

  async function syncName(agentId, title) {
    if (!store || typeof store.agents?.get !== 'function') return;
    try {
      const doc = await store.agents.get({ agentId });
      if (!doc) return;
      await store.agents.update({
        agent: { ...doc, name: title, updatedAt: Date.now() },
      });
    } catch (err) {
      console.error('Failed to rename chat agent:', err && err.message ? err.message : err);
    }
  }

  return {
    async send({ agentId, message, title, signal, onReady, onEvent }) {
      const text = String(message || '').trim();
      if (!text) throw httpError(400, 'Message is required');

      let id = agentId ? String(agentId) : '';
      if (id && !AGENT_ID_RE.test(id)) throw httpError(400, 'Invalid agent id');
      if (id && busy.has(id)) throw httpError(409, 'This chat is still responding');

      const existing = id ? readRecord(id) : null;
      if (id && !existing) throw httpError(404, 'Chat not found');
      if (id) busy.add(id);

      let headersSent = false;
      let renamed = Boolean(existing && existing.renamed);
      let chatTitle = existing ? existing.title : '';
      let messages = existing && Array.isArray(existing.messages) ? existing.messages.slice() : [];
      const fail = (err) => {
        if (id) busy.delete(id);
        throw err;
      };

      try {
        onReady();
        headersSent = true;
        let agent = id ? live.get(id) : null;

        if (!id) {
          const requested = typeof title === 'string' ? title.trim().slice(0, TITLE_LIMIT) : '';
          if (requested) {
            chatTitle = requested;
            renamed = true;
          } else {
            chatTitle = defaultChatTitle(text);
            renamed = false;
          }
          agent = await openAgent({ name: chatTitle });
          id = agent.agentId;
          if (!AGENT_ID_RE.test(id)) fail(httpError(500, 'Chat agent returned an invalid id'));
          busy.add(id);
          live.set(id, agent);
          await saveRecord(id, { title: chatTitle, renamed, messages });
        } else if (!agent) {
          agent = await openAgent({ agentId: id, name: chatTitle });
          live.set(id, agent);
        }

        messages.push({ role: 'user', text });
        await saveRecord(id, { title: chatTitle, renamed, messages });
        onEvent('ready', { agentId: id, title: chatTitle, renamed });

        const run = await agent.send(text);
        runs.set(id, run);
        if (signal) {
          const cancelRun = () => {
            if (typeof run.cancel === 'function' && (!run.supports || run.supports('cancel'))) {
              run.cancel().catch(() => {});
            }
          };
          if (signal.aborted) cancelRun();
          else signal.addEventListener('abort', cancelRun, { once: true });
        }

        let assistant = '';
        for await (const event of run.stream()) {
          if (!event || typeof event !== 'object') continue;
          if (event.type === 'assistant') {
            const chunk = assistantText(event);
            assistant = mergeAssistantText(assistant, chunk);
            if (assistant) onEvent('assistant', { text: assistant });
          } else if (event.type === 'tool_call' && event.status === 'completed') {
            const note = toolNote(event);
            if (note) {
              messages.push({ role: 'tool', text: note });
              onEvent('tool', { text: note });
            }
          }
        }

        const result = await run.wait();
        const status = result && result.status ? result.status : 'finished';
        if (assistant) messages.push({ role: 'assistant', text: assistant, streaming: false });
        if (status === 'error') {
          const errText = 'The agent run failed';
          messages.push({ role: 'error', text: errText });
          onEvent('error', { error: errText });
        }
        await saveRecord(id, { title: chatTitle, renamed, messages: persistedMessages(messages) });
        onEvent('done', { agentId: id, status, title: chatTitle, renamed });
        return { agentId: id, status, title: chatTitle };
      } catch (err) {
        if (!headersSent) fail(err);
        const messageText = err && err.message ? err.message : 'Chat failed';
        if (id && messages.length > 0) {
          await saveRecord(id, { title: chatTitle, renamed, messages: persistedMessages(messages) }).catch(() => {});
        }
        onEvent('error', { error: messageText });
        onEvent('done', {
          agentId: id || null,
          status: 'error',
          title: chatTitle,
          renamed,
        });
        return { agentId: id, status: 'error' };
      } finally {
        if (id) {
          runs.delete(id);
          busy.delete(id);
        }
      }
    },

    get(agentId) {
      const id = String(agentId || '');
      if (!AGENT_ID_RE.test(id)) throw httpError(400, 'Invalid agent id');
      const record = readRecord(id);
      if (!record) throw httpError(404, 'Chat not found');
      return {
        agentId: id,
        title: record.title || '',
        renamed: Boolean(record.renamed),
        messages: Array.isArray(record.messages) ? record.messages : [],
      };
    },

    async rename(agentId, title) {
      const id = String(agentId || '');
      if (!AGENT_ID_RE.test(id)) throw httpError(400, 'Invalid agent id');
      const next = String(title || '').trim();
      if (!next) throw httpError(400, 'Title is required');
      if (next.length > TITLE_LIMIT) throw httpError(400, 'Title is too long');
      const record = readRecord(id);
      if (!record) throw httpError(404, 'Chat not found');
      const saved = {
        title: next,
        renamed: true,
        messages: Array.isArray(record.messages) ? record.messages : [],
      };
      await saveRecord(id, saved);
      await syncName(id, next);
      return { agentId: id, title: next, renamed: true };
    },

    async reset(agentId) {
      const id = String(agentId || '');
      if (!AGENT_ID_RE.test(id)) throw httpError(400, 'Invalid agent id');
      if (busy.has(id)) throw httpError(409, 'This chat is still responding');
      const record = readRecord(id);
      if (!record) throw httpError(404, 'Chat not found');
      const agent = live.get(id);
      live.delete(id);
      if (agent && typeof agent[Symbol.asyncDispose] === 'function') {
        await agent[Symbol.asyncDispose]().catch(() => {});
      }
      await removeRecord(id);
      await syncDelete(store, id);
      return { ok: true, agentId: id };
    },

    async cancel(agentId) {
      const id = String(agentId || '');
      if (!AGENT_ID_RE.test(id)) throw httpError(400, 'Invalid agent id');
      const run = runs.get(id);
      if (!run || typeof run.cancel !== 'function') return { ok: true, cancelled: false };
      if (run.supports && !run.supports('cancel')) return { ok: true, cancelled: false };
      await run.cancel();
      return { ok: true, cancelled: true };
    },

    async dispose() {
      const agents = [...live.values()];
      live.clear();
      runs.clear();
      busy.clear();
      await Promise.all(agents.map(async (agent) => {
        if (typeof agent[Symbol.asyncDispose] === 'function') {
          await agent[Symbol.asyncDispose]().catch(() => {});
        }
      }));
      if (store && typeof store.dispose === 'function') {
        await store.dispose().catch(() => {});
        store = null;
      }
    },
  };
}

async function defaultCreateAgent({ agentId, name, tasksDir, stateDir, model, setStore, getStore }) {
  const sdk = await import('@cursor/sdk');
  const { SqliteLocalAgentStore } = await import('@cursor/sdk/sqlite');
  let store = getStore();
  if (!store) {
    fs.mkdirSync(stateDir, { recursive: true });
    store = await SqliteLocalAgentStore.open({
      workspaceRef: stateDir,
      stateRoot: stateDir,
    });
    setStore(store);
  }
  const options = {
    name,
    model: { id: model },
    tools: CHAT_TOOLS,
    systemPrompt: { append: CHAT_PROMPT },
    local: {
      cwd: stateDir,
      store,
      fs: () => createTasksFileSystem(tasksDir),
    },
  };
  const agent = agentId
    ? await sdk.Agent.resume(agentId, options)
    : await sdk.Agent.create(options);
  return agent;
}

async function syncDelete(store, agentId) {
  if (!store || typeof store.agents?.delete !== 'function') return;
  try {
    await store.agents.delete({ filter: { agentIds: [agentId] } });
  } catch (err) {
    console.error('Failed to delete chat agent:', err && err.message ? err.message : err);
  }
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assistantText(event) {
  const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function mergeAssistantText(current, chunk) {
  if (!chunk) return current;
  if (!current) return chunk;
  if (chunk.startsWith(current)) return chunk;
  if (current.endsWith(chunk)) return current;
  return current + chunk;
}

function toolNote(event) {
  const name = String(event.name || '').toLowerCase();
  if (!/edit|write|strreplace|str_replace/.test(name) || name.includes('read')) return '';
  const file = findTaskPath(event.args) || findTaskPath(event.result);
  if (!file) return 'Updated a task note';
  const base = file.split('/').filter(Boolean).pop();
  return base ? `Updated ${base}` : 'Updated a task note';
}

function persistedMessages(messages) {
  return messages.map((message) => ({
    role: message.role,
    text: message.text,
  }));
}
