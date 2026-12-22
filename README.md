# worktree-progress

A Claude Code mod that shows where each git worktree of a repository stands: one line per subject, with its stage, the agent working on it, a progress bar and the tasks ticked.

```text
Subject   Stage    Agent     Progress
login     Review   reviewer  ████████░░  3/4  tasks 3/3  waits for: your answer on the timeout
search    Code     coder     █████░░░░░  2/4  tasks 2/3
payments  Spec     -         ███░░░░░░░  1/4  tasks 0/1
invoices  To do    -         ░░░░░░░░░░  0/4
shipping  Shipped  -         ██████████  4/4
```

The bar counts the stages passed. It says how far a subject is, not how much time is left.

**It only reads.** It runs `git` commands that read, and reads the files listed below. It writes nothing, approves no tool call, calls no model and sends nothing over the network. To check, run `claude plugin validate .` and read the `calls:` line.

## Try it

You need Claude Code 2.1.287 or later and git 2.36 or later. From a clone of this repository:

```sh
cd "$(sh examples/demo.sh)" && claude --plugin-dir "$OLDPWD"
```

Then type `/worktree-progress`. Esc closes the pane. While it is open, it refreshes every 15 seconds. `/worktree-progress text` prints the same table in the conversation, where Claude can read it too.

## Install it

```sh
claude plugin marketplace add <owner>/worktree-progress
claude plugin install worktree-progress@worktree-progress
```

## Set your stages

Without any setting, the stages are `To do`, `In progress`, `Tasks done` and `Merged`. To use your own, save `.worktree-progress.json` at the root of the main checkout, or `~/.claude/worktree-progress.json` for all your repositories. The first one found applies. See [`examples/spec-driven.json`](examples/spec-driven.json).

| Key | What it is | Default |
| :- | :- | :- |
| `base` | The branch subjects merge into | The remote's default branch, else `main`, else `master` |
| `tasks` | Where the Markdown checklists are. `*` stands for one directory level, `**` for any | `tasks.md`, `TODO.md`, `openspec/changes/*/tasks.md`, `specs/*/tasks.md` |
| `stages` | At least two, in order. A subject is at the furthest one whose `when` holds | See above |

What a `when` can hold (several must all be true):

| Condition | True when |
| :- | :- |
| `"changed": "src/**"` | One of the subject's files matches |
| `"work": true` | The branch has commits of its own, or uncommitted changes |
| `"tasksDone": true` | Every task is ticked, and there is at least one |
| `"merged": true` | The branch's own commits are in the base branch |

A subject's files are those its branch changed, plus those in a directory named after the branch: `feat/login` owns `openspec/changes/login/`.

## Say what git can't know

No git command knows that a subject is in review, or that it waits for you. An agent or a person can say so in `.worktree-status.json`, at the root of the worktree. Every field is optional:

```json
{ "stage": "Review", "agent": "reviewer", "waiting": "your answer on the timeout" }
```

The declared stage wins over the deduced one, except once the branch is merged. The mod can't tell when this file is out of date. To keep it out of commits, add its name to `.git/info/exclude`.

## What it can't see

- **Agents of other sessions.** The mod sees the subagents and teammates of the session it runs in. For the others, use `.worktree-status.json`.
- **An agent that names no worktree.** An agent is placed by the directory it runs in, or by the last worktree its tool calls named: a file's path, or the worktree's full path in a command. One that only uses relative paths from the main checkout isn't placed. It is never guessed from its name.
- **Squash and rebase merges.** The original commits aren't in the base branch, so the subject doesn't show as merged. Remove the worktree, or declare the stage.

## Tests

```sh
claude plugin test
```
