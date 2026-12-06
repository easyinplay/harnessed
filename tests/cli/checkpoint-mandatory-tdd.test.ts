// Phase 92 — mandatory TDD enforcement at `harnessed checkpoint complete` (RED-first).
//
// Sister harness: tests/cli/checkpoint-loop-guard.test.ts (same mocked engineHook /
// evidence / state). The tdd-evidence.md files are REAL temp files because the
// mandatory evaluation reads them; everything else stays mocked.
//
// The contract under test:
//   RED  — complete task-test in a mandatory chain: strict evidence (no SKIPPED,
//          red side required), and --force CANNOT override it.
//   GREEN — complete task-code in a mandatory chain: accepted RED required, the
//          same evidence file must have changed since RED acceptance and carry
//          both sides; --force cannot override either.
//   LEGACY — a chain without the mandatory marker keeps the old behavior.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: vi.fn(async () => ({ checkpointPath: '/fake/task-test.json' })),
  completePhase: vi.fn(async () => undefined),
}))
vi.mock('../../src/checkpoint/evidence.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/checkpoint/evidence.js')>(
    '../../src/checkpoint/evidence.js',
  )
  return {
    ...actual,
    checkArtifacts: vi.fn(async () => ({ status: 'none_declared', found: [], missing: [] })),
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

// NOTE — no tddBoundary mock here ON PURPOSE: the integration proof requires the
// REAL legacy boundary. The tests chdir into the per-test temp dir (never a git
// repo unless the test makes one), so the boundary's git-derived checks fail-open
// and only its mechanically-decidable content checks run. What is pinned:
//   - an honest red-only record at the mandatory RED completion is NOT blocked
//     (the evidence-one-sided suppression — the green side cannot exist yet);
//   - the suppression is NARROW: a legacy chain completion with the same red-only
//     record still blocks, and the test-file-deleted check still fires in
//     mandatory mode.

import { completePhase } from '../../src/checkpoint/engineHook.js'
import { checkArtifacts, hashFile } from '../../src/checkpoint/evidence.js'
import { mutateWorkflow, readCurrentWorkflow } from '../../src/checkpoint/state.js'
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

const RED_TEXT = [
  '# TDD evidence',
  '',
  '## Red',
  'test: tests/widget.test.ts',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: 2 failing assertions — expected add() to exist, received undefined',
  '',
].join('\n')

const GREEN_TEXT = [
  '# TDD evidence',
  '',
  '## Red',
  'test: tests/widget.test.ts',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: 2 failing assertions — expected add() to exist, received undefined',
  '',
  '## Green',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: all 2 tests passed after implementing add()',
  '',
].join('\n')

let cwd: string
let evidence: string
let originalCwd: string

beforeEach(async () => {
  vi.clearAllMocks()
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harnessed-tddm-cli-')))
  evidence = join(cwd, 'tdd-evidence.md')
  // The real boundary evaluates git state at process.cwd() — chdir into the
  // temp dir so the test never depends on the runner repo's dirty state.
  originalCwd = process.cwd()
  process.chdir(cwd)
  vi.mocked(checkArtifacts).mockResolvedValue({ status: 'none_declared', found: [], missing: [] })
  vi.mocked(readCurrentWorkflow).mockResolvedValue(null)
  vi.mocked(mutateWorkflow).mockImplementation(async (transform, onMissing) => {
    const state = await readCurrentWorkflow()
    if (state) vi.mocked(readCurrentWorkflow).mockResolvedValue(await transform(state))
    else await onMissing?.()
  })
})
afterEach(() => {
  process.chdir(originalCwd)
  // Windows: git child processes spawned by the real boundary hold the temp dir
  // as their cwd — the handle release races the cleanup, so retry (EPERM/EBUSY).
  rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  vi.restoreAllMocks()
})

/** Point the artifact probe at the real evidence file. */
async function probeEvidence() {
  const sha = await hashFile(evidence)
  vi.mocked(checkArtifacts).mockResolvedValue({
    status: 'verified',
    found: [{ path: evidence, sha256: sha }],
    missing: [],
  })
  return sha
}

const pendingRed = () => ({
  sub: 'task-test',
  status: 'pending',
  gate_fired: true,
  mandatory: true,
})

// ── RED acceptance at task-test completion ────────────────────────────────
describe('mandatory RED — checkpoint complete task-test', () => {
  it('a valid red record completes (exit 0)', async () => {
    writeFileSync(evidence, RED_TEXT)
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingRed()]))
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })

  it('a SKIPPED-only record is BLOCKED even though the legacy boundary accepts it', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nSKIPPED — crud only, no core logic here.\n')
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingRed()]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/SKIPPED|mandatory/i)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('--force CANNOT override the mandatory RED block', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nSKIPPED — trying to skip mandatory tdd.\n')
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingRed()]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
      '--force',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/mandatory/i)
    expect(stderr).toMatch(/force/i)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('a record with no red side is BLOCKED', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nEverything went fine, nothing to see.\n')
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingRed()]))
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
  })

  it('legacy chain (no mandatory marker) keeps the old behavior — SKIPPED is fine', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nSKIPPED — crud only.\n')
    await probeEvidence()
    // same shape, but NO mandatory marker → no mandatory enforcement
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ sub: 'task-test', status: 'pending', gate_fired: true }]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })

  // ── real-boundary integration proofs (no stub — see the vi.mock note above) ──

  it('the suppression is NARROW: a legacy chain completing red-only is still blocked one-sided', async () => {
    // The honest red-only record is legitimate ONLY at the mandatory RED acceptance
    // point. A legacy (non-mandatory) completion with the exact same file keeps the
    // pre-Phase-92 full-cycle contract: red-only is one-sided evidence.
    writeFileSync(evidence, RED_TEXT)
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ sub: 'task-test', status: 'pending', gate_fired: true }]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/evidence-one-sided/)
  })

  it('the REAL boundary still runs in mandatory mode — a deleted test file blocks', async () => {
    // Git fixture: a test file exists at the baseline commit and is deleted while
    // the evidence claims the red record. The mandatory evaluation passes (the
    // red record is valid), so any block is attributable to the retained legacy
    // boundary alone.
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' })
    git('init', '--quiet')
    git('config', 'user.email', 't@example.com')
    git('config', 'user.name', 'T')
    git('config', 'commit.gpgsign', 'false')
    mkdirSync(join(cwd, 'tests'), { recursive: true })
    writeFileSync(
      join(cwd, 'tests', 'widget.test.ts'),
      "import { it } from 'vitest'\nit('adds', () => { expect(add(1, 2)).toBe(3) })\n",
    )
    git('add', '-A')
    git('commit', '--quiet', '-m', 'baseline')
    rmSync(join(cwd, 'tests', 'widget.test.ts'))

    writeFileSync(evidence, RED_TEXT)
    await probeEvidence()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([pendingRed()]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-test',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/boundary\(test-file-deleted\)/)
    expect(stderr).not.toMatch(/mandatory-red\(/)
  })
})

// ── GREEN acceptance at task-code completion ──────────────────────────────
describe('mandatory GREEN — checkpoint complete task-code', () => {
  async function acceptedRedChain() {
    writeFileSync(evidence, RED_TEXT)
    const redSha = await hashFile(evidence)
    const redEntry = {
      sub: 'task-test',
      status: 'done',
      gate_fired: true,
      mandatory: true,
      evidence_status: 'verified',
      completion_claim: 'complete',
      evidence: [{ path: evidence, sha256: redSha }],
      result_attempt: { ...ATTEMPT, accepted_digest: 'a'.repeat(64) },
    }
    const codeEntry = { sub: 'task-code', status: 'pending', gate_fired: true }
    return { redEntry, codeEntry, redSha }
  }

  it('completes when RED is accepted and the green chain record is in place', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    writeFileSync(evidence, GREEN_TEXT) // green record appended after implementation
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([redEntry, codeEntry]))
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })

  it('BLOCKS when the evidence file is unchanged since RED acceptance', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    // file NOT touched — still the pure red record
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([redEntry, codeEntry]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/unchanged|byte-identical/i)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('BLOCKS when RED was --force-overridden (a force override is not mandatory evidence)', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    writeFileSync(evidence, GREEN_TEXT)
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...redEntry, evidence_status: 'overridden' }, codeEntry]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/overridden|verified|RED/i)
  })

  it('BLOCKS when RED is still pending (implementation before tests)', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    writeFileSync(evidence, GREEN_TEXT)
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...redEntry, status: 'pending' }, codeEntry]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
  })

  it('--force CANNOT override the mandatory GREEN block', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    // unchanged file → green violation; force must not help
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledgerOf([redEntry, codeEntry]))
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
      '--force',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/mandatory/i)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('legacy chain without the marker: task-code completes with no GREEN demand', async () => {
    const { redEntry, codeEntry } = await acceptedRedChain()
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([{ ...redEntry, mandatory: undefined, evidence_status: 'overridden' }, codeEntry]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })
})

// ── DELIVER acceptance — the chain cannot close before verified GREEN ──────
describe('mandatory DELIVER — checkpoint complete task-deliver', () => {
  const acceptedRedDone = () => ({
    sub: 'task-test',
    status: 'done',
    gate_fired: true,
    mandatory: true,
    evidence_status: 'verified',
    completion_claim: 'complete',
    evidence: [{ path: evidence, sha256: 'a'.repeat(64) }],
    result_attempt: { ...ATTEMPT, accepted_digest: 'a'.repeat(64) },
  })
  const acceptedGreenDone = () => ({
    sub: 'task-code',
    status: 'done',
    gate_fired: true,
    evidence_status: 'verified',
    completion_claim: 'complete',
    evidence: [{ path: evidence, sha256: 'b'.repeat(64) }],
    result_attempt: { ...ATTEMPT, accepted_digest: 'b'.repeat(64) },
  })
  const pendingDeliver = () => ({ sub: 'task-deliver', status: 'pending', gate_fired: true })

  it('completes when GREEN is verified (done + verified + complete + attempt-bound)', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([acceptedRedDone(), acceptedGreenDone(), pendingDeliver()]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-deliver',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })

  it('BLOCKS when task-code is still pending — even with --force', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        acceptedRedDone(),
        { sub: 'task-code', status: 'pending', gate_fired: true },
        pendingDeliver(),
      ]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-deliver',
      '--result',
      '<promise>COMPLETE</promise>',
      '--force',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/mandatory/i)
    expect(stderr).toMatch(/task-code|GREEN/i)
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('BLOCKS when GREEN was --force-overridden (an audited override is not verified evidence)', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        acceptedRedDone(),
        { ...acceptedGreenDone(), evidence_status: 'overridden' },
        pendingDeliver(),
      ]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-deliver',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/overridden|verified/i)
  })

  it('BLOCKS when task-code is missing from the ledger entirely', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([acceptedRedDone(), pendingDeliver()]),
    )
    const { code, stderr } = await runCli([
      'checkpoint',
      'complete',
      'task-deliver',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(1)
    expect(stderr).toMatch(/task-code|missing/i)
  })

  it('does not close an existing mandatory ledger that skipped code and deliver', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        acceptedRedDone(),
        { sub: 'task-clarify', status: 'pending', gate_fired: true },
        { sub: 'task-code', status: 'skipped', gate_fired: false },
        { sub: 'task-deliver', status: 'skipped', gate_fired: false },
      ]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-clarify',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
    expect(await readCurrentWorkflow()).toMatchObject({ status: 'active' })
  })

  it('legacy chain (no mandatory marker): deliver completes regardless of task-code state', async () => {
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledgerOf([
        { ...acceptedRedDone(), mandatory: undefined },
        { sub: 'task-code', status: 'pending', gate_fired: true },
        pendingDeliver(),
      ]),
    )
    const { code } = await runCli([
      'checkpoint',
      'complete',
      'task-deliver',
      '--result',
      '<promise>COMPLETE</promise>',
    ])
    expect(code).toBe(0)
  })
})
