# Pi Coding Factory

Run a batch of GitHub issues or a local feature plan from Pi. Codex Terra plans and reviews the diffs. DeepSeek through OpenCode Go implements and repairs them when included usage is available. Codex Luna implements when Go is unavailable and handles external service verification.

## Install

Use Node.js 22.19 or newer, Git, Pi 1.7 or newer, and a signed-in Codex CLI. Install and authenticate GitHub CLI to use GitHub issues. For OpenCode Go, install pnpm and connect your existing Console account once. The factory does not require a manually supplied API key.

```sh
npx @opencode/console setup pi
pi install git:github.com/utkarsh348/pi-coding-factory
pi install npm:pi-web-search
```

If Extra Usage is disabled on your Go account, start Pi with `FACTORY_GO_INCLUDED_ONLY=1 pi`. That setting tells the factory to check the account's rolling, weekly, and monthly meters before dispatching. It does not change the account's billing settings. The factory asks Console for a short-lived token to read the meters and uses the Pi Console connection for the worker. Luna handles implementation when the gate fails.

Install a specific revision with `pi install git:github.com/utkarsh348/pi-coding-factory@COMMIT`. To upgrade or roll back an existing pin, replace the package entry with the desired revision and restart Pi.

## Run a batch

From a feature branch in a trusted repository, add a project configuration file named `.factory.json`. List setup and verification commands as arrays of arguments. For a pnpm application, a starting point is:

```json
{
  "setup": [["pnpm", "install", "--frozen-lockfile"]],
  "checks": [["pnpm", "test"], ["pnpm", "lint"]]
}
```

Setup runs in the isolated checkouts, so use it to install dependencies. Terra selects required checks by index. List only commands you trust to run against changes in that repository. Keep credentials and private source material outside worktrees and prompts.

```text
/factory doctor
/factory list --label ready --limit 10
/factory plan --issues 12,14
/factory run --issues 12,14
/factory run --label ready --limit 5
/factory plan --plan docs/OPENCODE_HANDOFF.md
/factory run --plan docs/OPENCODE_HANDOFF.md
/factory verify --service vercel --target "my-project, feature branch, Preview"
/factory verify --service supabase --target "my-preview-project-reference"
/factory-cancel
```

Use an existing GitHub label or explicit issue numbers. In a local Markdown plan, describe each change, its dependencies, and how to verify it. A local plan does not need GitHub authentication. To attach its verification evidence to an open GitHub issue, use `--plan docs/features.md --link 18`. `plan` previews the tasks and `run` plans again against the current branch. `verify` runs a read-only service probe through Codex Luna and names the observed MCP calls. Configure the service in Codex CLI first. MCP access can differ between desktop and spawned sessions.

Pi and Codex use their installed shared skills and each project's instructions. The factory excludes project-local Pi executable extensions in child workers. Put project instructions in a tracked `AGENTS.md` and install reusable skills in your agent's shared skill directory. Use `pi-web-search` from an interactive Pi session with a supported model, such as a Codex OAuth model. Provider support and usage limits apply. DeepSeek through Go uses a different API and should not be assumed to support this extension's native search.

## What a run changes

Up to two ready tasks with disjoint file sets can run together. Terra reviews each captured diff. The factory can send a task back for two repair rounds. Integration runs serially on a separate checkout and publishes checked commits to the original feature branch on `origin`. The run stops publication if the starting branch has moved. The original checkout, including uncommitted files, stays intact. After publication, use a separate clean checkout to inspect the remote result or bring it into your local branch once your edits are safe.

The factory records issue evidence with comments on mapped GitHub issues. Existing issues stay open for a maintainer to confirm any acceptance criteria outside the run. Worktree paths, model, commit, and check results are recorded in `~/.pi-coding-factory/runs/`. When a run fails or you cancel it, inspect the report and the retained worktrees before running it again. A completed or partial worker is not automatically relaunched. Remove finished worktrees with `git worktree remove` after review.

A worktree separates checkouts. It is not an OS sandbox. Use the factory in repositories whose project instructions and check commands you trust.

## Verify changes to the factory

```sh
npm test
git diff --check
```

The test suite uses disposable Git repositories for scope enforcement, repairs, dependencies, and branch races. A live subscription and connected MCP services are required to verify those integrations.
