// Pure display and transcript helpers. No files, terminals, or child processes.
export const MAX_ENTRIES = 300;
export const MAX_TEXT = 8000;
export const MAX_TOOL_OUTPUT = 4000;

const clean = text => String(text ?? '')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');

export function formatDuration(start, end = Date.now()) {
  if (!Number.isFinite(start)) return '—';
  const seconds = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  return minutes + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
}

const statusText = status => status === 'running' ? 'running'
  : status === 'finished' ? 'finished'
  : status === 'cancelled' ? 'cancelled'
  : status === 'interrupted' ? 'interrupted'
  : status === 'failed' ? 'failed' : status ?? 'unknown';

export function modelOf(attempt) {
  const id = attempt.observedModel ?? attempt.requestedModel ?? 'model unknown';
  return attempt.modelName && (!attempt.observedModel || attempt.observedModel === attempt.requestedModel)
    ? `${attempt.modelName} (${id})` : id;
}

export function attemptLabel(attempt) {
  const task = attempt.taskId ? ' · ' + attempt.taskId : '';
  const repair = attempt.repair ? ' · repair ' + attempt.repair : '';
  return `${attempt.role}${task}${repair}`;
}

export function attemptSummary(attempt, now = Date.now()) {
  const end = attempt.finishedAt ?? now;
  return `${attemptLabel(attempt)} · ${statusText(attempt.status)} · ${formatDuration(attempt.startedAt, end)} · ${modelOf(attempt)}`;
}

export function attemptDetail(attempt) {
  const parts = [`Session ${attempt.sessionId ?? 'pending'}`, attempt.sessionFile ?? 'session path pending'];
  return parts.join(' · ');
}

export function activeAttempts(attempts) {
  return attempts.filter(attempt => attempt.status === 'running');
}

export function statusLine(attempts, now = Date.now()) {
  const active = activeAttempts(attempts);
  if (!active.length) return attempts.length ? 'Factory · idle' : undefined;
  const labels = new Set(active.map(attempt => attemptLabel(attempt)));
  return `Factory · ${active.length} running · ${[...labels].slice(0, 2).join(', ')}${labels.size > 2 ? ', …' : ''}`;
}

export function widgetLines(attempts, now = Date.now()) {
  const running = activeAttempts(attempts);
  const recent = attempts.filter(a => a.status !== 'running').slice(-Math.max(0, 4 - running.length));
  const shown = [...running, ...(running.length < 4 ? recent : [])];
  if (!shown.length) return undefined;
  return shown.flatMap(attempt => {
    const repair = attempt.repair ? ' · repair ' + attempt.repair : '';
    return [
      `${attempt.role}${repair}${attempt.taskId ? ' · ' + attempt.taskId : ''} · ${statusText(attempt.status)} · ${formatDuration(attempt.startedAt, attempt.finishedAt ?? now)}`,
      `  ${modelOf(attempt)} · ${attempt.latest ?? 'Waiting'}`,
    ];
  });
}

export function commandLabel(check) {
  if (!Array.isArray(check)) return String(check ?? '');
  return check.join(' ');
}

export function planSummary(tasks, checks = []) {
  const lines = [`Plan · ${tasks.length} task${tasks.length === 1 ? '' : 's'}`];
  tasks.forEach((task, index) => {
    const commands = (task.checks ?? []).map(i => commandLabel(checks[i] ?? `check ${i}`));
    lines.push(`${index + 1}. ${task.id} · files: ${(task.files ?? []).join(', ') || 'none'}`);
    lines.push(`   ${task.task}`);
    lines.push(`   Acceptance: ${(task.acceptance ?? []).join('; ') || 'none'}`);
    lines.push(`   Checks: ${commands.join('; ') || 'none'}`);
    if (task.dependsOn?.length) lines.push(`   Depends on: ${task.dependsOn.join(', ')}`);
  });
  return lines;
}

export function moveSelection(index, delta, length) {
  if (!length) return 0;
  return Math.min(length - 1, Math.max(0, index + delta));
}

export function scrollTranscript(offset, maxScroll, delta) {
  const next = Math.min(Math.max(0, maxScroll), Math.max(0, offset + delta));
  return { offset: next, following: next === maxScroll };
}

// Keep the leading text and mark the cut instead of silently dropping it.
export function limitText(value, limit = MAX_TEXT) {
  const text = clean(value);
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit) + '\n… truncated', truncated: true };
}

// Command output is most useful near its end, so keep the tail.
export function limitOutput(value, limit = MAX_TOOL_OUTPUT) {
  const text = clean(value);
  if (text.length <= limit) return { text, truncated: false };
  return { text: '… truncated\n' + text.slice(-limit), truncated: true };
}

function blockText(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function resultText(result) {
  if (typeof result === 'string') return result;
  if (typeof result?.text === 'string') return result.text;
  return blockText(result?.content ?? result?.result?.content);
}

function messageFor(role, text, timestamp) {
  const message = { role, content: [{ type: 'text', text }] };
  if (timestamp !== undefined) message.timestamp = timestamp;
  return message;
}

function normalizeMessage(row) {
  let value = row;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object') return undefined;
  if (value.message && typeof value.message === 'object') return value.message;
  return value;
}

function toolCallId(value, fallback) {
  return String(value?.id ?? value?.toolCallId ?? value?.tool_call_id ?? fallback);
}

function toolEntry(part, baseKey, timestamp, index) {
  const id = toolCallId(part, `${baseKey}:tool:${index}`);
  return {
    kind: 'tool',
    key: `${baseKey}:tool:${index}:${id}`,
    toolCallId: id,
    toolName: clean(part?.name ?? part?.toolName ?? 'unknown'),
    args: part?.arguments ?? part?.args ?? {},
    status: 'pending',
    timestamp,
  };
}

function resultEntry(message, baseKey, timestamp) {
  const output = limitOutput(resultText(message));
  return {
    kind: 'tool-result',
    key: `${baseKey}:result`,
    toolCallId: toolCallId(message, `${baseKey}:result`),
    toolName: clean(message.toolName ?? message.name ?? 'unknown'),
    isError: message.isError === true,
    content: output.text,
    truncated: output.truncated,
    details: message.details,
    durationMs: Number.isFinite(message.durationMs) ? message.durationMs : undefined,
    timestamp,
  };
}

// Convert one saved Pi JSONL row (or a bare message) into display entries.
export function messageEntries(row, { seq = 0 } = {}) {
  const message = normalizeMessage(row);
  if (!message) return [];
  const input = typeof row === 'object' && row?.message ? row : undefined;
  const baseKey = String(input?.id ?? message.id ?? `message-${seq}`);
  const timestamp = message.timestamp ?? input?.timestamp;

  if (message.role === 'toolResult' || message.role === 'tool') {
    return [resultEntry(message, baseKey, timestamp)];
  }
  if (message.role === 'user') {
    const limited = limitText(blockText(message.content ?? message.text));
    if (!limited.text.trim()) return [];
    return [{
      kind: 'message', role: 'user', key: `${baseKey}:text`, timestamp,
      message: messageFor('user', limited.text, timestamp), truncated: limited.truncated,
    }];
  }
  if (message.role !== 'assistant') return [];

  const content = Array.isArray(message.content) ? message.content : [];
  const output = [];
  let text = [];
  let textIndex = 0;
  let toolIndex = 0;
  const flush = () => {
    const limited = limitText(blockText(text));
    text = [];
    if (!limited.text.trim()) return;
    output.push({
      kind: 'message', role: 'assistant', key: `${baseKey}:text:${textIndex++}`, timestamp,
      message: messageFor('assistant', limited.text, timestamp), truncated: limited.truncated,
    });
  };
  for (const part of content) {
    if (part?.type === 'text') {
      text.push(part);
    } else if (part?.type === 'toolCall') {
      flush();
      output.push(toolEntry(part, baseKey, timestamp, toolIndex++));
    }
    // Internal thinking blocks and non-display parts are intentionally dropped.
  }
  flush();
  return output;
}

function applyResult(entry, result, maxOutput = MAX_TOOL_OUTPUT) {
  entry.result = {
    content: [{ type: 'text', text: limitOutput(resultText(result), maxOutput).text }],
    details: result.details,
    isError: result.isError === true,
  };
  entry.isError = result.isError === true;
  entry.status = entry.isError ? 'failed' : 'succeeded';
  entry.truncated = entry.truncated === true || limitOutput(resultText(result), maxOutput).truncated;
  if (Number.isFinite(result.durationMs)) entry.durationMs = result.durationMs;
  else if (Number.isFinite(entry.startedAt) && Number.isFinite(result.timestamp)) {
    entry.durationMs = Math.max(0, result.timestamp - entry.startedAt);
  }
  return entry;
}

// Attach a tool result to its call by toolCallId. An orphan result stays visible.
export function mergeToolResult(entries, result) {
  if (!result?.toolCallId) return entries;
  const id = String(result.toolCallId);
  const entry = entries.find(item => item.kind === 'tool' && item.toolCallId === id);
  if (entry) {
    applyResult(entry, result);
    return entries;
  }
  const orphan = {
    kind: 'tool', key: `orphan:${id}`, toolCallId: id,
    toolName: clean(result.toolName ?? 'unknown'), args: {}, status: 'succeeded',
    orphan: true, timestamp: result.timestamp,
  };
  applyResult(orphan, result);
  entries.push(orphan);
  return entries;
}

// Rebuild a complete transcript from saved Pi rows.
export function sessionTrace(rows, { maxEntries = MAX_ENTRIES, maxText = MAX_TEXT, maxOutput = MAX_TOOL_OUTPUT } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const results = new Map();
  for (const row of list) {
    const message = normalizeMessage(row);
    if (!message || (message.role !== 'toolResult' && message.role !== 'tool')) continue;
    const input = typeof row === 'object' && row?.message ? row : undefined;
    const entry = resultEntry(message, String(input?.id ?? message.id ?? 'result'), message.timestamp ?? input?.timestamp);
    if (!results.has(entry.toolCallId)) results.set(entry.toolCallId, entry);
  }

  const entries = [];
  const seenTools = new Set();
  let contentTruncated = false;
  list.forEach((row, index) => {
    for (const entry of messageEntries(row, { seq: index })) {
      if (entry.kind === 'tool-result') continue;
      if (entry.kind === 'tool') {
        if (seenTools.has(entry.toolCallId)) continue;
        seenTools.add(entry.toolCallId);
        const result = results.get(entry.toolCallId);
        if (result) applyResult(entry, result, maxOutput);
        else entry.status = 'missing';
      }
      if (entry.kind === 'message' && maxText !== MAX_TEXT) {
        const limited = limitText(blockText(entry.message?.content), maxText);
        entry.message.content = [{ type: 'text', text: limited.text }];
        entry.truncated = entry.truncated === true || limited.truncated;
      }
      contentTruncated ||= entry.truncated === true;
      entries.push(entry);
    }
  });

  for (const [id, result] of results) {
    if (seenTools.has(id)) continue;
    const orphan = {
      kind: 'tool', key: `orphan:${id}`, toolCallId: id,
      toolName: result.toolName, args: {}, status: 'succeeded',
      orphan: true, timestamp: result.timestamp,
    };
    applyResult(orphan, result, maxOutput);
    contentTruncated ||= orphan.truncated === true;
    entries.push(orphan);
  }

  const dropped = Math.max(0, entries.length - maxEntries);
  return {
    entries: dropped ? entries.slice(-maxEntries) : entries,
    truncated: { entries: dropped, content: contentTruncated },
  };
}

// Display state for the agent list and transcript. Pure: it never starts work.
export class AgentBrowser {
  constructor(runs, { height = 18 } = {}) {
    this.runs = runs;
    this.height = height;
    this.mode = 'list';
    this.selected = 0;
    this.activeId = undefined;
    this.follow = true;
    this.scroll = 0;
    this.maxScroll = 0;
    this.offset = 0;
    this.listeners = new Set();
    this.unsubscribe = undefined;
    this.refresh();
  }

  attempts() {
    return this.runs.snapshot();
  }

  selectedAttempt() {
    return this.attempts()[this.selected];
  }

  activeAttempt() {
    return this.attempts().find(attempt => attempt.id === this.activeId);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* A closed view must not interrupt the run. */ }
    }
  }

  refresh() {
    const attempts = this.attempts();
    if (this.mode === 'transcript' && !attempts.some(attempt => attempt.id === this.activeId)) {
      this.mode = 'list';
      this.activeId = undefined;
      this.follow = true;
    }
    if (attempts.length) {
      if (this.selected < 0) this.selected = 0;
      if (this.selected >= attempts.length) this.selected = attempts.length - 1;
    } else {
      this.selected = 0;
    }
    this.changed();
  }

  attach() {
    if (!this.unsubscribe) {
      this.unsubscribe = this.runs.subscribe(() => this.refresh());
      this.refresh();
    }
    return () => this.detach();
  }

  detach() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  selectFirst() {
    const attempts = this.attempts();
    const running = attempts.findIndex(attempt => attempt.status === 'running');
    this.selected = running >= 0 ? running : Math.max(0, attempts.length - 1);
  }

  move(delta) {
    if (this.mode === 'list') {
      this.selected = moveSelection(this.selected, delta, this.attempts().length);
      return true;
    }
    this.scrollBy(delta);
    return true;
  }

  scrollBy(delta) {
    const base = this.follow ? this.maxScroll : this.scroll;
    const next = scrollTranscript(base, this.maxScroll, delta * 3);
    this.scroll = next.offset;
    this.follow = next.following;
  }

  noteViewport({ maxScroll = 0, offset = 0 } = {}) {
    this.maxScroll = Math.max(0, maxScroll);
    this.offset = Math.max(0, offset);
    if (this.follow) this.scroll = this.maxScroll;
  }

  confirm() {
    if (this.mode !== 'list') return false;
    const attempt = this.selectedAttempt();
    if (!attempt) return false;
    this.activeId = attempt.id;
    this.mode = 'transcript';
    this.follow = true;
    this.scroll = this.maxScroll;
    return true;
  }

  back() {
    if (this.mode !== 'transcript') return false;
    this.mode = 'list';
    this.activeId = undefined;
    this.follow = true;
    this.scroll = 0;
    return true;
  }

  close() {
    this.detach();
    this.listeners.clear();
  }
}

export function reportLines(attempts) {
  if (!attempts.length) return ['No factory agents recorded.'];
  return attempts.map(attempt => `${attemptSummary(attempt)}${attempt.runDir ? '\n  ' + attempt.runDir : ''}`);
}
