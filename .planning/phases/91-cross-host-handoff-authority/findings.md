# Phase 91 findings

## Observed baseline

- Windows, isolated checkout `912d5cb`, built `dist/cli.mjs`, temporary Git repo and separate simulated host configuration roots. `checkpoint start auto` on the Claude-side exact session, then ordinary `checkpoint adopt --from claude` on the Codex side, succeeded. With no worker running, both sides then ran `harnessed prompt research --json` and issued different attempt-specific result paths. This is a real CLI/ledger probe, not a live model run. The initial `jq` check had an invalid escape; a corrected check on the same captured outputs returned `true`, verifying two distinct managed paths. Evidence retained in the temporary folder `harnessed-phase91-baseline.uP3ZOh5L`.
- Conclusion: Phase 90 separates attempts and does not revoke the original workflow's dispatch authority. Retain ordinary `adopt` semantics and add the opt-in handoff documented in `PLAN.md`.

## Engineering checks to carry into RED

- **Protect publish, not just the ledger write.** `src/checkpoint/state.ts:91` reads session first and then the bare repository slot, while `:125` writes to the active session key. Check the exact managed run under lock before mutation callbacks and their side effects; a frozen run is not a missing record. Include waiting completion, `--force`, `start`, and checkpoint publication outside the obvious CLI calls (`src/checkpoint/engineHook.ts:49`, `src/checkpoint/sigintTrap.ts:29`). An engine path without enforceable admission remains out of the first supported handoff path; do not claim it is fenced until tested.
- **Serialization includes legacy readers that are about to write.** `src/checkpoint/adoptSlot.ts:364` reads the source before `:398` locks the destination, and the legacy occupant check at `:399` inspects only the bare slot. A legacy adoption that read before freeze must not land a new bare copy after an exclusive claim. Exercise both lock orders: if the ordinary copy lands first and remains eligible to run, exclusive claim refuses; if exclusive claim lands first, legacy adoption refuses to create that copy. Keep ordinary adoption unchanged when no protected run conflicts.
- **No accidental restore or overwrite.** Verify canonical roots differ; require exact session identity. Refuse unreadable or corrupt authoritative state, rather than using `readStoreRaw`'s empty fallback (`src/checkpoint/workflowStore.ts:151`). Persist consumption with target claim and check it before occupancy; ensure replay receipts survive pruning (`src/checkpoint/pruneSlots.ts`). If a destination is unavailable, keep source frozen and report the same-ID retry path. No automatic unlock or retarget.

## Engineering review verdict

Not ready to execute. The read-only review against `912d5cb` identified two architectural blockers:

- **Admission:** `src/workflow/run.ts:525` can launch headless work, and nested work can run without the managed `result_attempt` that the freeze guard would inspect. No outstanding receipt does not prove no worker is running. Proposed first release: explicit enrollment when a CLI-managed run is created, before any dispatch; reject headless entry into enrolled slots before effectful work. Unenrolled runs retain legacy behavior.
- **Last-read race:** Re-reading the source under the target's lock closes the old snapshot window but does not serialize against a later freeze under the source's independent lock. Neither host can reliably establish that a previously unenrolled run has no historical copy. Proposed resolution: deny ordinary `adopt` for a run from the instant it is enrolled, not only after it freezes. Do not retrofit that guarantee onto already-running legacy slots. Keep independent local locks and test that enrollment is persisted before a run can appear adoptable or dispatchable.

Mixed old/new writers are outside the guarantee; old readers can treat new fields as invalid. Distinguish process interruption from power-loss durability; test rejected publication and lost acknowledgment, and never infer remote commit state. The Open Question in `PLAN.md` records the exact delivery choice.

## Scope review

Local preflight for `office-hours` and `plan-ceo-review` ran with artifact synchronization and telemetry off. No external review, web research, tool upgrade, code edit or release was performed. The approved scope remains single-workflow, same-machine handoff between two existing hosts. Full governance and architecture review are not yet recorded as passed.
