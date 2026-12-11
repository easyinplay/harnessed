// v16.0 Phase 67 T6 — `harnessed checkpoint adopt [--from claude|codex]` CLI wiring
// and message rendering.
//
// TDD: written RED (the action did not exist), driven to GREEN.
//
// The orchestration lives in src/checkpoint/adoptSlot.ts (tested structurally in
// tests/checkpoint/adoptSlot.test.ts); this file pins the CLI surface — the action
// is reachable without the `<sub>` positional, the exit codes, and the exact
// refusal/success wording the maintainer approved during review.
//
// SANDBOXING: the CLI cannot be handed an injected `home`, so the home itself is
// redirected via HOME + USERPROFILE (`os.homedir()` reads one of those on every
// platform) AND the destination state root via HARNESSED_ROOT_OVERRIDE. Both are
// required — see the header of tests/checkpoint/adoptSlot.test.ts.

import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownerPath } from '../../src/checkpoint/ownerPath.js'
import type { CurrentWorkflowV1Type } from '../../src/checkpoint/schema/currentWorkflow.v1.js'
import { readCurrentWorkflow } from '../../src/checkpoint/state.js'
import { repoKey, type WorkflowStoreV1Type } from '../../src/checkpoint/workflowStore.js'
import {
  registerCheckpoint,
  runCheckpointAdopt,
  runCheckpointComplete,
  runCheckpointFail,
} from '../../src/cli/checkpoint.js'
import { registerPrompt } from '../../src/cli/prompt.js'
import { captureRunDeps, ExitError } from '../../src/platform/runDeps.js'
import { SCHEMA_VERSIONS } from '../../src/types/schemaVersion.js'

const HOST_ENV = [
  'HARNESSED_ROOT_OVERRIDE',
  'HARNESSED_PLATFORM',
  'HARNESSED_HEADLESS',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
] as const

let home: string
let repo: string
let srcRoot: string
let destRoot: string
let key: string
let originalCwd: string

type Store = Omit<WorkflowStoreV1Type, 'schemaVersion'>

function envelope(phase: string, over: Partial<CurrentWorkflowV1Type> = {}): CurrentWorkflowV1Type {
  return {
    schemaVersion: SCHEMA_VERSIONS.currentWorkflow,
    phase,
    status: 'active',
    last_checkpoint_path: '/fake/source-root/checkpoints/phase-7.json',
    started_at: '2026-10-01T00:00:00.000Z',
    ...over,
  }
}

function writeStore(root: string, store: Store): void {
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'workflows.json'),
    JSON.stringify({ schemaVersion: SCHEMA_VERSIONS.workflowStore, ...store }, null, 2),
    'utf8',
  )
}

function setUpDestHost(): void {
  const prompts = join(home, '.codex', 'prompts')
  mkdirSync(prompts, { recursive: true })
  writeFileSync(join(prompts, 'task.md'), 'body\n\n<!-- harnessed-generated:v3.4.4 -->\n', 'utf8')
}

beforeEach(() => {
  // MUST be realpathSync.native, not realpathSync: the production canonical-root
  // check (src/checkpoint/state.ts canonicalHandoffRoot) resolves through
  // fs.promises.realpath, which — like .native — expands 8.3 short names and
  // corrects case on win32. Non-native realpathSync does neither (measured:
  // realpathSync('C:\\PROGRA~1') returns verbatim, .native expands it). On the
  // GitHub windows-latest runner os.tmpdir() is the 8.3 spelling
  // (C:\Users\RUNNER~1\...), so a non-native fixture home stays aliased and
  // every handoff-root assertion fails with 'not a canonical directory'.
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'adoptcli-home-')))
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'adoptcli-repo-')))
  mkdirSync(join(repo, '.git'))
  srcRoot = join(home, '.claude', 'harnessed')
  destRoot = join(home, '.codex', 'harnessed')
  mkdirSync(destRoot, { recursive: true })
  key = repoKey(repo)
  originalCwd = process.cwd()
  process.chdir(repo)

  for (const k of HOST_ENV) vi.stubEnv(k, undefined)
  // os.homedir() reads HOME on posix and USERPROFILE on win32 — stub both.
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  setUpDestHost()
})

afterEach(() => {
  process.chdir(originalCwd)
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
  rmSync(repo, { recursive: true, force: true })
})

interface Captured {
  code: number
  out: string
  err: string
}

async function adopt(from?: string): Promise<Captured> {
  const { deps, stdout, stderr } = captureRunDeps()
  let code = -1
  try {
    await runCheckpointAdopt({ ...(from ? { from } : {}) }, deps)
  } catch (e) {
    if (!(e instanceof ExitError)) throw e
    code = e.code
  }
  return { code, out: stdout.join('\n'), err: stderr.join('\n') }
}

async function checkpointCli(...args: string[]) {
  const program = new Command().exitOverride()
  registerCheckpoint(program)
  registerPrompt(program)
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ExitError(Number(code))
  })
  try {
    await program.parseAsync(['node', 'harnessed', ...args])
    return { code: 0, out: out.mock.calls.flat().join('\n') }
  } catch (e) {
    if (!(e instanceof ExitError)) throw e
    return {
      code: e.code,
      out: out.mock.calls.flat().join('\n'),
      err: err.mock.calls.flat().join('\n'),
    }
  } finally {
    out.mockRestore()
    err.mockRestore()
    exit.mockRestore()
  }
}

const sub = 'task-code'
const commit = () => git('commit', '--allow-empty', '-m', 'fixture commit')
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repo, stdio: 'pipe' },
  )
const currentEntry = async () => (await readCurrentWorkflow())?.sub_progress?.[0]
const checkpointPath = () => ownerPath('checkpoints', [`${sub}.json`])
const completeArgs = (file: string, ...extra: string[]) => [
  'checkpoint',
  'complete',
  sub,
  '--result-file',
  file,
  ...extra,
]
const reopen = () => checkpointCli('checkpoint', 'reopen', sub, '--reason', 'rework')

function seedAttempt(root = destRoot) {
  writeStore(root, {
    workflows: {
      [key]: envelope('phase-test', {
        sub_progress: [{ sub, status: 'pending', gate_fired: true }],
      }),
    },
  })
}

async function dispatch(cli = checkpointCli) {
  const response = await cli('prompt', sub, '--json')
  expect(response.code).toBe(0)
  const parsed = JSON.parse(response.out) as { result_file: string; prompt: string }
  const token = parsed.prompt.match(/Checkpoint-Attempt: [0-9a-f-]{36}/)?.[0]
  expect(parsed.prompt).toContain(parsed.result_file)
  expect(token).toBe(`Checkpoint-Attempt: ${(await currentEntry())?.result_attempt?.id}`)
  return { file: parsed.result_file, contents: `${token}\n<promise>COMPLETE</promise>\n` }
}

function writeResult(result: Awaited<ReturnType<typeof dispatch>>) {
  mkdirSync(dirname(result.file), { recursive: true })
  writeFileSync(result.file, result.contents)
}

it('keeps the reopened task pending when the first prompt result is replayed', async () => {
  git('init', '--quiet')
  seedAttempt()
  const old = await dispatch()
  expect((await currentEntry())?.result_attempt?.git_head).toBeNull()
  expect(await dispatch()).toEqual(old)
  writeResult(old)
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(0)
  const receipt = readFileSync(checkpointPath(), 'utf8')
  const acceptedRun = await readCurrentWorkflow()
  expect((await checkpointCli(...completeArgs(old.file, '--summary', 'do not replace'))).code).toBe(
    0,
  )
  expect(readFileSync(checkpointPath(), 'utf8')).toBe(receipt)
  expect(await readCurrentWorkflow()).toEqual(acceptedRun)
  writeResult({ ...old, contents: `${old.contents}modified\n` })
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(1)
  writeResult(old)

  expect((await reopen()).code).toBe(0)
  expect((await checkpointCli(...completeArgs(old.file))).code).toBe(1)
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(1)
  expect((await currentEntry())?.status).toBe('pending')
  expect(readFileSync(checkpointPath(), 'utf8')).toBe(receipt)
  const fresh = await dispatch()
  expect(fresh.file).not.toBe(old.file)
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(1)
  copyFileSync(old.file, fresh.file)
  expect((await checkpointCli(...completeArgs(fresh.file, '--force'))).code).toBe(1)
  for (const args of [[], ['--result', '<promise>COMPLETE</promise>']]) {
    expect((await checkpointCli('checkpoint', 'complete', sub, '--force', ...args)).code).toBe(1)
  }
  expect((await currentEntry())?.status).toBe('pending')
  writeResult(fresh)
  // A current token copied to the wrong path is not sufficient either.
  writeResult({ ...fresh, file: old.file })
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(1)
  const nested = join(repo, 'nested')
  mkdirSync(nested)
  process.chdir(nested)
  expect(await dispatch()).toEqual(fresh)
  expect((await checkpointCli(...completeArgs(fresh.file, '--force'))).code).toBe(0)
  expect((await currentEntry())?.status).toBe('done')
})

it('blocks an in-flight wait across fail and reissue without replacing the failure checkpoint', async () => {
  git('init', '--quiet')
  seedAttempt()
  const old = await dispatch()
  const { deps } = captureRunDeps()
  const waiting = new Promise<void>((resolve) => {
    deps.log = () => resolve()
  })
  const completing = runCheckpointComplete(
    sub,
    { resultFile: old.file, wait: 5, waitPollMs: 20, force: true },
    deps,
  ).catch((error: unknown) => {
    if (!(error instanceof ExitError)) throw error
    return error.code
  })
  await waiting
  expect((await checkpointCli('checkpoint', 'fail', sub)).code).toBe(1)
  expect((await currentEntry())?.status).toBe('failed')
  const failure = readFileSync(checkpointPath(), 'utf8')
  const fresh = await dispatch()
  expect(fresh.file).not.toBe(old.file)
  writeResult(old)
  expect(await completing).toBe(1)
  expect((await currentEntry())?.status).toBe('pending')
  expect(readFileSync(checkpointPath(), 'utf8')).toBe(failure)
})

it('rejects unrelated history and accepts a descendant of the dispatch commit', async () => {
  git('init', '--quiet')
  commit()
  const baseline = git('rev-parse', 'HEAD').toString().trim()
  seedAttempt()
  const result = await dispatch()
  writeResult(result)
  git('checkout', '--orphan', 'unrelated')
  git('commit', '--allow-empty', '-m', 'unrelated commit')
  expect((await checkpointCli(...completeArgs(result.file, '--force'))).code).toBe(1)
  expect((await currentEntry())?.status).toBe('pending')
  git('checkout', '--detach', baseline)
  git('commit', '--allow-empty', '-m', 'descendant commit')
  expect((await checkpointCli(...completeArgs(result.file, '--force'))).code).toBe(0)
})

it('blocks old managed results after starting a new run, but keeps unarmed manual completion', async () => {
  git('init', '--quiet')
  seedAttempt()
  const previous = await dispatch()
  writeResult(previous)
  expect(
    (
      await checkpointCli(
        'checkpoint',
        'start',
        'phase-test',
        '--plan',
        JSON.stringify({ fire: [{ sub }] }),
      )
    ).code,
  ).toBe(0)
  expect((await checkpointCli(...completeArgs(previous.file, '--force'))).code).toBe(1)
  const renamed = { ...previous, file: join(repo, 'manual.md') }
  writeResult(renamed)
  expect((await checkpointCli(...completeArgs(renamed.file, '--force'))).code).toBe(1)
  expect((await currentEntry())?.status).toBe('pending')
  expect(
    (
      await checkpointCli(
        'checkpoint',
        'complete',
        sub,
        '--result',
        '<promise>COMPLETE</promise>',
        '--force',
      )
    ).code,
  ).toBe(0)
})

it('requires a fresh dispatch after adoption by a new host and slot', async () => {
  git('init', '--quiet')
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  seedAttempt(srcRoot)
  const old = await dispatch()
  writeResult(old)
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  vi.stubEnv('CODEX_SESSION_ID', 'destination-slot')
  expect((await adopt('claude')).code).toBe(0)
  expect((await checkpointCli(...completeArgs(old.file, '--force'))).code).toBe(1)
  expect((await currentEntry())?.status).toBe('pending')
  const fresh = await dispatch()
  expect(fresh.file).not.toBe(old.file)
  writeResult(fresh)
  expect((await checkpointCli(...completeArgs(fresh.file, '--force'))).code).toBe(0)
})

const handoffPlan = JSON.stringify({
  master: 'task',
  fire: [{ sub, order: 0, mode: 'serial' }],
  skip: [{ sub: 'test', reason: 'gate judgments.tdd-gate.tdd-strongly-suggested.fires = false' }],
})
const startHandoff = (...args: string[]) =>
  checkpointCli('checkpoint', 'start', 'task', '--handoff-ready', ...args)

it.each([
  undefined,
  ' ',
  'bad::key',
  'displaced-archive',
  'bad/session',
  ' whitespace ',
])('refuses missing or malformed session identity (%s) without writing state', async (sid) => {
  vi.stubEnv('CODEX_SESSION_ID', sid)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'wrong-host')
  expect(await startHandoff('--plan', handoffPlan)).toMatchObject({
    code: 1,
    err: expect.stringContaining('live session'),
  })
  expect(readdirSync(destRoot)).toEqual([])
})

it('refuses headless enrollment without writing state', async () => {
  vi.stubEnv('CODEX_SESSION_ID', 'headless-slot')
  vi.stubEnv('HARNESSED_HEADLESS', '1')
  expect(await startHandoff('--plan', handoffPlan)).toMatchObject({
    code: 1,
    err: expect.stringContaining('live session'),
  })
  expect(readdirSync(destRoot)).toEqual([])
})

it.each([
  undefined,
  'null',
  '{"fire":[null]}',
])('refuses an invalid enrollment plan (%s)', async (plan) => {
  vi.stubEnv('CODEX_SESSION_ID', 'new-slot')
  expect(await startHandoff(...(plan === undefined ? [] : ['--plan', plan]))).toMatchObject({
    code: 1,
    err: expect.stringContaining('--plan'),
  })
  expect(readdirSync(destRoot)).toEqual([])
})

it.each([
  'exact',
  'bare',
  'corrupt',
])('does not replace the %s ledger on enrollment', async (kind) => {
  vi.stubEnv('CODEX_SESSION_ID', 'existing-slot')
  const path = join(destRoot, 'workflows.json')
  const mirror = join(destRoot, 'current-workflow.json')
  writeFileSync(mirror, 'legacy ledger')
  if (kind === 'corrupt') writeFileSync(path, '{broken')
  else
    writeStore(destRoot, {
      workflows: { [kind === 'bare' ? key : `${key}::existing-slot`]: envelope('ordinary') },
    })
  const before = readFileSync(path)
  const mtime = statSync(path).mtimeMs
  expect(await startHandoff('--plan', handoffPlan)).toMatchObject({
    code: 1,
    err: expect.stringContaining(kind === 'corrupt' ? 'unreadable' : 'already exists'),
  })
  expect(readFileSync(path)).toEqual(before)
  expect(statSync(path).mtimeMs).toBe(mtime)
  expect(readFileSync(mirror, 'utf8')).toBe('legacy ledger')
  expect(readdirSync(destRoot).sort()).toEqual(['current-workflow.json', 'workflows.json'])
})

it('enrolls a new run before ordinary adopt can copy it', async () => {
  git('init', '--quiet')
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'handoff-source')
  const plan = handoffPlan
  const started = await checkpointCli(
    'checkpoint',
    'start',
    'task',
    '--plan',
    plan,
    '--handoff-ready',
  )
  expect(started.code).toBe(0)
  const sourceLedger = join(srcRoot, 'workflows.json')
  const initial = JSON.parse(readFileSync(sourceLedger, 'utf8'))
  expect(Object.keys(initial.workflows)).toEqual([`${key}::handoff-source`])
  const authority = initial.workflows[`${key}::handoff-source`].handoff_authority
  expect(authority).toEqual({
    host: 'claude',
    session_id: 'handoff-source',
    run_id: expect.stringMatching(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
    ),
  })
  expect(await currentEntry()).toMatchObject({ sub, status: 'pending', gate_fired: true })
  expect(existsSync(join(srcRoot, 'current-workflow.json'))).toBe(false)
  const original = readFileSync(sourceLedger)
  const mtime = statSync(sourceLedger).mtimeMs
  await expect(checkpointCli('checkpoint', 'start', 'task', '--plan', plan)).rejects.toThrow(
    'cannot replace a --handoff-ready workflow run',
  )
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  vi.stubEnv('CODEX_SESSION_ID', 'handoff-target')
  expect(await adopt('claude')).toMatchObject({
    code: 1,
    err: expect.stringContaining('--handoff-ready'),
  })
  expect(await readCurrentWorkflow()).toBeNull()
  expect(readdirSync(destRoot)).toEqual([])
  expect(readFileSync(sourceLedger)).toEqual(original)
  expect(statSync(sourceLedger).mtimeMs).toBe(mtime)
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  await dispatch()
  expect(await readCurrentWorkflow()).toMatchObject({ handoff_authority: authority })
})

it('refuses headless engine admission into an enrolled slot before loading workflow input', async () => {
  vi.stubEnv('CODEX_SESSION_ID', 'headless-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { runWorkflow } = await import('../../src/workflow/run.js')
  for (const opts of [{}, { subOf: 'task' }]) {
    await expect(runWorkflow(join(repo, 'not-read.yaml'), {}, opts)).rejects.toThrow('headless')
  }
  expect(readdirSync(destRoot)).toEqual(['workflows.json'])
})

it('does not freeze a run stored outside the configured source root', async () => {
  const alternate = join(home, 'alternate-codex', 'harnessed')
  mkdirSync(alternate, { recursive: true })
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', alternate)
  vi.stubEnv('CODEX_SESSION_ID', 'alternate-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const ledger = join(alternate, 'workflows.json')
  const before = readFileSync(ledger)
  await expect(checkpointCli('checkpoint', 'handoff', '--to', 'claude')).rejects.toThrow(
    'configured handoff source root',
  )
  expect(readFileSync(ledger)).toEqual(before)
})

it('refuses direct engine checkpoint publication on the frozen slot', async () => {
  vi.stubEnv('CODEX_SESSION_ID', 'direct-engine-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  expect((await checkpointCli('checkpoint', 'handoff', '--to', 'claude')).code).toBe(0)
  const { completePhase } = await import('../../src/checkpoint/engineHook.js')
  await expect(
    completePhase({ phaseId: sub, status: 'complete', transitionWorkflowComplete: false }),
  ).rejects.toThrow('frozen')
  expect(existsSync(checkpointPath())).toBe(false)
})

it('refuses SIGINT checkpoint publication on the frozen slot', async () => {
  vi.stubEnv('CODEX_SESSION_ID', 'direct-sigint-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  expect((await checkpointCli('checkpoint', 'handoff', '--to', 'claude')).code).toBe(0)
  const { registerSigintTrap, resetSigintTrap } = await import('../../src/checkpoint/sigintTrap.js')
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  registerSigintTrap(() => ({ phase: sub, lastTask: 'fixture' }))
  const listener = process.listeners('SIGINT').at(-1)
  try {
    listener?.('SIGINT')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(err.mock.calls.flat().map(String).join('\n')).toContain('frozen')
    expect(existsSync(checkpointPath())).toBe(false)
  } finally {
    if (listener) process.off('SIGINT', listener)
    resetSigintTrap()
    err.mockRestore()
    exit.mockRestore()
  }
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('checks attempts after acquiring the same lock as dispatch', async () => {
  git('init', '--quiet')
  vi.stubEnv('CODEX_SESSION_ID', 'concurrent-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { freezeHandoffSource, mutateWorkflow } = await import('../../src/checkpoint/state.js')
  const { newResultAttempt } = await import('../../src/cli/lib/resultArtifact.js')
  const attempt = newResultAttempt(sub, 0)
  const entered = deferred()
  const finish = deferred()
  const dispatchWrite = mutateWorkflow(async (slot) => {
    entered.resolve()
    await finish.promise
    return {
      ...slot,
      sub_progress:
        slot.sub_progress?.map((entry) => ({ ...entry, result_attempt: attempt })) ?? [],
    }
  })
  await entered.promise
  const lockfile = (await import('proper-lockfile')).default
  const lockAttempted = deferred()
  const originalLock = lockfile.lock
  const observeLock = vi.spyOn(lockfile, 'lock').mockImplementation((...args) => {
    lockAttempted.resolve()
    return originalLock(...args)
  })
  try {
    const freeze = freezeHandoffSource('claude')
    // A root-validation failure must also unblock the test so it fails explicitly.
    await Promise.race([lockAttempted.promise, freeze.catch(() => undefined)])
    const refused = expect(freeze).rejects.toThrow('unsettled')
    finish.resolve()
    await Promise.all([dispatchWrite, refused])
  } finally {
    finish.resolve()
    observeLock.mockRestore()
  }
  expect((await currentEntry())?.result_attempt?.id).toBe(attempt.id)
  expect((await readCurrentWorkflow())?.handoff_authority?.frozen).toBeUndefined()
})

it.each([false, true])('refuses a prompt settled during rendering (freeze=%s)', async (freeze) => {
  git('init', '--quiet')
  vi.stubEnv('CODEX_SESSION_ID', 'render-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  const rolePrompts = await import('../../src/workflow/rolePrompts.js')
  const entered = deferred()
  const finish = deferred()
  const render = vi.spyOn(rolePrompts, 'loadRolePrompts').mockImplementationOnce(async () => {
    entered.resolve()
    await finish.promise
    return {}
  })
  const program = new Command().exitOverride()
  registerPrompt(program)
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new ExitError(Number(code))
  })
  const outcome = program
    .parseAsync(['node', 'harnessed', 'prompt', sub, ...(freeze ? ['--json'] : [])])
    .catch((error: unknown) => error)
  try {
    await Promise.race([entered.promise, outcome])
    expect((await currentEntry())?.result_attempt?.id).toBeDefined()
    const { deps } = captureRunDeps()
    await expect(
      runCheckpointFail(sub, { summary: 'settled while rendering' }, deps),
    ).rejects.toMatchObject({ code: 1 })
    expect((await currentEntry())?.result_attempt).toBeNull()
    if (freeze) await freezeHandoffSource('claude')
    const ledger = join(destRoot, 'workflows.json')
    const before = readFileSync(ledger)
    const mtime = statSync(ledger).mtimeMs
    finish.resolve()
    expect(await outcome).toMatchObject({
      message: expect.stringContaining(freeze ? 'frozen' : 'dispatch changed'),
    })
    expect(output).not.toHaveBeenCalled()
    expect(readFileSync(ledger)).toEqual(before)
    expect(statSync(ledger).mtimeMs).toBe(mtime)
  } finally {
    finish.resolve()
    await outcome
    render.mockRestore()
    output.mockRestore()
    exit.mockRestore()
  }
})

it.each([
  'corrupt source',
  'legacy destination copy',
])('rechecks %s behind the destination lock without locking source', async (conflict) => {
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { claimHandoff, freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  const id = await freezeHandoffSource('codex')
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  vi.stubEnv('CODEX_SESSION_ID', 'target')
  const sourcePath = join(srcRoot, 'workflows.json')
  const destPath = join(destRoot, 'workflows.json')
  const lockfile = (await import('proper-lockfile')).default
  const lockAttempted = deferred()
  const unlocked = deferred()
  const originalLock = lockfile.lock
  const observeLock = vi.spyOn(lockfile, 'lock').mockImplementation(async (...args) => {
    lockAttempted.resolve()
    await unlocked.promise
    return originalLock(...args)
  })
  const claim = claimHandoff('claude', id)
  try {
    await Promise.race([claim.catch(() => undefined), lockAttempted.promise])
    expect(observeLock).toHaveBeenCalledTimes(1)
    expect(observeLock.mock.calls[0]?.[0]).toBe(destRoot)
    if (conflict === 'corrupt source') writeFileSync(sourcePath, '{corrupt source')
    else writeStore(destRoot, { workflows: { [key]: envelope('legacy-copy') } })
    const beforeSource = readFileSync(sourcePath)
    const sourceTime = statSync(sourcePath).mtimeMs
    const beforeDest = existsSync(destPath) ? readFileSync(destPath) : null
    const refused = expect(claim).rejects.toThrow(
      conflict === 'corrupt source' ? 'unreadable' : 'occupied',
    )
    unlocked.resolve()
    await refused
    expect(existsSync(join(srcRoot, '.lock'))).toBe(false)
    expect(readFileSync(sourcePath)).toEqual(beforeSource)
    expect(statSync(sourcePath).mtimeMs).toBe(sourceTime)
    expect(existsSync(destPath) ? readFileSync(destPath) : null).toEqual(beforeDest)
  } finally {
    unlocked.resolve()
    await claim.catch(() => undefined)
    observeLock.mockRestore()
  }
})

it('serializes simultaneous claims by two receiving sessions', async () => {
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { claimHandoff, freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  const id = await freezeHandoffSource('codex')
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  vi.stubEnv('CODEX_SESSION_ID', 'first')
  const first = claimHandoff('claude', id)
  vi.stubEnv('CODEX_SESSION_ID', 'second')
  const second = claimHandoff('claude', id)
  const results = await Promise.allSettled([first, second])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const refusal = results.find((r) => r.status === 'rejected')
  expect(refusal?.reason).toMatchObject({ message: expect.stringContaining('already claimed') })
  const store = JSON.parse(readFileSync(join(destRoot, 'workflows.json'), 'utf8'))
  const claimed = store.handoff_claims[id].target_session_id
  expect(['first', 'second']).toContain(claimed)
  expect(Object.keys(store.workflows)).toEqual([`${key}::${claimed}`])
  expect(store.workflows[`${key}::${claimed}`].handoff_authority.session_id).toBe(claimed)
})

// ── Phase 91 D1 — a handoff root that is spelled, not canonical ──────────────
//
// Git Bash hands native programs `C:/…` spelled with forward slashes, and a
// shell variable often carries a trailing separator. Neither names a different
// directory, but `canonicalHandoffRoot` compared the spelling itself
// (`resolve(path) !== path`) and refused the handoff as `malformed handoff root`
// — without saying which root.
//
// TDD: written RED. Both spellings are accepted wherever a handoff root is read
// (the freeze target, the claim source, the state root override); a root that is
// genuinely malformed is still refused, now naming the path as given.

const RESPELLINGS = ['forward slashes', 'trailing separator'] as const

/** The same directory, spelled the way a shell hands it over. Outside win32 the
 *  forward-slash spelling IS the native one, so that cell only exercises it. */
function respell(native: string, variant: (typeof RESPELLINGS)[number]): string {
  if (variant === 'trailing separator') return `${native}${sep}`
  return process.platform === 'win32' ? native.replaceAll('\\', '/') : native
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/

it.each(RESPELLINGS)('freezes for a target home spelled with %s', async (variant) => {
  mkdirSync(srcRoot, { recursive: true })
  vi.stubEnv('CLAUDE_CONFIG_DIR', respell(join(home, '.claude'), variant))
  vi.stubEnv('CODEX_SESSION_ID', 'spelled-target-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  const id = await freezeHandoffSource('claude')
  expect(id).toMatch(UUID)
  const store = JSON.parse(readFileSync(join(destRoot, 'workflows.json'), 'utf8'))
  expect(store.workflows[`${key}::spelled-target-source`].handoff_authority.frozen).toMatchObject({
    transfer_id: id,
    target_host: 'claude',
    target_root: realpathSync.native(srcRoot),
  })
})

it.each(RESPELLINGS)('claims from a source home spelled with %s', async (variant) => {
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CONFIG_DIR', respell(join(home, '.claude'), variant))
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'spelled-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  const { claimHandoff, freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  const id = await freezeHandoffSource('codex')
  vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
  vi.stubEnv('CODEX_SESSION_ID', 'spelled-target')
  const claim = await claimHandoff('claude', id)
  expect(claim).toMatchObject({ source_host: 'claude', target_session_id: 'spelled-target' })
})

it.each(RESPELLINGS)('freezes under a state root override spelled with %s', async (variant) => {
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'override-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  // The enrollment stays under the native spelling: only the freeze sees this one.
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', respell(srcRoot, variant))
  const { freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  expect(await freezeHandoffSource('codex')).toMatch(UUID)
})

// A genuinely malformed root stays refused, and the refusal names the path as given.
it.each([
  ['relative-home', 'malformed handoff root: relative-home'],
  ['relative/home', /malformed handoff root: relative\/home$/],
] as const)('refuses a non-absolute handoff root (%s), naming it', async (value, message) => {
  vi.stubEnv('CODEX_SESSION_ID', 'malformed-target-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  vi.stubEnv('CLAUDE_CONFIG_DIR', value)
  const { freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  await expect(freezeHandoffSource('claude')).rejects.toThrow(message)
})

// Phase 91 D1 guards — the spellings that must STAY malformed once a forward
// slash and one trailing separator are read as the native spelling. The `.`,
// `..` and doubled-separator roots are built from the real fixture home: they
// name a directory that exists and is canonical, so the refusal is about the
// spelling alone.

/** Enroll under the fixture's own home, then offer `value` as the freeze
 *  target. The refusal must name it exactly as given. */
async function refuseMalformedRoot(value: string): Promise<void> {
  vi.stubEnv('CODEX_SESSION_ID', 'malformed-target-source')
  expect((await startHandoff('--plan', handoffPlan)).code).toBe(0)
  vi.stubEnv('CLAUDE_CONFIG_DIR', value)
  const { freezeHandoffSource } = await import('../../src/checkpoint/state.js')
  await expect(freezeHandoffSource('claude')).rejects.toThrow(`malformed handoff root: ${value}`)
}

// [label, the root as offered to the freeze]. Built at run time: every cell
// gets a fresh fixture home.
const SPELLING_ROOTS = [
  ['a dot segment', () => `${dirname(home)}${sep}.${sep}${basename(home)}`],
  ['a dot-dot segment', () => `${dirname(home)}${sep}unused${sep}..${sep}${basename(home)}`],
  ['a doubled separator', () => `${dirname(home)}${sep}${sep}${basename(home)}`],
  ['two trailing separators', () => `${home}${sep}${sep}`],
] as const

it.each(SPELLING_ROOTS)('refuses a handoff root with %s, naming it', async (_label, root) => {
  await refuseMalformedRoot(root())
})

// Drive-relative, root-relative and UNC paths exist on win32 alone: elsewhere
// `/a/b` and `//server/share` are ordinary absolute paths.
it.skipIf(process.platform !== 'win32').each([
  ['a drive-relative path', 'C:'],
  ['a root-relative path', '\\a\\b'],
  ['a forward-slashed root-relative path', '/a/b'],
  ['a UNC path', '\\\\server\\share'],
  ['a forward-slashed UNC path', '//server/share'],
] as const)('refuses %s as a handoff root, naming it', async (_label, value) => {
  await refuseMalformedRoot(value)
})

// ── Phase 91 D2 — a result file that starts with a byte order mark ───────────
//
// The writer of a result file can prepend a byte order mark unasked. The
// attempt line is then not the first line the UTF-8-only decode sees, so
// `checkpoint complete --result-file <file> --wait 5` polls a file that carries
// the right attempt and the right promise until it times out. TDD: written RED.

/** [label, byte order mark, encoding]. */
const BOM_MARKS = [
  ['UTF-8', [0xef, 0xbb, 0xbf], 'utf8'],
  ['UTF-16 LE', [0xff, 0xfe], 'utf16le'],
  ['UTF-16 BE', [0xfe, 0xff], 'utf16be'],
] as const

/** `text` in `encoding`, the byte order mark prepended. UTF-16 BE is the UTF-16
 *  LE buffer with every byte pair swapped: Buffer has no BE encoding, and
 *  TextDecoder only ever yields UTF-8. */
function withByteOrderMark(
  text: string,
  mark: readonly number[],
  encoding: (typeof BOM_MARKS)[number][2],
): Buffer {
  const body = Buffer.from(text, encoding === 'utf16be' ? 'utf16le' : encoding)
  return Buffer.concat([Buffer.from(mark), encoding === 'utf16be' ? body.swap16() : body])
}

it.each(BOM_MARKS)('completes from a %s-marked result file', async (_label, mark, encoding) => {
  git('init', '--quiet')
  seedAttempt()
  // task-code declares progress.md, so the evidence guard asks for it once the
  // claim can be read. The fixture supplies it and the completion stays unforced.
  writeFileSync(join(repo, 'progress.md'), 'Fixture evidence for checkpoint complete.\n')
  const result = await dispatch()
  mkdirSync(dirname(result.file), { recursive: true })
  writeFileSync(result.file, withByteOrderMark(result.contents, mark, encoding))
  const completed = await checkpointCli(...completeArgs(result.file, '--wait', '5'))
  const detail = 'err' in completed ? completed.err : completed.out
  expect(completed.code, detail).toBe(0)
  expect((await currentEntry())?.status).toBe('done')
})

const builtCliEntry = process.env.HARNESSED_CHECKPOINT_SMOKE_ENTRY

it.skipIf(!builtCliEntry)('claims a prepared run once in the exact destination session', () => {
  git('init', '--quiet')
  commit()
  let runCwd = repo
  const cli = (host: 'claude' | 'codex', sid: string, ...args: string[]) => {
    const run = spawnSync(process.execPath, [builtCliEntry as string, ...args], {
      cwd: runCwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        HARNESSED_PLATFORM: host,
        HARNESSED_ROOT_OVERRIDE: host === 'claude' ? srcRoot : destRoot,
        [host === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_SESSION_ID']: sid,
      },
      timeout: 30_000,
    })
    if (run.error) throw run.error
    return run
  }
  const start = cli(
    'claude',
    'source',
    'checkpoint',
    'start',
    'task',
    '--handoff-ready',
    '--plan',
    handoffPlan,
  )
  expect(start.status, start.stderr).toBe(0)
  const old = cli('claude', 'source', 'prompt', sub, '--json')
  expect(old.status, old.stderr).toBe(0)
  const oldDispatch = JSON.parse(old.stdout)
  const oldFile: string = oldDispatch.result_file
  const oldToken = oldDispatch.prompt.match(/Checkpoint-Attempt: [0-9a-f-]{36}/)?.[0]
  expect(oldToken).toBeDefined()
  writeResult({ file: oldFile, contents: `${oldToken}\n<promise>COMPLETE</promise>\n` })
  cli('claude', 'source', 'checkpoint', 'fail', sub, '--summary', 'source progress')
  const freeze = cli('claude', 'source', 'checkpoint', 'handoff', '--to', 'codex')
  expect(freeze.status, freeze.stderr).toBe(0)
  const id = freeze.stdout.trim()
  const intent = { master: 'task', ts: new Date().toISOString() }
  const sourcePath = join(srcRoot, 'workflows.json')
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
  source.intents = { [`${key}::source`]: intent }
  writeStore(srcRoot, source)
  const snapshot = (path: string) => ({ bytes: readFileSync(path), mtime: statSync(path).mtimeMs })
  const fingerprintSource = () =>
    readdirSync(srcRoot, { encoding: 'utf8', recursive: true })
      .sort()
      .map((name) => {
        const path = join(srcRoot, name)
        return [name, statSync(path).isFile() ? snapshot(path) : null]
      })
  const beforeSource = fingerprintSource()
  const claim = ['checkpoint', 'adopt', '--from', 'claude', '--transfer-id', id]
  const destPath = join(destRoot, 'workflows.json')
  const refuseClaim = (message: string, sid = 'target', args = claim) => {
    const refused = cli('codex', sid, ...args)
    expect(refused.status, refused.stderr).toBe(1)
    expect(refused.stderr).toContain(message)
    expect(refused.stdout).toBe('')
    expect(fingerprintSource()).toEqual(beforeSource)
  }
  refuseClaim('exact live destination session', '')
  refuseClaim('--from', 'target', ['checkpoint', 'adopt', '--transfer-id', id])
  refuseClaim('opposite host', 'target', [
    'checkpoint',
    'adopt',
    '--from',
    'codex',
    '--transfer-id',
    id,
  ])
  refuseClaim('no matching prepared', 'target', [
    ...claim.slice(0, -1),
    '945e7abe-5881-4b0d-8426-eee26471b544',
  ])
  const alias = join(home, 'source-alias')
  symlinkSync(dirname(srcRoot), alias, 'junction')
  vi.stubEnv('CLAUDE_CONFIG_DIR', alias)
  refuseClaim('not a canonical directory')
  vi.stubEnv('CLAUDE_CONFIG_DIR', dirname(destRoot))
  refuseClaim('separate host roots')
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined)
  vi.stubEnv('CODEX_HOME', join(home, 'wrong-target'))
  refuseClaim('not the configured handoff target root')
  vi.stubEnv('CODEX_HOME', undefined)
  runCwd = join(home, 'wrong-repository')
  mkdirSync(runCwd)
  refuseClaim('no matching prepared')
  runCwd = repo
  expect(existsSync(destPath)).toBe(false)
  linkSync(sourcePath, destPath)
  refuseClaim('regular, unaliased file')
  rmSync(destPath)
  for (const occupiedKey of [key, `${key}::target`]) {
    writeStore(destRoot, { workflows: { [occupiedKey]: envelope('legacy-copy') } })
    const occupied = snapshot(destPath)
    refuseClaim('occupied')
    expect(snapshot(destPath)).toEqual(occupied)
  }
  const repoAlias = join(home, 'repo-alias')
  symlinkSync(repo, repoAlias, 'junction')
  writeStore(destRoot, { workflows: { [repoKey(repoAlias)]: envelope('aliased-legacy-copy') } })
  const occupiedViaAlias = snapshot(destPath)
  refuseClaim('occupied')
  expect(snapshot(destPath)).toEqual(occupiedViaAlias)
  writeFileSync(destPath, '{corrupt destination')
  const corrupt = snapshot(destPath)
  refuseClaim('unreadable')
  expect(snapshot(destPath)).toEqual(corrupt)
  rmSync(destPath)
  const first = cli('codex', 'target', ...claim)
  expect(first.status, first.stderr).toBe(0)
  const dest = JSON.parse(readFileSync(destPath, 'utf8'))
  const sourceSlot = source.workflows[`${key}::source`]
  const targetKey = `${key}::target`
  expect(Object.keys(dest.workflows)).toEqual([targetKey])
  expect(dest.workflows[targetKey]).toMatchObject({
    started_at: sourceSlot.started_at,
    last_checkpoint_path: sourceSlot.last_checkpoint_path,
    sub_progress: sourceSlot.sub_progress,
    handoff_authority: {
      host: 'codex',
      session_id: 'target',
      run_id: sourceSlot.handoff_authority.run_id,
    },
  })
  expect(dest.workflows[targetKey].handoff_authority.frozen).toBeUndefined()
  expect(dest.intents).toBeUndefined()
  const beforeOnward = snapshot(destPath)
  const onward = cli('codex', 'target', 'checkpoint', 'handoff', '--to', 'claude')
  expect(onward.status).toBe(1)
  expect(onward.stdout).toBe('')
  expect(snapshot(destPath)).toEqual(beforeOnward)
  const deniedReset = cli('codex', 'target', 'checkpoint', 'start', 'task', '--plan', handoffPlan)
  expect(deniedReset.status).toBe(1)
  const beforeDispatch = snapshot(destPath)
  const undispatchedFail = cli('codex', 'target', 'checkpoint', 'fail', sub, '--force')
  expect(undispatchedFail.status).toBe(1)
  expect(snapshot(destPath)).toEqual(beforeDispatch)
  expect(cli('codex', 'target', ...completeArgs(oldFile, '--force')).status).toBe(1)
  expect(cli('codex', 'target', 'checkpoint', 'complete', sub, '--force').status).toBe(1)
  const fresh = cli('codex', 'target', 'prompt', sub, '--json')
  expect(fresh.status, fresh.stderr).toBe(0)
  const { result_file: freshFile, prompt } = JSON.parse(fresh.stdout)
  expect(freshFile).not.toBe(oldFile)
  expect(cli('codex', 'target', ...completeArgs(oldFile, '--force')).status).toBe(1)
  const token = prompt.match(/Checkpoint-Attempt: [0-9a-f-]{36}/)?.[0]
  expect(token).toBeDefined()
  writeResult({ file: freshFile, contents: `${token}\n<promise>COMPLETE</promise>\n` })
  const completion = cli('codex', 'target', ...completeArgs(freshFile, '--force'))
  expect(completion.status, completion.stderr).toBe(0)
  expect(JSON.parse(readFileSync(destPath, 'utf8')).workflows[targetKey].status).toBe('complete')
  const afterProgress = snapshot(destPath)
  const replay = cli('codex', 'target', ...claim)
  expect(replay.status, replay.stderr).toBe(0)
  expect(replay.stdout).toBe(first.stdout)
  expect(cli('codex', 'other', ...claim).status).toBe(1)
  expect(snapshot(destPath)).toEqual(afterProgress)
  const frozen = cli('claude', 'source', 'status', '--recover')
  expect(frozen.status, frozen.stderr).toBe(0)
  expect(frozen.stdout).toContain('frozen')
  expect(frozen.stdout).toContain(`checkpoint adopt --from claude --transfer-id ${id}`)
  expect(frozen.stdout).not.toContain(`harnessed prompt ${sub}`)
  expect(cli('codex', 'target', 'status', '--recover').stdout).toContain('claimed')
  const prune = cli('codex', 'maintenance', 'gc', '--older-than', '0d')
  expect(prune.status, prune.stderr).toBe(0)
  const afterPrune = snapshot(destPath)
  const pruned = JSON.parse(afterPrune.bytes.toString())
  expect(pruned.workflows[targetKey]).toBeUndefined()
  expect(pruned.handoff_claims[id]).toMatchObject({ target_session_id: 'target' })
  expect(cli('codex', 'target', ...claim).stdout).toBe(first.stdout)
  expect(cli('codex', 'other', ...claim).status).toBe(1)
  expect(cli('codex', 'target', 'status', '--recover').stdout).toContain('slot was pruned')
  expect(cli('codex', 'target', 'checkpoint', 'start', 'task').status).toBe(1)
  expect(snapshot(destPath)).toEqual(afterPrune)
  pruned.handoff_claims['not-a-transfer-id'] = null
  writeStore(destRoot, pruned)
  const corruptReceipt = snapshot(destPath)
  refuseClaim('unreadable')
  expect(snapshot(destPath)).toEqual(corruptReceipt)
  expect(fingerprintSource()).toEqual(beforeSource)
})
it.skipIf(!builtCliEntry)(
  'refuses frozen workflow commands before native startup migrations',
  () => {
    git('init', '--quiet')
    commit()
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', undefined)
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'native-source')
    const cli = (...args: string[]) => {
      const run = spawnSync(process.execPath, [builtCliEntry as string, ...args], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 30_000,
      })
      if (run.error) throw run.error
      return run
    }
    const start = cli('checkpoint', 'start', 'task', '--handoff-ready', '--plan', handoffPlan)
    expect(start.status, start.stderr).toBe(0)
    const freeze = cli('checkpoint', 'handoff', '--to', 'codex')
    expect(freeze.status, freeze.stderr).toBe(0)

    const legacy = join(home, '.harnessed')
    const keep = join(legacy, 'keep')
    mkdirSync(legacy)
    writeFileSync(keep, 'legacy fixture')
    const ledger = join(srcRoot, 'workflows.json')
    const seeded = JSON.parse(readFileSync(ledger, 'utf8'))
    if (process.platform === 'win32') {
      seeded.workflows[`${key.toUpperCase()}-OTHER`] = envelope('ordinary')
      writeStore(srcRoot, seeded)
    }
    const before = readFileSync(ledger)
    const mtime = statSync(ledger).mtimeMs
    for (const action of [
      ['--lang', 'en', 'prompt', sub, '--json'],
      ['checkpoint', 'complete', sub, '--force'],
      ['checkpoint', 'fail', sub],
      ['checkpoint', 'reopen', sub, '--reason', 'fixture'],
      ['checkpoint', 'start', 'task', '--plan', handoffPlan],
      ['compact'],
      ['retro', '--done'],
      ['reject', sub],
      ['run', sub, '--dry-run'],
    ]) {
      const refused = cli(...action)
      expect(refused.status, refused.stderr).toBe(1)
      expect(refused.stderr).toContain('frozen')
      expect(refused.stderr).not.toContain('migration deferred')
      expect(existsSync(keep), action.join(' ')).toBe(true)
      expect(existsSync(join(home, '.harnessed.legacy-bak'))).toBe(false)
      expect(readFileSync(ledger)).toEqual(before)
      expect(statSync(ledger).mtimeMs).toBe(mtime)
    }
    const version = cli('--version')
    expect(version.status, version.stderr).toBe(0)
    expect(readFileSync(join(home, '.harnessed.legacy-bak', 'keep'), 'utf8')).toBe('legacy fixture')
  },
)
it.skipIf(!builtCliEntry)('imports the legacy root on the first ordinary checkpoint start', () => {
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', undefined)
  const legacy = join(home, '.harnessed')
  writeStore(legacy, { workflows: { [`${key}-other`]: envelope('legacy-neighbor') } })
  const start = spawnSync(
    process.execPath,
    [builtCliEntry as string, 'checkpoint', 'start', 'task', '--plan', handoffPlan],
    { cwd: repo, encoding: 'utf8' },
  )
  expect(start.status, start.stderr).toBe(0)
  const migrated = JSON.parse(readFileSync(join(srcRoot, 'workflows.json'), 'utf8'))
  expect(migrated.workflows[`${key}-other`]?.phase).toBe('legacy-neighbor')
  expect(existsSync(legacy)).toBe(false)
})

it.skipIf(!builtCliEntry || process.platform !== 'win32').each(['mutate', 'recover'])(
  'finds a mixed-case ordinary Windows slot on first %s',
  (mode) => {
    writeStore(destRoot, {
      workflows: {
        [key.toUpperCase()]: envelope('mixed-case-phase', {
          sub_progress: [{ sub, status: 'pending', gate_fired: true }],
        }),
      },
    })
    const ledger = join(destRoot, 'workflows.json')
    const before = readFileSync(ledger)
    const args = mode === 'mutate' ? ['prompt', sub, '--json'] : ['status', '--recover']
    const result = spawnSync(process.execPath, [builtCliEntry as string, ...args], {
      cwd: repo,
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    if (mode === 'mutate') {
      expect(JSON.parse(result.stdout).result_file).toEqual(expect.any(String))
      expect(JSON.parse(readFileSync(ledger, 'utf8')).workflows[key]?.phase).toBe(
        'mixed-case-phase',
      )
    } else {
      expect(result.stdout).toContain('mixed-case-phase')
      expect(readFileSync(ledger)).toEqual(before)
    }
  },
)

it.skipIf(!builtCliEntry)('freezes the exact source and refuses publication after handoff', () => {
  git('init', '--quiet')
  commit()
  vi.stubEnv('HARNESSED_PLATFORM', 'claude')
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', srcRoot)
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'freeze-source')
  const cli = (...args: string[]) => {
    const run = spawnSync(process.execPath, [builtCliEntry as string, ...args], {
      cwd: repo,
      encoding: 'utf8',
    })
    if (run.error) throw run.error
    return run
  }
  const start = cli('checkpoint', 'start', 'task', '--handoff-ready', '--plan', handoffPlan)
  expect(start.status, start.stderr).toBe(0)
  const args = ['checkpoint', 'handoff', '--to', 'codex']
  const ledger = join(srcRoot, 'workflows.json')
  const initial = readFileSync(ledger)
  const seeded = JSON.parse(initial.toString())
  seeded.workflows[key] = envelope('legacy-copy')
  writeStore(srcRoot, seeded)
  const occupied = readFileSync(ledger)
  const conflict = cli(...args)
  expect(conflict.status).toBe(1)
  expect(conflict.stderr).toContain('conflicting')
  expect(conflict.stdout).toBe('')
  expect(readFileSync(ledger)).toEqual(occupied)
  writeFileSync(ledger, '{broken')
  const corrupt = cli(...args)
  expect(corrupt.status).toBe(1)
  expect(corrupt.stderr).toContain('unreadable')
  expect(corrupt.stdout).toBe('')
  expect(readFileSync(ledger, 'utf8')).toBe('{broken')
  writeFileSync(ledger, initial)
  for (const sid of [undefined, 'alien-source']) {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', sid)
    const missing = cli(...args)
    expect(missing.status).toBe(1)
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain('exact')
  }
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'freeze-source')
  expect(cli('checkpoint', 'handoff', '--to', 'claude').stderr).toContain('opposite')
  vi.stubEnv('CODEX_HOME', dirname(srcRoot))
  expect(cli(...args).stderr).toContain('separate')
  const alias = join(home, 'root-alias')
  symlinkSync(dirname(srcRoot), alias, 'junction')
  vi.stubEnv('CODEX_HOME', alias)
  expect(cli(...args).stderr).toContain('not a canonical directory')
  vi.stubEnv('CODEX_HOME', 'relative-home')
  expect(cli(...args).stderr).toContain('malformed handoff root')
  vi.stubEnv('CODEX_HOME', undefined)
  expect(readFileSync(ledger)).toEqual(initial)
  const dispatched = cli('prompt', sub, '--json')
  expect(dispatched.status, dispatched.stderr).toBe(0)
  const unsettled = readFileSync(ledger)
  const busy = cli(...args)
  expect(busy.status).toBe(1)
  expect(busy.stderr).toContain('unsettled')
  expect(busy.stdout).toBe('')
  expect(readFileSync(ledger)).toEqual(unsettled)
  const failed = cli('checkpoint', 'fail', sub, '--summary', 'fixture settlement')
  expect(failed.status).toBe(1)
  expect(failed.stderr).not.toContain('frozen')
  const frozen = cli(...args)
  expect(frozen.status, frozen.stderr).toBe(0)
  expect(frozen.stdout.trim()).toMatch(/^[\da-f-]{36}$/)
  const before = readFileSync(ledger)
  expect(JSON.parse(before.toString()).workflows[`${key}::freeze-source`]).toMatchObject({
    handoff_authority: {
      host: 'claude',
      session_id: 'freeze-source',
      frozen: {
        transfer_id: frozen.stdout.trim(),
        source_root: realpathSync.native(srcRoot),
        target_host: 'codex',
        target_root: realpathSync.native(destRoot),
        repo_key: key,
      },
    },
  })
  vi.stubEnv('CODEX_HOME', join(home, 'retarget'))
  const retarget = cli(...args)
  expect(retarget.status).toBe(1)
  expect(retarget.stdout).toBe('')
  expect(retarget.stderr).toContain('already frozen')
  vi.stubEnv('CODEX_HOME', undefined)
  const mtime = statSync(ledger).mtimeMs
  const files = readdirSync(srcRoot, { recursive: true }).sort()
  expect(cli(...args).stdout).toBe(frozen.stdout)
  for (const action of [
    ['prompt', sub, '--json'],
    ['checkpoint', 'complete', sub, '--force'],
    ['checkpoint', 'fail', sub, '--reason', 'fixture failure'],
    ['checkpoint', 'reopen', sub, '--reason', 'fixture reopen'],
    ['checkpoint', 'start', 'task', '--plan', handoffPlan],
    ['compact'],
    ['retro', '--done'],
    ['run', sub, '--dry-run'],
  ]) {
    const refusal = cli(...action)
    expect(refusal.status, refusal.stderr).toBe(1)
    expect(refusal.stderr).toContain('frozen')
  }
  expect(readFileSync(ledger)).toEqual(before)
  expect(statSync(ledger).mtimeMs).toBe(mtime)
  expect(readdirSync(srcRoot, { recursive: true }).sort()).toEqual(files)
  expect(readdirSync(destRoot)).toEqual([])
})
it.skipIf(!builtCliEntry || process.platform !== 'win32')(
  'built CLI refuses a case-variant legacy slot without running migration',
  () => {
    vi.stubEnv('CODEX_SESSION_ID', 'existing-slot')
    writeStore(destRoot, { workflows: { [key.toUpperCase()]: envelope('ordinary') } })
    const ledger = join(destRoot, 'workflows.json')
    const before = readFileSync(ledger)
    const mtime = statSync(ledger).mtimeMs
    const run = spawnSync(
      process.execPath,
      [
        builtCliEntry as string,
        'checkpoint',
        'start',
        'task',
        '--handoff-ready',
        '--plan',
        handoffPlan,
      ],
      { cwd: repo, encoding: 'utf8' },
    )
    if (run.error) throw run.error
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('already exists')
    expect(readFileSync(ledger)).toEqual(before)
    expect(statSync(ledger).mtimeMs).toBe(mtime)
  },
)

it.skipIf(!builtCliEntry)(
  'built CLI rejects a reopened attempt result and accepts the new result',
  async () => {
    const builtCli: typeof checkpointCli = async (...args) => {
      const run = spawnSync(process.execPath, [builtCliEntry as string, ...args], {
        cwd: repo,
        encoding: 'utf8',
      })
      if (run.error) throw run.error
      return { code: run.status ?? -1, out: run.stdout }
    }
    git('init', '--quiet')
    commit()
    seedAttempt()
    const old = await dispatch(builtCli)
    writeResult(old)
    writeFileSync(join(repo, 'progress.md'), 'Fixture evidence for checkpoint complete.\n')
    expect((await builtCli(...completeArgs(old.file))).code).toBe(0)
    expect((await builtCli('checkpoint', 'reopen', sub, '--reason', 'rework')).code).toBe(0)
    expect((await builtCli(...completeArgs(old.file))).code).toBe(1)
    expect((await builtCli(...completeArgs(old.file, '--force'))).code).toBe(1)
    expect((await currentEntry())?.status).toBe('pending')
    const fresh = await dispatch(builtCli)
    writeResult(fresh)
    expect((await builtCli(...completeArgs(fresh.file))).code).toBe(0)
    expect((await currentEntry())?.status).toBe('done')
  },
)

// ── wiring ───────────────────────────────────────────────────────────────────

describe('checkpoint adopt — CLI wiring', () => {
  it('`checkpoint adopt` parses without the <sub> positional', async () => {
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    const logs: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '))
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation((c?: number | string | null) => {
      throw new ExitError(typeof c === 'number' ? c : 0)
    })
    const program = new Command().exitOverride()
    registerCheckpoint(program)
    let code = -1
    try {
      await program.parseAsync(['node', 'harnessed', 'checkpoint', 'adopt', '--from', 'claude'])
    } catch (e) {
      if (e instanceof ExitError) code = e.code
      else throw e
    } finally {
      log.mockRestore()
      err.mockRestore()
      exit.mockRestore()
    }
    expect(code).toBe(0)
    expect(logs.join('\n')).toContain('adopted: phase-7')
  })

  it('the other actions still require <sub> and exit 1 without it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation((c?: number | string | null) => {
      throw new ExitError(typeof c === 'number' ? c : 0)
    })
    const program = new Command().exitOverride()
    registerCheckpoint(program)
    let code = -1
    try {
      await program.parseAsync(['node', 'harnessed', 'checkpoint', 'start'])
    } catch (e) {
      if (e instanceof ExitError) code = e.code
      else code = 1
    } finally {
      err.mockRestore()
      exit.mockRestore()
    }
    expect(code).toBe(1)
  })
})

// ── refusal wording ──────────────────────────────────────────────────────────

describe('checkpoint adopt — refusal wording', () => {
  it('D8 same host: names the resolved host, the provenance, and the fix', async () => {
    const r = await adopt('codex')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 本进程被解析为宿主 codex')
    expect(r.err).toContain('依据: HARNESSED_PLATFORM=codex')
    expect(r.err).toContain('--from 与当前宿主相同,无事可做。')
    expect(r.err).toContain(
      '修法: HARNESSED_PLATFORM=claude harnessed checkpoint adopt --from codex',
    )
  })

  it('D8 same host: the 依据 line follows the directory-probe rule, not a hardcoded case', async () => {
    vi.stubEnv('HARNESSED_PLATFORM', undefined)
    mkdirSync(join(home, '.claude'), { recursive: true })
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 本进程被解析为宿主 claude')
    expect(r.err).toContain('依据: directory probe (~/.claude 存在,incumbent)')
  })

  it('D8 same host: the 依据 line follows the .platform pin rule', async () => {
    vi.stubEnv('HARNESSED_PLATFORM', undefined)
    writeFileSync(join(destRoot, '.platform'), 'codex\n', 'utf8')
    const r = await adopt('codex')
    expect(r.err).toContain('依据: .platform pin')
    expect(r.err).toContain('~/.codex/harnessed/.platform')
  })

  it('D11 destination slot occupied and active', async () => {
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    writeStore(destRoot, {
      workflows: {
        [key]: envelope('phase-9', {
          sub_progress: [
            { sub: 'a', status: 'done', gate_fired: true },
            { sub: 'b', status: 'done', gate_fired: true },
            { sub: 'c', status: 'done', gate_fired: true },
            { sub: 'd', status: 'pending', gate_fired: true },
            { sub: 'e', status: 'pending', gate_fired: true },
          ],
        }),
      },
    })
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 本宿主当前槽位非空')
    expect(r.err).toContain('我的: phase-9 (status:active, 3/5 subs done)')
    expect(r.err).toContain('要接: phase-7 (来自 claude)')
    expect(r.err).toContain('adopt 不覆盖在途账本。先跑:')
    expect(r.err).toContain('harnessed checkpoint complete   # 或 pause')
  })

  it('D14 corrupt source ledger names the path and refuses to repair', async () => {
    mkdirSync(srcRoot, { recursive: true })
    writeFileSync(join(srcRoot, 'workflows.json'), '{ broken', 'utf8')
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain(
      `refused: 源账本在但读不动(JSON 损坏或 schema 不对): ${join(srcRoot, 'workflows.json')}`,
    )
    expect(r.err).toContain('不自动修。备份后检查,或在源宿主重建。')
  })

  it('D14 absent source ledger', async () => {
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 源宿主 claude 还没有账本')
  })

  it('T5 destination not set up points at `harnessed setup --platform codex`', async () => {
    rmSync(join(home, '.codex', 'prompts'), { recursive: true, force: true })
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 目标宿主 codex 还没 setup 过')
    expect(r.err).toContain('harnessed setup --platform codex')
  })

  it('T5 Claude destination refusal names workflow skill hash readiness, not commands', async () => {
    srcRoot = join(home, '.codex', 'harnessed')
    destRoot = join(home, '.claude', 'harnessed')
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', destRoot)
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })

    const r = await adopt('codex')

    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 目标宿主 claude 还没 setup 过')
    expect(r.err).toContain('没有 hash 匹配的 harnessed-generated workflow skill')
    expect(r.err).toContain(join(destRoot, 'skill-hashes.json'))
    expect(r.err).not.toContain('命令目录里没有 harnessed 生成的命令')
    expect(r.err).toContain('harnessed setup --platform claude')
  })

  it('unknown --from lists the known host ids', async () => {
    const r = await adopt('gemini')
    expect(r.code).toBe(1)
    expect(r.err).toContain("refused: --from 未知宿主 id 'gemini'")
    expect(r.err).toContain('claude | codex')
  })

  it('zero candidates lists the source ledger keys', async () => {
    writeStore(srcRoot, { workflows: { '/some/other/repo': envelope('elsewhere') } })
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: 源宿主 claude 的账本里没有这个仓的槽位')
    expect(r.err).toContain('/some/other/repo')
  })

  it('more than one candidate lists them all and never picks', async () => {
    writeStore(srcRoot, {
      workflows: {
        [`${key}::sess-a`]: envelope('phase-a'),
        [`${key}::sess-b`]: envelope('phase-b'),
      },
    })
    const r = await adopt('claude')
    expect(r.code).toBe(1)
    expect(r.err).toContain('2 个候选槽位')
    expect(r.err).toContain(`${key}::sess-a`)
    expect(r.err).toContain(`${key}::sess-b`)
  })
})

// ── success wording ──────────────────────────────────────────────────────────

describe('checkpoint adopt — success wording', () => {
  it('states the phase, the source host, the D12 pointer, the D5 lifetime and the D13 warning', async () => {
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    const r = await adopt('claude')
    expect(r.code).toBe(0)
    expect(r.out).toContain('adopted: phase-7 ← 宿主 claude')
    // D12 — the evidence pointer still aims into the SOURCE root and self-corrects.
    expect(r.out).toContain('/fake/source-root/checkpoints/phase-7.json')
    expect(r.out).toContain('checkpoint complete')
    // D5 — one-session lifetime notice.
    expect(r.out).toContain('接力寿命 = 本会话')
    // D13 — the stale source slot is named, with the command that clears it there.
    expect(r.out).toContain('源槽位仍在、未被改')
    expect(r.out).toContain('HARNESSED_PLATFORM=claude harnessed checkpoint complete phase-7')
    // the invariant this whole design rests on
    expect(r.out).toContain('跨根访问: 只读, 全程未写源根')
    // the superseded preview wording must NOT come back (D12 dropped the copy)
    expect(r.out).not.toContain('证据已随转')
    expect(r.out).not.toContain('指针已改写')
  })

  it('names the archive key when a paused slot was displaced', async () => {
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    writeStore(destRoot, { workflows: { [key]: envelope('phase-6', { status: 'paused' }) } })
    const r = await adopt('claude')
    expect(r.code).toBe(0)
    expect(r.out).toContain(`${key}::displaced-`)
  })

  it('does not mention an archive key when nothing was displaced', async () => {
    writeStore(srcRoot, { workflows: { [key]: envelope('phase-7') } })
    const r = await adopt('claude')
    expect(r.out).not.toContain('::displaced-')
  })

  it('reports the carried retro cadence when the source had one', async () => {
    writeStore(srcRoot, {
      workflows: { [key]: envelope('phase-7') },
      retro_meta: { [key]: { phases_since_retro: 4 } },
    })
    const r = await adopt('claude')
    expect(r.out).toContain('phases_since_retro=4')
  })
})
