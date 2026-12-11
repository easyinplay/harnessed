# Progress Log

## Session: 2026-12-11

### Current Status

- Phase 3: waiting for the maintainer to choose an option.
- Release 5.1.1: tag pushed, publish blocked. See "Release status" below.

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

### Release status: 5.1.1

- `ad412d11` (`chore(release): prepare v5.1.1`) pushed to main. CI run `48790705225` passed 9 of 9 jobs.
- `harnessed release-preflight` passed 4 of 4 checks through the ship workflow (ledger `388ff4cb`, sub `ship-preflight` done).
- Annotated tag `v5.1.1` pushed. Publish run `48791742348` failed in `npm publish` with `E404 ... PUT https://registry.npmjs.org/harnessed`. The binary jobs were skipped, npm still serves 5.1.0 as `latest`, and there is no GitHub release.
- Cause: the `NPM_TOKEN` secret was set on 2026-09-09 and a granular npm token lasts at most 90 days, so it expired around 2026-12-08. The same signature is recorded in the session memory for the previous expiry.
- Recovery: rotate the secret, then rerun `48791742348` in full (not `--failed`, because the binary jobs are skipped rather than failed).

### Test Results

| Check | Expected | Actual | Status |
|---|---|---|---|
| CI on `ad412d11` | 9 of 9 | 9 of 9 success | Passed |
| `release-preflight` on `ad412d11` | 4 of 4 pass | 4 of 4 pass | Passed |
| Publish run `48791742348` | success | failure at `npm publish` (E404) | Blocked on the npm token |
| Bytecode build, `--version` | `5.1.1` | `5.1.1` | Passed |
| Bytecode build, `setup --dry-run` | 34 workflows | 34 workflows | Passed |
| Bytecode build, `runtime-channel-smoke.mjs` | `ok: true` | `ok: true` | Passed |

### Errors

| Error | Resolution |
|---|---|
| `bun build --compile --bytecode` failed with "await can only be used inside an async function" | Bytecode defaults to CommonJS. Pass `--format esm`. |
| `--splitting --bytecode` without a format failed with "Code splitting is currently only supported when format is set to esm" | Same fix: pass `--format esm`. |
| One measurement ran a locally built binary against the real state root and unpacked `assets/5.1.1` there | Removed the directory. Later runs used `HARNESSED_ROOT_OVERRIDE`. |
| `bun build --bytecode --outfile` without `--compile` failed with "ESM bytecode requires --compile" | Built the probe bundles as CommonJS. |
| The same probe failed with "cannot write multiple output files without an output directory" | Used `--outdir` instead of `--outfile`. |
