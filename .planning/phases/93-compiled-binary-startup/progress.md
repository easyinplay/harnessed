# Progress Log

## Session: 2026-12-11

### Current Status

- Phase 5: CI on the pin commit `904d985b` and on the D1 to D3 fix `4064268d` passed 9 of 9 jobs each. The bytecode flag is enabled and its CI run `48906225364` on `027eadfa` passed 9 of 9 jobs, with the update and installer rehearsals on a bytecode binary. The timing on a released Windows binary waits for the next release.
- Finding 7: `harnessed update` now refuses while `HARNESSED_ROOT_OVERRIDE` names another state root. RED and GREEN are recorded in [tdd-evidence.md](tdd-evidence.md). The CHANGELOG entry, the note in `docs/host-contract.md` and this record are delivered. The fix is not in a release: the installed 5.1.1 still runs the update with the override set.
- Release 5.1.1: published to npm and GitHub. See "Release status" below.

### Actions Taken

- Measured the installed binary against references. `harnessed.exe --version` took 145.6 ms, `bun -e 0` 19 ms, `node -e 0` 37.8 ms, and three Rust CLIs 10.6 to 19.3 ms.
- Built an instrumented copy of the compiled entry and `src/cli.ts`, then timed each step. Most of the time passes before the entry's first line.
- Built experiment binaries with Bun 1.4.5 (`--splitting`, `--bytecode`, both) and compared them with the current flags.
- Downloaded Bun 1.3.14, verified its SHA-256 against `SHASUMS256.txt`, and rebuilt the same four configurations to separate the Bun version from the build flags.
- Interleaved 15 timing runs across eight binaries. Recorded the medians in `findings.md`.
- Ran `--version`, `setup --dry-run`, the idempotent second run and `scripts/runtime-channel-smoke.mjs` on the Bun 1.4.5 bytecode build. All passed.
- Deleted the scratch directory with the experiment binaries (1.7 GB) and the `assets/5.1.1` directory that one measurement run had unpacked into the real state root.
- Split the size growth of option A with bundle-only builds: 16.8 MB from the Bun version, 10.2 MB from the bytecode, of which 2.26 MB is the asset bundle (see "Finding 5" in `findings.md`).
- Profiled the npm channel once: 240.2 ms median, with the self time in Node's ESM loader. `NODE_COMPILE_CACHE` brought no gain. No fix was tried (see "Finding 6" in `findings.md`).
- Moved the three Bun version pins to 1.4.5 and added the `## [Unreleased]` entry. The build flags are unchanged.
- Built the 5.1.1 source with the official script on Bun 1.4.5 into a scratch directory: 119,568,896 bytes. `--version`, the 34 workflow lines, the idempotent second run, `update --dry-run` and `scripts/runtime-channel-smoke.mjs` passed.
- Ran the real swap of the CI update rehearsal locally with `HARNESSED_ROOT_OVERRIDE` set. The swap worked, but the step wrote into the real `~/.claude` (Finding 7 in `findings.md`). Restored the machine from the tool's own backups: the 34 skill dirs byte for byte, the `hooks.SessionStart` subtree equal to the backed-up one, the ledger hashes of the restored skills, `assets/5.1.1` removed, `bin-backup/5.0.15/harnessed.exe` rebuilt from the retained `.bak`. `harnessed doctor` of the installed 5.1.0 reports the same 34 stale skills and no orphaned hooks as before.
- Added a comment to the CI update rehearsal step that it is for clean runners only.
- Pushed the Bun 1.4.5 pin (`6b16f8e5`) and the Phase 93 records (`904d985b`) to main. CI run `48821775304` failed two Windows jobs on its first attempt: `runtime-channel-smoke.mjs` could not remove `tools\node.exe` of its `node-npm` fixture (`EBUSY`), and `installer-oneliner-setup-shadow.test.ts` hit `spawnSync powershell.exe ETIMEDOUT`. The Bun build step and the other 457 test files passed. A rerun of the failed jobs passed 9 of 9, so both failures were runner transients and no code changed.
- Not restored: `version` and `rendered_at` of the 34 ledger entries and the `update-reminder` `installedAt` in `state.json`, which now carry the rehearsal's timestamp. Asset versions other than 5.1.0 that the gc removed are derived data and are unpacked again by the binary that owns them.
- Enabled `--format esm --bytecode` in `scripts/build-binary.mjs` on 2026-12-12, as the maintainer asked. Built the `4064268d` working tree with Bun 1.4.5 twice, with and without the two flags, and timed `--version` over 15 interleaved rounds: 43.6 ms against 103.9 ms (medians), 129,832,960 against 119,571,968 bytes. The local checks on the bytecode binary ran under a scratch directory that held the state root, the home, the config dir, `APPDATA`, `LOCALAPPDATA` and `TEMP`; the real swap was not run. `--version`, 34 workflows, the idempotent second run, `update --dry-run` and `scripts/runtime-channel-smoke.mjs` (three channels) passed, and four files under the real `~/.claude` kept their SHA-256.

- Committed the bytecode flag (`027eadfa`) and pushed it. CI run `48906225364` passed 9 of 9 jobs on the first attempt. The Windows binary smoke built the bytecode binary, ran the real swap and reported `update-rehearsal ✅ harnessed-windows-x64.exe v5.1.1 (dry-run clean + swap + rollback net)`. The Windows installer rehearsal reported `installer-smoke OK windows v5.1.1`. Only the job conclusions were checked for Ubuntu and macOS.

- The same maintainer request named a third item, the `no active workflow` advisory on a standalone `research` completion. It is done and recorded under Phase 91, not here.
- Finding 7, RED and GREEN, 2026-12-12, as a managed `/task` chain (ledger `388ff4cb6ffdb444`). Following the override was ruled out first: `captureHostInstallContext` ignores it on purpose, tests lock that, and skills and hooks live in the host home. The clarify step found no blocking question and three corrections to the test plan, all adopted. Two `--platform claude` cases of the process file need the Claude root as their override. `tests/cli/update-json.test.ts` needs a version probe mock, or its new cases query the real registry. The `--rollback` refusal can only be shown on the compiled channel. The test subagent stopped on an API quota error after one file, so the main session wrote the other three, the RED record, the implementation and the GREEN record. RED on the unchanged source: `Tests 5 failed | 137 passed (142)` in the three unit files and `Tests 2 failed | 40 passed (42)` in the process file, seven assertion failures. GREEN: a new `src/cli/lib/updateRootOverride.ts`, one check in `withLegacyUpdateLock` and one in `executeUpdate`, `Tests 151 passed (151)` and `Tests 42 passed (42)`.
- Isolated check of the rebuilt CLI under a scratch home with a fake npm first on `PATH`. Under another root, `update`, `update --json`, `update --rollback` and `update --all --json` exit 1 with the refusal and write nothing; `--dry-run` and `--check` still run. With the install's own root or no override, the update passes the check and stops at the version query. Four files under the real `~/.claude` kept their SHA-256 across the eight runs.
- Delivered Finding 7 on 2026-12-12: the `## [Unreleased]` entry in `CHANGELOG.md`, a note in `docs/host-contract.md` section 1.1, Finding 7 marked as fixed in `findings.md`, and the decision row in `task_plan.md`. Fresh checks before the delivery: `corepack pnpm build` exit 0, the four test files `Tests 193 passed (193)`, the full suite `Tests 6035 passed`, 51 skipped, 1 todo (6087) on the first run, Biome with no fixes, the ten gate scripts exit 0 and `git diff --check` exit 0. The rebuilt CLI under another root also ran `update --migration-report` to exit 0 without the refusal, with and without `--platform claude`, and wrote nothing.

### Release status: 5.1.1

- `ad412d11` (`chore(release): prepare v5.1.1`) pushed to main. CI run `48790705225` passed 9 of 9 jobs.
- `harnessed release-preflight` passed 4 of 4 checks through the ship workflow (ledger `388ff4cb`, sub `ship-preflight` done).
- Annotated tag `v5.1.1` pushed. Publish run `48791742348` failed in `npm publish` with `E404 ... PUT https://registry.npmjs.org/harnessed`. The binary jobs were skipped, npm still serves 5.1.0 as `latest`, and there is no GitHub release.
- Cause: the `NPM_TOKEN` secret was set on 2026-09-09 and a granular npm token lasts at most 90 days, so it expired around 2026-12-08. The same signature is recorded in the session memory for the previous expiry.
- Recovery: rotate the secret, then rerun `48791742348` in full (not `--failed`, because the binary jobs are skipped rather than failed).
- The secret was rotated on 2026-12-11 and the run was rerun in full (attempt 2): `npm publish` and the three binary jobs succeeded.
- Registry check: `dist-tags.latest` is 5.1.1, published at 2026-12-11T15:30:21Z. GitHub release `v5.1.1` is not a draft and carries the three binaries with their `.sha256` and `.sha256.sig` files.
- The new npm token expires on 2027-03-11. npm announces that granular tokens with 2FA bypass that can publish directly are revoked around January 2027, so publishing has to move to trusted publishing (OIDC) before the next release after that.

### Test Results

| Check | Expected | Actual | Status |
|---|---|---|---|
| CI on `ad412d11` | 9 of 9 | 9 of 9 success | Passed |
| `release-preflight` on `ad412d11` | 4 of 4 pass | 4 of 4 pass | Passed |
| Publish run `48791742348` | success | attempt 1 failed at `npm publish` (E404); attempt 2 success, 4 of 4 jobs | Passed after the token rotation |
| Bytecode build, `--version` | `5.1.1` | `5.1.1` | Passed |
| Bytecode build, `setup --dry-run` | 34 workflows | 34 workflows | Passed |
| Bytecode build, `runtime-channel-smoke.mjs` | `ok: true` | `ok: true` | Passed |
| Bun 1.4.5, current flags, `--version` | `5.1.1` | `5.1.1` | Passed |
| Bun 1.4.5, current flags, `setup --dry-run` | 34 workflows | 34 workflows | Passed |
| Bun 1.4.5, current flags, second `--version` run | no unpack line | no unpack line | Passed |
| Bun 1.4.5, current flags, `update --dry-run` | preview only | preview only | Passed |
| Bun 1.4.5, current flags, `runtime-channel-smoke.mjs` | `ok: true` | `ok: true` | Passed |
| Installed 5.1.0 `harnessed doctor` after the restoration | 34 stale skills, no orphaned hooks | 34 stale skills, no orphaned hooks | Passed |
| CI on `904d985b` with Bun 1.4.5 | 9 of 9 | attempt 1 failed 2 Windows jobs; attempt 2, 9 of 9 success | Passed after a rerun of the failed jobs |
| CI on `4064268d` (D1 to D3) | 9 of 9 | 9 of 9 success, run `48844833749` | Passed |
| Bytecode build, `--version` | `5.1.1` | `5.1.1` | Passed |
| Bytecode build, `setup --dry-run` | 34 workflows | 34 workflows | Passed |
| Bytecode build, second `--version` run | no unpack line | no unpack line | Passed |
| Bytecode build, `update --dry-run` | preview only | preview only | Passed |
| Bytecode build, `runtime-channel-smoke.mjs` | `ok: true` | `ok: true`, three channels | Passed |
| Same-source timing, `--version`, 15 interleaved rounds | bytecode faster | 43.6 ms against 103.9 ms (medians) | Passed |
| CI on `027eadfa` (bytecode binary) | 9 of 9 | 9 of 9 success, run `48906225364`, first attempt | Passed |
| Bytecode binary, CI update rehearsal, Windows | swap and rollback net reported | `update-rehearsal ✅ harnessed-windows-x64.exe v5.1.1 (dry-run clean + swap + rollback net)` | Passed |
| Bytecode binary, CI installer rehearsal, Windows | `installer-smoke OK` | `installer-smoke OK windows v5.1.1` | Passed |
| Finding 7, three unit files, RED on the unchanged source | assertion failures | `Tests 5 failed`, 137 passed (142) | Passed |
| Finding 7, process file, RED on the unchanged source | assertion failures | `Tests 2 failed`, 40 passed (42) | Passed |
| Finding 7, three unit files, GREEN | all pass | `Tests 151 passed (151)` | Passed |
| Finding 7, process file, GREEN | all pass | `Tests 42 passed (42)` | Passed |
| Full suite with the Finding 7 change | all pass | first run: 1 `EPERM` rename in `tests/unit/installers-gstack-lease.test.ts`, 6034 passed; that file alone: 22 passed, 1 skipped; second run: `Tests 6035 passed`, 51 skipped, 1 todo (6087) | Passed after a rerun |
| Rebuilt CLI under another root | `update` refuses | exit 1 and the refusal for `update`, `update --json`, `update --rollback`, `update --all --json`; no write | Passed |
| Rebuilt CLI under another root, read-only modes | not refused | `update --dry-run` and `update --check` exit 0 | Passed |
| Rebuilt CLI with the install's own root, and with no override | not refused | passed the check and stopped at the fake npm | Passed |
| Finding 7, four test files before the delivery | all pass | `Tests 193 passed (193)` | Passed |
| Full suite before the delivery | all pass | `Tests 6035 passed`, 51 skipped, 1 todo (6087), first run | Passed |
| Rebuilt CLI under another root, `--migration-report` | not refused | exit 0 without the refusal, with and without `--platform claude`; no write, npm not called | Passed |

### Errors

| Error | Resolution |
|---|---|
| `bun build --compile --bytecode` failed with "await can only be used inside an async function" | Bytecode defaults to CommonJS. Pass `--format esm`. |
| `--splitting --bytecode` without a format failed with "Code splitting is currently only supported when format is set to esm" | Same fix: pass `--format esm`. |
| One measurement ran a locally built binary against the real state root and unpacked `assets/5.1.1` there | Removed the directory. Later runs used `HARNESSED_ROOT_OVERRIDE`. |
| `bun build --bytecode --outfile` without `--compile` failed with "ESM bytecode requires --compile" | Built the probe bundles as CommonJS. |
| The same probe failed with "cannot write multiple output files without an output directory" | Used `--outdir` instead of `--outfile`. |
| The npm token created in the ego browser was printed into the session when the script's stderr was read | Deleted that token on npmjs.com, created a replacement whose value went only into a local file, and set the GitHub secret from that file. |
| The local update rehearsal changed the real `~/.claude` although `HARNESSED_ROOT_OVERRIDE` was set | Restored from the tool's backups (see "Actions Taken"). Root cause in Finding 7; the CI step now says it is for clean runners only. |
| CI `48821775304` attempt 1, Windows binary smoke: `EBUSY: resource busy or locked, unlink '...\harnessed-runtime-CwTBXV\tools\node.exe'` | The `node-npm` fixture cleanup raced another process on the runner. The rerun passed. The cleanup keeps `force: false` on purpose, so no retry was added. |
| CI `48821775304` attempt 1, Windows test: `spawnSync powershell.exe ETIMEDOUT` in `installer-oneliner-setup-shadow.test.ts` | The rerun passed with the same code. Not reproduced, not changed. |
