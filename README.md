# Pi Coding Factory

Plan, implement, review, and publish a feature from one Pi conversation. Terra plans and reviews. A child Pi session implements and repairs with OpenCode Go DeepSeek or Codex Luna.

## Install

Use Node.js 22.19 or newer, Git, and Pi 1.7 or newer. Sign in to OpenAI Codex through Pi's `/login`. For OpenCode Go, install pnpm and connect your existing Console account once.

```sh
npx @opencode/console setup pi
pi install /absolute/path/to/pi-coding-factory
```

Start Pi with `pi`. The factory checks the rolling, weekly, and monthly Go meters before dispatch. It uses `opencode-go/deepseek-v4.1-flash` when all three show available allowance. It uses `openai-codex/gpt-6-luna` when Go allowance is exhausted or unknown. Confirmed exhaustion during a run switches the child to Luna in the same worktree. Keep Extra Usage off if you want Go to block requests beyond your allowance.

After publishing a revision to GitHub, install its exact commit with `pi install git:github.com/utkarsh348/pi-coding-factory@FULL_COMMIT_SHA`. Replace any older factory extension entry so Pi loads a single copy.

## Plan and execute in Pi

1. Start Pi from a named feature branch in a trusted Git repository with an `origin` remote. Commit a `.factory.json` with your verification commands. For a Node package, use `{"checks":[["npm","test"]]}`.
2. Press **Ctrl+Alt+P**. Pi selects `openai-codex/gpt-6.1-terra` and enters read-only planning. Example request: “Plan a function that counts nonblank lines. Include a regression test for whitespace-only lines.”
3. Review and revise the plan in the conversation. When Terra records the final plan, type **execute the plan**.
4. Watch the handoff, worker activity, check results, and Terra review in Pi. Terra sends blocking findings back automatically. After the checks pass and Terra approves, the factory pushes to the original feature branch on `origin`. The original checkout retains its current files and branch tip.

Use `/factory-cancel` to stop an active run. Press **Ctrl+Alt+P** again after the run to restore your previous model and tools. Pi shows the evidence directory and retains the worktree after completion, cancellation, or failure. On resume, inspect the last recorded phase, candidate commit, and publication status. Start a new plan if you want Pi to launch another run.

Planning and review take place in the same Pi conversation. Both worker models use child Pi sessions and the provider sign-ins described above. A worktree separates checkouts. It is not an OS sandbox.

## Run a batch

The batch and service commands also require a signed-in Codex CLI. Install and authenticate GitHub CLI for GitHub issue selection.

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

Batch summaries include each planning, worker, repair, and review attempt. They capture the selected and observed models, available Go meter readings, and token counts from Codex or Pi's native JSON stream. Codex thread IDs can match attempts to native session records. Use a matching provider cost record for monetary amounts. A missing cost record leaves the amount unavailable.

A worktree separates checkouts. It is not an OS sandbox. Use the factory in repositories whose project instructions and check commands you trust.

## Verify changes to the factory

```sh
npm test
git diff --check
```

The test suite uses disposable Git repositories. The interactive sample counts nonblank lines and catches a worker change that counts whitespace-only lines. It verifies that the repair reaches the same worktree and that the approved tree reaches a local bare remote. It also covers duplicate execution, cancellation, quota fallback after partial work, candidate changes, and remote branch races. The sample uses fixture workers for deterministic results.

A live Pi 1.7.0 run of the nonblank-line sample used Terra and OpenCode Go DeepSeek. Six checks passed, Terra approved, and the sample published to a disposable local remote. A separate run simulated an exhausted Go meter and verified that a live Pi Luna worker produced a passing candidate.
