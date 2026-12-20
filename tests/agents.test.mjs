import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRuns, readTrace, tallyUsage } from '../extensions/agent-runs.mjs';
import {
  MAX_TOOL_OUTPUT, attemptDetail, mergeToolResult, messageEntries,
  moveSelection, planSummary, reportLines, scrollTranscript, sessionTrace, statusLine, widgetLines,
} from '../extensions/agent-view.mjs';

const row = (id, message) => ({ type: 'message', id, timestamp: message.timestamp ?? 1, message });

const fixture = () => [
  row('u1', { role: 'user', timestamp: 10, content: [{ type: 'text', text: 'Fix the parser and explain the change.' }] }),
  row('a1', { role: 'assistant', timestamp: 20, content: [
    { type: 'text', text: 'I will read the parser first.\n\n```js\nconst n = parse(input)\n```' },
    { type: 'toolCall', id: 'call-read', name: 'read', arguments: { path: 'src/parse.js' } },
    { type: 'toolCall', id: 'call-read-2', name: 'read', arguments: { path: 'test/parse.test.js' } },
  ] }),
  row('r1', { role: 'toolResult', toolCallId: 'call-read', toolName: 'read', timestamp: 30, durationMs: 12,
    content: [{ type: 'text', text: 'export function parse(input) {\n  return input.trim()\n}' }] }),
  row('r2', { role: 'toolResult', toolCallId: 'call-read-2', toolName: 'read', timestamp: 35, durationMs: 7,
    content: [{ type: 'text', text: 'parse(" a ") === "a"' }] }),
  row('a2', { role: 'assistant', timestamp: 40, content: [{ type: 'text', text: '## Done\n\nThe parser now trims input.' }] }),
];

test('saved rows keep prompt, Markdown, and tool order', () => {
  const { entries, truncated } = sessionTrace(fixture());
  assert.deepEqual(entries.map(entry => entry.kind === 'tool' ? entry.toolCallId : entry.role), [
    'user', 'assistant', 'call-read', 'call-read-2', 'assistant',
  ]);
  assert.match(entries[1].message.content[0].text, /```js/);
  assert.equal(entries[0].message.content[0].text, 'Fix the parser and explain the change.');
  assert.match(entries[4].message.content[0].text, /^## Done/);
  assert.deepEqual(truncated, { entries: 0, content: false });
  assert.equal(entries[2].status, 'succeeded');
  assert.equal(entries[2].durationMs, 12);
  assert.match(entries[2].result.content[0].text, /export function parse/);
  assert.deepEqual(entries[2].args, { path: 'src/parse.js' });
});

test('tool results pair by toolCallId and keep arguments, errors, and duration', () => {
  const entries = messageEntries(fixture()[1]);
  assert.equal(mergeToolResult(entries, {
    toolCallId: 'call-read', toolName: 'read', isError: true, durationMs: 44,
    content: [{ type: 'text', text: 'ENOENT: missing file' }],
  }).length, 3);
  assert.equal(entries[1].status, 'failed');
  assert.equal(entries[1].isError, true);
  assert.equal(entries[1].durationMs, 44);
  assert.equal(entries[1].args.path, 'src/parse.js');
  assert.match(entries[1].result.content[0].text, /ENOENT/);

  const orphan = [];
  mergeToolResult(orphan, { toolCallId: 'lost', toolName: 'bash', content: 'stdout' });
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0].status, 'succeeded');
  assert.equal(orphan[0].orphan, true);
});

test('live updates then session restoration do not duplicate entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = new AgentRuns({ runsRoot: root });
  const attempt = await runs.start({ cwd: '/repo', model: 'openai-codex/gpt-6.1-terra', role: 'plan' });
  const sessionFile = join(attempt.runDir, 'session.jsonl');
  const rows = fixture();
  await writeFile(sessionFile, rows.map(value => JSON.stringify(value)).join('\n') + '\n');
  await runs.session(attempt, { sessionId: 'session-1', sessionFile });

  runs.event(attempt, { type: 'message_start', message: { role: 'assistant', content: [] } });
  runs.event(attempt, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'I will read' } });
  runs.event(attempt, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' the parser first.' } });
  assert.match(attempt.trace[0].message.content[0].text, /I will read the parser/);

  runs.event(attempt, { type: 'message_end', message: rows[1].message });
  runs.event(attempt, { type: 'tool_execution_start', toolCallId: 'call-read', toolName: 'read', args: { path: 'src/parse.js' } });
  const runningTool = attempt.trace.find(entry => entry.kind === 'tool' && entry.toolCallId === 'call-read');
  assert.equal(runningTool.status, 'running');
  assert.deepEqual(runningTool.args, { path: 'src/parse.js' });
  runs.event(attempt, { type: 'tool_execution_update', toolCallId: 'call-read', toolName: 'read', partialResult: 'partial' });
  assert.equal(runningTool.partialOutput, 'partial');
  runs.event(attempt, { type: 'tool_execution_end', toolCallId: 'call-read', toolName: 'read', isError: false,
    result: { content: [{ type: 'text', text: 'final' }] }, durationMs: 12 });
  runs.event(attempt, { type: 'message_end', message: rows[4].message });
  assert.equal(attempt.trace.filter(entry => entry.kind === 'tool').length, 2);
  assert.equal(attempt.trace.find(entry => entry.toolCallId === 'call-read').status, 'succeeded');

  await runs.finish(attempt, { complete: true, observedModel: 'openai-codex/gpt-6.1-terra',
    usage: { source: 'pi-json', records: [{ input: 10, output: 2, cacheRead: 40, cacheWrite: 5 }] } });
  assert.equal(attempt.trace.filter(entry => entry.kind === 'message' && entry.role === 'user').length, 1);
  assert.equal(attempt.trace.filter(entry => entry.kind === 'tool' && entry.toolCallId === 'call-read').length, 1);
  assert.equal(attempt.trace.length, 5);

  const [snapshot] = runs.snapshot();
  assert.equal(snapshot.status, 'finished');
  assert.equal(snapshot.trace.length, 5);
  snapshot.trace[0].message.content[0].text = 'mutated';
  assert.notEqual(runs.attempts[0].trace[0].message.content[0].text, 'mutated');
  assert.deepEqual(tallyUsage(snapshot.usage.records), {
    input: 10, output: 2, cacheRead: 40, cacheWrite: 5, totalTokens: 0, reasoning: 0, uncachedInput: 10,
  });
});

test('failures, missing results, interrupts, unknown tools, and bad rows stay visible', async t => {
  const rows = [
    row('a1', { role: 'assistant', content: [
      { type: 'toolCall', id: 'fail', name: 'bash', arguments: { command: 'false' } },
      { type: 'toolCall', id: 'missing', name: 'read', arguments: { path: 'gone.txt' } },
      { type: 'toolCall', id: 'odd', name: 'mystery_tool', arguments: {} },
    ] }),
    row('r1', { role: 'toolResult', toolCallId: 'fail', toolName: 'bash', isError: true,
      content: [{ type: 'text', text: 'exit 1' }], durationMs: 9 }),
    row('r2', { role: 'toolResult', toolCallId: 'odd', toolName: 'mystery_tool',
      content: [{ type: 'text', text: 'unexpected' }] }),
  ];
  const { entries } = sessionTrace([...rows, 'not json', null, { type: 'message', message: 4 }]);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].status, 'failed');
  assert.equal(entries[0].durationMs, 9);
  assert.equal(entries[1].status, 'missing');
  assert.equal(entries[2].toolName, 'mystery_tool');
  assert.equal(entries[2].status, 'succeeded');

  const root = await mkdtemp(join(tmpdir(), 'factory-interrupted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = new AgentRuns({ runsRoot: root });
  const attempt = await runs.start({ cwd: '/repo', model: 'openai-codex/gpt-6-luna', role: 'implementation', taskId: 'task' });
  await writeFile(join(attempt.runDir, 'notes.txt'), 'kept');
  const reopened = new AgentRuns({ runsRoot: root });
  await reopened.restore();
  assert.equal(reopened.snapshot()[0].status, 'interrupted');
});

test('session reads are bounded by bytes, entries, and output size', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'session.jsonl');
  const messages = Array.from({ length: 420 }, (_, index) =>
    row('m' + index, { role: 'assistant', timestamp: index, content: [{ type: 'text', text: `row ${index}` }] }));
  const body = messages.map(value => JSON.stringify(value)).join('\n') + '\n';
  await writeFile(path, body);
  const { entries, truncated } = await readTrace(path);
  assert.equal(entries.length, 300);
  assert.equal(truncated.entries, 120);
  assert.deepEqual(entries[0].message.content[0].text, 'row 120');

  const long = sessionTrace([
    row('long', { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(9000) }] }),
    row('call', { role: 'assistant', content: [
      { type: 'toolCall', id: 'big', name: 'bash', arguments: { command: 'yes' } },
    ] }),
    row('result', { role: 'toolResult', toolCallId: 'big', toolName: 'bash',
      content: [{ type: 'text', text: 'y'.repeat(MAX_TOOL_OUTPUT + 50) }] }),
  ]);
  assert.equal(long.truncated.content, true);
  assert.match(long.entries[0].message.content[0].text, /… truncated$/);
  assert.match(long.entries[1].result.content[0].text, /^… truncated\n/);
});

test('truncated files drop the partial first row and ignore the partial last row', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-tail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'session.jsonl');
  const padding = row('pad', { role: 'assistant', content: [{ type: 'text', text: 'z'.repeat(300 * 1024) }] });
  const kept = row('kept', { role: 'user', content: [{ type: 'text', text: 'tail prompt' }] });
  await writeFile(path, JSON.stringify(padding) + '\n' + JSON.stringify(kept) + '\n' + '{"type":"message"');
  const { entries, truncated } = await readTrace(path);
  assert.equal(truncated.file, true);
  assert.ok(entries.length >= 1);
  assert.equal(entries.at(-1).message.content[0].text, 'tail prompt');
});

test('the monitor renders plans, live status, and bounded lists', () => {
  const tasks = [{ id: 'fix', task: 'Change the parser', files: ['src/parse.js'], acceptance: ['Rejects empty input'], checks: [0], dependsOn: [] }];
  const summary = planSummary(tasks, [['npm', 'test']]);
  assert.match(summary.join('\n'), /src\/parse\.js/);
  assert.match(summary.join('\n'), /Rejects empty input/);
  assert.match(summary.join('\n'), /npm test/);

  const running = { role: 'implementation', taskId: 'fix', repair: 1, requestedModel: 'opencode-go/deepseek-v4.1-flash',
    status: 'running', startedAt: Date.now() - 5000, latest: 'edit · running', trace: [] };
  assert.match(statusLine([running]), /Factory · 1 running/);
  assert.match(widgetLines([running]).join('\n'), /deepseek-v4\.1-flash/);
  assert.match(widgetLines([running]).join('\n'), /repair 1/);
  assert.match(attemptDetail({ ...running, sessionId: 's', sessionFile: '/tmp/s.jsonl' }), /Session s/);
  assert.match(reportLines([running]).join('\n'), /running/);

  assert.equal(moveSelection(0, -1, 3), 0);
  assert.equal(moveSelection(2, 1, 3), 2);
  assert.equal(moveSelection(0, 1, 0), 0);
  assert.deepEqual(scrollTranscript(10, 20, 3), { offset: 13, following: false });
  assert.deepEqual(scrollTranscript(18, 20, 3), { offset: 20, following: true });
  assert.deepEqual(scrollTranscript(0, 20, -3), { offset: 0, following: false });
});

test('the live widget retains an older running agent after newer agents finish', () => {
  const running = { role: 'implementation', status: 'running', taskId: 'slow', startedAt: 1,
    modelName: 'DeepSeek V4.1 Flash 1214', requestedModel: 'opencode-go/deepseek-v4.1-flash' };
  const finished = Array.from({ length: 6 }, (_, i) => ({
    role: 'review', status: 'finished', taskId: 'done-' + i, startedAt: i + 2, finishedAt: i + 3,
  }));
  const lines = widgetLines([running, ...finished]);
  assert.ok(lines.length <= 8);
  assert.match(lines.join('\n'), /slow/);
  assert.match(lines.join('\n'), /DeepSeek V4.1 Flash 1214/);
});
