---
status: passed
scope: local-isolated-snapshot
integration: not-started
---

# Phase 91 verification

Local acceptance passed in `D:/GitCode/harnessed-phase91-local.omIw337S/checkout`, based on `912d5cb`. This verdict applies to the isolated snapshot, not the shared `main` worktree or a published build. Acceptance criteria: [PLAN.md](PLAN.md). Operator instructions: [handoff-runbook.md](handoff-runbook.md).

| Plan task | Verified behavior |
| --- | --- |
| T1 | Ordinary adopt retains legacy copy behavior. New runs opt in at start; enrolled runs cannot be copied through ordinary adopt. Identity and occupied-slot refusals are covered. |
| T2 | A source freezes only for the selected target, rejects unsettled dispatches, and returns the same transfer ID on retry. Frozen write paths, including late output and forced completion, are fenced. Cold compiled writers refuse before extraction; warm read-only listing still works. |
| T3 | A receiving session records the claim and slot together. Deterministic lock tests cover competing receivers, corruption and occupation. Wrong roots and aliases refuse; receiving commands leave the source unchanged. |
| T4 | Recovery reports local state. The Windows executable confirmed freeze, claim, recovery, fresh completion, same-session replay and competing-session refusal. Source and destination file contents and mtimes were compared where the operation must be read-only. |

- Serial Vitest with the rebuilt npm CLI: exit 0; 5,757 passed, 43 skipped, 1 todo (451 files passed, 4 skipped; 444.22 s). Build, TypeScript, Biome, `git diff --check` and tracked hook drift gates passed. Biome retained the existing warning in `src/cli/facts.ts:134`.
- Windows standalone built with local Bun 1.4.5. The final smoke executed 20 child calls with isolated profiles. It exercised `--lang` inside checkpoint invocations, cold refusal and warm listing, ordinary same-volume import, and real cross-volume retention across two starts using the compiled and rebuilt npm CLI entry points. The original legacy file stayed at its path and no legacy backup rename occurred. The real ledger SHA-256 was unchanged during full-suite and smoke validation.
- Independent startup review cleared both remaining findings: actual option positions agree with the checked Commander declarations, and cross-volume legacy data is retained on a subsequent startup. TDD and earlier review evidence are in [progress.md](progress.md).

Local evidence: `D:/GitCode/harnessed-phase91-local.omIw337S/verification.CUjLmFHq/` (`build.log`, `vitest.log`, `binary.log`, `smoke-6I5BQu/`). No live models, release CI, remote writes, commit, push, tag or publication. Compatibility requires both writers to support the protocol; a second onward transfer, cross-machine recovery, power-loss durability and writes outside harnessed are outside scope.
