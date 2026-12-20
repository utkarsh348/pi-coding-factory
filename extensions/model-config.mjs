import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_MODELS = Object.freeze({
  planner: 'openai-codex/gpt-6.2-sol',
  worker: 'opencode-go/deepseek-v4.1-flash',
});

export function parseModel(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value) || value.length > 300) {
    throw Error('Use a model in provider/model format.');
  }
  const slash = value.indexOf('/');
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

export function modelConfigPath() {
  return join(homedir(), '.pi-coding-factory', 'models.json');
}

export async function loadModels(path = modelConfigPath()) {
  let parsed;
  try { parsed = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { ...DEFAULT_MODELS };
    throw Error('Could not read factory model configuration.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.keys(parsed).some(key => !['planner', 'worker'].includes(key))) {
    throw Error('Invalid factory model configuration.');
  }
  const models = { ...DEFAULT_MODELS, ...parsed };
  parseModel(models.planner);
  parseModel(models.worker);
  return models;
}

export async function setModelConfig({ role, model, probe, path = modelConfigPath() }) {
  if (!['planner', 'worker'].includes(role)) throw Error('Choose planner or worker.');
  parseModel(model);
  const models = await loadModels(path);
  const result = await probe(model);
  if (!result.ok) throw Error(result.reason || 'Model check failed.');
  const next = { ...models, [role]: model };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    const { unlink } = await import('node:fs/promises');
    await unlink(temp).catch(() => {});
  }
  return { models: next, result };
}
