# Task Plan: Compiled binary startup

## Goal

Find where the standalone binary spends its startup time, then cut it without a rewrite of the CLI.

## Next Step

The maintainer picks an option in `findings.md` (A, B or C). Then Phase 4 changes `scripts/build-binary.mjs` and the Bun version pins in `.github/workflows/ci.yml` and `.github/workflows/publish.yml`.

## Current Phase

Phase 3 (decision pending)

## Phases

### Phase 1: Locate
- [x] Measure the installed binary, the Bun floor and two Rust CLIs as references.
- [x] Time each startup step with an instrumented build.
- [x] Correct the hypothesis: the cost is bundle parsing before the entry, not the CLI's own initialization.
- **Status:** complete

### Phase 2: Compare build options
- [x] Build the same source with Bun 1.3.14 and Bun 1.4.5, each with the current flags, `--splitting`, `--bytecode` and both.
- [x] Interleave the timing runs and record the medians.
- [x] Run the local smoke checks on the recommended build.
- **Status:** complete

### Phase 3: Decide size against speed
- [x] Record the options with their measured startup time and binary size.
- [ ] Maintainer ruling.
- **Status:** waiting for the maintainer

### Phase 4: Implement
- [ ] Add the chosen flags to `scripts/build-binary.mjs`.
- [ ] Update the Bun version pins if the option needs a newer Bun.
- [ ] Add a `CHANGELOG.md` entry under `## [Unreleased]` with the measured numbers.
- **Status:** not started

### Phase 5: Verify and ship
- [ ] Binary smoke, installer smoke and runtime channel smoke green on all three CI systems.
- [ ] Local timing repeated on the CI-built Windows binary.
- **Status:** not started

## Decisions Made

| Decision | Rationale |
|---|---|
| Measure before changing code | The house rule from Phase 51 and Phase 54. The first hypothesis was wrong and the measurements replaced it. |
| No `--splitting` | It is free in size but saves less than `--bytecode`, and adds nothing on top of it. |
| No lazy command registration in `src/cli.ts` | With bytecode the whole registration costs 1.3 ms and the unused imports about 5 ms. Not worth a refactor of the entry. |
| No native helper for hooks | The standalone floor is about 12 ms. The remaining time is harnessed's own work, not the runtime. |

## Blocked

- Phase 4 waits on the maintainer ruling in Phase 3.
