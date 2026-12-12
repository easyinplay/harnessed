# Phase 93 TDD RED record: `harnessed update` refuses a state root override that names another root

Finding 7 of `.planning/phases/93-compiled-binary-startup/findings.md`. The work
runs as a managed `/task` chain: clarify, test (RED), code (GREEN), deliver.
Spec: the task spec issued with `harnessed prompt task-test`, ledger
`388ff4cb6ffdb444`. The clarify step raised three corrections to the test plan
of the spec, and the main session adopted all three before this step.

## How this step ran

A test subagent started the step and stopped on an API quota error
(`403 Not enough quota to pre-consume for this request`) after it had written
the cases of `tests/cli/update.test.ts`. The main session checked that file,
wrote the other three, and ran everything below. No file under `src/` changed
in this step: `git status --short src/` printed nothing after the runs.

## Defects pinned

- With `HARNESSED_ROOT_OVERRIDE` naming another root, a plain `harnessed update`
  ran on both channels, `--rollback` ran on the compiled channel, and the JSON
  entries (`--json`, `--all --json`) ran. Each of them can write under the real
  home.
- Three fixtures carried exactly that mismatch: the override named another
  root than the context of the fixture, and the tests passed because the update
  ignored the override.

## Command

Unit files, on the source at `382f0752`:

    corepack pnpm exec vitest run tests/cli/update.test.ts tests/cli/update-json.test.ts tests/cli/lib/updateRootOverride.test.ts

Process file, against `dist/` built from the same unchanged `src/` tree:

    corepack pnpm exec vitest run tests/integration/update-cli-process.test.ts

## RED

Unit files: `Test Files 3 failed (3)`, `Tests 5 failed | 137 passed (142)`.
Process file: `Test Files 1 failed (1)`, `Tests 2 failed | 40 passed (42)`.

Seven assertion failures:

| Test | Actual failure line |
|---|---|
| `tests/cli/update.test.ts`, `compiled update refuses another root before the engine, refresh or gc runs` | `AssertionError: expected +0 to be 1 // Object.is equality` |
| `tests/cli/update.test.ts`, `npm update refuses another root before any version query or install` | `AssertionError: expected +0 to be 1 // Object.is equality` |
| `tests/cli/update.test.ts`, `compiled rollback refuses another root before the rollback engine runs` | `AssertionError: expected '' to contain '[harnessed] harnessed update refuses …'` |
| `tests/cli/update-json.test.ts`, `refuses an override that names another state root before any work with {"json":true}` | `AssertionError: expected null to match object { kind: 'fatal', …(1) }` |
| `tests/cli/update-json.test.ts`, `refuses an override that names another state root before any work with {"all":true,"json":true}` | `AssertionError: expected null to match object { kind: 'fatal', …(1) }` |
| `tests/integration/update-cli-process.test.ts`, `an override that names another state root refuses update --json before any fixture call` | `AssertionError: expected +0 to be 1 // Object.is equality` |
| `tests/integration/update-cli-process.test.ts`, `an override that names another state root refuses update with exit 1 and the message on stderr` | `AssertionError: expected +0 to be 1 // Object.is equality` |

One failure that is not an assertion failure:

- `tests/cli/lib/updateRootOverride.test.ts` could not load:
  `Error: Cannot find module '../../../src/cli/lib/updateRootOverride.js' imported from D:/GitCode/harnessed/tests/cli/lib/updateRootOverride.test.ts`.
  The module is part of the implementation and does not exist yet.

One build fact that belongs here:

- `corepack pnpm build` on the unchanged source stops at its `tsc --noEmit` step
  with `tests/cli/lib/updateRootOverride.test.ts(15,37): error TS2307: Cannot
  find module '../../../src/cli/lib/updateRootOverride.js' or its corresponding
  type declarations.` For the same reason: the module does not exist yet. The
  process run above used the `dist/` built earlier from the same `src/` tree.

## Guards that pass before the change

These pass on the unchanged source and must pass after it. They were not made
to fail.

- `tests/cli/update.test.ts`: `--dry-run` and `--check` still run with another root on the compiled channel and on the npm channel; a compiled update proceeds when the override is the state root of the install, as the same string, with a trailing path separator, and on win32 with forward slashes.
- `tests/cli/update-json.test.ts`: `executeUpdate` is not refused in dry-run and in check mode, with and without `all`.
- `tests/integration/update-cli-process.test.ts`: `update --dry-run --json` is not refused with another root.

## Changes to existing tests

Fixture changes only. Every one of these tests passes on the unchanged source.

- `tests/cli/update.test.ts`: the `beforeEach` stubs `HARNESSED_ROOT_OVERRIDE` to an empty string, so an override exported on the machine that runs the tests cannot refuse the plain-update cases. In "legacy compiled GC uses the same captured root despite ambient changes during swap" the starting value of the override is now the captured root; the mid-swap change and every assertion are as they were.
- `tests/cli/update-json.test.ts`: a spread-mock of `version-check.js` makes `fetchLatestNpmVersion` and `fetchLatestBunVersion` resolve `null`, so no case queries the real registry. The fixture override names the context root of the fixture, `join(root, '.codex', 'harnessed')`, instead of `join(root, 'state')`. No assertion changed.
- `tests/integration/update-cli-process.test.ts`: the fixture override names `join(home, '.codex', 'harnessed')`. The two cases that run with `--platform claude` pass `join(home, '.claude', 'harnessed')` to their `run` call, because their context root is the Claude one. In "P2 preserves reminder opt-out and never invokes the base profile for missing third parties" the preference file now sits in that Claude root, which is the root the child process reads. No assertion changed.

## Not verified at this point

- Whether every fixture change keeps its test green after the implementation. That is the next step's check.
- Whether the opt-out case behaves the same once its preference file is really read. It passes on the unchanged source with the file in the Claude root.

# GREEN side (task-code), 2026-12-12

The implementation step ran in the main session. A subagent could not be
started for it: the API quota error that ended the test subagent was still in
force. The RED tests were not edited in this step.

## GREEN record: same commands, same files

- Unit files: `corepack pnpm exec vitest run tests/cli/update.test.ts tests/cli/update-json.test.ts tests/cli/lib/updateRootOverride.test.ts` gave `Test Files 3 passed (3)`, `Tests 151 passed (151)`.
- `corepack pnpm build` exited 0. Its `tsc --noEmit` step passed with the new module in place.
- Process file, against the rebuilt `dist/`: `corepack pnpm exec vitest run tests/integration/update-cli-process.test.ts` gave `Test Files 1 passed (1)`, `Tests 42 passed (42)`.

### What changed in `src/`

- `src/cli/lib/updateRootOverride.ts` (new): `rootOverrideRefusal(context, env = process.env)` returns `null` when the override is unset or empty, and when `path.resolve` of it equals `path.resolve` of `context.platform.stateRoot`. Otherwise it returns the contract message. It imports nothing from `src/` at run time.
- `src/cli/update.ts`, `withLegacyUpdateLock`: the check runs after `captureHostInstallContext` and before `updateTarget()` and `withUpdateLock`. A refusal prints `[harnessed] ` plus the message on stderr, sets exit code 1 and returns.
- `src/cli/lib/updateCoordinator.ts`, `executeUpdate`: the check runs after the `--check` / `--dry-run` return and before `withUpdateLock`. A refusal returns `updateFailureResult(message, 'fatal', options)`.

Nothing else under `src/` changed.

### The fixtures after the change

Every existing case whose fixture changed passes with the implementation in
place. That was the open point of the RED record.

- "legacy compiled GC uses the same captured root despite ambient changes during swap" still passes with its mid-swap change to another root and to another host.
- The two `--platform claude` cases of the process file pass with the Claude root as their override, and the opt-out case passes with its preference file in the root the child reads.
- The continuation cases of `tests/cli/update-json.test.ts` pass with the fixture override naming the context root.

### Regression and static checks

- Full suite, first run: `Test Files 1 failed | 464 passed | 4 skipped (469)`, `Tests 1 failed | 6034 passed | 51 skipped | 1 todo (6087)`. The one failure was `tests/unit/installers-gstack-lease.test.ts`, "uses the default lease runtime for override=undefined and parent=''", with `Error: EPERM: operation not permitted, rename 'C:\Users\easyi\AppData\Local\Temp\harnessed-lease-test-gp6kv4\codex home' -> 'C:\Users\easyi\AppData\Local\Temp\harnessed-lease-test-gp6kv4\.codex'`. That file does not touch the update path. Run alone it gave `Tests 22 passed | 1 skipped (23)`.
- Full suite, second run: `Test Files 465 passed | 4 skipped (469)`, `Tests 6035 passed | 51 skipped | 1 todo (6087)`.
- `corepack pnpm exec biome check --write` on the three source files and the four test files: no fixes applied.
- The ten `scripts/check-*.mjs` gates: exit 0 each.

### Built CLI, isolated

`corepack pnpm build`, then `node dist/cli.mjs` with the override, the home, the config dir, `APPDATA`, `LOCALAPPDATA` and `TEMP` inside one scratch directory, and a fake `npm` first on `PATH` that records each call and exits 1. The context root of that run was `<scratch>\home\.claude\harnessed`. The other root was `<scratch>\override`. The scratch directory was deleted afterwards.

| Command | Override | Exit | Refusal | What else was observed |
|---|---|---|---|---|
| `update` | another root | 1 | on stderr | Nothing written under the scratch home; npm not called |
| `update --json` | another root | 1 | in the envelope, `status` `failed` | The same |
| `update --rollback` | another root | 1 | on stderr | The same |
| `update --all --json` | another root | 1 | in the envelope | The same |
| `update --dry-run` | another root | 0 | absent | Empty stdout |
| `update --check` | another root | 0 | absent | Empty stdout |
| `update --json` | the install's own root | 1 | absent | Passed the check and stopped at the version query: npm called once |
| `update --json` | unset | 1 | absent | The same: npm called once |

The SHA-256 of four files under the real `~/.claude` (`workflows.json`, `state.json`, `skill-hashes.json`, `settings.json`) was the same before and after the eight runs.

### Limits of this record

- The compiled channel was exercised through the mocked engine of `tests/cli/update.test.ts`, not with a compiled binary. The CI binary smoke runs the real swap on a clean runner, without the override.
- No real update ran anywhere: every applying run either refused or stopped at the fake npm.
- `update --dry-run` with another root prints no hint that the real update would refuse. The refusal names the remedy when it fires.
- The background reminder worker and the commands that install into the host home are not covered. They take the same install context and do not follow the override either.
