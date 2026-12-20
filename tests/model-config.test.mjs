import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MODELS, loadModels, parseModel, setModelConfig } from '../extensions/model-config.mjs';
import { selectWorker, runPiReadOnly, runPiWorker } from '../extensions/core.mjs';
import { piExec } from './pi-fixture.mjs';

test('model changes probe before saving and keep the previous configuration on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-models-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'models.json');
  assert.deepEqual(await loadModels(path), DEFAULT_MODELS);
  let probes = 0;
  await setModelConfig({ role: 'planner', model: 'openai-codex/gpt-6-luna', path,
    probe: async model => { probes++; assert.equal(model, 'openai-codex/gpt-6-luna'); return { ok: true }; } });
  const saved = await readFile(path, 'utf8');
  await assert.rejects(setModelConfig({ role: 'worker', model: 'provider/missing', path,
    probe: async () => { probes++; return { ok: false, reason: 'Unavailable' }; } }), /Unavailable/);
  assert.equal(await readFile(path, 'utf8'), saved);
  assert.equal(probes, 2);
  assert.throws(() => parseModel('--danger'));
  await writeFile(path, '{bad json');
  await assert.rejects(loadModels(path), /Could not read/);
});

test('configured planner and worker route to selected models', async () => {
  const models = { planner: 'openai-codex/gpt-6-luna', worker: 'openai-codex/gpt-6-luna' };
  const pi = piExec();
  const planner = await runPiReadOnly(pi, { task: 'Plan', cwd: '/repo', role: 'plan', models });
  assert.equal(planner.observedModel, models.planner);
  const review = await runPiReadOnly(piExec(), { task: 'Review', cwd: '/repo', role: 'review', models });
  assert.equal(review.observedModel, models.planner);
  const route = await selectWorker({ model: models.worker });
  assert.equal(route.model, models.worker);
  assert.equal(route.meterStatus, 'available');
  const worker = await runPiWorker(piExec(), { route, worktree: '/tmp', handoff: 'Implement' });
  assert.equal(worker.observedModel, models.worker);
  assert.equal(worker.ok, true);
});
