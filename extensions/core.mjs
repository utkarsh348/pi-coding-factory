import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const MAX_TASK = 8000;
const MAX_OUTPUT = 30000;
const TIMEOUT = 600000;

export function validTask(task) {
  return typeof task === 'string' && task.trim().length > 0 && task.length <= MAX_TASK;
}

export async function runCodex(exec, { task, cwd, signal, role = 'integration' }) {
  if (!validTask(task) || !['integration', 'plan'].includes(role)) return { ok: false, text: 'Invalid task or role.' };
  const model = role === 'plan' ? 'gpt-6.1-terra' : 'gpt-6-luna';
  const prompt = `Perform a read-only ${role} task. Do not change files or remote resources, send messages, or deploy. Report evidence, tools used, model, and blockers.\n\n${task}`;
  return invoke(exec, 'codex', ['exec', '-m', model, '-s', 'read-only', '-C', cwd, '--', prompt], { cwd, signal, timeout: TIMEOUT }, { model, role });
}

async function invoke(exec, cmd, args, options, meta = {}) {
  try {
    const result = await exec(cmd, args, options);
    const ok = result.code === 0 && !result.killed;
    return { ...meta, ok, exitCode: result.code, text: `${ok ? 'Completed' : `Failed (exit ${result.code}, killed ${Boolean(result.killed)})`}\n${(result.stdout || '').slice(-MAX_OUTPUT)}\n${(result.stderr || '').slice(-4000)}` };
  } catch (e) {
    return { ...meta, ok: false, text: `Could not run ${cmd}: ${String(e)}` };
  }
}

export async function selectWorker({ env = process.env, fetchUsage = fetch, exec } = {}) {
  if (env.FACTORY_GO_INCLUDED_ONLY !== '1' || !exec) return { provider: 'codex', model: 'gpt-6-luna', reason: 'Included-only billing confirmation or Console unavailable.' };
  try {
    const tokenResult = await exec('pnpm', ['dlx', '@opencode/console', 'token', '--json'], { timeout: 30000 });
    if (tokenResult.code !== 0 || tokenResult.killed) throw new Error('Console token unavailable.');
    const token = JSON.parse(tokenResult.stdout).access_token;
    if (typeof token !== 'string' || !token) throw new Error('Console token unavailable.');
    const r = await fetchUsage('https://opencode.ai/inference/go/v1/usage', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('Usage endpoint failed.');
    const usage = (await r.json()).usage;
    if (!['rolling', 'weekly', 'monthly'].every(k => usage?.[k]?.status === 'ok' && Number.isFinite(usage[k].percent) && usage[k].percent < 100)) throw new Error('Go capacity unavailable or unknown.');
    return { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash', reason: 'Included-only billing confirmed and all Go meters available.' };
  } catch {
    return { provider: 'codex', model: 'gpt-6-luna', reason: 'Go usage unavailable or exhausted.' };
  }
}

export async function runWorker(exec, { task, cwd, signal, env = process.env, fetchUsage = fetch, worktreeRoot = join(homedir(), '.pi-coding-factory', 'worktrees'), fs = { mkdir, mkdtemp } }) {
  if (!validTask(task)) return { ok: false, text: 'A task between 1 and 8000 characters is required.' };
  const root = await invoke(exec, 'git', ['rev-parse', '--show-toplevel'], { cwd, signal, timeout: 10000 });
  if (!root.ok) return { ok: false, text: 'A Git repository is required. ' + root.text };
  let worktree;
  try {
    await fs.mkdir(worktreeRoot, { recursive: true });
    worktree = await fs.mkdtemp(join(worktreeRoot, 'task-'));
  } catch (e) { return { ok: false, text: `Cannot create worktree directory: ${String(e)}` }; }
  const add = await invoke(exec, 'git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd, signal, timeout: 60000 });
  if (!add.ok) return { ok: false, worktree, text: `Could not create worktree: ${add.text}` };
  const selected = await selectWorker({ env, fetchUsage, exec });
  const prompt = `Implement the bounded task below in this worktree. Read AGENTS.md and relevant skills. Preserve unrelated files. Do not deploy, push, modify account-connected services, or access private records. Run relevant checks. Report changed files, tests, errors, and unresolved work. Do not commit unless requested.\n\n${task}`;
  const args = selected.provider === 'opencode-go'
    ? ['--no-session', '--model', selected.model, '-p', '--', prompt]
    : ['exec', '-m', selected.model, '-s', 'workspace-write', '-C', worktree, '--', prompt];
  const result = await invoke(exec, selected.provider === 'opencode-go' ? 'pi' : 'codex', args, { cwd: worktree, signal, timeout: TIMEOUT }, selected);
  return { ...result, worktree, text: `Provider: ${selected.provider}; model: ${selected.model}; routing: ${selected.reason}\n${result.text}\nWorktree retained: ${worktree}\nBased on HEAD; uncommitted changes are not included. Review git status, the diff, and untracked files before integration.` };
}
