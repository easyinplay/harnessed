// `harnessed checkpoint` CLI — record workflow progress to the harnessed checkpoint
// store. CC main session calls this after each sub-workflow completes.
//
// Single `checkpoint <action> <sub>` command; action ∈ {start, complete, fail}.
// Reuses src/checkpoint/engineHook.ts (activatePhase / completePhase) — no direct
// filesystem or Date access here (sister: src/cli/resume.ts lazy-import pattern).
//
// v5.0 Spec 1 (ADR-0033 / STATE-MACHINE-CORE-DESIGN.md §8) — the checkpoint CLI is
// the sole write path for the sub-progress ledger (agents never touch state files
// directly). It wires:
//   start <master> --plan <json> → activate + seed ledger from the `gates` plan
//   complete <sub> [--force]     → fail-CLOSED evidence guard + ledger mark 'done'
//   fail <sub>                   → ledger mark 'failed'
//
// Semantics:
//   start <master> --plan <json> → activatePhase(master) + seedLedger(plan)
//                                  (D3: missing/empty --plan → empty ledger, no error)
//   complete <sub> [--force]     → checkArtifacts(sub) evidence guard:
//                                    missing && !force → exit 1 (fail-CLOSED), stay pending
//                                    missing && force  → markSub done, evidence_status 'overridden'
//                                    verified          → markSub done, evidence + 'verified'
//                                    none_declared     → markSub done, 'none_declared'
//                                  + completePhase(complete) terminal checkpoint, exit 0
//   fail <sub> [--summary]       → markSub failed + completePhase w/ FAILED: prefix, exit 1.
//
// Phase 86 — `complete <sub> --wait <seconds> --result-file <path>` adds a
// BOUNDED wait on the result artifact. The completion signal is the artifact the
// sub was told to write, not the chat notification: under claude-code's
// agent-teams mode a re-parented teammate's completion message never reaches the
// orchestrator (open-gsd/gsd-core#1355). The wait polls the file with the SAME
// predicate the promise gate uses (`verifyCompletionClaim` → `isComplete`), so it
// adds no new notion of "done" — it only bounds HOW LONG the orchestrator waits.
// A timeout fails closed (exit 1, ledger stays pending) and lands in the SAME
// blocking list, so `--force` keeps ONE meaning: an audited override.
//
// 4.31.0 (eval Slice A wave 0) — the action bodies for start/complete/fail are
// extracted into exported runCheckpointStart/Complete/Fail(sub, opts, deps)
// orchestration functions (behavior-preserving; deps = platform/runDeps.ts seam,
// production default = process/console). The commander action is a thin shell.
// The eval runner drives these exports so trap scenarios exercise the REAL
// guard orchestration (serial-order guard, evidence three-state, GateGuard
// pre-check), not a reimplementation.

import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { Command } from 'commander'
import type { AdoptRefusal, AdoptSuccess } from '../checkpoint/adoptSlot.js'
import { type ClaimInput, verifyCompletionClaim } from '../checkpoint/completionClaim.js'
import type { CurrentWorkflowV1Type } from '../checkpoint/schema/currentWorkflow.v1.js'
import { mandatoryRedEntry, TDD_DELIVER_SUB, TDD_GREEN_SUB } from '../checkpoint/tddMandatory.js'
import { checkPathSafe, checkSafeSegment } from '../manifest/lib/path-guard.js'
import {
  HOST_IDS,
  type HostResolutionReason,
  type HostResolutionSkip,
} from '../platform/platform.js'
import { defaultRunDeps, type RunDeps } from '../platform/runDeps.js'
import {
  isManagedResultPath,
  matchesResultBaseline,
  resultAttemptOwner,
} from './lib/resultArtifact.js'

// `adopt` (Phase 67 T6) is the one action with no `<sub>` positional — it acts on
// THIS repo's slot, not on a named sub-workflow.
const ACTIONS = ['start', 'complete', 'fail', 'reopen', 'intent', 'adopt', 'handoff'] as const
type Action = (typeof ACTIONS)[number]

function isAction(a: string): a is Action {
  return (ACTIONS as readonly string[]).includes(a)
}

/** Mark a sub in the ledger ONLY when it was seeded. `markSub` throws when the
 *  sub is absent (D3 empty-ledger / no `--plan`); here we degrade to a no-op so a
 *  completion/fail with an unseeded ledger still records its checkpoint envelope.
 *  The ledger is an additive overlay, never a hard gate on the checkpoint write. */
function markIfSeeded(
  entries: import('../checkpoint/schema/currentWorkflow.v1.js').SubProgressEntryType[],
  sub: string,
  status: import('../checkpoint/ledger.js').SubStatus,
  opts?: import('../checkpoint/ledger.js').MarkSubOpts,
): import('../checkpoint/schema/currentWorkflow.v1.js').SubProgressEntryType[] {
  return entries.some((e) => e.sub === sub) ? markSubImpl(entries, sub, status, opts) : entries
}

// markSub is loaded lazily at the module top once (pure fn, no I/O) so markIfSeeded
// can call it synchronously inside the mutateSubProgress closure.
import { findSerialBlockers, markSub as markSubImpl } from '../checkpoint/ledger.js'

/** Parse the `--plan` gates JSON. Returns null on missing/empty/invalid input so
 *  the caller can degrade to an empty ledger (D3) instead of throwing.
 *
 *  Phase 86 — exported so the plan-parsing contract is directly pinnable: the
 *  gates plan carries the team-capability / transport fields (teams_active,
 *  transport, result_contract, bounded_wait) and `--plan` must carry them
 *  through instead of dropping or rejecting them. */
export async function parsePlan(
  raw: string | undefined,
): Promise<import('../checkpoint/ledger.js').GatesPlan | null> {
  if (!raw || raw.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  // Minimal shape guard — `fire`/`skip` arrays. seedLedger tolerates absent arrays
  // via the local interface defaults, but we normalize here for safety.
  // P1-1 — explicit pick of the known GatesPlan keys ONLY. The `--plan` JSON is
  // untrusted CLI input; spreading `...(parsed as object)` would carry arbitrary
  // attacker-controlled keys (proto/injection surface) into the persisted ledger.
  const p = parsed as {
    master?: unknown
    fire?: unknown
    skip?: unknown
    parallelism?: unknown
  }
  if (!Array.isArray(p.fire) && !Array.isArray(p.skip)) return null
  const plan: import('../checkpoint/ledger.js').GatesPlan = {
    fire: Array.isArray(p.fire)
      ? (p.fire as import('../checkpoint/ledger.js').GatesPlan['fire'])
      : [],
    skip: Array.isArray(p.skip)
      ? (p.skip as import('../checkpoint/ledger.js').GatesPlan['skip'])
      : [],
  }
  if (typeof p.master === 'string') plan.master = p.master
  if (p.parallelism && typeof p.parallelism === 'object' && !Array.isArray(p.parallelism)) {
    // P1-1 (same discipline as the top level): the `--plan` JSON is untrusted
    // CLI input — pick the KNOWN parallelism keys only, never spread the object.
    const par = p.parallelism as Record<string, unknown>
    const parallelism: NonNullable<import('../checkpoint/ledger.js').GatesPlan['parallelism']> = {
      escalate_to_teams: typeof par.escalate_to_teams === 'boolean' ? par.escalate_to_teams : false,
      reason: typeof par.reason === 'string' ? par.reason : null,
    }
    // Phase 86 — team capability + transport contract.
    if (typeof par.teams_active === 'boolean') parallelism.teams_active = par.teams_active
    if (par.transport === 'subagent' || par.transport === 'teammate') {
      parallelism.transport = par.transport
    }
    if (par.result_contract === 'result-file') parallelism.result_contract = par.result_contract
    if (typeof par.bounded_wait === 'boolean') parallelism.bounded_wait = par.bounded_wait
    plan.parallelism = parallelism
  }
  return plan
}

// 4.22.0 T6 — absorb a pending intent when ITS OWN sub completes/fails (the
// leaf-intent lifecycle; master intents are absorbed by `checkpoint start`).
// Name-matched: completing a DIFFERENT sub leaves the intent (and its per-turn
// nag) alive. Fail-soft — intent bookkeeping must never break a checkpoint.
async function absorbIntentFor(sub: string): Promise<void> {
  try {
    const { mutateStore } = await import('../checkpoint/state.js')
    const { activeKey, repoKey } = await import('../checkpoint/workflowStore.js')
    await mutateStore((store) => {
      if (!store.intents) return store
      const intents = { ...store.intents }
      for (const k of [activeKey(), repoKey()]) {
        if (intents[k]?.master === sub) delete intents[k]
      }
      return { ...store, intents }
    })
  } catch {
    // fail-soft
  }
}

function sameWorkflowRun(before: CurrentWorkflowV1Type | null, current: CurrentWorkflowV1Type) {
  return (
    before !== null && before.started_at === current.started_at && before.phase === current.phase
  )
}

/** Fail-closed enforcement half of the serial-order guard: false = blocked
 *  (message printed, caller exits 1); true = proceed (--force prints an explicit
 *  override note — the jump is deliberate and on the record). */
function enforceSerialOrder(
  action: 'complete' | 'fail',
  sub: string,
  blockers: string[],
  force: boolean | undefined,
  deps: RunDeps = defaultRunDeps,
): boolean {
  if (blockers.length === 0) return true
  if (!force) {
    deps.error(
      `[harnessed] checkpoint ${action} BLOCKED: ${sub} — ${blockers.length} earlier serial-sequence sub(s) still pending (serial-order guard, fail-closed):`,
    )
    for (const b of blockers) deps.error(`  - ${b} (complete or fail it first)`)
    deps.error('  (re-run with --force to jump the sequence deliberately)')
    return false
  }
  deps.warn(
    `[harnessed] serial-order guard overridden (--force): ${action} ${sub} ahead of pending sub(s) ${blockers.join(', ')}`,
  )
  return true
}

export interface CheckpointStartOpts {
  summary?: string
  plan?: string
  handoffReady?: boolean
}

export interface CheckpointCompleteOpts {
  summary?: string
  force?: boolean
  tokens?: string
  /** T2.7 D-1 — the subagent's final output (raw text or SDK result envelope JSON),
   *  checked against the `<promise>COMPLETE</promise>` predicate. */
  result?: string
  /** Same, read from a file — the quoting-safe channel on Windows. */
  resultFile?: string
  /** Phase 86 — bounded wait (seconds) for `resultFile` to carry the completion
   *  marker. 0 = no wait (the pre-Phase-86 behaviour). */
  wait?: number
  /** Test seam for the wait poll interval. Production: {@link RESULT_WAIT_POLL_MS}. */
  waitPollMs?: number
}

/** Phase 86 — upper bound for `--wait`. The wait is a LIVENESS guard, not a
 *  budget: a sub that has not signalled completion after ten minutes is not
 *  slow, it is stuck, and the orchestrator must fail closed instead of hanging. */
const RESULT_WAIT_MAX_SECONDS = 600

/** Poll interval for the bounded wait. 2s: fast enough to feel immediate, slow
 *  enough that a ten-minute wait does not spin the CPU. */
const RESULT_WAIT_POLL_MS = 2000

/**
 * Parse the `--wait` value: an integer number of seconds in [0, 600].
 *
 * Returns null for anything else (non-integer, negative, above the cap) so the
 * caller can refuse it as a PARAMETER error instead of silently clamping a typo
 * into a ten-minute hang.
 */
export function parseWaitSeconds(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const seconds = Number(trimmed)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > RESULT_WAIT_MAX_SECONDS) return null
  return seconds
}

/** Sleep helper for the bounded wait. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Phase 86 — bounded wait for the result artifact to carry the completion marker.
 *
 * The SUCCESS PREDICATE is the existing one (`verifyCompletionClaim` → `isComplete`):
 * a verbatim `<promise>COMPLETE</promise>` OR a structured COMPLETE status. The wait
 * introduces no new notion of "done" — it only bounds HOW LONG the orchestrator
 * waits for that verdict to appear in the file.
 *
 * Tolerates a file that does not exist yet AND a file that is still being written:
 * both read as "no marker yet" and keep the wait alive.

 * Returns the same snapshot used to decide readiness, or the last one on timeout.
 */
async function waitForResultClaim(input: ClaimInput, seconds: number, pollMs: number) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const claim = await verifyCompletionClaim(input)
    const ready = claim.verdict === 'complete' && (!input.attemptId || !!claim.attemptDigest)
    const remaining = deadline - Date.now()
    if (ready || remaining <= 0) return { claim, ready }
    await sleep(Math.min(pollMs, remaining))
  }
}

/** 4.38.0 — `checkpoint reopen`. `reason` is required by the CLI, not optional
 *  here only because commander hands the whole option bag over untyped. */
export interface CheckpointReopenOpts {
  reason?: string
}

export interface CheckpointFailOpts {
  summary?: string
  force?: boolean
  /** T2.7 D-3 — failing-test count for this attempt; the preferred progress metric. */
  failingTests?: string
  /** v16.0 Phase 66 T4 — which of the five named spawn failures ended the attempt
   *  (src/workflow/lib/spawnFailure.ts SPAWN_FAILURES). Typed as a plain string
   *  because commander hands raw CLI text over; validated before any write. */
  failure?: string
}

/** `checkpoint start <master> [--plan <json>]` orchestration body (extracted
 *  4.31.0 wave 0 — behavior-preserving; always terminates via deps.exit). */
export async function runCheckpointStart(
  sub: string,
  opts: CheckpointStartOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  if (opts.handoffReady) {
    try {
      checkSafeSegment(sub)
      const { seedLedger, taskPlanViolations } = await import('../checkpoint/ledger.js')
      const plan = await parsePlan(opts.plan).catch(() => null)
      if (!plan || (plan.master !== undefined && plan.master !== sub)) {
        throw new Error('--handoff-ready requires a valid --plan for this master')
      }
      let ledger: ReturnType<typeof seedLedger>
      try {
        ledger = seedLedger(plan)
        for (const entry of ledger) checkSafeSegment(entry.sub)
      } catch {
        throw new Error('--handoff-ready requires a valid --plan ledger')
      }
      // Phase 92 — same structural validation as the normal/nested paths: a
      // /task plan that misses the mandatory entry's marker, misorders the RED
      // step after implementation, or drops task-code entirely is not what the
      // planner emits. Reject before the enrollment write.
      const handoffPlanViolations = taskPlanViolations(plan, sub)
      if (handoffPlanViolations.length > 0) {
        throw new Error(
          `--handoff-ready --plan is not a consistent generated /task plan: ${handoffPlanViolations.join('; ')}`,
        )
      }
      const { enrollHandoffRun } = await import('../checkpoint/state.js')
      const path = await enrollHandoffRun(sub, ledger)
      deps.log(`[harnessed] checkpoint started: ${sub} → ${path}`)
    } catch (error) {
      deps.error(
        `[harnessed] checkpoint start refused: ${error instanceof Error ? error.message : String(error)}`,
      )
      deps.exit(1)
      return
    }
    deps.exit(0)
    return
  }
  const { readCurrentWorkflow } = await import('../checkpoint/state.js')
  if ((await readCurrentWorkflow(true))?.handoff_authority) {
    throw new Error('cannot replace a --handoff-ready workflow run')
  }
  const { activatePhase } = await import('../checkpoint/engineHook.js')
  // 4.22.1 — step-0 skeleton nudge (dogfood: the model skipped the /auto
  // step-0 skeleton; the complete-side planning-sync gate blocked correctly
  // but LATE). Warn at start time on stderr (stdout stays clean for JSON
  // consumers); fail-soft; silent for non-GSD users (no .planning/ at all).
  try {
    const { stat: statFs } = await import('node:fs/promises')
    const { resolve: resolvePath } = await import('node:path')
    const planningDir = resolvePath(process.cwd(), '.planning')
    const hasPlanning = await statFs(planningDir)
      .then((s) => s.isDirectory())
      .catch(() => false)
    if (hasPlanning) {
      const missing: string[] = []
      for (const f of ['STATE.md', 'ROADMAP.md']) {
        const ok = await statFs(resolvePath(planningDir, f))
          .then((s) => s.isFile())
          .catch(() => false)
        if (!ok) missing.push(`.planning/${f}`)
      }
      if (missing.length > 0) {
        deps.error(
          `⚠️ [harnessed] step 0 skeleton missing (${missing.join(', ')}) — the ` +
            `evidence guard's planning-sync gate will block \`checkpoint complete\`. ` +
            `Create the skeleton first (see the /auto SKILL step 0).`,
        )
      }
    }
  } catch {
    // fail-soft — the nudge must never break start.
  }
  // 4.22.1 T2b — dual-guard conflict pre-check (dogfood: ECC GateGuard's
  // filename policy blocks the evidence-guard contract names; the main
  // session can fact-retry past it, SUBAGENTS cannot → renamed artifacts →
  // every complete fail-closed blocks; verify's five *-report.md recur it).
  // 4.23.0 (T8) — variant-aware by CAPABILITY: a current ecc (its hook
  // honors GATEGUARD_EXEMPT_GLOBS) gets the consented env auto-fix
  // (confirm default YES per D1; refusal prints the loud D3 block;
  // non-TTY prints preview + the manual command, never mutates);
  // already-exempt stays silent; legacy ecc → the generic warn with the
  // upgrade-first advice. Module exports are passed into the flow's deps
  // so tests can factory-mock them (same seam as 4.22.2's findYml).
  // All stderr, all fail-soft; detection SoT = check-guard-conflict.ts.
  try {
    const { detectGateGuardActive, GUARD_CONFLICT_ADVICE } = await import(
      './lib/check-guard-conflict.js'
    )
    const det = await detectGateGuardActive()
    if (det.active) {
      const ge = await import('./lib/guard-exemption.js')
      const isTty = process.stdin.isTTY === true && process.stdout.isTTY === true
      const { withWorkflowEffects } = await import('../checkpoint/state.js')
      const flowResult = await ge.runExemptionFlow({
        probe: () => ge.probeExemptCapability(),
        readEnvValue: () => ge.readCurrentEnvValue(),
        merge: (value) => withWorkflowEffects(() => ge.applyEnvExemption(value)),
        print: (line) => deps.error(line),
        ...(isTty
          ? {
              confirm: async () => {
                const p = await import('@clack/prompts')
                const ans = await p.confirm({
                  message:
                    'Apply the GateGuard exemption now? (persists GATEGUARD_EXEMPT_GLOBS=".planning/**" into settings env — backed up first)',
                  initialValue: true, // D1 — default YES
                })
                return !p.isCancel(ans) && ans === true
              },
            }
          : {}),
      })
      if (flowResult === 'not-capable') {
        deps.error(
          `⚠️ [harnessed] ECC GateGuard appears active (via ${det.source}) — its ` +
            `filename policy (report/findings/summary/analysis) collides with the ` +
            `evidence-guard artifact names (findings.md, *-report.md); subagent Writes ` +
            `have no fact-retry channel and \`checkpoint complete\` will block. ` +
            GUARD_CONFLICT_ADVICE,
        )
      }
    }
  } catch {
    // fail-soft — the pre-check must never break start.
  }
  const plan = await parsePlan(opts.plan)
  // Phase 92 — direct seeding and nested expansion both require a complete
  // /task plan before writing the ledger. Other masters may omit the plan.
  if (!plan && sub === 'task') {
    deps.error(
      '[harnessed] checkpoint start refused: task requires a valid --plan from `harnessed gates task`',
    )
    deps.exit(1)
    return
  }
  if (plan) {
    const { taskPlanViolations } = await import('../checkpoint/ledger.js')
    const violations = taskPlanViolations(plan, sub)
    if (violations.length > 0) {
      deps.error(
        `[harnessed] checkpoint start refused: the --plan is not a consistent generated /task plan — re-generate it with \`harnessed gates ${sub}\`:`,
      )
      for (const v of violations) deps.error(`  - ${v}`)
      deps.exit(1)
      return
    }
  }
  let checkpointPath: string | undefined
  let nestedMaster = false

  if (plan) {
    const { expandNestedMaster } = await import('../checkpoint/ledger.js')
    const { mutateWorkflow } = await import('../checkpoint/state.js')
    await mutateWorkflow((workflow) => {
      if (workflow.phase === sub) return workflow
      const expanded = expandNestedMaster(workflow.sub_progress ?? [], sub, plan)
      if (!expanded.matched) return workflow
      nestedMaster = true
      checkpointPath = workflow.last_checkpoint_path ?? `[root workflow ${workflow.phase}]`
      return expanded.entries === workflow.sub_progress
        ? workflow
        : { ...workflow, sub_progress: expanded.entries }
    })
  }

  if (!nestedMaster) {
    const activated = await activatePhase(sub)
    checkpointPath = activated.checkpointPath
    // D3 graceful degrade for other masters — without a valid plan, leave an
    // empty ledger. Task already requires a valid plan above.
    if (plan) {
      const { seedLedger } = await import('../checkpoint/ledger.js')
      const { mutateSubProgress } = await import('../checkpoint/state.js')
      await mutateSubProgress(() => seedLedger(plan))
    }
  }
  // 4.22.0 — absorb this session's pending intent: start IS the engagement
  // the intent was waiting for, so the per-turn nag stops here. Fail-soft
  // (an intent-clear problem must never break start).
  try {
    const { mutateStore } = await import('../checkpoint/state.js')
    const { activeKey, repoKey } = await import('../checkpoint/workflowStore.js')
    await mutateStore((store) => {
      if (!store.intents) return store
      const intents = { ...store.intents }
      delete intents[activeKey()]
      delete intents[repoKey()]
      return { ...store, intents }
    })
  } catch {
    // fail-soft
  }
  deps.log(`[harnessed] checkpoint started: ${sub} → ${checkpointPath}`)
  deps.exit(0)
  return
}

/** `checkpoint complete <sub> [--force] [--tokens <n>]` orchestration body
 *  (extracted 4.31.0 wave 0 — behavior-preserving; always terminates via
 *  deps.exit). */
export async function runCheckpointComplete(
  sub: string,
  opts: CheckpointCompleteOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  const { completePhase } = await import('../checkpoint/engineHook.js')
  // 4.26.0 (A3) — serial-order guard BEFORE the evidence guard: jumping a
  // pending serial predecessor is a transition violation regardless of
  // whatever artifacts this sub can show.
  const { readCurrentWorkflow, mutateWorkflow } = await import('../checkpoint/state.js')
  let before: CurrentWorkflowV1Type | null
  try {
    before = await readCurrentWorkflow(true)
  } catch (e) {
    deps.error(
      `[harnessed] checkpoint complete BLOCKED: could not read ledger: ${(e as Error).message}`,
    )
    deps.exit(1)
    return
  }
  const preLedger = before?.sub_progress ?? []
  const entry = preLedger.find((e) => e.sub === sub)
  const attempt = entry?.result_attempt
  const rejectResult = (reason: string) => {
    const dispatchHint = attempt
      ? ` (current dispatch: attempt ${attempt.id} → ${attempt.result_file})`
      : ''
    deps.error(`[harnessed] checkpoint complete BLOCKED: ${sub}: ${reason}${dispatchHint}`)
    deps.exit(1)
  }
  const waitSeconds = opts.wait ?? 0
  if (waitSeconds > 0 && !opts.resultFile) {
    deps.error('[harnessed] checkpoint complete: --wait 必须搭配 --result-file')
    deps.exit(2)
    return
  }
  if (
    attempt === null ||
    (before?.handoff_authority && !attempt) ||
    (!attempt &&
      ((entry?.fail_count ?? 0) > 0 ||
        (opts.resultFile && isManagedResultPath(opts.resultFile)))) ||
    (attempt &&
      (attempt.owner !== resultAttemptOwner() ||
        attempt.number !== (entry?.fail_count ?? 0) ||
        !opts.resultFile ||
        resolve(opts.resultFile) !== attempt.result_file))
  ) {
    rejectResult(
      entry?.status === 'done'
        ? 'subtask is already complete; reopen it before dispatching new work'
        : 'result does not belong to the current dispatch; rerun harnessed prompt and use its --result-file',
    )
    return
  }
  if (!enforceSerialOrder('complete', sub, findSerialBlockers(preLedger, sub), opts.force, deps)) {
    deps.exit(1)
    return
  }
  // ── Phase 86 — bounded wait on the result artifact. The completion signal is
  // the FILE, not a notification: under agent-teams a re-parented teammate's
  // completion message never reaches the orchestrator (open-gsd/gsd-core#1355),
  // so the orchestrator polls the artifact the sub was told to write.
  //
  // Placed AFTER the serial-order guard (a transition violation is a violation
  // whatever the sub produced) and BEFORE the evidence guards, and it WEAKENS
  // none of them: the promise verdict is still enforced below, on the very same
  // predicate the poll used. ──
  const claimInput: ClaimInput = {
    ...(opts.result !== undefined ? { result: opts.result } : {}),
    ...(opts.resultFile !== undefined ? { resultFile: opts.resultFile } : {}),
    ...(attempt ? { attemptId: attempt.id } : {}),
  }
  let waitTimeoutMessage: string | undefined
  let claim: Awaited<ReturnType<typeof verifyCompletionClaim>>
  if (waitSeconds > 0 && opts.resultFile) {
    const resultFile = opts.resultFile
    const pollMs = opts.waitPollMs ?? RESULT_WAIT_POLL_MS
    deps.log(
      `[harnessed] 等待 ${waitSeconds}s 内 ${resultFile} 携带完成标记（每 ${pollMs}ms 轮询一次）`,
    )
    const waited = await waitForResultClaim(claimInput, waitSeconds, pollMs)
    claim = waited.claim
    if (waited.ready) {
      deps.log(`[harnessed] 结果文件已就绪: ${resultFile}`)
    } else {
      waitTimeoutMessage = `result-wait-timeout: 等待 ${waitSeconds}s 后 ${resultFile} 仍未携带完成标记（既没有 verbatim <promise>COMPLETE</promise>，也没有结构化 COMPLETE 状态）`
    }
  } else {
    claim = await verifyCompletionClaim(claimInput)
  }
  if (attempt ? !claim.attemptDigest : claim.hasAttemptLine) {
    rejectResult(
      waitTimeoutMessage ??
        'result is missing the current dispatch identity or belongs to a different dispatch',
    )
    return
  }
  const { checkArtifacts } = await import('../checkpoint/evidence.js')
  // B1 (v4.19.0): workflows/ 是运行时资产 — 经 assetsRoot seam(npm/dev 下
  // === packageRoot,compiled 下指向解包目录)。
  const { getAssetsRoot } = await import('../platform/assetsRoot.js')

  // Freshness anchor: a declared artifact must have been written for THIS run.
  // The workflow's started_at is the anchor (same contract as the mandatory
  // chain's red-evidence-stale); a same-named file left by an earlier run or
  // task resolves as found but lands in `stale` and joins the blockers below.
  const result = await checkArtifacts(
    sub,
    getAssetsRoot(),
    before?.started_at ? { notBefore: before.started_at } : {},
  )
  const { checkPlanningSync } = await import('../checkpoint/evidence.js')
  const syncResult = await checkPlanningSync(process.cwd(), null)
  // Phase 91 — standalone-research exemption (release blocker). The planning-sync
  // gate enforces the GSD doc-sync discipline on MANAGED work. A research
  // completion with no harnessed workflow state at all (before === null) is
  // unattributed — there is no GSD run for it to sync — so a `.planning/`
  // presence (often created by the research sub itself under the old checklist
  // wording, or by an unrelated planning-with-files triple) must not block it.
  // Anything attributed keeps the original fail-closed check: research seeded
  // in a ledger as a sub, research started as its own master, or any other live
  // workflow owning this session. Narrow by contract — the sub must be exactly
  // 'research'; no global relaxation, and no empty STATE.md is ever created.
  const syncMissing = sub === 'research' && before === null ? [] : syncResult.missing

  // ── T2.7 D-4 — BOUNDARY for the tdd-evidence.md done-criterion. Existence alone is
  // gameable (empty file / boilerplate / a plausible red→green record written while
  // the tests were deleted). Runs only when the sub actually declares that artifact
  // AND it resolved, keyed off the resolved artifact NAME rather than a hardcoded sub
  // (data-driven: any leaf declaring it inherits the boundary). All git-derived checks
  // are fail-open; heuristic findings warn and never block (ECC delivery-gate:28). ──
  const boundaryBlocks: string[] = []
  try {
    const { checkTddBoundary, isTddEvidencePath } = await import('../checkpoint/tddBoundary.js')
    const { isMandatoryRedCompletion } = await import('../checkpoint/tddMandatory.js')
    // Phase 92 — at the mandatory RED acceptance point the evidence is red-only
    // BY DESIGN: the green side does not exist yet, and the strict chain
    // evaluation below owns the red-side demand. The legacy boundary's
    // evidence-one-sided block encodes the pre-Phase-92 full-cycle contract
    // (one leaf, both sides), so it is suppressed for exactly this completion
    // — and nothing else is: evidence-empty, test-file-deleted and
    // assertions-weakened all still run, and a non-mandatory completion with
    // the same red-only file still blocks one-sided.
    const redOnlyMode = isMandatoryRedCompletion(preLedger, sub)
    const evidenceArtifact = result.found.find((f) => isTddEvidencePath(f.path))
    if (evidenceArtifact) {
      for (const f of await checkTddBoundary(process.cwd(), evidenceArtifact.path)) {
        if (redOnlyMode && f.id === 'evidence-one-sided') continue
        if (f.kind === 'block') boundaryBlocks.push(`boundary(${f.id}): ${f.message}`)
        else deps.warn(`⚠️ [harnessed] boundary warning (${f.id}): ${f.message}`)
      }
    }
  } catch {
    // fail-open — a boundary fault must never block a legitimate completion.
  }

  // ── Phase 92 — mandatory TDD evidence chain. When the ledger carries the
  // mandatory marker (seeded from a gates plan whose mandatory clause fired),
  // completing the RED step demands strict red evidence (SKIPPED never counts)
  // and completing the GREEN step demands an accepted RED plus the updated
  // red→green chain record. These blocks are NOT bypassable by --force: the plan
  // excludes forced overrides from mandatory evidence by definition, so the
  // escape for a misclassified task is `checkpoint fail` + re-planning with
  // corrected facts — never an audited bypass. Evaluation faults fail CLOSED
  // (a mandatory check that cannot run is a check that did not pass). ──
  const mandatoryBlocks: string[] = []
  try {
    const tm = await import('../checkpoint/tddMandatory.js')
    const { isTddEvidencePath: isTddEvidence } = await import('../checkpoint/tddBoundary.js')
    if (tm.isMandatoryRedCompletion(preLedger, sub)) {
      const evidenceArtifact = result.found.find((f) => isTddEvidence(f.path))
      if (!evidenceArtifact) {
        mandatoryBlocks.push(
          'mandatory RED evidence missing: no tdd-evidence.md among the resolved artifacts',
        )
      } else {
        for (const f of await tm.evaluateMandatoryRedEvidence(evidenceArtifact.path, {
          ...(before?.started_at ? { notBefore: before.started_at } : {}),
        })) {
          if (f.kind === 'block') mandatoryBlocks.push(`mandatory-red(${f.id}): ${f.message}`)
          else deps.warn(`⚠️ [harnessed] mandatory RED warning (${f.id}): ${f.message}`)
        }
      }
    } else if (tm.isMandatoryGreenCompletion(preLedger, sub)) {
      const redEntry = tm.mandatoryRedEntry(preLedger)
      for (const v of tm.verifyAcceptedRed(redEntry)) {
        mandatoryBlocks.push(`mandatory-green(red-not-accepted): ${v}`)
      }
      const redRef = tm.tddEvidenceRef(redEntry?.evidence)
      if (!redRef) {
        mandatoryBlocks.push(
          'mandatory-green(no-red-ref): the accepted RED step recorded no tdd-evidence.md ref — the chain has nothing to bind the green record to',
        )
      } else {
        for (const f of await tm.evaluateMandatoryGreenEvidence(redRef)) {
          if (f.kind === 'block') mandatoryBlocks.push(`mandatory-green(${f.id}): ${f.message}`)
          else deps.warn(`⚠️ [harnessed] mandatory GREEN warning (${f.id}): ${f.message}`)
        }
      }
    } else if (tm.isMandatoryDeliverCompletion(preLedger, sub)) {
      // The delivery invariant: the chain may not close before a verified GREEN
      // from the required implementation step. Ledger-scoped only — the strict
      // GREEN content and chain binding were enforced at task-code completion,
      // so no file is re-read here. Non-bypassable like the rest of the chain:
      // --force cannot override it even though it CAN jump the serial-order
      // guard, and the workflow remaining uncloseable is the designed outcome
      // of a chain the user chose to break (the escape is fail + re-plan).
      for (const v of tm.verifyAcceptedGreen(preLedger)) {
        mandatoryBlocks.push(`mandatory-deliver(green-not-verified): ${v}`)
      }
    }
  } catch (e) {
    mandatoryBlocks.push(
      `mandatory-tdd-evaluation-failed: ${(e as Error).message} — a mandatory check that cannot run is a check that did not pass`,
    )
  }
  if (mandatoryBlocks.length > 0) {
    deps.error(
      `[harnessed] checkpoint complete BLOCKED: ${sub} — ${mandatoryBlocks.length} mandatory TDD violation(s) (--force CANNOT override these; if the task is genuinely not TDD-mandatory, run \`checkpoint fail\` and re-plan with corrected facts):`,
    )
    for (const m of mandatoryBlocks) deps.error(`  - ${m}`)
    deps.exit(1)
    return
  }

  // ── T2.7 D-1 — the completion promise, verified on the LIVE path. `isComplete` is
  // reused verbatim from src/workflow/lib/ralphLoop.ts (its only prior consumer was
  // `harnessed run`, which every SKILL forbids). Supplied-and-failing is fail-closed;
  // NOT supplied is an advisory warning, because callers predating the flag must keep
  // working and because the promise is structurally a self-report (ECC
  // gan-style-harness:15-17) — it is one check among four, not the guarantee. ──
  const claimBlocks =
    claim.verdict === 'incomplete'
      ? [
          `completion promise not met (${claim.source}): the subagent output carries no verbatim <promise>COMPLETE</promise> and no structured COMPLETE status on a successful run`,
        ]
      : []
  if (claim.verdict === 'not_provided') {
    deps.warn(
      `⚠️ [harnessed] completion promise unverified for ${sub} — no --result/--result-file supplied, so the promise gate is unarmed for this completion (artifact + boundary gates still applied).`,
    )
  }

  // Fail-CLOSED (ADR-0033 D2 + Phase 12 G2): merge artifact missing set with
  // planning sync missing set. Any missing item blocks completion unless --force.
  // T2.7 extends the same blocker set with the boundary and promise findings so
  // `--force` keeps ONE meaning: an audited override recorded as `overridden`.
  // The ledger entry stays 'pending'; no done flip; exit 1.
  // Phase 86 — the wait timeout joins the blocker set as its OWN item: it is a
  // distinct failure (no signal arrived) from the promise verdict (the signal
  // that did arrive failed the predicate), and both must land in the same
  // fail-closed list so `--force` keeps ONE meaning — an audited override.
  const waitBlocks = waitTimeoutMessage !== undefined ? [waitTimeoutMessage] : []
  // Stale artifacts join the same fail-closed blocker set: the file exists, so
  // it is not in `missing` — but it predates the workflow start, so it is not
  // THIS run's evidence either. `--force` keeps ONE meaning (audited override).
  const staleBlocks = (result.stale ?? []).map(
    (p) =>
      `stale artifact: ${p} predates the workflow start (${before?.started_at ?? 'unknown'}) — ` +
      "a same-named file from an earlier run or task does not count as this sub's evidence; write it for THIS run",
  )
  const allMissing = [
    ...result.missing,
    ...syncMissing,
    ...staleBlocks,
    ...boundaryBlocks,
    ...claimBlocks,
    ...waitBlocks,
  ]
  if (waitTimeoutMessage !== undefined && opts.force) {
    deps.warn(
      `[harnessed] checkpoint complete ${waitTimeoutMessage}（--force: 已记为 audited override）`,
    )
  }
  if (allMissing.length > 0 && !opts.force && !(attempt && entry?.status === 'done')) {
    deps.error(
      `[harnessed] checkpoint complete BLOCKED: ${sub} — ${allMissing.length} item(s) missing (evidence guard + .planning/ sync, fail-closed):`,
    )
    for (const m of allMissing) deps.error(`  - ${m}`)
    deps.error('  (re-run with --force to override and record evidence_status=overridden)')
    deps.exit(1)
    return
  }

  // Resolve the three-state evidence posture for the ledger mark, then do a
  // SINGLE mark. D3: if the ledger was never seeded (empty/absent --plan at
  // start), the sub is not present → `markIfSeeded` no-ops (the checkpoint
  // envelope below is the baseline; the ledger is an additive overlay, never
  // a hard gate). P1-5 — `evidenceStatus` captures the ACTUAL posture written
  // (not `result.status`, which would print 'missing' on a --force override
  // and hide the override).
  //   missing && force → 'overridden' (record present artifacts as evidence)
  //   verified         → 'verified'   (record found artifacts as evidence)
  //   none_declared    → 'none_declared' (guard had nothing to check; NOT a pass)
  let evidenceStatus: 'overridden' | 'verified' | 'none_declared'
  if (allMissing.length > 0 && opts.force) evidenceStatus = 'overridden'
  else if (result.status === 'verified') evidenceStatus = 'verified'
  else evidenceStatus = 'none_declared'

  // none_declared records no evidence refs (nothing was checked); the other
  // two postures attach the present artifacts as evidence.
  // T2.7 — the promise verdict rides along on the same single mark, so the ledger
  // (not just a log line) records whether the gate was armed, passed, or overridden.
  const markOpts =
    evidenceStatus === 'none_declared'
      ? { evidence_status: evidenceStatus, completion_claim: claim.verdict }
      : {
          evidence: result.found,
          evidence_status: evidenceStatus,
          completion_claim: claim.verdict,
        }
  const { collectScaleMetrics, assessScale } = await import('../checkpoint/scale.js')
  const { nextPending } = await import('../checkpoint/ledger.js')
  const verifyMode = before
    ? assessScale(await collectScaleMetrics(process.cwd(), markIfSeeded(preLedger, sub, 'done')))
    : undefined
  const publish = () =>
    completePhase({
      phaseId: sub,
      status: 'complete',
      lastTask: opts.summary ?? `phase ${sub} complete`,
      // The callback owns the workflow lock. Do not re-enter it through the engine hook.
      transitionWorkflowComplete: false,
    })
  const sameRun = (s: CurrentWorkflowV1Type) => sameWorkflowRun(before, s)
  let afterMark: CurrentWorkflowV1Type | undefined
  let allResolved = false
  let accepted = false
  let rejection = 'dispatch or ledger state changed; no checkpoint was written'
  // Resolve Git ancestry outside the ledger lock; the locked transform still
  // requires the same dispatch and Git baseline before publishing anything.
  const baselineMatches = !attempt || entry?.status === 'done' || matchesResultBaseline(attempt)
  await mutateWorkflow(
    async (s) => {
      const entries = s.sub_progress ?? []
      const current = entries.find((e) => e.sub === sub)
      const binding = current?.result_attempt
      if (
        !sameRun(s) ||
        (current?.fail_count ?? 0) !== (entry?.fail_count ?? 0) ||
        binding?.id !== attempt?.id ||
        binding === null ||
        (attempt &&
          (binding?.owner !== resultAttemptOwner() ||
            binding.number !== attempt.number ||
            binding.result_file !== attempt.result_file ||
            binding.git_head !== attempt.git_head))
      )
        return s
      if (attempt && current?.status === 'done') {
        accepted = binding?.accepted_digest === claim.attemptDigest
        rejection = 'result bytes differ from the accepted dispatch receipt'
        return s
      }
      if (current?.status !== entry?.status || (attempt && current?.status !== 'pending')) return s
      if (!baselineMatches) {
        rejection =
          'Git HEAD is not the dispatch baseline or its descendant; no checkpoint was written'
        return s
      }
      if (!opts.force && findSerialBlockers(entries, sub).length > 0) return s

      let marked = markIfSeeded(entries, sub, 'done', markOpts)
      if (attempt && claim.attemptDigest) {
        const acceptedAttempt = { ...attempt, accepted_digest: claim.attemptDigest }
        marked = marked.map((e) => (e.sub === sub ? { ...e, result_attempt: acceptedAttempt } : e))
      }
      // Previously seeded mandatory plans may still contain skipped steps. Preserve
      // their ledger entries but never interpret missing delivery as completion.
      allResolved =
        nextPending(marked) === null &&
        (!mandatoryRedEntry(marked) ||
          [TDD_GREEN_SUB, TDD_DELIVER_SUB].every((name) =>
            marked.some((e) => e.sub === name && e.gate_fired && e.status === 'done'),
          ))
      // Keep mark, terminal decision and checkpoint file publication in the same
      // critical section. Reopen/start cannot pass between validation and publication.
      await publish()
      afterMark = {
        ...s,
        sub_progress: marked,
        ...(verifyMode && { verify_mode: verifyMode }),
        ...(allResolved && { status: 'complete', completed_at: new Date().toISOString() }),
      }
      accepted = true
      return afterMark
    },
    async () => {
      if (before) return
      await publish()
      accepted = true
    },
  )
  if (!accepted) {
    rejectResult(rejection)
    return
  }
  if (attempt && !afterMark) {
    deps.log(`[harnessed] checkpoint already complete: ${sub}`)
    deps.exit(0)
    return
  }
  // 4.22.0 T6 — a leaf intent for THIS sub is satisfied by its completion.
  await absorbIntentFor(sub)

  // Later advisory writes must not land on a reopened or replaced record.
  const stillCommitted = (s: CurrentWorkflowV1Type) => {
    if (!sameRun(s)) return false
    const current = s.sub_progress?.find((e) => e.sub === sub)
    return (
      (entry ? current?.status === 'done' : !current) &&
      (current?.fail_count ?? 0) === (entry?.fail_count ?? 0) &&
      current?.result_attempt?.id === attempt?.id
    )
  }

  // First-time CodeGraph bootstrap — hung HERE, on the workflow-complete
  // transition (`allResolved`, the same condition that flipped the workflow, not a
  // sub, to 'complete') and restricted to the `task` master (`afterMark.phase` is
  // the master `checkpoint start` activated; leaf completions never rewrite it).
  // Background + first-time-only + silent-when-absent; see codegraphInit.ts for the
  // full contract. Wrapped fail-soft on top of the module's own internal fail-soft:
  // a bootstrap must never delay, block, or fail a legitimate completion.
  if (allResolved && afterMark?.phase === 'task' && !afterMark.handoff_authority) {
    try {
      const { maybeInitCodeGraph } = await import('../checkpoint/codegraphInit.js')
      maybeInitCodeGraph({ note: (m) => deps.error(m) })
    } catch {
      // fail-soft
    }
  }

  // Phase 16 — auto-capture learnings: when the workflow completes
  // (allResolved), append the final ledger's failure/loop/reject signals
  // to the repo's .planning/LEARNINGS.md. Uses the pre-compact `afterMark`
  // snapshot so rejected entries (which the auto-compact below would evict)
  // are not lost. No-op for a clean ledger (D4).
  if (allResolved && afterMark) {
    const { captureWorkflowLearnings } = await import('../checkpoint/learnings.js')
    const entries = afterMark.sub_progress ?? []
    const capture = () => captureWorkflowLearnings(entries, sub)
    const captured = afterMark.handoff_authority
      ? await (await import('../checkpoint/state.js')).withWorkflowEffects(capture)
      : await capture()
    if (captured > 0) {
      deps.log(`[harnessed] captured ${captured} learning(s) → .planning/LEARNINGS.md`)
    }
  }

  // Phase 14 — auto-compact: when the caller passes a conversation token
  // count that crosses the shouldCompact threshold, evict resolved ledger
  // entries (G6-safe: fail_count>0 entries are never evicted). Silent no-op
  // without --tokens (manual `harnessed compact` is the other path).
  const { shouldAutoCompact, compactWorkflow } = await import('../checkpoint/compact.js')
  if (shouldAutoCompact(opts.tokens != null ? Number(opts.tokens) : undefined)) {
    const c = await compactWorkflow(stillCommitted)
    if (c.evicted > 0) {
      deps.log(
        `[harnessed] auto-compact: evicted ${c.evicted} resolved entries (-${c.pct_saved}% tokens)`,
      )
    }
  }

  // Phase 22 — smart reminders: only when this completion finishes the whole
  // chain (allResolved = a completed phase/cycle). Set AFTER auto-compact so
  // the flags survive the compact envelope rewrite. Fail-soft (a reminder must
  // never block a checkpoint): any error here is swallowed, no flags set.
  if (allResolved) {
    try {
      const { defaultShipReady } = await import('../checkpoint/shipReady.js')
      const { incrementPhases, isRetroDue, retroThreshold } = await import(
        '../checkpoint/retroMeta.js'
      )
      const { mutateStore, mutateWorkflow } = await import('../checkpoint/state.js')
      const { activeKey, repoKey } = await import('../checkpoint/workflowStore.js')

      const ship = defaultShipReady(process.cwd())
      const key = repoKey()
      const threshold = retroThreshold(process.env)

      // Bump the per-repo retro counter (store sidecar; survives activate()).
      let retroDue = false
      await mutateStore((store) => {
        const current = store.workflows[activeKey()] ?? store.workflows[key]
        if (
          !current ||
          current.status !== 'complete' ||
          !sameRun(current) ||
          (attempt && !stillCommitted(current))
        )
          return store
        const meta = { ...(store.retro_meta ?? {}) }
        const next = incrementPhases(meta[key])
        meta[key] = next
        retroDue = isRetroDue(next.phases_since_retro, threshold)
        return { ...store, retro_meta: meta }
      })

      // Merge the flags onto the latest envelope (read by the G4 inject twins) in
      // ONE locked read-modify-write; a separate read then whole-record write lost
      // any concurrent ledger update that landed between them.
      await mutateWorkflow((s) =>
        s.status === 'complete' && sameRun(s) && (!attempt || stillCommitted(s))
          ? { ...s, ship_ready: ship.ready, ship_commits: ship.commits, retro_due: retroDue }
          : s,
      )
    } catch {
      // fail-soft — never let a reminder break the checkpoint
    }
  }

  // Phase 91 D3 — a session with no workflow record has no ledger to mark, so
  // this call wrote the checkpoint envelope and nothing else. Exit 0 and the
  // envelope stay: standalone research and ledger-free checkpoints depend on
  // them. Without this line `checkpoint complete` reads as a recorded completion.
  // Phase 91 — a standalone research completion is the one exception: it has no
  // ledger by design and is exempt from the planning-sync gate above on the same
  // terms (the sub must be exactly 'research'), so the advisory and its advice
  // do not apply to it.
  if (before === null && sub !== 'research') {
    deps.warn(
      `⚠️ [harnessed] no active workflow for this session: nothing was marked in any ledger for ${sub}; ` +
        'only the checkpoint envelope was written. ' +
        'To record this sub, run `harnessed gates <master>` and `harnessed checkpoint start <master>` first.',
    )
  }

  deps.log(`[harnessed] checkpoint complete: ${sub} (evidence: ${evidenceStatus})`)
  deps.exit(0)
  return
}

/** `checkpoint fail <sub> [--summary]` orchestration body (extracted 4.31.0
 *  wave 0 — behavior-preserving; always terminates via deps.exit). Flip the
 *  ledger entry → 'failed', record a terminal checkpoint with FAILED: prefix,
 *  signal failure via exit code (engineHook status union has no 'fail'). */
export async function runCheckpointFail(
  sub: string,
  opts: CheckpointFailOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  const { completePhase } = await import('../checkpoint/engineHook.js')
  // ── v16.0 Phase 66 T4 — validate the spawn-failure kind FIRST, before the ledger
  // or the checkpoint envelope is touched. An unrecognised kind is a wiring bug in
  // whatever produced it, and persisting it would put a value in the ledger that
  // the schema rejects on the next read (fail-closed at the boundary instead). ──
  const { isSpawnFailure, SPAWN_FAILURES } = await import('../workflow/lib/spawnFailure.js')
  if (opts.failure !== undefined && !isSpawnFailure(opts.failure)) {
    deps.error(
      `[harnessed] checkpoint fail: unknown --failure kind '${opts.failure}' — expected one of ${SPAWN_FAILURES.join(', ')}`,
    )
    deps.exit(1)
    return
  }
  // Narrowed once, into a local: the property narrowing above does not survive the
  // awaits between here and the ledger write.
  const spawnFailure = isSpawnFailure(opts.failure) ? opts.failure : undefined
  // 4.26.0 (A3) — same serial-order guard: failing a serial successor while
  // its predecessor is still pending is the same sequence jump.
  const { readCurrentWorkflow, mutateWorkflow } = await import('../checkpoint/state.js')
  const before = await readCurrentWorkflow(true)
  const preLedger = before?.sub_progress ?? []
  const entry = preLedger.find((e) => e.sub === sub)
  if (before?.handoff_authority && !(entry?.status === 'pending' && entry.result_attempt)) {
    deps.error(`[harnessed] checkpoint fail BLOCKED: ${sub}: dispatch with harnessed prompt first`)
    deps.exit(1)
    return
  }
  if (!enforceSerialOrder('fail', sub, findSerialBlockers(preLedger, sub), opts.force, deps)) {
    deps.exit(1)
    return
  }

  // ── T2.7 D-3 — sample this attempt's progress BEFORE the mark, folding it into the
  // prior attempt's damping state. Two metrics, no self-report (OQ2): the failing-test
  // count when the caller measured one, else the digest of the sub's declared evidence
  // artifacts (which the evidence guard already hashes). Nothing measurable → no mark
  // and no damping (fail-open). ──
  const { sampleProgress, isPlateaued, evidenceDigest, PLATEAU_THRESHOLD } = await import(
    '../checkpoint/progress.js'
  )
  const { getAssetsRoot } = await import('../platform/assetsRoot.js')
  const assetsRoot = getAssetsRoot()
  const failingTests = opts.failingTests !== undefined ? Number(opts.failingTests) : undefined
  let digest = ''
  try {
    const { checkArtifacts } = await import('../checkpoint/evidence.js')
    digest = evidenceDigest((await checkArtifacts(sub, assetsRoot)).found)
  } catch {
    // fail-open — the fallback metric is simply unavailable.
  }
  const prev = preLedger.find((e) => e.sub === sub)?.progress
  const nextProgress = sampleProgress(prev, {
    ...(failingTests !== undefined && Number.isFinite(failingTests)
      ? { failing_tests: failingTests }
      : {}),
    evidence_digest: digest,
  })

  // ── T2.7 D-2 — resolve the sub's `ralph_max_iterations` ceiling and persist it on
  // the entry, so the PURE per-turn injector can enforce it without reading yaml. ──
  const { resolveAttemptBudget, isBudgetExhausted } = await import('../checkpoint/budget.js')
  const budget = await resolveAttemptBudget(sub, assetsRoot)

  // Publish the failure under the same lock that invalidates the dispatch.
  // A reissued prompt cannot publish a new completion before this write lands.
  const publish = () =>
    completePhase({
      phaseId: sub,
      status: 'failed',
      lastTask: `FAILED: ${opts.summary ?? ''}`,
      transitionWorkflowComplete: false,
    })
  let latest: CurrentWorkflowV1Type | undefined
  let recorded = false
  await mutateWorkflow(
    async (s) => {
      const entries = s.sub_progress ?? []
      const current = entries.find((e) => e.sub === sub)
      if (
        !sameWorkflowRun(before, s) ||
        current?.status !== entry?.status ||
        current?.fail_count !== entry?.fail_count ||
        current?.result_attempt?.id !== entry?.result_attempt?.id ||
        (!opts.force && findSerialBlockers(entries, sub).length > 0)
      )
        return s
      latest = {
        ...s,
        sub_progress: markIfSeeded(entries, sub, 'failed', {
          attempt_budget: budget,
          ...(nextProgress ? { progress: nextProgress } : {}),
          // T4 — omitted when absent so an untagged failure leaves NO key on the entry
          // (13 eval goldens compare the serialized ledger verbatim).
          ...(spawnFailure ? { spawn_failure: spawnFailure } : {}),
        }),
      }
      await publish()
      recorded = true
      return latest
    },
    async () => {
      if (before) return
      await publish()
      recorded = true
    },
  )
  if (!recorded) {
    deps.error(`[harnessed] checkpoint fail BLOCKED: ${sub}: dispatch or ledger state changed`)
    deps.exit(1)
    return
  }
  // 4.22.0 T6 — a failed sub is still a RESOLVED sub for its leaf intent.
  await absorbIntentFor(sub)
  // G6 — use the decision's own ledger, not a potentially reissued attempt.
  const { detectLoop, LOOP_THRESHOLD } = await import('../checkpoint/breakLoop.js')
  const loops = detectLoop(latest?.sub_progress ?? [])
  const looped = loops.find((l) => l.sub === sub)
  if (looped) {
    deps.error(
      `[harnessed] BREAK-LOOP: sub '${sub}' failed ${looped.count}x (>= ${LOOP_THRESHOLD}). ` +
        'Stop retrying: re-scope the subtask, fix the blocker, or escalate to the user, ' +
        'and capture the lesson to .planning/.',
    )
  }

  // ── T2.7 — the two stopping reasons the live path was missing. Same counting
  // source as BREAK-LOOP (the ledger's per-sub fail_count), same breadcrumb shape;
  // the per-turn injector re-emits both every turn from the persisted entry, so the
  // directive does not depend on the operator having read this one stderr line. ──
  const attempts = latest?.sub_progress?.find((e) => e.sub === sub)?.fail_count ?? 0
  if (isBudgetExhausted(attempts, budget)) {
    deps.error(
      `[harnessed] BUDGET-EXHAUSTED: sub '${sub}' has spent ${attempts}/${budget} attempts ` +
        '(workflows/defaults.yaml ralph_max_iterations). Do not spawn it again — re-scope the ' +
        'subtask, fix the blocker, or escalate to the user.',
    )
  }
  if (isPlateaued(nextProgress)) {
    deps.error(
      `[harnessed] NO-PROGRESS: sub '${sub}' has produced no improvement for ` +
        `${nextProgress?.stale_count} consecutive attempts (metric: ${nextProgress?.metric}, ` +
        `threshold ${PLATEAU_THRESHOLD}). Stop respawning — a loop with no damping just ` +
        'spins in place. Change the approach or escalate.',
    )
  }

  deps.error(
    `[harnessed] checkpoint FAILED recorded: ${sub}${opts.summary ? ` — ${opts.summary}` : ''}`,
  )
  deps.exit(1)
  return
}

/** `checkpoint reopen <sub> --reason <text>` — send a RESOLVED sub back for
 *  rework. The transition verify never had: `fail` three stopping reasons all
 *  mean STOP, so a rejected verification had no machine edge and was carried by
 *  SKILL.md prose. comet ships the same edge as `--return-to-shape`.
 *
 *  Not `harnessed reject <sub>`, which already exists and means the opposite (a
 *  terminal decline that deliberately does not touch fail_count). Rework is an
 *  attempt and counts as one, so repeated bounces hit the SAME BUDGET-EXHAUSTED
 *  / BREAK-LOOP machinery repeated failures do — one counter, not two.
 *
 *  Fail-LOUD, unlike the sibling actions marking through `markIfSeeded`: an
 *  unknown or already-pending sub is an operator error, and a silent no-op here
 *  reads as "sent back" while the ledger still says done. */
export async function runCheckpointReopen(
  sub: string,
  opts: CheckpointReopenOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  const reason = opts.reason?.trim()
  if (!reason) {
    deps.error(
      '[harnessed] checkpoint reopen: --reason <text> is required (why is it coming back?)',
    )
    deps.exit(1)
    return
  }

  const { readCurrentWorkflow, mutateWorkflow } = await import('../checkpoint/state.js')
  const wf = await readCurrentWorkflow(true)
  if (!wf) {
    deps.error('[harnessed] checkpoint reopen: no active workflow — nothing to send back.')
    deps.exit(1)
    return
  }
  const entries = wf.sub_progress ?? []
  const { reopenSub } = await import('../checkpoint/ledger.js')
  try {
    reopenSub(entries, sub, reason) // dry run: surface the operator error BEFORE any write
  } catch (e) {
    deps.error(`[harnessed] checkpoint reopen: ${(e as Error).message}`)
    deps.exit(1)
    return
  }
  // A verify rejection usually arrives AFTER the chain closed, so the workflow is
  // sitting at 'complete'. Leaving it there would mean a workflow that is complete
  // and simultaneously has a pending sub — the per-turn injector would keep
  // reporting done while the work is outstanding.
  //
  // Reopen and the status flip are ONE locked write. They used to be two: reopen
  // through mutateSubProgress, then `writeCurrentWorkflow({ ...wf, status })` with
  // the snapshot read above — a whole-record replace carrying the PRE-reopen
  // ledger, so on exactly the 'complete' path this branch exists for, it wrote
  // `done` straight back over the reopen it had just made.
  await mutateWorkflow((s) => ({
    ...s,
    sub_progress: reopenSub(s.sub_progress ?? [], sub, reason),
    status: s.status === 'complete' ? 'active' : s.status,
  }))

  // Same counters as `fail`, read back after the mutation.
  const latest = await readCurrentWorkflow()
  const entry = latest?.sub_progress?.find((e) => e.sub === sub)
  const attempts = entry?.fail_count ?? 0
  const budget = entry?.attempt_budget
  if (budget !== undefined) {
    const { isBudgetExhausted } = await import('../checkpoint/budget.js')
    if (isBudgetExhausted(attempts, budget)) {
      deps.error(
        `[harnessed] BUDGET-EXHAUSTED: sub '${sub}' has spent ${attempts}/${budget} attempts ` +
          '(workflows/defaults.yaml ralph_max_iterations). Do not spawn it again — re-scope the ' +
          'subtask, fix the blocker, or escalate to the user.',
      )
    }
  }
  const { detectLoop, LOOP_THRESHOLD } = await import('../checkpoint/breakLoop.js')
  const looped = detectLoop(latest?.sub_progress ?? []).find((l) => l.sub === sub)
  if (looped) {
    deps.error(
      `[harnessed] BREAK-LOOP: sub '${sub}' has been sent back / failed ${looped.count}x ` +
        `(>= ${LOOP_THRESHOLD}). Stop retrying: re-scope the subtask, fix the blocker, or ` +
        'escalate to the user, and capture the lesson to .planning/.',
    )
  }

  deps.log(
    `[harnessed] checkpoint reopen: ${sub} → pending (attempt ${attempts}` +
      `${budget !== undefined ? `/${budget}` : ''}) — ${reason}`,
  )
  deps.exit(0)
}

// ── v16.0 Phase 67 (T6) — `checkpoint adopt` rendering ──────────────────────
//
// WIRING + WORDING ONLY. Every decision lives in `src/checkpoint/adoptSlot.ts`,
// which returns structured data (refusal discriminants / a success record) and
// never prints or exits. This file carries zero `t()` calls, so checkpoint's
// user-facing strings are written in place by convention — the i18n catalog is
// deliberately not in the loop.

/** Collapse a `$HOME`-prefixed path to `~/…` for display, forward-slashed. These
 *  are display strings: no shell expands `~` on Windows anyway, and the short form
 *  is what makes a provenance line readable. */
function tildify(p: string): string {
  const home = homedir()
  if (home === '' || !p.startsWith(home)) return p
  return `~${p.slice(home.length).replace(/\\/g, '/')}`
}

/** D8 — which rule of the ADR 0040 ladder decided the host. Rendered from T3's
 *  structured `reason`, so all five rules report honestly instead of the message
 *  hardcoding the directory-probe case that happens to be the common one. */
function renderHostReason(reason: HostResolutionReason): string {
  switch (reason.kind) {
    case 'env-platform':
      return `${reason.envVar}=${reason.value} (环境变量显式指定)`
    case 'host-session-env':
      return `宿主 session 环境变量 ${reason.envVar} 已设置`
    case 'platform-pin':
      return `.platform pin: ${tildify(reason.pinPath)} 写着 ${reason.value}`
    case 'directory-probe':
      return `directory probe (${tildify(reason.probedDir)} 存在,incumbent)`
    case 'fallback':
      return '无任何宿主信号 → 默认 claude'
  }
}

/** A rule that was reached and rejected. Worth printing: these are exactly the
 *  cases where the user set something that did not take. */
function renderHostSkip(skip: HostResolutionSkip): string {
  switch (skip.kind) {
    case 'env-platform-unknown':
      return `忽略: ${skip.envVar}=${skip.value} 不是已知宿主 id`
    case 'host-session-env-ambiguous':
      return '忽略: CLAUDE_CODE_SESSION_ID 与 CODEX_SESSION_ID 同时存在,无法据此判定宿主'
    case 'platform-pin-unknown':
      return `忽略: .platform pin ${tildify(skip.pinPath)} 写着 ${skip.value},不是已知宿主 id`
  }
}

function renderAdoptRefusal(r: AdoptRefusal): string[] {
  switch (r.kind) {
    case 'unknown-from':
      return [`refused: --from 未知宿主 id '${r.value}'(已知: ${r.known.join(' | ')})`]
    case 'from-required':
      return [
        `refused: 本宿主是 ${r.host},源宿主有多个候选,不猜(已知: ${r.known.join(' | ')})`,
        '  显式指定 --from <id>。',
      ]
    case 'same-host': {
      const lines = [
        `refused: 本进程被解析为宿主 ${r.host}`,
        `  依据: ${renderHostReason(r.reason)}`,
      ]
      for (const s of r.skipped) lines.push(`  ${renderHostSkip(s)}`)
      lines.push('  --from 与当前宿主相同,无事可做。')
      lines.push(`修法: HARNESSED_PLATFORM=${r.other} harnessed checkpoint adopt --from ${r.host}`)
      return lines
    }
    case 'dest-not-set-up':
      return r.host === 'claude'
        ? [
            `refused: 目标宿主 ${r.host} 还没 setup 过`,
            `  证据: 没有 hash 匹配的 harnessed-generated workflow skill: ${r.skillsDir}`,
            `  安装时 hash ledger: ${r.skillHashLedgerPath}`,
            `    harnessed setup --platform ${r.host}`,
          ]
        : [
            `refused: 目标宿主 ${r.host} 还没 setup 过`,
            `  证据: 命令目录里没有 harnessed 生成的命令: ${tildify(r.commandsDir)}`,
            '  账本不是目标宿主需要的全部 —— 没有命令,adopt 成功了也没东西可跑。先跑:',
            `    harnessed setup --platform ${r.host}`,
          ]
    case 'no-source-ledger':
      return [`refused: 源宿主 ${r.from} 还没有账本`, `  查过: ${tildify(r.path)}`]
    case 'source-ledger-unreadable':
      return [
        `refused: 源账本在但读不动(JSON 损坏或 schema 不对): ${r.path}`,
        '  不自动修。备份后检查,或在源宿主重建。',
      ]
    case 'no-candidate': {
      const lines = [
        `refused: 源宿主 ${r.from} 的账本里没有这个仓的槽位`,
        `  仓键: ${r.repoKey}`,
        '  源账本现有键:',
      ]
      if (r.sourceKeys.length === 0) lines.push('    (空)')
      else for (const k of r.sourceKeys) lines.push(`    - ${k}`)
      return lines
    }
    case 'ambiguous': {
      const lines = [`refused: 源宿主 ${r.from} 有 ${r.candidates.length} 个候选槽位,不猜`]
      for (const k of r.candidates) lines.push(`  - ${k}`)
      lines.push('  它们是同一宿主内的多会话槽位,--from 无从消歧。')
      lines.push('  在源宿主侧把多余的 complete / pause 掉、只留一个,再 adopt。')
      return lines
    }
    case 'source-enrolled':
      return [`refused: 源槽位 ${r.sourceKey} 已通过 --handoff-ready 登记，不能用普通 adopt 复制。`]
    case 'dest-handoff-protected':
      return [
        'refused: destination has a protected handoff run; ordinary adopt cannot add a bare copy.',
      ]
    case 'dest-occupied': {
      const subs = r.mine.total > 0 ? `, ${r.mine.done}/${r.mine.total} subs done` : ''
      return [
        'refused: 本宿主当前槽位非空',
        `  我的: ${r.mine.phase} (status:${r.mine.status}${subs})`,
        `  要接: ${r.theirs.phase} (来自 ${r.from})`,
        '  adopt 不覆盖在途账本。先跑:',
        '    harnessed checkpoint complete   # 或 pause',
      ]
    }
  }
}

function renderAdoptSuccess(r: AdoptSuccess): string[] {
  const lines = [
    `adopted: ${r.phase} ← 宿主 ${r.from}`,
    `  写入: ${tildify(r.destRoot)}/workflows.json 的裸仓键 ${r.key}`,
    `  源槽位键: ${r.sourceKey} (status:${r.status})`,
  ]
  if (r.archivedKey !== undefined) {
    lines.push(`  被顶掉的 paused 槽位已归档(仅归档,任何读路径都不认它): ${r.archivedKey}`)
  }
  if (r.retroMeta !== undefined) {
    lines.push(`  retro 节奏已带走: phases_since_retro=${r.retroMeta.phases_since_retro}`)
  }
  lines.push(
    `  证据指针未动: ${r.evidencePath ?? '(无)'}`,
    '    它仍指向源根;下一条 `harnessed checkpoint complete` 会在本宿主根写同名文件,指针自然转正。',
    '  接力寿命 = 本会话: 首次 `harnessed checkpoint complete` 把槽位叉到本会话的复合键,裸槽位从此冻结(与同宿主多会话行为一致)。',
    `  源槽位仍在、未被改: ${r.from} 的 ${r.sourceKey} 还是 status:${r.status}`,
    `    在源宿主侧退休它: HARNESSED_PLATFORM=${r.from} harnessed checkpoint complete ${r.phase} --force`,
    '跨根访问: 只读, 全程未写源根',
  )
  return lines
}

export interface CheckpointAdoptOpts {
  /** Source host id, verbatim from `--from`. Omitted → inferred. */
  from?: string
  transferId?: string
}

/** `checkpoint adopt [--from <id>]` orchestration shell — resolve, then print.
 *  Refusals go to stderr + exit 1; success to stdout + exit 0. */
export async function runCheckpointAdopt(
  opts: CheckpointAdoptOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  if (opts.transferId !== undefined) {
    if (opts.from === undefined) {
      deps.error('expected checkpoint adopt --from <host> --transfer-id <id>')
      deps.exit(1)
      return
    }
    const { claimHandoff } = await import('../checkpoint/state.js')
    try {
      const claim = await claimHandoff(opts.from, opts.transferId)
      deps.log(`handoff claimed: ${opts.transferId} at ${claim.claimed_at}`)
    } catch (error) {
      deps.error(`handoff claim refused: ${error instanceof Error ? error.message : String(error)}`)
      deps.exit(1)
      return
    }
    deps.exit(0)
    return
  }
  const { adoptSlot } = await import('../checkpoint/adoptSlot.js')
  const outcome = await adoptSlot({ ...(opts.from !== undefined ? { from: opts.from } : {}) })
  if (!outcome.ok) {
    for (const line of renderAdoptRefusal(outcome.refusal)) deps.error(line)
    deps.exit(1)
    return
  }
  for (const line of renderAdoptSuccess(outcome)) deps.log(line)
  deps.exit(0)
}

export function registerCheckpoint(program: Command): void {
  program
    // `[sub]` is optional ONLY because `adopt` acts on the repo's slot rather than
    // on a named sub-workflow (Phase 67 T6). Every other action still requires it —
    // enforced explicitly below so the refusal stays an exit-1 with a real message.
    .command('checkpoint <action> [sub]')
    .description(
      'Record workflow progress: intent | start | complete | fail | reopen <sub-workflow>, or adopt (cross-host relay) (writes under the active host state root)',
    )
    .option('--summary <text>', 'short summary stored as the checkpoint lastTask')
    .option('--plan <json>', 'gates plan JSON (start only) — seeds the sub-progress ledger')
    .option(
      '--handoff-ready',
      'start only — enroll a new exact-session run; disables ordinary adopt',
    )
    .option(
      '--force',
      'complete/fail — override a fail-closed guard: the missing-artifact evidence block (complete; records overridden) or the serial-order guard',
    )
    .option(
      '--tokens <n>',
      'complete only — conversation token count; auto-compacts the ledger when >= the shouldCompact threshold (Phase 14)',
    )
    // T2.7 D-1 — the completion promise on the LIVE path (previously only reachable
    // via `harnessed run`, which every SKILL forbids). Supplied-and-failing blocks;
    // not supplied warns.
    .option(
      '--result <text>',
      "complete only — the subagent's final output (or SDK result envelope JSON); blocked unless it carries a verbatim <promise>COMPLETE</promise> or a structured COMPLETE status",
    )
    .option(
      '--result-file <path>',
      'complete only — same as --result but read from a file (quoting-safe on Windows); wins over --result',
    )
    // Phase 86 — bounded wait on the result artifact. The completion signal is
    // the file, not the notification (open-gsd/gsd-core#1355), so the orchestrator
    // polls the artifact the sub was told to write.
    .option(
      '--wait <seconds>',
      `complete only — bounded wait (integer seconds, 0..${RESULT_WAIT_MAX_SECONDS}) for --result-file to carry the completion marker (polled every 2s); on timeout the completion fails closed with result-wait-timeout`,
    )
    // T2.7 D-3 — the preferred no-progress metric. A measurement, not a self-assessment.
    .option(
      '--reason <text>',
      'reopen only — why the sub is coming back (required); recorded on the ledger entry and surfaced by the per-turn injector',
    )
    .option(
      '--failing-tests <n>',
      'fail only — number of tests still failing after this attempt; drives the no-progress circuit breaker (falls back to the evidence-artifact digest when omitted)',
    )
    // v16.0 Phase 66 T4 — the classification injection point findings F2c called for.
    .option(
      '--failure <kind>',
      'fail only — which named spawn failure ended the attempt: SpawnTimeout | SpawnExitNonZero | SpawnOutputMalformed | SpawnAuthFailed | SpawnRefused (recorded on the ledger entry; an unknown value is rejected)',
    )
    // v16.0 Phase 67 (T6 / D16) — the candidate list is DERIVED from the single
    // exported host-id list, so a future third host needs no edit here.
    .option(
      '--from <host>',
      `adopt only — which host's ledger to copy this repo's slot FROM: ${HOST_IDS.join(' | ')} (omitted → the other host)`,
    )
    .option('--to <host>', `handoff only — freeze for the opposite host: ${HOST_IDS.join(' | ')}`)
    .option('--transfer-id <id>', 'adopt only — claim a prepared handoff; requires explicit --from')
    .action(
      async (
        action: string,
        sub: string | undefined,
        opts: {
          summary?: string
          plan?: string
          handoffReady?: boolean
          force?: boolean
          tokens?: string
          result?: string
          resultFile?: string
          wait?: string
          failingTests?: string
          reason?: string
          failure?: string
          from?: string
          to?: string
          transferId?: string
        },
      ) => {
        if (!isAction(action)) {
          console.error(
            `[harnessed] checkpoint: unknown action "${action}" — expected one of ${ACTIONS.join(', ')}`,
          )
          process.exit(1)
          return
        }

        // Phase 86 — `--wait` belongs to `complete` alone. On any other action it
        // would be silently dropped, and a silently dropped wait is a hang.
        if (opts.wait !== undefined && action !== 'complete') {
          console.error(
            `[harnessed] checkpoint ${action}: --wait 只对 \`checkpoint complete\` 有效`,
          )
          process.exit(2)
          return
        }

        if (opts.handoffReady && action !== 'start') {
          console.error('[harnessed] --handoff-ready is only valid with checkpoint start')
          process.exit(1)
          return
        }

        if (
          opts.transferId !== undefined &&
          (action !== 'adopt' || sub !== undefined || opts.force)
        ) {
          console.error('[harnessed] expected checkpoint adopt --from <host> --transfer-id <id>')
          process.exit(1)
          return
        }

        if (action === 'handoff') {
          if (sub !== undefined || !opts.to || opts.from !== undefined || opts.force) {
            console.error('[harnessed] expected checkpoint handoff --to <host>')
            process.exit(1)
            return
          }
          const { freezeHandoffSource } = await import('../checkpoint/state.js')
          console.log(await freezeHandoffSource(opts.to))
          return
        }
        if (opts.to !== undefined) {
          console.error('[harnessed] --to is only valid with checkpoint handoff')
          process.exit(1)
          return
        }

        // Phase 67 T6 — `adopt` takes no `<sub>`; it adopts THIS repo's slot from
        // the other host. Handled before the `sub` guard and before checkPathSafe,
        // which have nothing to screen here.
        if (action === 'adopt') {
          await runCheckpointAdopt(opts)
          return
        }

        // `[sub]` went optional for `adopt` alone — restore the hard requirement
        // for every other action rather than letting it reach a path join as
        // `undefined`.
        if (sub === undefined) {
          console.error(
            `[harnessed] checkpoint ${action}: missing required argument <sub> (the sub-workflow name)`,
          )
          process.exit(1)
          return
        }

        // 4.22.0 (L1 anti-freestyle) — `intent <master>`: record that a master
        // command was INVOKED before any plan exists. Pre-executed by the
        // generated /auto command + master SKILL.md via CC's `!`cmd``
        // preprocessing, so it runs before the model decides anything; a fresh
        // intent with an unseeded ledger is the freestyle signature the per-turn
        // inject bin nags on. ABSOLUTELY fail-soft (own guard included): CC's
        // behavior on a failing pre-exec is undocumented — nothing here may
        // print an error into the assembled prompt or exit non-zero.
        if (action === 'intent') {
          try {
            checkPathSafe(sub)
            const { mutateStore } = await import('../checkpoint/state.js')
            const { activeKey } = await import('../checkpoint/workflowStore.js')
            // 4.22.0 T6 — master vs leaf via role-prompts is_master (single SoT);
            // classifier is itself fail-soft (unknown/unreadable → 'leaf').
            const { classifyIntentKind } = await import('../checkpoint/intentKind.js')
            const { getAssetsRoot } = await import('../platform/assetsRoot.js')
            const kind = classifyIntentKind(sub, getAssetsRoot())
            const key = activeKey()
            await mutateStore((store) => ({
              ...store,
              intents: {
                ...(store.intents ?? {}),
                [key]: { master: sub, ts: new Date().toISOString(), kind },
              },
            }))
            console.log(
              kind === 'master'
                ? `[harnessed] engine engaged: /${sub} invoked — intent registered, ledger awaiting plan. ` +
                    `Next: \`harnessed gates ${sub} --task "<locked spec>"\` → \`harnessed checkpoint start ${sub} --plan '<gates JSON>'\`. ` +
                    'Freestyling past this point bypasses the ledger, evidence guard, and recovery.'
                : `[harnessed] engine engaged: /${sub} invoked — intent registered, sub not yet checkpointed. ` +
                    `Next: \`harnessed prompt ${sub} --task "<spec>" --json\` → spawn per SOP → \`harnessed checkpoint complete ${sub}\` (or \`fail\`). ` +
                    'Freestyling past this point bypasses the ledger, evidence guard, and recovery.',
            )
          } catch {
            // fail-soft — a pre-exec surface must never pollute the prompt
          }
          process.exit(0)
          return
        }

        // P0-B — `sub` is a user-controlled positional that flows into
        // activatePhase / resolveWorkflowYaml path joins (e.g. `complete
        // ../../../etc/passwd`). Screen it before any path use. checkPathSafe
        // throws PathTraversalError; convert to a clean exit 1 (generic message
        // per D-08 — do not echo the input).
        try {
          checkPathSafe(sub)
        } catch {
          console.error('[harnessed] checkpoint: invalid sub name (path traversal rejected)')
          process.exit(1)
          return
        }

        if (action === 'start') {
          await runCheckpointStart(sub, opts)
          return
        }

        if (action === 'complete') {
          // Phase 86 — `--wait` refusals are PARAMETER errors (exit 2): a malformed
          // value, and a wait with no file to wait on.
          let waitSeconds: number | undefined
          if (opts.wait !== undefined) {
            const parsed = parseWaitSeconds(opts.wait)
            if (parsed === null) {
              console.error(
                `[harnessed] checkpoint complete: --wait 取值无效 "${opts.wait}" —— 需要 0..${RESULT_WAIT_MAX_SECONDS} 之间的整数秒`,
              )
              process.exit(2)
              return
            }
            if (!opts.resultFile) {
              console.error(
                '[harnessed] checkpoint complete: --wait 必须搭配 --result-file —— 没有可等待的结果文件',
              )
              process.exit(2)
              return
            }
            waitSeconds = parsed
          }
          await runCheckpointComplete(sub, {
            ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
            ...(opts.force !== undefined ? { force: opts.force } : {}),
            ...(opts.tokens !== undefined ? { tokens: opts.tokens } : {}),
            ...(opts.result !== undefined ? { result: opts.result } : {}),
            ...(opts.resultFile !== undefined ? { resultFile: opts.resultFile } : {}),
            ...(waitSeconds !== undefined ? { wait: waitSeconds } : {}),
          })
          return
        }

        if (action === 'reopen') {
          await runCheckpointReopen(sub, opts)
          return
        }

        // action === 'fail'
        await runCheckpointFail(sub, opts)
      },
    )
}
