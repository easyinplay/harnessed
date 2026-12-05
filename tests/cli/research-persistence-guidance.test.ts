// Phase 91 — `/research` single-default-persistence guidance (TDD red-first).
//
// Contract: for the stock interactive `/research`, the `result_file` that
// `harnessed prompt research` names IS the default report file. A standalone
// research run must not spin up a planning-with-files triple
// (`task_plan.md` / `progress.md` / `findings.md`) or a GSD skeleton, and must
// not invoke planning-with-files at all — nor any self-selected localized
// variant of it (the confirmed mis-routing: the main session called
// `planning-with-files-de init-session`, the German localization of the same
// upstream, as if it were the canonical PWF entry). When a caller explicitly
// names an existing phase dir / dedicated report path, the report goes there
// and `result_file` carries the link + summary + completion marker; inside a
// managed phase workflow the canonical `planning-with-files` capability stays
// the correct tool — never a localized substitute.
//
// Surfaces under test:
//   S3 dispatch guidance   — buildPromptText('research') (role-prompts.yaml +
//                            its zh-Hans sibling are the canonical bilingual SoT)
//   S2 main-session guide  — generateCommandFile('research') execution body
//   S1 installed skill     — workflows/research/SKILL.md + SKILL.zh-Hans.md
//                            (rendered by scripts/rewrite-skill-invoke-sections.mjs,
//                            the canonical bilingual template pair)

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { generateCommandFile } from '../../src/cli/lib/generateCommands.js'
import { buildPromptText } from '../../src/cli/prompt.js'
import { loadRolePrompts } from '../../src/workflow/rolePrompts.js'

const REPO_ROOT = resolve(__dirname, '..', '..')
const WORKFLOWS_DIR = join(REPO_ROOT, 'workflows')

// Stable needles from the agreed guidance wording. Kept short and literal so a
// paraphrase that loses the contract (rather than the wording) is what fails.
const EN_NEEDLES = [
  'that file IS the default report',
  'planning-with-files-de',
  'never a self-selected localized substitute',
]
const ZH_NEEDLES = ['默认报告', 'planning-with-files-de', '本地化变体']

describe('S3 — harnessed prompt research carries the single-default-persistence guidance', () => {
  it('en prompt names result_file as the default report and forbids localized PWF substitutes', async () => {
    const { prompt } = await buildPromptText('research', REPO_ROOT, { locale: 'en' })
    for (const needle of EN_NEEDLES) expect(prompt).toContain(needle)
  })

  it('zh-Hans prompt carries the same contract bilingually', async () => {
    const { prompt } = await buildPromptText('research', REPO_ROOT, { locale: 'zh-Hans' })
    for (const needle of ZH_NEEDLES) expect(prompt).toContain(needle)
  })

  it('en prompt no longer carries the unconditional .planning/phases persist instruction', async () => {
    const { prompt } = await buildPromptText('research', REPO_ROOT, { locale: 'en' })
    expect(prompt).not.toContain('Persist results to `.planning/phases')
  })

  it.each([
    'en',
    'zh-Hans',
  ] as const)('%s research role does not prescribe a separate findings.md in its summary', async (locale) => {
    const { research } = await loadRolePrompts(WORKFLOWS_DIR, locale)
    expect(research?.responsibility).not.toContain('findings.md')
    expect(research?.description).not.toContain('findings.md')
  })

  it('the guidance is scoped to research — other leaves do not carry it', async () => {
    const { prompt } = await buildPromptText('task-code', REPO_ROOT, { locale: 'en' })
    expect(prompt).not.toContain('that file IS the default report')
    expect(prompt).not.toContain('planning-with-files-de')
  })
})

describe('S2 — generated /research command body carries the main-session persistence guidance', () => {
  async function commandFor(name: string): Promise<string> {
    const rolePrompts = await loadRolePrompts(WORKFLOWS_DIR, 'en')
    const prompt = rolePrompts[name]
    if (!prompt) throw new Error(`role-prompts.yaml missing ${name}`)
    return generateCommandFile(name, prompt, {}, new Set(), new Set()).content
  }

  it('research command forbids the PWF triple / GSD skeleton / localized substitute', async () => {
    const content = await commandFor('research')
    expect(content).toContain('planning-with-files-de')
    expect(content).toMatch(
      /result_file.*IS the research report|the `result_file` IS the research report/,
    )
  })

  it('non-research execution commands do not carry the research guidance', async () => {
    const content = await commandFor('verify-paranoid')
    expect(content).not.toContain('planning-with-files-de')
  })
})

describe('S1 — rendered research SKILL files carry the guidance in both locales', () => {
  it('workflows/research/SKILL.md (en)', () => {
    const body = readFileSync(join(WORKFLOWS_DIR, 'research', 'SKILL.md'), 'utf8')
    expect(body).toContain('planning-with-files-de')
    expect(body).toContain('`result_file` IS the research report')
  })

  it('workflows/research/SKILL.zh-Hans.md (zh)', () => {
    const body = readFileSync(join(WORKFLOWS_DIR, 'research', 'SKILL.zh-Hans.md'), 'utf8')
    expect(body).toContain('planning-with-files-de')
    expect(body).toContain('`result_file` **就是**调研报告')
  })
})
