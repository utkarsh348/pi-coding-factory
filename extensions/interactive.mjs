import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execute, LUNA, runPiWorker, selectWorker } from './core.mjs';
import { command, loadChecks, MAX_REPAIRS, overlaps, pathsOf, publicationDestination, safePath } from './workflow.mjs';

export function approvesPlan(text) {
  return /^(?:(?:please|go ahead and) )?(?:execute|implement) (?:the|this) plan[.!]?$/i.test(text.trim());
}

const fingerprint = value => createHash('sha256').update(value).digest('hex');

export class PlanSession {
  constructor({ cwd, exec = execute, worker = runPiWorker, route = selectWorker, getGoAuth, monitor,
    runsRoot = join(homedir(), '.pi-coding-factory', 'runs'), emit = () => {} }) {
    Object.assign(this, { cwd, exec, worker, route, getGoAuth, monitor, runsRoot, emit });
    this.revision = 0;
  }

  recordPlan({ markdown, files, acceptance, checks }) {
    if (this.run && this.active) throw Error('A run is already active.');
    if (!markdown?.trim() || !files?.length || !files.every(safePath)
      || !acceptance?.length || !acceptance.every(item => item.trim())
      || !checks?.length || !checks.every(index => Number.isInteger(index) && index >= 0)) {
      throw Error('Record the complete plan, exact file paths, acceptance criteria, and check indices.');
    }
    this.plan = { revision: ++this.revision, markdown, files, acceptance, checks: [...new Set(checks)] };
    return this.plan;
  }

  get active() {
    return this.run && !['complete', 'blocked', 'cancelled'].includes(this.run.phase);
  }

  cancel() {
    this.abort?.abort();
    if (this.run?.phase === 'reviewing') return this.fail(Error('Run cancelled.'));
  }

  async save(phase, patch = {}) {
    Object.assign(this.run, patch, { phase });
    if (this.run.dir) {
      const temp = join(this.run.dir, 'summary.tmp');
      await writeFile(temp, JSON.stringify(this.run, null, 2), { mode: 0o600 });
      await rename(temp, join(this.run.dir, 'summary.json'));
    }
  }

  async fail(error) {
    const phase = this.abort.signal.aborted ? 'cancelled' : 'blocked';
    await this.save(phase, { error: error.message });
    this.emit(phase, [error.message, this.run.dir].filter(Boolean).join('\n'));
  }

  git(cwd, ...args) {
    return command(this.exec, cwd, this.abort.signal, 'git', args);
  }

  async dirty(cwd, base) {
    return pathsOf(await this.git(cwd, 'diff', '--no-renames', '--name-only', '-z', base))
      .concat(pathsOf(await this.git(cwd, 'diff', '--cached', '--no-renames', '--name-only', '-z', base)))
      .concat(pathsOf(await this.git(cwd, 'ls-files', '--others', '--exclude-standard', '-z')));
  }

  async execute() {
    if (this.active || !this.plan) throw Error('A complete plan and an idle session are required.');
    this.abort = new AbortController();
    this.run = { phase: 'preparing', plan: structuredClone(this.plan), repairs: 0 };
    this.plan = undefined;
    try {
      const root = (await this.git(this.cwd, 'rev-parse', '--show-toplevel')).trim();
      const branch = (await this.git(root, 'branch', '--show-current')).trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) || ['main', 'master'].includes(branch)) {
        throw Error('Run from a named feature branch.');
      }
      const base = (await this.git(root, 'rev-parse', 'HEAD')).trim();
      const ref = 'refs/heads/' + branch;
      const remote = await publicationDestination(this.git.bind(this), root);
      const remoteBase = (await this.git(root, 'ls-remote', '--', remote, ref)).trim().split(/\s+/)[0];
      if (remoteBase) {
        await this.git(root, 'fetch', '--', remote, ref);
        await this.git(root, 'merge-base', '--is-ancestor', remoteBase, base);
      }
      await this.assertLocalScope(root, base);
      await mkdir(this.runsRoot, { recursive: true, mode: 0o700 });
      const dir = await mkdtemp(join(this.runsRoot, 'interactive-'));
      const worktree = join(dir, 'worktree');
      await this.save('preparing', { dir, root, branch, ref, base, remoteFingerprint: fingerprint(remote), remoteBase, worktree });
      this.emit('evidence', dir);
      await this.git(root, 'worktree', 'add', '--detach', worktree, base);
      const config = await loadChecks(this.git.bind(this), worktree, base);
      const checks = this.run.plan.checks.map(index => config.checks[index]);
      if (checks.some(check => !check)) throw Error('Plan references a check missing from the committed .factory.json.');
      await this.save('preparing', { checks });
      this.emit('approved', `Destination origin/${branch}\nWorktree ${worktree}\n\n${this.run.plan.markdown}`);
      for (const [name, ...args] of config.setup) {
        this.emit('setup', [name, ...args].join(' '));
        await command(this.exec, worktree, this.abort.signal, name, args, 600000);
      }
      return await this.dispatch([]);
    } catch (error) {
      await this.fail(error);
    }
  }

  async assertLocalScope(root, base) {
    if ((await this.dirty(root, base)).some(path => this.run.plan.files.some(file => overlaps(path, file)))) {
      throw Error('An approved path overlaps local edits.');
    }
  }

  async dispatch(findings) {
    const { plan, checks, worktree, dir, base } = this.run;
    const signal = this.abort.signal;
    const handoff = JSON.stringify({ ...plan, checks, findings, previousChecks: this.run.candidate?.checks }, null, 2);
    await writeFile(join(dir, `handoff-${this.run.repairs}.json`), handoff, { mode: 0o600 });
    const luna = { provider: 'openai-codex', model: LUNA, reason: 'Go allowance was exhausted during this run.' };
    let route = this.run.goExhausted ? luna : await this.route({ signal, getGoAuth: this.getGoAuth });
    if (route.provider === 'codex') route = { ...route, provider: 'openai-codex', model: LUNA };
    const launch = async route => {
      signal.throwIfAborted();
      await this.save('implementing', { route });
      this.emit('worker', `${route.model}\n${route.reason}\n\n${handoff}`);
      const result = await this.worker(this.exec, { route, handoff, worktree, runDir: dir, signal,
        monitor: this.monitor, taskId: 'plan-' + (this.run.plan.revision ?? 0),
        repair: this.run.repairs, activity: message => this.emit('activity', message) });
      const observedModel = result.observedModel ?? 'No model event received';
      await this.save('implementing', { sessionId: result.sessionId, sessionFile: result.sessionFile,
        observedModel: result.observedModel });
      this.emit('worker result', `${observedModel}\n${result.text ?? 'Worker stopped before completing.'}`);
      return result;
    };
    let result = await launch(route);
    if (!result.ok && result.quota && result.observedModel === route.model && route.provider === 'opencode-go') {
      await this.save('implementing', { goExhausted: true });
      result = await launch(luna);
    }
    signal.throwIfAborted();
    if (!result.ok) throw Error(result.text);
    if ((await this.git(worktree, 'rev-parse', 'HEAD')).trim() !== base) throw Error('Worker changed the base commit.');
    const changed = [...new Set(await this.dirty(worktree, base))];
    if (!changed.length || changed.some(path => !plan.files.includes(path))) {
      throw Error('Worker returned an empty or out-of-scope change.');
    }
    await this.git(worktree, '--literal-pathspecs', 'add', '-A', '--', ...new Set(changed));
    const tree = (await this.git(worktree, 'write-tree')).trim();
    const staged = pathsOf(await this.git(worktree, 'diff', '--no-renames', '--name-only', '-z', base, tree));
    if (!staged.length || staged.some(path => !plan.files.includes(path))) throw Error('Invalid candidate paths.');
    const diff = await this.git(worktree, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', base, tree);
    if (!diff || diff.length > 45000 || /GIT binary patch|^.*(?:mode |^index .* )(?:120000|160000)$/m.test(diff)) {
      throw Error('Candidate diff is empty, exceeds 45,000 characters, or has unsupported file types.');
    }
    await this.save('verifying', { tree });
    const outcomes = [];
    for (const [name, ...args] of checks) {
      signal.throwIfAborted();
      this.emit('checking', [name, ...args].join(' '));
      const check = await this.exec(name, args, { cwd: worktree, signal, timeout: 600000 });
      const outcome = { command: [name, ...args], passed: check.code === 0 && !check.killed,
        output: [check.stdout, check.stderr].filter(Boolean).join('\n').slice(-4000) };
      outcomes.push(outcome);
      this.emit('check', `${outcome.passed ? 'Passed' : 'Failed'} ${outcome.command.join(' ')}`);
    }
    signal.throwIfAborted();
    await this.assertCandidate(tree);
    const candidate = { tree, changed: staged, diff, checks: outcomes, worker: result.text };
    const previous = this.run.candidate;
    if (tree === previous?.tree &&
      JSON.stringify(outcomes.map(x => x.passed)) === JSON.stringify(previous.checks.map(x => x.passed))) {
      throw Error('The worker returned the same candidate and check results after repair.');
    }
    await this.save('reviewing', { candidate });
    this.emit('reviewing', `Terra is reviewing ${tree}.`);
    return candidate;
  }

  async assertCandidate(tree) {
    const { worktree, base } = this.run;
    if ((await this.git(worktree, 'write-tree')).trim() !== tree
      || (await this.git(worktree, 'rev-parse', 'HEAD')).trim() !== base
      || await this.git(worktree, 'diff', '--name-only')
      || await this.git(worktree, 'ls-files', '--others', '--exclude-standard')) {
      throw Error('The candidate changed during verification or review.');
    }
  }

  async submitReview({ tree, verdict, findings }) {
    const { run } = this;
    if (run?.phase !== 'reviewing' || tree !== run.candidate.tree) throw Error('Review must target the current candidate.');
    if (!(verdict === 'repair' && findings?.some(item => item.trim()))
      && !(verdict === 'approve' && !findings?.length && run.candidate.checks.every(check => check.passed))) {
      throw Error('Submit concrete repair findings, or approve a candidate with passing checks.');
    }
    this.emit('review', verdict === 'repair' ? findings.join('\n') : `Terra approved ${tree}.`);
    try {
      if (verdict === 'repair') {
        if (run.repairs >= MAX_REPAIRS) throw Error(`The candidate still needs repair after ${MAX_REPAIRS} rounds.`);
        await this.save('repairing', { repairs: run.repairs + 1, findings });
        return await this.dispatch(findings);
      }
      await this.save('publishing', { verdict });
      await this.assertCandidate(tree);
      await this.git(run.worktree, 'commit', '-m', 'Implement approved Pi plan');
      const sha = (await this.git(run.worktree, 'rev-parse', 'HEAD')).trim();
      if ((await this.git(run.worktree, 'rev-parse', sha + '^{tree}', sha + '^')).trim() !== `${tree}\n${run.base}`) {
        throw Error('Commit does not match the approved tree and base.');
      }
      await this.save('publishing', { sha });
      if ((await this.git(run.root, 'symbolic-ref', 'HEAD')).trim() !== run.ref
        || (await this.git(run.root, 'rev-parse', run.ref)).trim() !== run.base) throw Error('Local feature branch moved.');
      const destination = await publicationDestination(this.git.bind(this), run.root);
      if (fingerprint(destination) !== run.remoteFingerprint) {
        throw Error('Origin push destination changed.');
      }
      await this.assertLocalScope(run.root, run.base);
      await this.git(run.root, 'push', `--force-with-lease=${run.ref}:${run.remoteBase}`, '--', destination, `${sha}:${run.ref}`);
      await this.save('complete');
      this.emit('complete', `Published ${sha} to origin/${run.branch}\n${run.dir}`);
    } catch (error) {
      await this.fail(error);
    }
  }
}
