// Stale-artifact evidence guard at `harnessed checkpoint complete` (RED-first).
//
// The contract under test:
//   - an artifact whose mtime predates the workflow start cannot satisfy the guard
//     (it belongs to an earlier run or task): complete is BLOCKED, exit 1, and the
//     message names the file;
//   - `--force` keeps ONE meaning: an audited override that still completes;
//   - a fresh artifact completes as before;
//   - a result file that does not belong to the current dispatch is rejected with a
//     message that names the current attempt id and its expected result file.
//
// Harness mirrors tests/cli/checkpoint-mandatory-tdd.test.ts (mocked engineHook /
// evidence / state / scale).

import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: vi.fn(async () => ({ checkpointPath: '/fake/verify-code-review.json' })),
  completePhase: vi.fn(async () => undefined),
}))
vi.mock('../../src/checkpoint/evidence.js', async () => {
  const actual = (await vi.importActual(
    '../../src/checkpoint/evidence.js',
  )) as typeof import('../../src/checkpoint/evidence.js')
  return {
    ...actual,
    checkArtifacts: vi.fn(async () => ({
      status: 'none_declared',
      found: [],
      missing: [],
      stale: [],
    })),
    checkPlanningSync: vi.fn(async () => ({ status: 'verified', missing: [] })),
  }
})
vi.mock('../../src/checkpoint/state.js', () => ({
  mutateSubProgress: vi.fn(async () => undefined),
  mutateWorkflow: vi.fn(async () => undefined),
  readCurrentWorkflow: vi.fn(async () => null),
  writeCurrentWorkflow: vi.fn(async () => undefined),
  mutateStore: vi.fn(async () => undefined),
}))
vi.mock('../../src/checkpoint/scale.js', () => ({
  collectScaleMetrics: vi.fn(async () => ({ changedFiles: 0, firedSubs: 0, requirements: 0 })),
  assessScale: vi.fn(() => 'light' as const),
}))

import { completePhase } from '../../src/checkpoint/engineHook.js'
import { checkArtifacts } from '../../src/checkpoint/evidence.js'
import { mutateWorkflow, readCurrentWorkflow } from '../../src/checkpoint/state.js'
import { registerCheckpoint } from '../../src/cli/checkpoint.js'
import { resultArtifactPath, resultAttemptOwner } from '../../src/cli/lib/resultArtifact.js'

class ExitError extends Error {
  code: number
  constructor(code: number) {
    super(`process.exit(${code})`)
    this.code = code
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

const STARTED_AT = '2026-01-01T00:00:00.000Z'

const ledgerOf = (entries: unknown[]) =>
  ({
    schemaVersion: 'harnessed.current-workflow.v1',
    phase: 'verify',
    status: 'active',
    last_checkpoint_path: null,
    started_at: STARTED_AT,
    sub_progress: entries,
    // biome-ignore lint/suspicious/noExplicitAny: schema literal narrowing in a test fixture.
  }) as any

const pendingReview = () => ({
  sub: 'verify-code-review',
  status: 'pending',
  gate_fired: true,
})

let cwd: string
let originalCwd: string

beforeEach(() => {
  vi.clearAllMocks()
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harnessed-stale-cli-')))
  originalCwd = process.cwd()
  process.chdir(cwd)
  vi.mocked(checkArtifacts).mockResolvedValue({
    status: 'none_declared',
    found: [],
    missing: [],
    stale: [],
  })
  vi.mocked(readCurrentWorkflow).mockResolvedValue(null)
  vi.mocked(mutateWorkflow).mockImplementation(async (transform, onMissing) => {
    const state = await readCurrentWorkflow()
    if (state) vi.mocked(readCurrentWorkflow).mockResolvedValue(await transform(state))
    else await onMissing?.()
  })
})
afterEach(() => {
  process.chdir(originalCwd)
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  vi.restoreAllMocks()
})

describe('checkpoint complete — stale artifact', () => {
  it('blocks when the declared artifact predates the workflow start', async () => {
    const abs = join(cwd, 'code-review-report.md')
    vi.mocked(checkArtifacts).mockResolvedValue({
      status: 'verified',
      found: [{ path: abs, sha256: 'a'.repeat(64) }],
      missing: [],
      stale: [abs],
    })
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingReview()]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'verify-code-review',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/stale/i)
    expect(stderr).toContain(abs)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('--force overrides the stale block as an audited override', async () => {
    const abs = join(cwd, 'code-review-report.md')
    vi.mocked(checkArtifacts).mockResolvedValue({
      status: 'verified',
      found: [{ path: abs, sha256: 'a'.repeat(64) }],
      missing: [],
      stale: [abs],
    })
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingReview()]))
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'verify-code-review',
      '--result',
      '<promise>COMPLETE</promise>',
      '--force',
    ])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalled()
  })

  it('completes when no artifact is stale', async () => {
    const abs = join(cwd, 'code-review-report.md')
    vi.mocked(checkArtifacts).mockResolvedValue({
      status: 'verified',
      found: [{ path: abs, sha256: 'a'.repeat(64) }],
      missing: [],
      stale: [],
    })
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingReview()]))
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'verify-code-review',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalled()
  })
})

describe('checkpoint complete — foreign result file', () => {
  it('names the current attempt id and its expected result file', async () => {
    const id = '123e4567-e89b-42d3-a456-426614174000'
    const expected = resultArtifactPath('verify-code-review', cwd, id)
    const otherId = '223e4567-e89b-42d3-a456-426614174000'
    const foreign = resultArtifactPath('verify-code-review', cwd, otherId)
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        {
          ...pendingReview(),
          result_attempt: {
            id,
            owner: resultAttemptOwner(),
            number: 0,
            result_file: expected,
            git_head: null,
          },
        },
      ]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'verify-code-review',
      '--result-file',
      foreign,
    ])
    expect(code).toBe(1)
    expect(stderr).toContain(id)
    expect(stderr).toContain(expected)
    expect(completePhase).not.toHaveBeenCalled()
  })
})
