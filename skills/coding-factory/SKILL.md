---
name: coding-factory
description: Plan a coding task with Terra, delegate implementation to a worktree, and route integration checks to Codex with Luna.
---

# Coding factory

Read the repository's AGENTS.md and applicable skills before starting. Preserve unrelated changes.
Use `coding_factory_codex` with role `plan` for a read-only Terra plan. Give the planner the task and relevant constraints.
Split the accepted plan into bounded tasks with acceptance criteria, allowed files, and checks.
Use `coding_factory_implement` for one task at a time. It creates a detached worktree from HEAD.
Tell the user that uncommitted changes are not copied. Review its status, diff, untracked files, and test evidence before integration.
The tool reports the selected provider and model. A failure can leave a partial worktree; inspect it before retrying.
Use `coding_factory_codex` with role `integration` for account-connected investigations with Luna.
Confirm the actual MCP tool is available in that Codex session. Follow the user's authorization rules for remote changes.
Apply the relevant design, code quality, and review skills available in the project or shared skills directories.
Do not pass credentials, private exports, or unnecessary personal data in task prompts.
A worktree separates files; it is not a security sandbox. The read-only Codex prompt does not restrict remote MCP writes.
