import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute } from '../extensions/core.mjs';
import { goRoute } from './pi-fixture.mjs';
import { factory, parseCommand, validatePlan } from '../extensions/workflow.mjs';

test('command parsing rejects ambiguous selectors and validates safe plan paths and dependencies', () => {
  assert.equal(parseCommand('run --plan docs.md --link 18').link, '18');
  assert.throws(() => parseCommand('run --issues 18 --link 18'));
  assert.equal(parseCommand('plan --plan "docs/my notes.md"').plan, 'docs/my notes.md');
  assert.throws(() => parseCommand('run --issues 12 --label ready'));
  assert.throws(() => parseCommand('list --limit -1'));
  const task = { id: 'a', task: 'change', dependsOn: [], files: ['file'], acceptance: ['checked'], checks: [0] };
  const source = { issues: [], checks: [['node', '--test']] };
  assert.deepEqual(validatePlan({ tasks: [task] }, source), [task]);
  for (const file of ['../outside', '.env.local', 'data/private', '/tmp/outside']) {
    assert.throws(() => validatePlan({ tasks: [{ ...task, files: [file] }] }, source));
  }
  assert.throws(() => validatePlan({ tasks: [{ ...task, dependsOn: ['a'] }] }, source), /cycle/);
  assert.throws(() => validatePlan({ tasks: [{ ...task, issue: 99 }] }, source), /mapping/);
});

test('natural language runs the workflow and explicit plan previews', () => {
  const prompt = 'Add a "--dry-run" option and test its output.';
  for (const input of [prompt, 'run ' + prompt]) assert.deepEqual(parseCommand(input), { action: 'run', prompt, limit: 5 });
  assert.deepEqual(parseCommand('plan ' + prompt), { action: 'plan', prompt, limit: 5 });
  assert.equal(parseCommand('plan --prompt "Add a dry-run option"').prompt, 'Add a dry-run option');
  assert.equal(parseCommand('plan Preserve an unmatched " in the example').prompt, 'Preserve an unmatched " in the example');
  assert.equal(parseCommand('run --prompt "Add a dry-run option"').action, 'run');
  assert.equal(parseCommand('run Add a dry-run option').action, 'run');
  assert.throws(() => parseCommand('run --prompt "Add a dry-run option" --issues 12'));
  assert.throws(() => parseCommand('list --prompt "Add a dry-run option"'));
  assert.throws(() => parseCommand('plan --promt "Add a dry-run option"'));
  assert.throws(() => parseCommand('plan ' + 'x'.repeat(32001)), /32,000/);
});

test('noninteractive child receives EOF, and a running child can be cancelled', async () => {
  const e = await execute(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end",()=>console.log("closed"))']);
  assert.equal(e.stdout.trim(), 'closed');
  const controller = new AbortController();
  const child = execute(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { signal: controller.signal });
  controller.abort();
  assert.equal((await child).killed, true);
  const timed = await execute(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { timeout: 40 });
  assert.equal(timed.killed, true);
});

for (const mode of ['success', 'out-of-scope', 'checks fail', 'branch moves',
  'destination moves', 'multiple push URLs', 'metered worker failure', 'fifth repair approves',
  'repair limit reached', 'invalid verdict']) {
  test(`workflow publication: ${mode}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-workflow-test-'));
    const repo = join(dir, 'repo'), remote = join(dir, 'remote'), runsRoot = join(dir, 'runs');
    const otherRemote = join(dir, 'other-remote');
    await mkdir(repo);
    async function git(cwd, ...args) {
      const r = await execute('git', args, { cwd });
      assert.equal(r.code, 0, r.stderr);
      return r.stdout.trim();
    }
    try {
      await git(dir, 'init', '--bare', remote);
      await git(repo, 'init', '-b', 'feature');
      await git(repo, 'config', 'user.name', 'Factory test');
      await git(repo, 'config', 'user.email', 'fixture@example.invalid');
      await writeFile(join(repo, '.factory.json'), JSON.stringify({
        checks: [[process.execPath, '-e', mode === 'checks fail' ? 'process.exit(5)' : 'process.exit(0)']],
      }));
      await writeFile(join(repo, 'dirty.txt'), 'committed');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-m', 'fixture');
      await git(repo, 'remote', 'add', 'origin', remote);
      await git(repo, 'push', '-u', 'origin', 'feature');
      const base = await git(repo, 'rev-parse', 'HEAD');
      const natural = ['fifth repair approves', 'repair limit reached'].includes(mode);
      const prompt = 'Add first.txt and check its content.';
      await writeFile(join(repo, 'dirty.txt'), 'original edits');
      const dirtyChecks = JSON.stringify({ checks: [[process.execPath, '-e', 'process.exit(23)']] });
      if (mode === 'success') await writeFile(join(repo, '.factory.json'), dirtyChecks);
      if (['destination moves', 'multiple push URLs'].includes(mode)) {
        await git(dir, 'clone', '--bare', remote, otherRemote);
      }
      const tasks = [
        { id: 'first', issue: 12, task: 'Add first', dependsOn: [], files: ['first.txt'], acceptance: ['first written'], checks: [0] },
        { id: 'second', issue: 12, task: 'Add second', dependsOn: ['first'], files: ['second.txt'], acceptance: ['second written'], checks: [0] },
      ];
      if (mode === 'success') tasks.push(
        { id: 'parallel', issue: 12, task: 'Add parallel', dependsOn: [], files: ['parallel.txt'], acceptance: ['parallel written'], checks: [0] },
      );
      if (natural) {
        tasks.length = 1;
        tasks[0].issue = null;
      }
      const started = [];
      const worktrees = new Set();
      let repairs = 0, reviews = 0, comments = 0;
      const agents = {
        async runPiReadOnly(_exec, { role, task }) {
          if (role === 'plan') {
            if (natural) assert.ok(task.includes(JSON.stringify(prompt)));
            if (mode === 'multiple push URLs') {
              await git(repo, 'remote', 'set-url', '--add', '--push', 'origin', remote);
              await git(repo, 'remote', 'set-url', '--add', '--push', 'origin', otherRemote);
            }
            return { ok: true, answer: JSON.stringify({ tasks }), model: 'planner' };
          }
          assert.match(task, /diff --git/);
          assert.match(task, /Request edits only to approved files/);
          reviews++;
          if (mode === 'invalid verdict') return { ok: true, answer: '{"verdict":"maybe","findings":[]}', model: 'planner' };
          if (natural && (repairs < 5 || mode === 'repair limit reached')) {
            return { ok: true, answer: JSON.stringify({ verdict: 'repair', findings: ['Repair ' + (repairs + 1)] }) };
          }
          if (mode === 'success' && !repairs && task.includes('a/first.txt')) return { ok: true, answer: '{"verdict":"repair","findings":["Improve evidence"]}' };
          if (mode === 'branch moves') {
            const next = await git(repo, 'commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'remote advanced');
            await git(repo, 'push', 'origin', next + ':refs/heads/feature');
          }
          if (mode === 'destination moves') await git(repo, 'remote', 'set-url', 'origin', otherRemote);
          return { ok: true, answer: '{"verdict":"approve","findings":[]}' };
        },
        async runWorker(_exec, { base: workerBase, worktree, task }) {
          const { files, findings } = JSON.parse(task);
          started.push(files[0]);
          if (mode === 'metered worker failure') {
            return { ok: false, worktree, model: 'fixture', usage: {
              source: 'pi-json', sessionId: 'failed-fixture', records: [{ input: 11, output: 0 }],
            } };
          }
          if (findings) {
            repairs++;
            assert.ok(worktree);
          }
          if (!worktree) {
            worktree = await mkdtemp(join(dir, 'worker-'));
            await git(repo, 'worktree', 'add', '--detach', worktree, workerBase);
          }
          worktrees.add(worktree);
          if (natural && findings) assert.equal(findings, 'Repair ' + repairs);
          if (mode === 'success' && files[0] === 'first.txt' && !findings) {
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.ok(started.includes('parallel.txt'), 'the disjoint worker should already be running');
          }
          if (files[0] === 'second.txt') assert.equal(await readFile(join(worktree, 'first.txt'), 'utf8'), 'first.txt repaired');
          await writeFile(join(worktree, mode === 'out-of-scope' ? 'outside.txt' : files[0]),
            natural ? String(repairs) : files[0] + (findings ? ' repaired' : ''));
          return { ok: true, worktree, model: 'fixture', text: 'check evidence' };
        },
      };
      const exec = async (name, args, options) => {
        if (name === 'git' && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'git@github.com:fixture/repo.git' };
        if (name !== 'gh') return execute(name, args, options);
        assert.equal(natural, false, 'a natural-language request must not call GitHub');
        if (args[0] === 'repo') { assert.equal(args[2], 'github.com/fixture/repo'); return { code: 0, stdout: '{"nameWithOwner":"fixture/repo"}' }; }
        if (args[1] === 'view') return { code: 0, stdout: '{"number":12,"state":"OPEN","title":"Fixture"}' };
        comments++;
        assert.match(await readFile(args.at(-1), 'utf8'), /second: integrated/);
        return { code: 0, stdout: '' };
      };
      const context = { cwd: repo, agents, exec, runsRoot, preflight: async () => goRoute };
      if (mode === 'fifth repair approves') {
        assert.deepEqual(JSON.parse(await factory('plan ' + prompt, context)), { tasks });
        assert.equal(await factory('plan ' + prompt, {
          ...context, renderPlan: ({ tasks, checks }) => {
            assert.ok(checks[0].length);
            return 'Plan · ' + tasks[0].id;
          },
        }), 'Plan · first');
        assert.deepEqual(started, []);
        assert.equal(await git(remote, 'rev-parse', 'feature'), base);
      }
      const report = await factory(natural ? prompt : 'run --issues 12', context);
      assert.equal(await readFile(join(repo, 'dirty.txt'), 'utf8'), 'original edits');
      assert.equal(await git(repo, 'rev-parse', 'HEAD'), base);
      if (natural) {
        assert.equal(repairs, 5);
        assert.equal(reviews, 6);
        assert.equal(started.length, 6);
        assert.equal(worktrees.size, 1);
        if (mode === 'fifth repair approves') {
          assert.match(report, /first: integrated/);
          assert.equal(await git(remote, 'show', 'feature:first.txt'), '5');
        } else {
          assert.match(report, /first: blocked.*after 5 repair rounds/);
          assert.equal(await git(remote, 'rev-parse', 'feature'), base);
        }
      } else if (mode === 'success') {
        assert.match(report, /second: integrated/);
        assert.equal(await git(remote, 'show', 'feature:second.txt'), 'second.txt');
        assert.equal(repairs, 1);
        assert.equal(comments, 1);
        assert.equal(await git(remote, 'show', 'feature:parallel.txt'), 'parallel.txt');
        assert.equal(await readFile(join(repo, '.factory.json'), 'utf8'), dirtyChecks);
        const summary = JSON.parse(await readFile(join(runsRoot, (await readdir(runsRoot))[0], 'summary.json'), 'utf8'));
        assert.equal(summary.attempts.length, 9);
        assert.equal(new Set(summary.attempts.map(attempt => attempt.id)).size, 9);
        assert.equal(summary.attempts[0].phase, 'planning');
        assert.equal(summary.attempts.filter(attempt => attempt.phase === 'repair').length, 1);
        const worker = summary.attempts.find(attempt => attempt.phase === 'implementation');
        assert.equal(worker.requestedModel, 'fixture');
        assert.equal(worker.observedModel, null);
        assert.equal(worker.usage, null);
      } else {
        assert.match(report, /blocked/);
        assert.equal(comments, 0);
        if (mode !== 'branch moves') assert.equal(await git(remote, 'rev-parse', 'feature'), base);
        else assert.equal(await git(remote, 'log', '-1', '--format=%s', 'feature'), 'remote advanced');
        if (['destination moves', 'multiple push URLs'].includes(mode)) {
          assert.equal(await git(otherRemote, 'rev-parse', 'feature'), base);
        }
        if (mode === 'invalid verdict') assert.match(report, /Invalid planner review verdict/);
        if (mode === 'metered worker failure') {
          const summary = JSON.parse(await readFile(join(runsRoot, (await readdir(runsRoot))[0], 'summary.json'), 'utf8'));
          assert.equal(summary.attempts.length, 2);
          assert.equal(summary.attempts[1].outcome, 'failed');
          assert.deepEqual(summary.attempts[1].usage.records, [{ input: 11, output: 0 }]);
          assert.equal(reviews, 0);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const scenario of ['main success', 'repair failed check', 'partial failure', 'omitted check',
  'cancel verification', 'unavailable worker', 'model changed', 'no progress', 'check mutates files', 'repair whitespace']) {
  test(`one-command factory: ${scenario}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-main-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo'), remote = join(dir, 'remote.git'), runsRoot = join(dir, 'runs');
    await mkdir(repo);
    async function git(cwd, ...args) {
      const result = await execute('git', args, { cwd });
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    }
    await git(dir, 'init', '--bare', remote);
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'config', 'user.name', 'Test');
    await git(repo, 'config', 'user.email', 'test@example.invalid');
    const check = scenario === 'check mutates files'
      ? 'require("fs").writeFileSync("first.txt", "changed by check")'
      : 'if(require("fs").readFileSync("first.txt","utf8") !== "correct") process.exit(1)';
    const config = { checks: [scenario === 'repair whitespace' ? ['git', 'diff', '--check'] : [process.execPath, '-e', check],
      [process.execPath, '-e', scenario === 'omitted check' ? 'process.exit(9)' : 'process.exit(0)']] };
    await writeFile(join(repo, '.factory.json'), JSON.stringify(config));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'base');
    await git(repo, 'remote', 'add', 'origin', remote);
    await git(repo, 'push', 'origin', 'main');
    const base = await git(repo, 'rev-parse', 'HEAD');
    const tasks = [{ id: 'first', task: 'Write first', issue: null, files: ['first.txt'],
      acceptance: ['first is correct'], dependsOn: [], checks: [0] }];
    if (scenario === 'partial failure') tasks.push({ ...tasks[0], id: 'second',
      files: ['second.txt'], dependsOn: ['first'], task: 'Write second' });
    const controller = new AbortController();
    const progress = [];
    let plans = 0, reviews = 0, workers = 0, repairHandoff;
    const agents = {
      async runPiReadOnly(_exec, { role, task }) {
        if (role === 'plan') {
          plans++;
          return { ok: true, answer: JSON.stringify({ tasks }) };
        }
        reviews++;
        if (['repair failed check', 'repair whitespace'].includes(scenario) && reviews === 1) {
          assert.match(task, /"passed":false/);
        }
        // Even an incorrect approval cannot publish a failed check.
        return { ok: true, answer: '{"verdict":"approve","findings":[]}' };
      },
      async runWorker(_exec, { worktree, task, repair }) {
        workers++;
        const handoff = JSON.parse(task);
        if (handoff.files[0] === 'second.txt') return { ok: false, worktree, text: 'fixture failure' };
        if (repair) repairHandoff = handoff;
        const broken = scenario === 'no progress' || (scenario === 'repair failed check' && !repair);
        await writeFile(join(worktree, 'first.txt'), scenario === 'repair whitespace' && !repair ? 'trailing whitespace  \n' : broken ? 'broken' : 'correct');
        return { ok: true, worktree };
      },
    };
    const exec = async (name, args, opts) => {
      if (scenario === 'cancel verification' && name === process.execPath) {
        controller.abort();
        return { killed: true };
      }
      return execute(name, args, opts);
    };
    const context = { cwd: repo, exec, agents, runsRoot, signal: controller.signal,
      progress: message => progress.push(message),
      preflight: async () => scenario === 'unavailable worker'
        ? { ...goRoute, meterStatus: 'exhausted', reason: 'Go allowance exhausted' } : scenario === 'model changed'
          ? { ...goRoute, ok: false, reason: 'Unexpected model build' } : goRoute };
    if (['unavailable worker', 'model changed'].includes(scenario)) {
      await assert.rejects(factory('Build the sample', context), /Go allowance exhausted|Unexpected model build/);
      assert.equal(plans, 0);
      assert.equal(workers, 0);
    } else {
      const report = await factory('Build the sample', context);
      assert.equal(plans, 1);
      assert.ok(progress.some(message => message.includes('first')));
      if (['main success', 'repair failed check', 'repair whitespace'].includes(scenario)) {
        assert.match(report, /Factory published/);
        assert.match(report, /Final checks: 2\/2 passed/);
        const published = await git(remote, 'rev-parse', 'main');
        assert.notEqual(published, base);
        assert.equal(await git(repo, 'rev-parse', 'HEAD'), published);
        assert.equal(await git(repo, 'rev-parse', 'origin/main'), published);
        assert.equal(await readFile(join(repo, 'first.txt'), 'utf8'), 'correct');
        if (['repair failed check', 'repair whitespace'].includes(scenario)) {
          assert.equal(workers, 2);
          assert.equal(reviews, 2);
          assert.equal(repairHandoff.previousChecks[0].passed, false);
        }
        return;
      }
      assert.match(report, /blocked|cancelled/i);
      if (scenario === 'no progress') assert.equal(workers, 2);
      if (scenario === 'partial failure') assert.match(report, /first: integrated/);
      if (scenario === 'omitted check') assert.match(report, /Final verification failed/);
    }
    assert.equal(await git(remote, 'rev-parse', 'main'), base);
    assert.equal(await git(repo, 'rev-parse', 'HEAD'), base);
  });
}
