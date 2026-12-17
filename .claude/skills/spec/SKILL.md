---
name: spec
description: Interview the user in depth about a feature, then write a complete, self-contained spec to SPEC.md, ending with the work split into ordered vertical slices.
disable-model-invocation: true
argument-hint: "[one-line feature description]"
---

First, check whether `SPEC.md` already exists.

If a `SPEC.md` already exists, stop and tell me before writing anything. It is either
work still in flight, or a finished spec that should be archived to
`docs/specs/NNNN-<slug>.md` first. Never overwrite it.

Interview me about this feature using the AskUserQuestion tool: $ARGUMENTS

Ask about technical approach, data model, UI/UX, failure modes, security and privacy
implications, and the tradeoffs I may not have considered. Skip obvious questions; dig
into the hard parts. One focused question at a time. If what must work first is not
clear from the answers, ask that too.

Keep interviewing until every open question is closed, then write `SPEC.md` containing:

1. **Problem** — what breaks today, for whom.
2. **Scope** — what is in, and an explicit list of what is out.
3. **Design** — the approach, the files and interfaces involved, alternatives rejected.
4. **Security & privacy** — data touched, trust boundaries crossed, new attack surface,
   what is logged and what is redacted.
5. **Test plan** — the specific cases, including the edge cases we discussed.
6. **Verification** — one end-to-end command or procedure that proves it works.
7. **Slices** — the work split into vertical slices, in the order to build them.

## Writing the slices

A slice is one `/slice` session and one pull request: a thin piece that runs end to end
and leaves the system working and testable. Not a layer ("the models", "the API"), which
works only once the next layer exists. Aim for a diff under about 400 lines; if a slice
would be bigger, split it. If the whole feature fits in one slice, one slice is the
right answer.

Order them so that:

- what a slice depends on comes before it;
- the riskiest or least certain part comes early, while changing the design is cheap;
- each slice carries its own security work: the authorization check ships with the
  first endpoint that needs it, not in a closing "security" slice;
- the last numbered slice makes the Verification procedure pass.

Write each slice as one checklist item, numbered S1, S2, and so on, in this shape:

    - [ ] **S1: Create and list API keys** — a signed-in user can create a key and see
      it listed; nothing uses the keys yet.
      - Depends on: none
      - Tests: "creates a key", "lists only the caller's keys", "rejects unauthenticated"
      - Done when: the key tests pass and a created key appears in the list

Always end the list with this Final slice, word for word, after the numbered ones. It
builds nothing new: it checks every item in this spec against the code, with evidence,
before the spec is archived.

    - [ ] **Final: Verify the spec is fully implemented** — every item in this spec is
      checked against the code, with evidence, and the results recorded below.
      - Depends on: every numbered slice
      - Tests: the full suite, and the Verification procedure end to end
      - Done when: the Verification report shows nothing missing or different

`/slice S1` builds one, `/slice next` builds the first unticked slice whose dependencies
are done (Final only once every numbered slice is ticked), and `/slice` ticks the box in
the same change. Keep the numbers stable once written: if a slice is dropped, strike it
through rather than renumbering, and number any slice added later after the last one,
so Final stays last.

Do not write any implementation code in this session.
