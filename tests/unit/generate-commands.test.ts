// v3.4.4 — unit tests for src/cli/lib/generateCommands.ts.
//
// Cells:
//   1-3   : loadRolePrompts (parses real file, tolerates missing, ignores junk)
//   4-7   : generateCommandFile content shape (v3.4.4 single-path body — Bash
//           harnessed run invocation, marker present, frontmatter argument-hint,
//           master vs sub variant)
//   8-12  : writeAllCommands integration (writes new file, skips user-authored,
//           skips when role-prompt missing, surface write errors, no-prefix
//           filename convention)
//   13-20 : v3.4.4 NEW — single-path body assertions (run --task-stdin present,
//           marker present, SlashCommand/Task vapor absent) + marker-based
//           overwrite (v3.4.4 marker overwritten, v3.4.3 signature overwritten,
//           user-authored preserved) + argument-hint frontmatter master/sub.

import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { writeFile as writeFileAsync } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapabilityMap } from '../../src/cli/lib/capabilityResolver.js'
import {
  generateCommandFile,
  shouldOverwriteFile,
  writeAllCommands,
} from '../../src/cli/lib/generateCommands.js'
import { removeLegacyClaudeCommands } from '../../src/cli/lib/legacyCommandCleanup.js'
import { loadRolePrompts, type RolePrompt } from '../../src/workflow/rolePrompts.js'

let tmpRoot: string

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'harnessed-gencmd-'))
})

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

const SUB_PROMPT: RolePrompt = {
  primary_cap: 'gstack-review',
  specialist: 'Paranoid Staff Engineer',
  responsibility: 'Review the diff for security and reliability defects.',
  checklist: ['SQL injection', 'Race conditions', 'Type coercion'],
  severity: 'CRITICAL / INFO',
  description: 'Pre-landing Paranoid Staff Engineer review.',
}

const MASTER_PROMPT: RolePrompt = {
  primary_cap: '',
  specialist: 'Stage 4 verify dispatcher',
  responsibility: 'Dispatch the verify stage sub-workflows in order.',
  checklist: [],
  severity: 'per-sub fire/skip',
  description: 'Stage 4 verify master.',
  is_master: true,
}

const CAPS: CapabilityMap = {
  'gstack-review': {
    cmd: '/review',
    install_type: 'user-skill',
    skill_dir: 'gstack',
  },
  'code-review': {
    cmd: '/code-review',
    install_type: 'plugin',
    plugin_id: 'code-review',
  },
}

describe('loadRolePrompts — yaml registry parse', () => {
  it('cell 1 — parses a well-formed registry into a name-keyed record', async () => {
    const wfDir = join(tmpRoot, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    writeFileSync(
      join(wfDir, 'role-prompts.yaml'),
      `schema_version: harnessed.role-prompts.v1
prompts:
  verify-paranoid:
    primary_cap: gstack-review
    specialist: Paranoid Staff Engineer
    responsibility: Review the diff.
    checklist:
      - SQL safety
      - Concurrency
    severity: CRITICAL / INFO
    description: Pre-landing review.
`,
      'utf8',
    )
    const prompts = await loadRolePrompts(wfDir)
    const entry = prompts['verify-paranoid']
    expect(entry).toBeDefined()
    expect(entry?.primary_cap).toBe('gstack-review')
    expect(entry?.checklist).toEqual(['SQL safety', 'Concurrency'])
  })

  it('cell 2 — missing role-prompts.yaml → empty record (non-blocking)', async () => {
    const prompts = await loadRolePrompts(tmpRoot)
    expect(prompts).toEqual({})
  })

  it('cell 3 — yaml with no `prompts:` top-key → empty record', async () => {
    writeFileSync(join(tmpRoot, 'role-prompts.yaml'), 'schema_version: x\nfoo: bar\n', 'utf8')
    const prompts = await loadRolePrompts(tmpRoot)
    expect(prompts).toEqual({})
  })
})

// Phase 33 T33.1 — loadRolePrompts(workflowsDir, locale?) sibling selection.
describe('loadRolePrompts — locale sibling selection', () => {
  const BASE = `prompts:
  verify-paranoid:
    primary_cap: gstack-review
    specialist: Paranoid Staff Engineer
    responsibility: Review the diff.
    checklist: []
    severity: CRITICAL / INFO
    description: Pre-landing review.
`
  const ZH = `prompts:
  verify-paranoid:
    primary_cap: gstack-review
    specialist: 偏执狂资深工程师
    responsibility: 审查 diff。
    checklist: []
    severity: 严重 / 提示
    description: 落地前审查。
`

  it('cell 33a — zh-Hans + sibling present → reads the zh-Hans sibling', async () => {
    writeFileSync(join(tmpRoot, 'role-prompts.yaml'), BASE, 'utf8')
    writeFileSync(join(tmpRoot, 'role-prompts.zh-Hans.yaml'), ZH, 'utf8')
    const prompts = await loadRolePrompts(tmpRoot, 'zh-Hans')
    expect(prompts['verify-paranoid']?.specialist).toBe('偏执狂资深工程师')
    expect(prompts['verify-paranoid']?.description).toBe('落地前审查。')
  })

  it('cell 33b — zh-Hans + NO sibling → falls back to base', async () => {
    writeFileSync(join(tmpRoot, 'role-prompts.yaml'), BASE, 'utf8')
    const prompts = await loadRolePrompts(tmpRoot, 'zh-Hans')
    expect(prompts['verify-paranoid']?.specialist).toBe('Paranoid Staff Engineer')
  })

  it('cell 33c — en → base even when a zh-Hans sibling exists', async () => {
    writeFileSync(join(tmpRoot, 'role-prompts.yaml'), BASE, 'utf8')
    writeFileSync(join(tmpRoot, 'role-prompts.zh-Hans.yaml'), ZH, 'utf8')
    const prompts = await loadRolePrompts(tmpRoot, 'en')
    expect(prompts['verify-paranoid']?.specialist).toBe('Paranoid Staff Engineer')
  })
})

describe('generateCommandFile — v4.0 body shape', () => {
  it('cell 4 — EXECUTION sub body has frontmatter + heading + description', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(['code-review']),
      new Set(['gstack']),
    )
    expect(content).toMatch(/^---\ndescription: .+\nargument-hint: .+\n---\n/)
    expect(content).toMatch(/# \/verify-paranoid/)
    expect(content).toContain(SUB_PROMPT.description)
    expect(content).toMatch(/## How to run/)
  })

  it('cell 5 — EXECUTION body uses `harnessed prompt <name>` + native spawn (NOT harnessed run)', () => {
    const { content, warnings } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(['gstack']),
    )
    expect(content).toContain('harnessed prompt verify-paranoid')
    expect(content).not.toContain('harnessed run verify-paranoid --task-stdin')
    expect(warnings).toEqual([])
  })

  it('cell 6 — no warnings emitted even when upstream user-skill backing is absent (v4.0 body has no placeholders)', () => {
    const { content, warnings } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(warnings).toEqual([])
    expect(content).toContain('harnessed prompt verify-paranoid')
  })

  it('cell 7 — ORCHESTRATOR master body uses `harnessed gates` (not harnessed run)', () => {
    const { content } = generateCommandFile('verify', MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(content).toMatch(/# \/verify/)
    expect(content).toContain('harnessed gates verify')
    expect(content).not.toContain('harnessed run verify --task-stdin')
    expect(content).not.toMatch(/SlashCommand tool/)
    expect(content).not.toMatch(/Task tool to spawn/)
  })
})

describe('task-clarify rendered strategic guidance', () => {
  it('assigns separate strategic criteria in the generated command', () => {
    const { content } = generateCommandFile('task-clarify', SUB_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain('`/office-hours` for a new project, milestone, or feature')
    expect(content).toContain('`/plan-ceo-review` for a new project or major release')
    expect(content).toContain('An explicit request overrides only the named gate')
  })

  it('assigns separate strategic criteria in both generated SKILL locales', () => {
    const scripts = join(tmpRoot, 'scripts')
    const clarify = join(tmpRoot, 'workflows', 'task', 'clarify')
    const script = 'rewrite-skill-invoke-sections.mjs'
    mkdirSync(scripts)
    mkdirSync(clarify, { recursive: true })
    copyFileSync(join(process.cwd(), 'scripts', script), join(scripts, script))
    for (const file of ['SKILL.md', 'SKILL.zh-Hans.md']) {
      writeFileSync(join(clarify, file), '# task-clarify\n')
    }
    execFileSync(process.execPath, [join(scripts, script)], { cwd: tmpRoot })
    const en = readFileSync(join(clarify, 'SKILL.md'), 'utf8')
    const zh = readFileSync(join(clarify, 'SKILL.zh-Hans.md'), 'utf8')
    expect(en).toContain('`/office-hours` for a new project, milestone, or feature')
    expect(en).toContain('`/plan-ceo-review` for a new project or major release')
    expect(en).toContain('An explicit request overrides only the named gate')
    expect(zh).toContain('新项目、新里程碑或新功能跑 gstack `/office-hours`')
    expect(zh).toContain('新项目或重大发布跑 `/plan-ceo-review`')
    expect(zh).toContain('用户明确要求只覆盖点名的门')
  })
})

// T2.1 D-1/D-3 — the facts step is a SISTER-SURFACE invariant, not a nicety.
// `~/.claude/commands/<name>.md` (this generator) and `workflows/**/SKILL*.md`
// (scripts/rewrite-skill-invoke-sections.mjs) are two renderings of ONE sequence,
// and the 4.34.0 Agent Teams regression is what happens when only one of them is
// updated: the SKILL said the team tools were gone while the command file still
// told the agent to call them. Here the drift would be quieter still — a command
// file whose step 2 omits `--context-file` runs every gate against generic
// defaults, i.e. exactly the "criteria with no discriminating power" defect T2.1
// exists to remove, with no error anywhere.
describe('generateCommandFile — T2.1 facts step, in lockstep with the SKILL sister', () => {
  const SKILL_TASK = readFileSync(
    join(process.cwd(), 'workflows', 'task', 'auto', 'SKILL.md'),
    'utf8',
  )
  /** The verbatim line the SKILL generator renders — the alignment reference. */
  function skillLineStartingWith(prefix: string): string {
    const line = SKILL_TASK.split('\n').find((l) => l.startsWith(prefix))
    if (!line) throw new Error(`workflows/task/auto/SKILL.md has no line starting "${prefix}"`)
    return line
  }

  it('cell 34 — ORCHESTRATOR body carries the facts step verbatim from the SKILL sister', () => {
    const { content } = generateCommandFile('task', MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain(skillLineStartingWith('1b. Bash: `harnessed facts task'))
  })

  it('cell 35 — step 2 feeds the filled facts back in via --context-file', () => {
    const { content } = generateCommandFile('task', MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain(
      'harnessed gates task --task "<locked spec>" --context-file .harnessed-facts.json --skip-sub discuss',
    )
  })

  it('cell 36 — the is_master RECURSE branch repeats facts → gates --context-file', () => {
    const { content } = generateCommandFile('task', MASTER_PROMPT, CAPS, new Set(), new Set())
    // The recursion is where a missed --context-file would silently reappear one
    // level down even if the top-level step 2 were correct.
    expect(content).toContain('harnessed facts <sub> --out .harnessed-facts.json')
    expect(content).toContain(
      'harnessed gates <sub> --task "<spec>" --context-file .harnessed-facts.json --skip-sub discuss',
    )
  })

  it('cell 37 — EXECUTION + INTERACTIVE bodies stay factless (no gates step to feed)', () => {
    const exec = generateCommandFile('verify-paranoid', SUB_PROMPT, CAPS, new Set(), new Set())
    const inter = generateCommandFile('discuss', MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(exec.content).not.toContain('harnessed facts')
    expect(inter.content).not.toContain('harnessed facts')
  })
})

describe('writeAllCommands — directory integration', () => {
  it('cell 8 — writes a new commands/<x>.md for each named workflow with a role-prompt entry', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(true)
    expect(existsSync(join(commandsDir, 'verify-paranoid.md'))).toBe(true)
    const body = readFileSync(join(commandsDir, 'verify-paranoid.md'), 'utf8')
    expect(body).toContain('harnessed prompt verify-paranoid')
  })

  it('cell 9 — preserves user-authored file (no harnessed marker, no v3.4.3 signature)', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const targetPath = join(commandsDir, 'verify-paranoid.md')
    // Simulate a user-authored command file with neither marker nor v3.4.3 shape.
    writeFileSync(targetPath, '# user-authored — do not overwrite\n', 'utf8')

    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(false)
    expect(r.results[0]?.warning).toMatch(/user-authored/)
    const body = readFileSync(targetPath, 'utf8')
    expect(body).toBe('# user-authored — do not overwrite\n')
  })

  it('cell 10 — skips with warning when role-prompts.yaml lacks the entry', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const r = await writeAllCommands(
      ['unknown-workflow'],
      commandsDir,
      {}, // empty registry
      CAPS,
      new Set(),
      new Set(),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(false)
    expect(r.results[0]?.warning).toMatch(/role-prompts\.yaml/)
    expect(existsSync(join(commandsDir, 'unknown-workflow.md'))).toBe(false)
  })

  it('cell 11 — bubbles writer errors through into result.warning (graceful)', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async () => {
        throw new Error('disk full')
      },
    )
    expect(r.results[0]?.written).toBe(false)
    expect(r.results[0]?.warning).toMatch(/disk full/)
  })

  it('cell 12 — bare filename naming (no `harnessed-` prefix) — `/verify-paranoid` not `/harnessed-verify-paranoid`', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    await writeAllCommands(
      ['verify-paranoid', 'task-deliver'],
      commandsDir,
      {
        'verify-paranoid': SUB_PROMPT,
        'task-deliver': { ...SUB_PROMPT, specialist: 'Completion enforcer' },
      },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(existsSync(join(commandsDir, 'verify-paranoid.md'))).toBe(true)
    expect(existsSync(join(commandsDir, 'task-deliver.md'))).toBe(true)
    // Should NOT pollute namespace with prefix variants
    expect(existsSync(join(commandsDir, 'harnessed-verify-paranoid.md'))).toBe(false)
  })
})

describe('removeLegacyClaudeCommands — Claude skill-menu migration', () => {
  it('removes only harnessed-owned marker and v3.4.3 legacy command files', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const marked = join(commandsDir, 'verify.md')
    const legacy = join(commandsDir, 'auto.md')
    const userAuthored = join(commandsDir, 'task.md')
    writeFileSync(marked, '# generated\n<!-- harnessed-generated:v5.0.5 -->\n', 'utf8')
    writeFileSync(
      legacy,
      '**Preferred path** (master orchestrator): dispatch to the per-sub-workflow slash commands\n**Fallback path**: run inline',
      'utf8',
    )
    writeFileSync(userAuthored, '# my custom task command\n', 'utf8')

    const result = await removeLegacyClaudeCommands(commandsDir)

    expect(existsSync(marked)).toBe(false)
    expect(existsSync(legacy)).toBe(false)
    expect(readFileSync(userAuthored, 'utf8')).toBe('# my custom task command\n')
    expect(result.removed.sort()).toEqual([marked, legacy].sort())
    expect(result.skipped).toEqual([userAuthored])
    expect(result.warnings).toEqual([])
  })

  it('reports read and unlink failures instead of silently leaving duplicate entries', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    const readFailure = join(commandsDir, 'read-failure.md')
    const unlinkFailure = join(commandsDir, 'unlink-failure.md')
    const result = await removeLegacyClaudeCommands(commandsDir, {
      readdir: async () => ['read-failure.md', 'unlink-failure.md'],
      readFile: async (path) => {
        if (path === readFailure) throw new Error('read denied')
        return '<!-- harnessed-generated:v5.0.5 -->'
      },
      unlink: async () => {
        throw new Error('unlink denied')
      },
    })

    expect(result.removed).toEqual([])
    expect(result.skipped).toEqual([readFailure, unlinkFailure])
    expect(result.warnings).toEqual([
      `${readFailure}: read failed (read denied)`,
      `${unlinkFailure}: remove failed (unlink denied)`,
    ])
  })

  it('treats an absent commands directory as idempotent but reports other directory failures', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    const absent = await removeLegacyClaudeCommands(commandsDir, {
      readdir: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      },
      readFile: async () => '',
      unlink: async () => undefined,
    })
    const denied = await removeLegacyClaudeCommands(commandsDir, {
      readdir: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' })
      },
      readFile: async () => '',
      unlink: async () => undefined,
    })

    expect(absent).toEqual({ removed: [], skipped: [], warnings: [] })
    expect(denied.warnings).toEqual([`${commandsDir}: directory read failed (denied)`])
  })
})

describe('v3.4.4 NEW — single-path body + marker-based overwrite (cells 13-20)', () => {
  it('cell 13 — EXECUTION body uses `harnessed prompt <name>` (v4.0, not harnessed run)', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).toContain('harnessed prompt verify-paranoid')
    expect(content).not.toContain('harnessed run verify-paranoid --task-stdin')
  })

  it('cell 14 — new body contains v3.4.4 marker as trailing comment', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).toContain('<!-- harnessed-generated:v3.4.4 -->')
  })

  it('cell 15 — new body does NOT contain SlashCommand vapor', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).not.toContain('SlashCommand tool to run')
    expect(content).not.toContain('Preferred path')
  })

  it('cell 16 — new body does NOT contain Task-spawn fallback', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).not.toContain('Task tool to spawn')
    expect(content).not.toContain('Fallback path')
  })

  it('cell 17 — writeAllCommands overwrites file containing v3.4.4 marker', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const targetPath = join(commandsDir, 'verify-paranoid.md')
    // Seed with old harnessed content carrying v3.4.4 marker.
    writeFileSync(
      targetPath,
      `# /verify-paranoid\n\nstale content\n\n<!-- harnessed-generated:v3.4.4 -->\n`,
      'utf8',
    )

    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(true)
    const body = readFileSync(targetPath, 'utf8')
    expect(body).toContain('harnessed prompt verify-paranoid')
    expect(body).not.toContain('stale content')
  })

  it('cell 18 — writeAllCommands overwrites file matching v3.4.3 dual-path signature', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const targetPath = join(commandsDir, 'verify-paranoid.md')
    // Seed with the v3.4.3 dual-path body shape (no marker, has two-signal signature).
    writeFileSync(
      targetPath,
      `# /verify-paranoid\n\n## How to invoke\n\n**Preferred path** (when the upstream specialist is installed): use the SlashCommand tool to run \`/review\` — the upstream specialist takes over.\n\n**Fallback path** (when the upstream isn't installed): use the Task tool to spawn a general-purpose subagent with this prompt:\n\n> You are a Paranoid Staff Engineer.\n`,
      'utf8',
    )

    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(true)
    const body = readFileSync(targetPath, 'utf8')
    expect(body).toContain('harnessed prompt verify-paranoid')
    expect(body).not.toContain('SlashCommand tool')
  })

  it('cell 19 — writeAllCommands preserves user-authored file (neither marker nor signature)', async () => {
    const commandsDir = join(tmpRoot, 'commands')
    mkdirSync(commandsDir, { recursive: true })
    const targetPath = join(commandsDir, 'verify-paranoid.md')
    writeFileSync(targetPath, '# my custom command\nhello\n', 'utf8')

    const r = await writeAllCommands(
      ['verify-paranoid'],
      commandsDir,
      { 'verify-paranoid': SUB_PROMPT },
      CAPS,
      new Set(),
      new Set(['gstack']),
      async (p, c) => writeFileAsync(p, c, 'utf8'),
    )
    expect(r.results[0]?.written).toBe(false)
    expect(r.results[0]?.warning).toMatch(/user-authored/)
    expect(readFileSync(targetPath, 'utf8')).toBe('# my custom command\nhello\n')
  })

  it('cell 20 — argument-hint frontmatter — sub gets `[requirement text or omit]`, master gets `[task description]`', () => {
    const sub = generateCommandFile('verify-paranoid', SUB_PROMPT, CAPS, new Set(), new Set())
    const master = generateCommandFile('verify', MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(sub.content).toMatch(/argument-hint: "\[requirement text or omit\]"/)
    expect(master.content).toMatch(/argument-hint: "\[task description\]"/)
  })

  it('cell 20b — shouldOverwriteFile detects both marker variants + rejects user-authored', () => {
    expect(shouldOverwriteFile('foo\n<!-- harnessed-generated:v3.4.4 -->\nbar')).toBe(true)
    expect(shouldOverwriteFile('foo\n<!-- harnessed-generated:v3.4.5 -->\nbar')).toBe(true)
    // v4.1.2 — digit-loose regex: future major markers stay self-overwriting.
    expect(shouldOverwriteFile('foo\n<!-- harnessed-generated:v4.2.0 -->\nbar')).toBe(true)
    expect(shouldOverwriteFile('foo\n<!-- harnessed-generated:v10.0.0 -->\nbar')).toBe(true)
    expect(
      shouldOverwriteFile(
        '**Preferred path** use the SlashCommand tool to run /x\n**Fallback path** use the Task tool to spawn',
      ),
    ).toBe(true)
    expect(shouldOverwriteFile('# my custom\nnothing harnessed here')).toBe(false)
  })

  it('cell 20c — shouldOverwriteFile detects v3.4.3 master/standalone dispatcher variant', () => {
    // Verbatim sample from v3.4.3-generated ~/.claude/commands/auto.md L10
    // (was misclassified as user-authored pre-fix because SUB_RX required
    // "use the SlashCommand tool" which master variant lacks).
    const masterBody =
      '## How to invoke\n\n**Preferred path** (master orchestrator): dispatch to the per-sub-workflow slash commands in the order this stage prescribes.\n\n**Fallback path** (when no slash command from the sub-list resolves): run each missing sub-workflow inline.'
    expect(shouldOverwriteFile(masterBody)).toBe(true)
    // Hybrid /research variant: master-preferred + sub-fallback wording
    const researchBody =
      '**Preferred path** (master orchestrator): dispatch to the per-sub-workflow slash commands\n**Fallback path**: use the Task tool to spawn'
    expect(shouldOverwriteFile(researchBody)).toBe(true)
    // Negative: user file mentioning "Preferred path" but no dispatcher signature
    expect(shouldOverwriteFile('**Preferred path**: read the docs first')).toBe(false)
  })
})

describe('v4.0 — INTERACTIVE / ORCHESTRATOR / EXECUTION command bodies (cells 21-29)', () => {
  const DISCUSS_MASTER_PROMPT: RolePrompt = {
    primary_cap: '',
    specialist: 'Stage 1 discuss dispatcher',
    responsibility: 'Run 3-layer clarification.',
    checklist: [],
    severity: 'per-sub fire/skip',
    description: 'Stage 1 discuss master.',
    is_master: true,
  }
  const AUTO_PROMPT: RolePrompt = {
    primary_cap: '',
    specialist: 'Super-master dispatcher',
    responsibility: 'Run 6-stage chain.',
    checklist: [],
    severity: 'per-stage',
    description: 'Super-master auto.',
    is_master: true,
  }
  const TASK_MASTER_PROMPT: RolePrompt = {
    primary_cap: '',
    specialist: 'Stage 3 task dispatcher',
    responsibility: 'Run 4-sub task chain.',
    checklist: [],
    severity: 'per-sub',
    description: 'Stage 3 task master.',
    is_master: true,
  }

  it('cell 21 — INTERACTIVE (discuss) → main-session dialogue, no run/gates spawn of itself', () => {
    const { content } = generateCommandFile(
      'discuss',
      DISCUSS_MASTER_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).toMatch(/in THIS session/)
    expect(content).toMatch(/AskUserQuestion/)
    expect(content).not.toContain('harnessed run discuss')
    expect(content).not.toContain('harnessed gates discuss')
  })

  it('cell 22 — INTERACTIVE (task-clarify) → main-session instruction', () => {
    const { content } = generateCommandFile('task-clarify', SUB_PROMPT, CAPS, new Set(), new Set())
    expect(content).toMatch(/in THIS session/)
    expect(content).not.toContain('harnessed run task-clarify')
  })

  it('cell 23 — ORCHESTRATOR (auto) → interactive discuss FIRST + harnessed gates + native spawn + Agent Teams', () => {
    const { content } = generateCommandFile('auto', AUTO_PROMPT, CAPS, new Set(), new Set())
    // Interactive discuss inline
    expect(content).toMatch(/discuss stage interactively in THIS session/)
    // Uses the v4.0 brain CLIs, not harnessed run
    expect(content).toContain('harnessed gates auto')
    expect(content).toContain('harnessed prompt <sub>')
    expect(content).toContain('harnessed checkpoint complete')
    // Agent Teams escalation + the completion gate + clarification round-trip.
    // 4.36.0 — the gate used to be the upstream `/ralph-loop` plugin; it is now
    // harnessed's own checkpoint CLI, so assert on the three stop reasons the
    // ledger prints rather than on the dropped plugin name.
    expect(content).toContain('escalate_to_teams')
    expect(content).toContain('harnessed checkpoint fail')
    expect(content).toMatch(/BUDGET-EXHAUSTED \/ NO-PROGRESS \/ BREAK-LOOP/)
    expect(content).not.toMatch(/ralph-loop/)
    expect(content).toContain('NEEDS_CLARIFICATION')
    // Must NOT use the old SDK-spawn path for itself
    expect(content).not.toContain('harnessed run auto --task-stdin')
  })

  it('cell 24 — ORCHESTRATOR (task) → harnessed gates task + --skip-sub discuss', () => {
    const { content } = generateCommandFile('task', TASK_MASTER_PROMPT, CAPS, new Set(), new Set())
    expect(content).toMatch(/in THIS session/)
    expect(content).toContain('harnessed gates task')
    // TODOS 34 (4.32.20) — SOP text renamed to the real /auto sub name; the
    // engine-side clarify→discuss synonym stays for already-installed texts.
    expect(content).toContain('--skip-sub discuss')
    expect(content).not.toContain('--skip-sub clarify')
    expect(content).toContain('NEEDS_CLARIFICATION')
    expect(content).not.toContain('harnessed run task --task-stdin')
  })

  it('cell 25 — EXECUTION (verify-paranoid) → harnessed prompt + native spawn, no orchestration', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).toContain('harnessed prompt verify-paranoid')
    expect(content).toContain('NEEDS_CLARIFICATION')
    expect(content).toContain('harnessed checkpoint complete')
    // EXECUTION is single-sub: no gates orchestration
    expect(content).not.toContain('harnessed gates')
    // Not the old SDK-spawn path
    expect(content).not.toContain('harnessed run verify-paranoid --task-stdin')
  })

  it('cell 26 — EXECUTION (research) → harnessed prompt research', () => {
    const { content } = generateCommandFile('research', SUB_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain('harnessed prompt research')
    expect(content).not.toContain('harnessed run research --task-stdin')
  })

  it('cell 27 — all three body types carry the harnessed-generated marker (overwrite-safe)', () => {
    for (const [name, prompt] of [
      ['discuss', DISCUSS_MASTER_PROMPT],
      ['auto', AUTO_PROMPT],
      ['verify-paranoid', SUB_PROMPT],
    ] as const) {
      const { content } = generateCommandFile(name, prompt, CAPS, new Set(), new Set())
      expect(shouldOverwriteFile(content), `${name} body must carry marker`).toBe(true)
    }
  })

  it('cell 28 — EXECUTION body substitutes the sub name into spawnLoop (no literal <sub>)', () => {
    const { content } = generateCommandFile('task-code', SUB_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain('harnessed prompt task-code')
    // EXECUTION replaces <sub> placeholder with the actual name
    expect(content).not.toContain('harnessed prompt <sub>')
    expect(content).toContain('--task "$ARGUMENTS"')
  })

  it('cell 29 — ORCHESTRATOR keeps <sub> placeholder (CC loops over gates fire[])', () => {
    const { content } = generateCommandFile(
      'verify',
      TASK_MASTER_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    // ORCHESTRATOR iterates subs from gates output → keeps the <sub> placeholder
    expect(content).toContain('harnessed prompt <sub>')
    expect(content).toContain('harnessed gates verify')
  })

  it('cell 30 — all 3 body types carry the HARNESSED_USER_LANG language directive (v4.0.1)', () => {
    for (const [name, prompt] of [
      ['discuss', DISCUSS_MASTER_PROMPT], // INTERACTIVE
      ['auto', AUTO_PROMPT], // ORCHESTRATOR
      ['verify-paranoid', SUB_PROMPT], // EXECUTION
    ] as const) {
      const { content } = generateCommandFile(name, prompt, CAPS, new Set(), new Set())
      expect(content, `${name} must carry language directive`).toContain('HARNESSED_USER_LANG')
      expect(content, `${name} must mention zh-Hans mapping`).toContain('zh-Hans')
    }
  })

  it('cell 31 — ORCHESTRATOR body carries v4.1 is_master recursion branch', () => {
    const { content } = generateCommandFile('auto', AUTO_PROMPT, CAPS, new Set(), new Set())
    expect(content).toContain('is_master')
    expect(content).toMatch(/RECURSE/)
    // recursion re-runs harnessed gates on the fired master sub
    expect(content).toContain('harnessed gates <sub>')
    // leaf branch still spawns
    expect(content).toMatch(/leaf sub/i)
  })

  // v5.0 Spec 1 (STATE-MACHINE-CORE-DESIGN.md §2/§4, D3) — the ORCHESTRATOR body
  // must deterministically emit the state-machine sequence: gates → checkpoint
  // start --plan (seed ledger) → per-sub complete/fail → status --recover.
  it('cell 32 — ORCHESTRATOR body emits gates → checkpoint start --plan (ledger seed)', () => {
    for (const [name, prompt] of [
      ['auto', AUTO_PROMPT],
      ['task', TASK_MASTER_PROMPT],
      ['verify', TASK_MASTER_PROMPT],
    ] as const) {
      const { content } = generateCommandFile(name, prompt, CAPS, new Set(), new Set())
      // gates produces the plan JSON
      expect(content, `${name} must call gates`).toContain(`harnessed gates ${name}`)
      // checkpoint start --plan seeds the ledger from the verbatim gates JSON
      expect(content, `${name} must seed ledger`).toContain(
        `harnessed checkpoint start ${name} --plan`,
      )
      // the start step must reference piping the gates JSON into --plan
      expect(content, `${name} must pipe gates JSON into --plan`).toMatch(
        /--plan '<the verbatim gates JSON/,
      )
    }
  })

  it('cell 33 — ORCHESTRATOR leaf loop emits both checkpoint complete AND checkpoint fail', () => {
    const { content } = generateCommandFile('task', TASK_MASTER_PROMPT, CAPS, new Set(), new Set())
    // success path → complete (evidence guard runs here)
    expect(content).toContain('harnessed checkpoint complete <sub>')
    expect(content).toMatch(/evidence guard runs here/i)
    // failure path → fail (flip ledger entry to failed)
    expect(content).toContain('harnessed checkpoint fail <sub>')
  })

  it('cell 34 — ORCHESTRATOR body references status --recover for re-orientation', () => {
    const { content } = generateCommandFile(
      'verify',
      TASK_MASTER_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(content).toContain('harnessed status --recover')
    // recovery guidance: empty ledger → re-run gates+start
    expect(content).toMatch(/compaction|resume|lose context/i)
  })

  it('cell 35 — is_master recursion also seeds its own ledger (checkpoint start <sub>)', () => {
    const { content } = generateCommandFile('auto', AUTO_PROMPT, CAPS, new Set(), new Set())
    // recursion re-runs gates AND seeds the sub-master's ledger
    expect(content).toContain('harnessed gates <sub>')
    expect(content).toContain('harnessed checkpoint start <sub> --plan')
  })

  it('cell 36 — EXECUTION + INTERACTIVE bodies are NOT touched by the v5.0 orchestrator sequence (regression)', () => {
    // EXECUTION (single-sub) never seeds a ledger or recovers — no orchestration.
    // 4.36.0 — `harnessed checkpoint fail` is deliberately NOT in this list any
    // more: with the completion guarantee internalized it belongs to the per-sub
    // completion gate (shared spawnLoopSteps), not to the orchestrator sequence.
    // The orchestrator-only markers below are what this regression cell guards.
    const exec = generateCommandFile('verify-paranoid', SUB_PROMPT, CAPS, new Set(), new Set())
    expect(exec.content).not.toContain('harnessed checkpoint start')
    expect(exec.content).not.toContain('harnessed status --recover')
    expect(exec.content).not.toContain('harnessed gates')
    // still has its single-sub prompt + complete
    expect(exec.content).toContain('harnessed prompt verify-paranoid')
    expect(exec.content).toContain('harnessed checkpoint complete')

    // INTERACTIVE (discuss) is pure main-session dialogue — no checkpoint/gates at all.
    const interactive = generateCommandFile(
      'discuss',
      DISCUSS_MASTER_PROMPT,
      CAPS,
      new Set(),
      new Set(),
    )
    expect(interactive.content).not.toContain('harnessed checkpoint start')
    expect(interactive.content).not.toContain('harnessed checkpoint fail')
    expect(interactive.content).not.toContain('harnessed status --recover')
    expect(interactive.content).not.toContain('harnessed gates')
  })
})

// 4.22.0 T6 — leaf commands get the same L1 pre-exec intent line as masters
// (leaf freestyle = skipping prompt/checkpoint on a directly-invoked stage cmd).
describe('execution body intent pre-exec (4.22.0 T6)', () => {
  it('EXECUTION body starts its how-to section with the `!` intent line + explainer', () => {
    const { content } = generateCommandFile(
      'verify-paranoid',
      SUB_PROMPT,
      {},
      new Set<string>(),
      new Set<string>(),
    )
    expect(content).toContain('!`harnessed checkpoint intent verify-paranoid`')
    expect(content).toContain('intent marker')
  })
})
