import { mkdir, mkdtemp, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const MAX_LINES = 300;
const MAX_BYTES = 256 * 1024;
const clean = text => String(text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');

function partText(part) {
  if (part?.type === 'text') return clean(part.text).slice(-8000);
  if (part?.type === 'toolCall') return 'Tool · ' + clean(part.name);
  return '';
}

function messageLines(message) {
  if (message?.role === 'toolResult') {
    const output = Array.isArray(message.content) ? message.content
      .filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
    return [`Tool result · ${message.toolName}`, clean(output).slice(-4000)];
  }
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return [];
  return message.content.flatMap(part => {
    const text = partText(part);
    return text ? [text] : [];
  });
}

export const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'reasoning'];

export function tallyUsage(records = []) {
  const totals = Object.fromEntries(tokenKeys.map(key => [key, 0]));
  for (const record of records) {
    for (const key of tokenKeys) if (Number.isSafeInteger(record?.[key])) totals[key] += record[key];
  }
  totals.uncachedInput = totals.input;
  return totals;
}

export class AgentRuns {
  constructor({ runsRoot = join(homedir(), '.pi-coding-factory', 'runs'), onRun = () => {} } = {}) {
    Object.assign(this, { runsRoot, onRun });
    this.attempts = [];
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A closed view must not interrupt the run. */ }
    }
  }

  snapshot() {
    return this.attempts.map(attempt => ({ ...attempt, lines: [...attempt.lines] }));
  }

  async start({ runDir, cwd, model, role, taskId, repair }) {
    if (!runDir) {
      await mkdir(this.runsRoot, { recursive: true, mode: 0o700 });
      runDir = await mkdtemp(join(this.runsRoot, 'run-'));
    }
    const a = { id: randomUUID(), runId: basename(runDir), runDir, cwd, role,
      taskId: taskId ?? null, repair: Number.isInteger(repair) ? repair : 0,
      requestedModel: model, observedModel: undefined, sessionId: undefined, sessionFile: undefined,
      thinkingLevel: undefined, startedAt: Date.now(), finishedAt: undefined,
      status: 'running', latest: 'Starting Pi', usage: undefined, lines: [], draft: '' };
    await this.save(a);
    this.attempts.push(a);
    this.onRun(runDir);
    this.changed();
    return a;
  }

  save(attempt) {
    const { lines, draft, sessionWrite, ...snapshot } = attempt;
    const path = join(attempt.runDir, 'agent-' + attempt.id + '.json');
    return writeFile(path + '.tmp', JSON.stringify(snapshot, null, 2), { mode: 0o600 })
      .then(() => rename(path + '.tmp', path));
  }

  session(attempt, info) {
    if (!attempt) return;
    Object.assign(attempt, info);
    // The final write waits for this one so a fast exit cannot restore a stale status.
    attempt.sessionWrite = this.save(attempt).catch(() => {});
    this.changed();
  }

  event(attempt, event) {
    if (!attempt) return;
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      attempt.draft = (attempt.draft + clean(event.assistantMessageEvent.delta)).slice(-8000);
      attempt.latest = 'Responding';
    } else if (event.type === 'message_end') {
      attempt.lines.push(...messageLines(event.message));
      attempt.lines = attempt.lines.slice(-MAX_LINES);
      if (event.message?.role === 'assistant') attempt.draft = '';
    } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      attempt.latest = clean(event.toolName) + (event.type === 'tool_execution_start' ? ' · running'
        : event.isError ? ' · failed' : ' · finished');
    } else if (event.type === 'compaction_start') {
      attempt.latest = 'Compacting · ' + clean(event.reason ?? 'context');
    } else if (event.type === 'compaction_end') {
      attempt.latest = event.aborted ? 'Compaction aborted' : 'Compacted';
    } else return;
    this.changed();
  }

  async finish(attempt, { cancelled, complete, usage, observedModel, error }) {
    if (!attempt) return;
    await attempt.sessionWrite;
    delete attempt.sessionWrite;
    Object.assign(attempt, { status: cancelled ? 'cancelled' : complete ? 'finished' : 'failed',
      finishedAt: Date.now(), observedModel: observedModel ?? attempt.observedModel,
      usage, latest: error || (complete ? 'Finished' : 'Stopped') });
    this.changed();
    await this.save(attempt);
  }

  async restore(dirs) {
    const roots = dirs ? [...new Set(dirs)] : await readdir(this.runsRoot).catch(() => [])
      .then(names => names.map(name => join(this.runsRoot, name)));
    const byId = new Map(this.attempts.map(a => [a.id, a]));
    for (const dir of roots) {
      const names = await readdir(dir).catch(() => []);
      for (const name of names.filter(name => /^agent-[\da-f-]+\.json$/.test(name))) {
        try {
          const a = JSON.parse(await readFile(join(dir, name), 'utf8'));
          if (byId.has(a.id) || a.runDir !== dir) continue;
          a.status = a.status === 'running' ? 'interrupted' : a.status;
          a.lines = await loadTranscript(a.sessionFile);
          a.draft = '';
          byId.set(a.id, a);
        } catch { /* A partial or removed record is unavailable. */ }
      }
    }
    for (const active of this.attempts) byId.set(active.id, active);
    this.attempts = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
    this.changed();
  }
}

async function loadTranscript(path) {
  if (!path) return [];
  let file;
  try { file = await open(path, 'r'); } catch { return []; }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - MAX_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const rows = buffer.toString('utf8', 0, bytesRead).split('\n').slice(start ? 1 : 0);
    return rows.flatMap(line => {
      try {
        const entry = JSON.parse(line);
        return entry?.type === 'message' ? messageLines(entry.message) : [];
      } catch { return []; }
    }).slice(-MAX_LINES);
  } finally {
    await file.close();
  }
}
