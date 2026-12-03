import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { execute, runPiReadOnly, runWorker } from './core.mjs';
import { AgentRuns } from './agent-runs.mjs';
import { planSummary } from './agent-view.mjs';
import { attachAgentStatus, showAgents } from './agent-monitor.ts';
import { installPlanMode } from './plan-mode.ts';
import { factory } from './workflow.mjs';

const examples = [
  'Factory examples',
  '/factory Add a dry-run option and test its output.',
  '/factory plan --plan docs/feature.md',
  '/factory run --prompt "Add a dry-run option and test its output."',
  '/factory agents — browse child transcripts',
].join('\n');

function serviceToolsFor(pi: ExtensionAPI, service?: string) {
  if (!service) return [];
  return pi.getAllTools()
    .filter(tool => tool.name.startsWith('mcp__' + service + '__')
      && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true)
    .map(tool => tool.name);
}

async function getGoAuth(ctx: ExtensionContext) {
  try {
    return await ctx.modelRegistry.getProviderAuth('opencode-go');
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  const runs = new AgentRuns();
  const planMode = installPlanMode(pi, { runs, getGoAuth });
  const exec = execute;
  let active: AbortController | undefined;
  let background: Promise<void> | undefined;

  pi.on('session_start', async (_event, ctx) => {
    if (ctx.hasUI) await runs.restore();
  });
  pi.on('session_shutdown', async () => {
    active?.abort();
    await background;
  });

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
    description: 'Plan a plain-language request, run a batch, browse agents, or inspect factory status',
    async handler(args, ctx) {
      if (!args.trim()) {
        ctx.ui.notify(examples, 'info');
        return;
      }
      if (args.trim() === 'agents') {
        await showAgents(ctx, runs, pi.getAllTools());
        return;
      }
      if (planMode.active()) {
        ctx.ui.notify('Exit plan mode before using the batch factory command.', 'warning');
        return;
      }
      if (active || !ctx.isIdle()) {
        ctx.ui.notify('Wait for Pi to be idle before starting the factory.', 'warning');
        return;
      }
      const controller = new AbortController();
      active = controller;
      const detach = attachAgentStatus(ctx, runs);
      background = factory(args, {
        cwd: ctx.cwd, signal: controller.signal,
        progress: message => ctx.ui.notify(message),
        monitor: runs,
        getGoAuth: () => getGoAuth(ctx),
        serviceTools: service => serviceToolsFor(pi, service),
        renderPlan: ({ tasks, checks }) => planSummary(tasks, checks).join('\n'),
      }).then(report => ctx.ui.notify(report)).catch(error => {
        ctx.ui.notify(error instanceof Error ? error.message : 'Factory failed.', 'error');
      }).finally(() => {
        detach();
        active = undefined;
        background = undefined;
      });
      // Let the terminal accept /factory agents and /factory-cancel while work runs.
      if (ctx.mode !== 'tui') await background;
    },
  });
  pi.registerTool({
    name: 'coding_factory_readonly', label: 'Factory read-only agent',
    description: 'Delegate planning and review to Terra or read-only account integration checks to Pi Luna. Do not pass secrets.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }), role: Type.Union([Type.Literal('plan'), Type.Literal('review'), Type.Literal('integration')]), service: Type.Optional(Type.Union([Type.Literal('vercel'), Type.Literal('supabase')])) }),
    async execute(_id, params, signal, _update, ctx) {
      const result = await runPiReadOnly(exec, { ...params, cwd: ctx.cwd, signal, monitor: runs,
        serviceTools: serviceToolsFor(pi, params.service) });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
  pi.registerTool({
    name: 'coding_factory_implement', label: 'Factory implementation',
    description: 'Run one implementation task in a detached Git worktree. Review its retained diff before integration.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }) }),
    async execute(_id, params, signal, _update, ctx) {
      const result = await runWorker(exec, { task: params.task, cwd: ctx.cwd, signal, monitor: runs,
        getGoAuth: () => getGoAuth(ctx) });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
}
