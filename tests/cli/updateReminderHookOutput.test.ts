// The SessionStart hook output shape.
//
// Plain-text stdout only reaches the MODEL (Claude Code: "adds plain-text
// stdout as context that Claude can see"; codex: "added as extra developer
// context"). A user-visible notice needs the JSON `systemMessage` field, and
// the model still needs `hookSpecificOutput.additionalContext`.
//
// One bare JSON object, exit 0, both hosts. Codex rejects unknown fields
// (openai/codex#45999: `{"zzz_not_a_field":1}` fails, a nested
// `hookSpecificOutput.additionalContext` completes), so the payload carries
// nothing else.

import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runUpdateReminderHook } from '../../src/cli/updateReminderHookMain.js'

const now = 1_800_000_000_000
const baseIdentity = {
  runtime: 'node',
  channel: 'npm',
  source: 'npm:harnessed',
  fingerprint: 'installed-1.0.0',
}
const worker = { executable: 'node', args: ['worker.mjs'] }

type HookOutput = {
  systemMessage: string
  hookSpecificOutput: { hookEventName: string; additionalContext: string }
}

let directory: string
let cachePath: string
let statusPath: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'reminder-hook-output-'))
  cachePath = join(directory, 'update-reminder-claude.json')
  statusPath = join(directory, 'auto-update-status.json')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

function harness(host: 'claude' | 'codex') {
  const write = vi.fn()
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  const spawn = vi.fn(() => child)
  const run = () =>
    runUpdateReminderHook({
      cachePath,
      identity: { ...baseIdentity, host },
      enabled: true,
      autoUpdate: false,
      statusPath,
      worker,
      now: () => now,
      write,
      spawn,
    })
  return { run, write, spawn }
}

function parse(text: string): HookOutput {
  return JSON.parse(text) as HookOutput
}

async function saveBehindCache(host: 'claude' | 'codex') {
  await writeFile(
    cachePath,
    JSON.stringify({
      schemaVersion: 1,
      identity: { ...baseIdentity, host },
      installed: '5.0.12',
      latest: '5.0.13',
      state: 'behind',
      checkedAt: now,
      retryAfter: 0,
    }),
  )
}

async function saveNotice(changelog: string) {
  await writeFile(
    statusPath,
    JSON.stringify({
      schemaVersion: 1,
      consent: { autoUpdate: true, enabled: true },
      channel: 'npm',
      installed: '5.0.12',
      latest: '5.0.13',
      state: 'updated',
      progress: { received: 0, total: 0, updatedAt: now },
      lastResult: null,
      history: [],
      notice: {
        from: '5.0.12',
        to: '5.0.13',
        changelog,
        restart: 'Claude Code',
        at: now,
        consumedAt: 0,
      },
    }),
  )
}

async function noticeConsumedAt(): Promise<number> {
  const status = JSON.parse(await readFile(statusPath, 'utf8')) as {
    notice: { consumedAt: number }
  }
  return status.notice.consumedAt
}

describe.each(['claude', 'codex'] as const)('SessionStart hook output on %s', (host) => {
  it('carries the reminder to the user and to the model in one JSON object', async () => {
    await saveBehindCache(host)
    const hook = harness(host)

    expect(await hook.run()).toBe(0)

    expect(hook.write).toHaveBeenCalledTimes(1)
    const output = parse(hook.write.mock.calls[0]?.[0] as string)
    expect(output.systemMessage).toBe(
      'Harnessed update available: 5.0.12 -> 5.0.13. Run /harnessed-update.',
    )
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'Harnessed update available: 5.0.12 -> 5.0.13.',
    )
  })

  it('shows the user the version change without the changelog and gives the model the full notice', async () => {
    await saveBehindCache(host)
    await saveNotice('## [5.0.13]\n- something new')
    const hook = harness(host)

    expect(await hook.run()).toBe(0)

    expect(hook.write).toHaveBeenCalledTimes(1)
    const output = parse(hook.write.mock.calls[0]?.[0] as string)
    expect(output.systemMessage).toContain('harnessed updated 5.0.12 -> 5.0.13.')
    expect(output.systemMessage).toContain('Restart Claude Code')
    expect(output.systemMessage).not.toContain('## [5.0.13]')
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'harnessed updated 5.0.12 -> 5.0.13.',
    )
    expect(output.hookSpecificOutput.additionalContext).toContain('## [5.0.13]')
    expect(output.hookSpecificOutput.additionalContext).toContain('Restart Claude Code')
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'Harnessed update available: 5.0.12 -> 5.0.13.',
    )
    expect(await noticeConsumedAt()).toBe(now)
  })

  it('carries no field beyond systemMessage and hookSpecificOutput', async () => {
    await saveBehindCache(host)
    const hook = harness(host)

    expect(await hook.run()).toBe(0)

    const output = parse(hook.write.mock.calls[0]?.[0] as string)
    expect(Object.keys(output).sort()).toEqual(['hookSpecificOutput', 'systemMessage'])
    expect(Object.keys(output.hookSpecificOutput).sort()).toEqual([
      'additionalContext',
      'hookEventName',
    ])
  })

  it('keeps each string under the 10,000 character hook cap, head first', async () => {
    await saveBehindCache(host)
    await saveNotice('x'.repeat(40_000))
    const hook = harness(host)

    expect(await hook.run()).toBe(0)

    const output = parse(hook.write.mock.calls[0]?.[0] as string)
    expect(output.systemMessage.length).toBeLessThanOrEqual(9000)
    expect(output.hookSpecificOutput.additionalContext.length).toBeLessThanOrEqual(9000)
    expect(output.systemMessage).toContain('harnessed updated 5.0.12 -> 5.0.13.')
    expect(output.hookSpecificOutput.additionalContext).toContain(
      'harnessed updated 5.0.12 -> 5.0.13.',
    )
  })

  it('a failed write never consumes the notice', async () => {
    await saveNotice('## [5.0.13]')
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })

    const result = await runUpdateReminderHook({
      cachePath,
      identity: { ...baseIdentity, host },
      enabled: true,
      autoUpdate: false,
      statusPath,
      worker,
      now: () => now,
      write: () => {
        throw new Error('stdout closed')
      },
      spawn: vi.fn(() => child),
    })

    expect(result).toBe(0)
    expect(await noticeConsumedAt()).toBe(0)
  })
})
