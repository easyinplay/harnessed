# Findings

- The worktree contains many unrelated edits from other workers. Keep the final diff limited to owned files.
- src/cli/uninstall.ts, src/uninstallers/lib/declaredTeardown.ts, and related tests already have edits, so inspect current diffs before patching.
- This is a scoped bug fix with explicit findings. Strategic review, phase discussion, and brainstorming are skipped.
- GSD manifest ownership discovery is out of scope.

## State-root security boundary
- The worktree is heavily dirty from concurrent work. Target platform files and related tests already contain uncommitted custom-home changes; preserve and extend them rather than reverting.
- `src/cli/uninstall.ts` is modified by other work and is explicitly outside this task's ownership.
- Any path used as canonical/destructive `stateRoot` must resolve under the selected host `nativeHome` and end in basename `harnessed`. `HARNESSED_ROOT_OVERRIDE` may remain a test seam, but it must not authorize destructive operations on arbitrary paths such as `$HOME`.
- Processes addressing the same canonical settings/native-home domain must contend on one lock even when `stateRoot` overrides differ.
- Windows `rename` returning `EXDEV` must warn, preserve legacy data, and allow CLI startup to continue; recursive cross-volume copying is out of scope.

## Manifest ownership declaration for GSD legacy adoption
- The current receipt implementation is version 2 and binds manifest hash, host, roots, created paths, and content hashes, but it has no manifest-declared legacy evidence model or adoption result.
- `npmCli` and `npxSkillInstaller` currently snapshot declared skill names for fresh installs; GSD declares `installs_skills: []`, so existing prefix-based discovery cannot establish ownership.
- `manifests/skill-packs/gsd.yaml` currently disables static uninstall cleanup. Safe adoption must fail closed when upstream artifacts lack hashes or stable markers/source mappings.
- Root `AGENTS.md` is absent on disk; the complete user-provided AGENTS instructions are the active repository instructions for this task.

## Settings transaction lock identity
- `src/cli/lib/settingsTransactionLock.ts` currently derives the no-context lock root through `harnessedSubdir('')`, so `HARNESSED_ROOT_OVERRIDE` changes the lock identity even though `getSettingsPath()` is unaffected by that override.
- With a `HostInstallContext`, `lockRoots()` acquires both `<nativeHome>/harnessed` and `platform.stateRoot` when they differ. The second lock is unrelated to the actual settings target and violates the requirement that settings lock identity remain stable across state-root overrides.
- Existing regression tests already specify the intended behavior: one reentrant lock per `nativeHome`, independent locks for different native homes, and no-context resolution through `detectPlatform().homeDir`.
- Direct callers all operate on the selected host's `settings.json`; no caller signature change is required if the lock resolves exactly one root from `hostContext.nativeHome` or `detectPlatform().homeDir`.
- Final implementation uses exactly one lock root: `join(hostContext?.nativeHome ?? detectPlatform().homeDir, 'harnessed')`. No direct caller signature changed.
- Spec review reported no findings. Standards review raised detached async work and path-alias reentry as pre-existing `AsyncLocalStorage` contract edges; they do not change this scoped regression because callers await the outer transaction and use one selected native home.

## Checkpoint nested master ordering
- Current `expandNestedMaster` preserves root array placement but separately sorts root groups and child indexes to assign integer orders. In mixed parallel plus serial-tail ledgers this creates arrays such as `[..., tail, parallel]` with orders `[..., 6, 5]`, violating the requested single ordering invariant.
- `nextPending` uses array order while `findSerialBlockers` uses integer order, so the split representation can select a serial tail before an earlier logical parallel blocker.
- Current replay detection searches for child `sub` names anywhere and ignores expected position, segment length, modes, gate flags, reasons, and orders. It can therefore accidental-match an unrelated contiguous segment.
- Empty child plans already return `matched:false` when the parent is absent, but need a regression test. Child identity validation currently covers duplicate children and root siblings, not reuse of the parent identity.
- The existing persistence test calls the real `writeCurrentWorkflow`/`readCurrentWorkflow`, but only checks orders. The replacement test must assert the full expanded ledger survives schema validation and roundtrip unchanged.
