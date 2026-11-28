import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { runCodex, runWorker } from './core.mjs';

export default function (pi: ExtensionAPI) {
  const exec = (command: string, args: string[], options: any) => pi.exec(command, args, options);
  pi.registerTool({
    name: 'coding_factory_codex', label: 'Factory Codex',
    description: 'Delegate planning to Terra or read-only account integration checks to Codex with Luna. Do not pass secrets.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }), role: Type.Union([Type.Literal('plan'), Type.Literal('integration')]) }),
    async execute(_id, params, signal, _update, ctx) {
      const result = await runCodex(exec, { ...params, cwd: ctx.cwd, signal });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
  pi.registerTool({
    name: 'coding_factory_implement', label: 'Factory implementation',
    description: 'Run one implementation task in a detached Git worktree. Review its retained diff before integration.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }) }),
    async execute(_id, params, signal, _update, ctx) {
      const result = await runWorker(exec, { task: params.task, cwd: ctx.cwd, signal });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
}
