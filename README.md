# Pi coding factory

A small Pi package for planning with Codex Terra, implementing bounded tasks in Git worktrees, and investigating integrations with Codex Luna.
It uses existing Codex and OpenCode credentials. It does not store credentials.

## Install

Install Node.js 22.19 or newer, Git, [Pi](https://github.com/earendil-works/pi), [Codex CLI](https://developers.openai.com/codex/cli/), and [OpenCode](https://opencode.ai/). Sign in to the providers you intend to use. Check the exact model IDs available in your accounts.

```sh
pi install git:github.com/utkarsh348/pi-coding-factory
```

Start Pi in a trusted Git repository. Ask it to use the `coding-factory` skill. Pi discovers project `.agents/skills` and shared `~/.agents/skills` separately. This package does not copy or install private skills.

## Example

Ask Pi: “Use coding-factory to plan issue 42, then implement the accepted fix.”
Pi can call `coding_factory_codex` with `plan`, then `coding_factory_implement` with a bounded task. The worker creates a detached worktree from the current commit and returns its path. Inspect `git -C <worktree> status --short`, the diff, untracked files, and tests before applying changes. Uncommitted changes in the original checkout are not included.

`coding_factory_codex` with `integration` starts a read-only Luna investigation. Configure the required MCP servers separately in Codex, and verify their permissions in that session. Planning uses `gpt-6.1-terra`; integration and fallback implementation use `gpt-6-luna`. If a model is not available, the tool reports failure; change the package configuration for your account rather than assuming another model ran.

## OpenCode Go

The default implementation worker is Codex Luna. To use DeepSeek through Go, connect Pi with `npx @opencode/console setup pi`. The worker uses that connection; no separate API key is required. Disable Extra Usage in OpenCode's account settings, then set `FACTORY_GO_INCLUDED_ONLY=1` before starting Pi. This variable is your explicit statement that Extra Usage is disabled; the package cannot verify that setting.

The factory obtains a short-lived Console token and checks Go's rolling, weekly, and monthly usage meters before dispatch. It runs the worker through Pi so the Console extension supplies its connection. The token is not stored or included in the worker prompt. It uses `opencode-go/deepseek-v4.1-flash` only when all meters are available and below their limits. Otherwise it selects Codex Luna. The model alias does not prove a specific serving revision. A running task can exhaust its allowance, so the account-level Extra Usage setting matters throughout the run.

## Search and skills

Pi can load a separately installed search extension, such as `pi-exa-search`. That extension requires an Exa API key and its provider's usage terms apply. This package does not install third-party search software or send queries itself. Pi's normal project and shared skill discovery exposes your design, review, and code quality skills; verify their compatibility with the installed harness.

## Boundaries

The factory does not merge, push, deploy, or clean up a worker's worktree. A worktree separates checkouts; it is not a security sandbox. The worker prompt restricts scope, but does not enforce file or network isolation. Codex's read-only sandbox covers local file writes, not necessarily remote MCP mutations. Review account permissions and approve remote actions under your own rules. Treat model output as untrusted, and never include secrets or private chat exports in task prompts.

No automatic retry occurs after a worker starts. An interrupted or failed task may have changed its worktree; inspect it before reassignment. Worktrees are kept in `~/.pi-coding-factory/worktrees`. Remove them explicitly with `git worktree remove` after review.

## Verify

```sh
node --test tests/*.test.mjs
```

The tests exercise routing, failure handling, command arguments, and worktree isolation using stub workers. They do not prove that your subscriptions, live MCP services, or model providers are available.
