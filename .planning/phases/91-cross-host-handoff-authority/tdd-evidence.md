# Phase 91 TDD RED record: handoff root spelling, byte order mark, unowned completion

This is the RED side of the mandatory TDD chain (task-test). It records the
failing tests written BEFORE any implementation.

Production code was not changed. Nothing under `src/` was edited, no `harnessed`
command was run and no built CLI was run. Only test files were touched; they are
listed at the end.

## Defects pinned

- D1: `canonicalHandoffRoot` in `src/checkpoint/state.ts` refuses a handoff root
  that is spelled with forward slashes (Git Bash passes `C:/...` to native
  programs) or that ends with a path separator, with `malformed handoff root`.
  The message does not name the path.
- D2: `verifyCompletionClaim` in `src/checkpoint/completionClaim.ts` decodes the
  result file as UTF-8 only. A byte order mark at the head of the file hides the
  first attempt line, and a UTF-16 body is not text under that decode.
- D3: `runCheckpointComplete` in `src/cli/checkpoint.ts` exits 0 on a session with
  no workflow record and prints `checkpoint complete`, although no ledger entry
  was marked. stderr says nothing.

## Command

Run from the repository root on Windows (Git Bash), the three files in isolation.
Every test entry below was run by this one command:

    corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts

Output was captured to a log file outside the repository; each failure line below
is copied from that log. Run started 2026-12-12 00:55:58, duration 20.80s. A
second run of the same command (01:00:47, 20.01s) reported the same 19 failures.

Failed side of the vitest summary: Test Files 3 failed (3). Tests 19 failed of 95
collected. All 19 new tests fail. Each entry gives the test file, the test name,
the command and the actual failure line.

## D1 in tests/cli/checkpoint-adopt.test.ts

### freezes for a target home spelled with forward slashes

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: `CLAUDE_CONFIG_DIR` holds the claude home spelled with forward
  slashes; after `checkpoint start task --handoff-ready`,
  `freezeHandoffSource('claude')` resolves to a UUID and the frozen slot's
  `handoff_authority.frozen.target_root` equals the native real path of the
  claude state root.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from
  `freezeHandoffSource` (src/checkpoint/state.ts:599) at
  tests/cli/checkpoint-adopt.test.ts:744. The start before it had returned exit
  code 0.

### freezes for a target home spelled with trailing separator

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with `CLAUDE_CONFIG_DIR` ending in `sep`.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from
  `freezeHandoffSource` (src/checkpoint/state.ts:599) at
  tests/cli/checkpoint-adopt.test.ts:744.

### claims from a source home spelled with forward slashes

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: as the claude host with `CLAUDE_CONFIG_DIR` spelled with forward
  slashes, the run is enrolled and `freezeHandoffSource('codex')` returns; then
  as the codex host `claimHandoff('claude', id)` resolves with
  `target_session_id` equal to the codex session id.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from `claimHandoff`
  (src/checkpoint/state.ts:479) at tests/cli/checkpoint-adopt.test.ts:765. The
  start and the freeze calls on lines 759 and 761 had already returned.

### claims from a source home spelled with trailing separator

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with `CLAUDE_CONFIG_DIR` ending in `sep`.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from `claimHandoff`
  (src/checkpoint/state.ts:479) at tests/cli/checkpoint-adopt.test.ts:765.

### freezes under a state root override spelled with forward slashes

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: the run is enrolled under the native `HARNESSED_ROOT_OVERRIDE`; after
  only that variable is respelled, `freezeHandoffSource('codex')` resolves to a
  UUID.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from
  `freezeHandoffSource` (src/checkpoint/state.ts:591) at
  tests/cli/checkpoint-adopt.test.ts:777. The start under the native spelling had
  returned exit code 0.

### freezes under a state root override spelled with trailing separator

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with `HARNESSED_ROOT_OVERRIDE` ending in `sep`.
- actual failure line: `WorkflowStateError: malformed handoff root`, thrown by
  `canonicalHandoffRoot` (src/checkpoint/state.ts:365) from
  `freezeHandoffSource` (src/checkpoint/state.ts:591) at
  tests/cli/checkpoint-adopt.test.ts:777.

### refuses a non-absolute handoff root (relative-home), naming it

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: with `CLAUDE_CONFIG_DIR=relative-home`,
  `freezeHandoffSource('claude')` rejects with the message
  `malformed handoff root: relative-home`.
- actual failure line: `AssertionError: expected [Function] to throw error including 'malformed handoff root: relative-home' but got 'malformed handoff root'`
  (tests/cli/checkpoint-adopt.test.ts:789). Expected
  `malformed handoff root: relative-home`, received `malformed handoff root`.

### refuses a non-absolute handoff root (relative/home), naming it

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: with `CLAUDE_CONFIG_DIR=relative/home` the rejection message ends
  with `relative/home`.
- actual failure line: `AssertionError: expected [Function] to throw error matching /malformed handoff root: relative…/home$ but got 'malformed handoff root'`
  (tests/cli/checkpoint-adopt.test.ts:789). Expected pattern
  `/malformed handoff root: relative\/home$`, received `malformed handoff root`.

## D2 unit in tests/checkpoint/completionClaim.test.ts

All seven are in the describe `verifyCompletionClaim — byte order mark`.

### UTF-8 mark: digest binds, bare promise complete

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: a file that starts with `EF BB BF` and whose first line is the
  attempt line followed by the promise reads `complete`, reports
  `hasAttemptLine`, and binds `attemptDigest` equal to the SHA-256 of the whole
  file, mark included. The same mark on a file carrying only the promise reads
  `complete` with no `hasAttemptLine`.
- actual failure line: `AssertionError: expected undefined to be true // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:137,
  `expect(bound.hasAttemptLine).toBe(true)`; received undefined, expected true).

### UTF-16 LE mark: digest binds, bare promise complete

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with the `FF FE` mark and a UTF-16 LE body.
- actual failure line: `AssertionError: expected 'incomplete' to be 'complete' // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:136,
  `expect(bound.verdict).toBe('complete')`). Expected `complete`, received
  `incomplete`.

### UTF-16 BE mark: digest binds, bare promise complete

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with the `FE FF` mark and a UTF-16 BE body (the LE
  buffer with every byte pair swapped).
- actual failure line: `AssertionError: expected 'incomplete' to be 'complete' // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:136). Expected `complete`, received
  `incomplete`.

### UTF-8 mark: a foreign attempt binds no digest

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: the same marked file offered with a different attempt id reports
  `hasAttemptLine` and no `attemptDigest`.
- actual failure line: `AssertionError: expected undefined to be true // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:162,
  `expect(r.hasAttemptLine).toBe(true)`; received undefined, expected true).

### UTF-16 LE mark: a foreign attempt binds no digest

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with the `FF FE` mark.
- actual failure line: `AssertionError: expected undefined to be true // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:162; received undefined, expected
  true).

### UTF-16 BE mark: a foreign attempt binds no digest

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: same as above with the `FE FF` mark.
- actual failure line: `AssertionError: expected undefined to be true // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:162; received undefined, expected
  true).

### UTF-16 LE mark: JSON envelope reads complete, no marker reads incomplete

- file: `tests/checkpoint/completionClaim.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: a `FF FE` file holding the JSON envelope
  `{"subtype":"success","structured_output":{"status":"COMPLETE"}}` reads
  `complete`; a `FF FE` file with no marker at all reads `incomplete`.
- actual failure line: `AssertionError: expected 'incomplete' to be 'complete' // Object.is equality`
  (tests/checkpoint/completionClaim.test.ts:175). Expected `complete`, received
  `incomplete`.

## D2 command level in tests/cli/checkpoint-adopt.test.ts

Each cell seeds an attempt, dispatches, writes the mark followed by the dispatched
result in the matching encoding, and runs `checkpoint complete task-code` with
`--result-file` naming that file and `--wait 5`.

### completes from a UTF-8-marked result file

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: exit code 0 and the current entry `done`.
- actual failure line: `AssertionError: [harnessed] checkpoint complete BLOCKED: task-code: result-wait-timeout: ...: expected 1 to be +0 // Object.is equality`
  (tests/cli/checkpoint-adopt.test.ts:826; the waited path and the two missing
  markers are elided here). Expected exit code 0, received 1, about 5.1s after
  the wait began.

### completes from a UTF-16 LE-marked result file

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: exit code 0 and the current entry `done`.
- actual failure line: `AssertionError: [harnessed] checkpoint complete BLOCKED: task-code: result-wait-timeout: ...: expected 1 to be +0 // Object.is equality`
  (tests/cli/checkpoint-adopt.test.ts:826). Expected exit code 0, received 1.

### completes from a UTF-16 BE-marked result file

- file: `tests/cli/checkpoint-adopt.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: exit code 0 and the current entry `done`.
- actual failure line: `AssertionError: [harnessed] checkpoint complete BLOCKED: task-code: result-wait-timeout: ...: expected 1 to be +0 // Object.is equality`
  (tests/cli/checkpoint-adopt.test.ts:826). Expected exit code 0, received 1.

## D3 in tests/cli/checkpoint.test.ts

### cell 13 — no workflow record: exit 0, envelope written, and stderr names what was not marked

- file: `tests/cli/checkpoint.test.ts`
- command: `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts`
- asserts: with the default mock (`readCurrentWorkflow` returns null),
  `checkpoint complete task-code --result` with the promise exits 0,
  `completePhase` is called once, and stderr contains `no active workflow`,
  `task-code`, `checkpoint envelope` and `harnessed checkpoint start`, and not
  `completion promise unverified`. With a workflow record mocked (an active
  `task` workflow, empty `sub_progress`) the same command exits 0 and stderr
  does not contain `no active workflow`.
- actual failure line: `AssertionError: expected '' to contain 'no active workflow'`
  (tests/cli/checkpoint.test.ts:378, the first failing assertion; received
  stderr was the empty string).

## Assertions this run did not evaluate

Three tests carry assertions placed AFTER their failing one. A test stops at its
first failure, so this run says nothing about them; they are listed so nobody
reads the entries above as covering them. Each sits in the test named above it:

- the bare-promise half of `digest binds, bare promise complete` (all three
  marks);
- the no-marker half of `JSON envelope reads complete, no marker reads
  incomplete`;
- the with-record half of `cell 13`.

## Files changed

- `tests/cli/checkpoint-adopt.test.ts`: eleven tests added; `sep` added to the
  `node:path` import. No existing test was changed.
- `tests/checkpoint/completionClaim.test.ts`: one describe with seven tests
  added; `createHash` imported. No existing test was changed.
- `tests/cli/checkpoint.test.ts`: one test added; the `runCli` helper now also
  collects `console.warn` into `stderr`. No existing test was changed.
- `.planning/phases/91-cross-host-handoff-authority/tdd-evidence.md`: this
  record.

## Limits of this record

- The run covers these three files only, as the step brief required. The full
  suite was not run.
- The run was on win32 (Windows 11). Outside win32 the forward-slash spelling is
  the native spelling, so the forward-slash cells of the three D1 pairs do not
  fail there by construction.
- No test pins that `.` and `..` segments, doubled separators and a UNC path stay
  refused. Those hold against the unfixed code and were not in the step brief's
  test list.

---

# GREEN side (task-code), 2026-12-12

Appended by the main session after the implementation step and its own
verification. The RED record above is unchanged.

## GREEN record: same command, same three test files

Command, run from the repository root on Windows 11 after the three fixes:

    corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts

Result: `Test Files 3 passed (3)`, `Tests 96 passed | 8 skipped (104)`, exit 0.
The 19 RED tests pass and the 9 guard tests listed below pass. The 8 skipped
tests need `HARNESSED_CHECKPOINT_SMOKE_ENTRY` and are covered by the built CLI
run further down.

### What changed in `src/`

- `src/checkpoint/state.ts`, `canonicalHandoffRoot` (D1). The path is read in
  native separator spelling (on win32 every `/` is read as `\`) and one trailing
  separator is dropped, never a root's own. The refusal conditions stay: not absolute,
  `resolve(spelled) !== spelled` (which covers `.` and `..` segments, a doubled
  separator, a drive-relative and a root-relative path), a NUL byte, and a UNC
  path. The message is now `malformed handoff root: <path as given>`. The lstat,
  the missing-prefix walk, the realpath and the canonical comparison run on the
  normalised spelling, so a respelled root that names the real directory is
  accepted. `src/platform/platform.ts` was not changed.
- `src/checkpoint/completionClaim.ts`, `verifyCompletionClaim` (D2). The file
  branch decodes by the byte order mark: `EF BB BF` as UTF-8, `FF FE` as UTF-16
  LE, `FE FF` as UTF-16 BE (a copy of the body with the byte pairs swapped, an
  odd trailing byte dropped first). No mark is UTF-8, as before. A leading
  U+FEFF is removed before the attempt line and the promise are matched.
  `attemptDigest` is still the SHA-256 of the raw bytes. The `--result` string
  branch and the exported types did not change.
- `src/cli/checkpoint.ts`, `runCheckpointComplete` (D3). With no workflow record
  (`before === null`) one warning goes to stderr through `deps.warn`, before the
  `checkpoint complete` line. Exit 0 and the envelope write stay. No warning when
  a record exists.

### Change to a RED test after its acceptance

The three cells of `completes from a %s-marked result file` in
`tests/cli/checkpoint-adopt.test.ts` reached a second guard once D2 was fixed:
`checkpoint complete task-code` asks for the `progress.md` that `task-code`
declares, and the fixture had none. The RED run never reached that guard because
the wait timed out first. The main session added one fixture line after
`seedAttempt()`:

    writeFileSync(join(repo, 'progress.md'), 'Fixture evidence for checkpoint complete.\n')

No assertion changed and `--force` was not added, so the completion is still
verified, not overridden.

### The unfixed source, rerun with the corrected fixture

`src/` was put back to `HEAD` byte for byte and the same command was run with the
corrected fixture in place: `Test Files 3 failed (3)`, and 28 of 104 tests did
not pass, the 19 RED tests and the nine guards.

- The three command-level cells were refused with `result-wait-timeout`, exactly
  as in the RED record, so the fixture change did not turn them green.
- The nine guards were each refused with `malformed handoff root` and stopped at
  the assertion that names the path. On the unfixed code the refusal already
  holds and the path is missing, so the guards pin the naming half of D1 and
  cannot pass there. The implementation brief asked for guards that pass before
  and after the change; that condition was wrong and is withdrawn.

The three fixed files were then restored from a byte copy. Their SHA-256 values
matched the copy: `state.ts` `7654643b…`, `completionClaim.ts` `586e1bed…`,
`checkpoint.ts` `918a1176…`.

### Guards added in `tests/cli/checkpoint-adopt.test.ts`

Next to the two `refuses a non-absolute handoff root` cells, each asserting
`malformed handoff root: <path as given>`:

- on every platform: a dot segment, a dot-dot segment, a doubled separator and
  two trailing separators, built from the fixture home so they name a real
  directory;
- on win32 only: a drive-relative path, a root-relative path, a forward-slashed
  root-relative path, a UNC path and a forward-slashed UNC path.

No existing assertion was changed. No test pinned the silent behaviour of D3.

### Regression and static checks

- `corepack pnpm exec vitest run checkpoint`: `Test Files 60 passed (60)`,
  `Tests 822 passed | 8 skipped (830)`.
- Full suite, `corepack pnpm exec vitest run`: `Test Files 464 passed | 4 skipped
  (468)`, `Tests 6006 passed | 51 skipped | 1 todo (6058)`, exit 0.
- Same three files with the rebuilt CLI as the fixture
  (`HARNESSED_CHECKPOINT_SMOKE_ENTRY=dist/cli.mjs`): `Test Files 3 passed (3)`,
  `Tests 104 passed (104)`, exit 0.
- `corepack pnpm exec tsc --noEmit`: exit 0.
- `corepack pnpm exec biome check --write`, then `biome check`, on the six
  changed source and test files: no fixes applied, exit 0.
- `git --no-pager diff --check`: exit 0.

### Built CLI against the three acceptance tables

`corepack pnpm build`, then an isolated run of `node dist/cli.mjs` under a fresh
temp home with an environment built from scratch
(`.harnessed/results/d123-acceptance.cjs`, not tracked). Every case below passed
and the SHA-256 of five files in the real `~/.claude` was the same before and
after.

| Table | Case | Result |
|---|---|---|
| D1 | `checkpoint handoff --to codex`, both homes in native spelling | A transfer ID |
| D1 | `CODEX_HOME` with forward slashes | A transfer ID |
| D1 | `CODEX_HOME` with a trailing backslash | A transfer ID |
| D1 | `CLAUDE_CONFIG_DIR` with forward slashes | A transfer ID |
| D1 | `CLAUDE_CONFIG_DIR` with a trailing backslash | A transfer ID |
| D1 | `HARNESSED_ROOT_OVERRIDE` with forward slashes, and with a trailing backslash | A transfer ID |
| D1 | `CODEX_HOME=relative/home` | Exit 1, `error: malformed handoff root: relative/home` |
| D1 | `CODEX_HOME` with a doubled separator | Exit 1, the error names the path as given |
| D1 | `CODEX_HOME=\\server\share` | Exit 1, `error: malformed handoff root: \\server\share` |
| D2 | UTF-8, no mark | Accepted, `evidence: verified` |
| D2 | Windows PowerShell 5.1 `Set-Content -Encoding utf8` (file head `EF BB BF`) | Accepted, `evidence: verified` |
| D2 | Windows PowerShell 5.1 `Out-File` (file head `FF FE`) | Accepted, `evidence: verified` |
| D2 | Windows PowerShell 5.1 `>` redirection (file head `FF FE`) | Accepted, `evidence: verified` |
| D2 | UTF-16 BE with a mark (file head `FE FF`) | Accepted, `evidence: verified` |
| D3 | `checkpoint complete ship-preflight --result ...` with no ledger | Exit 0, the `checkpoint complete` line on stdout, the warning on stderr; `status --recover` still prints `no ledger — run gates + start` |
| D3 | The same command with a workflow record | Exit 0, no warning |

The D3 warning as printed:

    ⚠️ [harnessed] no active workflow for this session: nothing was marked in any ledger for ship-preflight; only the checkpoint envelope was written. To record this sub, run `harnessed gates <master>` and `harnessed checkpoint start <master>` first.

### Limits of this record

- D3 keeps exit 0 on purpose. The acceptance record suggested a refusal or a
  non-zero exit; a refusal would break standalone research and ledger-free
  checkpoints, so the warning was chosen. Tightening it is a product decision.
- Until 2026-12-12 the D3 warning also printed for a standalone `research`
  completion, which has no ledger by design, so its last sentence read as advice
  that did not apply. The follow-up section at the end of this file records the
  change.
- A UTF-16 file without a byte order mark is still not recognised.
- The isolated run covers the Claude Code to Codex direction only, as the
  acceptance record did.

# Follow-up: the advisory and a standalone `research` completion, 2026-12-12

The maintainer asked for the D3 advisory to be withheld from a standalone
`research` completion. A research completion with no workflow record is exempt
from the planning-sync gate because it is unattributed by design, and the
advisory rests on the same fact. The exemption is narrow by the same contract:
the sub must be exactly `research`. The change is one condition and one test, so
the main session wrote both, RED first, instead of opening a managed task.

## RED

- Test: `cell 14 — standalone research with no workflow record: exit 0, envelope written, no advisory` in `tests/cli/checkpoint.test.ts`, written before any change under `src/`.
- Command: `corepack pnpm exec vitest run tests/cli/checkpoint.test.ts`, on the source at `027eadfa`.
- Result: `Tests 1 failed | 15 passed (16)`.
- Actual failure line: `AssertionError: expected '⚠️ [harnessed] no active workflow for…' not to contain 'no active workflow'`.

## GREEN

- Same command, same file, after the change: `Tests 16 passed (16)`.
- `corepack pnpm exec vitest run checkpoint`: `Test Files 60 passed (60)`, `Tests 823 passed | 8 skipped (831)`.
- `corepack pnpm exec tsc --noEmit`: exit 0.
- Biome `check --write` on the two changed files wrapped one line of the new test. The file passed 16 of 16 again after that.

## What changed

- `src/cli/checkpoint.ts`: the advisory condition in `runCheckpointComplete` is now `before === null && sub !== 'research'`.
- `tests/cli/checkpoint.test.ts`: cell 14. With no workflow record, `research` exits 0, calls `completePhase` once, prints `checkpoint complete: research` and no advisory. `task-research` and `researcher` keep the advisory, and it names the sub.

## Built CLI, isolated

`corepack pnpm build`, then `node dist/cli.mjs` with the state root override, the home, the config dir, `APPDATA`, `LOCALAPPDATA` and `TEMP` inside one scratch directory, and no ledger. The scratch directory was deleted afterwards.

| Command | Exit | Last stdout line | Advisory |
|---|---|---|---|
| `checkpoint complete research --result ...` | 0 | `[harnessed] checkpoint complete: research (evidence: none_declared)` | absent |
| `checkpoint complete task-code --result ...` | 0 | `[harnessed] checkpoint complete: task-code (evidence: verified)` | present |
| `checkpoint complete task-research --result ...` | 0 | `[harnessed] checkpoint complete: task-research (evidence: none_declared)` | present |

Not run: a real standalone research through a model.

## Limits of this record

- The full suite was not rerun for this change. The file, every test file with `checkpoint` in its path, the type check and the rebuilt CLI were run.
- The advisory still prints for every other sub without a workflow record. Whether a ledger-free `task-code` completion should stay silent is a separate decision.
