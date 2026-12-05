import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Phase 91 — a cross-device legacy import (EXDEV) is a warn-and-retain outcome by
// design (migrateLegacyHarnessedRoot keeps the legacy directory in place rather
// than copy across devices). prepareWorkflowStartup must therefore NOT escalate
// the missing post-rename target into a fatal 'legacy state was not imported':
// ordinary commands continue with the legacy data preserved untouched.
//
// Isolation: captureHostInstallContext is wrapped so `userHome` is always the
// per-test mkdtemp home — the real home's `.harnessed` is never created, moved,
// or deleted, even when this file runs outside the harnessed test wrapper. The
// renameSync gate throws only for the exact legacy source path so the atomic
// temp-file renames of the workflow store machinery still pass through.
const gates = vi.hoisted(() => ({
  home: undefined as string | undefined,
  renameError: undefined as NodeJS.ErrnoException | undefined,
  renameSource: undefined as string | undefined,
  shareVolume: undefined as boolean | undefined,
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (
        gates.renameError !== undefined &&
        gates.renameSource !== undefined &&
        String(args[0]) === gates.renameSource
      ) {
        throw gates.renameError
      }
      return actual.renameSync(...args)
    },
  }
})

vi.mock('../../src/platform/hostInstallContext.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/platform/hostInstallContext.js')>(
    '../../src/platform/hostInstallContext.js',
  )
  return {
    ...actual,
    captureHostInstallContext: (options?: Parameters<typeof actual.captureHostInstallContext>[0]) =>
      actual.captureHostInstallContext({ ...options, userHome: gates.home ?? options?.userHome }),
  }
})

vi.mock('../../src/platform/volumeIdentity.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/platform/volumeIdentity.js')>(
    '../../src/platform/volumeIdentity.js',
  )
  return {
    ...actual,
    shareVolume: (a: string, b: string) => gates.shareVolume ?? actual.shareVolume(a, b),
  }
})

import { prepareWorkflowStartup } from '../../src/cli/lib/workflowStartup.js'

describe('prepareWorkflowStartup legacy import refusal', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'workflow-startup-home-'))
    gates.home = home
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
    // Route the state root into the per-test home for BOTH resolution paths:
    // detectPlatform() (inside getHarnessedRoot) keys off the real homedir, while
    // the capture mock keys off gates.home — the configured home unifies them.
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
    vi.stubEnv('CODEX_HOME', '')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '')
    vi.stubEnv('CODEX_SESSION_ID', '')
  })

  afterEach(() => {
    gates.home = undefined
    gates.renameError = undefined
    gates.renameSource = undefined
    gates.shareVolume = undefined
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('continues ordinary startup when the cross-device legacy import is refused (EXDEV)', async () => {
    const legacy = join(home, '.harnessed')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'state.json'), 'legacy')
    gates.renameSource = legacy
    gates.renameError = Object.assign(new Error('cross-device rename'), { code: 'EXDEV' })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(prepareWorkflowStartup()).resolves.toBeUndefined()

    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/WARN.*EXDEV/))
    expect(readFileSync(join(legacy, 'state.json'), 'utf8')).toBe('legacy')
    expect(existsSync(join(home, '.harnessed.legacy-bak'))).toBe(false)
  })

  it('retains the EXDEV remnant at its original path across LATER startups (no both-exist bak rescue)', async () => {
    // Cross-process truth the invocation-local flag cannot carry: once the first
    // startup continues with a fresh root, every later invocation sees BOTH roots
    // and the both-exist rescue would rename the remnant to .legacy-bak — a
    // same-volume rename that succeeds even though the import itself can never
    // cross volumes. The rescue must instead recognize the cross-volume remnant
    // and leave it at its original path. Same-device rescue behavior is pinned
    // unchanged by harnessedRoot.test.ts's both-exist case.
    const legacy = join(home, '.harnessed')
    const stateRoot = join(home, '.claude', 'harnessed')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'state.json'), 'legacy')
    gates.shareVolume = false // the cross-volume fact a real EXDEV implies
    gates.renameSource = legacy
    gates.renameError = Object.assign(new Error('cross-device rename'), { code: 'EXDEV' })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(prepareWorkflowStartup()).resolves.toBeUndefined()

    // Later invocation: the root now exists (the first startup initialized it),
    // and the legacy→bak rename is same-volume in reality — the EXDEV gate must
    // go or it would artificially fail the rescue and mask the missing wiring.
    mkdirSync(stateRoot, { recursive: true })
    gates.renameError = undefined
    gates.renameSource = undefined

    await expect(prepareWorkflowStartup()).resolves.toBeUndefined()

    expect(readFileSync(join(legacy, 'state.json'), 'utf8')).toBe('legacy')
    expect(existsSync(join(home, '.harnessed.legacy-bak'))).toBe(false)
  })
})
