<!-- This description becomes the commit message on main when the PR is squash-merged.
     Write it for someone reading git log a year from now. Delete every comment and
     any section with nothing to say before merging: comments land in the commit too. -->

## Why

<!-- The problem this solves, in a sentence or two. -->

## What changed

<!-- One paragraph. The approach, not a list of files. -->

## Verification

<!-- One line per check: the command and its result. CI keeps the full logs. -->

- typecheck:
- lint:
- test:
- build:

## Out of scope

<!-- What was deliberately not done here, and why. Prevents scope-creep review. -->

## Links

<!-- Closes #N (fully resolved) or Refs #N. The spec: docs/specs/NNNN-*.md, or its title
     and section while it is still SPEC.md, which will be archived under another name. -->

## Security

- [ ] No secrets, keys, or tokens in the diff
- [ ] Input validated at any new trust boundary
- [ ] No new dependency, or a new one is justified above
- [ ] Workflows: no new permission or secrets access, and every action pinned to a full commit SHA
- [ ] Agent configuration (CLAUDE.md, AGENTS.md, `.claude/`, `.mcp.json`) unchanged, or each change explained above
- [ ] Nothing new logged that could contain credentials or PII
