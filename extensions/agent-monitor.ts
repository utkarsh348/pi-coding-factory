import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { attemptDetail, attemptSummary, moveSelection, reportLines, scrollTranscript, statusLine, transcriptWindow, widgetLines } from './agent-view.mjs';

type Attempt = {
  id: string; runId?: string; runDir?: string; role: string; taskId?: string | null; repair?: number;
  requestedModel?: string; observedModel?: string; status: string; startedAt: number; finishedAt?: number;
  latest?: string; lines?: string[]; draft?: string; sessionId?: string; sessionFile?: string;
};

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
      ctx.ui.setStatus('factory-agents', statusLine(attempts));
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

function transcriptView(attempt: Attempt, theme: any, width: number, follow: boolean, scroll: number) {
  const view = transcriptWindow(attempt, width, 18, follow ? Infinity : scroll);
  const position = view.following ? 'live · following' : `↑ ${view.maxScroll - view.offset} earlier`;
  const lines = [
    theme.fg('accent', `${attempt.role}${attempt.taskId ? ' · ' + attempt.taskId : ''} · ${attempt.status}`),
    dim(theme, attemptSummary(attempt)),
    dim(theme, attemptDetail(attempt)),
    dim(theme, position),
    '',
    ...view.lines,
    '',
    dim(theme, '↑/↓ scroll · Esc back · transcript is read-only'),
  ];
  return { lines: lines.map(line => truncateToWidth(line, width)), view };
}

export async function showAgents(ctx: ExtensionContext, runs: Runs) {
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
    let mode: 'list' | 'transcript' = 'list';
    const running = attempts.findIndex(attempt => attempt.status === 'running');
    let selected = running >= 0 ? running : attempts.length - 1;
    let activeId: string | undefined;
    let follow = true;
    let scroll = 0;
    let lastMax = 0;
    let lastOffset = 0;
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;

    const invalidate = () => {
      cachedWidth = undefined;
      cachedLines = undefined;
    };
    const unsubscribe = runs.subscribe(() => {
      invalidate();
      try { tui.requestRender(); } catch { /* The run continues after the view closes. */ }
    });
    const active = () => runs.snapshot().find(attempt => attempt.id === activeId);

    return {
      render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;
        const list = runs.snapshot();
        if (mode === 'list') {
          if (selected >= list.length) selected = Math.max(0, list.length - 1);
          cachedLines = listLines(list, selected, theme, width);
        } else {
          const attempt = active();
          if (!attempt) {
            mode = 'list';
            cachedLines = listLines(list, selected, theme, width);
          } else {
            const view = transcriptView(attempt, theme, width, follow, scroll);
            lastMax = view.view.maxScroll;
            lastOffset = view.view.offset;
            cachedLines = view.lines;
          }
        }
        cachedWidth = width;
        return cachedLines;
      },
      handleInput(data: string): void {
        const list = runs.snapshot();
        if (mode === 'list') {
          if (keybindings.matches(data, 'tui.select.up')) {
            selected = moveSelection(selected, -1, list.length);
          } else if (keybindings.matches(data, 'tui.select.down')) {
            selected = moveSelection(selected, 1, list.length);
          } else if (keybindings.matches(data, 'tui.select.confirm')) {
            activeId = list[selected]?.id;
            if (activeId) {
              mode = 'transcript';
              // Follow a live child; open a finished transcript at its first recorded line.
              follow = list[selected]?.status === 'running';
              scroll = 0;
            }
          } else if (keybindings.matches(data, 'tui.select.cancel')) {
            done();
            return;
          } else return;
        } else {
          if (keybindings.matches(data, 'tui.select.cancel')) {
            mode = 'list';
            follow = true;
          } else if (keybindings.matches(data, 'tui.select.up')) {
            const next = scrollTranscript(follow ? lastMax : lastOffset, lastMax, -3);
            scroll = next.offset;
            follow = next.following;
          } else if (keybindings.matches(data, 'tui.select.down')) {
            const next = scrollTranscript(follow ? lastMax : lastOffset, lastMax, 3);
            scroll = next.offset;
            follow = next.following;
          } else return;
        }
        invalidate();
        try { tui.requestRender(); } catch { /* The run continues after the view closes. */ }
      },
      invalidate,
      dispose() {
        unsubscribe();
      },
    };
  });
}
