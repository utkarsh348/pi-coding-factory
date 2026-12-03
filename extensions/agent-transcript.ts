import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getMarkdownTheme,
} from '@earendil-works/pi-coding-agent';
import { Text, truncateToWidth } from '@earendil-works/pi-tui';
import { formatDuration, modelOf } from './agent-view.mjs';

type TraceEntry = {
  kind: 'message' | 'tool';
  key: string;
  role?: 'user' | 'assistant';
  message?: { role: string; content: Array<{ type: string; text: string }>; timestamp?: number };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  status?: string;
  result?: { content?: unknown; details?: unknown; isError?: boolean; durationMs?: number };
  isError?: boolean;
  durationMs?: number;
  partialOutput?: string;
  truncated?: boolean;
  streaming?: boolean;
  timestamp?: number;
  orphan?: boolean;
};

type Attempt = {
  id: string; role: string; taskId?: string | null; repair?: number; cwd?: string;
  status: string; startedAt: number; finishedAt?: number; requestedModel?: string; observedModel?: string;
  sessionId?: string; trace?: TraceEntry[]; traceTruncated?: { entries?: number; content?: boolean; file?: boolean };
};

type ToolInfo = { name: string; renderCall?: unknown; renderResult?: unknown };

const definitionFactories: Record<string, (options?: unknown) => any> = {
  read: createReadToolDefinition,
  bash: createBashToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
  powershell: createPowerShellToolDefinition,
};

function readable(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return value.map(item => readable(item, depth + 1)).join(', ');
  return Object.entries(value as Record<string, unknown>)
    .map(([key, item]) => key + ': ' + readable(item, depth + 1))
    .join(' · ');
}

// Stock renderers cover the built-in tools. Unknown calls get a readable
// summary instead of the component's raw JSON fallback.
function unknownDefinition(name: string) {
  return {
    name,
    renderCall: (args: unknown, theme: any) => {
      const title = theme.fg('toolTitle', theme.bold(name));
      const entries = args && typeof args === 'object' && !Array.isArray(args)
        ? Object.entries(args as Record<string, unknown>) : [];
      if (!entries.length) return new Text(title, 0, 0);
      return new Text([title, ...entries.map(([key, value]) =>
        theme.fg('dim', '  ' + key + ': ') + readable(value))].join('\n'), 0, 0);
    },
  };
}

function definitionsFor(tools: ToolInfo[], trace: TraceEntry[]) {
  const names = new Set([...tools.map(tool => tool.name), ...trace.map(entry => entry.toolName).filter(Boolean)]);
  const definitions = new Map<string, any>();
  // Prefer render definitions supplied by getAllTools(). Pi 1.7 returns only
  // built-in tool metadata there, so match those names to the public stock
  // definition factories exported from the package root.
  for (const tool of tools) {
    if (tool.renderCall || tool.renderResult) definitions.set(tool.name, tool);
  }
  for (const name of names) {
    if (definitions.has(name)) continue;
    const factory = definitionFactories[name as string];
    if (!factory) {
      definitions.set(name as string, unknownDefinition(name as string));
      continue;
    }
    try { definitions.set(name as string, factory()); } catch {
      definitions.set(name as string, unknownDefinition(name as string));
    }
  }
  return definitions;
}

function textOf(entry: TraceEntry) {
  return entry.message?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
}

export class AgentTranscriptView {
  private tui: any;
  private theme: any;
  private keybindings: any;
  private attempt?: Attempt;
  private tools: ToolInfo[];
  private components = new Map<string, { component: any; signature: string }>();
  private expanded = new Set<string>();
  private ranges: Array<{ entry: TraceEntry; start: number; end: number }> = [];
  private offset = 0;
  private maxScroll = 0;
  private bodyHeight = 16;
  private bodyTop = 0;
  private expandKey = 'e';

  constructor({ tui, theme, keybindings, attempt, tools = [] }: {
    tui: any; theme: any; keybindings: any; attempt: Attempt; tools?: ToolInfo[];
  }) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.tools = tools;
    this.attempt = attempt;
    try {
      const keys = keybindings?.getKeys?.('app.tools.expand');
      if (Array.isArray(keys) && keys.length) this.expandKey = keys[0];
    } catch { /* Keep the readable fallback label. */ }
  }

  get attemptId() {
    return this.attempt?.id;
  }

  get viewport() {
    return { maxScroll: this.maxScroll, offset: this.offset };
  }

  update(attempt: Attempt) {
    if (this.attempt?.id !== attempt.id) this.components.clear();
    this.attempt = attempt;
  }

  private ui = () => ({
    requestRender: () => {
      try { this.tui.requestRender(); } catch { /* The parent session may be shutting down. */ }
    },
  });

  private fg(key: string, text: string) {
    try { return this.theme.fg(key, text); } catch { return this.theme.fg('dim', text); }
  }

  private messageComponent(entry: TraceEntry) {
    const text = textOf(entry);
    const signature = entry.role + ':' + text + ':' + Boolean(entry.truncated);
    const cached = this.components.get(entry.key);
    if (cached?.signature === signature) return cached.component;
    const markdownTheme = getMarkdownTheme();
    const component = entry.role === 'user'
      ? new UserMessageComponent(text, markdownTheme, 1, [], entry.key, entry.timestamp)
      : new AssistantMessageComponent(
        { role: 'assistant', content: [{ type: 'text', text }], timestamp: entry.timestamp } as any,
        true, markdownTheme, 'Thinking...', 1, [], entry.key, entry.timestamp,
      );
    this.components.set(entry.key, { component, signature });
    return component;
  }

  private toolComponent(entry: TraceEntry, definitions: Map<string, any>) {
    const id = entry.toolCallId ?? entry.key;
    const signature = JSON.stringify([id, entry.toolName, entry.args]);
    let cached = this.components.get(entry.key);
    let component = cached?.component;
    if (!component || cached?.signature !== signature) {
      component = new ToolExecutionComponent(
        entry.toolName ?? 'unknown', id, entry.args ?? {}, {},
        definitions.get(entry.toolName ?? ''), this.ui(), this.attempt?.cwd,
      );
      this.components.set(entry.key, { component, signature });
    }
    if (entry.status !== 'pending') {
      component.markExecutionStarted?.();
      component.setArgsComplete?.();
    }
    if (entry.partialOutput !== undefined && entry.status === 'running') {
      component.updateResult?.({
        content: [{ type: 'text', text: entry.partialOutput }],
        isError: false,
      }, true);
    } else if (entry.result) {
      component.updateResult?.({
        content: entry.result.content ?? [],
        details: entry.result.details,
        isError: entry.isError === true || entry.result.isError === true,
        durationMs: entry.durationMs ?? entry.result.durationMs,
      }, false);
    }
    component.setExpanded?.(this.expanded.has(entry.key));
    return component;
  }

  private decoration(entry: TraceEntry) {
    if (entry.kind !== 'tool') return [];
    const lines: string[] = [];
    if (entry.status === 'missing') {
      lines.push(this.fg('error', '  missing result · the agent stopped before this tool returned'));
    } else if (entry.status === 'failed') {
      lines.push(this.fg('error', '  failed'));
    } else if (entry.status === 'running') {
      lines.push(this.fg('dim', '  running…'));
    } else if (entry.status === 'pending') {
      lines.push(this.fg('dim', '  queued'));
    } else if (entry.status === 'succeeded') {
      lines.push(this.fg('success', '  ✓ done'));
    }
    if (entry.orphan) lines.push(this.fg('warning', '  result arrived without a matching call'));
    if (entry.toolName === 'read' && entry.result && !this.expanded.has(entry.key)) {
      lines.push(this.fg('dim', `  result hidden · ${this.expandKey} to expand`));
    }
    if (entry.truncated) {
      lines.push(this.fg('muted', '  output truncated to keep the transcript bounded'));
    }
    return lines;
  }

  private header(width: number) {
    const attempt = this.attempt!;
    const task = attempt.taskId ? ' · ' + attempt.taskId : '';
    const repair = attempt.repair ? ' · repair ' + attempt.repair : '';
    const end = attempt.finishedAt ?? Date.now();
    const lines = [
      this.theme.fg('accent', `${attempt.role}${task}${repair}`),
      this.theme.fg('dim', `${attempt.status} · ${formatDuration(attempt.startedAt, end)} · ${modelOf(attempt)}`),
    ];
    const session = attempt.sessionId ? 'session ' + attempt.sessionId : 'session pending';
    const following = this.offset >= this.maxScroll;
    const position = following
      ? attempt.status === 'running' ? 'live · following new output' : 'at newest output'
      : this.offset === 0 ? '↑ top of transcript' : `↑ ${this.maxScroll - this.offset} lines earlier`;
    lines.push(this.theme.fg('dim', `${session} · ${position}`));
    const truncated = attempt.traceTruncated ?? {};
    if (truncated.entries) lines.push(this.fg('warning', `↑ ${truncated.entries} earlier entries omitted (300-entry cap)`));
    if (truncated.file) lines.push(this.fg('warning', '↑ session tail only (256 KiB read cap)'));
    if (truncated.content) lines.push(this.fg('warning', 'some messages or tool output are truncated'));
    lines.push('');
    return lines.map(line => truncateToWidth(line, width));
  }

  private extraHeaderLines() {
    const truncated = this.attempt?.traceTruncated ?? {};
    return (truncated.entries ? 1 : 0) + (truncated.file ? 1 : 0) + (truncated.content ? 1 : 0);
  }

  private footer(width: number) {
    return ['', truncateToWidth(this.theme.fg('dim',
      `↑/↓ scroll · ${this.expandKey}/click expand tool · Esc back · read-only`), width)];
  }

  private toggleFocusedTool() {
    const tools = this.ranges.filter(range => range.entry.kind === 'tool');
    if (!tools.length) return;
    const middle = this.offset + Math.floor(this.bodyHeight / 2);
    const focused = tools.find(range => range.start <= middle && range.end >= middle)
      ?? [...tools].reverse().find(range => range.start <= middle)
      ?? tools[tools.length - 1];
    const key = focused.entry.key;
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    this.components.delete(key);
    this.ui().requestRender();
  }

  handleMouse(event: any) {
    const y = event.y - this.bodyTop + this.offset;
    const hit = this.ranges.find(range => y >= range.start && y <= range.end);
    if (!hit) return undefined;
    if (hit.entry.kind === 'tool') {
      this.toggleTool(hit.entry.key);
      return { handled: true };
    }
    return undefined;
  }

  private toggleTool(key: string) {
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    this.components.delete(key);
    this.ui().requestRender();
  }

  handleKey(data: string) {
    if (this.keybindings?.matches?.(data, 'app.tools.expand')) {
      this.toggleFocusedTool();
      return true;
    }
    return false;
  }

  render(width: number, { follow = true, scroll = 0 }: { follow?: boolean; scroll?: number } = {}): string[] {
    const attempt = this.attempt;
    if (!attempt) return [];
    const rows = Number(this.tui?.terminal?.rows ?? this.tui?.rows ?? process.stdout.rows ?? 24);
    this.bodyHeight = Math.max(6, Math.min(30, rows - this.extraHeaderLines() - 9));
    const trace = attempt.trace ?? [];
    const definitions = definitionsFor(this.tools, trace);
    const liveKeys = new Set(trace.map(entry => entry.key));
    for (const key of this.components.keys()) if (!liveKeys.has(key)) this.components.delete(key);

    const body: string[] = [];
    this.ranges = [];
    if (!trace.length) {
      body.push(this.theme.fg('dim', 'Waiting for output.'));
    }
    for (const entry of trace) {
      const start = body.length;
      if (entry.kind === 'tool') {
        body.push(...this.toolComponent(entry, definitions).render(width));
        body.push(...this.decoration(entry));
      } else {
        body.push(...this.messageComponent(entry).render(width));
      }
      this.ranges.push({ entry, start, end: Math.max(start, body.length - 1) });
    }

    this.maxScroll = Math.max(0, body.length - this.bodyHeight);
    this.offset = follow ? this.maxScroll : Math.min(this.maxScroll, Math.max(0, scroll));
    const window = body.slice(this.offset, this.offset + this.bodyHeight);
    const header = this.header(width);
    this.bodyTop = header.length;
    const footer = this.footer(width);
    return [...header, ...window, ...footer];
  }
}
