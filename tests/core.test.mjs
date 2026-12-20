import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { execute, LUNA, runPiReadOnly, runPiWorker, runWorker, selectWorker, SOL, DEEPSEEK, probePiModel, DEEPSEEK_NAME } from '../extensions/core.mjs';
import { consoleToken, okMeters, piExec, response, goRoute } from './pi-fixture.mjs';

test('Go uses the Pi credential and blocks when capacity cannot be confirmed', async () => {
  assert.equal((await selectWorker()).meterStatus, 'credentials-unavailable');
  assert.equal((await selectWorker({ getGoAuth: consoleToken, fetchUsage: response(okMeters) })).model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal((await selectWorker({ getGoAuth: async () => ({ apiKey: 'from-auth' }), fetchUsage: response(okMeters) })).provider, 'opencode-go');
  const nested = await selectWorker({
    getGoAuth: async () => ({ auth: { apiKey: 'fixture-pi-key' }, source: 'provider' }),
    fetchUsage: async (url, options) => {
      assert.equal(url, 'https://opencode.ai/inference/go/v1/usage');
      assert.equal(options.headers.Authorization, 'Bearer fixture-pi-key');
      return response(okMeters)();
    },
  });
  assert.equal(nested.provider, 'opencode-go');
  const exhausted = structuredClone(okMeters); exhausted.usage.weekly.percent = 100;
  const blocked = await selectWorker({ getGoAuth: consoleToken, fetchUsage: response(exhausted) });
  assert.equal(blocked.model, DEEPSEEK);
  assert.equal(blocked.meterStatus, 'exhausted');
  assert.equal(blocked.meters.weekly.percent, 100);
  exhausted.usage.weekly.status = 'rate-limited';
  const limited = await selectWorker({ getGoAuth: consoleToken, fetchUsage: response(exhausted) });
  assert.equal(limited.meterStatus, 'exhausted');
  assert.equal(limited.meters.weekly.status, 'rate-limited');
  assert.equal((await selectWorker({ getGoAuth: consoleToken, fetchUsage: async () => { throw Error('offline'); } })).meterStatus, 'unknown');
  assert.equal((await selectWorker({ getGoAuth: consoleToken, fetchUsage: response({ usage: {} }) })).meterStatus, 'unknown');
  assert.equal((await selectWorker({ getGoAuth: async () => undefined, fetchUsage: response(okMeters) })).meterStatus, 'credentials-unavailable');
});

test('every delegated role launches Pi RPC with a resolved model before prompting', async () => {
  const plan = piExec();
  assert.equal((await runPiReadOnly(plan, { task: 'plan it', cwd: '/repo', role: 'plan' })).ok, true);
  const [{ args }] = plan.calls;
  assert.equal(args[args.indexOf('--mode') + 1], 'rpc');
  assert.ok(args.includes('--no-extensions'));
  assert.ok(args.includes('--no-mcp'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,find,ls');
  assert.equal(args[args.indexOf('--model') + 1], 'openai-codex/gpt-6.2-sol');
  assert.equal((await runPiReadOnly(piExec(), { task: 'review it', cwd: '/repo', role: 'review' })).observedModel, 'openai-codex/' + SOL);
  assert.equal((await runPiReadOnly(piExec(), { task: 'probe', cwd: '/repo', role: 'integration' })).observedModel, LUNA);

  const worker = await runPiWorker(piExec(), { route: goRoute, handoff: 'task', worktree: '/tmp' });
  assert.equal(worker.ok, true);
});

test('a wrong model, a missing session, and a handled prompt all fail closed', async () => {
  const wrong = await runPiReadOnly(piExec({
    state: () => ({ model: { provider: 'openai-codex', id: 'other' }, sessionFile: '/tmp/session.jsonl', sessionId: 's' }),
  }), { task: 'plan', cwd: '/repo', role: 'plan' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.text, /could not select/i);

  const missing = await runPiReadOnly(piExec({
    state: ({ sessionDir }) => ({ model: { provider: 'openai-codex', id: SOL }, sessionFile: '/tmp/outside.jsonl', sessionId: 's' }),
  }), { task: 'plan', cwd: '/repo', role: 'plan' });
  assert.equal(missing.ok, false);
  assert.match(missing.text, /session/i);

  const handled = await runPiReadOnly(piExec({
    prompt: ({ reply, command }) => reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'handled' } }),
  }), { task: 'plan', cwd: '/repo', role: 'plan' });
  assert.equal(handled.ok, false);
  assert.match(handled.text, /did not start/i);
});

test('adapter records native usage from completed turns and compaction', async () => {
  const usage = { input: 20, output: 7, cacheRead: 5, cacheWrite: 1, totalTokens: 33, reasoning: 2 };
  const result = await runPiWorker(piExec({
    prompt: ({ reply, command, emit, provider, id }) => {
      reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'message_end', message: {
        role: 'assistant', provider, model: id, stopReason: 'stop',
        content: [{ type: 'text', text: 'done' }], usage,
      } });
      emit({ type: 'compaction_end', result: { usage: { input: 4, output: 1 } } });
      emit({ type: 'agent_settled', aborted: false });
    },
  }), { route: goRoute, handoff: 'task', worktree: '/tmp' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage.records, [
    usage,
    { input: 4, output: 1 },
  ]);
});

test('quota exhaustion is distinct from a generic provider error', async () => {
  for (const [errorMessage, quota] of [['Weekly usage limit reached', true], ['429 Too Many Requests', false]]) {
    const result = await runPiWorker(piExec({
      prompt: ({ reply, command, emit, provider, id }) => {
        reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
        emit({ type: 'message_end', message: { role: 'assistant', provider, model: id, stopReason: 'error', errorMessage } });
        emit({ type: 'agent_settled', aborted: false });
      },
    }), { route: goRoute, handoff: 'task', worktree: '/tmp' });
    assert.equal(result.ok, false);
    assert.equal(result.quota, quota);
  }
});

test('service verification requires a connected Pi MCP read and an observed call', async () => {
  const invalid = await runPiReadOnly(piExec(), { task: 'probe', cwd: '/repo', role: 'integration', service: 'vercel' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.text, /MCP server/i);

  const serviceTools = ['mcp__vercel__get_deployment'];
  const unavailable = await runPiReadOnly(piExec({
    prompt: ({ reply, command, prompts }) => {
      assert.deepEqual(prompts, ['/factory-service-ready']);
      reply({ type: 'response', id: command.id, success: true, data: { disposition: 'handled' } });
    },
  }), { task: 'probe', cwd: '/repo', role: 'integration', service: 'vercel', serviceTools });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.text, /No permitted MCP read tools/);

  const exec = piExec({
    prompt: ({ reply, command, emit, provider, id }) => {
      if (command.message === '/factory-service-ready') {
        emit({ type: 'extension_ui_request', method: 'notify', message: 'Factory MCP reads ready.' });
        return reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
      }
      reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
      emit({ type: 'tool_execution_start', toolName: 'mcp__vercel__get_deployment' });
      emit({ type: 'tool_execution_end', toolName: 'mcp__vercel__get_deployment', isError: false });
      emit({ type: 'message_end', message: {
        role: 'assistant', provider, model: id, stopReason: 'stop', content: [{ type: 'text', text: 'Target matched.' }],
      } });
      emit({ type: 'agent_settled', aborted: false });
    },
  });
  const result = await runPiReadOnly(exec, { task: 'probe', cwd: '/repo', role: 'integration', service: 'vercel',
    serviceTools });
  assert.equal(result.ok, true);
  assert.match(result.text, /MCP reads observed: mcp__vercel__get_deployment/);
  const args = exec.calls[0].args;
  assert.ok(args.includes('builtin:mcp'));
  assert.equal(args[args.indexOf('--factory-service-tools') + 1], 'mcp__vercel__get_deployment');
});

test('a cancelled or timed-out child is not a successful turn', async () => {
  const controller = new AbortController();
  controller.abort();
  const cancelled = await runPiWorker(piExec({ killed: true }), { route: goRoute, handoff: 'task', worktree: '/tmp', signal: controller.signal });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.text, /cancelled/i);
  const timed = await runPiWorker(piExec({ killed: true }), { route: goRoute, handoff: 'task', worktree: '/tmp' });
  assert.equal(timed.ok, false);
  assert.match(timed.text, /timed out/i);
});

function realExec(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { cwd: opts.cwd, env: { ...process.env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Test', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 'test@example.invalid' } });
    let stdout = '', stderr = ''; p.stdout.on('data', x => stdout += x); p.stderr.on('data', x => stderr += x); p.on('error', reject); p.on('close', code => resolve({ code, stdout, stderr }));
  });
}

function fakeWorktreePi({ file = 'file.txt', change = 'worker change' } = {}) {
  return piExec({
    prompt: ({ reply, command, cwd, emit, provider, id }) => {
      reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, file), change);
      emit({ type: 'message_end', message: { role: 'assistant', provider, model: id, stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } });
      emit({ type: 'agent_settled', aborted: false });
    },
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
    const pi = fakeWorktreePi();
    const exec = async (cmd, args, opts) => {
      if (cmd === 'pi') return pi(cmd, args, opts);
      return realExec(cmd, args, opts);
    };
    const result = await runWorker(exec, { task: 'change file', cwd: repo, worktreeRoot: join(dir, 'worktrees'), getGoAuth: consoleToken, fetchUsage: response(okMeters) });
    assert.equal(result.ok, true); assert.equal(result.provider, 'opencode-go');
    assert.equal(await readFile(join(repo, 'file.txt'), 'utf8'), 'original dirty');
    assert.equal(await readFile(join(result.worktree, 'file.txt'), 'utf8'), 'worker change');
    assert.equal(pi.calls[0].args[pi.calls[0].args.indexOf('--model') + 1], DEEPSEEK);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a failed worker is not retried and its worktree is reported', async () => {
  const calls = [];
  const exec = async (cmd, args) => { calls.push(cmd); return cmd === 'git' ? { code: 0, stdout: '/repo' } : { code: 1, stderr: 'worker failed' }; };
  const fs = { mkdir: async () => {}, mkdtemp: async () => '/tmp/factory-worktree' };
  const result = await runWorker(exec, { task: 'fix', cwd: '/repo', fs, worktreeRoot: '/tmp', getGoAuth: consoleToken, fetchUsage: response(okMeters) });
  assert.equal(result.ok, false); assert.equal(result.worktree, '/tmp/factory-worktree');
  assert.deepEqual(calls, ['git', 'git', 'git', 'pi']);
});

test('failed worktree creation never starts a worker', async () => {
  let count = 0;
  const exec = async () => ({ code: ++count === 1 ? 0 : 1, stderr: 'git error' });
  const fs = { mkdir: async () => {}, mkdtemp: async () => '/tmp/factory-worktree' };
  const result = await runWorker(exec, { task: 'fix', cwd: '/repo', fs, worktreeRoot: '/tmp', getGoAuth: consoleToken, fetchUsage: response(okMeters) });
  assert.equal(result.ok, false); assert.equal(count, 2);
});

test('healthy included Go capacity dispatches DeepSeek in the worktree', async () => {
  const worktree = await mkdtemp(join(tmpdir(), 'factory-go-'));
  try {
    const pi = fakeWorktreePi();
    const exec = async (cmd, args, opts) => {
      if (cmd === 'git') return { code: 0, stdout: '/repo' };
      return pi(cmd, args, opts);
    };
    const fs = { mkdir: async () => {}, mkdtemp: async () => worktree };
    const result = await runWorker(exec, { task: 'fix', cwd: '/repo', fs, worktreeRoot: '/tmp',
      fetchUsage: response(okMeters), getGoAuth: consoleToken });
    assert.equal(result.provider, 'opencode-go');
    assert.match(result.text, /model: opencode-go\/deepseek-v4\.1-flash/);
    const [{ cmd, args }] = pi.calls;
    assert.equal(cmd, 'pi');
    assert.ok(args.includes('--no-extensions'));
    assert.match(args[args.indexOf('--extension') + 1], /opencode-console.*pi-extension\.js$/);
    assert.equal(result.ok, true);
  } finally {
    await rm(worktree, { recursive: true, force: true });
  }
});

test('the worker routes a Pi stdout stream through the real execute adapter', async () => {
  const script = [
    "process.stdin.setEncoding('utf8');let b='';",
    "process.stdin.on('data',c=>{b+=c;const ls=b.split('\\n');b=ls.pop();for(const l of ls){const e=JSON.parse(l);",
    "if(e.type==='get_state')process.stdout.write(JSON.stringify({type:'response',id:e.id,command:'get_state',success:true,data:{model:{provider:'opencode-go',id:'deepseek-v4.1-flash',name:'DeepSeek V4.1 Flash 1214'},sessionFile:process.argv[1]+'/s.jsonl',sessionId:'s',thinkingLevel:'medium'}})+'\\n');",
    "else if(e.type==='prompt'){process.stdout.write(JSON.stringify({type:'response',id:e.id,command:'prompt',success:true,data:{disposition:'started'}})+'\\n');",
    "process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'opencode-go',model:'deepseek-v4.1-flash',stopReason:'stop',content:[{type:'text',text:'done'}],usage:{input:12,output:4}}})+'\\n');",
    "process.stdout.write(JSON.stringify({type:'agent_settled',aborted:false})+'\\n');}}});",
  ].join('');
  const exec = async (cmd, args, opts) => {
    const sessionDir = args[args.indexOf('--session-dir') + 1];
    return execute(process.execPath, ['-e', script, sessionDir], opts);
  };
  const result = await runPiWorker(exec, { route: goRoute, handoff: 'task', worktree: '/tmp' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage.records, [{ input: 12, output: 4 }]);
});

test('worker never prompts a fallback or an unexpected DeepSeek version', async () => {
  const exec = piExec();
  assert.equal((await runWorker(exec, {task: 'fix', cwd: '/repo'})).meterStatus, 'credentials-unavailable');
  assert.equal((await runPiWorker(exec, {route: {model: LUNA}, handoff: 'task', worktree: '/tmp'})).ok, false);
  assert.equal(exec.calls.length, 0);
  const wrong = piExec({
    state: ({ provider, id, sessionFile }) => ({ model: { provider, id, name: 'DeepSeek V4.1 Flash' }, sessionFile, sessionId: 's' }),
    prompt: () => assert.fail('Unexpected model must not receive a prompt'),
  });
  const result = await runPiWorker(wrong, {route: goRoute, handoff: 'task', worktree: '/tmp'});
  assert.equal(result.ok, false);
  assert.match(result.text, /Expected DeepSeek V4.1 Flash/);
});

test('preflight detects a changed Go alias without sending a model prompt', async () => {
  const fake = name => async (cmd, args, opts) => {
    assert.equal(cmd, 'pi');
    assert.ok(args.includes('--no-session'));
    let closed = false;
    opts.input({
      send(request) {
        assert.equal(request.type, 'get_state');
        opts.onLine(JSON.stringify({ type: 'response', id: request.id, success: true,
          data: { model: { provider: 'opencode-go', id: 'deepseek-v4.1-flash', name } } }));
      },
      close() { closed = true; },
    });
    assert.ok(closed);
    return { code: 0 };
  };
  assert.equal((await probePiModel(fake(DEEPSEEK_NAME), { model: DEEPSEEK })).ok, true);
  const wrong = await probePiModel(fake('Different DeepSeek build'), { model: DEEPSEEK });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /Different DeepSeek build/);
});
