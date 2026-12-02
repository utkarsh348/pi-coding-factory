# Pi Coding Factory

Plan, build, review, and publish a change from Pi. Terra plans and reviews. A worker implements and repairs in a separate Git worktree.

## Setup

Use Node.js 22.19+, Git, and Pi 1.7+. Sign in to OpenAI Codex with Pi's `/login`, then install the factory.

```sh
pi install /absolute/path/to/pi-coding-factory
```

To use OpenCode Go, install pnpm and run `npx @opencode/console setup pi`. The factory uses DeepSeek when all three Go meters show available allowance and falls back to Codex Luna when Go is unavailable.

Commit a `.factory.json` with your project's verification commands. Commands use argument arrays. Add a `setup` array for any commands the worktrees need before checks.

```json
{ "checks": [["npm", "test"]] }
```

## Plan from the Pi prompt

Type a request directly in the prompt line. Batch commands require a signed-in Codex CLI.

```text
/factory Add a dry-run option and test its output.
/factory plan Add a dry-run option and test its output.
/factory run --prompt "Add a dry-run option and test its output."
```

The first two commands preview a plan. The third plans again and executes. To discuss and revise a plan in the same conversation, press **Ctrl+Alt+P**, describe the change, then type **execute the plan** when Terra has recorded it. Press the shortcut again to leave plan mode.

## Other commands

| Command | Purpose |
| --- | --- |
| `/factory plan --plan docs/feature.md` | Preview a batch from Markdown. Use `run` to execute it. |
| `/factory run --issues 12,14` | Run from GitHub issues. Use `--label ready --limit 5` to select by label. GitHub selection requires a signed-in `gh`. |
| `/factory list --label ready` | List open issues. |
| `/factory verify --service vercel --target "my-project, feature branch, Preview"` | Probe Vercel or Supabase through the configured Codex MCP connection. |
| `/factory doctor` | Check access and routing. |
| `/factory-cancel` | Stop an active run. |

## What execution does

Run on a named feature branch with an `origin` remote. The factory allows up to **five repair rounds**, each followed by review. After approval and passing checks, it pushes to the original feature branch on `origin`. Your starting checkout stays intact.

Run reports and retained worktrees are under `~/.pi-coding-factory/runs/`. Batch reports include checks, model usage, and publication status. Worktrees share Git configuration and system access, so use trusted projects and commands.

To verify changes to the factory, run `npm test` and `git diff --check`.
