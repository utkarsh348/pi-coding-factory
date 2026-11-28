# Factory design

## Ordered design

```text
extensions/core.mjs
  validTask(task) -> boolean
  selectWorker(environment, usage client) -> provider, model, reason
  runCodex(exec, task, role, cwd) -> result
  runWorker(exec, task, cwd) -> result and retained worktree
extensions/index.ts
  Registers coding_factory_codex and coding_factory_implement with Pi.
skills/coding-factory/SKILL.md
  Guides the coordinator through planning, delegation, and review.
tests/core.test.mjs
  Checks routing, failures, and worktree isolation.
```

Pi owns the interactive session. Each worker owns its separate process and worktree. The parent repository retains its current checkout and uncommitted state. Each invocation creates a unique detached worktree from HEAD. The worktree remains available after success, failure, or timeout. No automatic retry or integration occurs. No database or persistent task ledger is used.

The Go selector requires an explicit included-only billing assertion, a key, and healthy rolling, weekly, and monthly meters. It selects Luna if evidence is missing or a meter is exhausted. Once a worker starts, failure does not trigger another worker. This prevents a second worker from overwriting a partial result. Git worktrees do not enforce filesystem or network access.

## Behavior and evidence

| Behavior | Verification |
| --- | --- |
| Select DeepSeek only with included-only confirmation and healthy Go meters. | Test healthy, exhausted, missing, and unavailable meters. |
| Send bounded planning and integration tasks to Codex. | Test model selection, argument handling, invalid input, and process failure. |
| Keep implementation separate from the original checkout. | Test a real Git worktree with a dirty original checkout and a stub worker. |
| Preserve partial work after failures. | Test failed worker and failed worktree creation without retries. |
| Load the package in Pi. | Install it into an isolated Pi configuration and inspect registered tools and skill. |
| Run an implementation task. | Run a real Codex Luna worker against a disposable repository. |

Live Go requests require a configured account and confirmed billing settings. MCP access depends on the user's Codex session. The automated tests use stubs for these boundaries.
