import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { registerCheckpoint } from '../../src/cli/checkpoint.js'
import { registerRun } from '../../src/cli/run.js'

// Phase 91 round 2 — CONTRAST pins against the real commander grammar. The
// argv scanner in entryCommand.ts is a pre-parse approximation; these tests
// execute commander's actual parser (actions overridden with a capture hook,
// exitOverride converting help/version/errors into throws) so any drift in the
// scanner's assumptions about value consumption or global-option positions is
// pinned here against ground truth instead of against a second hand-built model.

interface Captured {
  action?: string
  opts?: Record<string, unknown>
  error?: string
}

function parseWithRealCommander(args: string[]): Captured {
  const program = new Command()
  program.exitOverride()
  program.option('--lang <code>', 'output language')
  registerCheckpoint(program)
  registerRun(program)
  const captured: Captured = {}
  for (const cmd of program.commands) {
    // Override the registered action: capture instead of executing any workflow logic.
    cmd.action((...actionArgs: unknown[]) => {
      const opts = actionArgs[actionArgs.length - 1] as { opts?: () => Record<string, unknown> }
      captured.action = actionArgs[0] as string
      captured.opts = typeof opts?.opts === 'function' ? opts.opts() : undefined
    })
  }
  try {
    program.parse(['node', 'harnessed', ...args])
  } catch (error) {
    captured.error = (error as Error).message
  }
  return captured
}

describe('commander ground truth for scanner assumptions', () => {
  it('accepts the global --lang between checkpoint and the action', () => {
    const captured = parseWithRealCommander([
      'checkpoint',
      '--lang',
      'en',
      'handoff',
      '--to',
      'claude',
    ])
    expect(captured.error).toBeUndefined()
    expect(captured.action).toBe('handoff')
  })

  it('consumes a dash-leading token as the value of --summary', () => {
    const captured = parseWithRealCommander([
      'checkpoint',
      'complete',
      'x',
      '--summary',
      '--transfer-id',
    ])
    expect(captured.error).toBeUndefined()
    expect(captured.action).toBe('complete')
    expect(captured.opts?.summary).toBe('--transfer-id')
    expect(captured.opts?.transferId).toBeUndefined()
  })

  it('consumes a dash-leading token as the value of --task', () => {
    const captured = parseWithRealCommander(['run', 'x', '--task', '--list'])
    expect(captured.error).toBeUndefined()
    expect(captured.opts?.task).toBe('--list')
    expect(captured.opts?.list).toBeUndefined()
  })

  it('keeps --list as a real option when not in a value position', () => {
    const captured = parseWithRealCommander(['run', 'x', '--task', 'txt', '--list'])
    expect(captured.error).toBeUndefined()
    expect(captured.opts?.list).toBe(true)
    expect(captured.opts?.task).toBe('txt')
  })

  it('parses adopt transfer options in real positions', () => {
    const captured = parseWithRealCommander([
      'checkpoint',
      '--from',
      'claude',
      'adopt',
      '--transfer-id=x',
    ])
    expect(captured.error).toBeUndefined()
    expect(captured.action).toBe('adopt')
    expect(captured.opts?.transferId).toBe('x')
  })
})
