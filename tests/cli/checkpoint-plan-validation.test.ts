// Phase 92 — `checkpoint start --plan` rejects structurally incomplete or
// inconsistent generated /task plans BEFORE any write.
//
// gates.ts emits a deterministic shape when the tdd-gate fires: task-test in
// fire carrying `mandatory: true`, ordered BEFORE task-code, with task-code
// present in fire or skip. A --plan missing the entry's marker, ordering the
// RED step after implementation, or dropping the implementation step entirely
// is not what the planner emits — it is stale, hand-edited, or written by a
// tool that does not know the chain. Seeding it would create a ledger the
// mandatory evidence chain cannot interpret, so the write is refused.
//
// Compatibility contract pinned here too:
//   - low-risk plans with the planner's gate=false task-test skip pass;
//   - an omitted or duplicate task-test, or any other task-test skip, is rejected;
//   - plans for other masters carry no task-chain entries and are out of scope;
//   - validation happens only at start — nothing retroactive on stored ledgers.
//
// All three seeding paths are covered: the normal direct start, the nested
// master expansion, and the --handoff-ready enrollment.
//
// Sister harness: tests/cli/checkpoint-plan-parallelism.test.ts.

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: vi.fn(async () => ({ checkpointPath: '/fake/path/task.json' })),
  completePhase: vi.fn(async () => undefined),
}))
vi.mock('../../src/checkpoint/evidence.js', () => ({
  checkArtifacts: vi.fn(async () => ({ status: 'none_declared', found: [], missing: [] })),
  checkPlanningSync: vi.fn(async () => ({ status: 'verified', missing: [] })),
}))
vi.mock('../../src/checkpoint/state.js', () => ({
  mutateSubProgress: vi.fn(async () => undefined),
  mutateWorkflow: vi.fn(async () => undefined),
  readCurrentWorkflow: vi.fn(async () => null),
  writeCurrentWorkflow: vi.fn(async () => undefined),
  mutateStore: vi.fn(async () => undefined),
  enrollHandoffRun: vi.fn(async () => '/fake/handoff/task.json'),
}))
vi.mock('../../src/checkpoint/scale.js', () => ({
  collectScaleMetrics: vi.fn(async () => ({ changedFiles: 0, firedSubs: 0, requirements: 0 })),
  assessScale: vi.fn(() => 'light' as const),
}))

import { activatePhase } from '../../src/checkpoint/engineHook.js'
import {
  enrollHandoffRun,
  mutateSubProgress,
  mutateWorkflow,
  readCurrentWorkflow,
} from '../../src/checkpoint/state.js'
import { registerCheckpoint } from '../../src/cli/checkpoint.js'

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`)
  }
}

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ''
  let stderr = ''
  const exit = vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
    throw new ExitError(typeof code === 'number' ? code : 0)
  })
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    stdout += `${a.map(String).join(' ')}\n`
  })
  const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    stderr += `${a.map(String).join(' ')}\n`
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    stderr += `${a.map(String).join(' ')}\n`
  })
  const program = new Command().exitOverride()
  registerCheckpoint(program)
  let code = 0
  try {
    await program.parseAsync(['node', 'harnessed', ...argv])
  } catch (e) {
    if (e instanceof ExitError) code = e.code
    else {
      code = 1
      stderr += `${(e as Error).message}\n`
    }
  } finally {
    exit.mockRestore()
    log.mockRestore()
    err.mockRestore()
    warn.mockRestore()
  }
  return { code, stdout, stderr }
}

const VALID_MANDATORY_PLAN = {
  master: 'task',
  fire: [
    { sub: 'task-test', mode: 'serial', order: 2, gate: 'judgments.tdd-gate.x', mandatory: true },
    { sub: 'task-code', mode: 'serial', order: 3 },
    { sub: 'task-deliver', mode: 'serial', order: 4 },
  ],
  skip: [{ sub: 'task-clarify', reason: 'gate brainstorming = false' }],
}

const LOW_RISK_PLAN = {
  master: 'task',
  fire: [
    { sub: 'task-code', mode: 'serial', order: 3 },
    { sub: 'task-deliver', mode: 'serial', order: 4 },
  ],
  skip: [
    { sub: 'task-clarify', reason: 'gate brainstorming = false' },
    { sub: 'test', reason: 'gate judgments.tdd-gate.tdd-strongly-suggested.fires = false' },
  ],
}

const OMITTED_TEST_PLAN = {
  ...LOW_RISK_PLAN,
  skip: LOW_RISK_PLAN.skip.filter((entry) => entry.sub !== 'test'),
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readCurrentWorkflow).mockResolvedValue(null)
  vi.mocked(mutateWorkflow).mockImplementation(async (transform, onMissing) => {
    const state = await readCurrentWorkflow()
    if (state) vi.mocked(readCurrentWorkflow).mockResolvedValue(await transform(state))
    else await onMissing?.()
  })
})
afterEach(() => vi.restoreAllMocks())

describe('checkpoint start --plan — normal path validation', () => {
  it('accepts a consistent generated mandatory plan', async () => {
    const { code } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(VALID_MANDATORY_PLAN),
    ])
    expect(code).toBe(0)
    expect(mutateSubProgress).toHaveBeenCalled()
  })

  it('accepts a low-risk plan with the gate=false task-test skip', async () => {
    const { code } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(LOW_RISK_PLAN),
    ])
    expect(code).toBe(0)
    expect(mutateSubProgress).toHaveBeenCalled()
  })

  it('rejects starting task without a plan', async () => {
    const { code, stderr } = await runCli(['checkpoint', 'start', 'task'])
    expect(code).toBe(1)
    expect(stderr).toContain('--plan')
    expect(activatePhase).not.toHaveBeenCalled()
  })

  it.each([
    ['omitted', OMITTED_TEST_PLAN],
    [
      'omitted without master metadata',
      { fire: OMITTED_TEST_PLAN.fire, skip: OMITTED_TEST_PLAN.skip },
    ],
    [
      'duplicate fire',
      {
        ...VALID_MANDATORY_PLAN,
        fire: [...VALID_MANDATORY_PLAN.fire, VALID_MANDATORY_PLAN.fire[0]],
      },
    ],
    ['duplicate skip', { ...LOW_RISK_PLAN, skip: [...LOW_RISK_PLAN.skip, LOW_RISK_PLAN.skip[1]] }],
    ['both fire and skip', { ...VALID_MANDATORY_PLAN, skip: LOW_RISK_PLAN.skip }],
    [
      'explicit skip',
      {
        ...OMITTED_TEST_PLAN,
        skip: [
          { sub: 'test', reason: 'skipped via skip_subs (done interactively in main session)' },
        ],
      },
    ],
    [
      'unknown gate',
      {
        ...OMITTED_TEST_PLAN,
        skip: [
          {
            sub: 'test',
            reason:
              'gate judgments.tdd-gate.tdd-strongly-suggested.fires misconfigured (expression/context drift) — fail-closed, not fired',
          },
        ],
      },
    ],
  ])('rejects %s task-test before any write', async (_case, plan) => {
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toContain('task-test')
    expect(mutateWorkflow).not.toHaveBeenCalled()
    expect(activatePhase).not.toHaveBeenCalled()
    expect(mutateSubProgress).not.toHaveBeenCalled()
  })

  it('REJECTS a plan whose task-test fire entry lacks the mandatory marker — before any write', async () => {
    const plan = {
      ...VALID_MANDATORY_PLAN,
      fire: VALID_MANDATORY_PLAN.fire.map((f) =>
        f.sub === 'task-test' ? { sub: f.sub, mode: f.mode, order: f.order } : f,
      ),
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/mandatory/i)
    expect(mutateSubProgress).not.toHaveBeenCalled()
    expect(activatePhase).not.toHaveBeenCalled()
  })

  it('REJECTS a plan ordering task-test AFTER task-code', async () => {
    const plan = {
      ...VALID_MANDATORY_PLAN,
      fire: [
        { sub: 'task-code', mode: 'serial', order: 2 },
        { sub: 'task-test', mode: 'serial', order: 3, mandatory: true },
        { sub: 'task-deliver', mode: 'serial', order: 4 },
      ],
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/order|before|after/i)
    expect(mutateSubProgress).not.toHaveBeenCalled()
  })

  it('REJECTS a mandatory plan with no task-code in fire or skip (incomplete chain)', async () => {
    const plan = {
      master: 'task',
      fire: [
        { sub: 'task-test', mode: 'serial', order: 2, mandatory: true },
        { sub: 'task-deliver', mode: 'serial', order: 4 },
      ],
      skip: [],
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/task-code|incomplete/i)
    expect(mutateSubProgress).not.toHaveBeenCalled()
  })

  it('REJECTS a stray mandatory marker on a non-test entry', async () => {
    const plan = {
      ...VALID_MANDATORY_PLAN,
      fire: VALID_MANDATORY_PLAN.fire.map((f) =>
        f.sub === 'task-code' ? { ...f, mandatory: true } : f,
      ),
    }
    const { code } = await runCli(['checkpoint', 'start', 'task', '--plan', JSON.stringify(plan)])
    expect(code).toBe(1)
    expect(mutateSubProgress).not.toHaveBeenCalled()
  })

  it.each(['task-code', 'task-deliver'])('rejects %s in skip on a mandatory plan', async (sub) => {
    const plan = {
      ...VALID_MANDATORY_PLAN,
      fire: VALID_MANDATORY_PLAN.fire.filter((f) => f.sub !== sub),
      skip: [{ sub, reason: 'skipped via skip_subs (done interactively in main session)' }],
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toContain(sub)
  })

  it('non-task plans without chain entries are out of scope', async () => {
    const plan = {
      master: 'plan',
      fire: [{ sub: 'phase', mode: 'serial', order: 1 }],
      skip: [],
    }
    const { code } = await runCli(['checkpoint', 'start', 'plan', '--plan', JSON.stringify(plan)])
    expect(code).toBe(0)
  })
})

describe('checkpoint start --plan — nested master expansion validation', () => {
  const autoLedger = {
    schemaVersion: 'harnessed.current-workflow.v1',
    phase: 'auto',
    status: 'active',
    last_checkpoint_path: '/root/checkpoints/auto.json',
    started_at: '2026-10-30T00:00:00.000Z',
    sub_progress: [
      { sub: 'discuss', status: 'done', gate_fired: true, mode: 'serial', order: 1 },
      { sub: 'task', status: 'pending', gate_fired: true, mode: 'serial', order: 3 },
    ],
    // biome-ignore lint/suspicious/noExplicitAny: schema literal narrowing in a test fixture.
  } as any

  it('rejects an omitted task-test before expanding the nested ledger', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(autoLedger)
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(OMITTED_TEST_PLAN),
    ])
    expect(code).toBe(1)
    expect(stderr).toContain('task-test')
    expect(mutateWorkflow).not.toHaveBeenCalled()
    expect(activatePhase).not.toHaveBeenCalled()
  })

  it('expands a consistent nested mandatory plan', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(autoLedger)
    const { code } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(VALID_MANDATORY_PLAN),
    ])
    expect(code).toBe(0)
    expect(mutateWorkflow).toHaveBeenCalled()
  })

  it('REJECTS a malformed nested plan before the expansion write', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(autoLedger)
    const plan = {
      ...VALID_MANDATORY_PLAN,
      fire: VALID_MANDATORY_PLAN.fire.map((f) =>
        f.sub === 'task-test' ? { sub: f.sub, mode: f.mode, order: f.order } : f,
      ),
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/mandatory/i)
    expect(mutateWorkflow).not.toHaveBeenCalled()
    expect(activatePhase).not.toHaveBeenCalled()
  })
})

describe('checkpoint start --handoff-ready — enrollment validation', () => {
  it('rejects an omitted task-test before handoff enrollment', async () => {
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--handoff-ready',
      '--plan',
      JSON.stringify(OMITTED_TEST_PLAN),
    ])
    expect(code).toBe(1)
    expect(stderr).toContain('task-test')
    expect(enrollHandoffRun).not.toHaveBeenCalled()
  })

  it('enrolls a consistent mandatory plan', async () => {
    const { code } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--handoff-ready',
      '--plan',
      JSON.stringify(VALID_MANDATORY_PLAN),
    ])
    expect(code).toBe(0)
    expect(enrollHandoffRun).toHaveBeenCalled()
  })

  it('REJECTS a malformed plan before enrollment — no handoff run is written', async () => {
    const plan = {
      master: 'task',
      fire: [
        { sub: 'task-test', mode: 'serial', order: 2, mandatory: true },
        { sub: 'task-deliver', mode: 'serial', order: 4 },
      ],
      skip: [],
    }
    const { code, stderr } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--handoff-ready',
      '--plan',
      JSON.stringify(plan),
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/task-code|incomplete|mandatory/i)
    expect(enrollHandoffRun).not.toHaveBeenCalled()
  })

  it('still refuses a plan/master mismatch (pre-existing guard unaffected)', async () => {
    const { code } = await runCli([
      'checkpoint',
      'start',
      'task',
      '--handoff-ready',
      '--plan',
      JSON.stringify({ ...LOW_RISK_PLAN, master: 'verify' }),
    ])
    expect(code).toBe(1)
    expect(enrollHandoffRun).not.toHaveBeenCalled()
  })
})
