# Task Plan: Compiled binary startup

## Goal

Find where the standalone binary spends its startup time, then cut it without a rewrite of the CLI.

## Next Step

1. After the next release that carries the pin, the flag and the Finding 7 fix, repeat the local timing on the released Windows binary.

## Current Phase

Phase 5 (verify and ship)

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
- [x] Maintainer ruling: upgrade Bun to the latest version (2026-12-11). The build flags were not named in that request.
- [x] Maintainer ruling: enable `--format esm --bytecode` as well (2026-12-12).
- **Status:** complete (Bun 1.4.5 and `--bytecode`)

### Phase 4: Implement
- [x] Move the three Bun version pins to 1.4.5 (`.github/workflows/ci.yml`, `.github/workflows/publish.yml`).
- [x] Bun step: no change to the flags in `scripts/build-binary.mjs`, because they were not named in that request.
- [x] Bytecode step: `scripts/build-binary.mjs` builds with `--format esm --bytecode` (2026-12-12).
- [x] `CHANGELOG.md` entry under `## [Unreleased]` with the measured numbers of both steps.
- **Status:** complete

### Phase 5: Verify and ship
- [x] Local checks on the official-script Bun 1.4.5 build: version, 34 workflows, idempotent unpack, `update --dry-run`, the swap itself, runtime channel smoke.
- [x] Binary smoke, installer smoke and runtime channel smoke green on all three CI systems (run `48821775304` on `904d985b`, 9 of 9 jobs on attempt 2).
- [x] Local checks on the bytecode build under a scratch home: version, 34 workflows, idempotent unpack, `update --dry-run`, runtime channel smoke.
- [x] CI update and installer rehearsals green on a bytecode binary (run `48906225364` on `027eadfa`, 9 of 9 jobs on the first attempt).
- [x] Finding 7 fixed: `harnessed update` refuses a state root override that names another root (RED and GREEN in `tdd-evidence.md`).
- [ ] Local timing repeated on a CI-built Windows binary (after the next release).
- **Status:** in progress

## Decisions Made

| Decision | Rationale |
|---|---|
| Measure before changing code | The house rule from Phase 51 and Phase 54. The first hypothesis was wrong and the measurements replaced it. |
| Bun 1.4.5 with the current flags | The maintainer asked for the Bun upgrade on 2026-12-11. 54 ms saved for 16.8 MB more, with no change to the build script at that step. |
| `--format esm --bytecode`, approved on 2026-12-12 | The maintainer named it after the Bun upgrade. In the same-source measurement it saves 60 ms for 10.3 MB more. It needs the ESM format because the compiled entry uses top-level await. |
| No `--splitting` | It is free in size but saves less than `--bytecode`, and adds nothing on top of it. |
| No lazy command registration in `src/cli.ts` | With bytecode the whole registration costs 1.3 ms and the unused imports about 5 ms. Not worth a refactor of the entry. |
| No native helper for hooks | The standalone floor is about 12 ms. The remaining time is harnessed's own work, not the runtime. |
| Never run the update swap rehearsal against a real install | Finding 7: the step changes the real `~/.claude` even with `HARNESSED_ROOT_OVERRIDE` set. |
| `harnessed update` refuses a foreign state root override instead of following it | `captureHostInstallContext()` ignores the override on purpose and tests lock that. The workflow skills and hooks live in the host home, where the override cannot move them. The refusal exits 1 before the update lock and before any write, on both channels. |

## Blocked

- The timing on a CI-built binary waits for the next release that carries the pin.
