// Phase 91 — standalone-research planning-sync exemption (TDD red-first).
//
// Confirmed user defect (release blocker): a STANDALONE interactive `/research`
// run — `harnessed prompt research` with no GSD initialization and no harnessed
// workflow state at all — was rejected by `checkpoint complete research` ONLY
// because `.planning/STATE.md` was absent. The `.planning/` dir existed because
// the sub itself wrote `.planning/phases/<NN>-<slug>/findings.md` (the old
// role-prompt checklist told it to), so the standalone run tripped a gate that
// only makes sense for GSD-managed work.
//
// Contract under test:
//   - standalone research (NO harnessed workflow state) — the .planning/ sync
//     gate does NOT apply. All other validations (completion marker, artifact,
//     attempt, serial, freeze) are unchanged.
//   - managed research (seeded in a ledger, or any other live workflow owning
//     the session, or research started as its own master) — the original
//     fail-closed check is preserved verbatim. No global relaxation.
//
// Harness family: mirrors tests/cli/checkpoint-start-skeleton.test.ts — the REAL
// state layer + REAL evidence guard against a tmp HARNESSED_ROOT_OVERRIDE, cwd
// chdir'd into a tmp project; only engineHook (checkpoint file publication) and
// the host-settings GateGuard probe are mocked. Real fixture over mock: the
// .planning/ dir, the workflows.json store and the result artifact are all real.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/checkpoint/engineHook.js', () => ({
  activatePhase: vi.fn(async () => ({ checkpointPath: '/fake/cp.json' })),
  completePhase: vi.fn(async () => undefined),
}))

// Force the dual-guard detection deterministically OFF: the real probe reads
// host settings/plugins, which would make stderr host-dependent (the dev host
// has ECC installed, CI does not). Same pattern as checkpoint-start-skeleton.
vi.mock('../../src/cli/lib/check-guard-conflict.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/cli/lib/check-guard-conflict.js')>()
  return {
    ...orig,
    detectGateGuardActive: vi.fn(async () => ({ active: false, source: null })),
  }
})

import { completePhase } from '../../src/checkpoint/engineHook.js'
import type { CurrentWorkflowV1Type } from '../../src/checkpoint/schema/currentWorkflow.v1.js'
import { repoKey, type WorkflowStoreV1Type } from '../../src/checkpoint/workflowStore.js'
import { registerCheckpoint } from '../../src/cli/checkpoint.js'
import { registerPrompt } from '../../src/cli/prompt.js'
import { SCHEMA_VERSIONS } from '../../src/types/schemaVersion.js'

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
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    stderr += `${args.map(String).join(' ')}\n`
  })
  const program = new Command().exitOverride()
  registerCheckpoint(program)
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
    warn.mockRestore()
  }
  return { code, stdout, stderr }
}

// Host-session env that would otherwise leak the dev/CI machine's session or
// host identity into activeKey()/resultAttemptOwner() and make the fixture
// nondeterministic.
const HOST_ENV = [
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'HARNESSED_PLATFORM',
  'HARNESSED_HEADLESS',
  'HARNESSED_USER_LANG',
] as const

let stateRoot: string
let projectDir: string
let prevCwd: string

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(completePhase).mockResolvedValue(undefined)
  stateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'harnessed-p91-state-')))
  // Match the physical cwd used by repoKey() when tmpdir() has an alias.
  projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'harnessed-p91-proj-')))
  for (const k of HOST_ENV) vi.stubEnv(k, undefined)
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', stateRoot)
  prevCwd = process.cwd()
  process.chdir(projectDir)
})

afterEach(() => {
  process.chdir(prevCwd)
  vi.unstubAllEnvs()
  rmSync(stateRoot, { recursive: true, force: true })
  rmSync(projectDir, { recursive: true, force: true })
})

/** The trap layout: the sub persisted findings into a phase dir (which the old
 *  checklist told it to), creating `.planning/` with no STATE.md. */
function writeTrapLayout(): void {
  const dir = join(projectDir, '.planning', 'phases', '01-research')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'findings.md'), '# findings\n\nCitation-backed body.\n', 'utf8')
}

/** Run `harnessed prompt research --json` and return the parsed payload. */
async function promptResearch(): Promise<{ resultFile: string; prompt: string }> {
  const r = await runCli(['prompt', 'research', '--json'])
  expect(r.code).toBe(0)
  const parsed = JSON.parse(r.stdout) as { result_file: string; prompt: string }
  return { resultFile: parsed.result_file, prompt: parsed.prompt }
}

function writeResult(file: string, body: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, 'utf8')
}

const COMPLETE_BODY = 'Research findings with citations.\n<promise>COMPLETE</promise>\n'

// engineHook.activatePhase is mocked (it owns the checkpoint FILE publication,
// not the ledger), so `checkpoint start` alone never materializes a workflow in
// the store. Managed fixtures therefore seed workflows.json directly — exactly
// what a real `checkpoint start` would have written (adopt-test pattern).
function seedWorkflow(over: Partial<CurrentWorkflowV1Type>): void {
  const envelope: CurrentWorkflowV1Type = {
    schemaVersion: SCHEMA_VERSIONS.currentWorkflow,
    phase: 'auto',
    status: 'active',
    last_checkpoint_path: '/fake/cp.json',
    started_at: '2026-01-01T00:00:00.000Z',
    ...over,
  }
  const store: WorkflowStoreV1Type = {
    schemaVersion: SCHEMA_VERSIONS.workflowStore,
    workflows: { [repoKey(projectDir)]: envelope },
  }
  mkdirSync(stateRoot, { recursive: true })
  writeFileSync(join(stateRoot, 'workflows.json'), JSON.stringify(store, null, 2), 'utf8')
}

describe('checkpoint complete research — standalone planning-sync exemption (Phase 91)', () => {
  it('positive — standalone research completes when .planning/ exists without STATE.md', async () => {
    writeTrapLayout()
    const { resultFile } = await promptResearch()
    writeResult(resultFile, COMPLETE_BODY)
    const r = await runCli(['checkpoint', 'complete', 'research', '--result-file', resultFile])
    expect(r.stderr).not.toContain('.planning/STATE.md')
    expect(r.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
  })

  it('negative — standalone research without the completion marker is still rejected', async () => {
    writeTrapLayout()
    const { resultFile } = await promptResearch()
    writeResult(resultFile, 'Research findings with citations.\n') // no promise line
    const r = await runCli(['checkpoint', 'complete', 'research', '--result-file', resultFile])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('BLOCKED')
    expect(r.stderr).toContain('completion promise')
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('negative — ledger-tracked (managed) research is still blocked when STATE.md is missing', async () => {
    writeTrapLayout()
    seedWorkflow({
      phase: 'auto',
      sub_progress: [
        { sub: 'research', status: 'pending', gate_fired: true, order: 1, mode: 'serial' },
      ],
    })
    const { resultFile, prompt } = await promptResearch()
    const token = prompt.match(/Checkpoint-Attempt: [0-9a-f-]{36}/)?.[0]
    expect(token).toBeDefined()
    writeResult(
      resultFile,
      `${token}\nResearch findings with citations.\n<promise>COMPLETE</promise>\n`,
    )

    const blocked = await runCli([
      'checkpoint',
      'complete',
      'research',
      '--result-file',
      resultFile,
    ])
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain('BLOCKED')
    expect(blocked.stderr).toContain('.planning/STATE.md')
    expect(completePhase).not.toHaveBeenCalled()

    // Control: with the skeleton in place the SAME dispatch completes — proof
    // that the planning gate (not the attempt/claim machinery) was the blocker.
    writeFileSync(join(projectDir, '.planning', 'STATE.md'), '# STATE\n', 'utf8')
    const allowed = await runCli([
      'checkpoint',
      'complete',
      'research',
      '--result-file',
      resultFile,
    ])
    expect(allowed.stderr).not.toContain('.planning/STATE.md')
    expect(allowed.code).toBe(0)
    expect(completePhase).toHaveBeenCalledTimes(1)
  })

  it('boundary — research started as its own master keeps the gate (current entry behavior pinned)', async () => {
    writeTrapLayout()
    // What `checkpoint start research` would have written: research IS the
    // master phase, with no seeded sub ledger. before !== null, so the run is
    // attributed and the original check must hold.
    seedWorkflow({ phase: 'research' })
    const { resultFile } = await promptResearch()
    writeResult(resultFile, COMPLETE_BODY)
    const r = await runCli(['checkpoint', 'complete', 'research', '--result-file', resultFile])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('.planning/STATE.md')
    expect(completePhase).not.toHaveBeenCalled()
  })

  it('scoping — a standalone NON-research leaf keeps the gate (no global relaxation)', async () => {
    writeTrapLayout()
    const r = await runCli([
      'checkpoint',
      'complete',
      'task-code',
      '--result',
      'body\n<promise>COMPLETE</promise>',
    ])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('.planning/STATE.md')
    expect(completePhase).not.toHaveBeenCalled()
  })
})
