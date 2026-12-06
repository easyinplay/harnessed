import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildDefaultGateContext, mergeGateContext } from '../../src/cli/lib/gateContext.js'
import { resolveJudgmentGate } from '../../src/workflow/judgmentResolver.js'
import { _dispatchSkillStub, runWorkflow } from '../../src/workflow/run.js'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: async () => {},
  completePhase: async () => {},
}))
vi.mock('../../src/workflow/judgmentResolver.js', { spy: true })

const root = process.cwd()
const taskYaml = join(root, 'workflows/task/auto/workflow.yaml')
const RED =
  '# TDD evidence\n\n## RED\n`pnpm vitest run tests/widget.test.ts`\nTests  1 failed, 3 passed\n'
const GREEN = '\n## GREEN\n`pnpm vitest run tests/widget.test.ts`\nTests  4 passed\n'
const GREEN_ZH =
  '\n## GREEN（绿灯）\n命令：`pnpm vitest run tests/widget.test.ts`\n结果：4 项测试通过\n'

let project: string
let evidence: string
let dispatched: string[]

function runTask(
  risk = 'high',
  extra: Record<string, unknown> = {},
  pauseFn?: (stage: string) => Promise<void>,
) {
  return runWorkflow(
    taskYaml,
    {},
    {
      packageRoot: root,
      ...(pauseFn ? { masterOpts: { pauseBetweenStages: true, pauseFn } } : {}),
      gateContext: {
        ...mergeGateContext(buildDefaultGateContext('', 'task'), {
          subtask: {
            approaches: 1,
            has_api_contract: false,
            is_core_business_logic: false,
            is_algorithm: false,
            is_data_processing: false,
            reliability_required: false,
            regression_risk: risk,
          },
        }),
        ...extra,
      },
    },
  )
}

function worker(steps: Record<string, () => void>) {
  vi.spyOn(_dispatchSkillStub, 'fn').mockImplementation(async (_skill, _phase, opts) => {
    const name = opts?.workflowName ?? ''
    if (!dispatched.includes(name)) steps[name]?.()
    dispatched.push(name)
    return { status: 'ok', output: 'done' }
  })
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'harnessed-run-tddm-'))
  process.chdir(project)
  evidence = join(project, 'tdd-evidence.md')
  dispatched = []
  vi.mocked(resolveJudgmentGate).mockClear()
})

afterEach(() => {
  process.chdir(root)
  rmSync(project, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it.each([
  'code',
  'task-deliver',
])('does not complete when mandatory %s is skipped', async (skip) => {
  worker({ 'task-test': () => writeFileSync(evidence, RED) })
  await expect(runTask('high', { skip_subs: [skip] })).rejects.toThrow(/mandatory TDD chain/)
  expect(dispatched).not.toContain('task-deliver')
})

it('rejects mixed RED runner output plus an unrelated edit instead of accepting GREEN', async () => {
  worker({
    'task-test': () => writeFileSync(evidence, RED),
    'task-code': () => appendFileSync(evidence, '\nRuntime: 8 ms\n'),
  })
  await expect(runTask()).rejects.toThrow(/task\/code failed/)
  expect(dispatched).not.toContain('task-deliver')
})

it('does not accept a GREEN result written by the RED worker', async () => {
  worker({
    'task-test': () => writeFileSync(evidence, RED + GREEN),
    'task-code': () => appendFileSync(evidence, '\nRuntime: 8 ms\n'),
  })
  await expect(runTask()).rejects.toThrow(/task\/test failed/)
  expect(dispatched).not.toContain('task-code')
})

it('blocks unchanged RED evidence before dispatching code', async () => {
  writeFileSync(evidence, RED)
  worker({ 'task-test': () => writeFileSync(evidence, RED) })
  await expect(runTask()).rejects.toThrow(/task\/test failed/)
  expect(dispatched).not.toContain('task-code')
})

it('blocks replacement of accepted RED bytes before dispatching code', async () => {
  worker({ 'task-test': () => writeFileSync(evidence, RED) })
  await expect(
    runTask('high', {}, async (stage) => {
      if (stage === 'test') appendFileSync(evidence, GREEN)
    }),
  ).rejects.toThrow(/task\/code failed/)
  expect(dispatched).not.toContain('task-code')
})

it('rejects GREEN on a different path when RED was accepted from a nested phase', async () => {
  const phase = join(project, '.planning/phases/example')
  mkdirSync(phase, { recursive: true })
  worker({
    'task-test': () => writeFileSync(join(phase, 'tdd-evidence.md'), RED),
    'task-code': () => writeFileSync(evidence, RED + GREEN),
  })
  await expect(runTask()).rejects.toThrow(/task\/code failed/)
  expect(dispatched).not.toContain('task-deliver')
})

it('does not dispatch deliver if accepted GREEN bytes changed before dispatch', async () => {
  worker({
    'task-test': () => writeFileSync(evidence, RED),
    'task-code': () => appendFileSync(evidence, GREEN),
  })
  await expect(
    runTask('high', {}, async (stage) => {
      if (stage === 'code') appendFileSync(evidence, '\nReplaced before delivery\n')
    }),
  ).rejects.toThrow(/task\/deliver failed/)
  expect(dispatched).not.toContain('task-deliver')
})

it('rechecks accepted GREEN when deliver finishes', async () => {
  worker({
    'task-test': () => writeFileSync(evidence, RED),
    'task-code': () => appendFileSync(evidence, GREEN),
    'task-deliver': () => appendFileSync(evidence, '\nReplaced during delivery\n'),
  })
  await expect(runTask()).rejects.toThrow(/task\/deliver failed/)
  expect(dispatched).toContain('task-deliver')
})

it.each([
  ['English, root evidence', GREEN, false],
  ['Chinese, nested evidence', GREEN_ZH, true],
])('completes an honest chain with one gate decision (%s)', async (_label, green, nested) => {
  if (nested) {
    const phase = join(project, '.planning/phases/example')
    mkdirSync(phase, { recursive: true })
    evidence = join(phase, 'tdd-evidence.md')
  }
  worker({
    'task-test': () => writeFileSync(evidence, RED),
    'task-code': () => appendFileSync(evidence, green),
  })
  await expect(runTask()).resolves.toMatchObject({ status: 'complete' })
  expect([...new Set(dispatched)]).toEqual(['task-test', 'task-code', 'task-deliver'])
  expect(
    vi.mocked(resolveJudgmentGate).mock.calls.filter(([ref]) => ref.includes('tdd-gate')),
  ).toHaveLength(1)
})

it('does not turn a mandatory gate error into an exemption', async () => {
  worker({})
  await expect(runTask('high', { subtask: null })).rejects.toThrow(/mandatory|subtask/i)
  expect(dispatched).not.toContain('task-code')
})

it('keeps low-risk and standalone execution independent of evidence', async () => {
  worker({})
  await expect(runTask('low', { skip_subs: ['code'] })).resolves.toMatchObject({
    status: 'complete',
  })
  expect([...new Set(dispatched)]).toEqual(['task-deliver'])
  await expect(
    runWorkflow(
      join(root, 'workflows/task/test/workflow.yaml'),
      {},
      {
        packageRoot: root,
        gateContext: buildDefaultGateContext('', 'task'),
      },
    ),
  ).resolves.toMatchObject({ status: 'complete' })
  expect(dispatched).toContain('task-test')
})
