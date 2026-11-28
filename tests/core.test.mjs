import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runCodex, runWorker, selectWorker } from '../extensions/core.mjs';

const okMeters = { usage: Object.fromEntries(['rolling','weekly','monthly'].map(k => [k, { status: 'ok', percent: 30 }])) };
const response = data => async () => ({ ok: true, json: async () => data });
const consoleToken = async () => ({ code: 0, stdout: JSON.stringify({ access_token: 'test-token' }) });

const codexDone = () => ({ code: 0, stdout: [
  { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
  { type: 'turn.completed' },
].map(e => JSON.stringify(e)).join('\n') });

test('Go requires Console credentials, included-only confirmation and three healthy meters', async () => {
  assert.equal((await selectWorker({ env: {} })).provider, 'codex');
  const env = { FACTORY_GO_INCLUDED_ONLY: '1' };
  assert.equal((await selectWorker({ env, exec: consoleToken, fetchUsage: response(okMeters) })).model, 'opencode-go/deepseek-v4.1-flash');
  const exhausted = structuredClone(okMeters); exhausted.usage.weekly.percent = 100;
  assert.equal((await selectWorker({ env, exec: consoleToken, fetchUsage: response(exhausted) })).provider, 'codex');
  assert.equal((await selectWorker({ env, exec: consoleToken, fetchUsage: async () => { throw Error('offline'); } })).provider, 'codex');
  assert.equal((await selectWorker({ env, exec: consoleToken, fetchUsage: response({ usage: {} }) })).provider, 'codex');
  assert.equal((await selectWorker({ env, exec: async () => ({ code: 1, stderr: 'secret' }), fetchUsage: response(okMeters) })).provider, 'codex');
  assert.equal((await selectWorker({ env, exec: async () => ({ code: 0, stdout: 'invalid' }), fetchUsage: response(okMeters) })).provider, 'codex');
});

test('Codex routing preserves shell metacharacters as data and reports failures', async () => {
  let call;
  const exec = async (...args) => { call = args; return codexDone(); };
  assert.equal((await runCodex(exec, { task: 'check $(touch bad)', cwd: '/repo', role: 'plan' })).ok, true);
  assert.equal(call[0], 'codex'); assert.equal(call[1][2], 'gpt-6.1-terra');
  assert.ok(call[1].at(-1).includes('$(touch bad)'));
  assert.equal((await runCodex(exec, { task: '  ', cwd: '/repo' })).ok, false);
  assert.equal((await runCodex(async () => ({ code: 0, killed: true }), { task: 'x', cwd: '/repo' })).ok, false);
  assert.equal((await runCodex(async () => { throw Error('missing'); }, { task: 'x', cwd: '/repo' })).ok, false);
});

function realExec(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { cwd: opts.cwd, env: { ...process.env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Test', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 'test@example.invalid' } });
    let stdout = '', stderr = ''; p.stdout.on('data', x => stdout += x); p.stderr.on('data', x => stderr += x); p.on('error', reject); p.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('worker changes a separate worktree and leaves dirty checkout untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-test-')); const repo = join(dir, 'repo');
  try {
    await import('node:fs/promises').then(fs => fs.mkdir(repo));
    for (const args of [['init'], ['add', 'file.txt'], ['commit', '-m', 'fixture']]) {
      if (args[0] === 'add') await writeFile(join(repo, 'file.txt'), 'committed');
      const result = await realExec('git', args, { cwd: repo }); assert.equal(result.code, 0, result.stderr);
    }
    await writeFile(join(repo, 'file.txt'), 'original dirty');
    let workerCall;
    const exec = async (cmd, args, opts) => {
      if (cmd === 'codex') { workerCall = { args, opts }; await writeFile(join(opts.cwd, 'file.txt'), 'worker change'); return codexDone(); }
      return realExec(cmd, args, opts);
    };
    const result = await runWorker(exec, { task: 'change file', cwd: repo, env: {}, worktreeRoot: join(dir, 'worktrees') });
    assert.equal(result.ok, true); assert.equal(result.provider, 'codex');
    assert.equal(await readFile(join(repo, 'file.txt'), 'utf8'), 'original dirty');
    assert.equal(await readFile(join(result.worktree, 'file.txt'), 'utf8'), 'worker change');
    assert.ok(workerCall.args.includes('gpt-6-luna'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a failed worker is not retried and its worktree is reported', async () => {
  const calls = [];
  const exec = async (cmd, args) => { calls.push(cmd); return cmd === 'git' ? { code: 0, stdout: '/repo' } : { code: 1, stderr: 'worker failed' }; };
  const fs = { mkdir: async () => {}, mkdtemp: async () => '/tmp/factory-worktree' };
  const result = await runWorker(exec, { task: 'fix', cwd: '/repo', env: {}, fs, worktreeRoot: '/tmp' });
  assert.equal(result.ok, false); assert.equal(result.worktree, '/tmp/factory-worktree');
  assert.deepEqual(calls, ['git', 'git', 'codex']);
});

test('failed worktree creation never starts a worker', async () => {
  let count = 0;
  const exec = async () => ({ code: ++count === 1 ? 0 : 1, stderr: 'git error' });
  const fs = { mkdir: async () => {}, mkdtemp: async () => '/tmp/factory-worktree' };
  const result = await runWorker(exec, { task: 'fix', cwd: '/repo', env: {}, fs, worktreeRoot: '/tmp' });
  assert.equal(result.ok, false); assert.equal(count, 2);
});

test('healthy included Go capacity dispatches DeepSeek in the worktree', async () => {
  let call;
  const exec = async (cmd, args, opts) => {
    if (cmd === 'git') return { code: 0, stdout: '/repo' };
    if (cmd === 'pnpm') return consoleToken();
    call = { cmd, args, opts };
    return { code: 0, stdout: JSON.stringify({ type: 'message_end', message: {
      role: 'assistant', provider: 'opencode-go', model: 'deepseek-v4.1-flash', stopReason: 'stop', content: [{ type: 'text', text: 'done' }],
    } }) };
  };
  const fs = { mkdir: async () => {}, mkdtemp: async () => '/tmp/factory-worktree' };
  const env = { FACTORY_GO_INCLUDED_ONLY: '1' };
  const result = await runWorker(exec, { task: 'fix', cwd: '/repo', env, fs, worktreeRoot: '/tmp', fetchUsage: response(okMeters) });
  assert.equal(result.provider, 'opencode-go');
  assert.match(result.text, /model: opencode-go\/deepseek-v4\.1-flash/);
  assert.equal(call.cmd, 'pi');
  assert.deepEqual(call.args.slice(0, 8), ['--no-session', '--no-mcp', '--no-approve', '--tools', 'read,edit,write,bash', '--mode', 'json', '--model']);
  assert.equal(result.ok, true);
  assert.equal(call.opts.cwd, '/tmp/factory-worktree');
});
