import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute, runPiWorker } from '../extensions/core.mjs';
import { approvesPlan, PlanSession } from '../extensions/interactive.mjs';
import { piExec, goRoute } from './pi-fixture.mjs';

const go = goRoute;
const plan = {
  markdown: 'Count lines that contain non-whitespace characters.\n' + 'Keep the approved scope.\n'.repeat(400),
  files: ['count.mjs'], acceptance: ['Whitespace-only lines do not count.'], checks: [0],
};

test('only a direct approval phrase starts a plan', () => {
  assert.equal(approvesPlan('Go ahead and execute the plan.'), true);
  for (const input of ['Can you execute the plan?', '“execute the plan”', 'execute the plan, but change the API']) {
    assert.equal(approvesPlan(input), false);
  }
});

test('a Pi worker sends the bounded handoff through RPC and streams activity', async t => {
  const runDir = await mkdtemp(join(tmpdir(), 'factory-protocol-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const events = [];
  const prompts = [];
  const result = await runPiWorker(piExec({
    prompt: ({ reply, command, emit, provider, id }) => {
      prompts.push(command.message);
      reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'tool_execution_start', toolName: 'edit' });
      assert.deepEqual(events, ['Started edit']);
      emit({ type: 'message_end', message: {
        role: 'assistant', provider, model: id, stopReason: 'stop', content: [{ type: 'text', text: 'Done' }],
      } });
      emit({ type: 'agent_settled', aborted: false });
    },
  }), { route: go, runDir, worktree: runDir, handoff: plan.markdown, activity: x => events.push(x) });
  assert.equal(result.ok, true);
  assert.match(prompts[0], /Count lines that contain non-whitespace characters/);
});

test('Pi error events distinguish quota exhaustion from generic rate limits', async t => {
  const runDir = await mkdtemp(join(tmpdir(), 'factory-quota-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  for (const [errorMessage, quota] of [['Weekly usage limit reached', true], ['429 Too Many Requests', false]]) {
    const exec = piExec({
      prompt: ({ reply, command, emit, provider, id }) => {
        reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
        emit({ type: 'message_end', message: { role: 'assistant', provider, model: id, stopReason: 'error', errorMessage } });
        emit({ type: 'agent_settled', aborted: false });
      },
    });
    const result = await runPiWorker(exec, { route: go, runDir, worktree: runDir, handoff: 'Sample' });
    assert.equal(result.ok, false);
    assert.equal(result.quota, quota);
    assert.equal(result.observedModel, go.model);
    assert.equal(exec.calls[0].args[exec.calls[0].args.indexOf('--model') + 1], go.model);
    assert.match(exec.calls[0].args[exec.calls[0].args.indexOf('--extension') + 1], /opencode-console.*pi-extension\.js$/);
  }
});

test('malformed Pi content fails closed and retained usage keeps final token counts', async t => {
  const runDir = await mkdtemp(join(tmpdir(), 'factory-pi-stream-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const run = content => runPiWorker(piExec({
    prompt: ({ reply, command, emit, provider, id }) => {
      reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'message_update', usage: { input: 8 } });
      emit({ type: 'message_end', message: {
        role: 'assistant', provider, model: id, stopReason: 'stop', content,
        usage: { input: 12, output: 4, cacheRead: 0, cost: { total: 10 } },
      } });
      emit({ type: 'agent_settled', aborted: false });
    },
  }), { route: go, runDir, worktree: runDir, handoff: 'Sample' });
  assert.equal((await run({})).ok, false);
  const result = await run([null, { type: 'text', text: 'Done' }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage.records, [{ input: 12, output: 4, cacheRead: 0 }]);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-interactive-'));
  const repo = join(dir, 'repo');
  const remote = join(dir, 'origin.git');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (cwd, ...args) => {
    const result = await execute('git', args, { cwd });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await git(dir, 'init', '--bare', remote);
  await git(dir, 'init', '-b', 'feature/sample', repo);
  await git(repo, 'config', 'user.name', 'Factory test');
  await git(repo, 'config', 'user.email', 'factory@example.test');
  await writeFile(join(repo, '.factory.json'), JSON.stringify({ checks: [[process.execPath, 'check.mjs']] }));
  await writeFile(join(repo, 'check.mjs'), "import assert from 'node:assert/strict'; import { count } from './count.mjs'; assert.equal(count('a\\n \\nb\\n'), 2);\n");
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'Base');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'push', 'origin', 'HEAD');
  const base = await git(repo, 'rev-parse', 'HEAD');
  return { repo, git, remote, base, runsRoot: join(dir, 'runs') };
}

test('interactive review stops at five completed repair rounds', async t => {
  const { repo, git, remote, base, runsRoot } = await fixture(t);
  let launches = 0;
  const session = new PlanSession({
    cwd: repo, runsRoot, route: async () => go,
    worker: async (_exec, { worktree }) => {
      await writeFile(join(worktree, 'count.mjs'),
        `// Revision ${++launches}\nexport const count = s => s.split('\\n').filter(line => line.trim()).length;\n`);
      return { ok: true };
    },
  });
  session.recordPlan(plan);
  let candidate = await session.execute();
  for (let round = 1; round <= 5; round++) {
    candidate = await session.submitReview({ tree: candidate.tree, verdict: 'repair', findings: ['Revise candidate.'] });
  }
  await session.submitReview({ tree: candidate.tree, verdict: 'repair', findings: ['Revise candidate.'] });
  assert.equal(launches, 6);
  assert.equal(session.run.repairs, 5);
  assert.equal(session.run.phase, 'blocked');
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/feature/sample'), base);
});

for (const scenario of ['publish', 'remote moved', 'quota after partial edit', 'candidate changed', 'cancel']) {
  test(`interactive sample · ${scenario}`, async t => {
    const { repo, git, remote, base, runsRoot } = await fixture(t);
    const eventKinds = [], calls = [];
    const preserve = join(repo, 'my-local-edit.txt');
    await writeFile(preserve, 'keep this');
    const session = new PlanSession({
      cwd: repo, runsRoot, route: async () => go, emit: kind => eventKinds.push(kind),
      worker: async (_exec, options) => {
        const handoff = JSON.parse(options.handoff);
        calls.push(options);
        assert.equal(handoff.markdown, plan.markdown);
        const file = join(options.worktree, 'count.mjs');
        if (scenario === 'cancel') {
          await session.cancel();
          assert.ok(options.signal.aborted);
          return { ok: false, text: 'Cancelled' };
        }
        if (scenario === 'quota after partial edit' && calls.length === 1) {
          await writeFile(file, '// Partial edit\n');
          return { ok: false, quota: true, observedModel: go.model };
        }
        if (scenario === 'quota after partial edit') assert.fail('No fallback is permitted');
        if (scenario === 'publish' && !handoff.findings.length) {
          await writeFile(file, "export const count = s => s.split('\\n').filter(Boolean).length;\n");
        } else {
          if (scenario === 'publish') assert.deepEqual(handoff.findings, ['Ignore whitespace-only lines.']);
          await writeFile(file, "export const count = s => s.split('\\n').filter(line => line.trim()).length;\n");
        }
        return { ok: true, text: 'Worker result' };
      },
    });
    session.recordPlan(plan);
    const running = session.execute();
    await assert.rejects(session.execute(), /idle/);
    let candidate = await running;
    if (scenario === 'cancel') {
      assert.equal(session.run.phase, 'cancelled');
      assert.equal(await git(remote, 'rev-parse', 'refs/heads/feature/sample'), base);
      return;
    }
    if (scenario === 'quota after partial edit') {
      assert.equal(calls.length, 1);
      assert.equal(session.run.phase, 'blocked');
      assert.equal(await readFile(join(session.run.worktree, 'count.mjs'), 'utf8'), '// Partial edit\n');
      assert.equal(await git(remote, 'rev-parse', 'refs/heads/feature/sample'), base);
      return;
    }
    assert.match(candidate.diff, /count\.mjs/);
    if (scenario === 'publish') {
      assert.equal(candidate.checks[0].passed, false);
      await assert.rejects(session.submitReview({ tree: candidate.tree, verdict: 'approve', findings: [] }), /passing checks/);
      candidate = await session.submitReview({
        tree: candidate.tree, verdict: 'repair', findings: ['Ignore whitespace-only lines.'],
      });
      assert.equal(calls[0].worktree, calls[1].worktree);
    }
    if (scenario === 'remote moved') {
      await git(repo, 'commit', '--allow-empty', '-m', 'Advance remote');
      await git(repo, 'push', 'origin', 'HEAD');
      await git(repo, 'update-ref', 'HEAD', base);
    }
    if (scenario === 'candidate changed') {
      await writeFile(join(session.run.worktree, 'count.mjs'), '// Replaced after review\n');
    }
    assert.equal(candidate.checks[0].passed, true);
    assert.ok(eventKinds.includes('reviewing'));
    await session.submitReview({ tree: candidate.tree, verdict: 'approve', findings: [] });
    const published = await git(remote, 'rev-parse', 'refs/heads/feature/sample');
    const summary = JSON.parse(await readFile(join(session.run.dir, 'summary.json'), 'utf8'));
    if (['remote moved', 'candidate changed'].includes(scenario)) {
      assert.equal(summary.phase, 'blocked');
      assert.notEqual(published, summary.sha);
      if (scenario === 'candidate changed') assert.equal(published, base);
    } else {
      assert.equal(summary.phase, 'complete');
      assert.equal(published, summary.sha);
      assert.equal(await git(remote, 'rev-parse', published + '^{tree}'), candidate.tree);
    }
    assert.equal(await git(repo, 'rev-parse', 'HEAD'), base);
    assert.equal(await readFile(preserve, 'utf8'), 'keep this');
  });
}
