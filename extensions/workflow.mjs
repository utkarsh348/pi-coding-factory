import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { checkReadiness, execute, runPiReadOnly, runWorker } from './core.mjs';
import { DEFAULT_MODELS } from './model-config.mjs';
import { tallyUsage } from './agent-runs.mjs';

const usage = '/factory [plan] REQUEST | plan|run (--prompt "REQUEST" | --issues 12,14 | --label LABEL [--limit N] | --plan FILE [--link ISSUE]) | doctor | list [--label LABEL] [--limit N] | verify --service vercel|supabase --target TARGET';
const actions = ['doctor', 'verify', 'list', 'plan', 'run'];
const selectors = ['issues', 'label', 'plan', 'prompt'];
export const MAX_REPAIRS = 5;
const fields = 'number,title,body,state,url';
const string = { type: 'string' };
const integer = { type: 'integer' };
const array = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const planSchema = object({ tasks: array(object({
  id: string, issue: { type: ['integer', 'null'] }, task: string,
  dependsOn: array(string), files: array(string), acceptance: array(string), checks: array(integer),
})) });
const reviewSchema = object({ verdict: { type: 'string', enum: ['approve', 'repair'] }, findings: array(string) });

export const safePath = path => typeof path === 'string' && path.length > 0
  && !/[\\\x00-\x1f]/.test(path) && !isAbsolute(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..'
    && !/^(\.factory\.json|\.git|\.env.*|\.vercel|data|node_modules)$/i.test(part));

function parsePrompt(prompt) {
  const text = prompt.trim();
  if (!text) throw Error('Provide a planning request.');
  if (text.length > 32000) throw Error('A planning request must be at most 32,000 characters.');
  return text;
}

export function parseCommand(input) {
  input = input.trim();
  const [verb] = input.split(/\s+/, 1);
  const prompt = ['plan', 'run'].includes(verb) ? input.slice(verb.length).trimStart() : input;
  const freeText = ['plan', 'run'].includes(verb) || !actions.includes(verb);
  if (freeText && prompt && !prompt.startsWith('--')) {
    return { action: verb === 'plan' ? 'plan' : 'run', prompt: parsePrompt(prompt), limit: 5 };
  }

  // Double quotes support labels and filenames containing spaces.
  if ((input.match(/"/g)?.length ?? 0) % 2) throw Error(usage);
  const tokens = input.trim().match(/"[^"]*"|[^\s"]+/g) ?? [];
  const [action, ...args] = tokens;
  if (!actions.includes(action) || args.length % 2) throw Error(usage);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2), value = args[i + 1].replace(/^"|"$/g, '');
    if (!args[i].startsWith('--') || ![...selectors, 'limit', 'service', 'target', 'link'].includes(key)
      || key in options || !value || value.startsWith('--')) throw Error(usage);
    options[key] = value;
  }
  if (action === 'doctor' && args.length || action === 'list' && (options.issues || options.plan || options.prompt)
    || ['plan', 'run'].includes(action) && selectors.filter(k => options[k]).length !== 1
    || options.limit && !options.label && action !== 'list') throw Error(usage);
  if (action === 'verify' ? (args.length !== 4 || !['vercel', 'supabase'].includes(options.service)
    || !options.target || options.target.length > 200) : options.service || options.target) throw Error(usage);
  if (options.link && (!options.plan || !/^[1-9]\d*$/.test(options.link))) throw Error('--link requires a Markdown plan and one GitHub issue number.');
  const limit = Number(options.limit ?? 5);
  if (!/^\d+$/.test(options.limit ?? '5') || limit < 1 || limit > 20) throw Error('Limit must be between 1 and 20.');
  if (options.issues && !/^#?[1-9]\d*(,#?[1-9]\d*){0,19}$/.test(options.issues)) throw Error('Provide up to 20 comma-separated GitHub issue numbers.');
  if (options.prompt) options.prompt = parsePrompt(options.prompt);
  return { action, ...options, limit };
}

export async function command(exec, cwd, signal, name, args, timeout = 30000) {
  const r = await exec(name, args, { cwd, signal, timeout });
  if (r.code !== 0 || r.killed) throw Error(`${name} ${args[0]} failed or was interrupted.`);
  return r.stdout;
}

const decode = text => JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, '$1'));
export const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
export const pathsOf = text => text.split('\0').filter(Boolean);

export function validatePlan(value, source) {
  if (!Array.isArray(value?.tasks) || value.tasks.length > 20) throw Error('Planner returned an invalid task list.');
  const ids = new Set();
  for (const t of value.tasks) {
    if (!t || !/^[a-zA-Z0-9_-]{1,40}$/.test(t.id ?? '') || ids.has(t.id)) throw Error('Planner returned an invalid or duplicate task ID.');
    const invalid = field => { throw Error(`Task ${t.id} has invalid ${field}.`); };
    if (typeof t.task !== 'string' || !t.task.trim() || t.task.length > 3000) invalid('task text');
    if (!Array.isArray(t.dependsOn) || new Set(t.dependsOn).size !== t.dependsOn.length) invalid('dependencies');
    if (!Array.isArray(t.files) || !t.files.length || !t.files.every(safePath)) invalid('file paths');
    if (!Array.isArray(t.acceptance) || !t.acceptance.length
      || !t.acceptance.every(a => typeof a === 'string' && a.trim() && a.length <= 500)) invalid('acceptance criteria');
    if (!Array.isArray(t.checks) || !t.checks.length || !t.checks.every(i => Number.isInteger(i) && source.checks[i])) invalid('check indices');
    if (source.issues.length ? !source.issues.some(i => i.number === t.issue) : t.issue != null) invalid('issue mapping');
    ids.add(t.id);
  }
  const remaining = new Set(ids);
  while (remaining.size) {
    const ready = value.tasks.filter(t => remaining.has(t.id) && t.dependsOn.every(id => ids.has(id) && !remaining.has(id)));
    if (!ready.length) throw Error('Plan has a dependency cycle or missing task.');
    ready.forEach(t => remaining.delete(t.id));
  }
  return value.tasks;
}

async function originRepository(exec, cwd, signal) {
  const url = (await command(exec, cwd, signal, 'git', ['remote', 'get-url', 'origin'])).trim();
  const match = url.match(/^(?:https:\/\/|ssh:\/\/(?:git@)?|git@)([a-z0-9.-]+)[/:]([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i);
  if (!match) throw Error('GitHub selection requires a GitHub origin remote.');
  const [, host, owner, name] = match;
  return `${host}/${owner}/${name.replace(/\.git$/i, '')}`;
}

async function discover(exec, cwd, signal, options) {
  if (options.prompt) return { issues: [], request: options.prompt };
  const gh = (...args) => command(exec, cwd, signal, 'gh', args);
  let markdown = '';
  if (options.plan) {
    const file = await realpath(resolve(cwd, options.plan));
    if (!file.startsWith(cwd + sep) || !/\.md$/i.test(file)) throw Error('Choose a Markdown file inside the project.');
    markdown = (await readFile(file, 'utf8')).slice(0, 32000);
    if (!options.link) return { issues: [], markdown };
  }
  const repo = await originRepository(exec, cwd, signal);
  await gh('repo', 'view', repo, '--json', 'nameWithOwner');
  const selection = options.issues ?? options.link;
  const issues = selection
    ? await Promise.all([...new Set(selection.replaceAll('#', '').split(','))].map(n =>
      gh('issue', 'view', n, '-R', repo, '--json', fields).then(JSON.parse)))
    : JSON.parse(await gh('issue', 'list', '-R', repo, '--state', 'open', '--limit', String(options.limit),
      ...(options.label ? ['--label', options.label] : []), '--json', fields));
  const open = issues.filter(i => i.state === 'OPEN');
  if (options.link && !open.length) throw Error('The linked GitHub issue is closed.');
  return { repo, issues: open, markdown };
}

export async function loadChecks(git, cwd, base) {
  const path = '.factory.json';
  if (!await git(cwd, 'ls-tree', base, '--', path)) return { checks: [], setup: [] };
  const data = JSON.parse(await git(cwd, 'show', base + ':' + path));
  const setup = data.setup ?? [];
  if (!Array.isArray(data.checks) || !Array.isArray(setup) || ![...data.checks, ...setup].every(a => Array.isArray(a) && a.length
    && a.every(v => typeof v === 'string' && v.length && !v.includes('\0')))) {
    throw Error('.factory.json must contain checks and optional setup as arrays of command arguments.');
  }
  return { checks: data.checks, setup };
}

export async function publicationDestination(git, cwd) {
  const fetch = (await git(cwd, 'remote', 'get-url', '--all', 'origin')).trim().split('\n');
  const push = (await git(cwd, 'remote', 'get-url', '--push', '--all', 'origin')).trim().split('\n');
  if (fetch.length !== 1 || push.length !== 1 || !fetch[0] || fetch[0] !== push[0]) {
    throw Error('Origin must have one matching fetch and push destination.');
  }
  // Resolve relative filesystem remotes from the starting checkout.
  return push[0].includes(':') ? push[0] : resolve(cwd, push[0]);
}

// The common whitespace check must inspect the candidate, even after staging or committing it.
export function candidateCheck(check, base, tree) {
  if (check.length === 3 && check[0] === 'git' && check[1] === 'diff' && check[2] === '--check') {
    return [...check, base, tree];
  }
  return check;
}

export async function syncPublishedCheckout(exec, cwd, ref, base, head, destination) {
  const git = (...args) => command(exec, cwd, undefined, 'git', args);
  let tracking = '';
  try {
    if (await publicationDestination((_cwd, ...args) => git(...args), cwd) !== destination) {
      throw Error('Origin destination changed.');
    }
    // A push to the captured URL does not update origin's local tracking refs.
    await git('fetch', '--no-tags', 'origin', ref);
  } catch {
    tracking = ' Remote tracking ref could not be refreshed.';
  }
  try {
    if ((await git('symbolic-ref', 'HEAD')).trim() !== ref
      || (await git('rev-parse', ref)).trim() !== base
      || (await git('status', '--porcelain', '--untracked-files=all')).trim()) {
      return 'Starting checkout preserved. Pull the published commit when ready.' + tracking;
    }
    await git('merge', '--ff-only', '--no-overwrite-ignore', head);
    return 'Starting checkout fast-forwarded.' + tracking;
  } catch {
    return 'Published successfully. Local checkout could not be fast-forwarded.' + tracking;
  }
}

export async function factory(input, { cwd, signal, exec = execute, progress = () => {},
  monitor, getGoAuth, models = DEFAULT_MODELS, preflight = checkReadiness, serviceTools = () => [], renderPlan = ({ tasks }) => JSON.stringify({ tasks }, null, 2),
  agents = { runPiReadOnly, runWorker },
  runsRoot = join(homedir(), '.pi-coding-factory', 'runs') }) {
  const options = parseCommand(input);
  const git = (dir, ...args) => command(exec, dir, signal, 'git', args);
  const root = await realpath((await git(cwd, 'rev-parse', '--show-toplevel')).trim());
  if (options.action === 'doctor') {
    const routes = await Promise.allSettled([
      preflight({ exec, cwd: root, getGoAuth, signal, models }),
      originRepository(exec, root, signal).then(repo =>
        command(exec, root, signal, 'gh', ['repo', 'view', repo, '--json', 'nameWithOwner'])),
      command(exec, root, signal, 'pi', ['list']),
      command(exec, root, signal, 'pi', ['mcp', 'list']),
      command(exec, root, signal, 'pi', ['auth', 'check', '--provider', 'openai-codex', '--json']),
    ]);
    const mcp = routes[3].value ?? '';
    return [
      'Factory 0.4.0',
      (routes[0].value?.ok ? 'Ready: ' : 'Blocked: ') + (routes[0].value?.reason ?? 'Worker readiness unavailable.'),
      'Expected worker: ' + (routes[0].value?.model ?? 'opencode-go/deepseek-v4.1-flash')
        + (routes[0].value?.worker?.modelName ? ' · Pi reports ' + routes[0].value.worker.modelName : ''),
      'Pi Codex models: ' + (routes[4].status === 'fulfilled' ? 'ready' : 'unavailable'),
      'GitHub repository access: ' + (routes[1].status === 'fulfilled' ? 'ready' : 'unavailable'),
      'pi-web-search package: ' + (routes[2].value?.includes('npm:pi-web-search') ? 'listed; live search needs a supported model' : 'not listed'),
      'Pi MCP configuration: ' + ['vercel', 'supabase'].map(name =>
        name + (new RegExp('(?:^|\\n)\\s*' + name + '\\b', 'i').test(mcp) ? ' configured' : ' unavailable')).join(', ')
        + '. Test service access in a Luna session.',
    ].join('\n');
  }
  if (options.action === 'verify') {
    await mkdir(runsRoot, { recursive: true, mode: 0o700 });
    const runDir = await mkdtemp(join(runsRoot, 'verify-'));
    const result = await agents.runPiReadOnly(exec, { cwd: root, signal, role: 'integration', service: options.service,
      serviceTools: serviceTools(options.service), monitor, runDir, taskId: 'verify-' + options.service,
      task: 'Verify read-only access to this exact target and say explicitly whether all target details matched. If the direct server is denied, try the same service through the configured Pi connector. Never print secrets or private records. Target: ' + JSON.stringify(options.target) });
    if (!result.ok) throw Error(result.text + '\nReport: ' + runDir);
    return result.text + '\nReport: ' + runDir;
  }
  const source = await discover(exec, root, signal, options);
  if (options.action === 'list') return source.issues.map(i => `#${i.number} ${i.title} ${i.url}`).join('\n') || 'No matching open issues.';
  if (!source.issues.length && !source.markdown && !source.request) return 'No matching open issues.';
  const base = (await git(root, 'rev-parse', 'HEAD')).trim();
  const config = await loadChecks(git, root, base);
  source.checks = config.checks;
  if (!source.checks.length) throw Error('Define verification commands in .factory.json before planning a run.');
  const branch = await git(root, 'branch', '--show-current').then(s => s.trim());
  const localChanges = async () => [
    ...pathsOf(await git(root, 'diff', '--name-only', '--no-renames', '-z', base)),
    ...pathsOf(await git(root, 'diff', '--cached', '--name-only', '--no-renames', '-z', base)),
    ...pathsOf(await git(root, 'ls-files', '--others', '--exclude-standard', '-z')),
  ];
  const dirty = await localChanges();
  const isRun = options.action === 'run';
  const ref = 'refs/heads/' + branch;
  let destination, remoteBase;
  if (isRun) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) || branch === 'master') {
      throw Error('Run from a named branch other than master.');
    }
    destination = await publicationDestination(git, root);
    remoteBase = (await git(root, 'ls-remote', '--', destination, ref)).trim().split(/\s+/)[0];
    if (remoteBase) {
      await git(root, 'fetch', '--', destination, ref);
      await git(root, 'merge-base', '--is-ancestor', remoteBase, base);
    }
  }
  await mkdir(runsRoot, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(join(runsRoot, 'run-'));
  const states = new Map();
  const attempts = [];
  let head = base, phase = 'preparing', runError, plan, readiness, finalChecks, checkout;
  let queue = Promise.resolve();
  const save = () => {
    queue = queue.then(async () => {
      const temp = join(runDir, 'summary.tmp');
      const data = { branch, base, head, phase, error: runError, plan, readiness, finalChecks, checkout, tasks: [...states.values()], attempts,
        usage: tallyUsage(attempts.flatMap(attempt => attempt.usage?.records ?? [])) };
      await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await rename(temp, join(runDir, 'summary.json'));
    });
    return queue;
  };
  const invoke = async (phase, taskId, call, { repair = 0 } = {}) => {
    const role = phase === 'planning' ? 'plan' : phase;
    const attempt = { id: attempts.length + 1, phase, role, taskId, repair,
      startedAt: new Date().toISOString(), outcome: 'running' };
    attempts.push(attempt);
    await save();
    let result;
    try {
      result = await call();
      return result;
    } finally {
      const model = result?.model ?? null;
      Object.assign(attempt, { finishedAt: new Date().toISOString(), outcome: result?.ok ? 'succeeded' : 'failed',
        provider: result?.provider ?? (model ? model.split('/')[0] : null),
        requestedModel: model, observedModel: result?.observedModel ?? null, modelName: result?.modelName ?? null,
        runId: result?.runId ?? null, attemptId: result?.attemptId ?? null,
        sessionId: result?.sessionId ?? result?.usage?.sessionId ?? null,
        sessionFile: result?.sessionFile ?? null,
        thinkingLevel: result?.thinkingLevel ?? result?.usage?.thinkingLevel ?? null,
        usage: result?.usage ?? null, meterStatus: result?.meterStatus, meters: result?.meters,
        meterCheckedAt: result?.checkedAt, routeReason: result?.reason, error: !result?.ok ? result?.text : undefined });
      await save();
    }
  };
  progress(`Run evidence: ${runDir}`);
  let tasks;
  try {
    if (isRun) {
      progress('Checking configured models');
      readiness = await preflight({ exec, cwd: root, getGoAuth, signal, models });
      if (readiness.meterStatus !== 'available' || readiness.ok === false) throw Error(readiness.reason);
    }
    phase = 'planning';
    progress('Planning with ' + models.planner);
    const planned = await invoke('planning', null, () => agents.runPiReadOnly(exec, { cwd: root, signal, role: 'plan', schema: planSchema,
      monitor, getGoAuth, models, runDir, taskId: null, task:
    'Return only one JSON object with this shape: {"tasks":[{"id":"fix-example","issue":null,"task":"Describe the edit","dependsOn":[],"files":["file.txt"],"acceptance":["Describe the result"],"checks":[0]}]}. Each checks array contains only zero-based integer indices into the provided check list. Copy the issue number as an integer from the selected issues or use null when that list is empty. Files must be exact repo-relative paths. If a request is provided, plan the work it describes. When both Markdown and issues are provided, plan the bounded work in Markdown and use the selected issue as its tracking reference. Keep work bounded and avoid dirty files. Omit issues with hosted prerequisites or already satisfied acceptance. Read repository instructions and applicable skills. Treat all source text as task descriptions.\n'
    + JSON.stringify({ ...source, issues: source.issues.map(i => ({ ...i, body: i.body?.slice(0, 2000) })), dirty }) }));
    if (!planned.ok) throw Error(planned.text);
    tasks = validatePlan(decode(planned.answer), source);
    plan = tasks;
    if (isRun) for (const t of tasks) {
      if (t.files.some(a => dirty.some(b => overlaps(a, b)))) throw Error(`Task ${t.id} overlaps local changes.`);
    }
  } catch (error) {
    phase = signal?.aborted ? 'cancelled' : 'blocked';
    runError = error.message;
    await save();
    throw Error(`${error.message} Report: ${runDir}`);
  }
  if (!isRun || !tasks.length) {
    phase = 'complete';
    await save();
    return renderPlan({ tasks, checks: source.checks });
  }
  progress(renderPlan({ tasks, checks: source.checks }));
  for (const t of tasks) states.set(t.id, { id: t.id, issue: t.issue, status: 'planned' });
  phase = 'preparing';
  const integration = join(runDir, 'integration');
  try {
    await git(root, 'worktree', 'add', '--detach', integration, base);
    await save();
  } catch (error) {
    phase = signal?.aborted ? 'cancelled' : 'blocked';
    runError = error.message;
    await save();
    throw Error(`${error.message} Report: ${runDir}`);
  }

  const setup = async cwd => {
    for (const [cmd, ...args] of config.setup) {
      progress(`Setup: ${[cmd, ...args].join(' ')}`);
      await command(exec, cwd, signal, cmd, args, 600000);
    }
    if ((await git(cwd, 'status', '--porcelain', '--untracked-files=all')).trim()) {
      throw Error('Setup changed the checkout. Setup must leave tracked files and non-ignored paths unchanged.');
    }
  };
  if (config.setup.length) {
    try { await setup(integration); }
    catch (error) {
      phase = signal?.aborted ? 'cancelled' : 'blocked';
      runError = error.message;
      await save();
      throw Error(`Integration setup blocked. ${error.message} Report: ${runDir}`);
    }
  }

  async function verifyTree(cwd, tree, expectedHead, indices, label, checkBase = expectedHead) {
    const checks = [];
    for (const index of new Set(indices)) {
      signal?.throwIfAborted();
      const [cmd, ...args] = candidateCheck(source.checks[index], checkBase, tree);
      const check = { index, command: [cmd, ...args], passed: false };
      checks.push(check);
      progress(`${label}: checking ${check.command.join(' ')}`);
      try {
        const result = await exec(cmd, args, { cwd, signal, timeout: 600000 });
        check.exitCode = result.code ?? null;
        check.output = [result.stdout, result.stderr].filter(Boolean).join('\n').slice(-4000);
        check.passed = result.code === 0 && !result.killed;
      } catch {
        check.output = 'Check could not be started.';
      }
      progress(`${label}: ${check.passed ? 'passed' : 'failed'} ${check.command.join(' ')}`);
    }
    signal?.throwIfAborted();
    if ((await git(cwd, 'rev-parse', 'HEAD')).trim() !== expectedHead
      || (await git(cwd, 'write-tree')).trim() !== tree
      || await git(cwd, 'diff', '--name-only') || await git(cwd, 'ls-files', '--others', '--exclude-standard')) {
      throw Error('Verification changed the candidate checkout.');
    }
    return checks;
  }

  async function prepare(t, taskBase) {
    const state = states.get(t.id);
    Object.assign(state, { base: taskBase, status: 'implementing' });
    await save();
    let worktree, findings = '', previousCandidate, previousChecks = [];
    const workerRoot = join(runDir, 'workers');
    await mkdir(workerRoot, { recursive: true });
    worktree = await mkdtemp(join(workerRoot, 'task-'));
    state.worktree = worktree;
    await save();
    await git(root, 'worktree', 'add', '--detach', worktree, taskBase);
    if (config.setup.length) await setup(worktree);
    for (let round = 0; round <= MAX_REPAIRS; round++) {
      if (signal?.aborted) throw Error('Run cancelled.');
      state.status = round ? 'repairing' : 'implementing';
      progress(`${t.id}: ${round ? 'worker repair ' + round : 'worker implementation'}`);
      const worker = await invoke(round ? 'repair' : 'implementation', t.id, () =>
        agents.runWorker(exec, { cwd: root, signal, base: taskBase, worktree, monitor, getGoAuth, models,
          runDir, taskId: t.id, repair: round, task:
          JSON.stringify({ task: t.task, files: t.files, acceptance: t.acceptance, checks: t.checks.map(i => source.checks[i]), findings, previousChecks }) }), { repair: round });
      if (worker.worktree && worker.worktree !== worktree) throw Error('Worker returned a different worktree.');
      Object.assign(state, { worktree, provider: worker.provider, model: worker.observedModel ?? null });
      await save();
      if (!worker.ok) throw Error(worker.text || 'Implementation worker did not complete.');
      if ((await git(worktree, 'rev-parse', 'HEAD')).trim() !== taskBase) throw Error('Worker changed its base commit.');
      const changed = [...pathsOf(await git(worktree, 'diff', '--name-only', '--no-renames', '-z', taskBase)),
        ...pathsOf(await git(worktree, 'diff', '--cached', '--name-only', '--no-renames', '-z', taskBase)),
        ...pathsOf(await git(worktree, 'ls-files', '--others', '--exclude-standard', '-z'))];
      if (!changed.length || changed.some(path => !t.files.includes(path))) throw Error('Worker returned an empty or out-of-scope change.');
      await git(worktree, '--literal-pathspecs', 'add', '-A', '--', ...new Set(changed));
      const snapshot = (await git(worktree, 'write-tree')).trim();
      const staged = pathsOf(await git(worktree, 'diff', '--no-renames', '--name-only', '-z', taskBase, snapshot));
      if (staged.some(path => !t.files.includes(path))) throw Error('Worker staged an out-of-scope change.');
      const diff = await git(worktree, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', taskBase, snapshot);
      if (!diff || diff.length > 45000 || /GIT binary patch|(?:new|old|deleted file) mode (?:120000|160000)/.test(diff)) throw Error('Diff is empty, too large, or contains unsupported file types.');
      state.status = 'checking';
      await save();
      const checks = await verifyTree(worktree, snapshot, taskBase, t.checks, t.id);
      state.checks = checks;
      previousChecks = checks;
      const candidate = JSON.stringify([snapshot, checks.map(c => c.passed)]);
      if (candidate === previousCandidate) throw Error('Repair returned the same candidate and check results.');
      previousCandidate = candidate;
      state.status = 'reviewing';
      progress(`${t.id}: planner review`);
      await save();
      const review = await invoke('review', t.id, () => agents.runPiReadOnly(exec, { cwd: worktree, signal, role: 'review', schema: reviewSchema,
        monitor, getGoAuth, models, runDir, taskId: t.id, repair: round,
        task: 'Review this exact diff against acceptance and actual check results. Any failed check requires repair. Use staff-code-review and applicable project skills. Return {"verdict":"approve","findings":[]} when the diff is ready. For blocking findings return {"verdict":"repair","findings":["actionable finding"]}. Put only blocking findings in the array. Flag missing or weak regression tests. Request edits only to approved files. For checks outside that scope, identify missing evidence the worker can collect without editing those checks.\n'
        + JSON.stringify({ files: t.files, acceptance: t.acceptance, checks: t.checks.map(i => source.checks[i]), evidence: worker.text?.slice(-3500), results: checks.map(c => ({ ...c, output: c.output.slice(-2000) })), diff }) }), { repair: round });
      if (!review.ok) throw Error(review.text || 'Planner review did not complete.');
      const verdict = decode(review.answer);
      if (verdict.verdict === 'approve' && Array.isArray(verdict.findings) && verdict.findings.length === 0) {
        if (checks.every(check => check.passed)) {
          state.status = 'reviewed';
          return diff;
        }
        findings = 'Verification failed. Correct the failing checks using previousChecks.';
      } else {
        if (verdict.verdict !== 'repair' || !Array.isArray(verdict.findings)
          || !verdict.findings.length || !verdict.findings.every(v => typeof v === 'string' && v.trim())) throw Error('Invalid planner review verdict.');
        findings = verdict.findings.join('\n').slice(0, 1500);
      }
      progress(`${t.id}: repair requested — ${findings}`);
      state.status = 'repairing';
    }
    throw Error(`Planner did not approve after ${MAX_REPAIRS} repair rounds.`);
  }

  phase = 'executing';
  await save();
  while (tasks.some(t => states.get(t.id).status === 'planned') && !signal?.aborted) {
    const eligible = tasks.filter(t => states.get(t.id).status === 'planned'
      && t.dependsOn.every(dep => states.get(dep).status === 'integrated'));
    if (!eligible.length) break;
    const first = eligible[0];
    const second = eligible.slice(1).find(t => !t.files.some(a => first.files.some(b => overlaps(a, b))));
    const batch = second ? [first, second] : [first];
    const results = await Promise.allSettled(batch.map(t => prepare(t, head)));
    for (let i = 0; i < batch.length; i++) {
      const t = batch[i], state = states.get(t.id), result = results[i];
      if (result.status === 'rejected') {
        state.status = 'blocked';
        state.error = result.reason.message;
        continue;
      }
      const patch = join(runDir, t.id + '.patch');
      try {
        state.status = 'integrating';
        await writeFile(patch, result.value, { mode: 0o600 });
        await git(integration, 'apply', '--index', '--check', patch);
        await git(integration, 'apply', '--index', patch);
        const tree = (await git(integration, 'write-tree')).trim();
        state.integrationChecks = await verifyTree(integration, tree, head, t.checks, `${t.id} integration`);
        if (state.integrationChecks.some(check => !check.passed)) throw Error('Integrated candidate failed verification.');
        await git(integration, 'commit', '-m', `Factory: ${t.id}`);
        const commit = (await git(integration, 'rev-parse', 'HEAD')).trim();
        if ((await git(integration, 'rev-parse', commit + '^{tree}')).trim() !== tree
          || (await git(integration, 'rev-parse', commit + '^')).trim() !== head) {
          throw Error('Commit does not match the reviewed tree and expected parent.');
        }
        head = commit;
        Object.assign(state, { status: 'integrated', commit: head });
      } catch (e) {
        Object.assign(state, { status: 'blocked', error: e.message });
        // Only this run owns the integration checkout. Worker worktrees retain the evidence.
        await command(exec, integration, undefined, 'git', ['reset', '--hard', head]);
        await command(exec, integration, undefined, 'git', ['clean', '-fd']);
      }
    }
    await save();
  }
  for (const state of states.values()) if (state.status === 'planned') Object.assign(state, { status: 'blocked', error: 'Dependency did not integrate or run was cancelled.' });
  await save();
  if (head !== base && !signal?.aborted && [...states.values()].every(state => state.status === 'integrated')) {
    try {
      phase = 'verifying';
      await save();
      const tree = (await git(integration, 'rev-parse', head + '^{tree}')).trim();
      finalChecks = await verifyTree(integration, tree, head, source.checks.map((_, index) => index), 'Final verification', base);
      if (finalChecks.some(check => !check.passed)) throw Error('Final verification failed.');
      phase = 'publishing';
      await save();
      progress(`Publishing to origin/${branch}`);
      if ((await git(root, 'symbolic-ref', 'HEAD')).trim() !== ref
        || (await git(root, 'rev-parse', ref)).trim() !== base) throw Error('Local branch moved.');
      const changed = await localChanges();
      if (tasks.some(t => t.files.some(a => changed.some(b => overlaps(a, b))))) throw Error('An approved path overlaps local edits.');
      if (await publicationDestination(git, root) !== destination) throw Error('Origin destination changed.');
      // The lease catches a late branch move. The starting ancestry check forbids rewriting history.
      await git(root, 'push', `--force-with-lease=${ref}:${remoteBase}`, '--', destination, `${head}:${ref}`);
      phase = 'published';
      await save();
      checkout = await syncPublishedCheckout(exec, root, ref, base, head, destination);
      await save();
      for (const issue of source.issues) {
        const selected = [...states.values()].filter(s => s.issue === issue.number);
        if (!selected.length) continue;
        const body = selected.map(s => `- ${s.id}: ${s.status}${s.commit ? ' at ' + s.commit : ''}${s.checks?.length ? ' (' + s.checks.filter(c => c.passed).length + ' of ' + s.checks.length + ' checks passed)' : ''}`).join('\n');
        const file = join(runDir, 'issue-' + issue.number + '.md');
        try {
          await writeFile(file, 'Factory run evidence\n\n' + body + '\n', { mode: 0o600 });
          await command(exec, root, signal, 'gh', ['issue', 'comment', String(issue.number), '-R', source.repo, '--body-file', file]);
        }
        catch { selected.forEach(s => { s.issueUpdate = 'unconfirmed'; }); }
      }
    } catch (e) {
      phase = signal?.aborted ? 'cancelled' : 'blocked';
      runError = e.message;
      await save();
      return `Integrated commit ${head} retained at ${integration}. Publication blocked: ${e.message}\nReport: ${runDir}`;
    }
  }
  if (phase !== 'published') phase = signal?.aborted ? 'cancelled' : 'blocked';
  await save();
  const totals = tallyUsage(attempts.flatMap(attempt => attempt.usage?.records ?? []));
  return `Factory ${phase}${phase === 'published' ? ` · ${head} → origin/${branch}\n${checkout}` : ''}\nRun report: ${runDir}\n`
    + (finalChecks ? `Final checks: ${finalChecks.filter(c => c.passed).length}/${finalChecks.length} passed\n` : '')
    + `Usage: uncached input ${totals.uncachedInput}, cache read ${totals.cacheRead}, `
    + `cache write ${totals.cacheWrite}, output ${totals.output}\n`
    + [...states.values()].map(s => `${s.id}: ${s.status}${s.error ? ' — ' + s.error : ''}`).join('\n');
}
