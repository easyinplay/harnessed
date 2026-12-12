// Phase 93 Finding 7 — `harnessed update` refuses while HARNESSED_ROOT_OVERRIDE
// names a state root other than the one of the install context. The refusal
// text is one pure function, so the human path (`harnessed update`) and the
// JSON path (`executeUpdate`) print the same message.
//
// Covered here:
//   - no override, an empty one and a whitespace-only one are not a conflict,
//   - an override that names the context's own state root is not a conflict,
//     however it is spelled,
//   - any other override yields the contract message with both paths,
//   - the override is read from the environment the caller passes.

import { sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rootOverrideRefusal } from '../../../src/cli/lib/updateRootOverride.js'
import {
  createHostInstallContext,
  type HostInstallContext,
} from '../../../src/platform/hostInstallContext.js'
import { descriptorFor } from '../../../src/platform/platform.js'

const userHome = 'C:/fixture/home'
const nativeHome = 'C:/fixture/home/.claude'

const context: HostInstallContext = createHostInstallContext(descriptorFor('claude', userHome), {
  os: 'win32',
  userHome,
  nativeHome,
})
const stateRoot = context.platform.stateRoot

const message = (override: string) =>
  `harnessed update refuses to run: HARNESSED_ROOT_OVERRIDE is set to ${override}, which is not the state root of this install (${stateRoot}). The update replaces harnessed, writes its backups under that state root and refreshes the workflow skills and hooks in the host home; none of that follows HARNESSED_ROOT_OVERRIDE. Unset HARNESSED_ROOT_OVERRIDE to update that install. To rehearse an update, point HOME, USERPROFILE and CLAUDE_CONFIG_DIR (or CODEX_HOME) at a scratch directory instead.`

describe('rootOverrideRefusal', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace only', '   '],
  ])('returns null when the override is %s', (_label, override) => {
    expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: override })).toBeNull()
  })

  it.each([
    ['the same string', stateRoot],
    ['a trailing path separator', `${stateRoot}${sep}`],
  ])('returns null when the override is the state root with %s', (_label, override) => {
    expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: override })).toBeNull()
  })

  // A `C:/` path does not resolve equal to the state root outside win32.
  it.runIf(process.platform === 'win32')(
    'returns null when the override is the state root spelled with forward slashes',
    () => {
      const override = stateRoot.split(sep).join('/')
      expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: override })).toBeNull()
    },
  )

  it('returns the contract message, with the override trimmed, for any other root', () => {
    expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: '  /other/root/state  ' })).toBe(
      message('/other/root/state'),
    )
  })

  it('reads the override from the environment it is given, not from process.env', () => {
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '/ambient/root')
    expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: '' })).toBeNull()

    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
    expect(rootOverrideRefusal(context, { HARNESSED_ROOT_OVERRIDE: '/passed/root' })).toBe(
      message('/passed/root'),
    )
  })

  it('falls back to process.env when no environment is given', () => {
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '/ambient/root')
    expect(rootOverrideRefusal(context)).toBe(message('/ambient/root'))

    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
    expect(rootOverrideRefusal(context)).toBeNull()
  })
})
