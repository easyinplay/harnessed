// Phase 3.1 Wave 1 T1.2 — current-workflow state machine schema (8th surface).
// Sister of `checkpoint.v1.ts`; workflow lifecycle stays 3-state while a
// checkpoint can additionally record a terminal failed outcome.
//
// Persisted to `.harnessed/current-workflow.json` and read by the state
// machine in `src/checkpoint/state.ts` (T1.3). D-02 KARPATHY 3-state lock
// (no xstate / robot3 — pure data with 3 transition functions).

import { type Static, Type } from '@sinclair/typebox'
import { SCHEMA_VERSIONS } from '../../types/schemaVersion.js'
// v16.0 Phase 66 T4 — the five named spawn failures are declared ONCE, in the
// module that classifies them. Sister precedent for this direction:
// src/checkpoint/completionClaim.ts imports isComplete from ../workflow/lib/.
// `spawnFailure.ts` has no imports of its own, so nothing is dragged in here.
import { SPAWN_FAILURES } from '../../workflow/lib/spawnFailure.js'

/** 3-state workflow lifecycle. Failed leaf outcomes live in checkpoint status
 *  and the sub-progress ledger, leaving this workflow recoverable. */
export const WorkflowStatus = Type.Union([
  Type.Literal('active'),
  Type.Literal('paused'),
  Type.Literal('complete'),
])

/** v5.0 Spec 1 (ADR-0033 D4) — handoff/existence evidence ref. `evidence:
 *  [{path, sha256}]` serves both the fail-closed existence guard (C) and
 *  cross-CC handoff sha256 drift detection (F). */
export const EvidenceRef = Type.Object(
  { path: Type.String({ minLength: 1 }), sha256: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
)

/** v5.0 Spec 1 (ADR-0033 D1) — per-sub progress ledger entry. Seeded upfront
 *  from the `gates` plan (fire→pending, skip→skipped+reason); flipped to
 *  done/failed by `checkpoint complete`/`fail`. */
export const SubProgressEntry = Type.Object(
  {
    // flattened sub name, e.g. "task-code".
    sub: Type.String({ minLength: 1 }),
    status: Type.Union([
      Type.Literal('pending'),
      Type.Literal('done'),
      Type.Literal('failed'),
      Type.Literal('skipped'),
      Type.Literal('rejected'),
    ]),
    gate_fired: Type.Boolean(),
    // skip reason (from gates plan skip[].reason).
    reason: Type.Optional(Type.String()),
    // D2 (eng-review) — three-state evidence posture, NOT a boolean:
    //   'verified'      — artifacts_expected declared AND all present (sha256 recorded)
    //   'none_declared' — leaf declares no artifacts_expected → guard N/A (NOT a pass)
    //   'overridden'    — --force used to bypass a missing-artifact block
    evidence_status: Type.Optional(
      Type.Union([
        Type.Literal('verified'),
        Type.Literal('none_declared'),
        Type.Literal('overridden'),
      ]),
    ),
    evidence: Type.Optional(Type.Array(EvidenceRef)),
    // G6 — failure counter; incremented only on each ->failed transition (drives
    // breakLoop detection). 'rejected' is terminal and does NOT increment it.
    fail_count: Type.Optional(Type.Integer({ minimum: 0 })),
    // Absent: legacy/manual; null: invalidated, awaiting a new dispatch.
    // The containing workflow and entry identify the run and sub.
    result_attempt: Type.Optional(
      Type.Union([
        Type.Null(),
        Type.Object(
          {
            id: Type.String({ pattern: '^[0-9a-f-]{36}$' }),
            owner: Type.String({ minLength: 1 }),
            number: Type.Integer({ minimum: 0 }),
            result_file: Type.String({ minLength: 1 }),
            git_head: Type.Union([
              Type.String({ pattern: '^[0-9a-f]{40}([0-9a-f]{24})?$' }),
              Type.Null(),
            ]),
            accepted_digest: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
          },
          { additionalProperties: false },
        ),
      ]),
    ),
    // 4.26.0 (A3 serial-order guard) — seeding-time serial/parallel semantics
    // carried over from the gates plan (fire[].mode/order). Optional: pre-4.26.0
    // envelopes lack them, and the guard no-ops on entries without `mode`
    // (back-compat fail-soft; comet 0.3.9 phase-skip lesson).
    mode: Type.Optional(Type.Union([Type.Literal('serial'), Type.Literal('parallel')])),
    order: Type.Optional(Type.Integer()),
    // Nested master replay identity. Additive-optional for old ledgers; new
    // expansions stamp every child so replay can prove the exact parent,
    // relative position, and child-plan length instead of matching a name prefix.
    nested_expansion: Type.Optional(
      Type.Object(
        {
          parent: Type.String({ minLength: 1 }),
          index: Type.Integer({ minimum: 0 }),
          length: Type.Integer({ minimum: 1 }),
          start: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false },
      ),
    ),
    // ── T2.7 (loop internalization) — three additive-optional fields that move the
    // completion GUARANTEE from the dead `harnessed run` path onto the ledger. Old
    // envelopes without them still Value.Check-pass → NO schemaVersion bump.
    //
    // completion_claim — verdict of the `<promise>COMPLETE</promise>` predicate
    //   (src/workflow/lib/ralphLoop.ts isComplete) at `checkpoint complete`.
    //   'not_provided' = the caller passed no claim, so the gate was unarmed.
    completion_claim: Type.Optional(
      Type.Union([
        Type.Literal('complete'),
        Type.Literal('incomplete'),
        Type.Literal('not_provided'),
      ]),
    ),
    // progress — no-progress damping state (src/checkpoint/progress.ts). `stale_count`
    //   is consecutive attempts with no improvement under `metric`; PLATEAU_THRESHOLD
    //   consecutive ones mean the loop is spinning in place.
    progress: Type.Optional(
      Type.Object(
        {
          metric: Type.Union([Type.Literal('failing_tests'), Type.Literal('evidence_digest')]),
          failing_tests: Type.Optional(Type.Integer({ minimum: 0 })),
          evidence_digest: Type.Optional(Type.String()),
          stale_count: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false },
      ),
    ),
    // attempt_budget — the sub's resolved `ralph_max_iterations` ceiling, persisted at
    //   the first failure so the PURE per-turn injector can compare it against
    //   fail_count without reading yaml (src/checkpoint/budget.ts resolves it).
    attempt_budget: Type.Optional(Type.Integer({ minimum: 1 })),
    // ── v16.0 Phase 66 T4 — WHICH of the five named spawn failures ended the last
    // attempt (src/workflow/lib/spawnFailure.ts). Before this the kind was flattened
    // into a message string at src/workflow/run.ts's catch and lost for good, so the
    // ledger recorded "failed" with no way to tell a wall-clock timeout (retryable)
    // from a sandbox refusal or a logged-out harness (both deterministic).
    //
    // Additive-optional, and strictly so: an attempt that never supplied a kind must
    // leave the key ABSENT, not null. 13 eval goldens compare the serialized ledger
    // verbatim, and both writers (markSub / annotateSpawnFailure) only assign when
    // the caller passed something. NO schemaVersion bump — old files Value.Check-pass.
    //
    // The enum, not a free string: an unrecognised kind is a wiring bug and should
    // fail the write, which is also what `checkpoint fail --failure` enforces at the
    // CLI boundary before anything is persisted.
    spawn_failure: Type.Optional(Type.Union(SPAWN_FAILURES.map((f) => Type.Literal(f)))),
    // Phase 92 — the sub was fired under a `mandatory: true` delegation clause
    // (the /task chain's RED step). Persisted at seed time from the gates plan
    // so checkpoint/prompt can enforce the mandatory evidence chain without
    // re-evaluating the gate. Additive-optional: legacy ledgers lack it and are
    // treated as non-mandatory (no backfill of old evidence requirements).
    mandatory: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export const HANDOFF_UUID_PATTERN =
  '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\\s\\S])'
export const HandoffHost = Type.Union([Type.Literal('claude'), Type.Literal('codex')])
export const HANDOFF_SESSION_ID_PATTERN = '^(?!(?:displaced|premigrate)-)[a-zA-Z0-9_-]+(?![\\s\\S])'

/** Current-workflow envelope — singleton state file pointing at the last
 *  checkpoint path. `last_checkpoint_path` is nullable on `activate()`
 *  before the first checkpoint write. */
export const CurrentWorkflowV1 = Type.Object(
  {
    schemaVersion: Type.Literal(SCHEMA_VERSIONS.currentWorkflow),
    phase: Type.String({ minLength: 1 }),
    status: WorkflowStatus,
    last_checkpoint_path: Type.Union([Type.String(), Type.Null()]),
    // ISO-8601 by convention (TypeBox `format` requires Ajv-style registry; shape-check only here, drift surfaces in state.ts writer).
    started_at: Type.String({ minLength: 1 }),
    paused_at: Type.Optional(Type.String({ minLength: 1 })),
    completed_at: Type.Optional(Type.String({ minLength: 1 })),
    // v5.0 Spec 1 (ADR-0033 D1/D3) — additive optional ledger (sole SoT; the
    // checkpoint envelope does NOT carry a copy). Old files without this field
    // still `Value.Check`-pass → no schema version bump; readers use `?? []`.
    sub_progress: Type.Optional(Type.Array(SubProgressEntry)),
    // Present from the first publication of an explicitly enrolled run.
    handoff_authority: Type.Optional(
      Type.Object(
        {
          run_id: Type.String({ pattern: HANDOFF_UUID_PATTERN }),
          host: HandoffHost,
          session_id: Type.String({ pattern: HANDOFF_SESSION_ID_PATTERN }),
          frozen: Type.Optional(
            Type.Object(
              {
                transfer_id: Type.String({ pattern: HANDOFF_UUID_PATTERN }),
                source_root: Type.String({ minLength: 1 }),
                target_host: HandoffHost,
                target_root: Type.String({ minLength: 1 }),
                repo_key: Type.String({ minLength: 1 }),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    // G1 — verification depth used during the verify phase ('light' | 'full').
    verify_mode: Type.Optional(Type.Union([Type.Literal('light'), Type.Literal('full')])),
    // G2 — when true the next-step contract reports NEXT:auto (skill auto-advances);
    // when false NEXT:manual (pause for the operator). Precedence env > this > default.
    auto_transition: Type.Optional(Type.Boolean()),
    // Last write to THIS slot (stamped by writeCurrentWorkflowUnlocked). The STALE
    // ledger breadcrumb used the mtime of the whole multi-repo workflows.json, which
    // any repo's write refreshes, so an abandoned ledger in one repo never aged
    // while another repo was active (external review L8). Additive-optional: old
    // records without it fall back to the file mtime.
    updated_at: Type.Optional(Type.String({ minLength: 1 })),
    // Phase 14 — compaction digest: cumulative summary of resolved sub-progress
    // entries evicted by `compact`. Additive-optional (NO schemaVersion bump; old
    // files without it still Value.Check-pass). Keeps a readable trace after
    // eviction. G6 invariant: entries with fail_count>0 are never evicted, so the
    // breakLoop signal is never summarized away.
    compacted_summary: Type.Optional(
      Type.Object(
        {
          evicted: Type.Integer({ minimum: 0 }),
          by_status: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
          last_at: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
    // Phase 22 — smart reminders. Additive-optional flags set by `checkpoint
    // complete` (allResolved) and read by the G4 inject twins (booleans only; the
    // bin computes neither git nor thresholds). Old files without them Value.Check-pass
    // → NO schemaVersion bump.
    //   ship_ready  — there are unshipped commits since the last vX.Y.Z tag (git-derived,
    //                 recomputed each completion; self-heals to false after a release).
    //   ship_commits — commit count since that tag (feeds the SHIP-READY hint text).
    //   retro_due   — phases_since_retro (store sidecar) has crossed the threshold;
    //                 cleared by `harnessed retro --done`.
    ship_ready: Type.Optional(Type.Boolean()),
    ship_commits: Type.Optional(Type.Integer({ minimum: 0 })),
    retro_due: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export type CurrentWorkflowV1Type = Static<typeof CurrentWorkflowV1>
export type SubProgressEntryType = Static<typeof SubProgressEntry>
export type EvidenceRefType = Static<typeof EvidenceRef>
