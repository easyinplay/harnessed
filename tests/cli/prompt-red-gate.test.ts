// Phase 92 — `harnessed prompt task-code` must verify an ACCEPTED RED before
// emitting the implementation prompt (RED-first).
//
// RED before implementation is enforced at the dispatch point: when the ledger
// carries a mandatory chain, the implementation prompt is refused unless the
// RED step is done + verified + complete + attempt-bound. Legacy chains without
// the marker are unaffected, and the gate never applies to any other sub.

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/state.js', () => ({
  mutateSubProgress: vi.fn(async () => undefined),
  mutateWorkflow: vi.fn(async () => undefined),
  withWorkflowEffects: vi.fn(async (fn: (s: unknown) => unknown) => fn(null)),
  readCurrentWorkflow: vi.fn(async () => null),
  writeCurrentWorkflow: vi.fn(async () => undefined),
  mutateStore: vi.fn(async () => undefined),
}))

import {
  mutateWorkflow,
  readCurrentWorkflow,
  withWorkflowEffects,
} from '../../src/checkpoint/state.js'
import { registerPrompt } from '../../src/cli/prompt.js'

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
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout += `${args.map(String).join(' ')}\n`
  })
  const err = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr += `${args.map(String).join(' ')}\n`
  })
  const program = new Command().exitOverride()
  registerPrompt(program)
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
  }
  return { code, stdout, stderr }
}

const ATTEMPT = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  owner: 'claude:repo::session',
  number: 0,
  result_file:
    '/proj/.harnessed/results/abc/task-test.attempt-123e4567-e89b-42d3-a456-426614174000.md',
  git_head: null,
}

const ledgerOf = (entries: unknown[]) =>
  ({
    schemaVersion: 'harnessed.current-workflow.v1',
    phase: 'task',
    status: 'active',
    last_checkpoint_path: null,
    started_at: '2026-01-01T00:00:00.000Z',
    sub_progress: entries,
    // biome-ignore lint/suspicious/noExplicitAny: schema literal narrowing in a test fixture.
  }) as any

const acceptedRed = {
  sub: 'task-test',
  status: 'done',
  gate_fired: true,
  mandatory: true,
  evidence_status: 'verified',
  completion_claim: 'complete',
  evidence: [{ path: '/proj/tdd-evidence.md', sha256: 'a'.repeat(64) }],
  result_attempt: { ...ATTEMPT, accepted_digest: 'b'.repeat(64) },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readCurrentWorkflow).mockResolvedValue(null)
  vi.mocked(mutateWorkflow).mockImplementation(async (transform) => {
    const state = await readCurrentWorkflow()
    if (state) vi.mocked(readCurrentWorkflow).mockResolvedValue(await transform(state))
  })
  vi.mocked(withWorkflowEffects).mockImplementation(async (fn) => {
    fn(await readCurrentWorkflow())
  })
})
afterEach(() => vi.restoreAllMocks())

describe('prompt task-code — mandatory RED gate', () => {
  it('emits the prompt when the chain is mandatory and RED is accepted', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([acceptedRed]))
    const { code, stdout } = await runCli(['prompt', 'task-code', '--task', 'implement add'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('REFUSES when RED is still pending — implementation may not start before tests', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...acceptedRed, status: 'pending', result_attempt: { ...ATTEMPT } }]),
    )
    const { code, stdout, stderr } = await runCli([
      'prompt',
      'task-code',
      '--task',
      'implement add',
    ])
    expect(code).toBe(1)
    expect(stdout).not.toContain('You are a')
    expect(stderr).toMatch(/RED|task-test/i)
  })

  it('REFUSES when RED was --force-overridden', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...acceptedRed, evidence_status: 'overridden' }]),
    )
    const { code, stderr } = await runCli(['prompt', 'task-code'])
    expect(code).toBe(1)
    expect(stderr).toMatch(/overridden|verified|RED/i)
  })

  it('REFUSES when RED failed', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...acceptedRed, status: 'failed', result_attempt: null }]),
    )
    const { code } = await runCli(['prompt', 'task-code'])
    expect(code).toBe(1)
  })

  it('does NOT gate legacy chains (no mandatory marker — back-compat)', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ sub: 'task-test', status: 'pending', gate_fired: true }]),
    )
    const { code, stdout } = await runCli(['prompt', 'task-code'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('does NOT gate when there is no ledger at all', async () => {
    const { code, stdout } = await runCli(['prompt', 'task-code'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('never gates the RED step itself (task-test prompt is always issuable)', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ sub: 'task-test', status: 'pending', gate_fired: true, mandatory: true }]),
    )
    const { code, stdout } = await runCli(['prompt', 'task-test'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('never gates unrelated subs in a mandatory chain', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...acceptedRed, status: 'pending', result_attempt: { ...ATTEMPT } }]),
    )
    const { code, stdout } = await runCli(['prompt', 'task-clarify'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })
})

describe('prompt task-deliver — mandatory GREEN gate', () => {
  const acceptedGreen = {
    sub: 'task-code',
    status: 'done',
    gate_fired: true,
    evidence_status: 'verified',
    completion_claim: 'complete',
    evidence: [{ path: '/proj/tdd-evidence.md', sha256: 'b'.repeat(64) }],
    result_attempt: { ...ATTEMPT, accepted_digest: 'c'.repeat(64) },
  }

  it('emits the prompt when the chain is mandatory and GREEN is verified', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([acceptedRed, acceptedGreen]))
    const { code, stdout } = await runCli(['prompt', 'task-deliver', '--task', 'ship widget'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('REFUSES when task-code is still pending — delivery may not start before verified GREEN', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([acceptedRed, { sub: 'task-code', status: 'pending', gate_fired: true }]),
    )
    const { code, stdout, stderr } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(1)
    expect(stdout).not.toContain('You are a')
    expect(stderr).toMatch(/GREEN|task-code/i)
  })

  it('REFUSES when task-code is missing from the ledger entirely', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([acceptedRed]))
    const { code, stderr } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(1)
    expect(stderr).toMatch(/task-code|missing/i)
  })

  it('REFUSES when GREEN was --force-overridden', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([acceptedRed, { ...acceptedGreen, evidence_status: 'overridden' }]),
    )
    const { code, stderr } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(1)
    expect(stderr).toMatch(/overridden|verified|GREEN/i)
  })

  it('REFUSES when GREEN completion claim is not complete', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([acceptedRed, { ...acceptedGreen, completion_claim: 'not_provided' }]),
    )
    const { code } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(1)
  })

  it('does NOT gate legacy chains (no mandatory marker — back-compat)', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        { sub: 'task-test', status: 'done', gate_fired: true },
        { sub: 'task-code', status: 'pending', gate_fired: true },
      ]),
    )
    const { code, stdout } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })

  it('does NOT gate when there is no ledger at all', async () => {
    const { code, stdout } = await runCli(['prompt', 'task-deliver'])
    expect(code).toBe(0)
    expect(stdout).toContain('You are a')
  })
})
