// The reminder chain must be INERT when it runs from a dev checkout: no
// output, no worker, no probe, no state write. A hook left in a user's
// settings.json by an earlier `setup` run from the repository must stop
// acting the moment the new code ships.

import childProcess, { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = await import('../../src/compile/updateReminderEntrypoint.js').catch(() => undefined)

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harnessed-reminder-dev-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude-custom'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex-custom'))
  vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

/** Every entry under `path` with its content, so a rewritten file is visible. */
function snapshot(path: string): string[] {
  if (!existsSync(path)) return []
  return readdirSync(path, { recursive: true })
    .map((entry) => {
      const full = join(path, String(entry))
      const body = statSync(full).isDirectory() ? 'dir' : readFileSync(full, 'utf8')
      return `${String(entry)}:${body}`
    })
    .sort()
}

/** Evidence that makes a NON-dev hook print, consume a notice and spawn the worker. */
function seedBehindState(stateRoot: string) {
  mkdirSync(stateRoot, { recursive: true })
  const runtime = api?.resolveUpdateReminderRuntime({
    args: ['--platform', 'claude', '--state-root', stateRoot],
  })
  if (!runtime) throw new Error('missing reminder runtime')
  const now = Date.now()
  writeFileSync(runtime.preferencesPath, '{"schemaVersion":1,"enabled":true}')
  writeFileSync(
    runtime.cachePath,
    JSON.stringify({
      schemaVersion: 1,
      identity: runtime.identity,
      installed: runtime.installed,
      latest: '99.99.99',
      state: 'behind',
      checkedAt: now - 86_400_000,
      retryAfter: 0,
    }),
  )
  writeFileSync(
    runtime.statusPath,
    JSON.stringify({
      schemaVersion: 1,
      consent: { autoUpdate: false, enabled: true },
      channel: 'npm',
      installed: runtime.installed,
      latest: '99.99.99',
      state: 'updated',
      progress: { received: 0, total: 0, updatedAt: now },
      lastResult: null,
      history: [],
      notice: {
        from: '1.0.0',
        to: '99.99.99',
        changelog: '## [99.99.99]\n- something new',
        restart: 'Claude Code',
        at: now,
        consumedAt: 0,
      },
    }),
  )
  return runtime
}

describe('a dev checkout never runs the reminder chain', () => {
  it('the hook entrypoint prints nothing, spawns nothing and leaves state untouched', async () => {
    const stateRoot = join(root, 'state')
    seedBehindState(stateRoot)
    const before = snapshot(stateRoot)
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw new Error('spawn forbidden in a dev checkout')
    })
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    expect(
      await api?.runUpdateReminderEntrypoint({
        args: ['--platform', 'claude', '--state-root', stateRoot],
      }),
    ).toBe(0)

    expect(stdout).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(snapshot(stateRoot)).toEqual(before)
  })

  it('the worker entrypoint probes nothing and leaves state untouched', async () => {
    const stateRoot = join(root, 'state')
    seedBehindState(stateRoot)
    const before = snapshot(stateRoot)
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw new Error('spawn forbidden in a dev checkout')
    })

    expect(
      await api?.runUpdateReminderWorkerEntrypoint({
        args: ['--platform', 'claude', '--state-root', stateRoot],
      }),
    ).toBe(0)

    expect(spawn).not.toHaveBeenCalled()
    expect(snapshot(stateRoot)).toEqual(before)
  })

  it('the generated repo bin is inert in a dev checkout', () => {
    const stateRoot = join(root, 'state')
    seedBehindState(stateRoot)
    const before = snapshot(stateRoot)
    const bin = resolve('bin', 'harnessed-update-reminder.mjs')
    expect(existsSync(bin)).toBe(true)

    const result = spawnSync(
      process.execPath,
      [bin, 'update-reminder', '--platform', 'claude', '--state-root', stateRoot],
      {
        encoding: 'utf8',
        timeout: 20000,
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          CLAUDE_CONFIG_DIR: join(root, 'claude-custom'),
          HARNESSED_ROOT_OVERRIDE: '',
        },
      },
    )

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
    expect(snapshot(stateRoot)).toEqual(before)
  })
})
