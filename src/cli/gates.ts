// src/cli/gates.ts — `harnessed gates <master>` plan command.
//
// Evaluates which sub-workflows fire for a master orchestrator and prints a
// JSON plan to stdout. NO spawning — pure gate evaluation (mirror of
// src/workflow/masterOrchestrator.ts gate eval loop, lines 121-165) so callers
// (slash commands / main CC session) can decide spawn order themselves.
//
// Fail-soft per ADR 0029: gate eval THROW → fire the sub (operational fault is
// not a judgment to skip), emit console.warn. Parallelism eval THROW →
// escalate_to_teams=false (conservative default).

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Command } from 'commander'
import { parse as parseYaml } from 'yaml'
import { checkPathSafe } from '../manifest/lib/path-guard.js'
import { getAssetsRoot } from '../platform/assetsRoot.js'
import { defaultRunDeps, type RunDeps } from '../platform/runDeps.js'
import { isStaticGateConfigError } from '../workflow/exprBuilder.js'
import { resolveJudgmentGate } from '../workflow/judgmentResolver.js'
import { resolveSkipVeto } from '../workflow/skipGate.js'
import { matchSkipSub, warnUnmatchedSkips } from '../workflow/skipSubs.js'
import { checkAgentTeams, resolveAgentTeamsStatus } from './lib/checkAgentTeams.js'
import { detectHeadless } from './lib/detectHeadless.js'
import { buildDefaultGateContext, mergeGateContext } from './lib/gateContext.js'

/** Shared with `harnessed facts` so the two commands can never disagree about
 *  what a master is (T2.1: facts feeds gates — a divergent whitelist would make
 *  one of them silently unusable). */
export const GATE_MASTERS = ['auto', 'discuss', 'plan', 'task', 'verify', 'ship'] as const

// v4.22.0 dogfood — 'ship' was a real master (workflows/ship/auto/workflow.yaml,
// Phase 21) missing from this whitelist since it shipped: `gates ship` errored
// unknown-master, so /ship-auto step 2 was unexecutable (built-but-unwired class).
// ship is NOT in /auto's fire chain (post-verify manual stage) — direct-call only.
const VALID_MASTERS = new Set<string>(GATE_MASTERS)

// v4.1 — stage masters (recursable). `auto` is the super-master; its fired subs
// that are themselves stage masters must be recursed (harnessed gates <sub>),
// not prompt+spawned. research/retro are standalone leaves (not masters).
const STAGE_MASTERS = new Set(['discuss', 'plan', 'task', 'verify'])

const PARALLELISM_GATE = 'judgments.parallelism-gate.agent-teams-upgrade.fires'

interface RawOpts {
  task?: string
  // 4.22.0 — repeatable flag (commander accumulator); each value may itself be
  // comma-separated. Pre-fix a plain option kept only the LAST --skip-sub.
  skipSub?: string[]
  context?: string
  // T2.1 D-3 — path to a JSON context file. Exists because Windows quoting of
  // nested JSON on a shell command line has bitten this project repeatedly
  // (PowerShell + Git Bash double-escaping); `harnessed facts --out` writes it.
  contextFile?: string
}

interface DelegationClause {
  sub: string
  gate?: string
  skip_gate?: string
  mode?: string
  order?: number
  /** Phase 92 — when true and the clause fires, the sub is mandatory: skip_subs
   *  cannot remove it and the fire entry carries the marker into the ledger. */
  mandatory?: boolean
}

interface FireEntry {
  sub: string
  order?: number
  mode?: string
  gate?: string
  // v4.1 — true when this sub is itself a stage master (has its own auto/workflow.yaml).
  // The CC main session must RECURSE (harnessed gates <sub>) instead of prompt+spawn,
  // since `harnessed prompt <master>` returns a dispatcher prompt, not leaf work.
  is_master?: boolean
  /** Phase 92 — fired under a mandatory delegation clause; `checkpoint start
   *  --plan` persists this onto the ledger entry (seedLedger). */
  mandatory?: boolean
}

interface SkipEntry {
  sub: string
  reason: string
}

interface GatesPlan {
  master: string
  fire: FireEntry[]
  skip: SkipEntry[]
  parallelism: {
    escalate_to_teams: boolean
    reason: string | null
    /** Phase 86 — can THIS host form a team right now? (env / settings.json probe) */
    teams_active: boolean
    /** Phase 86 — the parallel shape this plan actually asks for. */
    transport: 'subagent' | 'teammate'
    /** Phase 86 — completion of a parallel sub is proven by its result file. */
    result_contract: 'result-file'
    /** Phase 86 — the result-file wait is bounded (never an open-ended hang). */
    bounded_wait: boolean
  }
}

/** Exported so `harnessed facts` resolves the SAME yaml `harnessed gates` will
 *  read — a second copy of this join is exactly how facts could start describing
 *  a different file than the one that gets evaluated. */
export function resolveMasterYamlPath(master: string, packageRoot: string): string {
  return master === 'auto'
    ? resolve(packageRoot, 'workflows', 'auto', 'workflow.yaml')
    : resolve(packageRoot, 'workflows', master, 'auto', 'workflow.yaml')
}

/** `harnessed gates <master>` orchestration body (extracted 4.31.0 eval Slice A
 *  wave 0 — behavior-preserving; always terminates via deps.exit). The eval
 *  runner drives this export so trap scenarios exercise the REAL fire/skip
 *  assembly, --skip-sub alias matching, and the 4.23.2 fail-closed/fail-soft
 *  split — not a reimplementation. */
export async function runGatesPlan(
  master: string,
  raw: RawOpts,
  deps: RunDeps = defaultRunDeps,
): Promise<void> {
  if (!VALID_MASTERS.has(master)) {
    deps.error(
      `error: unknown master '${master}'. Expected one of: auto, discuss, plan, task, verify, ship.`,
    )
    deps.exit(1)
    return
  }

  // P0-B — defense-in-depth: `master` feeds resolveMasterYamlPath path joins.
  // VALID_MASTERS already whitelists it, but guard for consistency with the
  // other CLI entry points.
  try {
    checkPathSafe(master)
  } catch {
    deps.error('error: invalid master name (path traversal rejected)')
    deps.exit(1)
    return
  }

  const packageRoot = getAssetsRoot()
  const yamlPath = resolveMasterYamlPath(master, packageRoot)

  let raw_yaml: string
  try {
    raw_yaml = await readFile(yamlPath, 'utf8')
  } catch (err) {
    deps.error(
      `error: failed to read master workflow.yaml at ${yamlPath} — ${(err as Error).message}`,
    )
    deps.exit(1)
    return
  }

  let parsed: unknown
  try {
    parsed = parseYaml(raw_yaml)
  } catch (err) {
    deps.error(`error: failed to parse ${yamlPath} — ${(err as Error).message}`)
    deps.exit(1)
    return
  }

  const delegates = (parsed as { delegates_to?: unknown })?.delegates_to
  if (!Array.isArray(delegates) || delegates.length === 0) {
    deps.error(`error: master '${master}' workflow.yaml missing delegates_to[]`)
    deps.exit(1)
    return
  }
  const clauses = delegates as DelegationClause[]

  const task = typeof raw.task === 'string' ? raw.task : ''
  const stage = master

  // Build gate context: shared defaults → deep-merge --context-file → deep-merge
  // --context → add skip_subs. Order is load-bearing and documented in --help:
  // the file is the bulk facts payload (`harnessed facts --out`), the inline flag
  // is the human/agent's last-second override, so the command line wins.
  let ctx = buildDefaultGateContext(task, stage)
  if (typeof raw.contextFile === 'string' && raw.contextFile.length > 0) {
    let rawJson: string
    try {
      rawJson = await readFile(raw.contextFile, 'utf8')
    } catch (err) {
      deps.error(
        `error: failed to read --context-file at ${raw.contextFile} — ${(err as Error).message}`,
      )
      deps.exit(1)
      return
    }
    let extra: unknown
    try {
      extra = JSON.parse(rawJson)
    } catch (err) {
      deps.error(`error: --context-file is not valid JSON — ${(err as Error).message}`)
      deps.exit(1)
      return
    }
    // Accept BOTH a bare context object and the `harnessed facts` envelope
    // ({master, facts, hints, derived, usage}). One file format either way: the
    // model can hand back exactly what `harnessed facts --out` produced without
    // an unwrap step it could get wrong. No gate expression references `facts`,
    // so the discrimination is unambiguous.
    const unwrapped = unwrapFactsEnvelope(extra)
    if (unwrapped) ctx = mergeGateContext(ctx, unwrapped)
  }
  if (typeof raw.context === 'string' && raw.context.length > 0) {
    let extra: unknown
    try {
      extra = JSON.parse(raw.context)
    } catch (err) {
      deps.error(`error: --context is not valid JSON — ${(err as Error).message}`)
      deps.exit(1)
      return
    }
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
      // deep-merge so a partial {phase:{x:true}} doesn't wipe the other phase.* defaults.
      ctx = mergeGateContext(ctx, extra as Record<string, unknown>)
    }
  }
  const skipSubs = new Set(
    (Array.isArray(raw.skipSub) ? raw.skipSub : [])
      .flatMap((v) => v.split(','))
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  )
  ctx.skip_subs = [...skipSubs]

  const fire: FireEntry[] = []
  const skip: SkipEntry[] = []

  // Gate eval loop — mirror masterOrchestrator.ts gate eval loop (no spawn).
  const matchedSkips = new Set<string>()
  for (const clause of clauses) {
    // 4.23.2 (issue #5 defect 2) — accept the flattened `<master>-<sub>`
    // alias users see in fire[] / slash commands (verify-paranoid → paranoid).
    const skipHit = matchSkipSub(skipSubs, clause.sub, master)
    if (skipHit !== null) {
      matchedSkips.add(skipHit)
      // Phase 92 — a mandatory clause cannot be removed by skip_subs when it
      // would fire. Unlike the legacy branch below, the gate IS evaluated here:
      // the refusal depends on whether the sub would actually fire (a mandatory
      // sub whose gate is false needs no protection — it is skipped anyway).
      // Interactive completion of a mandatory sub is not honourable evidence:
      // the chain requires attempt-bound RED/GREEN artifacts, so the skip is
      // refused loudly and the sub fires.
      if (clause.mandatory === true) {
        let wouldFire = true
        if (clause.gate) {
          try {
            wouldFire = await resolveJudgmentGate(clause.gate, ctx, packageRoot)
            if (wouldFire) {
              const veto = await resolveSkipVeto(clause.skip_gate, ctx, packageRoot)
              if (veto) wouldFire = false
            }
          } catch (e) {
            if (master === 'task' && clause.sub === 'test') {
              deps.error(`mandatory TDD gate evaluation failed: ${(e as Error).message}`)
              deps.exit(1)
              return
            }
            // Mirror the main loop exactly: a static config error is fail-closed
            // (the sub would NOT fire, so there is nothing mandatory to protect),
            // while an operational fault is ADR 0029 fail-soft (sub fires → the
            // refusal holds).
            wouldFire = !isStaticGateConfigError(e)
          }
        }
        if (wouldFire) {
          deps.warn(
            `⚠️ skip_subs '${skipHit}' REFUSED for mandatory sub ${clause.sub} — a fired mandatory sub ` +
              'cannot be skipped or done interactively (the evidence chain requires attempt-bound artifacts). Firing it.',
          )
          fire.push(fireEntry(clause, master))
          continue
        }
      }
      skip.push({
        sub: clause.sub,
        reason: 'skipped via skip_subs (done interactively in main session)',
      })
      continue
    }
    if (!clause.gate) {
      fire.push(fireEntry(clause, master))
      continue
    }
    try {
      const passes = await resolveJudgmentGate(clause.gate, ctx, packageRoot)
      if (!passes) {
        // gate false → not run, and the skip_gate is NOT consulted: a veto can
        // only ever remove work the gate already elected to do.
        skip.push({ sub: clause.sub, reason: `gate ${clause.gate} = false` })
        continue
      }
      // T2.1 D-5 — the ❌ half of the judgment finally evaluates. Never throws;
      // a faulty skip expression resolves to "no veto" (src/workflow/skipGate.ts).
      const veto = await resolveSkipVeto(clause.skip_gate, ctx, packageRoot)
      if (veto) skip.push({ sub: clause.sub, reason: veto })
      else fire.push(fireEntry(clause, master))
    } catch (e) {
      if (master === 'task' && clause.sub === 'test' && clause.mandatory === true) {
        deps.error(`mandatory TDD gate evaluation failed: ${(e as Error).message}`)
        deps.exit(1)
        return
      }
      if (isStaticGateConfigError(e)) {
        // 4.23.2 (issue #5 defect 1) — static gate-config drift (missing variable, `in`
        // against a missing/null member, or an unparseable expression) is a config
        // bug (expression ↔ gateContext drift), not an operational fault:
        // fail-open here made the most expensive sub the default path.
        // Fail-CLOSED + loud warn; ADR 0029 Amendment (4.23.2).
        deps.warn(
          `⚠️ master ${master} sub ${clause.sub} gate ${clause.gate} cannot be evaluated against the ` +
            `gate context (${(e as Error).message}). Treating as NOT fired ` +
            `(fail-closed for config errors) — fix the judgments yaml expression or supply ` +
            `the variable via --context / gateContext defaults.`,
        )
        skip.push({
          sub: clause.sub,
          reason: `gate ${clause.gate} misconfigured (expression/context drift) — fail-closed, not fired`,
        })
      } else {
        // ADR 0029 fail-soft — eval error is operational fault, not a judgment
        // to skip. Fire the sub as if the gate returned true; emit warn.
        deps.warn(
          `⚠️ master ${master} sub ${clause.sub} gate ${clause.gate} eval failed ` +
            `(${(e as Error).message}); firing sub as if gate=true (ADR 0029 fail-soft).`,
        )
        fire.push(fireEntry(clause, master))
      }
    }
  }
  if (
    master === 'task' &&
    fire.some((f) => f.sub === 'task-test' && f.mandatory === true) &&
    ['task-code', 'task-deliver'].some((sub) => !fire.some((f) => f.sub === sub))
  ) {
    deps.error(
      'mandatory TDD chain requires both task-code and task-deliver; neither may be skipped',
    )
    deps.exit(1)
    return
  }
  // Surface requested skip names that matched no clause (was a silent no-op).
  warnUnmatchedSkips(
    skipSubs,
    matchedSkips,
    master,
    clauses.map((c) => c.sub),
    (m) => deps.warn(m),
  )

  // Parallelism — agent-teams-upgrade routing gate (try/catch → conservative false).
  // 4.31.2 (issue #7): under headless `claude -p`, Agent Teams are session-scoped
  // (lost on /resume) and their background spawns leave orphan subprocesses whose
  // piped stdio blocks the host from exiting (the 11h hang). Suppress the upgrade
  // BEFORE evaluating the gate — never fire teams in headless.
  //
  // Phase 86 — the judgment gate says "this stage wants a team"; the probe says
  // whether THIS host can form one at all. CC 2.1.178+ only forms a team when
  // CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS is set (env or settings.json) — without
  // it the flag is a no-op and no team ever appears. An escalate_to_teams=true
  // handed to a host that cannot form a team is an instruction the orchestrator
  // cannot execute, so the capability gates the decision (fail-closed).
  const teamProbe = await checkAgentTeams()
  const teamsActive = resolveAgentTeamsStatus({
    envValue: teamProbe.envValue,
    settingsValue: teamProbe.settingsValue,
  }).active
  // The transport contract is CONSTANT: however the subs run, a parallel
  // sub-workflow is completed by its result file, and the wait for that file is
  // bounded. The orchestrator reads these two fields as a promise, not a hint.
  const parallelismContract = {
    teams_active: teamsActive,
    result_contract: 'result-file' as const,
    bounded_wait: true,
  }
  // `transport` is DERIVED from the decision: an escalated plan runs its subs
  // as teammates, every other plan runs them as a plain subagent fan-out.
  const parallelismBlock = (
    escalate: boolean,
    reason: string | null,
  ): GatesPlan['parallelism'] => ({
    escalate_to_teams: escalate,
    reason,
    ...parallelismContract,
    transport: escalate ? 'teammate' : 'subagent',
  })

  let parallelism: GatesPlan['parallelism']
  const hl = detectHeadless(process.env, Boolean(process.stdout.isTTY))
  if (hl.headless) {
    parallelism = parallelismBlock(
      false,
      'headless mode — Agent Teams are session-scoped, incompatible with -p (issue #7)',
    )
  } else {
    try {
      const escalate = await resolveJudgmentGate(PARALLELISM_GATE, ctx, packageRoot)
      if (!escalate) {
        parallelism = parallelismBlock(false, null)
      } else if (!teamsActive) {
        // Fail-closed — the gate fired, but this host cannot form a team. Say so
        // and route the orchestrator to the transport that always works.
        parallelism = parallelismBlock(false, 'agent-teams 未启用，不能成团，改用 subagent fan-out')
      } else {
        parallelism = parallelismBlock(true, 'agent-teams-upgrade gate fired')
      }
    } catch {
      // Fail-soft → conservative false (unchanged contract: an eval fault must
      // never hand the orchestrator a team it cannot form).
      parallelism = parallelismBlock(false, null)
    }
  }

  const result: GatesPlan = { master, fire, skip, parallelism }
  deps.log(JSON.stringify(result, null, 2))
  deps.exit(0)
  return
}

export function registerGates(program: Command): void {
  program
    .command('gates')
    .description(
      'Evaluate which sub-workflows fire for a master orchestrator (JSON plan, no spawn).',
    )
    .argument('<master>', 'master name: auto | discuss | plan | task | verify | ship')
    .option('--task <text>', 'task description (injected as gateContext.task)')
    .option(
      '--skip-sub <names>',
      'sub names to skip without gate eval (repeatable and/or comma-separated)',
      (v: string, prev: string[]) => [...prev, v],
      [] as string[],
    )
    .option('--context <json>', 'JSON object merged over the default gate context')
    .option(
      '--context-file <path>',
      'path to a JSON gate context (bare object OR a `harnessed facts` envelope). Merged BEFORE --context, so an inline --context wins on conflict. A null fact means "not provided" and keeps the default.',
    )
    .action(async (master: string, raw: RawOpts) => {
      await runGatesPlan(master, raw)
    })
}

/** T2.1 D-3 — accept both file shapes. Returns the mergeable context object, or
 *  null when the payload is not an object at all (arrays / scalars are ignored,
 *  matching the existing `--context` tolerance). */
function unwrapFactsEnvelope(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const facts = obj.facts
  if (facts && typeof facts === 'object' && !Array.isArray(facts)) {
    return facts as Record<string, unknown>
  }
  return obj
}

function fireEntry(clause: DelegationClause, master: string): FireEntry {
  // v4.1.2 BLOCKER fix — stage-master delegates_to[].sub are BARE names
  // (task → code/test/clarify/deliver; discuss → strategic/phase/subtask). But
  // role-prompts.yaml / resolveWorkflowYaml tier-3 / defaults.yaml are keyed by
  // the FLATTENED `<master>-<sub>` name (task-code, discuss-strategic). Emit the
  // flattened name so the command body's `harnessed prompt <sub>` resolves the
  // real role prompt + tools + disciplines instead of the generic fallback.
  //
  // The `auto` super-master is exempt: its delegates are already top-level names
  // (discuss/plan/task/verify masters → recursed; research/retro standalone) that
  // resolve as-is, so no prefix.
  const isMaster = STAGE_MASTERS.has(clause.sub)
  const sub = master !== 'auto' && !isMaster ? `${master}-${clause.sub}` : clause.sub
  const entry: FireEntry = { sub }
  if (clause.order !== undefined) entry.order = clause.order
  if (clause.mode !== undefined) entry.mode = clause.mode
  if (clause.gate !== undefined) entry.gate = clause.gate
  if (isMaster) entry.is_master = true
  // Phase 92 — propagate the mandatory marker so `checkpoint start --plan` can
  // persist the decision on the ledger entry.
  if (clause.mandatory === true) entry.mandatory = true
  return entry
}
