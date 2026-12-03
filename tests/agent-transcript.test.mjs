import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowser, MAX_TEXT, MAX_TOOL_OUTPUT, limitOutput, limitText, sessionTrace } from '../extensions/agent-view.mjs';

const row = (id, message) => ({ type: 'message', id, timestamp: 1, message });

test('display text keeps its bound and announces truncation', () => {
  const text = limitText('a'.repeat(MAX_TEXT + 10));
  assert.equal(text.truncated, true);
  assert.match(text.text, /… truncated$/);
  assert.equal(text.text.length < MAX_TEXT + 40, true);
  const output = limitOutput('b'.repeat(MAX_TOOL_OUTPUT + 10));
  assert.equal(output.truncated, true);
  assert.match(output.text, /^… truncated\n/);
  assert.equal(limitText('short').truncated, false);
});

test('entry caps keep the newest transcript rows', () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    row('m' + index, { role: 'assistant', content: [{ type: 'text', text: 'row ' + index }] }));
  const { entries, truncated } = sessionTrace(rows, { maxEntries: 5 });
  assert.equal(entries.length, 5);
  assert.equal(truncated.entries, 7);
  assert.equal(entries[0].message.content[0].text, 'row 7');
});

test('the browser bounds selection, follows the end, and disposes subscriptions', () => {
  let listener;
  let snapshots = 0;
  const attempts = [
    { id: 'a', role: 'plan', status: 'finished', startedAt: 1, trace: [] },
    { id: 'b', role: 'implementation', status: 'finished', startedAt: 2, trace: [] },
  ];
  const runs = {
    snapshot() { snapshots++; return attempts; },
    subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
  };
  const browser = new AgentBrowser(runs);
  browser.selectFirst();
  assert.equal(browser.selected, 1);
  browser.move(1);
  assert.equal(browser.selected, 1);
  browser.move(-5);
  assert.equal(browser.selected, 0);
  assert.equal(browser.confirm(), true);
  assert.equal(browser.mode, 'transcript');
  assert.equal(browser.activeId, 'a');
  assert.equal(browser.follow, true);

  browser.noteViewport({ maxScroll: 100, offset: 100 });
  assert.equal(browser.scroll, 100);
  browser.noteViewport({ maxScroll: 120, offset: 120 });
  assert.equal(browser.scroll, 120, 'follows new output at the end');
  browser.move(-1);
  assert.equal(browser.follow, false);
  browser.noteViewport({ maxScroll: 140, offset: browser.scroll });
  assert.equal(browser.scroll, 117, 'keeps position while reading earlier entries');
  for (let index = 0; index < 10; index++) browser.move(1);
  assert.equal(browser.scroll, 140);
  assert.equal(browser.follow, true);

  assert.equal(browser.back(), true);
  assert.equal(browser.mode, 'list');
  browser.move(1);
  assert.equal(browser.confirm(), true);
  assert.equal(browser.activeId, 'b');

  browser.attach();
  assert.equal(typeof listener, 'function');
  browser.close();
  assert.equal(listener, undefined);
  assert.ok(snapshots > 0);
});

test('opening and reading a transcript performs no work beyond snapshot reads', () => {
  const safe = {
    agentStarts: 0, toolRuns: 0, providerCalls: 0,
    snapshot() {
      return [{
        id: 'a', role: 'review', status: 'finished', startedAt: 1,
        trace: sessionTrace([
          row('u', { role: 'user', content: [{ type: 'text', text: 'Review the change.' }] }),
          row('a', { role: 'assistant', content: [{ type: 'text', text: 'Reading the diff.' }] }),
          row('c', { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'src/a.js' } }] }),
        ]).entries,
      }];
    },
    subscribe() { return () => {}; },
    start() { this.agentStarts++; throw new Error('must not start'); },
    event() { this.toolRuns++; throw new Error('must not run tools'); },
    finish() { this.providerCalls++; throw new Error('must not call a provider'); },
  };
  const browser = new AgentBrowser(safe);
  browser.attach();
  assert.equal(browser.confirm(), true);
  assert.equal(browser.activeAttempt().trace.length, 3);
  browser.noteViewport({ maxScroll: 10, offset: 10 });
  browser.move(-1);
  browser.back();
  browser.close();
  assert.deepEqual([safe.agentStarts, safe.toolRuns, safe.providerCalls], [0, 0, 0]);
});
