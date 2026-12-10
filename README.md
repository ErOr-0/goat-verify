# goat workflow

Claude plans and decides. Command Code models (GOAT plan) write the code. A script, not a
model, decides whether the work is accepted.

## How a code change flows

1. If the request leaves decisions open, Claude asks you about them first, in rounds, each
   question with a recommended answer. Then it writes a short task and picks a tier.
2. Only at a design fork: a worker proposes two designs and Claude picks one.
3. A worker writes a failing test. The script runs it and requires it to fail.
4. A worker fixes the code in a throwaway copy of the repository.
5. The script runs the test and your checks, and rejects shortcuts (see below).
6. A different model reviews the change and can run code to prove a finding. It can also say
   the task needs a design decision, which comes back to Claude.
7. Verdict: `PASS` (copied into your folder), `FAIL` or `BLOCKED` (your folder is not touched).

A rejected attempt is sent back once, then a stronger model starts again from clean code.

A small text or styling change takes a short lane instead (`--kind edit`): one model call, the
shortcut checks and a size limit, then Claude reads the patch. It takes seconds.

## What the script rejects

- A "fix" with no test that failed before and passes after.
- Edited or deleted existing tests, or changed test, lint or build settings.
- Skipped tests, assertions that cannot fail, silenced warnings, empty catch blocks.
- TODOs and stubs, `any` casts, debug output, comments that narrate the edit, stray files.
- New dependencies, migrations or schema changes that no design decision covers.

## You need

- [Claude Code](https://claude.com/claude-code)
- [Command Code](https://commandcode.ai), installed and logged in (`command-code login`)
- Node.js 20 or newer, and git

Nothing else to set up: the skill runs the checker with `npx goat-verify`, which npm downloads
the first time. The plugin is in `plugin/` and the checker's source is in `cli/`.

## Install

```
claude plugin marketplace add ErOr-0/goat
claude plugin install goat-verify@goat-skills
```

Then tell Claude to use it for code changes, for example in your `CLAUDE.md`:
"For any request that changes code, use the goat skill."

## Use it

In any project, ask Claude for the change as usual. The `goat` skill does the rest. Evidence
for every run is in `.goat/runs/` inside that repository (ignored by git on your machine only).

To check that the tools and models are still there, ask Claude to "run goat doctor".

## Where your data goes

goat has no server of its own and keeps nothing outside your machine. It does send data to
other services:

- **Command Code and the model providers it uses.** The task text and the code the worker
  reads in your repository go to the models named in `routing.json`, through your own Command
  Code account. Their terms and retention apply.
- **npm.** `npx` downloads the `goat-verify` package from the npm registry.

Evidence for each run (prompts, replies, test output, patches) is written to `.goat/runs/` in
your repository and stays there.

## Change the models

Edit [cli/routing.json](cli/routing.json). `sensitive` lists the file patterns for which
Claude reads the patch even after a PASS.

## What it cannot do

- A test proves only what it tests. The second-model review lowers the risk of a wrong but
  green change; it does not remove it.
- Appearance and UX are not checked.
- Workers run with all permissions (goat passes `--yolo` to Command Code). The throwaway copy
  protects your files from bad edits, not from a harmful shell command.
- Only Command Code can be the worker for now.
- Free models are not used by default: one took 12 minutes for a step that a paid fast model
  does in 20 seconds. You can still set one in `routing.json`.
- A run is as slow as your test command, which runs at least twice.
- The repository needs git and at least one commit.
- If a run is killed, its copy stays under `%TEMP%\goat`; `git worktree prune` after deleting it.

## Develop

```
cd cli
npm test
```

The tests use a fake worker, so they cost no credits.
