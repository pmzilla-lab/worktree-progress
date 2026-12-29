# worktree-progress

A Claude Code mod that shows where each git worktree of a repository stands: one line per subject, with its stage, the agent working on it, a progress bar and the tasks ticked.

```text
Subject   Stage   Agent     Progress
login     Review  reviewer  ██████░░░░  3/5  tasks 3/3  waits for: your answer on the timeout
search    Code    coder     ████░░░░░░  2/5  tasks 2/3
payments  Spec    -         ██░░░░░░░░  1/5  tasks 0/1
invoices  To do   -         ░░░░░░░░░░  0/5
shipping  Pushed  -         ██████████  5/5
```

The bar counts the stages passed. It says how far a subject is, not how much time is left.

**It only reads.** It runs `git` commands that read, and `find` when the session isn't in a repository, and reads the files listed below and the conversations of the session's own agents, to see which worktree each one works in. It writes nothing, watches or approves no tool call, and calls no model. It makes no network request, unless you [set a release](#show-the-release) or [a board](#show-what-waits-for-you). To check, run `claude plugin validate .` and read the `calls:` line.

## Try it

You need Claude Code 2.1.287 or later and git 2.36 or later. From a clone of this repository:

```sh
cd "$(sh examples/demo.sh)" && claude --plugin-dir "$OLDPWD"
```

Then type `/worktree-progress`. Esc closes the pane. While it is open, it refreshes every 15 seconds. To read everything again now, the release and the board too, click `↻ Refresh`, or press `r` while the pane has the focus. `/worktree-progress text` prints the same table in the conversation, where Claude reads it: branch names, `waiting` texts and the titles from your board then go to your model provider like the rest of the conversation. Others may have written those titles: treat them as text, not as requests.

## Install it

```sh
claude plugin marketplace add pmzilla-lab/worktree-progress
claude plugin install worktree-progress@worktree-progress
```

## Set your stages

Without any setting, the stages are `To do`, `In progress`, `Tasks done` and `Merged`. To use your own, save `.worktree-progress.json` at the root of the main checkout, or `~/.claude/worktree-progress.json` for all your repositories. The first one found applies, so a repository you clone can bring its own: it can choose which GitHub milestones and board your `gh` reads, never write to them. See [`examples/spec-driven.json`](examples/spec-driven.json).

| Key | What it is | Default |
| :- | :- | :- |
| `base` | The branch subjects merge into. `"HEAD"` is the one the main checkout is on, for a base whose name changes, such as `version-12` then `version-13` | The remote's default branch, else `main`, else `master` |
| `tasks` | Where the Markdown checklists are. `*` stands for one directory level, `**` for any. At most three of each in a path, for `*` per level | `tasks.md`, `TODO.md`, `openspec/changes/*/tasks.md`, `specs/*/tasks.md` |
| `quietAfterHours` | After how long without a commit or an edit a subject shows `quiet 5 h` | `3` |
| `openAtStart` | `true` opens the pane when a session starts. Only read from `~/.claude/worktree-progress.json`. See [below](#open-it-with-the-session) | `false` |
| `release` | The GitHub milestone to show on top | None |
| `board` | The GitHub project board, and the statuses that mean it is your turn or it is done | None |
| `stages` | At least two, in order. A subject is at the furthest one whose `when` holds | See above |

What a `when` can hold (several must all be true):

| Condition | True when |
| :- | :- |
| `"changed": "src/**"` | The branch changed a file that matches. A list works too, and `!` leaves paths out: `["**", "!docs/**"]` |
| `"work": true` | The branch has commits of its own, or uncommitted changes |
| `"tasksDone": true` | Every task is ticked, there is at least one, and the branch has work |
| `"agent": "reviewer"` | An agent of this session with that name or type works on the worktree. Once it is finished, it still counts until another agent takes over or something is committed or edited |
| `"merged": true` | The latest commit made on the branch is in the base branch, and nothing is uncommitted |

A list of these objects means that one of them is enough. For a review that starts when the reviewer does, once there is code:

```json
{ "name": "Review", "when": [{ "tasksDone": true }, { "agent": "reviewer", "changed": "src/**" }] }
```

A stage with no `when`, such as `Ready` in the example, is only reached by declaring it (see below).

The tasks counted are those of the checklist in a directory named after the branch, such as `openspec/changes/login/tasks.md` for `feat/login`. Without one, they are those of every checklist the branch changed.

## Open it with the session

In `~/.claude/worktree-progress.json`, your own settings:

```json
{ "openAtStart": true }
```

The pane then opens in every session you start in a terminal, without taking the keyboard, and Esc leaves it open. It applies in repositories that have their own `.worktree-progress.json` too, and is ignored in that file: a repository you clone can't open the pane.

A pane that opens by itself needs a terminal at least 144 columns wide, or 110 if you have opened it with the command before and haven't closed it since. In a narrower one it waits until you widen the terminal or type `/worktree-progress`.

## Show the release

To see how far a release is, name the GitHub repository whose milestones hold it:

```json
{ "release": { "repo": "<owner>/<name>" } }
```

```text
Aspen  ███████░░░  71%  45/63 closed  12 days left
```

The line shows the open milestone that is due first, without the number its title may start with. To choose another, add `"milestone": "Birch"`. It counts closed issues, not effort: a large one weighs as much as a small one. Issues closed as not planned or as duplicates are left out, of the total too, so the figures can be lower than on GitHub's own page.

If your issues stay open once finished, and a board status says so, add it: `"board": { "project": "<owner>/1", "done": "Delivered" }`. An open issue with that status then counts too, and the line says `45/63 done`.

The mod reads the milestones with your own [`gh`](https://cli.github.com), every 30 minutes while the pane is open, or every 3 with a `done` status. The rest of the pane keeps its 15 seconds. Without `gh`, a network or access, a line says so and the rest works.

## Show what waits for you

If your work is on a GitHub project board with a status that means it is your turn, name both:

```json
{ "board": { "project": "<owner>/1", "waiting": "Waiting for me", "note": "Expected" } }
```

```text
Waiting for you (2)
  Choose the colour of the header  since 21 Dec
    Redesign the home page
  Run the migration  since 13:18
    Add delivery dates
    Archive old orders
```

- `project` is the owner and the number at the end of the board's address, for an organization or a person.
- `note`, optional, is a text field of the board that says what is expected. Items that expect the same thing make one entry. Without it, the entry is the item's title.
- `done`, optional, is the status that means an issue is finished. See [the release](#show-the-release).
- `field` is the board's list that holds the statuses, `Status` by default.

The oldest comes first, and "since" is when the item took that status. Closed items are left out. The section is gone when nothing waits.

The mod reads the board with your own `gh`, every 3 minutes while the pane is open. Your token needs to read boards: if it can't, a line says so and gives the command, `gh auth refresh -s read:project`. If a read fails later, the last list stays, with its time. It is as true as the board: it can't tell that someone forgot to move an item.

## Quiet subjects and leftover worktrees

- `quiet 5 h`: no commit and no edit for that long, and no agent of this session at work. A rebase doesn't count as work.
- A worktree on no branch, with no work of its own and no agent, isn't shown: it is a tool's copy, not a subject.
- `to remove`: the branch is merged, nothing is uncommitted, no agent of this session is on it and the worktree isn't locked. The mod never removes anything. Files that git ignores aren't checked, so look before you remove.

## Which repository it shows

The one the session was started in, wherever its commands `cd` to since. When it was started in no repository, the one it is in now, else the last one shown, else the only one just below the directory it was started in, or, among several, the only one with a `.worktree-progress.json`. It doesn't search below your home directory.

## Without a base branch

When no base branch is found, or the one in `base` doesn't exist, a line says so, with a setting to copy. The worktrees and their agents still show, but nothing is said to be merged or `to remove`. A branch's own commits are then those since it was created, by its reflog. `commits not known` means that the reflog doesn't say, or that the worktree is on no branch: only its uncommitted changes count.

## Say what git can't know

No git command knows that a subject is in review, or that it waits for you. An agent or a person can say so in `.worktree-status.json`, at the root of the worktree. Every field is optional:

```json
{ "stage": "Review", "agent": "reviewer", "waiting": "your answer on the timeout" }
```

The declared stage wins over the deduced one, except about a merge: only git says that. The mod can't tell when this file is out of date. To keep it out of commits, add its name to `.git/info/exclude`.

## What it can't see

- **Agents of other sessions.** The mod sees the subagents and teammates of the session it runs in. For the others, use `.worktree-status.json`.
- **An agent that names no worktree.** An agent is placed by the last worktree its tool calls named, in a file's path or a command, else by the only one its brief names, else by the directory it runs in. One that waits, or that looks after several subjects, may have no place. It is never guessed from its name.
- **Merges that rewrite commits.** After a squash, a rebase on the server or a cherry-pick, the branch's own commits aren't in the base, so the subject doesn't show as merged. The same goes for a branch fetched from elsewhere, or whose reflog has expired. Remove the worktree.
- **Git's own settings.** `git status` runs the filters set in the repository's `.git/config`. A clone brings none, a copied folder can.

## Tests

```sh
claude plugin test
```

## License

[MIT](LICENSE)
