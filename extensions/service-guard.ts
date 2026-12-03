import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.registerFlag('factory-service-tools', { type: 'string', description: 'Factory MCP read allowlist' });
  const allowed = () => new Set(String(pi.getFlag('factory-service-tools') ?? '').split(',').filter(Boolean));
  const tools = () => pi.getAllTools().filter(tool => allowed().has(tool.name)
    && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true).map(tool => tool.name);

  pi.registerCommand('factory-service-ready', {
    description: 'Verify the configured MCP read tools before a factory probe',
    async handler(_args, ctx) {
      const available = tools();
      if (!available.length) return;
      pi.setActiveTools(available);
      ctx.ui.notify('Factory MCP reads ready.', 'info');
    },
  });
  pi.on('tool_call', event => {
    if (!tools().includes(event.toolName)) return { block: true, reason: 'Factory service probes allow only the selected MCP read tools.' };
  });
}
