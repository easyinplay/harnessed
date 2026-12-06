// masterOrchestrator.ts — T3.5.W0.1 Master Orchestrator Hybrid Option C per RESEARCH-workflows
// § Area 3:yaml `delegates_to[]` 声明 + engine consume + judgmentResolver pre-resolve gate +
// sub spawn。4 master 共享 dispatcher (D-13 declarative SoT)。K8: ctx 共享 snapshot(无 re-snapshot)。
// K14: arbitrate warn-not-halt。Path A default = in-process recursive runWorkflow;Path B
// fallback = try/catch SDK error → warn (sub-shell exec defer v3.x per K-mitigation)。

import { readFile } from 'node:fs/promises'
import { Value } from '@sinclair/typebox/value'
import { parse as parseYaml } from 'yaml'
import type { EvidenceRefType } from '../checkpoint/schema/currentWorkflow.v1.js'
import { PARALLEL_MID_ANCHOR } from '../checkpoint/subAnchor.js'
import { isStaticGateConfigError } from './exprBuilder.js'
import { resolveJudgmentGate } from './judgmentResolver.js'
import { WorkflowHaltError } from './lib/fallbackHandlers.js'
import {
  type DelegationClauseT,
  WorkflowSchemaV3,
  type WorkflowSchemaV3T,
} from './schema/workflow.js'
import { resolveSkipVeto } from './skipGate.js'
import { matchSkipSub, warnUnmatchedSkips } from './skipSubs.js'

export type MasterName = 'discuss' | 'plan' | 'task' | 'verify' | 'auto'

export interface MasterRunResult {
  master: MasterName
  /** Sub names that gate-evaluated to fire (spawned in arbitration-sorted order). */
  fired: string[]
  /** Sub names that gate-evaluated to skip (透明声明 per fallback.yaml 铁律 1). */
  skipped: string[]
}

/** v3.1.0 / v3.2.0 / v3.3.0 — Opts for runMasterOrchestrator.
 *  `pauseBetweenStages` (v3.1.0 introduced as `--pause-between-stages`; renamed to
 *    `--staged` in v3.2.0; v3.3.0 cleanup removed the legacy `--pause-between-stages`
 *    alias — only `--staged` flag remains).
 *  v3.2.0 NEW hooks (super-master `/auto` only, pre-flight before spawn loop):
 *    `assessComplexity`: AI 1-shot judge 需求 size (small/medium/large) — large prompts
 *      user 切 `--staged` OR abort 建议手动
 *    `promptUserUnderstanding`: prompt 对需求有清晰认知吗 — n sets ctx fact
 *      `user_understanding_unclear=true` (research gate consumes)
 *    `prompter`: low-level stdin prompter DI override (sister pauseFn pattern) */
export interface MasterRunOpts {
  pauseBetweenStages?: boolean
  pauseFn?: (stageName: string) => Promise<void>
  /** v3.2.0 — AI 1-shot complexity judge for /auto Phase 0 gate. */
  assessComplexity?: (taskDescription: string) => Promise<'small' | 'medium' | 'large'>
  /** v3.2.0 — Phase 0.5 understanding check (returns true if user is clear). */
  promptUserUnderstanding?: (prompter: (q: string) => Promise<string>) => Promise<boolean>
  /** v3.2.0 — low-level stdin prompter DI override. */
  prompter?: (question: string) => Promise<string>
}

export interface GateEvaluation {
  clause: DelegationClauseT
  passes: boolean
  reason?: string
}

/** Spawn driver — Path A (in-process SDK recursive) with Path B (sub-shell) fallback.
 *  T3.5.W2.1 dogfood LOCK 决策延后;两路径都实现 + default Path A。 */
export type SpawnDriver = (
  masterName: MasterName,
  subName: string,
  context: Record<string, unknown>,
  packageRoot: string,
  taskTdd?: TaskTddRun,
) => Promise<void>

/** Owned by one /task invocation; never populated from gate context or worker output. */
export interface TaskTddRun {
  gate?: string
  red?: EvidenceRefType
  green?: EvidenceRefType
}

import {
  defaultPauseFn,
  defaultSpawnDriver,
  emitGateTransparency,
  maybeArbitrate,
  resolveMasterYamlPath,
  runAutoPreFlight,
} from './masterOrchestrator-helpers.js'

/** Run a master orchestrator yaml — load `workflows/<masterName>/auto/workflow.yaml`,
 *  evaluate delegates_to[] gates,split serial/parallel,arbitrate(K14 warn-not-halt),
 *  spawn sub(Path A default),emit Transparency block。
 *
 *  K8:engine 共享 1 context snapshot — `context` arg passed unchanged 到 sub spawn。 */
export async function runMasterOrchestrator(
  masterName: MasterName,
  context: Record<string, unknown>,
  packageRoot: string,
  spawnDriver: SpawnDriver = defaultSpawnDriver,
  opts: MasterRunOpts = {},
): Promise<MasterRunResult> {
  // v3.1.0 — super-master `/auto` 走 top-level standalone `workflows/auto/workflow.yaml`
  // (sister research/retro layout); 4 stage-master 仍 走 `workflows/<name>/auto/workflow.yaml`。
  const yamlPath = resolveMasterYamlPath(masterName, packageRoot)
  const raw = await readFile(yamlPath, 'utf8')
  const parsed = parseYaml(raw) as unknown
  if (!Value.Check(WorkflowSchemaV3, parsed)) {
    const errors = [...Value.Errors(WorkflowSchemaV3, parsed)]
      .slice(0, 3)
      .map((e) => `${e.path} ${e.message}`)
      .join('; ')
    throw new Error(`Invalid master workflow.yaml at ${yamlPath}: ${errors}`)
  }
  const master = parsed as WorkflowSchemaV3T
  if (!master.delegates_to || master.delegates_to.length === 0) {
    throw new Error(`Master workflow ${masterName} missing delegates_to`)
  }

  // v3.2.0 — /auto super-master pre-flight (Phase 0 complexity + Phase 0.5 understanding)。
  // Hooks set ctx fact `user_understanding_unclear` consumed by research gate; large
  // complexity → auto-switch to --staged OR abort (user-elected manual /discuss path)。
  // Production defaults are bounded in non-TTY mode, so every /auto run performs
  // the complexity + understanding/research gate even without injected hooks.
  let effectiveOpts = opts
  if (masterName === 'auto') {
    const pre = await runAutoPreFlight(context, opts)
    if (!pre.proceed) {
      console.log(`[${masterName} master] Aborted by user (complexity gate decline).`)
      return { master: masterName, fired: [], skipped: master.delegates_to.map((c) => c.sub) }
    }
    effectiveOpts = pre.opts
  }

  // v3.9.26 Option A — pre-gate skip filter. gateContext.skip_subs lists subs
  // whose work was ALREADY done interactively in the main CC session (e.g.
  // clarify / discuss brainstorming, which require user dialogue that headless
  // SDK subagents cannot do). Skip them without gate eval — the clarification
  // outcome is embedded in the task text passed downstream.
  const skipSubs = new Set(Array.isArray(context.skip_subs) ? (context.skip_subs as string[]) : [])

  // Phase 1: gate eval per delegation clause(unconditional fire 当 clause.gate undefined)
  const gateEvalled: GateEvaluation[] = []
  const matchedSkips = new Set<string>()
  for (const clause of master.delegates_to) {
    // 4.23.2 (issue #5 defect 2) — accept the flattened `<master>-<sub>` alias
    // users see in fire[] / slash commands (verify-paranoid → paranoid).
    const skipHit = matchSkipSub(skipSubs, clause.sub, masterName)
    if (skipHit !== null) {
      matchedSkips.add(skipHit)
      // Phase 92 — same mandatory-skip refusal as `harnessed gates` (the two
      // engines must not disagree, sister skip-gate-path-parity). The gate is
      // evaluated even though a skip was requested: the refusal only applies
      // when the sub would actually fire.
      if (clause.mandatory === true) {
        let wouldFire = true
        if (clause.gate) {
          try {
            wouldFire = await resolveJudgmentGate(clause.gate, context, packageRoot)
            if (wouldFire) {
              const veto = await resolveSkipVeto(clause.skip_gate, context, packageRoot)
              if (veto) wouldFire = false
            }
          } catch (e) {
            if (masterName === 'task' && clause.sub === 'test') {
              throw new Error('mandatory TDD gate evaluation failed', { cause: e })
            }
            // Mirror the main loop exactly: static config error → fail-closed
            // (nothing to protect); operational fault → ADR 0029 fail-soft
            // (sub fires → refusal holds).
            wouldFire = !isStaticGateConfigError(e)
          }
        }
        if (wouldFire) {
          console.warn(
            `⚠️ skip_subs '${skipHit}' REFUSED for mandatory sub ${clause.sub} — a fired mandatory sub ` +
              'cannot be skipped or done interactively (the evidence chain requires attempt-bound artifacts). Firing it.',
          )
          gateEvalled.push({ clause, passes: true })
          continue
        }
      }
      gateEvalled.push({
        clause,
        passes: false,
        reason: `skipped via skip_subs (done interactively in main session)`,
      })
      continue
    }
    if (!clause.gate) {
      gateEvalled.push({ clause, passes: true })
      continue
    }
    try {
      const passes = await resolveJudgmentGate(clause.gate, context, packageRoot)
      if (!passes) {
        // gate false → not run, and skip_gate is NOT consulted: a veto can only
        // ever remove work the gate already elected to do.
        gateEvalled.push({ clause, passes: false, reason: `gate ${clause.gate} = false` })
        continue
      }
      // T2.1 D-5 — same veto the `harnessed gates` path applies, from the SAME
      // module, so one yaml cannot mean two things across the CLI plan path and
      // this CI/headless path. Never throws; a faulty skip expression resolves to
      // "no veto" (src/workflow/skipGate.ts header).
      const veto = await resolveSkipVeto(clause.skip_gate, context, packageRoot)
      gateEvalled.push(veto ? { clause, passes: false, reason: veto } : { clause, passes: true })
    } catch (e) {
      if (masterName === 'task' && clause.sub === 'test' && clause.mandatory === true) {
        throw new Error('mandatory TDD gate evaluation failed', { cause: e })
      }
      if (isStaticGateConfigError(e)) {
        // 4.23.2 (issue #5 defect 1) — static gate-config drift (missing variable, `in`
        // against a missing/null member, or an unparseable expression) is a config bug
        // (expression ↔ gateContext drift), not an operational fault: fail-open
        // here made the most expensive sub (verify-multispec 4-specialist team)
        // the default path on every verify. Fail-CLOSED + loud warn;
        // ADR 0029 Amendment (4.23.2).
        console.warn(
          `⚠️ master ${masterName} sub ${clause.sub} gate ${clause.gate} cannot be evaluated against the ` +
            `gate context (${(e as Error).message}). Treating as NOT fired ` +
            `(fail-closed for config errors) — fix the judgments yaml expression or supply the ` +
            `variable via --context / gateContext defaults.`,
        )
        gateEvalled.push({
          clause,
          passes: false,
          reason: `gate ${clause.gate} misconfigured (expression/context drift) — fail-closed, not fired`,
        })
      } else {
        // v3.9.23 — fail-soft per ADR 0029 (sister src/workflow/run.ts phase
        // gate eval). Previously set passes=false on eval error → silently skipped
        // the sub-workflow whenever a gate eval faulted. The correct semantic for
        // OPERATIONAL faults: proceed with sub as if gate fired=true and emit warn.
        console.warn(
          `⚠️ master ${masterName} sub ${clause.sub} gate ${clause.gate} eval failed (${(e as Error).message}); proceeding with sub as if gate fired=true (ADR 0029 fail-soft).`,
        )
        gateEvalled.push({
          clause,
          passes: true,
          reason: `gate eval error (fail-soft fires=true): ${(e as Error).message}`,
        })
      }
    }
  }
  // Surface requested skip names that matched no clause (was a silent no-op).
  warnUnmatchedSkips(
    skipSubs,
    matchedSkips,
    masterName,
    master.delegates_to.map((c) => c.sub),
    (m) => console.warn(m),
  )

  // Transparency block + Phase 2 split + Phase 2.5 arbitrate (helpers split per karpathy ≤200L)
  emitGateTransparency(masterName, master.delegates_to.length, gateEvalled)
  const firedClauses = gateEvalled.filter((g) => g.passes).map((g) => g.clause)
  const mandatoryTest = firedClauses.find(
    (c) => masterName === 'task' && c.sub === 'test' && c.mandatory === true,
  )
  const taskTdd: TaskTddRun | undefined = mandatoryTest ? { gate: mandatoryTest.gate } : undefined
  if (taskTdd && ['code', 'deliver'].some((sub) => !firedClauses.some((c) => c.sub === sub))) {
    throw new Error(
      'mandatory TDD chain requires both task-code and task-deliver; neither may be skipped',
    )
  }
  const spawnSub = (sub: string) =>
    taskTdd
      ? spawnDriver(masterName, sub, context, packageRoot, taskTdd)
      : spawnDriver(masterName, sub, context, packageRoot)
  const serialLeading = firedClauses
    .filter((c) => c.mode === 'serial' && (c.order ?? 0) < PARALLEL_MID_ANCHOR)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const serialTrailing = firedClauses
    .filter((c) => c.mode === 'serial' && (c.order ?? 0) >= PARALLEL_MID_ANCHOR)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const parallelClauses = firedClauses.filter((c) => (c.mode ?? 'parallel') === 'parallel')
  const serialN = serialLeading.length + serialTrailing.length
  const parallelN = parallelClauses.length
  await maybeArbitrate(firedClauses, packageRoot)

  // Phase 3: spawn leading serial → parallel fan-out → trailing serial (yaml order intent)。
  const modeLabel =
    serialN > 0 && parallelN > 0 ? 'serial+parallel' : serialN > 0 ? 'serial' : 'parallel'
  console.log(`Firing ${firedClauses.length} sub in ${modeLabel}:`)
  const fired: string[] = []
  // v3.1.0 / v3.2.0 / v3.3.0 — staged opt-in (super-master `/auto` UX, `--staged` flag only).
  // pauseFn defaults to readline stdin prompt at runtime (test DI override via opts.pauseFn)。
  // effectiveOpts may have auto-flipped pauseBetweenStages=true via pre-flight large complexity。
  const pauseHook = effectiveOpts.pauseBetweenStages
    ? (effectiveOpts.pauseFn ?? defaultPauseFn)
    : undefined
  for (const clause of serialLeading) {
    console.log(`  → ${clause.sub} (serial order=${clause.order ?? 0})`)
    await spawnSub(clause.sub)
    fired.push(clause.sub)
    if (pauseHook) await pauseHook(clause.sub)
  }
  const parallelResults = await Promise.allSettled(
    parallelClauses.map(async (clause) => {
      console.log(`  → ${clause.sub} (parallel)`)
      await spawnSub(clause.sub)
      return clause.sub
    }),
  )
  for (const r of parallelResults) {
    if (r.status === 'fulfilled') fired.push(r.value)
  }
  // issue #1 — surface parallel sub failures (fail-fast). allSettled waits for
  // every sibling (so in-flight work finishes), but a rejected parallel sub used
  // to be silently dropped — the master reported `Complete` minus that sub with
  // no error. Mirror the serial loop's throw-propagation: if any parallel sub
  // rejected, throw an aggregate so the master fails-fast (trailing serial subs
  // do not run) and the failure reaches the CLI exit code.
  const parallelFailures = parallelResults
    .map((r, i) =>
      r.status === 'rejected' ? { sub: parallelClauses[i]?.sub, reason: r.reason } : null,
    )
    .filter((x): x is { sub: string | undefined; reason: unknown } => x !== null)
  if (parallelFailures.length > 0) {
    const detail = parallelFailures
      .map((f) => `${f.sub}: ${f.reason instanceof Error ? f.reason.message : String(f.reason)}`)
      .join('; ')
    const message = `[${masterName} master] ${parallelFailures.length} parallel sub(s) failed — ${detail}`
    // A configured halt in any sibling keeps its yaml exit code through the
    // aggregate (the highest one wins), instead of degrading to a generic exit 1.
    const halts = parallelFailures
      .map((f) => f.reason)
      .filter((r): r is WorkflowHaltError => r instanceof WorkflowHaltError)
    if (halts.length > 0) {
      throw new WorkflowHaltError(message, Math.max(...halts.map((h) => h.exitCode)))
    }
    throw new Error(message)
  }
  for (const clause of serialTrailing) {
    console.log(`  → ${clause.sub} (serial order=${clause.order ?? 0})`)
    await spawnSub(clause.sub)
    fired.push(clause.sub)
    if (pauseHook) await pauseHook(clause.sub)
  }

  // Phase 5: skipped — 透明声明 sister fallback.yaml 铁律 1
  const skipped = gateEvalled.filter((g) => !g.passes).map((g) => g.clause.sub)
  console.log(`[${masterName} master] Complete: ${fired.length} fired, ${skipped.length} skipped.`)

  return { master: masterName, fired, skipped }
}
