# Compiled binary startup: where the time goes

## Question

The installed standalone `harnessed.exe` (5.1.0) needs about 125 to 150 ms for `--version`, while a Bun standalone built from a hello-world entry starts in about 12 ms. Locate the gap before changing anything.

## Method

- Wall-clock medians from PowerShell `Measure-Command`, 15 to 20 runs after two warm-ups, Windows 11, hot file cache.
- Every binary in the comparison table was built from the same source (`ad412d11`) and ran with `HARNESSED_ROOT_OVERRIDE` pointing at a scratch root. Runs were interleaved across the binaries, one round each, to cancel machine-load drift.
- Bun 1.3.14 came from the official release and its SHA-256 matched the published `SHASUMS256.txt`. Bun 1.4.5 is the local install and the latest release on 2026-12-11.
- Step timings come from a scratch copy of `src/compile/entry.ts` plus `src/cli.ts` with a timestamp after each step, compiled the way the product is. The scratch files and binaries were deleted after the measurements.

## Finding 1: most of the time passes before the first line of harnessed code

- A hello-world standalone with Bun 1.4.5 reaches its first line in about 5 ms and exits after about 12 ms.
- The same probe inside a harnessed build reads 51 to 53 ms at the first line of `src/compile/entry.ts` (Bun 1.4.5). The entry imports only five small modules at top level.
- `--internal-update-identity` prints the version before any dynamic import and still needs 96 to 102 ms in the installed binary.
- The difference is JavaScriptCore parsing the whole bundled output on every start. All 725 modules are linked into one file, and `bun build --compile --minify` ships it as source.

So the earlier hypothesis, that the gap is the CLI's own initialization, is wrong. It was corrected by these measurements.

## Finding 2: harnessed's own initialization is about 21 ms

Step timings for `--version` in the instrumented build:

| Step | Bun 1.4.5, current flags | Bun 1.4.5, with `--bytecode` |
|---|---|---|
| Before the entry's first line | 51 to 53 ms | 12.9 ms |
| Asset stage in the compiled entry | 1.4 ms | 0.4 ms |
| 40 eager command-module imports | 13 to 14 ms | 7.3 ms |
| Ledger key migration | 1.6 ms | 1.2 ms |
| Commander registration of 34 commands | 4.9 ms | 1.3 ms |

- The embedded 2.2 MB asset JSON costs 0.8 ms to import in a compiled binary. It is not a target.
- The largest imports are `audit` (4.8 ms), `workflowStore` (1.9 to 2.1 ms), `agents-md` (1.5 to 1.8 ms), `exempt-gateguard` (1.1 ms) and `install` (1.0 to 1.2 ms).
- With bytecode the remaining harnessed-owned work is about 10 ms. Registering only the invoked command would save at most 6 to 7 ms, which does not justify a refactor of `src/cli.ts`.

## Finding 3: same source, different build

Medians of 15 interleaved runs, Windows x64:

| Build | `--version` | `inject-state` | Binary size |
|---|---|---|---|
| Installed 5.1.0, CI build on Bun 1.3.14 | 147.8 ms | 152.8 ms | 102.8 MB |
| Bun 1.3.14, current flags | 149.0 ms | 157.0 ms | 102.9 MB |
| Bun 1.3.14, `--format esm --splitting` | 122.3 ms | 130.0 ms | 102.9 MB |
| Bun 1.3.14, `--format esm --bytecode` | 99.5 ms | 106.5 ms | 124.7 MB |
| Bun 1.4.5, current flags | 95.1 ms | 97.9 ms | 119.6 MB |
| Bun 1.4.5, `--format esm --splitting` | 74.9 ms | 83.8 ms | 119.6 MB |
| Bun 1.4.5, `--format esm --bytecode` | 38.7 ms | 43.3 ms | 129.8 MB |
| Bun 1.4.5, `--format esm --splitting --bytecode` | 42.3 ms | 44.6 ms | 127.8 MB |

- The local Bun 1.3.14 build reproduces the installed binary (149.0 ms against 147.8 ms), so the build environment is not a factor.
- The Bun version alone is worth 54 ms (149.0 to 95.1 ms). `--bytecode` is worth another 56 ms (95.1 to 38.7 ms).
- `--bytecode` needs `--format esm`: without an explicit format Bun defaults the bytecode output to CommonJS, and `src/compile/entry.ts` uses top-level `await`.
- Bun writes ESM bytecode only together with `--compile` (`error: ESM bytecode requires --compile`), so the bundle-only probe below had to use CommonJS.
- `--splitting` is free in size but only moves the parse cost to the moment each chunk loads, because `src/cli.ts` still imports every command module eagerly.
- `--splitting --bytecode` is 3.6 ms slower than `--bytecode` alone and 2.0 MB smaller. It is not a better trade.

## Finding 4: the bytecode build passes the local smoke checks

Binary built with Bun 1.4.5 and `--format esm --bytecode` from `ad412d11`:

| Check | Expected | Actual |
|---|---|---|
| `--version` | `5.1.1` | `5.1.1` |
| `setup --dry-run` workflow lines | 34 | 34 |
| Second `--version` run | no unpack line | no unpack line |
| `scripts/runtime-channel-smoke.mjs` | exit 0, `ok: true` | exit 0, `ok: true` |

## Finding 5: where option A's 27 MB go

Bundle-only builds with Bun 1.4.5 (`--format=cjs --minify --bytecode --outdir`). Bun reports the bytecode as a separate `.jsc` file next to the bundle.

| Entry | Bundle source | Bytecode |
|---|---|---|
| No imports | 16 B | 432 B |
| The 2.2 MB asset bundle, imported as JSON | 2,255,293 B | 2,262,664 B |
| The same bundle imported as text, parsed with `JSON.parse` | 2,255,323 B | 2,255,928 B |

- The Bun version accounts for 16.8 MB of the growth (102.9 to 119.6 MB). The bytecode accounts for 10.2 MB (119.6 to 129.8 MB).
- 2.26 MB of the bytecode is the asset bundle: Bun stores its contents a second time in the bytecode. Importing it as text does not change that.
- The other 7.9 MB is the bytecode of the program itself.
- Not tried: embedding the asset bundle as a file instead of a module. Whether Bun supports that for `--compile`, and what it would do to the first-run unpack, was not checked.

## Finding 6: the npm channel spends its time in the Node module loader

`node dist/cli.mjs --version` measured 240.2 ms (median of 15 runs, Node v26.15.0, isolated root) against a 34.0 ms `node -e 0` floor. One `--cpu-prof` run sampled 266 ms. Functions with the most self time:

| Function | Self time | Share |
|---|---|---|
| `internalModuleStat` | 38.7 ms | 14.5% |
| `compileSourceTextModule` | 34.6 ms | 13.0% |
| `lstat` | 19.9 ms | 7.5% |
| `read` | 16.8 ms | 6.3% |
| `readFileUtf8` | 13.1 ms | 4.9% |
| `wrapSafe` | 10.7 ms | 4.0% |

- The time goes into resolving and compiling module specifiers in the Node ESM loader, not into harnessed's own initialization.
- `NODE_COMPILE_CACHE` did not help: 379.8 ms median and an empty cache directory. The cause was not investigated.
- Not tried: bundling the external dependencies into the output, so that the loader resolves fewer specifiers. This is a separate change from the binary options below.

## Options

| Option | Change | `--version` | Binary size |
|---|---|---|---|
| A | Bun 1.4.5 and `--format esm --bytecode` in `scripts/build-binary.mjs` | 38.7 ms, down 74% | 129.8 MB, up 27.0 MB |
| B | Bun 1.4.5 and `--format esm --splitting` | 74.9 ms, down 49% | 119.6 MB, up 16.8 MB |
| C | Bun 1.3.14 and `--format esm --splitting` | 122.3 ms, down 17% | 102.9 MB, up 0.06 MB |

Option A is recommended: every command and every hook pays the startup cost, while the larger download is paid once per install or update.

## Options presented

`TODOS.md` keeps binary size open ("whether to accept the Bun runtime cost"). Options A and B settle part of that question by accepting a larger binary.

## Decision: Bun 1.4.5, build flags unchanged

On 2026-12-11 the maintainer asked for Bun to be upgraded to the latest version. That is the Bun half of options A and B: the three `bun-version` pins in `.github/workflows/ci.yml` and `.github/workflows/publish.yml` move from 1.3.14 to 1.4.5 and `scripts/build-binary.mjs` keeps `--compile --minify`. It accepts the 16.8 MB of the newer runtime for 54 ms on every start. The `--bytecode` flag was not named, so it is not enabled; option A's remaining 56 ms and 10.2 MB are still open.

Binary built with the official script on Bun 1.4.5 from the 5.1.1 source: 119,568,896 bytes. It passed the checks that are safe to run on a machine with a real install:

| Check | Expected | Actual |
|---|---|---|
| `--version` | `5.1.1` | `5.1.1` |
| `setup --dry-run` workflow lines | 34 | 34 |
| Second `--version` run | no unpack line | no unpack line |
| `update --dry-run` | preview with the sha256 step, no writes | preview only |
| `update` with a local source dir | working binary after the swap | exit 0, reported `updated 5.1.1 → 5.1.1`; the post-swap `--version` check was not reached |
| `scripts/runtime-channel-smoke.mjs` | exit 0, `ok: true` | exit 0, `ok: true` |

## Decision: enable `--format esm --bytecode`

On 2026-12-12 the maintainer approved the bytecode flag. `scripts/build-binary.mjs` now builds with `--compile --minify --format esm --bytecode`. The ESM format is required: without a format Bun writes CommonJS bytecode, and `src/compile/entry.ts` uses top-level await.

Binary built with the official script on Bun 1.4.5 from the working tree at `4064268d`, against the same source built without the two flags. The machine was busy with other sessions, so the absolute times are higher than in Finding 3 and the saving is of the same order.

| Build, same source | `--version`, median of 15 interleaved runs | Minimum | Binary size |
|---|---|---|---|
| `--compile --minify` | 103.9 ms | 85.7 ms | 119,571,968 bytes |
| `--compile --minify --format esm --bytecode` | 43.6 ms | 40.4 ms | 129,832,960 bytes |

Local checks on the bytecode binary. Each ran under one scratch directory that also held the home, the config dir, `APPDATA`, `LOCALAPPDATA` and `TEMP`, and four files under the real `~/.claude` kept their SHA-256.

| Check | Expected | Actual |
|---|---|---|
| `--version` | `5.1.1` | `5.1.1` |
| `setup --dry-run` workflow lines | 34 | 34 |
| Second `--version` run | no unpack line | no unpack line |
| State root after these runs | `assets` and `update-check.json` only | the same |
| `update --dry-run` | preview with the sha256 step, no writes | preview only |
| `scripts/runtime-channel-smoke.mjs` | exit 0, `ok: true` | exit 0, `ok: true`, three channels |

The real swap was not run on the developer machine (Finding 7). CI covers it: run `48906225364` on `027eadfa` passed 9 of 9 jobs on the first attempt. The Windows binary smoke built the bytecode binary (124 MB as the build script reports it) and ran the real swap, which reported `update-rehearsal ✅ harnessed-windows-x64.exe v5.1.1 (dry-run clean + swap + rollback net)` and kept `bin-backup/5.1.1`. The Windows installer rehearsal reported `installer-smoke OK windows v5.1.1`. The Ubuntu and macOS jobs of the same run succeeded too; their logs were not read line by line.

## Finding 7: the update swap rehearsal cannot be isolated with `HARNESSED_ROOT_OVERRIDE`

Found while running the last two checks above on the developer machine.

- `HARNESSED_ROOT_OVERRIDE` moves `detectPlatform().stateRoot`, and the compiled entry unpacks its assets there.
- `harnessed update` takes its context from `captureHostInstallContext()` in `src/platform/hostInstallContext.ts`, which builds the descriptor with `descriptorForConfiguredHome()` and never reads the override. So `context.platform.stateRoot` stays the real `<home>/.claude/harnessed`.
- With the override set, the real swap still wrote into the real home: `bin-backup/<version>/` (`src/cli/lib/selfUpdateBinary.ts`, `realSelfUpdateDeps`), the asset and bank gc (`src/cli/gc.ts`; every file of the real `assets/5.1.0` carries the 23:47:28 timestamp of the installed binary's next run, so the gc had removed it and the binary unpacked it again), and the owned refresh handed to the new binary (`src/cli/lib/ownedRefresh.ts`), which rewrote the 34 workflow skills under `~/.claude/skills`, `skill-hashes.json`, `state.json` and added a `SessionStart` hook to `~/.claude/settings.json` that pointed at the scratch binary.
- Only `HOME`, `USERPROFILE`, `CLAUDE_CONFIG_DIR` and `LOCALAPPDATA` isolate that step, because the context is derived from the home directory. `scripts/runtime-channel-smoke.mjs` does this in its fixture; the CI step relies on a clean runner.
- The CI step now carries a comment that says so. Restoring the machine used the tool's own backups: `backups/<timestamp>-update/` holds the skill dirs from before the overwrite, and the settings backup under `backups/<timestamp>/HOME/.claude/settings.json` is a change record whose `changes[0].value` is the previous `hooks.SessionStart` array.
- Fixed on 2026-12-12: `harnessed update` refuses to run when the override names another state root, and exits 1 before it takes the update lock or writes anything. `--check`, `--dry-run` and `--migration-report` still run, and so does an update whose override names the install's own state root. Following the override was ruled out: `captureHostInstallContext()` ignores it on purpose, tests lock that, and the workflow skills and hooks live in the host home. `rootOverrideRefusal()` in `src/cli/lib/updateRootOverride.ts` holds the check; `withLegacyUpdateLock` and `executeUpdate` call it. RED, GREEN and the runs of the rebuilt CLI under a scratch home are in [tdd-evidence.md](tdd-evidence.md).
- Not covered by the fix: the background reminder worker, and the commands that install into the host home (`harnessed setup`, `harnessed install`, `harnessed rollback`). They take the same install context and do not follow the override either.
- The fix is not in a release. The installed 5.1.1 behaves as the bullets above describe until the next release.

## Not verified

- A Bun 1.4.5 binary on a machine other than a CI runner and this one. CI run `48821775304` on `904d985b` built it on Ubuntu, macOS and Windows with Bun 1.4.5 and passed the binary smoke, the installer smoke and the runtime channel smoke on each (9 of 9 jobs on attempt 2; the first attempt lost two Windows jobs to a fixture cleanup `EBUSY` and a `powershell.exe` timeout, and a rerun passed). Run `48906225364` on `027eadfa` did the same for the bytecode binary, 9 of 9 jobs on the first attempt.
- Startup time of a CI-built Bun 1.4.5 binary. The numbers above come from local builds of the same source and flags.
- The Ubuntu and macOS logs of run `48906225364`. Only the job conclusions were checked for those two; the Windows logs were read.
- The npm channel beyond one profile run (Finding 6). No fix was tried there.
- A Bun 1.4.5 binary on live Claude Code or Codex hosts.
- The Finding 7 refusal on a compiled binary. The compiled channel was exercised through the mocked engine of `tests/cli/update.test.ts`, and the refusal itself on the rebuilt `node dist/cli.mjs`. The CI binary smoke does not set the override.
