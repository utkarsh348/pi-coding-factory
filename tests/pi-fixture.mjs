import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DEEPSEEK, DEEPSEEK_NAME } from '../extensions/core.mjs';

export const goRoute = { provider: 'opencode-go', model: DEEPSEEK, meterStatus: 'available', reason: 'Available' };

// Fake the Pi RPC process: answer get_state and prompt, then stream JSONL events.
export function piExec(handler = {}) {
  const calls = [];
  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    assert.equal(cmd, 'pi');
    const sessionDir = args[args.indexOf('--session-dir') + 1];
    const requested = args[args.indexOf('--model') + 1];
    const [provider, id] = requested.split('/');
    const sessionFile = join(sessionDir, 'fallback-session.jsonl');
    const emit = event => opts.onLine?.(JSON.stringify(event));
    const reply = event => opts.onLine?.(JSON.stringify(event));
    const commands = [];
    const prompts = [];
    const channel = {
      send(command) {
        commands.push(command);
        if (command.type === 'get_state') {
          const data = handler.state?.({ requested, provider, id, sessionDir, sessionFile, commands })
            ?? { model: { provider, id, name: requested === DEEPSEEK ? DEEPSEEK_NAME : id }, sessionFile, sessionId: 'session-1', thinkingLevel: 'medium' };
          reply({ type: 'response', id: command.id, command: 'get_state', success: true, data });
        } else if (command.type === 'prompt') {
          prompts.push(command.message);
          (handler.prompt ?? defaultPrompt)({ command, args, cwd: opts.cwd, sessionDir, emit, reply,
            requested, provider, id, prompts });
        }
      },
      close() { channel.closed = true; },
      closed: false,
    };
    opts.input?.(channel);
    return { code: handler.code ?? 0, killed: handler.killed ?? false, stdout: '', stderr: '' };
  };
  exec.calls = calls;
  return exec;
}

function defaultPrompt({ reply, command, emit, requested, provider, id, args }) {
  reply({ type: 'response', id: command.id, command: 'prompt', success: true, data: { disposition: 'started' } });
  emit({ type: 'message_end', message: {
    role: 'assistant', provider, model: id, stopReason: 'stop',
    content: [{ type: 'text', text: 'done' }], usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0 },
  } });
  emit({ type: 'agent_settled', aborted: false });
}

export const okMeters = {
  usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, { status: 'ok', percent: 30 }])),
};
export const response = data => async () => ({ ok: true, json: async () => data });
export const consoleToken = async () => 'test-token';
