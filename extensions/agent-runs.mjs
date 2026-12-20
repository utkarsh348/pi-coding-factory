import { mkdir, mkdtemp, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  MAX_ENTRIES, MAX_TEXT, MAX_TOOL_OUTPUT, limitOutput, limitText,
  mergeToolResult, messageEntries, sessionTrace,
} from './agent-view.mjs';

const MAX_BYTES = 256 * 1024;
const clean = text => String(text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');

export const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'reasoning'];

export function tallyUsage(records = []) {
  const totals = Object.fromEntries(tokenKeys.map(key => [key, 0]));
  for (const record of records) {
    for (const key of tokenKeys) if (Number.isSafeInteger(record?.[key])) totals[key] += record[key];
  }
  totals.uncachedInput = totals.input;
  return totals;
}

function cloneTrace(trace = []) {
  try { return structuredClone(trace); } catch { return JSON.parse(JSON.stringify(trace)); }
}

function emptyTruncation() {
  return { entries: 0, content: false, file: false };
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
    return this.attempts.map(attempt => {
      const { stream, seq, sessionWrite, ...rest } = attempt;
      return { ...rest, trace: cloneTrace(attempt.trace), traceTruncated: { ...attempt.traceTruncated } };
    });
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
      status: 'running', latest: 'Starting Pi', usage: undefined,
      trace: [], traceTruncated: emptyTruncation(), seq: 0, stream: undefined };
    await this.save(a);
    this.attempts.push(a);
    this.onRun(runDir);
    this.changed();
    return a;
  }

  save(attempt) {
    const { trace, traceTruncated, seq, stream, sessionWrite, ...snapshot } = attempt;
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

  trimTrace(attempt) {
    const dropped = Math.max(0, attempt.trace.length - MAX_ENTRIES);
    if (dropped) {
      attempt.trace = attempt.trace.slice(-MAX_ENTRIES);
      attempt.traceTruncated.entries += dropped;
    }
  }

  pushTrace(attempt, entries) {
    attempt.trace.push(...entries);
    for (const entry of entries) if (entry.truncated) attempt.traceTruncated.content = true;
    this.trimTrace(attempt);
  }

  findTool(attempt, toolCallId) {
    if (!toolCallId) return undefined;
    return attempt.trace.find(entry => entry.kind === 'tool' && entry.toolCallId === String(toolCallId));
  }

  startAssistant(attempt, message = {}) {
    if (attempt.stream) attempt.stream.entry.streaming = false;
    const key = `live-${attempt.seq++}`;
    const limited = limitText(typeof message.content === 'string' ? message.content : '');
    const entry = {
      kind: 'message', role: 'assistant', key, timestamp: Date.now(),
      message: { role: 'assistant', content: [{ type: 'text', text: limited.text }] },
      streaming: true, truncated: limited.truncated,
    };
    this.pushTrace(attempt, [entry]);
    attempt.stream = { key, entry };
    attempt.latest = 'Responding';
  }

  finishAssistant(attempt, message) {
    const stream = attempt.stream;
    const streamIndex = stream ? attempt.trace.findIndex(entry => entry.key === stream.key) : -1;
    const streamText = stream ? stream.entry.message.content[0].text : '';
    const entries = messageEntries(message, { seq: attempt.seq++ });
    let prepared = entries.filter(entry => entry.kind !== 'tool-result');
    if (!prepared.some(entry => entry.kind === 'message') && streamText.trim()) {
      prepared = [stream.entry, ...prepared];
    }
    for (const entry of prepared) entry.streaming = false;
    if (streamIndex >= 0) attempt.trace.splice(streamIndex, 1);

    const keep = [];
    for (const entry of prepared) {
      if (entry.kind === 'tool') {
        const existing = this.findTool(attempt, entry.toolCallId);
        if (existing) {
          existing.args = entry.args;
          existing.toolName = entry.toolName;
          continue;
        }
      }
      keep.push(entry);
    }
    const at = streamIndex >= 0 ? Math.min(streamIndex, attempt.trace.length) : attempt.trace.length;
    attempt.trace.splice(at, 0, ...keep);
    for (const entry of keep) if (entry.truncated) attempt.traceTruncated.content = true;
    this.trimTrace(attempt);
    attempt.stream = undefined;
  }

  event(attempt, event) {
    if (!attempt) return;
    const type = event.type;
    if (type === 'message_start') {
      if (event.message?.role === 'assistant') this.startAssistant(attempt, event.message);
    } else if (type === 'message_update') {
      const update = event.assistantMessageEvent ?? {};
      if (update.type === 'text_delta') {
        if (!attempt.stream) this.startAssistant(attempt, event.message ?? {});
        const entry = attempt.stream.entry;
        const next = limitText(clean(entry.message.content[0].text + clean(update.delta)), MAX_TEXT);
        entry.message.content[0].text = next.text;
        entry.truncated = entry.truncated || next.truncated;
        attempt.latest = 'Responding';
      } else if (update.type === 'toolcall_end' && update.toolCall) {
        const call = update.toolCall;
        if (!this.findTool(attempt, call.id)) {
          const entries = messageEntries({ role: 'assistant', content: [call] }, { seq: attempt.seq++ });
          this.pushTrace(attempt, entries);
        }
      } else if (update.type === 'toolcall_start' || update.type === 'toolcall_delta') {
        attempt.latest = 'Preparing tool';
      }
    } else if (type === 'message_end') {
      const message = event.message ?? {};
      if (message.role === 'assistant') {
        if (message.provider && message.model) attempt.observedModel = message.provider + '/' + message.model;
        this.finishAssistant(attempt, message);
      } else if (message.role === 'toolResult' || message.role === 'tool') {
        mergeToolResult(attempt.trace, message);
        attempt.traceTruncated.content ||= Boolean(attempt.trace.at(-1)?.truncated);
      } else {
        const entries = messageEntries(message, { seq: attempt.seq++ });
        if (entries.length) this.pushTrace(attempt, entries);
      }
    } else if (type === 'tool_execution_start') {
      let entry = this.findTool(attempt, event.toolCallId);
      if (!entry) {
        entry = {
          kind: 'tool', key: `live-tool-${attempt.seq++}`, toolCallId: String(event.toolCallId ?? 'unknown'),
          toolName: clean(event.toolName ?? 'unknown'), args: event.args ?? {}, status: 'running',
          startedAt: Date.now(), timestamp: Date.now(),
        };
        this.pushTrace(attempt, [entry]);
      } else {
        entry.status = 'running';
        entry.startedAt = entry.startedAt ?? Date.now();
        if (event.args !== undefined) entry.args = event.args;
      }
      attempt.latest = clean(event.toolName) + ' · running';
    } else if (type === 'tool_execution_update') {
      const entry = this.findTool(attempt, event.toolCallId);
      if (entry) {
        const raw = event.partialResult ?? event.delta ?? '';
        const text = typeof raw === 'string' ? raw
          : Array.isArray(raw?.content) ? raw.content
            .filter(part => part?.type === 'text').map(part => part.text).join('\n')
          : typeof raw?.text === 'string' ? raw.text : '';
        const partial = limitOutput(text, MAX_TOOL_OUTPUT);
        entry.partialOutput = partial.text;
        entry.truncated = entry.truncated || partial.truncated;
        if (partial.truncated) attempt.traceTruncated.content = true;
        entry.status = 'running';
      }
      attempt.latest = clean(event.toolName) + ' · running';
    } else if (type === 'tool_execution_end') {
      const entry = this.findTool(attempt, event.toolCallId);
      if (entry) {
        const result = event.result ?? { content: [], isError: event.isError === true };
        const duration = Number.isFinite(event.durationMs) ? event.durationMs
          : Number.isFinite(entry.startedAt) ? Date.now() - entry.startedAt : undefined;
        mergeToolResult(attempt.trace, {
          ...result, toolCallId: entry.toolCallId, toolName: entry.toolName,
          isError: event.isError === true || result.isError === true, durationMs: duration,
        });
        if (result.truncated) attempt.traceTruncated.content = true;
      }
      attempt.latest = clean(event.toolName) + (event.isError ? ' · failed' : ' · finished');
    } else if (type === 'compaction_start') {
      attempt.latest = 'Compacting · ' + clean(event.reason ?? 'context');
    } else if (type === 'compaction_end') {
      attempt.latest = event.aborted ? 'Compaction aborted' : 'Compacted';
    } else return;
    this.changed();
  }

  async finish(attempt, { cancelled, complete, usage, observedModel, modelName, error }) {
    if (!attempt) return;
    await attempt.sessionWrite;
    delete attempt.sessionWrite;
    Object.assign(attempt, { status: cancelled ? 'cancelled' : complete ? 'finished' : 'failed',
      finishedAt: Date.now(), observedModel: observedModel ?? attempt.observedModel,
      modelName: modelName ?? attempt.modelName, usage, latest: error || (complete ? 'Finished' : 'Stopped') });
    if (attempt.sessionFile) {
      const restored = await readTrace(attempt.sessionFile).catch(() => undefined);
      if (restored?.entries.length) {
        attempt.trace = restored.entries;
        attempt.traceTruncated = restored.truncated;
        attempt.stream = undefined;
      }
    }
    if (attempt.stream) {
      attempt.stream.entry.streaming = false;
      attempt.stream = undefined;
    }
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
          const restored = await readTrace(a.sessionFile);
          a.trace = restored.entries;
          a.traceTruncated = restored.truncated;
          a.seq = 0;
          a.stream = undefined;
          byId.set(a.id, a);
        } catch { /* A partial or removed record is unavailable. */ }
      }
    }
    for (const active of this.attempts) byId.set(active.id, active);
    this.attempts = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
    this.changed();
  }
}

// Read the bounded tail of a Pi session and rebuild its ordered trace.
export async function readTrace(path) {
  const empty = { entries: [], truncated: emptyTruncation() };
  if (!path) return empty;
  let file;
  try { file = await open(path, 'r'); } catch { return empty; }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - MAX_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    // A truncated file can begin mid-row; drop that partial first line.
    const lines = text.split('\n');
    const rows = (start ? lines.slice(1) : lines).flatMap(line => {
      if (!line.trim()) return [];
      try {
        const row = JSON.parse(line);
        return row && typeof row === 'object' ? [row] : [];
      } catch { return []; }
    }).filter(row => row.type === 'message' || row.message || row.role);
    const rebuilt = sessionTrace(rows);
    rebuilt.truncated.file = start > 0;
    return rebuilt;
  } finally {
    await file.close();
  }
}
