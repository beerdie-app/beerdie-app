---
name: ship
description: Push the current branch and open a pull request whose title and description become the squash commit on main. Runs pre-push checks and stops before merge.
disable-model-invocation: true
argument-hint: "[optional: draft | ready]"
---

## First, verify it is safe to push

Run each of these and read the output before doing anything else:

- `git status --short` - the tree must be clean. If it is not, stop.
- `git rev-parse --abbrev-ref HEAD` - never push `main` or `master`. Stop if that is the
  current branch and tell me to make a branch first.
- `git remote -v` - confirm `origin` points at the expected repository. If the push target
  would be anything other than a named remote you can see here, stop.
- `git log origin/main..HEAD --oneline` - the commits about to be published. They become
  one commit on `main`, so they must add up to one logical change. If they hold unrelated
  changes (a refactor and a feature, two separate fixes), stop and propose how to split
  them into separate branches.
- `git diff --stat origin/main...HEAD` - if more than about 400 lines changed outside
  lockfiles, generated code, and test fixtures, say so and ask whether to split before
  pushing. A large PR becomes a large single commit to review, bisect, and revert.
- `git diff origin/main...HEAD` - scan for secrets, debug statements, commented-out code,
  and anything under `.github/workflows/`. If you find any, stop; do not push. If the
  diff changes agent configuration (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json`),
  say so: list those files under Security in the PR description, so the code owners
  review them as the instructions they are.

Then run the project's check suite (the commands are in `CLAUDE.md`) and paste the output
here. Do not push on a red suite.

## Push

Run `git push -u origin <branch>`. If the remote has moved on, report it and stop. Do not
force push, and do not rebase without asking me first. Leave the branch's commits as they
are: GitHub squashes them at merge, so tidying them changes nothing on `main`.

## Open the PR

This repository squash-merges, and the PR title and description become the commit message
on `main`. Write both for someone running `git log` a year from now, person or agent, who
never saw this branch.

Follow `.github/pull_request_template.md` if it exists. Draw the content from the commits,
from the spec, and from the issue if `/slice` resolved one.

- **Title:** one Conventional Commit subject, `type(scope): summary`, in the imperative,
  at most 65 characters, leaving room for the ` (#N)` GitHub adds to the commit subject.
- **Body:** lead with why the change was needed, then what changed, as prose. Delete the
  template's HTML comments and any section with nothing to say. Comments and empty
  headings left in the description end up in the commit message.
- **Verification:** one line per check, the command and its result, for example
  ``test: `pnpm vitest run` 142 passed``. Not the full log: CI keeps that, and the
  description becomes history. The full output belongs in this session, above.
- **Links:** `Closes #N` only if this PR fully resolves the issue; otherwise `Refs #N`.
  Name the spec by its path under `docs/specs/`. If it is still `SPEC.md`, name it by its
  title and section instead, because `SPEC.md` will be archived under another name.
- **Attribution:** if any commit on the branch carries a `Co-Authored-By:` trailer, end
  the description with a blank line and the same trailer lines, once each. The branch
  commits' trailers are not part of a squash message built from the description.
- Use `gh pr create --draft` unless I passed `ready` in $ARGUMENTS.

## Stop

Report the PR URL. Remind me to merge with **Squash and merge**, to read the commit
message GitHub fills in before confirming, and to update the description with
`gh pr edit` first if later commits changed what the PR does.

Do not merge, do not enable auto-merge, do not add reviewers, and do not run
`gh pr merge`. That is my call.
