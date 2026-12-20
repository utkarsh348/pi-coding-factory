import { Text } from '@earendil-works/pi-tui';
import { Type } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { execute, probePiModel, runPiReadOnly, runWorker } from './core.mjs';
import { loadModels, parseModel, setModelConfig } from './model-config.mjs';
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
  '/factory models — show configured models',
  '/factory models planner openai-codex/gpt-6.2-sol',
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
  let active: AbortController | undefined;
  const planMode = installPlanMode(pi, { runs, getGoAuth, batchActive: () => Boolean(active) });
  const exec = execute;
  let background: Promise<void> | undefined;

  const progressEntry = 'coding-factory-batch-progress';
  pi.registerEntryRenderer(progressEntry, entry => new Text(String(entry.data?.message ?? ''), 1, 1));
  const preventNavigation = () => active ? { cancel: true } : undefined;
  pi.on('session_before_switch', preventNavigation);
  pi.on('session_before_fork', preventNavigation);
  pi.on('session_before_tree', preventNavigation);
  pi.on('input', (_input, ctx) => {
    if (!active) return;
    ctx.ui.notify('Factory is running. Use /factory agents or /factory-cancel.', 'warning');
    return { action: 'handled' };
  });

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
    description: 'Build from a plain-language request, preview a plan, or inspect agents',
    async handler(args, ctx) {
      if (!args.trim()) {
        ctx.ui.notify(examples, 'info');
        return;
      }
      if (args.trim() === 'agents') {
        await showAgents(ctx, runs, pi.getAllTools());
        return;
      }
      if (args.trim() === 'models' || args.trim().startsWith('models ')) {
        if (active || planMode.active() || !ctx.isIdle()) {
          ctx.ui.notify('Wait for the factory and plan mode to finish before changing models.', 'warning');
          return;
        }
        try {
          const parts = args.trim().split(/\s+/);
          if (parts.length === 1) {
            const models = await loadModels();
            ctx.ui.notify(`Planner: ${models.planner}\nWorker: ${models.worker}\nSet with /factory models planner|worker provider/model`);
            return;
          }
          if (parts.length !== 3) throw Error('Use /factory models planner|worker provider/model');
          const configured = await setModelConfig({ role: parts[1], model: parts[2],
            probe: async (model: string) => {
              const { provider, id } = parseModel(model);
              const registered = ctx.modelRegistry.find(provider, id);
              if (!registered) return { ok: false, reason: 'Pi does not know this model.' };
              if (!ctx.modelRegistry.hasConfiguredAuth(registered)) return { ok: false, reason: 'Pi has no configured credentials for this model.' };
              return probePiModel(exec, { cwd: ctx.cwd, model });
            },
          });
          ctx.ui.notify(`${parts[1]} set to ${parts[2]} (${configured.result.modelName ?? 'model selected'}). Pi model selection and configured credentials checked without an inference request.`);
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : 'Model configuration failed.', 'error');
        }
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
      const reportProgress = (message: string) => {
        if (ctx.mode === 'tui') {
          ctx.ui.setStatus('factory-workflow', message.split('\n')[0]);
          pi.appendEntry(progressEntry, { message });
        } else ctx.ui.notify(message);
      };
      reportProgress('Factory preparing · /factory agents to inspect');
      background = loadModels().then(models => factory(args, {
        cwd: ctx.cwd, signal: controller.signal,
        progress: reportProgress,
        monitor: runs, models,
        getGoAuth: () => getGoAuth(ctx),
        serviceTools: service => serviceToolsFor(pi, service),
        renderPlan: ({ tasks, checks }) => planSummary(tasks, checks).join('\n'),
      })).then(reportProgress).catch(error => {
        reportProgress(error instanceof Error ? error.message : 'Factory failed.');
        ctx.ui.notify(error instanceof Error ? error.message : 'Factory failed.', 'error');
      }).finally(() => {
        detach();
        ctx.ui.setStatus('factory-workflow', undefined);
        active = undefined;
        background = undefined;
      });
      // Let the terminal accept /factory agents and /factory-cancel while work runs.
      if (ctx.mode !== 'tui') await background;
    },
  });
  pi.registerTool({
    name: 'coding_factory_readonly', label: 'Factory read-only agent',
    description: 'Delegate planning and review to the configured planner or read-only account integration checks to Pi Luna. Do not pass secrets.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }), role: Type.Union([Type.Literal('plan'), Type.Literal('review'), Type.Literal('integration')]), service: Type.Optional(Type.Union([Type.Literal('vercel'), Type.Literal('supabase')])) }),
    async execute(_id, params, signal, _update, ctx) {
      if (active || planMode.active()) throw Error('A factory run or plan mode is active.');
      const result = await runPiReadOnly(exec, { ...params, cwd: ctx.cwd, signal, monitor: runs, models: await loadModels(),
        serviceTools: serviceToolsFor(pi, params.service) });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
  pi.registerTool({
    name: 'coding_factory_implement', label: 'Factory implementation',
    description: 'Run one implementation task in a detached Git worktree. Review its retained diff before integration.',
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: 8000 }) }),
    async execute(_id, params, signal, _update, ctx) {
      if (active || planMode.active()) throw Error('A factory run or plan mode is active.');
      const result = await runWorker(exec, { task: params.task, cwd: ctx.cwd, signal, monitor: runs, models: await loadModels(),
        getGoAuth: () => getGoAuth(ctx) });
      return { content: [{ type: 'text', text: result.text }], details: result, isError: !result.ok };
    },
  });
}
