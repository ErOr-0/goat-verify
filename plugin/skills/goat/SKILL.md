---
name: goat
description: Use for any request that changes code (bug fix, feature, refactor, small edit), when the user asks to be grilled on a plan or design, and for "how does X work" or "why is X like this" questions about a codebase. Command Code models do the work, a script gives a PASS / FAIL / BLOCKED verdict from commands it runs itself, and Claude only settles design forks and reads the result.
---

# goat: Command Code writes, a script judges, you decide

Do not write or edit the code yourself, unless the user asks you to in this conversation.
Spend as little as you can: do not read files that a worker can read for you.

Command (the same in PowerShell and Bash):

    npx -y goat-verify@0.1.0 <how|why|options|run|doctor> ...

## 1. Understand, only if you need to

- `how --dir REPO --question "..."` for runtime behaviour.
- `why --dir REPO --question "..." --path FILE` for the history behind it.

These are a cheap model's reading, not verified. Check the lines your decision rests on.

## 2. Architect step, only at a structural crossroads

Do this when the task changes a public interface or a contract between modules or services,
changes a database schema or stored format, adds a dependency or project, moves ownership of
state, designs money or authorization logic, or has two plausible shapes that would be costly
to swap later. Otherwise skip it.

1. `options --dir REPO --task task.md` returns two concrete designs.
2. Pick one. Write `design.md`: the shape, names and signatures, and what must not change.
3. Pass `--design design.md` to `run`.

Ask the user when the choice is a product decision.

## 3. Grill, only when the request leaves decisions open

Do this when the user asks to be grilled, or when you cannot write the task in section 4 without
guessing: the expected behaviour, an edge case, or the scope is open. A wrong guess here becomes
a passing test for the wrong thing. Skip it when the request is already clear.

- Split what is open into facts and decisions. Look facts up yourself or with `how`; never ask
  the user something the code can answer. Decisions always go to the user.
- Ask every decision that can be answered now in one numbered round, then wait. A question that
  depends on an open one goes in a later round.
- Give each question your recommended answer, worded so that "yes" accepts it.
- Stop when nothing is open and nothing is silently assumed. Confirm the result with the user
  in a few lines before you run anything.

The answers go into the task file, and into `design.md` if they settle a design.

## 4. Write the task file

A few lines: what happens now, what must happen, one concrete example, where (if you know),
and what is out of scope. No code and no step-by-step edits. Put task and design files in the
scratchpad, not in the repository.

## 5. Pick the lane, then the tier

Match the effort to the change. The full pipeline on a two-line text change wastes minutes.

| change | use | cost |
|---|---|---|
| Text, label, styling, typo, a config value: no logic | `--kind edit` | one model call, seconds |
| Bug or feature | `--kind bug` or `feature` | repro, fix, review, plus two runs of the test command |
| Restructuring with the same behaviour | `--kind refactor` with `--check` | fix, review, checks |

`--kind edit` skips the repro and the second-model review, so always read its patch yourself (it
is at most 3 files and 30 lines, or the script blocks it). Give it a `--check` only if that
check runs in seconds.

If an existing test asserts the old text or behaviour, either use `--kind edit` and name the
test file in the task, or use `--kind feature --allow test-edits` so the repro step may update
that assertion.

| tier | for | writer, then reviewer |
|---|---|---|
| `small` | a simple one-file fix, and every `--kind edit` | DeepSeek V4.1 Flash, GLM 5.3 Flash |
| `standard` | normal bug or feature | GLM 5.3 Flash, MiMo V2.6 Pro |
| `hard` | several modules, concurrency, money, or a failed `standard` run | MiMo V2.6 Pro, GLM 5.3 |

A failed tier moves up by itself. Models are set in a routing file: copy the package's `routing.json`, edit it, and set the
`GOAT_ROUTING` environment variable to its path.

## 6. Run

    npx -y goat-verify@0.1.0 run --dir REPO --task task.md --tier standard --kind bug --check "dotnet test path/to/Tests.csproj"

Always set `run_in_background: true`: a run can take 5 to 30 minutes. Do not poll it.

- `--kind bug` or `feature`: without `--repro`, the worker writes a failing test first and the
  script confirms that it fails. Give `--expect "text"` from the bug report, so it fails for the
  right reason.
- `--repro "command"`: when a failing command already exists.
- `--kind refactor` or `chore`: needs `--check`. Use `chore` with a build command for changes
  that no test can express.
- Pass `--check` for the build and the tests whenever the project has them. Every check and
  repro runs at least twice, so point it at one test file or one project, never a whole slow suite.
- The worker runs in a throwaway copy of the repository. `--link PATH` brings in an ignored file
  or folder the build needs; `--in-place` is for builds that cannot run from a copy.
- The repository must be a git repository with at least one commit.

## 7. Act on the verdict

| verdict | do |
|---|---|
| `PASS`, `claude_review: not required` | Report the files and the proof. Do not re-review. |
| `PASS`, `claude_review: required` | Read `patch_text` in the verdict (or the patch file when it is absent). If it is wrong, run again with `--fix RUN --task "what is wrong, with a concrete example"`. |
| `FAIL` | Read `reason` and `findings`. Sharpen the task or raise the tier. If the reviewer is wrong, show the user why before applying the patch. |
| `BLOCKED` | Remove the blocker (repro, failing baseline, design decision) or ask the user. Never work around it by hand. A design question in `findings` is yours to answer: write `design.md` and run again. |

`--fix RUN` is also the way to correct any earlier PASS that you or the user later find wrong: the
worker gets the first task and change, and the first proof has to keep passing.

Report to the user in at most five lines: the verdict word, the files, the proof, and what is
still open. Do not retell the run or paste the patch.

Give the user the verdict word as it is. Never add `--allow`, `--no-review` or `--in-place` to
get a PASS without saying which one and why.

Tests cannot judge how something looks. After a UI change, check it in the browser or say that
nobody has.
