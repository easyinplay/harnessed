# Phase 91: acceptance on real sessions (2026-12-11)

## Scope

The local acceptance in [VERIFICATION.md](VERIFICATION.md) ran in an isolated snapshot with simulated session identities. This run used the real ones, in the direction Claude Code to Codex.

- **Source:** a live Claude Code session on Windows 11, Git Bash, with the session identity set by the host.
- **Receiver:** real `codex exec` sessions (codex-cli 0.177.1, Windows PowerShell 5.1.26100.10248 as the agent shell, session identity set by the host), started with `--ephemeral`.
- **Binary:** the installed standalone `harnessed` 5.1.0 on both sides.
- **State roots:** isolated. Both hosts used custom homes in a temporary directory (`CLAUDE_CONFIG_DIR` and `CODEX_HOME`, with `HARNESSED_PLATFORM` naming the active host). The real roots were not used: a frozen source slot and a claim receipt are never pruned, and the source session can never start a workflow in that repository again.
- **Repository:** a throwaway git repository with `package.json` 0.1.0, one `CHANGELOG.md` entry, a clean tree and no tag, so that `harnessed release-preflight` can pass there.

## Commands and observed results

### Source, Claude Code session

| Step | Command | Observed |
|---|---|---|
| 1 | `harnessed gates ship --task "..."` | A plan with one sub, `ship-preflight`. |
| 2 | `harnessed checkpoint start ship --plan "..." --handoff-ready` | `checkpoint started: ship`. The slot key is the repository key plus the live session identity. |
| 3 | `harnessed checkpoint handoff --to codex` | A transfer ID. |
| 4 | `harnessed checkpoint handoff --to codex` again | The same transfer ID. |
| 5 | `harnessed prompt ship-preflight --json` | Exit 1, `workflow source is frozen for handoff`. No result file path was created. |
| 6 | `harnessed checkpoint complete ship-preflight --result "..."` | Exit 1, `workflow source is frozen for handoff`. |
| 7 | `harnessed checkpoint fail ship-preflight --reason "..."` | Exit 1, same message. |
| 8 | `harnessed checkpoint reopen ship-preflight --reason "..."` | Exit 1, same message. |
| 9 | `harnessed checkpoint intent verify` | Exit 1, same message. |
| 10 | `harnessed checkpoint start verify` | Exit 1, same message. |
| 11 | `harnessed checkpoint adopt --from codex` | Exit 1, same message. |
| 12 | `harnessed checkpoint handoff --to claude` | Exit 1, `handoff requires the opposite host`. |
| 13 | `harnessed status --recover` | `handoff frozen locally: TRANSFER_ID; destination claim status unknown`, with the retry command. |

### Receiver, Codex sessions

| Step | Command | Observed |
|---|---|---|
| 14 | Environment probe | `CODEX_SESSION_ID` is present in the agent shell. `harnessed` resolves to the installed 5.1.0 binary. |
| 15 | `harnessed checkpoint adopt --from claude --transfer-id 00000000-0000-4000-8000-000000000000` | Exit 1, `handoff claim refused: no matching prepared handoff for this host, root and repository`. |
| 16 | `harnessed checkpoint adopt --from claude --transfer-id TRANSFER_ID` | Exit 0, `handoff claimed: TRANSFER_ID at 2026-12-11T14:10:03.973Z`. |
| 17 | `harnessed status --recover` | `handoff claimed locally: TRANSFER_ID`, workflow `ship` active, `ship-preflight` pending. |
| 18 | `harnessed checkpoint complete ship-preflight --result "..."` before any dispatch | Exit 1, `checkpoint complete BLOCKED: ship-preflight: result does not belong to the current dispatch`. |
| 19 | `harnessed prompt ship-preflight --task "..." --json` | A managed result path with an attempt ID, issued by the receiver. |
| 20 | `harnessed release-preflight` | 4 of 4 checks pass in the fixture repository. |
| 21 | `harnessed checkpoint complete ship-preflight --result-file RESULT_FILE --wait 60` | Exit 0, `checkpoint complete: ship-preflight`. |
| 22 | `harnessed status --recover` | Workflow `ship` complete, `ship-preflight` done, all subs resolved. |
| 23 | `harnessed checkpoint adopt --from claude --transfer-id TRANSFER_ID` again, same session | Exit 0, the same receipt with the unchanged `claimed at` time. Step 22 still shows the sub as done. |
| 24 | `harnessed checkpoint start verify` | Exit 1, `cannot replace a --handoff-ready workflow run`. |

### Source, after the claim

| Step | Check | Observed |
|---|---|---|
| 25 | SHA-256 and mtime of every file under the source root, except the static unpacked `assets` directory, compared with the snapshot taken at the freeze | Unchanged. One file, the store. |
| 26 | `harnessed prompt ship-preflight --json` and `harnessed checkpoint complete ship-preflight` | Both exit 1, `workflow source is frozen for handoff`. |
| 27 | `harnessed checkpoint handoff --to codex` | The same transfer ID. |

Verdict: PASS (27/27 checks of this run, miss: none)

The receiving store holds the slot under the Codex session identity, the sub marked `done` with its accepted result digest, and the claim receipt for the transfer ID.

## Real model calls

| Run | Purpose | Tokens used | Result |
|---|---|---|---|
| Probe | Check the Codex shell environment and refuse an unknown transfer ID | 112,505 | As expected. |
| A | Receiver flow with only `CODEX_HOME` set | 199,250 | The claim was refused, see observation 1. The later steps of that run are not evidence. |
| A2 | Receiver flow with both homes set | 188,727 | Steps 16 to 24 passed. |

Total: 500,482 tokens.

## Not run

- Codex to Claude Code on real sessions. The isolated smoke covers the direction.
- A second real Codex session claiming a consumed transfer. Unit tests and the isolated smoke cover the refusal.
- A handoff on the real configured roots. A read-only check found both homes and state roots to be canonical directories, both `workflows.json` files to be regular files with one link, and no stale `.lock` entry.
- A second onward transfer, another machine, and power loss. Out of scope for this release.

## Defects found on the way

These are outside the 27 checks. Each was reproduced without a model call on the installed 5.1.0.

### D1: a custom host home with a forward slash or a trailing separator refuses the handoff

`canonicalHandoffRoot` in `src/checkpoint/state.ts` requires `resolve(path) === path`. `descriptorForConfiguredHome` in `src/platform/platform.ts` returns `homeDir` verbatim from the environment, so the check sees the user's spelling. The active host's own home is safe because its paths go through `join`.

| Spelling of the environment variables | `harnessed checkpoint handoff --to codex` |
|---|---|
| Both homes with backslashes | A transfer ID |
| `CODEX_HOME` with forward slashes | Exit 1, `malformed handoff root` |
| `CODEX_HOME` with a trailing backslash | Exit 1, `malformed handoff root` |
| `CLAUDE_CONFIG_DIR` with forward slashes, `CODEX_HOME` with backslashes | A transfer ID |

Git Bash passes a POSIX-style path to a native program as `C:/...`, so this is the default spelling there. The refusal is fail-closed and the message does not name the path. The claim path uses the same check on the source home. Suggested fix: normalize the value in `configuredHome`, and name the path in the error.

### D2: a result file written in a PowerShell 5.1 encoding never completes

`verifyCompletionClaim` in `src/checkpoint/completionClaim.ts` decodes the file as UTF-8 and matches the attempt line with `startsWith`. With the `Checkpoint-Attempt:` line as the first line of the file:

| File encoding | How it is produced | `harnessed checkpoint complete --result-file --wait 5` |
|---|---|---|
| UTF-8, no byte order mark | .NET `File.WriteAllText` | Accepted |
| UTF-8 with a byte order mark | PowerShell 5.1 `Set-Content -Encoding utf8` | Blocked with `result-wait-timeout` |
| UTF-16 LE with a byte order mark | PowerShell 5.1 `Out-File` and redirection | Blocked with `result-wait-timeout` |

The message says the file does not carry the completion marker, which is false. In run A2 the agent used `Set-Content -Encoding utf8` and passed only because the attempt line was in the middle of the file. Suggested fix: detect the byte order mark, decode UTF-8 and UTF-16, and strip a leading mark before matching.

### D3: `checkpoint complete` exits 0 when no ledger exists

In a repository with no workflow for the session, `harnessed checkpoint complete ship-preflight --result "..."` prints `checkpoint complete: ship-preflight (evidence: none_declared)` and exits 0. It writes the per-sub checkpoint file, the store gets no record, and `harnessed status --recover` still says `no ledger`. Run A hit this after its failed claim. `checkpoint fail` in the same state exits 1. Suggested fix: refuse with a message that names the missing ledger, or print a warning and exit non-zero.

## Resolution of D1 to D3

Fixed test first after the release of 5.1.1. The RED and GREEN records are in [tdd-evidence.md](tdd-evidence.md), the delivery checks are in [verification-evidence.md](verification-evidence.md), and the user-facing notes are under `Unreleased` in `CHANGELOG.md`. Each row below was re-run on the rebuilt CLI in isolated host homes.

| Defect | Change | Re-checked result |
|---|---|---|
| D1 | `canonicalHandoffRoot` in `src/checkpoint/state.ts` reads a root in native separator spelling, drops one trailing separator and never a root's own, and names the refused path. A relative path, `.` and `..` segments, a doubled separator, a drive-relative, a root-relative and a UNC path are still refused. `configuredHome` was not changed. | All four rows of the D1 table return a transfer ID. So do a trailing separator on `CLAUDE_CONFIG_DIR` and both spellings of `HARNESSED_ROOT_OVERRIDE`. `CODEX_HOME=relative/home` exits 1 with `error: malformed handoff root: relative/home`. |
| D2 | `verifyCompletionClaim` in `src/checkpoint/completionClaim.ts` decodes the file by its byte order mark: UTF-8, UTF-16 LE and UTF-16 BE. A leading mark is removed before the attempt line is matched, and the attempt digest stays the SHA-256 of the raw bytes. | All three rows of the D2 table are accepted with `evidence: verified`. A UTF-16 file without a mark is still not recognised. |
| D3 | `runCheckpointComplete` in `src/cli/checkpoint.ts` prints one warning on stderr when the session has no workflow record. It names the sub, says that only the checkpoint envelope was written, and points to `harnessed gates` and `harnessed checkpoint start`. | Exit 0 and the `checkpoint complete` line as before, the warning on stderr, and `status --recover` still prints `no ledger — run gates + start`. |

Two points differ from the text above.

1. D3 keeps exit 0 and prints a warning instead of refusing. Standalone research and ledger-free checkpoints depend on completing without a ledger, and a refusal would break them. The sentence that `checkpoint fail` exits 1 in the same state describes the contract of `fail` itself, which exits non-zero after it records a failure; it is not a refusal for a missing ledger.
2. The fix for D1 went into `canonicalHandoffRoot` and not into `configuredHome`, as the D1 text suggested. `HARNESSED_ROOT_OVERRIDE` passes through the same check, and normalising every descriptor field there would have changed more paths than the handoff needs.

## Observations that need no code change

1. With custom homes, the receiving session must also set the source host's home variable, plus `HARNESSED_PLATFORM`. The receiving side resolves the source root from its own environment. `docs/checkpoint-handoff.md` does not say so. Run A failed for this reason.
2. Under a custom home with no installation, `harnessed status --recover` warns that 34 workflow skills diverged and recommends `harnessed setup`. The label differs by host: `missing` on Claude Code, `stale` on Codex.
3. In the Codex workspace-write sandbox, git prints `warning: unable to access '.../.config/git/ignore': Permission denied`. The `git-clean` check still passes.

## Left behind

The two real state roots received no handoff record. The fixture directories under the temp folder were deleted after this record was written.
