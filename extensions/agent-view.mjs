// Transcript text is plain, so wrap on whitespace without a terminal dependency.
export function wrapLine(line, width) {
  if (!line) return [''];
  const limit = Math.max(20, width);
  const out = [];
  let current = '';
  for (const word of line.split(/(\s+)/)) {
    if ((current + word).length <= limit) {
      current += word;
      continue;
    }
    if (current.trim()) out.push(current.replace(/\s+$/, ''));
    current = '';
    let rest = word.trimStart();
    while (rest.length > limit) {
      out.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
    current = rest;
  }
  if (current.trim() || !out.length) out.push(current.replace(/\s+$/, ''));
  return out;
}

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
  return attempt.observedModel ?? attempt.requestedModel ?? 'model unknown';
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
  const shown = attempts.slice(-4);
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

export function transcriptLines(attempt, width = 100) {
  if (!attempt) return [];
  const text = [...(attempt.lines ?? []), attempt.draft].filter(value => value?.trim()).join('\n');
  if (!text.trim()) return [attempt.latest ?? 'Waiting for output.'];
  return text.split('\n').flatMap(line => line ? wrapLine(line, width) : ['']);
}

export function moveSelection(index, delta, length) {
  if (!length) return 0;
  return Math.min(length - 1, Math.max(0, index + delta));
}

export function scrollTranscript(offset, maxScroll, delta) {
  const next = Math.min(Math.max(0, maxScroll), Math.max(0, offset + delta));
  return { offset: next, following: next === maxScroll };
}

export function transcriptWindow(attempt, width, height = 18, scroll = Infinity) {
  const body = transcriptLines(attempt, width);
  const maxScroll = Math.max(0, body.length - height);
  const offset = Math.min(Math.max(0, scroll), maxScroll);
  return { body, maxScroll, offset, lines: body.slice(offset, offset + height), following: offset === maxScroll };
}

export function reportLines(attempts) {
  if (!attempts.length) return ['No factory agents recorded.'];
  return attempts.map(attempt => `${attemptSummary(attempt)}${attempt.runDir ? '\n  ' + attempt.runDir : ''}`);
}
