# Task Plan

## Goal
Fix four unified uninstall/hook/declared teardown findings within the user-owned files and related tests. Do not handle GSD manifest ownership discovery.

## Phases
- [in_progress] Audit owned files and existing diffs
- [pending] Add regression tests and confirm failures
- [pending] Implement minimal fixes
- [pending] Run focused validation
- [pending] Review final scoped diff

## Owned Files
- src/cli/uninstall.ts
- src/installers/lib/harnessedHookTeardown.ts
- src/uninstallers/lib/declaredTeardown.ts
- Related uninstall/hook/teardown tests

## Acceptance Criteria
- Missing settings.json is excluded from destructive preflight while receipt/state cleanup remains allowed.
- Ordinary declared files use removeOwnedFileViaQuarantine.
- Unified hook stripping uses trusted first-party identity and preserves historical first-party command forms.
- Partial skill receipt deletion persists remaining paths so retry succeeds.
- Focused tests, Biome, typecheck, and diff-check pass or unrelated failures are documented.

## Errors
- ralph-loop and ralph are absent from the current PowerShell PATH. Use explicit completion criteria, regression tests, and repeated verification while probing for a local entry point.
- Three initial apply_patch invocation forms failed before writing files due to the batch wrapper mangling multiline arguments; call the underlying Codex binary directly.

## Parallel Phase - State-root confinement and stable settings lock
- **status:** complete
- Ownership is limited to `src/platform/hostInstallContext.ts`, `src/platform/platform.ts`, `src/platform/harnessedRoot.ts`, `src/cli/lib/settingsTransactionLock.ts`, and directly related platform/settings-lock tests. Do not modify `src/cli/uninstall.ts`.
- Restore fail-closed confinement for destructive state roots: the canonical state root must be inside `nativeHome` and have basename `harnessed`; retain test override support without allowing an arbitrary override to become a destructive root.
- Move settings transaction lock identity away from mutable `stateRoot` to a stable canonical settings/native-home lock domain while preserving existing callers.
- Add regression coverage for overrides and concurrent callers sharing the same settings domain.
- Handle Windows cross-volume legacy migration minimally: on rename `EXDEV`, warn and preserve legacy data without blocking all CLI operations; do not add recursive cross-volume copying.
- TDD order: reproduce root/lock/EXDEV failures, verify RED, implement the smallest production changes, verify focused GREEN, then run scoped typecheck/lint/diff checks and independent review.
- Completion promise: all scoped acceptance checks pass and the worker reports `COMPLETE`.
- Settings-lock acceptance complete: one lock per native settings home, override-independent no-context resolution, different homes remain independent, and existing retry/stale/reentry behavior is preserved.

## Parallel Phase Errors
- Direct `apply_patch` here-string and Git Bash wrapper attempts changed no files; the working invocation is the underlying Codex binary with `--codex-run-as-apply-patch`.
- The first successful transport attempt used a stale planning-file anchor because another worker had replaced the root plan; re-read exact tails and append only this parallel section.
- Final project-level typecheck was red from concurrent worker files `tests/checkpoint/nestedMasterLedger.test.ts` and `tests/unit/installers-lib-skillOwnershipReceipt.test.ts`; an owned-file-only `tsc --noEmit` invocation passed.

## Parallel Phase - Manifest ownership declaration for GSD legacy adoption
- **status:** in_progress
- Ownership is limited to manifest schema/type/build-schema files, `manifests/skill-packs/gsd.yaml`, `src/installers/lib/skillOwnershipReceipt.ts`, `src/installers/npmCli.ts`, `src/installers/npxSkillInstaller.ts`, and directly related schema/installer/receipt tests. Do not modify `src/uninstallers/lib/declaredTeardown.ts`.
- Add a manifest declaration binding upstream source/version, host roots, resource kind, target relative path, and independently verifiable evidence. Prefixes may discover candidates but never prove ownership.
- TDD acceptance: fresh install writer produces a complete receipt; legacy adoption writes only individually verified entries; unsupported GSD evidence reports repair/reinstall required without ownership; old fingerprint or missing receipt enters adoption; atomic receipt contains only verified entries.
- Validate generated schema, focused tests, Biome, typecheck, and scoped diff. Preserve all unrelated concurrent changes.
- Completion promise: all scoped acceptance checks pass and the worker reports `COMPLETE`.

## Parallel Phase - Checkpoint nested master ordering
- **status:** in_progress
- Ownership is limited to `src/checkpoint/ledger.ts`, necessary checkpoint schema files, `tests/checkpoint/nestedMasterLedger.test.ts`, and directly related checkpoint tests.
- Preserve `SubProgressEntry.order` as `Type.Integer()` and establish one invariant: ledger array order and integer `order` are identical monotonic sequence positions.
- Expanding a pending parent replaces that exact array slot with children while preserving every root sibling's relative order; serial guards and `nextPending` must therefore observe the same sequence.
- Replay is accepted only when the parent is absent and one contiguous ledger segment is fully equivalent to the expected expansion in identity, length, position, mode, gate state, skip reason, and integer order; empty child plans never replay-match.
- A child may not reuse the parent identity, another child identity, or any root sibling identity.
- TDD order: add mixed ordering, accidental replay, empty child, parent-identity, and real `writeCurrentWorkflow` roundtrip regressions; verify RED; implement the smallest ledger-only fix; verify all checkpoint tests, Biome, typecheck, and `git diff --check`.
- Completion promise: all scoped acceptance checks pass and this phase is marked complete.

## Checkpoint Phase Errors
- The first plan append attempted a stale Codex executable path and changed no files; `Get-Command codex` resolved the active binary before retrying.
- The first RED command used bare `pnpm`, which is absent from PATH; all subsequent commands use `corepack pnpm` with the repository-declared pnpm version.
- Full-repository `corepack pnpm lint` reports 7 errors and 1 warning in unrelated concurrent files including `src/cli/facts.ts`, `.tmp/issue-*.json`, and `tests/cli/setup-host-context.test.ts`. Scoped Biome for the two checkpoint files is clean.
