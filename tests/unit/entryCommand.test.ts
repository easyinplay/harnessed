import { describe, expect, it } from 'vitest'
import {
  hasHelpFlag,
  isHandoffEnrollment,
  isHandoffInvocation,
  isRunListInvocation,
} from '../../src/cli/lib/entryCommand.js'

// Phase 91 — the handoff scan must classify by token POSITION, not by bare
// substring presence anywhere after `checkpoint`. `handoff` is only a ledger-only
// invocation in the subcommand slot; as a flag value (`--summary handoff`) or a
// positional sub name it is part of an ordinary writer command that still needs
// startup protection.
describe('isHandoffInvocation token-position contract', () => {
  it('does not treat a --summary value of handoff as a handoff invocation', () => {
    expect(
      isHandoffInvocation(['checkpoint', 'complete', 'task-code', '--summary', 'handoff']),
    ).toBe(false)
  })

  it('does not treat a positional sub named handoff under complete as a handoff invocation', () => {
    expect(isHandoffInvocation(['checkpoint', 'complete', 'handoff'])).toBe(false)
  })

  it('does not treat a value-position handoff behind a --lang prefix as a handoff invocation', () => {
    expect(
      isHandoffInvocation(['--lang', 'en', 'checkpoint', 'complete', 'x', '--summary', 'handoff']),
    ).toBe(false)
  })

  it('still treats the handoff subcommand as a handoff invocation', () => {
    expect(isHandoffInvocation(['checkpoint', 'handoff', '--to', 'claude'])).toBe(true)
  })

  it('still treats adopt --transfer-id as a handoff invocation', () => {
    expect(
      isHandoffInvocation(['checkpoint', 'adopt', '--from', 'claude', '--transfer-id', 'x']),
    ).toBe(true)
  })

  it('still treats adopt --transfer-id=x as a handoff invocation', () => {
    expect(isHandoffInvocation(['checkpoint', 'adopt', '--transfer-id=x'])).toBe(true)
  })

  it('treats adopt with a leading value-taking flag before the action as a handoff invocation', () => {
    expect(
      isHandoffInvocation([
        '--lang',
        'en',
        'checkpoint',
        '--from',
        'claude',
        'adopt',
        '--transfer-id=x',
      ]),
    ).toBe(true)
  })
})

describe('isRunListInvocation real-option contract', () => {
  it.each([
    [['run', '--list'], true],
    [['run', 'task-code', '--list'], true],
    [['--lang', 'en', 'run', '--list'], true],
    [['--lang=en', 'run', '--list'], true],
    [['run', '--list', '--json'], true],
    [['run', 'task-code'], false],
    [['run'], false],
    [['checkpoint', '--list'], false],
    // after the `--` separator every token is a positional value, not the option
    [['run', '--', '--list'], false],
  ])('isRunListInvocation(%j) === %s', (args, expected) => {
    expect(isRunListInvocation(args as string[])).toBe(expected)
  })
})

// Phase 91 round 2 — commander-equivalence gaps the first pass left behind.
// `--lang` is a global program option (cli.ts pre-scans it anywhere in argv), so
// it is valid between the command and the action; and commander consumes the
// token after a value-taking option as that option's VALUE even when the token
// is itself dash-leading — so a value-position `--transfer-id` / `--list` /
// `--handoff-ready` / `--help` is not the option.
describe('commander-equivalent value and global-option positions', () => {
  it.each([
    [['checkpoint', '--lang', 'en', 'handoff'], true],
    [['checkpoint', '--lang', 'en', 'adopt', '--transfer-id', 'x'], true],
    [['checkpoint', '--lang=en', 'handoff'], true],
    // '--transfer-id' here is the VALUE of --summary, not the transfer option
    [['checkpoint', 'adopt', '--summary', '--transfer-id'], false],
    [['checkpoint', 'complete', 'x', '--summary', '--transfer-id'], false],
  ])('isHandoffInvocation(%j) === %s', (args, expected) => {
    expect(isHandoffInvocation(args as string[])).toBe(expected)
  })

  it.each([
    // '--list' consumed as the VALUE of a value-taking run option is not list mode
    [['run', 'x', '--task', '--list'], false],
    [['run', 'x', '--model', '--list'], false],
    // real option positions still classify
    [['run', 'x', '--task', 'txt', '--list'], true],
    [['run', '--task', 'txt', '--list'], true],
  ])('isRunListInvocation(%j) === %s', (args, expected) => {
    expect(isRunListInvocation(args as string[])).toBe(expected)
  })

  it.each([
    // '--handoff-ready' as a --summary value is not enrollment
    [['checkpoint', 'start', 'x', '--summary', '--handoff-ready'], false],
    // real enrollment positions still classify
    [['checkpoint', 'start', 'x', '--handoff-ready'], true],
  ])('isHandoffEnrollment(%j) === %s', (args, expected) => {
    expect(isHandoffEnrollment(args as string[])).toBe(expected)
  })

  it.each([
    // '--help' as a value is not the help exemption — these are real writer runs
    [['checkpoint', 'complete', 'x', '--summary', '--help'], false],
    [['run', 'x', '--task', '--help'], false],
    // real help positions still classify, for writer commands
    [['checkpoint', 'complete', '--help'], true],
    [['run', '--help'], true],
    [['checkpoint', '--help'], true],
  ])('hasHelpFlag(%j) === %s', (args, expected) => {
    expect(hasHelpFlag(args as string[])).toBe(expected)
  })
})
