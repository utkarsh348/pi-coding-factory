import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { execute, runCodex, runWorker } from './core.mjs';

import { installPlanMode } from './plan-mode.ts';

import { factory } from './workflow.mjs';

export default function (pi: ExtensionAPI) {
  const planMode = installPlanMode(pi);
  const exec = execute;
  let active: AbortController | undefined;
  pi.registerCommand('factory-cancel', {
    description: 'Cancel the active factory run',
    async handler(_args, ctx) {
      if (planMode.canCancel()) {
        await planMode.cancel();
        ctx.ui.notify('Cancelling factory run.');
        return;
      }
      active?.abort();
      ctx.ui.notify(active ? 'Cancelling factory run.' : 'No active factory run.');
    },
  });
  pi.registerCommand('factory', {
    description: 'Plan a plain-language request, run a batch, or inspect factory status',
    async handler(args, ctx) {
      if (planMode.active()) {
        ctx.ui.notify('Exit plan mode before using the batch factory command.', 'warning');
        return;
      }
      if (active || !ctx.isIdle()) {
        ctx.ui.notify('Wait for Pi to be idle before starting the factory.', 'warning');
        return;
      }
      active = new AbortController();
      try {
        const report = await factory(args, {
          cwd: ctx.cwd, signal: active.signal,
          progress: message => ctx.ui.notify(message),
        });
        // Display reports as local UI output, without sending them to the model.
        ctx.ui.notify(report);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : 'Factory failed.', 'error');
      } finally {
        active = undefined;
      }
    },
  });
  pi.registerTool({
    name: 'coding_factory_codex', label: 'Factory Codex',
    description: 'Delegate planning and review to Terra or read-only account integration checks to Codex Luna. Do not pass secrets.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }), role: Type.Union([Type.Literal('plan'), Type.Literal('review'), Type.Literal('integration')]), service: Type.Optional(Type.Union([Type.Literal('vercel'), Type.Literal('supabase')])) }),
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
