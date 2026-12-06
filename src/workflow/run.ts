// run.ts — D-03 WIRED + D-04 PUSH + W0.2 (master detect + disciplines wedge) + W1.5
// (1 phase-level hook: before-spawn per RESEARCH-disciplines § 4.4;
//  after-output removed 4.34.0 and before-commit removed 4.42.0 — neither was ever
//  reachable; output-style scoping lives in `harnessed prompt`)。
// Phase v3.4.4 — _dispatchSkillStub.fn production default rewired to real sdkSpawn
// (was literal '<stub for X>'). DI seam preserved for tests.
// Phase v3.4.4 (Phase 3) — _dispatchSkillStub.fn now conditionally wraps sdkSpawn
// in ralphLoopWrap when phase opt-in (max_iterations / fallback / upstream='ralph-loop'
// signal); else single-shot per Phase 2. max-iter resolved via gateContext.maxIterations
// (CLI flag) → phase.max_iterations → 20, clamped 100.
// Phase v3.4.4 (Phase 4) — buildAgentDef enriched with role-prompts.yaml lookup
// + workflowName plumbed through MaxIterFallbackCtx (replaces hardcoded
// 'harnessed-run' literal at fallback site).
import { readFileSync } from 'node:fs'
import { dirname, join, resolve as pathResolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { activatePhase, completePhase } from '../checkpoint/engineHook.js'
import { checkArtifacts } from '../checkpoint/evidence.js'
import { readCurrentWorkflow, pause as statePause } from '../checkpoint/state.js'
import {
  evaluateEvidenceFreshness,
  evaluateMandatoryGreenContent,
  evaluateMandatoryRedEvidence,
  snapshotEvidenceFloor,
  TDD_DELIVER_SUB,
  TDD_GREEN_SUB,
  TDD_RED_SUB,
  tddEvidenceRef,
} from '../checkpoint/tddMandatory.js'
// v16.0 Phase 65 T8 — the ONE upward import in this module. `{{ host.* }}` is a
// cross-surface render mechanism that already lives in src/cli/lib (beside the two
// install-time renderers); relocating it to the workflow layer would have to move
// generateCommands.ts / renderSkillTemplates.ts with it, which is its own refactor.
import { toHostId } from '../cli/lib/hostPrimitives.js'
import { renderRolePromptsForHost } from '../cli/lib/rolePromptHostRender.js'
import { loadDisciplinesForPhase } from '../discipline/enforcement/before-phase-execute.js'
import { arbitrateBeforeSpawn } from '../discipline/enforcement/before-spawn.js'
import { getLocale } from '../i18n/index.js'
import { detectPlatform } from '../platform/platform.js'
import { isStaticGateConfigError } from './exprBuilder.js'
import { isVetoed } from './governance.js'
import { resolveJudgmentGate } from './judgmentResolver.js'
import type { AgentDefinition } from './lib/agentDefinition.js'
import {
  type FallbackMaxIterationsExceededConfig,
  handleMaxIterationsExceeded,
  isComplete,
  MaxIterationsExceededError,
  ralphLoopWrap,
} from './lib/ralphLoop.js'
import { dispatchSpawn } from './lib/spawnDispatch.js'
import { classifySpawnError, type SpawnFailure } from './lib/spawnFailure.js'
import { loadPhases } from './loadPhases.js'
import {
  type MasterName,
  type MasterRunOpts,
  runMasterOrchestrator,
  type TaskTddRun,
} from './masterOrchestrator.js'
import { loadRolePrompts, type RolePrompt } from './rolePrompts.js'

export type { FallbackMaxIterationsExceededConfig } from './lib/ralphLoop.js'

const MASTER_NAMES: readonly MasterName[] = ['discuss', 'plan', 'task', 'verify', 'auto']

/** Phase v3.4.4 (Phase 3) — ralph-loop default cap (sister src/routing/engine.ts:88). */
const RALPH_DEFAULT_MAX_ITER = 20
/** Phase v3.4.4 (Phase 3) — ralph-loop hard upper bound (sister workflows/defaults.yaml:103
 *  + Phase 2.2 STRIDE T-2.2-05 DoS mitigation). */
const RALPH_HARD_UPPER_LIMIT = 100

export interface WorkflowRunResult {
  status: 'complete' | 'paused-veto' | 'failed'
  phasesRun: number
  lastPhaseId?: string
  /** Phase ids whose `gate` resolved false → skipped (D-04 + D-11 v2 consume). */
  skippedPhases?: string[]
}

/** D-03 WIRED stub spawner;W1.5 — Optional target additive default undefined。
 *  Exported for test injection (W1.5 fixture vi.spyOn override stub shape to fire hook path)。 */
export interface DispatchStubResult {
  status: 'ok' | 'fail'
  output: string
  decision?: string
  target?: 'chat' | 'file' | 'commit-message'
  /** v3.5.0 Phase 2 — Option 1-Lite escalation signal from spawned subagent.
   *  When true, runWorkflow emits stderr hint suggesting user open Agent Teams
   *  in main Claude Code session (D3). */
  needsTeamsEscalation?: boolean
  escalationReason?: string
  /** v16.0 Phase 66 T3 — which of the five named spawn failures this was, when
   *  the phase failed because the spawn did. Present ONLY for a spawn failure:
   *  a ralph-loop max-iterations exhaustion is a loop outcome, not a spawn one.
   *
   *  Before this field the catch below flattened every exception into one
   *  string and the kind was unrecoverable downstream. Writing it into the leaf
   *  ledger is T4 (checkpoint schema + runCheckpointFail); this task stops at
   *  "the classification is no longer lost". */
  failure?: SpawnFailure
}
/** v3.5.0 Phase 2 — Option 1-Lite escalation rules injected via
 *  criticalSystemReminder_EXPERIMENTAL (already piped through sdkReconcile.ts
 *  L54-56 into spawned subagent prompt). Self-contained natural-language
 *  transcription of workflows/judgments/parallelism-gate.yaml agent-teams-upgrade
 *  fires_when. A spawned subagent CANNOT form a team itself (the SDK does not expose
 *  the team APIs, and upstream forbids nested teams outright — a teammate cannot spawn
 *  teammates); it ONLY signals via structured_output.needs_teams_escalation.
 *  See PHASE-2-SPEC.md § D2 for design rationale + spike result. */
export const ESCALATION_RULES = `If during this task you detect ANY of the following 5 conditions, set \`needs_teams_escalation: true\` in your structured output and fill \`escalation_reason\` with the trigger name + one-sentence specifics. These are signals to the human user in the main Claude Code session — do NOT attempt to spawn teammates or call SendMessage yourself (the Agent Teams surface is not available to you, and upstream forbids nested teams: only the lead session can manage a team).

Five triggers (any one suffices):

1. **teammate_send_message_needed** — the task requires two or more subagents to exchange messages mid-task (e.g., reconciling API contract proposals across frontend and backend), not just fan-out + report.

2. **subagent_context_overflow** — your context budget is filling and a separate subagent is needed to take over a portion of the work.

3. **shared_task_list** — multiple subagents need to coordinate self-assignment from a shared task list (not pre-partitioned work).

4. **opposing_hypothesis_debate** — the task requires two subagents to defend opposing hypotheses to a lead arbiter (e.g., root-cause debugging where two competing theories need separate evidence-gathering).

5. **fullstack_three_way** — the task is a synchronized fullstack push (frontend + backend + tests) requiring API contract alignment across three roles simultaneously.

If none of the five apply, omit \`needs_teams_escalation\` (defaults to false) and proceed normally.`

/** v3.6.0 Phase 3 — Transparent-skip rule injection (P0b 下半, Audit §
 *  fallback 三条铁律 "拿不准 → 倾向跳过 + 透明声明"). Sister to ESCALATION_RULES
 *  above, appended to the same `criticalSystemReminder_EXPERIMENTAL` field via
 *  `${ESCALATION_RULES}\n\n${TRANSPARENT_SKIP_RULES}` in buildAgentDef. Spawned
 *  subagent reads the rule + emits the verbatim skip message when gate context
 *  is ambiguous instead of silent execution.
 *  See workflows/disciplines/operational.yaml `transparent-skip-on-low-confidence`
 *  rule (prompt-injected) for the discipline-layer declaration. */
export const TRANSPARENT_SKIP_RULES = `When you encounter a phase gate or routing decision where the input context is missing key fields, default-valued, or contradictory, do NOT proceed silently. Instead, skip the phase and emit a one-line transparent explanation:

  "Skipped <phase>, because <reason>. Tell me if you actually need it."
  (中文: "这次跳过了 <phase>, 因为 <reason>. 如果你认为需要请明说.")

This applies to: strategic-layer review skip / phase-layer clarification skip / subtask-brainstorming skip / TDD enforcement skip / Agent Teams escalation skip. Chain-isolation rule: skipping one layer does NOT mandate skipping subsequent layers — each layer is independently evaluated.`

/** v3.6.0 Phase 4 — Agent Teams prevention checklist injection (P1b). Spawned
 *  subagent doesn't have Team APIs (SDK v0.3.142 doesn't expose them), so this
 *  is signal/discipline only — when subagent signals escalation via
 *  needs_teams_escalation, the user/main-session opens the team, and this
 *  checklist reminds spawned subagent (and by signal propagation, the user)
 *  of the 4 防呆 rules.
 *
 *  Source: ~/.claude/rules/agent-teams.md "防呆清单" (4 items) — paraphrased
 *  for prompt injection (NOT verbatim user-private file).
 *
 *  See PHASE-4-SPEC.md § D1 for design rationale + prompt-budget impact (~200
 *  tokens, total criticalSystemReminder_EXPERIMENTAL ~670 tokens). */
export const AGENT_TEAMS_PREVENTION_RULES = `If you signal needs_teams_escalation=true, ALSO advise the user on these 4 Agent Teams prevention rules in your escalation_reason or summary (the user will be the one spawning teammates and calling SendMessage; remind them upfront):

1. **Session-scoped**: Teams live only in the current Claude Code session. \`/resume\` loses all teammates. Do not treat teams as persistent state — finish team work within one session. A team forms implicitly on the first background \`Agent(...)\` teammate spawn; there is no create step (CC 2.1.178+ removed the create/delete tools).

2. **Stop every teammate before finishing**: ask each teammate to shut down BY NAME (e.g. "ask the researcher teammate to shut down") — it is a request, so the teammate finishes its current tool call first and may reject with a reason; confirm it actually stopped. The team's shared directories are cleaned up automatically at session exit, so there is no separate teardown step, but a teammate left running keeps consuming tokens. This is a hard rule, not advisory.

3. **Token cost estimation**: Before creating a team, estimate \`team_cost ≈ N_teammates × N_rounds × avg_tokens_per_round + N_teammates × initial_brief_tokens\`. Compare to subagent fan-out cost (\`≈ N_subagents × (initial_brief + summary_tokens)\`). Only open a team when \`team_cost < 2 × subagent_cost\` — otherwise prefer fan-out.

4. **Brief must be self-contained**: Each teammate launches WITHOUT main-session context. The Agent() prompt must include enough background, file paths, success criteria, and counter-positions so the teammate can work independently. Generic prompts produce shallow output.`

/** v3.6.0 Phase 4 — Combined critical-system-reminder string injected into
 *  spawned subagent prompt. Composition order (sister Phase 3 chain extended):
 *    1. ESCALATION_RULES (v3.5.0 Phase 2) — 5 Agent Teams escalation triggers
 *    2. TRANSPARENT_SKIP_RULES (v3.6.0 Phase 3) — fallback 三条铁律 transparent
 *       skip discipline (skip + explanation > silent execution on low-confidence)
 *    3. AGENT_TEAMS_PREVENTION_RULES (v3.6.0 Phase 4) — Agent Teams 防呆 4 项
 *       (session-scoped / cleanup mandatory / token-cost / self-contained brief)
 *  Both paths in buildAgentDef (rolePrompt found + conservative fallback) inject
 *  this combined string into criticalSystemReminder_EXPERIMENTAL.
 *  Logical order: 识别 (ESCALATION) → confidence judge (TRANSPARENT_SKIP) →
 *  prevention discipline (AGENT_TEAMS_PREVENTION). */
/** v3.8.0 P1 — Conditional RULES inject. Map rule name → RULES const for
 *  per-phase dynamic chain construction. Adding a new rule: add const above +
 *  entry here + (optional) default-list. Unknown names silently skipped at
 *  runtime for forward compatibility. */
const RULES_MAP: Record<string, string> = {
  escalation: ESCALATION_RULES,
  'transparent-skip': TRANSPARENT_SKIP_RULES,
  'agent-teams-prevention': AGENT_TEAMS_PREVENTION_RULES,
}

/** v3.8.0 P1 — Default RULES injected when phase yaml omits `injects_rules`.
 *  ~470 tokens (escalation ~320 + transparent-skip ~150). Agent Teams
 *  prevention (~200 tokens) opt-in for phases that genuinely involve Team
 *  escalation (task-deliver / task-test / verify-multispec — see their
 *  workflow.yaml). Weighted-avg across 24 sub-workflows ≈ 512 tokens/spawn
 *  vs v3.6.0 Phase 4 全 670 → ~24% reduction. */
const DEFAULT_INJECTS_RULES = ['escalation', 'transparent-skip'] as const

/** v3.8.0 P1 — Build `criticalSystemReminder_EXPERIMENTAL` string from rule
 *  name list. Empty/undefined list → DEFAULT_INJECTS_RULES. Unknown rule
 *  names silently filtered (forward-compat). */
function buildCriticalReminder(injectsRules?: readonly string[]): string {
  const rules = injectsRules ?? DEFAULT_INJECTS_RULES
  return rules
    .map((name) => RULES_MAP[name])
    .filter((rule): rule is string => rule !== undefined)
    .join('\n\n')
}

/** Phase v3.4.4 (Phase 4) — build an AgentDefinition for a workflow phase skill,
 *  enriched via `workflows/role-prompts.yaml` when a matching entry exists.
 *
 *  Lookup chain (D-3):
 *    1. rolePrompts[skillName] — phase id direct hit (e.g. '01-fan-out' on the
 *       rare case the phase id IS keyed in role-prompts.yaml).
 *    2. rolePrompts[workflowName] — sub-workflow name hit (e.g. phase id
 *       '01-review' inside `verify-paranoid/workflow.yaml` → 'verify-paranoid'
 *       keyed in role-prompts.yaml). This is the common path.
 *    3. Conservative 2-field stub fallback (Phase 2 behavior) — applies for
 *       standalone non-master phases that lack any role-prompt entry.
 *
 *  When found, splices `responsibility` + `checklist` + `severity` + `specialist`
 *  into the prompt body. `modelTierOverride` (B-10 escape hatch from
 *  `--model-tier inherit`) is applied to the AgentDefinition `model` field when
 *  set (sourced from `gateContext.modelTierOverride`).
 *
 *  v3.5.0 Phase 2 Wave 1 — BOTH code paths (rolePrompt found OR fallback stub)
 *  now also inject `criticalSystemReminder_EXPERIMENTAL: ESCALATION_RULES` so
 *  spawned subagents uniformly know when to signal Agent Teams escalation.
 *
 *  v3.6.0 Phase 3 Wave 3 — both code paths now inject CRITICAL_SYSTEM_REMINDER
 *  (= ESCALATION_RULES + TRANSPARENT_SKIP_RULES appended) so spawned subagents
 *  ALSO follow the fallback 三条铁律 "拿不准 → 倾向跳过 + 透明声明" discipline.
 *
 *  v3.6.0 Phase 4 Wave 1 — added AGENT_TEAMS_PREVENTION_RULES (P1b) so spawned
 *  subagents, when signaling needs_teams_escalation=true, ALSO remind the user
 *  of the 4 Agent Teams 防呆 rules.
 *
 *  v3.8.0 P1 — `criticalSystemReminder_EXPERIMENTAL` is now built dynamically via
 *  `buildCriticalReminder(injectsRules)`. Callers can pass phase-specific rule
 *  list; absent → DEFAULT_INJECTS_RULES (escalation + transparent-skip, ~470
 *  tokens). Phases declaring `injects_rules: [escalation, transparent-skip,
 *  agent-teams-prevention]` in workflow.yaml get the 670-token full chain.
 *  ~24% weighted-avg token reduction vs unconditional v3.6.0 Phase 4 behavior. */
export function buildAgentDef(
  skillName: string,
  rolePrompts?: Record<string, RolePrompt>,
  workflowName?: string,
  modelTierOverride?: string,
  injectsRules?: readonly string[],
): AgentDefinition {
  const rp = rolePrompts?.[skillName] ?? (workflowName ? rolePrompts?.[workflowName] : undefined)
  const criticalReminder = buildCriticalReminder(injectsRules)
  if (!rp) {
    // Conservative fallback (Phase 2 behavior) for phase ids not in role-prompts.yaml.
    return {
      description: `harnessed workflow phase: ${skillName}`,
      prompt: `You are executing the '${skillName}' workflow phase. Follow the phase intent and emit a structured COMPLETE signal when done.`,
      criticalSystemReminder_EXPERIMENTAL: criticalReminder,
      ...(modelTierOverride ? { model: modelTierOverride } : {}),
    } as AgentDefinition
  }
  const checklist = rp.checklist.length
    ? `\n\nChecklist:\n${rp.checklist.map((c, i) => `  ${i + 1}. ${c}`).join('\n')}`
    : ''
  const prompt = [
    `You are a ${rp.specialist}.`,
    ``,
    rp.responsibility.trim(),
    checklist,
    ``,
    `Severity scale: ${rp.severity}`,
    ``,
    `Emit a structured COMPLETE signal when done.`,
  ].join('\n')
  return {
    description: rp.description,
    prompt,
    criticalSystemReminder_EXPERIMENTAL: criticalReminder,
    ...(modelTierOverride ? { model: modelTierOverride } : {}),
  } as AgentDefinition
}

/** Phase v3.4.4 (Phase 3) — ralph-loop opt-in detection per phase. Returns true when
 *  any of: phase.max_iterations declared, phase.fallback.max_iterations_exceeded
 *  declared, phase.upstream === 'ralph-loop'. Default OFF (single-shot sdkSpawn)
 *  for phases without any ralph-loop yaml signal — preserves Phase 2 behavior for
 *  the 7 phases that lack the signal (e.g. task-code/02-progress, verify-design/01).
 *
 *  Exported for unit-testability + so Phase 3 Commit 3's wrap-conditional inside
 *  `_dispatchSkillStub.fn` can reuse the same predicate (single source of truth). */
export function isRalphLoopOptIn(phase: unknown): boolean {
  if (!phase || typeof phase !== 'object') return false
  const p = phase as Record<string, unknown>
  if (p.max_iterations !== undefined && p.max_iterations !== null) return true
  if (p.upstream === 'ralph-loop') return true
  const fb = p.fallback as Record<string, unknown> | undefined
  if (fb?.max_iterations_exceeded !== undefined) return true
  return false
}

/** Phase v3.4.4 (Phase 3) — max-iter resolution chain (CLI flag → phase yaml → 20),
 *  clamped at hard_upper_limit 100. Reads gateContext.maxIterations (Number, set
 *  by src/cli/run.ts:84 from `--max-iterations <n>`) + phase.max_iterations (yaml
 *  Number OR pre-resolved JINJA String → coerce via parseInt).
 *
 *  Priority (high → low):
 *    1. gateContext.maxIterations (CLI flag)
 *    2. phase.max_iterations (yaml Number OR coerced String — literal overrides only)
 *    3. fromDefaults (workflows/defaults.yaml ralph_max_iterations.<workflow>.<phase>)
 *    4. RALPH_DEFAULT_MAX_ITER (hardcoded 20)
 *
 *  Result clamped to [1, RALPH_HARD_UPPER_LIMIT (100)] regardless of source.
 *
 *  Exported for unit-testability + so Phase 3 Commit 3's call-site at L183 can
 *  pass the resolved value down to `_dispatchSkillStub.fn` opts.maxIter. */
export function resolveMaxIterations(
  phase: unknown,
  gateContext: Record<string, unknown>,
  fromDefaults?: number,
): number {
  const fromCli =
    typeof gateContext.maxIterations === 'number' ? gateContext.maxIterations : undefined
  let fromYaml: number | undefined
  if (phase && typeof phase === 'object') {
    const raw = (phase as Record<string, unknown>).max_iterations
    if (typeof raw === 'number') fromYaml = raw
    else if (typeof raw === 'string') {
      const n = Number.parseInt(raw, 10)
      if (Number.isFinite(n) && n > 0) fromYaml = n
    }
  }
  // Phase 54 T0 — the defaults.yaml lookup. Same table `resolveAttemptBudget`
  // reads, and now the ONLY place per-phase ceilings come from: the yaml field
  // that used to carry `{{ defaults.ralph_max_iterations.X.Y }}` is gone,
  // because nothing ever resolved it (loadPhases interpolates `ph.invokes`
  // only, and interpolate's STRICT regex rejects dot-paths anyway) — all 21
  // refs silently fell through to RALPH_DEFAULT_MAX_ITER. A literal number in
  // yaml still wins, so a hand-written override keeps working.
  const fromTable =
    typeof fromDefaults === 'number' && Number.isFinite(fromDefaults) && fromDefaults > 0
      ? fromDefaults
      : undefined
  const chosen = fromCli ?? fromYaml ?? fromTable ?? RALPH_DEFAULT_MAX_ITER
  return Math.min(Math.max(1, chosen), RALPH_HARD_UPPER_LIMIT)
}

export const _dispatchSkillStub = {
  fn: async (
    skillName: string,
    phase?: unknown,
    opts?: {
      maxIter?: number
      fallback?: FallbackMaxIterationsExceededConfig
      workflowName?: string
      rolePrompts?: Record<string, RolePrompt>
      modelTierOverride?: string
    },
  ): Promise<DispatchStubResult> => {
    const optIn = isRalphLoopOptIn(phase)
    const spawnOnce = async (
      resumeSessionId?: string,
      onSessionId?: (id: string) => void,
    ): Promise<string> => {
      // v3.8.0 P1 — read optional phase.injects_rules (string[]) for conditional
      // RULES inject; absent → buildAgentDef applies DEFAULT_INJECTS_RULES.
      const injectsRules =
        phase &&
        typeof phase === 'object' &&
        'injects_rules' in phase &&
        Array.isArray((phase as Record<string, unknown>).injects_rules)
          ? ((phase as Record<string, unknown>).injects_rules as string[])
          : undefined
      // v16.0 Phase 66 T3b — one thin per-host hop (lib/spawnDispatch.ts):
      // claude keeps the in-process SDK query, codex gets the `codex exec`
      // subprocess. The claude call is forwarded verbatim, so this line is
      // behaviourally the `sdkSpawn(...)` it replaced.
      return dispatchSpawn(
        buildAgentDef(
          skillName,
          opts?.rolePrompts,
          opts?.workflowName,
          opts?.modelTierOverride,
          injectsRules,
        ),
        {
          expertName: skillName,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          ...(onSessionId ? { onSessionId } : {}),
        },
      )
    }

    let envelopeJson: string
    try {
      if (optIn) {
        const maxIter = opts?.maxIter ?? RALPH_DEFAULT_MAX_ITER
        envelopeJson = await ralphLoopWrap(spawnOnce, maxIter)
      } else {
        envelopeJson = await spawnOnce()
      }
    } catch (err) {
      // R20.10 c — explicit halt path: phase fallback config present → UX text +
      // WorkflowHaltError, which propagates to the CLI entry point (exit code there).
      if (err instanceof MaxIterationsExceededError && opts?.fallback) {
        // handleMaxIterationsExceeded throws WorkflowHaltError — never returns
        handleMaxIterationsExceeded(err, opts.fallback, {
          subtaskSummary: `phase ${skillName}`,
          // Phase 4 — plumbed actual workflow name (was hardcoded 'harnessed-run'
          // pre-Phase 4); falls back to literal when opts.workflowName absent
          // (preserves Phase 3 behavior for callers that don't pass workflowName).
          workflowName: opts.workflowName ?? 'harnessed-run',
          phaseId: skillName,
          maxIterations: opts?.maxIter ?? RALPH_DEFAULT_MAX_ITER,
        })
      }
      // Fail-soft per ADR 0029 — runtime emits failure but doesn't crash run loop.
      // v16.0 Phase 66 T3 — the kind now rides alongside the message instead of
      // being dissolved into it. `output` keeps its historical wording so the
      // rendered goldens and the existing assertions are untouched.
      const failure = classifySpawnError(err)
      return {
        status: 'fail',
        output:
          err instanceof MaxIterationsExceededError
            ? `ralph-loop max-iterations exceeded (${err.iterations}) for ${skillName}`
            : `sdkSpawn failed for ${skillName}: ${(err as Error).message}`,
        ...(failure ? { failure } : {}),
      }
    }

    const env = JSON.parse(envelopeJson) as {
      structured_output?: {
        status?: string
        // v3.5.0 Phase 2 — Option 1-Lite escalation signal fields (D3).
        needs_teams_escalation?: boolean
        escalation_reason?: string
      }
      text?: string
      result?: string
      subtype?: string
    }
    // issue #3 (direction C) — single SoT completion predicate. Was an inline
    // `status==='COMPLETE' || subtype==='success'` that disagreed with
    // ralphLoop.isComplete on the same envelope; both now share isComplete so a
    // PARTIAL/BLOCKED status is respected and an errored COMPLETE is not trusted.
    const status: 'ok' | 'fail' = isComplete(envelopeJson) ? 'ok' : 'fail'
    const escalation = env.structured_output?.needs_teams_escalation === true
    return {
      status,
      output: env.text ?? env.result ?? '',
      ...(env.structured_output?.status ? { decision: env.structured_output.status } : {}),
      ...(escalation
        ? {
            needsTeamsEscalation: true,
            ...(env.structured_output?.escalation_reason
              ? { escalationReason: env.structured_output.escalation_reason }
              : {}),
          }
        : {}),
    }
  },
}

/** Phase 54 T0 — per-phase iteration ceilings, read straight from
 *  `workflows/defaults.yaml`. The workflow yamls used to carry
 *  `{{ defaults.ralph_max_iterations.<workflow>.<phase> }}`, but nothing ever
 *  resolved it: `loadPhases` interpolates `ph.invokes` only, and `interpolate`'s
 *  STRICT regex rejects dot-paths and throws on any residual `{{ }}`. All 21
 *  refs reached `resolveMaxIterations` as literal strings, parsed to NaN, and
 *  fell through to 20 — a phase declaring 5 ran 20. The field is gone from the
 *  yamls now; this lookup is the single source, shared with
 *  `resolveAttemptBudget` (which reads the same table one level coarser).
 *
 *  Fail-soft: any read/parse trouble yields an empty table and every phase falls
 *  back to RALPH_DEFAULT_MAX_ITER, i.e. exactly today's behaviour. */
function loadMaxIterTable(packageRoot: string): Record<string, Record<string, number>> {
  try {
    const doc = parseYaml(
      readFileSync(join(packageRoot, 'workflows', 'defaults.yaml'), 'utf8'),
    ) as { ralph_max_iterations?: Record<string, Record<string, unknown>> } | null
    const out: Record<string, Record<string, number>> = {}
    for (const [wf, phases] of Object.entries(doc?.ralph_max_iterations ?? {})) {
      if (!phases || typeof phases !== 'object') continue
      const row: Record<string, number> = {}
      for (const [id, v] of Object.entries(phases)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) row[id] = v
      }
      out[wf] = row
    }
    return out
  } catch {
    return {}
  }
}

export interface RunWorkflowOpts {
  packageRoot?: string
  gateContext?: Record<string, unknown>
  masterOpts?: MasterRunOpts
  /** Set when this run is a sub spawned by a master orchestrator (the master's
   *  name). current-workflow.json is ONE global record: a sub must not replace it
   *  (activate) or flip it complete — the master owns it, and under a parallel
   *  fan-out sibling subs would otherwise clobber each other's record and the
   *  first sub to finish would mark the whole chain complete while the rest run.
   *  Subs still write their per-phase checkpoint envelopes. */
  subOf?: string
  /** @internal Shared only by the master and its recursive spawn driver. */
  taskTdd?: TaskTddRun
}

/** Run a workflow YAML to complete / paused-veto / failed (activate before veto per
 *  B-01)。W0.2: master detect → runMasterOrchestrator + disciplines wedge → gateContext。
 *  W1.5: 1 phase-level hook fire point (before-spawn)。 */
export async function runWorkflow(
  yamlPath: string,
  vars: Record<string, string>,
  opts: RunWorkflowOpts = {},
): Promise<WorkflowRunResult> {
  if ((await readCurrentWorkflow(true))?.handoff_authority) {
    throw new Error('headless execution is not supported for a handoff-ready run')
  }
  const parsed = loadPhases(yamlPath, vars)
  // packageRoot fallback: infer from yaml's parent-of-parent (cwd-swap safe).
  const yamlDir = dirname(pathResolve(yamlPath))
  const inferredRoot = pathResolve(yamlDir, '..', '..')
  const packageRoot = opts.packageRoot ?? inferredRoot
  const maxIterTable = loadMaxIterTable(packageRoot)
  // shallow-clone gateContext 避免 mutate caller object (W0.2 加 disciplines)。
  const gateContext: Record<string, unknown> = { ...(opts.gateContext ?? {}) }

  // Phase 4 — load role-prompts.yaml ONCE per workflow run (cached map for all
  // phases — NOT per-phase). Fail-soft per ADR 0029: missing yaml or parse error
  // → empty map (buildAgentDef falls back to conservative 2-field stub).
  let rolePrompts: Record<string, RolePrompt> = {}
  try {
    const wfDir = join(packageRoot, 'workflows')
    // v16.0 Phase 65 T8 — resolve the `{{ host.* }}` family for the harness this
    // process is RUNNING under (not an install target): these strings go straight
    // into a spawned agent's prompt. Loaded once per run, like the registry itself.
    rolePrompts = await renderRolePromptsForHost(await loadRolePrompts(wfDir), {
      workflowsDir: wfDir,
      host: toHostId(detectPlatform().id),
      locale: getLocale(),
    })
  } catch (err) {
    console.warn(
      `⚠️ loadRolePrompts failed (${(err as Error).message}); ` +
        'proceeding without role-prompt enrichment (ADR 0029 fail-soft).',
    )
  }

  // W0.2 — master vs sub detect: workflow ∈ 4 master + delegates_to non-empty → delegate。
  const workflowName = parsed.workflow
  const isMaster =
    'delegates_to' in parsed &&
    Array.isArray(parsed.delegates_to) &&
    parsed.delegates_to.length > 0 &&
    MASTER_NAMES.includes(workflowName as MasterName)
  // Only a top-level run owns the global workflow record (see RunWorkflowOpts.subOf).
  const ownsRecord = opts.subOf === undefined
  if (isMaster) {
    if (ownsRecord) await activatePhase(workflowName)
    const r = await runMasterOrchestrator(
      workflowName as MasterName,
      gateContext,
      packageRoot,
      undefined,
      opts.masterOpts,
    )
    if (ownsRecord) {
      await completePhase({
        phaseId: workflowName,
        status: 'complete',
        lastTask: `master ${workflowName} complete: ${r.fired.length} sub(s) fired`,
      })
    }
    return {
      status: 'complete',
      phasesRun: r.fired.length,
      ...(r.skipped.length > 0 ? { skippedPhases: r.skipped } : {}),
    }
  }

  // W0.2 — loadDisciplinesForPhase wedge: v3 sub yaml `disciplines_applied` 消费,
  // 6 default fallback;v1/v2 yaml 无 field 时 narrow 守 backwards-compat。Fail-soft 沿 ADR 0029。
  const disciplinesApplied =
    'disciplines_applied' in parsed && Array.isArray(parsed.disciplines_applied)
      ? (parsed.disciplines_applied as readonly string[])
      : undefined
  try {
    const disciplines = await loadDisciplinesForPhase(disciplinesApplied, packageRoot)
    gateContext.disciplines = disciplines
  } catch (err) {
    console.warn(
      `⚠️ loadDisciplinesForPhase failed (${(err as Error).message}); ` +
        'proceeding without disciplines map (sister ADR 0029 fail-soft).',
    )
  }

  const skippedPhases: string[] = []
  // The invariant schema/workflow.ts documents — "every parsed yaml must have
  // phases[] OR delegates_to[]; the engine asserts in runWorkflow; BOTH absent →
  // fail-fast" — was never asserted. `phases ?? []` ran zero iterations and
  // returned {status:'complete', phasesRun:0}, so a misconfigured workflow went
  // GREEN in CI. Two shapes reach here with nothing to run: no phases at all, and
  // a yaml that carries delegates_to under a name that is not a master (so its
  // delegates are ignored). Both are configuration errors, not empty successes.
  if (!Array.isArray(parsed.phases) || parsed.phases.length === 0) {
    const hasDelegates =
      'delegates_to' in parsed &&
      Array.isArray(parsed.delegates_to) &&
      parsed.delegates_to.length > 0
    throw new Error(
      hasDelegates
        ? `workflow '${workflowName}' declares delegates_to but is not a master workflow (${MASTER_NAMES.join(', ')}), and has no phases — its delegates would be ignored`
        : `workflow '${workflowName}' has neither phases nor delegates_to — nothing would run`,
    )
  }
  const phases = parsed.phases
  const taskTdd = opts.subOf === 'task' ? opts.taskTdd : undefined
  const tddStage = taskTdd && [TDD_RED_SUB, TDD_GREEN_SUB, TDD_DELIVER_SUB].includes(workflowName)
  const evidenceRef = async () =>
    tddEvidenceRef((await checkArtifacts(TDD_RED_SUB, packageRoot)).found)
  const matches = (left: Awaited<ReturnType<typeof evidenceRef>>, right: typeof left) =>
    left !== undefined &&
    right !== undefined &&
    left.path === right.path &&
    left.sha256 === right.sha256
  const mandatoryFailure = async (
    message: string,
    phasesRun: number,
  ): Promise<WorkflowRunResult> => {
    await completePhase({
      phaseId: workflowName,
      status: 'complete',
      lastTask: `FAILED: mandatory TDD verification: ${message}`,
      transitionWorkflowComplete: false,
    })
    return { status: 'failed', phasesRun, lastPhaseId: phases[phasesRun - 1]?.id ?? phases[0]?.id }
  }
  let redFloor: Awaited<ReturnType<typeof snapshotEvidenceFloor>> | undefined
  for (let i = 0; i < phases.length; i++) {
    const ph = phases[i]
    if (!ph) continue
    if (ownsRecord) await activatePhase(ph.id)
    // Flip the workflow complete only on the LAST phase of a run that owns the
    // record. The default (true) marked a 4-phase workflow complete after phase 1,
    // so a crash between phases left a `complete` record for a half-run workflow.
    const transitionWorkflowComplete = ownsRecord && i === phases.length - 1

    // W1.5 — before-spawn arbitrate if `invokes_tools.length > 1` (K14 warn-not-halt)。
    //
    // 4.32.22 no-op fix (2 defects):
    //   1. `tier` was the tool NAME ('grill-with-docs'), never a priority.yaml
    //      `priority_hierarchy` entry → indexOf -1 for every entry → identity sort.
    //      Now we pass the capability name only; before-spawn resolves the tier
    //      from capabilities.yaml `impl`.
    //   2. The sorted array was discarded. It is now consumed below.
    //
    // Consumption semantics (deliberately narrow): `invokes_tools` is NOT spawned
    // by this engine — neither serially nor as a parallel fan-out. The phase
    // dispatch below spawns `ph.skills[0] ?? ph.id`; the declared tools are slash
    // commands the SPAWNED subagent may invoke. So there is no engine-side spawn
    // order for the arbitration to permute, and inventing one would change the
    // parallelism semantics. The arbitrated order is therefore surfaced as a
    // deterministic transparency line (sister masterOrchestrator-helpers
    // `emitGateTransparency` / `maybeArbitrate` warn), which is the honest
    // maximum until the tool-invocation path itself is wired.
    const invokesTools =
      'invokes_tools' in ph && Array.isArray(ph.invokes_tools) ? ph.invokes_tools : undefined
    if (invokesTools && invokesTools.length > 1) {
      try {
        const firedCaps = invokesTools.map((c) => ({ name: c.tool }))
        const arbitrated = await arbitrateBeforeSpawn(firedCaps, packageRoot)
        console.warn(
          `⚠️ phase ${ph.id} fires ${arbitrated.length} tools — priority-arbitrated order: ` +
            `${arbitrated.map((c) => (c.tier ? `${c.name} (${c.tier})` : c.name)).join(' > ')} ` +
            '(highest priority.yaml tier first; untiered capabilities keep declared ' +
            'order at the tail; K14 warn-not-halt).',
        )
      } catch (err) {
        console.warn(
          `⚠️ phase ${ph.id} before-spawn arbitrate failed (${(err as Error).message}); ` +
            'proceeding default tool order (K14 warn-not-halt).',
        )
      }
    }

    // D-04 lazy-read governance gate (1 read per phase boundary, NOT polling)。
    if (await isVetoed()) {
      await statePause()
      return { status: 'paused-veto', phasesRun: i, lastPhaseId: ph.id }
    }

    // v2 `phase.gate` 4-level ref pre-flight。Fail-soft per ADR 0029 (eval throw → warn + 视为 fired=true),
    // EXCEPT undefined-variable (static config bug) → fail-closed per ADR 0029 Amendment (4.23.2, issue #5).
    if ('gate' in ph && ph.gate && !(tddStage && ph.gate === taskTdd?.gate)) {
      let fires = true
      try {
        fires = await resolveJudgmentGate(ph.gate, gateContext, packageRoot)
      } catch (err) {
        if (isStaticGateConfigError(err)) {
          console.warn(
            `⚠️ phase ${ph.id} gate ${ph.gate} cannot be evaluated against the gate context ` +
              `(${(err as Error).message}) — a missing variable, \`in\` against a missing/null ` +
              `member, or an unparseable expression. Treating as NOT fired (fail-closed for ` +
              `config errors) — fix the judgments yaml expression or supply the fact via ` +
              `--context / gateContext defaults.`,
          )
          fires = false
        } else {
          console.warn(
            `⚠️ phase ${ph.id} gate ${ph.gate} eval failed (${(err as Error).message}); ` +
              'proceeding with phase as if gate fired=true (ADR 0029 fail-soft).',
          )
        }
      }
      if (!fires) {
        if (tddStage) return mandatoryFailure(`required phase ${ph.id} was skipped`, i)
        skippedPhases.push(ph.id)
        await completePhase({
          phaseId: ph.id,
          status: 'complete',
          lastTask: `phase ${ph.id} skipped: gate ${ph.gate} evaluated false`,
          transitionWorkflowComplete,
        })
        continue
      }
    }

    // v1 skills[0] OR v2/v3 phase id 作 skill name dispatch (narrow 'skills' in ph)。
    const skillName = ('skills' in ph && ph.skills?.[0]) || ph.id
    // Phase v3.4.4 (Phase 3) — resolve max-iter + extract fallback config from phase yaml
    // before dispatch; both consumed by _dispatchSkillStub.fn opts to gate ralph-loop wrap.
    const maxIter = resolveMaxIterations(ph, gateContext, maxIterTable[workflowName]?.[ph.id])
    const fallback =
      'fallback' in ph && ph.fallback?.max_iterations_exceeded
        ? (ph.fallback.max_iterations_exceeded as FallbackMaxIterationsExceededConfig)
        : undefined
    if (i === 0 && tddStage && taskTdd) {
      try {
        const ref = await evidenceRef()
        if (workflowName === TDD_RED_SUB) {
          redFloor = await snapshotEvidenceFloor(ref?.path)
        } else {
          const accepted = workflowName === TDD_GREEN_SUB ? taskTdd.red : taskTdd.green
          if (!matches(ref, accepted)) {
            return mandatoryFailure(
              'the accepted evidence path or SHA-256 is missing or changed before dispatch',
              i,
            )
          }
        }
      } catch (err) {
        return mandatoryFailure(`pre-dispatch evidence check failed: ${(err as Error).message}`, i)
      }
    }
    const r = await _dispatchSkillStub.fn(skillName, ph, {
      maxIter,
      ...(fallback ? { fallback } : {}),
      workflowName,
      rolePrompts,
      ...(typeof gateContext.modelTierOverride === 'string'
        ? { modelTierOverride: gateContext.modelTierOverride }
        : {}),
    })
    if (r.status !== 'ok') {
      // ── v16.0 Phase 66 T4 + issue #23 — carry the spawn classification onto the
      // leaf ledger.
      //
      // IN-PROCESS on purpose, not a shell-out to `harnessed checkpoint fail`: this
      // loop already writes its own terminal checkpoint below and already imports
      // src/checkpoint/state.js, so the kind travels the same way the checkpoint
      // does. The CLI's `--failure` flag (T4) covers the OTHER producer — the live
      // path, where the host's own session spawns and then calls the CLI.
      //
      // Keyed by `workflowName`, not `ph.id`: ledger entries are the flattened
      // `<master>-<sub>` names seeded by `checkpoint start --plan` (task-code),
      // while `ph.id` is a phase inside that sub (01-code).
      //
      // TRANSITION, not annotate (issue #23): the old annotate-only write left the
      // entry `pending` with fail_count 0, so BREAK-LOOP / BUDGET-EXHAUSTED could
      // never fire and every per-turn injection kept urging a retry of a sub whose
      // spawn failed deterministically. One `markSub(..., 'failed', {spawn_failure})`
      // does all three: the status transition, the counted attempt, and the kind —
      // ONE write, ONE count.
      //
      // Dynamic import + fail-soft (ADR 0029). Direct leaf runs may not have been
      // seeded by `checkpoint start --plan`, so the locked mutation upserts the
      // failed entry instead of dropping the only bounded-loop signal.
      if (r.failure) {
        try {
          const { mutateSubProgress } = await import('../checkpoint/state.js')
          const { markSub } = await import('../checkpoint/ledger.js')
          const failure = r.failure
          await mutateSubProgress((entries) => {
            if (!entries.some((e) => e.sub === workflowName)) {
              return [
                ...entries,
                {
                  sub: workflowName,
                  status: 'failed',
                  gate_fired: true,
                  fail_count: 1,
                  spawn_failure: failure,
                },
              ]
            }
            return markSub(entries, workflowName, 'failed', { spawn_failure: failure })
          })
        } catch (err) {
          console.warn(
            `⚠️ could not record spawn failure '${r.failure}' for ${workflowName} on the ledger ` +
              `(${(err as Error).message}); the terminal checkpoint below is unaffected.`,
          )
        }
      }
      // Record the failure (same `FAILED:` convention as `harnessed checkpoint fail`);
      // without it the ledger left this phase `active` forever. Never flips complete.
      await completePhase({
        phaseId: ph.id,
        status: 'complete',
        lastTask: `FAILED: phase ${ph.id}: ${r.output}`,
        transitionWorkflowComplete: false,
      })
      return { status: 'failed', phasesRun: i, lastPhaseId: ph.id }
    }

    // v3.5.0 Phase 2 — Option 1-Lite escalation hint to user (D4). spawned subagent
    // signaled one of 5 parallelism-gate.yaml agent-teams-upgrade triggers fired.
    // User in main Claude Code session decides whether to open Agent Teams
    // (a spawned subagent cannot form a team — no SDK surface + no nested teams). Non-blocking;
    // English-only per D5 default (i18n deferred to v3.6 if user requests).
    if (r.needsTeamsEscalation === true) {
      const reason = r.escalationReason ?? 'unspecified trigger'
      console.error(
        `⚠️ phase ${ph.id} suggests Agent Teams escalation — ${reason}. ` +
          'Consider forming a team in your main Claude Code session (spawn background teammates with the Agent tool) ' +
          'if continuing this work benefits from teammate coordination. ' +
          'See workflows/judgments/parallelism-gate.yaml for the 5 upgrade triggers.',
      )
    }

    // 4.34.0 — the after-output hook is GONE, not disabled. It was only reachable
    // when `r.target === 'chat'`, a field never assigned outside the test stub, on
    // a `harnessed run` path every SKILL forbids ("Do NOT pipe to `harnessed run`")
    // — so it executed zero times in the real orchestration. Its job (output-style
    // rules must constrain chat replies, NOT the files a subagent writes) is now
    // done at the only surface that actually reaches the model: the scope-grouped
    // discipline block in `harnessed prompt` (4.33.0 buildDisciplinesSection).
    // Deterministic doc-discipline checks moved to `harnessed check-docs` instead.

    // 4.42.0 — the before-commit hook is GONE, same reasoning as after-output above
    // (external review L11): it fired only when `r.triggers_commit === true`, a field
    // no production dispatch ever set, and even then it received `changedFiles: []`
    // and ran biome / read STATE.md in the harnessed PACKAGE root, not the user repo.
    // Commit-time rules reach the model through the discipline block in `harnessed
    // prompt`; STATE.md digest length is checked by `harnessed check-docs`.

    await completePhase({
      phaseId: ph.id,
      status: 'complete',
      lastTask: `phase ${ph.id} complete: ${r.output}`,
      transitionWorkflowComplete,
    })
  }
  // Publish accepted refs only after the worker and evidence checks both pass.
  if (taskTdd && tddStage) {
    try {
      const ref = await evidenceRef()
      if (!ref) return mandatoryFailure('tdd-evidence.md is missing', phases.length)
      if (workflowName === TDD_DELIVER_SUB) {
        if (!matches(ref, taskTdd.green)) {
          return mandatoryFailure(
            'accepted GREEN path or SHA-256 changed during delivery',
            phases.length,
          )
        }
      } else {
        const red = workflowName === TDD_RED_SUB
        if (!red && (ref.path !== taskTdd.red?.path || ref.sha256 === taskTdd.red.sha256)) {
          return mandatoryFailure(
            'GREEN must update the accepted RED file at the same path',
            phases.length,
          )
        }
        const findings = red
          ? await evaluateMandatoryRedEvidence(ref.path, { expectedSha256: ref.sha256 })
          : await evaluateMandatoryGreenContent(ref.path, ref.sha256)
        if (red) {
          if (!redFloor) return mandatoryFailure('RED freshness snapshot missing', phases.length)
          findings.push(...(await evaluateEvidenceFreshness(ref.path, redFloor, 'red')))
        }
        for (const f of findings) {
          if (f.kind === 'warn') console.warn(`⚠️ mandatory TDD warning (${f.id}): ${f.message}`)
        }
        const blocks = findings.filter((f) => f.kind === 'block')
        if (blocks.length) {
          return mandatoryFailure(
            blocks.map((f) => `${f.id}: ${f.message}`).join(' | '),
            phases.length,
          )
        }
        if (red) taskTdd.red = ref
        else taskTdd.green = ref
      }
    } catch (err) {
      return mandatoryFailure(`evidence check failed: ${(err as Error).message}`, phases.length)
    }
  }

  return {
    status: 'complete',
    phasesRun: phases.length,
    ...(skippedPhases.length > 0 ? { skippedPhases } : {}),
  }
}
