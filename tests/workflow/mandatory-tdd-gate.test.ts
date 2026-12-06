// Phase 92 — mandatory TDD gate decision (RED-first).
//
// The approved plan upgrades TDD from "strongly suggested" to MANDATORY for
// core business logic / algorithms / data processing / high regression risk /
// reliability-required subtasks, including the explicit `core_logic` /
// `algorithm` subtask types:
//
//   - any mandatory signal (5 OR-chain arms OR type in [core_logic, algorithm])
//     → the test sub fires and is NON-SKIPPABLE
//   - a type label (crud / ui_polish / docs_only) can NO LONGER veto a mandatory
//     signal — high-risk CRUD must still run TDD
//   - low-risk crud / ui_polish / docs_only with NO mandatory signal stay exempt
//   - `--skip-sub test` / skip_subs is REFUSED when the mandatory gate fires:
//     the sub fires anyway, with a loud warning
//   - a fired mandatory sub carries `mandatory: true` in the gates plan fire
//     entry, so the decision persists into the ledger at `checkpoint start`
//
// Both engines (harnessed gates / runMasterOrchestrator) are exercised against
// ONE temp assets root, sister tests/workflow/skip-gate-path-parity.test.ts.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { taskPlanViolations } from '../../src/checkpoint/ledger.js'
import { runGatesPlan } from '../../src/cli/gates.js'
import { buildDefaultGateContext, mergeGateContext } from '../../src/cli/lib/gateContext.js'
import { captureRunDeps, ExitError } from '../../src/platform/runDeps.js'
import { _clearJudgmentCache } from '../../src/workflow/judgmentResolver.js'
import { runMasterOrchestrator, type SpawnDriver } from '../../src/workflow/masterOrchestrator.js'

const MASTER = 'task'

let root: string
let prevOverride: string | undefined

interface GatesPlanJson {
  fire: { sub: string; mandatory?: boolean; order?: number }[]
  skip: { sub: string; reason: string }[]
}

/** Copy the REAL task master + tdd-gate judgment into the temp root, so this
 *  suite tracks the shipped expressions instead of a paraphrase. */
async function writeRealAssets(): Promise<void> {
  const { readFileSync } = await import('node:fs')
  const realRoot = join(process.cwd(), 'workflows')
  for (const rel of [
    join('judgments', 'tdd-gate.yaml'),
    // clarify's gate lives here too: without it the eval throws and ADR 0029
    // fail-soft FIRES clarify on every run, polluting the spawn-order assertions.
    join('judgments', 'subtask-gate.yaml'),
    join(MASTER, 'auto', 'workflow.yaml'),
  ]) {
    const dest = join(root, 'workflows', rel)
    mkdirSync(join(dest, '..'), { recursive: true })
    writeFileSync(dest, readFileSync(join(realRoot, rel), 'utf8'), 'utf8')
  }
}

async function gatesPlan(
  ctxOverrides: Record<string, unknown>,
  extraArgs: { skipSub?: string[] } = {},
): Promise<{ plan: GatesPlanJson; stderr: string[] }> {
  const { deps, stdout, stderr } = captureRunDeps()
  try {
    await runGatesPlan(
      MASTER,
      {
        context: JSON.stringify(ctxOverrides),
        ...(extraArgs.skipSub ? { skipSub: extraArgs.skipSub } : {}),
      },
      deps,
    )
  } catch (e) {
    if (!(e instanceof ExitError)) throw e
  }
  return { plan: JSON.parse(stdout.join('\n').trim()) as GatesPlanJson, stderr }
}

async function orchestratorRun(ctxOverrides: Record<string, unknown>): Promise<{
  fired: string[]
  skipped: string[]
  spawnOrder: string[]
  warnings: string[]
}> {
  const ctx = mergeGateContext(
    buildDefaultGateContext('', MASTER),
    ctxOverrides,
  ) as unknown as Record<string, unknown>
  const spawnOrder: string[] = []
  const spawn: SpawnDriver = async (_m, sub) => {
    spawnOrder.push(sub)
  }
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const r = await runMasterOrchestrator('task', ctx, root, spawn)
    return {
      fired: r.fired,
      skipped: r.skipped,
      spawnOrder,
      warnings: warnSpy.mock.calls.map((c) => c.map(String).join(' ')),
    }
  } finally {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  }
}

/** Facts fixture with every mandatory signal explicitly OFF. */
const NO_SIGNALS = {
  is_core_business_logic: false,
  is_algorithm: false,
  is_data_processing: false,
  regression_risk: 'low',
  reliability_required: false,
}

const MANDATORY_CTX = {
  subtask: {
    approaches: 1,
    core_algorithm: false,
    has_api_contract: false,
    error_cost: 'low',
    ...NO_SIGNALS,
    regression_risk: 'high', // the single mandatory signal
    type: 'feature',
    lines: 80,
  },
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'harnessed-mandatory-tdd-'))
  prevOverride = process.env.HARNESSED_ASSETS_OVERRIDE
  process.env.HARNESSED_ASSETS_OVERRIDE = root
  _clearJudgmentCache()
  await writeRealAssets()
})

afterEach(() => {
  if (prevOverride === undefined) delete process.env.HARNESSED_ASSETS_OVERRIDE
  else process.env.HARNESSED_ASSETS_OVERRIDE = prevOverride
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('mandatory TDD gate — the type label cannot veto a mandatory signal', () => {
  it('high-risk CRUD fires the test sub in BOTH engines (no type-label veto)', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, type: 'crud' } }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(true)
    const orch = await orchestratorRun(ctx)
    expect(orch.fired).toContain('test')
  })

  it('explicit type core_logic alone fires the test sub', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'core_logic' } }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(true)
    const orch = await orchestratorRun(ctx)
    expect(orch.fired).toContain('test')
  })

  it('explicit type algorithm alone fires the test sub', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'algorithm' } }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(true)
  })

  it('ui_polish with a mandatory signal still fires (the label is not an exemption)', async () => {
    const ctx = {
      subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, is_algorithm: true, type: 'ui_polish' },
    }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(true)
  })

  it('low-risk crud with NO mandatory signal stays exempt in BOTH engines', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'crud', lines: 15 } }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(false)
    expect(plan.skip.find((s) => s.sub === 'test')).toEqual({
      sub: 'test',
      reason: 'gate judgments.tdd-gate.tdd-strongly-suggested.fires = false',
    })
    expect(taskPlanViolations(plan, MASTER)).toEqual([])
    const orch = await orchestratorRun(ctx)
    expect(orch.fired).not.toContain('test')
  })

  it('low-risk docs_only with NO mandatory signal stays exempt', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'docs_only' } }
    const { plan } = await gatesPlan(ctx)
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(false)
  })
})

describe('mandatory TDD gate — persistence into the plan', () => {
  it('a fired test entry carries mandatory: true in the gates plan', async () => {
    const { plan } = await gatesPlan(MANDATORY_CTX)
    const test = plan.fire.find((f) => f.sub === 'task-test')
    expect(test?.mandatory).toBe(true)
  })

  it('unconditional subs do NOT carry the mandatory marker', async () => {
    const { plan } = await gatesPlan(MANDATORY_CTX)
    const code = plan.fire.find((f) => f.sub === 'task-code')
    expect(code?.mandatory).toBeUndefined()
  })

  it('the test sub is ordered BEFORE code in the plan (RED before implementation)', async () => {
    const { plan } = await gatesPlan(MANDATORY_CTX)
    const test = plan.fire.find((f) => f.sub === 'task-test')
    const code = plan.fire.find((f) => f.sub === 'task-code')
    expect(test?.order).toBeDefined()
    expect(code?.order).toBeDefined()
    expect((test?.order ?? 0) < (code?.order ?? 0)).toBe(true)
  })
})

describe('mandatory TDD gate — explicit skip is refused when the gate fires', () => {
  it('harnessed gates: --skip-sub test does NOT remove the mandatory test sub, and warns loudly', async () => {
    const { plan, stderr } = await gatesPlan(MANDATORY_CTX, { skipSub: ['test'] })
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(true)
    expect(plan.skip.some((s) => s.sub === 'test')).toBe(false)
    expect(stderr.join('\n')).toMatch(/skip.*refus|mandatory|必跑/i)
  })

  it.each(['code', 'task-deliver'])('gates refuses a mandatory plan that skips %s', async (sub) => {
    const { deps, stdout, stderr } = captureRunDeps()
    await expect(
      runGatesPlan(MASTER, { context: JSON.stringify(MANDATORY_CTX), skipSub: [sub] }, deps),
    ).rejects.toBeInstanceOf(ExitError)
    expect(stdout).toEqual([])
    expect(stderr.join('\n')).toMatch(/mandatory TDD chain/)
  })

  it('runMasterOrchestrator: skip_subs test does NOT remove the mandatory test sub', async () => {
    const ctx = { ...MANDATORY_CTX, skip_subs: ['test'] }
    const orch = await orchestratorRun(ctx)
    expect(orch.fired).toContain('test')
    expect(orch.skipped).not.toContain('test')
  })

  it('--skip-sub test still works when the gate does NOT fire (nothing mandatory to protect)', async () => {
    // low-risk: test would be skipped by the gate anyway — the point is the
    // refusal logic must not error or fire anything spurious.
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'crud' } }
    const { plan } = await gatesPlan(ctx, { skipSub: ['test'] })
    expect(plan.fire.some((f) => f.sub === 'task-test')).toBe(false)
    expect(plan.skip.find((s) => s.sub === 'test')?.reason).toContain('skipped via skip_subs')
    expect(taskPlanViolations(plan, MASTER)).toEqual([
      'task-test may be skipped only when the TDD gate evaluated to false',
    ])
  })
})

describe('mandatory TDD gate — ordering (RED before implementation)', () => {
  it('orchestrator spawns test BEFORE code in a mandatory chain', async () => {
    const orch = await orchestratorRun(MANDATORY_CTX)
    expect(orch.spawnOrder).toEqual(['test', 'code', 'deliver'])
  })

  it('low-risk chain keeps code → deliver with no test at all', async () => {
    const ctx = { subtask: { ...MANDATORY_CTX.subtask, ...NO_SIGNALS, type: 'crud' } }
    const orch = await orchestratorRun(ctx)
    expect(orch.spawnOrder).toEqual(['code', 'deliver'])
  })
})
