# Verification evidence: D1 to D3

Delivery record for the three defects found during the Phase 91 real-session
acceptance ([REAL-SESSION-ACCEPTANCE.md](REAL-SESSION-ACCEPTANCE.md)). The work
ran as a managed `/task` chain: clarify, test (RED), code (GREEN), deliver. The
RED and GREEN records, including the one fixture line added to a RED test after
its acceptance, are in [tdd-evidence.md](tdd-evidence.md).

## What was verified

Run on Windows 11 from the repository root with the three fixes in the working
tree.

| Check | Command | Result |
|---|---|---|
| RED command, GREEN | `corepack pnpm exec vitest run tests/checkpoint/completionClaim.test.ts tests/cli/checkpoint.test.ts tests/cli/checkpoint-adopt.test.ts` | `Test Files 3 passed (3)`, `Tests 96 passed`, 8 skipped (104) |
| Every test file with `checkpoint` in its path | `corepack pnpm exec vitest run checkpoint` | `Test Files 60 passed (60)`, `Tests 822 passed`, 8 skipped (830) |
| Full suite | `corepack pnpm exec vitest run` | `Test Files 464 passed`, 4 skipped (468); `Tests 6006 passed`, 51 skipped, 1 todo (6058) |
| The three files against the rebuilt CLI | the RED command with `HARNESSED_CHECKPOINT_SMOKE_ENTRY=dist/cli.mjs`, after `corepack pnpm build` | `Test Files 3 passed (3)`, `Tests 104 passed` (104) |
| Types | `corepack pnpm exec tsc --noEmit` | exit 0 |
| Style | `corepack pnpm exec biome check --write`, then `biome check`, on the six changed source and test files | no fixes applied, exit 0 |
| Whitespace | `git --no-pager diff --check` | exit 0 |

The built CLI run is the one that exercises `tests/cli/checkpoint-adopt.test.ts`
outside the test process. CI does not set that variable, so those eight tests are
skipped there and were run here instead.

## The acceptance tables on the rebuilt CLI

`node dist/cli.mjs` was run under a fresh temp home with an environment built
from scratch. The SHA-256 of five files under the real `~/.claude` was the same
before and after. The script and its log are local only.

| Table | Cases | Result |
|---|---|---|
| D1, `checkpoint handoff --to codex` | 7 spellings of the homes and of `HARNESSED_ROOT_OVERRIDE`: native, forward slashes, trailing separator | A transfer ID in every case |
| D1, roots that stay refused | `relative/home`, a doubled separator, `\\server\share` | Exit 1, and the error names the path as given |
| D2, `checkpoint complete --result-file --wait 5` | UTF-8 without a mark; Windows PowerShell 5.1 `Set-Content -Encoding utf8`, `Out-File` and `>` redirection; UTF-16 BE with a mark | Accepted with `evidence: verified` in every case |
| D3, no workflow record | `checkpoint complete ship-preflight --result ...`, then `status --recover` | Exit 0, the warning on stderr, and `status --recover` still prints `no ledger` |
| D3, a workflow record present | the same kind of completion after `checkpoint start` | Exit 0 and no warning |

## What changed

- `src/checkpoint/state.ts`: `canonicalHandoffRoot`.
- `src/checkpoint/completionClaim.ts`: `verifyCompletionClaim`, with a new `decodeResultFile`.
- `src/cli/checkpoint.ts`: `runCheckpointComplete`.
- `tests/cli/checkpoint-adopt.test.ts`, `tests/checkpoint/completionClaim.test.ts`, `tests/cli/checkpoint.test.ts`: 19 RED tests from the test step, 9 guard tests for the roots that stay refused, and the `progress.md` fixture line.
- `CHANGELOG.md`: three entries under `Unreleased`.
- This directory: `REAL-SESSION-ACCEPTANCE.md`, `progress.md`, `tdd-evidence.md`.

`src/platform/platform.ts`, `workflows/` and `docs/` were not changed. No document
described the refused spellings or the encodings, so none needed an update.

## Not verified, and known limits

- Codex to Claude Code on real sessions. The isolated runs cover the Claude Code to Codex direction only.
- A release. The fixes are on `main` under `Unreleased`; the installed 5.1.1 binary and npm package do not have them.
- D3 keeps exit 0 by decision. Until 2026-12-12 the warning also printed for a standalone `research` completion, which has no ledger by design; the follow-up below withholds it there.
- A UTF-16 result file without a byte order mark is still not recognised.
- A handoff on the real configured roots, as in the acceptance record.

## Follow-up, 2026-12-12: no advisory for a standalone `research` completion

The maintainer asked for this after the delivery above. The RED and GREEN records are in the follow-up section of [tdd-evidence.md](tdd-evidence.md).

| Check | Command | Result |
|---|---|---|
| RED, before the change | `corepack pnpm exec vitest run tests/cli/checkpoint.test.ts` | `Tests 1 failed`, 15 passed (16) |
| GREEN | the same command | `Tests 16 passed (16)` |
| Every test file with `checkpoint` in its path | `corepack pnpm exec vitest run checkpoint` | `Test Files 60 passed (60)`, `Tests 823 passed`, 8 skipped (831) |
| Types | `corepack pnpm exec tsc --noEmit` | exit 0 |
| Rebuilt CLI, isolated, no ledger | `checkpoint complete research`, then `task-code`, then `task-research` | Exit 0 each; no advisory for `research`, the advisory for the other two |
| CI on `382f0752` | 9 of 9 | 9 of 9 success, run `48909027492` | Passed |

Changed: the advisory condition in `src/cli/checkpoint.ts`, cell 14 in
`tests/cli/checkpoint.test.ts`, and the `Unreleased` entry in `CHANGELOG.md`
that introduced the advisory.

Not run for this follow-up: the full suite, and a real standalone research
through a model.
