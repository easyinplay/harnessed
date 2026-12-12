// `harnessed checkpoint` CLI unit tests (TDD red-first).
//
// Single `checkpoint <action> <sub>` command; action ∈ {start, complete, fail}.
// Sister pattern: tests/cli/run.test.ts (ExitError + runCli helper, vi.mock module).
// engineHook.js fully mocked so we assert CLI→hook call args WITHOUT touching the
// real filesystem or Date (engineHook uses new Date().toISOString() in prod).

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: vi.fn(async () => ({ checkpointPath: '/fake/path/task-code.json' })),
  completePhase: vi.fn(async () => undefined),
}))

// v5.0 Spec 1 — the `complete` action now runs the fail-closed evidence guard
// (checkArtifacts) and the ledger RMW (mutateSubProgress). Mock both so these
// stay pure CLI-wiring unit tests (hook calls + exit codes) without real fs/yaml.
// Default checkArtifacts → none_declared (guard N/A) so a bare `complete` still
// exits 0; individual cells override the return to exercise the guard branches.
vi.mock('../../src/checkpoint/evidence.js', () => ({
  checkArtifacts: vi.fn(async () => ({ status: 'none_declared', found: [], missing: [] })),
  // Phase 12: also mock checkPlanningSync so complete tests stay hermetic.
  // Default: verified (no planning block) so bare `complete` still exits 0.
  checkPlanningSync: vi.fn(async () => ({ status: 'verified', missing: [] })),
}))
// v5.0 Spec 1 — the `complete` branch reads the ledger back (readCurrentWorkflow)
// after the mark to decide whether this completion finishes the master chain.
// Default: no active record (null) → nextPending([])===null → workflow completes
// (legacy single-sub behavior). Cells override to seed a multi-sub ledger.
vi.mock('../../src/checkpoint/state.js', () => ({
  mutateSubProgress: vi.fn(async () => undefined),
  mutateWorkflow: vi.fn(async () => undefined),
  readCurrentWorkflow: vi.fn(async () => null),
  writeCurrentWorkflow: vi.fn(async () => undefined),
}))

// G1 — mock scale.js so the complete branch doesn't spawn real git commands
// in these pure CLI-wiring unit tests.
vi.mock('../../src/checkpoint/scale.js', () => ({
  collectScaleMetrics: vi.fn(async () => ({ changedFiles: 0, firedSubs: 0, requirements: 0 })),
  assessScale: vi.fn(() => 'light' as const),
}))

import { activatePhase, completePhase } from '../../src/checkpoint/engineHook.js'
import { checkArtifacts } from '../../src/checkpoint/evidence.js'
import type { CurrentWorkflowV1Type } from '../../src/checkpoint/schema/currentWorkflow.v1.js'
import { mutateWorkflow, readCurrentWorkflow } from '../../src/checkpoint/state.js'
import { registerCheckpoint } from '../../src/cli/checkpoint.js'

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`)
  }
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

async function runCli(argv: string[]): Promise<CliResult> {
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
  // Phase 91 D3 — advisories reach the operator through console.warn; collect
  // them into stderr too (sister: tests/unit/checkpoint-result-wait.test.ts).
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    stderr += `${args.map(String).join(' ')}\n`
  })
  const program = new Command().exitOverride()
  registerCheckpoint(program)
  let code = 0
  try {
    await program.parseAsync(['node', 'harnessed', ...argv])
  } catch (e) {
    if (e instanceof ExitError) {
      code = e.code
    } else {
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

describe('cli/checkpoint — start/complete/fail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(activatePhase).mockResolvedValue({ checkpointPath: '/fake/path/task-code.json' })
    vi.mocked(completePhase).mockResolvedValue(undefined)
    // Default evidence posture: none_declared (guard N/A) → `complete` exits 0.
    vi.mocked(checkArtifacts).mockResolvedValue({ status: 'none_declared', found: [], missing: [] })
    // Default: no active workflow record → nextPending([])===null → completion
    // transitions the workflow to 'complete' (empty-ledger / single-sub legacy).
    vi.mocked(readCurrentWorkflow).mockResolvedValue(null)
    vi.mocked(mutateWorkflow).mockImplementation(async (transform, onMissing) => {
      const state = await readCurrentWorkflow()
      if (state) vi.mocked(readCurrentWorkflow).mockResolvedValue(await transform(state))
      else await onMissing?.()
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('registers `checkpoint` subcommand on Command instance', () => {
    const program = new Command()
    registerCheckpoint(program)
    const names = program.commands.map((c) => c.name())
    expect(names).toContain('checkpoint')
  })

  it('cell 1 — start task-code → activatePhase("task-code"), exit 0, stdout has path', async () => {
    const { code, stdout } = await runCli(['checkpoint', 'start', 'task-code'])
    expect(code).toBe(0)
    expect(activatePhase).toHaveBeenCalledTimes(1)
    expect(activatePhase).toHaveBeenCalledWith('task-code')
    expect(completePhase).not.toHaveBeenCalled()
    expect(stdout).toContain('/fake/path/task-code.json')
  })

  it('issue #22 — nested master start expands the root ledger atomically and is idempotent', async () => {
    let stored: CurrentWorkflowV1Type = {
      schemaVersion: 'harnessed.current-workflow.v1',
      phase: 'auto',
      status: 'active',
      last_checkpoint_path: '/root/checkpoints/auto.json',
      started_at: '2026-10-30T00:00:00.000Z',
      sub_progress: [
        { sub: 'discuss', status: 'done', gate_fired: true, mode: 'serial', order: 1 },
        { sub: 'plan', status: 'pending', gate_fired: true, mode: 'serial', order: 2 },
        { sub: 'task', status: 'pending', gate_fired: true, mode: 'serial', order: 3 },
      ],
    }
    vi.mocked(mutateWorkflow).mockImplementation(async (transform) => {
      stored = await transform(stored)
    })
    const plan = JSON.stringify({
      master: 'plan',
      fire: [{ sub: 'phase', mode: 'serial', order: 1 }],
      skip: [{ sub: 'architecture', reason: 'not complex' }],
    })

    const first = await runCli(['checkpoint', 'start', 'plan', '--plan', plan])
    expect(first.code).toBe(0)
    expect(activatePhase).not.toHaveBeenCalled()
    expect(mutateWorkflow).toHaveBeenCalledTimes(1)
    expect(stored.phase).toBe('auto')
    expect(stored.started_at).toBe('2026-10-30T00:00:00.000Z')
    expect(stored.last_checkpoint_path).toBe('/root/checkpoints/auto.json')
    expect(stored.sub_progress?.map((entry) => entry.sub)).toEqual([
      'discuss',
      'phase',
      'architecture',
      'task',
    ])

    stored = {
      ...stored,
      sub_progress: stored.sub_progress?.map((entry) =>
        entry.sub === 'phase' ? { ...entry, status: 'done' } : entry,
      ),
    }
    const second = await runCli(['checkpoint', 'start', 'plan', '--plan', plan])
    expect(second.code).toBe(0)
    expect(activatePhase).not.toHaveBeenCalled()
    expect(mutateWorkflow).toHaveBeenCalledTimes(2)
    expect(stored.sub_progress?.find((entry) => entry.sub === 'phase')?.status).toBe('done')
  })

  it('cell 2 — complete task-code --summary "done X" → completePhase with lastTask "done X", exit 0', async () => {
    const { code } = await runCli(['checkpoint', 'complete', 'task-code', '--summary', 'done X'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    // empty ledger (readCurrentWorkflow→null) → nextPending null → workflow completes.
    expect(completePhase).toHaveBeenCalledWith({
      phaseId: 'task-code',
      status: 'complete',
      lastTask: 'done X',
      transitionWorkflowComplete: false,
    })
    expect(activatePhase).not.toHaveBeenCalled()
  })

  it('cell 3 — complete task-code (no summary) → completePhase with default lastTask, exit 0', async () => {
    const { code } = await runCli(['checkpoint', 'complete', 'task-code'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    expect(completePhase).toHaveBeenCalledWith({
      phaseId: 'task-code',
      status: 'complete',
      lastTask: 'phase task-code complete',
      transitionWorkflowComplete: false,
    })
  })

  it('cell 4 — fail task-code --summary "boom" → lastTask "FAILED: boom", exit 1, stderr note', async () => {
    const { code, stderr } = await runCli(['checkpoint', 'fail', 'task-code', '--summary', 'boom'])
    expect(code).toBe(1)
    expect(completePhase).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(completePhase).mock.calls[0]?.[0]
    expect(arg?.phaseId).toBe('task-code')
    expect(arg?.status).toBe('failed')
    expect(arg?.lastTask).toContain('FAILED')
    expect(arg?.lastTask).toContain('boom')
    // v5.0 Spec 1 — a failed sub never flips the workflow to 'complete'.
    expect(arg?.transitionWorkflowComplete).toBe(false)
    expect(stderr.length).toBeGreaterThan(0)
  })

  it('cell 5 — badaction task-code → exit 1 (invalid action), neither hook called', async () => {
    const { code } = await runCli(['checkpoint', 'badaction', 'task-code'])
    expect(code).toBe(1)
    expect(activatePhase).not.toHaveBeenCalled()
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('cell 6 — start then complete sequence → both hooks called', async () => {
    const r1 = await runCli(['checkpoint', 'start', 'task-code'])
    expect(r1.code).toBe(0)
    expect(activatePhase).toHaveBeenCalledTimes(1)
    const r2 = await runCli(['checkpoint', 'complete', 'task-code', '--summary', 'done'])
    expect(r2.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
  })

  // v5.0 Spec 1 (ADR-0033) — fail-closed evidence guard branches.
  it('cell 7 — complete with declared-but-missing artifact → fail-closed exit 1, completePhase NOT called', async () => {
    vi.mocked(checkArtifacts).mockResolvedValueOnce({
      status: 'missing',
      found: [],
      missing: ['progress.md'],
    })
    const { code, stderr } = await runCli(['checkpoint', 'complete', 'task-code'])
    expect(code).toBe(1)
    expect(completePhase).not.toHaveBeenCalled()
    expect(stderr).toContain('BLOCKED')
    expect(stderr).toContain('progress.md')
  })

  it('cell 8 — complete --force with missing artifact → override, exit 0, completePhase called', async () => {
    vi.mocked(checkArtifacts).mockResolvedValueOnce({
      status: 'missing',
      found: [{ path: 'progress.md', sha256: 'abc123' }],
      missing: ['other.md'],
    })
    const { code } = await runCli(['checkpoint', 'complete', 'task-code', '--force'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
  })

  it('cell 9 — complete with verified artifacts → exit 0, completePhase called, stdout notes verified', async () => {
    vi.mocked(checkArtifacts).mockResolvedValueOnce({
      status: 'verified',
      found: [{ path: 'progress.md', sha256: 'deadbeef' }],
      missing: [],
    })
    const { code, stdout } = await runCli(['checkpoint', 'complete', 'task-code'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    expect(stdout).toContain('verified')
  })

  // v5.0 Spec 1 — workflow-status × ledger consistency. Completing ONE sub of a
  // master chain that still has pending subs must NOT flip the whole workflow to
  // 'complete' (e2e dogfood: seed 4 subs → complete 1 → status showed `complete`
  // while 3 stayed pending + `→ next`).
  const ledger = (
    entries: Array<{ sub: string; status: 'pending' | 'done' | 'failed' | 'skipped' }>,
  ) =>
    ({
      schemaVersion: '1.0.0',
      phase: 'task',
      status: 'active',
      last_checkpoint_path: null,
      started_at: '2026-06-05T00:00:00.000Z',
      sub_progress: entries.map((e) => ({ ...e, gate_fired: true })),
      // biome-ignore lint/suspicious/noExplicitAny: schema literal narrowing in test fixture.
    }) as any

  it('cell 10 — complete one sub while others pending → workflow NOT completed (transitionWorkflowComplete:false)', async () => {
    // After the mark, the ledger reflects task-code done but 3 subs still pending.
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledger([
        { sub: 'task-code', status: 'done' },
        { sub: 'task-clarify', status: 'pending' },
        { sub: 'task-review', status: 'pending' },
        { sub: 'task-verify', status: 'pending' },
      ]),
    )
    const { code } = await runCli(['checkpoint', 'complete', 'task-code'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(completePhase).mock.calls[0]?.[0]
    expect(arg?.transitionWorkflowComplete).toBe(false)
  })

  it('cell 12 — fail sub 3× → third invocation stderr contains BREAK-LOOP', async () => {
    // Let the locked mutation carry fail_count across all three invocations.
    const makeWorkflow = (failCount: number) =>
      ledger([{ sub: 'task-loop', status: 'failed' }]).sub_progress
        ? {
            schemaVersion: 'harnessed.current-workflow.v1' as const,
            phase: 'master',
            status: 'active' as const,
            last_checkpoint_path: null,
            started_at: '2026-06-12T00:00:00.000Z',
            sub_progress: [
              {
                sub: 'task-loop',
                status: 'failed' as const,
                gate_fired: true,
                fail_count: failCount,
              },
            ],
          }
        : null

    vi.mocked(readCurrentWorkflow).mockResolvedValue(makeWorkflow(0))

    const r1 = await runCli(['checkpoint', 'fail', 'task-loop'])
    expect(r1.code).toBe(1)
    expect(r1.stderr).not.toContain('BREAK-LOOP')

    const r2 = await runCli(['checkpoint', 'fail', 'task-loop'])
    expect(r2.code).toBe(1)
    expect(r2.stderr).not.toContain('BREAK-LOOP')

    const r3 = await runCli(['checkpoint', 'fail', 'task-loop'])
    expect(r3.code).toBe(1)
    expect(r3.stderr).toContain('BREAK-LOOP')
  })

  it('cell 11 — complete the LAST pending sub (none remain) → workflow completed under the ledger lock', async () => {
    // After the mark, every sub is resolved (done/skipped) → nextPending null.
    vi.mocked(readCurrentWorkflow).mockResolvedValue(
      ledger([
        { sub: 'task-code', status: 'done' },
        { sub: 'task-clarify', status: 'skipped' },
        { sub: 'task-review', status: 'done' },
        { sub: 'task-verify', status: 'pending' },
      ]),
    )
    const { code } = await runCli(['checkpoint', 'complete', 'task-verify'])
    expect(code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(completePhase).mock.calls[0]?.[0]
    expect(arg?.transitionWorkflowComplete).toBe(false)
    expect((await readCurrentWorkflow())?.status).toBe('complete')
    expect((await readCurrentWorkflow())?.sub_progress?.at(-1)?.status).toBe('done')
  })

  // Phase 91 D3 — `checkpoint complete` on a session with NO workflow record
  // (`readCurrentWorkflow` → null) prints `checkpoint complete` and exits 0 while
  // nothing is marked in any ledger: `markIfSeeded` has nothing to seed into, so
  // only the checkpoint envelope is written. TDD: written RED — the exit code and
  // the envelope write stay, and stderr must say what was and was not recorded.
  it('cell 13 — no workflow record: exit 0, envelope written, and stderr names what was not marked', async () => {
    const args = ['checkpoint', 'complete', 'task-code', '--result', '<promise>COMPLETE</promise>']
    const unowned = await runCli(args)
    expect(unowned.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    expect(unowned.stderr).toContain('no active workflow')
    expect(unowned.stderr).toContain('task-code')
    expect(unowned.stderr).toContain('checkpoint envelope')
    expect(unowned.stderr).toContain('harnessed checkpoint start')
    expect(unowned.stderr).not.toContain('completion promise unverified')

    // With a workflow record the completion is owned, so the warning is absent.
    vi.mocked(readCurrentWorkflow).mockResolvedValue(ledger([]))
    vi.mocked(completePhase).mockClear()
    const owned = await runCli(args)
    expect(owned.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    expect(owned.stderr).not.toContain('no active workflow')
  })

  // Phase 91 — a standalone `research` completion with no workflow record is
  // exempt from the planning-sync gate because it is unattributed by design (the
  // `syncMissing` line in `runCheckpointComplete`). The D3 advisory rests on the
  // same fact: there is no ledger the research could have been marked in, so
  // "nothing was marked" is not news and its advice does not apply. Narrow by the
  // same contract — the sub must be exactly `research`. TDD: written RED.
  it('cell 14 — standalone research with no workflow record: exit 0, envelope written, no advisory', async () => {
    const args = ['checkpoint', 'complete', 'research', '--result', '<promise>COMPLETE</promise>']
    const research = await runCli(args)
    expect(research.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
    expect(research.stdout).toContain('checkpoint complete: research')
    expect(research.stderr).not.toContain('no active workflow')

    // Near-misses keep the advisory: the exemption does not match a sub whose
    // name only contains `research`.
    vi.mocked(completePhase).mockClear()
    for (const sub of ['task-research', 'researcher']) {
      const other = await runCli([
        'checkpoint',
        'complete',
        sub,
        '--result',
        '<promise>COMPLETE</promise>',
      ])
      expect(other.code).toBe(0)
      expect(other.stderr).toContain('no active workflow')
      expect(other.stderr).toContain(`ledger for ${sub}`)
    }
    expect(completePhase).toHaveBeenCalledTimes(2)
  })
})
