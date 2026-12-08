# Working Agreement

Personal, machine-wide. Project instructions override anything here.

All artifacts are written in English — issues, pull requests, commits, code,
comments and documentation — whatever language the conversation is held in.

## Where planning lives

Issue tracker: **GitHub Issues**, via the `gh` CLI. Every tracker carries the
triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`,
`wontfix` and the `roadmap` label, all created together before any work needs them.
If `gh repo view` fails, say so and ask. Never fall back to writing planning
files into the repo.

Tickets split from an issue are its native sub-issues, inside a milestone or
not; blocking uses native issue dependencies. In a milestone with an integration
issue (see Milestones and integration), a spec or map that belongs to the
milestone is itself a native sub-issue of the integration issue, so the tree
reads integration issue → spec or map → ticket. Every issue of the milestone,
implementation tickets included, carries the native milestone.

**Every issue has acceptance criteria.** An `## Acceptance criteria` checklist is
in its body at the latest when it becomes `ready-for-agent`, even where a skill's
template has no such section; a decision ticket's criterion is that the decision
is recorded with its reasons. Verify each criterion and tick its box at the start
of the Close out — before a unit's merge, or before a standalone issue's commits
and PR — never during the work. Then post one issue comment giving, for each
ticked box, the date of the verification and its evidence (a test run, a command
and its output, a `file:line`); a box without it counts as unverified. An
unverified criterion stops the Close out, except one that can only be verified
after the merge: it stays unticked and the PR names it.

**Ephemeral goes to the tracker. Durable stays in the repo.** Specs, plans,
ticket lists, design notes and open questions are ephemeral: they exist only to
reach an implementation, and afterwards they are noise. Product documentation,
the wiki, glossaries and decision records are durable: they outlive the work and
stay versioned alongside the code.

## Does this need an issue?

One "yes" is enough.

1. **Is there a decision?** More than one reasonable way to do it, and you are picking one.
2. **Will someone look for it?** A user, a colleague, or you in three months.
3. **Does it outlive one session?** The work has to be paused and resumed.

Renames, mechanical refactors, typos, formatting, version bumps: no issue.
A feature, however small: issue. A reported bug: issue.

## The four flows

Name the flow before writing anything. If none of them fits, say so and agree on
what to do instead — never proceed silently.

**Large feature** — too big for one session, the route is not yet visible.
Chart a map of decision tickets and resolve them one at a time (`wayfinder`),
then split the outcome into tracer-bullet tickets (`to-tickets`).

**Small feature** — fits in one session.
Sharpen the idea by interview (`grilling`), then turn the conversation into a
spec published to the tracker (`to-spec`). Split it into tickets (`to-tickets`)
only when the work has real ordering constraints. A single clarifying question
is not an interview.

**Fix** — something is broken.
Reproduce and isolate before changing anything (`diagnosing-bugs`). Reports that
arrive raw get sorted first (`triage`).

**Close out** — the work is done.
Write the commit messages (`generate-commit`) for the user to commit and push,
then open or update the PR with `create-pr`: a PR already open on the branch is updated, not duplicated. The PR
body must carry a `Closes #<n>` line for every issue the branch resolves, so the
tracker does not accumulate finished work. A branch may close several issues —
one branch per issue is not required. Branch naming is free. Inside a milestone,
a unit and the milestone close out as Milestones and integration describes.

Two more flows are never chosen by the agent: the user declares them.

**Follow-up** — more work on an issue whose PR already exists. Write the code,
verify it, write the commit messages (`generate-commit`) for the user to commit
and push to the open PR, then update it with `create-pr` — or, once that PR is
merged, open a new one that carries `Closes #<n>` again. While its PR is open,
work on that PR's head branch. A unit integrated into a milestone follows
Milestones and integration instead.

**Trivial change** — work that needs no issue (see above). Make the change,
verify it, give the user the commit to run and push, then open a PR with no
`Closes` line, or leave the PR already open on the branch and its body alone.

**One unit of work per session.** When a ticket or a flow completes, say so and
stop. The next unit starts in a fresh session, from its issue. If this session
produced context that no issue captured — a dead end explored, an approach ruled
out, work interrupted mid-way — tell the user to run `/handoff` before clearing.
To work on two units at once, give each its own worktree (`git worktree add`, or
`herdr worktree create|open --branch <branch>` under herdr), run one session per
worktree, and name the flow there.

**Writing code is not a flow, it is a constant.** Whenever code gets written, in
any flow, take the laziest solution that actually works (`ponytail`). A ticket
that is ready goes straight to code — there is no separate build step. Code is
written on a branch, never on the default branch: create it before the first write.

**Commits and pushes are the user's.** In every flow, never run `git commit`,
`git push`, any other git command that makes a commit or changes a remote, or
`gh pr merge`, `close` or `review`: prepare the commands and stop for the user
to run them. The push comes before a PR is opened or updated.

**Edit the source, never a copy of it.** Before editing a file, establish whether
it is the source or something produced from one: build output, generated code,
vendored or installed artifacts. Edit the source and let the pipeline produce the
copy.

## Milestones and integration

A **milestone** is one release. When more than one issue must reach the default
branch through one PR, the milestone has an **integration issue**: the only issue
labelled `roadmap`, with at most one open at a time — the open one is the current
milestone. A milestone of a single issue needs none; when it grows to a second
issue, it gains one, and the issue already in progress is integrated like any
other unit. A plan spanning several milestones is a map or a plain issue, never
labelled `roadmap`. The integration issue exists before the milestone's work is
split, so no ticket is created under the wrong parent.

Its body holds the integration branch, the workflow, the rules every unit follows
and where the status is read — never the status itself, which is read live
from the tracker.

**Integration branch.** Every unit starts from the current tip of its nearest
ancestor's unit branch, which is the integration branch unless an intermediate
unit collects its children, in the one repository where integration happens, and
is integrated back by a merge into that branch, with no push per unit. The branch is pushed at the milestone's Close out; an
earlier push is allowed as a backup, never required. Known limit: one integration
repository, no parallel work across machines.

**Git steps.** Creating the integration branch, integrating a unit and merging
the default branch into it are prepared by the agent and run by the user, or by
the tool the user delegated them to.

**Close out of a unit.** Its own checks pass on a tree aligned with the tip of
the branch it lands in: its nearest ancestor's unit branch. Write the commit
messages and prepare the merge into that branch; open no PR and close no issue.

**Close out of a milestone.** If the default branch moved since the integration
branch was created, merge it into the integration branch and run the checks
again. Then open one PR from the integration branch into the default branch, with
a `Closes #<n>` line for every open descendant of the integration issue and for
the integration issue.

**Follow-up on an integrated unit.** Before the milestone PR is merged: a new
branch from the tip of its nearest ancestor's unit branch, integrated back into
that branch by the same merge, with no PR of its own. Once it is merged: the Follow-up flow as written above.

## Toolbox

| Need | Skill |
| --- | --- |
| Stress-test an idea by interview | `grilling` |
| Build vocabulary, glossary, decision records | `domain-modeling` |
| Establish a fact from primary sources | `research` |
| Answer a design question with throwaway code | `prototype` |
| Hand the work to a fresh session | `handoff` |

Anything else installed is a dependency or an alias, not an entry point.
