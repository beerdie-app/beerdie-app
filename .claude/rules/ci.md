---
paths:
  - "**/.github/workflows/**"
  - "**/.github/actions/**"
  - "**/docs/ci/**"
---

# GitHub Actions

You cannot write under `.github/workflows/`. Draft workflows under `docs/ci/` for a person
to review and move, and hold them to these rules:

- Pin every action, `actions/*` included, to the full 40-character commit SHA from the
  action's own repository (not a fork), with the version in a trailing comment:
  `uses: actions/checkout@<sha> # v4.2.2`. Dependabot keeps the pins current.
- Start from `permissions: {}` at the top level and grant each job only what it needs.
  `id-token: write` only on the job that assumes a cloud role through OIDC, or on a job
  whose only step signs an attestation with `actions/attest`. Sigstore's keyless signing
  takes the same token to get a certificate for the workflow, so nothing else may run in
  that job: no checkout, no `run:`, no other action. (Amended 2026-12-23, at the user's
  request, for the release's build provenance.)
- `actions/checkout` with `persist-credentials: false` unless the job pushes.
- Never put `${{ github.event.* }}`, `${{ github.head_ref }}` or other caller-controlled
  values straight into `run:`. Pass them through `env:` and quote the variable.
- No `pull_request_target` or `workflow_run` job that checks out or runs the PR's code.
- Cloud access through OIDC, never stored keys. Container images pinned by digest.
- Run `zizmor` on the workflow and fix its findings before proposing it.
