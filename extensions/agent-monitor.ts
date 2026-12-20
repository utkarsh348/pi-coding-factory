import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import {
  AgentBrowser, attemptSummary, reportLines, statusLine, widgetLines,
} from './agent-view.mjs';
import { AgentTranscriptView } from './agent-transcript.ts';

type Attempt = {
  id: string; runId?: string; runDir?: string; role: string; taskId?: string | null; repair?: number;
  cwd?: string; requestedModel?: string; observedModel?: string; status: string; startedAt: number;
  finishedAt?: number; latest?: string; sessionId?: string; sessionFile?: string;
  trace?: any[]; traceTruncated?: { entries?: number; content?: boolean; file?: boolean };
};

type ToolInfo = { name: string; renderCall?: unknown; renderResult?: unknown };

type Runs = {
  snapshot(): Attempt[];
  restore(dirs?: string[]): Promise<void>;
  subscribe(listener: () => void): () => void;
};

const dim = (theme: any, text: string) => theme.fg('dim', text);

export function attachAgentStatus(ctx: ExtensionContext, runs: Runs) {
  let open = true;
  const render = () => {
    if (!open) return;
    try {
      const attempts = runs.snapshot();
      ctx.ui.setStatus('factory-agents', attempts.some(a => a.status === 'running') ? statusLine(attempts) : undefined);
      ctx.ui.setWidget('factory-agents', widgetLines(attempts));
    } catch { /* The view may close while an attempt is finishing. */ }
  };
  const unsubscribe = runs.subscribe(render);
  const timer = setInterval(render, 1000);
  render();
  return () => {
    open = false;
    clearInterval(timer);
    unsubscribe();
    try {
      ctx.ui.setStatus('factory-agents', undefined);
      ctx.ui.setWidget('factory-agents', undefined);
    } catch { /* Nothing to clear. */ }
  };
}

function listLines(attempts: Attempt[], selected: number, theme: any, width: number) {
  const visible = 10;
  const start = Math.max(0, Math.min(selected - Math.floor(visible / 2), attempts.length - visible));
  const lines = [theme.fg('accent', `Factory agents · ${attempts.length}`), ''];
  attempts.slice(start, start + visible).forEach((attempt, offset) => {
    const index = start + offset;
    const marker = index === selected ? theme.fg('accent', '> ') : '  ';
    lines.push(marker + attemptSummary(attempt));
    lines.push(dim(theme, '    ' + [attempt.runId, attempt.latest ?? 'Waiting'].filter(Boolean).join(' · ')));
  });
  if (start > 0) lines.splice(1, 0, dim(theme, `↑ ${start} earlier`));
  if (start + visible < attempts.length) lines.push(dim(theme, `↓ ${attempts.length - start - visible} later`));
  lines.push('', dim(theme, '↑/↓ select · Enter transcript · Esc close'));
  return lines.map(line => truncateToWidth(line, width));
}

export async function showAgents(ctx: ExtensionContext, runs: Runs, tools: ToolInfo[] = []) {
  await runs.restore();
  const attempts = runs.snapshot();
  if (!attempts.length) {
    ctx.ui.notify('No factory agents recorded yet. Start one with /factory run --prompt "…".', 'info');
    return;
  }
  if (ctx.mode !== 'tui') {
    ctx.ui.notify(reportLines(attempts).join('\n'), 'info');
    return;
  }

  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    const browser = new AgentBrowser(runs);
    browser.selectFirst();
    let view: AgentTranscriptView | undefined;
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;

    const invalidate = () => {
      cachedWidth = undefined;
      cachedLines = undefined;
    };
    const unsubscribe = browser.subscribe(() => {
      invalidate();
      try { tui.requestRender(); } catch { /* The run continues after the view closes. */ }
    });
    browser.attach();

    return {
      render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;
        const list = browser.attempts();
        if (browser.mode === 'list' || !list.length) {
          if (!list.length && browser.mode !== 'list') browser.back();
          if (browser.selected >= list.length) browser.selected = Math.max(0, list.length - 1);
          cachedLines = listLines(list, browser.selected, theme, width);
        } else {
          const attempt = browser.activeAttempt();
          if (!attempt) {
            browser.back();
            cachedLines = listLines(list, browser.selected, theme, width);
          } else {
            if (!view || view.attemptId !== attempt.id) {
              view = new AgentTranscriptView({ tui, theme, keybindings, attempt, tools });
            }
            view.update(attempt);
            cachedLines = view.render(width, { follow: browser.follow, scroll: browser.scroll });
            browser.noteViewport(view.viewport);
          }
        }
        cachedWidth = width;
        return cachedLines;
      },
      handleInput(data: string): void {
        if (browser.mode === 'list') {
          if (keybindings.matches(data, 'tui.select.up')) {
            browser.move(-1);
          } else if (keybindings.matches(data, 'tui.select.down')) {
            browser.move(1);
          } else if (keybindings.matches(data, 'tui.select.confirm')) {
            browser.confirm();
          } else if (keybindings.matches(data, 'tui.select.cancel')) {
            browser.close();
            done();
            return;
          } else return;
        } else if (keybindings.matches(data, 'tui.select.cancel')) {
          browser.back();
          view = undefined;
        } else if (keybindings.matches(data, 'tui.select.up')) {
          browser.move(-1);
        } else if (keybindings.matches(data, 'tui.select.down')) {
          browser.move(1);
        } else if (view?.handleKey(data)) {
          // The transcript view owns the tool expansion binding.
        } else return;
        invalidate();
        try { tui.requestRender(); } catch { /* The run continues after the view closes. */ }
      },
      handleMouse(event: any): { handled: boolean } | undefined {
        const result = browser.mode === 'transcript' ? view?.handleMouse(event) : undefined;
        if (result?.handled) {
          invalidate();
          try { tui.requestRender(); } catch { /* The run continues after the view closes. */ }
        }
        return result;
      },
      invalidate,
      dispose() {
        browser.close();
        view = undefined;
        unsubscribe();
      },
    };
  });
}
