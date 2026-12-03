import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRuns, tallyUsage } from '../extensions/agent-runs.mjs';
import { attemptDetail, moveSelection, planSummary, reportLines, scrollTranscript, statusLine, transcriptWindow, widgetLines } from '../extensions/agent-view.mjs';

test('attempts retain sessions, usage, and a readable snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = new AgentRuns({ runsRoot: root });
  let changes = 0;
  runs.subscribe(() => changes++);
  const attempt = await runs.start({ cwd: '/repo', model: 'openai-codex/gpt-6.1-terra', role: 'plan' });
  assert.equal(attempt.status, 'running');
  assert.equal(attempt.repair, 0);
  await runs.session(attempt, { sessionId: 'session-1', sessionFile: join(attempt.runDir, 'session.jsonl') });
  runs.event(attempt, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Working' } });
  assert.equal(attempt.draft, 'Working');
  runs.event(attempt, { type: 'tool_execution_start', toolName: 'read' });
  assert.match(attempt.latest, /read/);
  runs.event(attempt, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } });
  assert.equal(attempt.draft, '');
  assert.deepEqual(attempt.lines, ['Done']);
  await runs.finish(attempt, { complete: true, observedModel: 'openai-codex/gpt-6.1-terra',
    usage: { source: 'pi-json', records: [{ input: 10, output: 2, cacheRead: 40, cacheWrite: 5 }] } });
  assert.equal(attempt.status, 'finished');
  assert.ok(changes > 3);
  const [snapshot] = runs.snapshot();
  assert.equal(snapshot.sessionId, 'session-1');
  assert.equal(snapshot.observedModel, 'openai-codex/gpt-6.1-terra');
  assert.deepEqual(tallyUsage(snapshot.usage.records), {
    input: 10, output: 2, cacheRead: 40, cacheWrite: 5, totalTokens: 0, reasoning: 0, uncachedInput: 10,
  });

  const reopened = new AgentRuns({ runsRoot: root });
  await reopened.restore([attempt.runDir]);
  assert.equal(reopened.snapshot()[0].status, 'finished');
});

test('a still-running attempt is labelled interrupted when restored', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-interrupted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = new AgentRuns({ runsRoot: root });
  const attempt = await runs.start({ cwd: '/repo', model: 'openai-codex/gpt-6-luna', role: 'implementation', taskId: 'task' });
  await writeFile(join(attempt.runDir, 'notes.txt'), 'kept');
  const reopened = new AgentRuns({ runsRoot: root });
  await reopened.restore();
  assert.equal(reopened.snapshot()[0].status, 'interrupted');
});

test('the monitor renders plans, live status, and bounded transcript windows', () => {
  const tasks = [{ id: 'fix', task: 'Change the parser', files: ['src/parse.js'], acceptance: ['Rejects empty input'], checks: [0], dependsOn: [] }];
  const summary = planSummary(tasks, [['npm', 'test']]);
  assert.match(summary.join('\n'), /src\/parse\.js/);
  assert.match(summary.join('\n'), /Rejects empty input/);
  assert.match(summary.join('\n'), /npm test/);

  const running = { role: 'implementation', taskId: 'fix', repair: 1, requestedModel: 'opencode-go/deepseek-v4.1-flash',
    status: 'running', startedAt: Date.now() - 5000, latest: 'edit · running', lines: ['one'], draft: '' };
  assert.match(statusLine([running]), /Factory · 1 running/);
  assert.match(widgetLines([running]).join('\n'), /deepseek-v4\.1-flash/);
  assert.match(widgetLines([running]).join('\n'), /repair 1/);
  assert.match(attemptDetail({ ...running, sessionId: 's', sessionFile: '/tmp/s.jsonl' }), /Session s/);

  const many = { ...running, lines: Array.from({ length: 30 }, (_, i) => 'line ' + i) };
  const followed = transcriptWindow(many, 80, 5, Infinity);
  assert.equal(followed.following, true);
  assert.equal(followed.offset, followed.maxScroll);
  const earlier = transcriptWindow(many, 80, 5, 0);
  assert.equal(earlier.following, false);
  assert.deepEqual(earlier.lines, ['line 0', 'line 1', 'line 2', 'line 3', 'line 4']);
  assert.match(reportLines([running]).join('\n'), /running/);

  assert.equal(moveSelection(0, -1, 3), 0);
  assert.equal(moveSelection(2, 1, 3), 2);
  assert.equal(moveSelection(0, 1, 0), 0);
  assert.deepEqual(scrollTranscript(10, 20, 3), { offset: 13, following: false });
  assert.deepEqual(scrollTranscript(18, 20, 3), { offset: 20, following: true });
  assert.deepEqual(scrollTranscript(0, 20, -3), { offset: 0, following: false });
});
