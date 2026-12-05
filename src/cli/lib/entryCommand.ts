// Bootstrap routing must not resolve or touch a state root.
export function entryCommandIndex(args: readonly string[]): number {
  let index = 0
  while (index < args.length) {
    const arg = args[index]
    if (arg === '--lang') index += 2
    else if (arg?.startsWith('--lang=')) index++
    else break
  }
  return args[index] === '--' ? index + 1 : index
}

export function isWorkflowWriter(args: readonly string[]): boolean {
  const command = args[entryCommandIndex(args)]
  return ['checkpoint', 'prompt', 'run', 'compact', 'reject', 'retro', 'gc'].some(
    (writer) => writer === command,
  )
}

// Phase 91 round 2 — commander-equivalent scanning. Commander consumes the token
// after a value-taking option as that option's VALUE even when it is dash-leading
// (pinned against real parses in tests/unit/entryCommand-commander-contrast.test.ts),
// and the global `--lang` is valid anywhere in argv (cli.ts pre-scans it the same
// way). So classification must walk tokens positionally: a value-position
// `--transfer-id` / `--list` / `--handoff-ready` / `--help` is not the option.
// The tables mirror the live commander definitions in cli/checkpoint.ts, cli/run.ts
// and cli.ts; the contrast test is the drift guard.
const GLOBAL_VALUE_OPTIONS = ['--lang'] as const

const CHECKPOINT_VALUE_OPTIONS = new Set([
  ...GLOBAL_VALUE_OPTIONS,
  '--summary',
  '--plan',
  '--tokens',
  '--result',
  '--result-file',
  '--wait',
  '--reason',
  '--failing-tests',
  '--failure',
  '--from',
  '--to',
  '--transfer-id',
])

const RUN_VALUE_OPTIONS = new Set([
  ...GLOBAL_VALUE_OPTIONS,
  '--task',
  '--max-iterations',
  '--model',
  '--skip-sub',
])

const STATUS_VALUE_OPTIONS = new Set([...GLOBAL_VALUE_OPTIONS])

// Union across writer commands (checkpoint/run/prompt/gc above + prompt --task)
// for the help exemption only: over-estimating value options can only skip a
// real `--help` in a position where no writer command could produce one anyway,
// which fails toward startup protection staying ON — never toward skipping it
// for a genuine write.
const HELP_SCAN_VALUE_OPTIONS = new Set([
  ...CHECKPOINT_VALUE_OPTIONS,
  ...RUN_VALUE_OPTIONS,
  '--older-than',
  '--keep-last',
])

interface ScannedArgs {
  /** Positional tokens in order (never value-consumed, never after `--` in option sense). */
  positionals: string[]
  /** Real option names (`--x` with any `=value` stripped, single-dash included). */
  options: Set<string>
}

/**
 * Walk the tokens after args[index] the way commander would: `--` ends option
 * parsing, a value-taking option consumes the next token unconditionally (even
 * dash-leading), everything else that is dash-leading is a boolean option.
 */
function scanCommandTokens(
  args: readonly string[],
  index: number,
  valueOptions: ReadonlySet<string>,
): ScannedArgs {
  const positionals: string[] = []
  const options = new Set<string>()
  let positionalOnly = false
  let i = index + 1
  while (i < args.length) {
    const arg = args[i]
    if (!positionalOnly && arg === '--') {
      positionalOnly = true
      i += 1
      continue
    }
    if (!positionalOnly && arg !== undefined && arg.length > 1 && arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg : arg.slice(0, eq)
      options.add(name)
      if (eq === -1 && valueOptions.has(name)) i += 2
      else i += 1
      continue
    }
    if (arg !== undefined) positionals.push(arg)
    i += 1
  }
  return { positionals, options }
}

export function isHandoffEnrollment(args: readonly string[]): boolean {
  const index = entryCommandIndex(args)
  if (args[index] !== 'checkpoint') return false
  return scanCommandTokens(args, index, CHECKPOINT_VALUE_OPTIONS).options.has('--handoff-ready')
}

export function isRecoveryInvocation(args: readonly string[]): boolean {
  const index = entryCommandIndex(args)
  if (args[index] !== 'status') return false
  return scanCommandTokens(args, index, STATUS_VALUE_OPTIONS).options.has('--recover')
}

export function isHandoffInvocation(args: readonly string[]): boolean {
  const index = entryCommandIndex(args)
  if (args[index] !== 'checkpoint') return false
  const { positionals, options } = scanCommandTokens(args, index, CHECKPOINT_VALUE_OPTIONS)
  const action = positionals[0]
  if (action === 'handoff') return true
  return action === 'adopt' && options.has('--transfer-id')
}

/**
 * `run --list` is read-only enumeration: it prints workflow names from the assets
 * tree and never mutates workflow state. The `--list` token must be a real option
 * — not a positional after `--`, not a consumed value.
 */
export function isRunListInvocation(args: readonly string[]): boolean {
  const index = entryCommandIndex(args)
  if (args[index] !== 'run') return false
  return scanCommandTokens(args, index, RUN_VALUE_OPTIONS).options.has('--list')
}

/**
 * `--help` / `-h` as real options anywhere in argv. The scan covers the whole
 * argv (pre-command program-level help exempts exactly as before), but a
 * `--help` consumed as a value (`--summary --help`) is part of a real write
 * invocation and must NOT exempt it from startup protection.
 */
export function hasHelpFlag(args: readonly string[]): boolean {
  const { options } = scanCommandTokens(args, -1, HELP_SCAN_VALUE_OPTIONS)
  return options.has('--help') || options.has('-h')
}
