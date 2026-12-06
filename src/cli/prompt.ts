// src/cli/prompt.ts — `harnessed prompt <sub> [--task <text>] [--json]`.
//
// Outputs a spawn-ready prompt for a sub-workflow (role prompt body + checklist
// + completion/clarification protocols). NO spawning — just prints text the CC
// main session feeds into its native Task tool.
//
// v4.0 core addition: appends two protocols (completion COMPLETE + clarification
// NEEDS_CLARIFICATION gray-area回流) so spawned subagents follow the CLAUDE.md
// 铁律 "遇到 gray area 必须返回 STATUS: NEEDS_CLARIFICATION".
//
// Reuses buildAgentDef from src/workflow/run.ts (role-prompt body + conservative
// fallback for subs not in role-prompts.yaml). Fallback subs still get the two
// protocols, so unknown <sub> works (exit 0). Only hard error: missing workflows
// dir (role-prompts.yaml unreadable is non-fatal → empty registry → fallback).

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Command } from 'commander'
import { parse as parseYaml } from 'yaml'
import { resultAttemptLine } from '../checkpoint/completionClaim.js'
import type { CurrentWorkflowV1Type } from '../checkpoint/schema/currentWorkflow.v1.js'
import { getLocale, type SupportedLocale } from '../i18n/index.js'
import { resolveLocaleYaml } from '../i18n/localeYaml.js'
import { checkSafeSegment } from '../manifest/lib/path-guard.js'
import { getAssetsRoot } from '../platform/assetsRoot.js'
import { detectPlatform } from '../platform/platform.js'
import { resolveWorkflowYaml } from '../workflow/resolveYaml.js'
import { loadRolePrompts } from '../workflow/rolePrompts.js'
import { buildAgentDef } from '../workflow/run.js'
import { pickHostValues } from './lib/capabilityResolver.js'
import {
  type HostId,
  loadHostPrimitivesCached,
  renderHostPrimitives,
  toHostId,
} from './lib/hostPrimitives.js'
import {
  newResultAttempt,
  type ResultAttempt,
  resultArtifactPath,
  resultAttemptOwner,
} from './lib/resultArtifact.js'
import { renderRolePromptsForHost } from './lib/rolePromptHostRender.js'
import { readUserLangPin } from './lib/userLangPin.js'

const DEFAULT_MAX_ITERATIONS = 20
const DEFAULT_MODEL = 'sonnet'
const DEFAULT_SPECIALIST = 'Implementation Engineer'

/** v4.0.1 — language discipline injection. The `language` discipline
 *  (workflows/disciplines/language.yaml) says output follows env.HARNESSED_USER_LANG
 *  (set by `harnessed setup` Step D). v4.0 spawns CC-native subagents via this
 *  prompt, so the language directive must be IN the prompt — nothing else wires
 *  it in. Without it, spawned subagents (and the prompt's own tone) default to
 *  English even when the user configured zh-Hans. */
const LANG_NAMES: Record<string, string> = {
  en: 'English',
  'zh-Hans': '简体中文 (Simplified Chinese)',
  'zh-CN': '简体中文 (Simplified Chinese)',
  'zh-Hant': '繁體中文 (Traditional Chinese)',
  'zh-TW': '繁體中文 (Traditional Chinese)',
}

/** v4.1 — Tools section. Reads the sub's workflow.yaml `tools_available[]`, maps
 *  each to its capabilities.yaml `cmd`, and emits a MANDATORY invocation block.
 *  Without this, the spawned subagent only sees the role-prompt's soft prose
 *  ("persist via planning-with-files") and improvises — skipping the actual
 *  /gsd-plan-phase + /plan slash commands + GSD doc artifacts. Fail-soft: any
 *  read/parse miss → empty string (prompt still works, just without the block). */
/** v4.1.2 — shared preamble for the tools + disciplines sections: resolve the
 *  sub's workflow.yaml, read+parse it, return one declared array field (or []).
 *  Fail-soft → [] (caller emits no section). */
async function loadSubArrayField(
  sub: string,
  packageRoot: string,
  field: string,
): Promise<string[]> {
  const subYaml = await resolveWorkflowYaml(sub, resolve(packageRoot, 'workflows'))
  if (!subYaml) return []
  const wf = parseYaml(await readFile(subYaml, 'utf8')) as Record<string, unknown> | null
  const v = wf?.[field]
  return Array.isArray(v) ? (v as string[]) : []
}

async function buildToolsSection(
  sub: string,
  packageRoot: string,
  host: HostId = toHostId(detectPlatform().id),
): Promise<string> {
  try {
    const workflowsDir = resolve(packageRoot, 'workflows')
    const tools = await loadSubArrayField(sub, packageRoot, 'tools_available')
    if (tools.length === 0) return ''

    const capRaw = await readFile(resolve(workflowsDir, 'capabilities.yaml'), 'utf8')
    const capDoc = parseYaml(capRaw) as {
      capabilities?: Record<
        string,
        { cmd?: string; impl?: string; aliases?: { cmd?: string; impl?: string }[] }
      >
    } | null
    const caps = capDoc?.capabilities ?? {}
    // v16.0 Phase 65 — this is the RUNTIME surface (the prompt handed to a subagent
    // in the live session), so the host is the one we are actually running under,
    // not an install-time target. The default argument above resolves it; callers
    // (and the byte golden) may pin it explicitly.
    const lines: string[] = []
    for (const tool of tools) {
      const entry = caps[tool]
      const { cmd, impl } = entry
        ? pickHostValues(entry, host)
        : { cmd: undefined, impl: undefined }
      lines.push(cmd ? `- Invoke \`${cmd}\` (${tool}${impl ? `, ${impl}` : ''})` : `- ${tool}`)
      // 4.32.23 — surface the entry's aliases (declared in the yaml SoT since
      // ADR-0034, never rendered until now). Prose-level routing: the model
      // matches the diff's language/stack itself. Single-fire (ADR-0034) and
      // the 降级链 rule (base entry is the chain tail — providers like ECC are
      // BONUS TIER, never a hard dependency) are stated inline.
      const aliases = (caps[tool]?.aliases ?? []).filter((a) => typeof a.cmd === 'string')
      if (cmd && aliases.length > 0) {
        const rendered = aliases
          .map((a) => `\`${a.cmd}\`${a.impl ? ` (${a.impl})` : ''}`)
          .join(', ')
        lines.push(
          `  - specialist alternatives: ${rendered} — pick at most ONE whose provider is installed AND whose language/stack matches the change; run it INSTEAD of the base cmd above (never both). Provider not installed or no match → just use \`${cmd}\`.`,
        )
      }
    }
    if (lines.length === 0) return ''
    return `\n## Tools — invoke these (not optional)\nThis workflow's SoT declares the following upstream tools. Actually invoke them as part of your work — do NOT improvise a lightweight substitute. Persist artifacts in the upstream's native format (e.g. planning-with-files → \`task_plan.md\` / \`progress.md\` / \`findings.md\`; GSD → \`PLAN.md\` / \`STATE.md\`).\n${lines.join('\n')}\n`
  } catch {
    return ''
  }
}

/** Scope guard — a discipline rule whose `trigger` names `response.target == 'chat'`
 *  constrains the conversational reply ONLY, never the project files the subagent
 *  authors (README / CHANGELOG / SUMMARY.md / PLAN.md / code comments). The renderer
 *  used to drop `trigger` and head every rule with "always-on", so subagents applied
 *  chat-reply style (no em-dash / no end recap / no emoji / per-paragraph BLUF) to
 *  their own written artifacts. Deliberately a pure string match — no expr-eval — per
 *  karpathy minimal implementation; an unknown / missing trigger falls back to
 *  always-on (same fail-soft semantics as the rest of this function). */
const CHAT_TRIGGER_RE = /response\.target\s*==\s*['"]chat['"]/

const CHAT_SCOPE_NOTE =
  'scope — chat replies ONLY: the rules nested below govern how you talk to the user and do NOT constrain the files you write (README / CHANGELOG / PLAN.md / SUMMARY.md / docs / code comments follow their own conventions, and may use emoji, em-dashes, headings and summary sections):'

function isChatScoped(trigger: unknown): boolean {
  const s = Array.isArray(trigger) ? trigger.join(' ') : typeof trigger === 'string' ? trigger : ''
  return CHAT_TRIGGER_RE.test(s)
}

/** v4.1.1 — Disciplines section. Reads the sub's workflow.yaml
 *  `disciplines_applied[]`, then each `disciplines/<name>.yaml` rule list, and
 *  emits a compact always-on directive block. Same flatten bug as tools: the 6
 *  L0 disciplines (karpathy 心法 / output-style / operational / priority /
 *  protocols / language) are declared in the yaml SoT but v4.0 never injected
 *  them into the spawn prompt, so subagents ignored ≤200 LOC / surgical /
 *  biome-preempt / BLUF / commit-safety. `language` is skipped here (handled by
 *  buildLanguageSection from env.HARNESSED_USER_LANG). Fail-soft → empty. */
export async function buildDisciplinesSection(
  sub: string,
  packageRoot: string,
  locale: SupportedLocale = getLocale(),
): Promise<string> {
  try {
    const workflowsDir = resolve(packageRoot, 'workflows')
    const disciplinesDir = resolve(workflowsDir, 'disciplines')
    const applied = await loadSubArrayField(sub, packageRoot, 'disciplines_applied')
    // language handled separately; skip to avoid duplicate directive.
    const names = applied.filter((d) => d !== 'language')
    if (names.length === 0) return ''

    const blocks: string[] = []
    for (const name of names) {
      try {
        const dRaw = await readFile(resolveLocaleYaml(disciplinesDir, name, locale), 'utf8')
        const dDoc = parseYaml(dRaw) as {
          rules?: { description?: string; trigger?: unknown }[]
        } | null
        const rules = Array.isArray(dDoc?.rules) ? dDoc.rules : []
        const always: string[] = []
        const chat: string[] = []
        for (const r of rules) {
          const desc =
            typeof r.description === 'string' ? r.description.trim().replace(/\s+/g, ' ') : ''
          if (desc.length === 0) continue
          ;(isChatScoped(r.trigger) ? chat : always).push(desc)
        }
        const lines = always.map((d) => `  - ${d}`)
        if (chat.length > 0) {
          lines.push(`  - ${CHAT_SCOPE_NOTE}`)
          lines.push(...chat.map((d) => `    - ${d}`))
        }
        if (lines.length > 0) blocks.push(`- **${name}**:\n${lines.join('\n')}`)
      } catch {
        /* skip unreadable discipline */
      }
    }
    if (blocks.length === 0) return ''
    return `\n## Disciplines (always-on — L0 substrate)\nFollow these behavioral disciplines while doing the work:\n${blocks.join('\n')}\n`
  } catch {
    return ''
  }
}

/** Fail-soft text for the preserve-English directive: used verbatim when
 *  language.yaml is missing / unreadable / carries no numbered categories. Narrower
 *  than the yaml SoT (it predates it) — never let a yaml miss drop the directive. */
const PRESERVE_FALLBACK =
  'Keep code, commands, file/identifier/API names, error messages, stack traces, URLs, commit hashes, and version numbers in their original form (do not translate or transliterate them).'

/** Read the 8 preserve-English categories out of the `language` discipline SoT
 *  (workflows/disciplines/language.yaml, rule `preserve-english-categories`). The
 *  categories live as numbered lines in that rule's `description` — the discipline
 *  schema is `additionalProperties: false`, so the rule body IS the structured home.
 *  Reads the en base: this section is English scaffolding addressed to the subagent.
 *  Fail-soft → [] (caller falls back to PRESERVE_FALLBACK). */
async function loadPreserveCategories(packageRoot: string): Promise<string[]> {
  try {
    const path = resolve(packageRoot, 'workflows', 'disciplines', 'language.yaml')
    const doc = parseYaml(await readFile(path, 'utf8')) as {
      rules?: { id?: string; description?: string }[]
    } | null
    const rule = (Array.isArray(doc?.rules) ? doc.rules : []).find(
      (r) => r?.id === 'preserve-english-categories',
    )
    const desc = typeof rule?.description === 'string' ? rule.description : ''
    return desc
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^\d+\.\s+\S/.test(l))
  } catch {
    return []
  }
}

/** v16.0 Phase 65 T8 — resolve the `{{ host.* }}` family inside the preserve-English
 *  category lines. Category 3 ("Tool / framework / library / product / company
 *  names") carries `{{ host.name }}` in its example list, so on codex the example
 *  reads `Codex` rather than naming a harness the subagent is not running on.
 *
 *  Reads the `en` table to match `loadPreserveCategories`, which reads the en
 *  base file (this section is English scaffolding addressed to the subagent); the
 *  `name` primitive is a proper noun and identical in both locale tables anyway.
 *  Fail-soft: a missing table / unresolvable key leaves the lines verbatim, which
 *  is the pre-Phase-65 claude wording rather than a broken prompt. */
async function renderPreserveCategories(
  categories: string[],
  packageRoot: string,
  host: HostId,
): Promise<string[]> {
  if (categories.length === 0) return categories
  try {
    const table = await loadHostPrimitivesCached({
      workflowsDir: resolve(packageRoot, 'workflows'),
      locale: 'en',
    })
    return categories.map((c) => renderHostPrimitives(c, { host, table }))
  } catch (err) {
    console.error(
      `⚠️ host-primitive render failed for the language discipline (${(err as Error).message}); ` +
        'using the raw category lines (ADR 0029 fail-soft).',
    )
    return categories
  }
}

/** Build the `## Language` section from env.HARNESSED_USER_LANG. Empty string
 *  when unset (subagent then mirrors the user's conversation language naturally).
 *  The preserve-English list comes from the language discipline yaml (SoT) rather
 *  than a hardcoded sentence — the hardcoded one silently omitted 3 of the 8
 *  categories (product/company names, industry abbreviations, verbatim quoting). */
export async function buildLanguageSection(
  packageRoot: string,
  host: HostId = toHostId(detectPlatform().id),
): Promise<string> {
  // v16.0 post-close — env first (claude's path, byte-identical; also a usable
  // per-invocation override on any host), then harnessed's own state-root pin, which
  // is how the preference reaches a host that cannot take an env key (codex). An
  // unusable pin reads as absent — see userLangPin.ts.
  const code = process.env.HARNESSED_USER_LANG || readUserLangPin()
  if (!code) return ''
  const name = LANG_NAMES[code] ?? code
  const categories = await renderPreserveCategories(
    await loadPreserveCategories(packageRoot),
    packageRoot,
    host,
  )
  const preserve =
    categories.length > 0
      ? `The following always stay in their original English form (do not translate, transliterate, or rewrite them):\n${categories.join('\n')}`
      : PRESERVE_FALLBACK
  return `\n## Language\nRespond in ${name}.\n${preserve}\n`
}

const PROTOCOLS = `
## Completion protocol
When done emit: <promise>COMPLETE</promise>

## Clarification protocol
If you hit a gray area you cannot decide (≥2 reasonable options, missing key context, ambiguous requirement), do NOT self-decide. Emit:
STATUS: NEEDS_CLARIFICATION
1. <question>
2. <question>
The main session will relay these to the user and re-spawn you with answers.
`

/**
 * Phase 86 — the result-delivery contract.
 *
 * The completion signal is the FILE, not the final chat message: under
 * claude-code's agent-teams mode a re-parented teammate's completion
 * notification is routed to the parent and never reaches the orchestrator
 * (open-gsd/gsd-core#1355). The orchestrator therefore polls this artifact, and
 * the final message is demoted to a fast-path wake-up.
 *
 * Host-agnostic on purpose. The transport is the same file contract on claude and
 * on codex; a host-specific wording would fork the contract the orchestrator has
 * to honour, and the orchestrator does not know which host produced the sub.
 *
 * The path is passed in rather than computed here: it embeds the absolute path of
 * THIS session's results dir, which is machine- and session-specific and so
 * deliberately outside the byte-golden prompt surface (tests/cli/promptHostGolden).
 */
function buildResultDeliverySection(resultFile: string, attemptId?: string): string {
  const attemptRule = attemptId
    ? `\n- Include this exact standalone line: \`${resultAttemptLine(attemptId)}\`. Use \`--result-file\` with the path above for every \`checkpoint complete\` call.`
    : ''
  return `
## Result delivery
Write your final result to this exact absolute path:
${resultFile}

Rules:
- The file MUST contain your final result AND the verbatim line \`<promise>COMPLETE</promise>\`.${attemptRule}
- The orchestrator reads THIS FILE as the completion signal. Do NOT rely on your final chat message being delivered — a background or re-parented agent's message may never arrive.
- The file is polled while you write it: create the parent directory if it does not exist, then write the file in one shot (write a temp file next to it, then rename over it) — a half-written file reads as "not complete yet".
- If you cannot write the file, say so explicitly in your final message and name the blocker. Never claim a completion you did not deliver.
`
}

interface RawOpts {
  task?: string
  json?: boolean
}

/** Resolve max_iterations from workflows/defaults.yaml `ralph_max_iterations[sub]`.
 *  Structure is `ralph_max_iterations.<workflow>.<phase>` (per-phase object). For
 *  this CLI we look up `ralph_max_iterations[sub]`: if it's a plain number use it;
 *  if it's an object (the per-phase shape) take any numeric value; else default 20.
 *  Any read/parse failure → default 20 (fail-soft, never blocks prompt output). */
async function resolveMaxIterations(sub: string, packageRoot: string): Promise<number> {
  try {
    const path = resolve(packageRoot, 'workflows', 'defaults.yaml')
    const raw = await readFile(path, 'utf8')
    const doc = parseYaml(raw) as { ralph_max_iterations?: Record<string, unknown> } | null
    const entry = doc?.ralph_max_iterations?.[sub]
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      return entry
    }
    if (entry && typeof entry === 'object') {
      for (const v of Object.values(entry as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          return v
        }
      }
    }
    return DEFAULT_MAX_ITERATIONS
  } catch {
    return DEFAULT_MAX_ITERATIONS
  }
}

/** What {@link buildPromptText} returns — the three fields `--json` prints
 *  alongside `max_iterations` (which the CLI resolves separately). */
export interface BuiltPrompt {
  /** The complete spawn-ready prompt text (what the CLI prints). */
  prompt: string
  /** Model tier for the spawn (`def.model` or the sonnet default). */
  model: string
  /** Specialist title (role-prompts entry, or the generic fallback). */
  specialist: string
  /** Phase 86 — absolute path of the result artifact the sub must write.
   *  `undefined` when the caller did not supply one (the delivery section is
   *  omitted then, so the static prompt template stays byte-stable). */
  resultFile?: string
}

/** Options for {@link buildPromptText}. */
export interface BuildPromptOptions {
  /** Prepended as a `## Task` section. */
  task?: string
  /** Locale for role-prompts + disciplines. Defaults to `getLocale()`. */
  locale?: SupportedLocale
  /** Host to render `{{ host.* }}` for. Defaults to the harness we RUN under. */
  host?: HostId
  /** Phase 86 — absolute path of the result artifact. When present, a
   *  `## Result delivery` section is appended telling the sub to write its final
   *  result (plus the verbatim `<promise>COMPLETE</promise>` line) there. */
  resultFile?: string
  resultAttemptId?: string
}

/**
 * Assemble the whole `harnessed prompt <sub>` text.
 *
 * v16.0 Phase 65 T8 — extracted from the commander action (below) so the runtime
 * prompt is addressable as a function: the byte golden
 * (tests/cli/promptHostGolden.test.ts) asserts that rewriting role-prompts prose
 * into `{{ host.* }}` placeholders leaves the CLAUDE-side text byte-identical,
 * which needs the assembled string, not a spawned CLI process.
 */
export async function buildPromptText(
  sub: string,
  packageRoot: string,
  opts: BuildPromptOptions = {},
): Promise<BuiltPrompt> {
  const workflowsDir = resolve(packageRoot, 'workflows')
  const locale = opts.locale ?? getLocale()
  const host = opts.host ?? toHostId(detectPlatform().id)

  // Missing workflows dir is the only hard error (role-prompts.yaml unreadable
  // is non-fatal → loadRolePrompts returns {} → buildAgentDef fallback path).
  const rolePrompts = await loadRolePrompts(workflowsDir, locale)
  // v16.0 Phase 65 T8 — resolve the `{{ host.* }}` family BEFORE buildAgentDef
  // splices the fields together. Rendering the assembled prompt instead would
  // also scan the tools / disciplines / protocol sections, which are not part of
  // this surface's template contract.
  const def = buildAgentDef(
    sub,
    await renderRolePromptsForHost(rolePrompts, { workflowsDir, host, locale }),
  )
  const body = def.prompt

  const taskSection =
    typeof opts.task === 'string' && opts.task.length > 0 ? `## Task\n${opts.task}\n\n` : ''

  const toolsSection = await buildToolsSection(sub, packageRoot, host)
  const disciplinesSection = await buildDisciplinesSection(sub, packageRoot, locale)
  const languageSection = await buildLanguageSection(packageRoot, host)
  const resultDeliverySection = opts.resultFile
    ? buildResultDeliverySection(opts.resultFile, opts.resultAttemptId)
    : ''

  return {
    prompt: `${taskSection}${body}\n${toolsSection}${disciplinesSection}${PROTOCOLS}${resultDeliverySection}${languageSection}`,
    model: def.model ?? DEFAULT_MODEL,
    specialist: rolePrompts[sub]?.specialist ?? DEFAULT_SPECIALIST,
    ...(opts.resultFile !== undefined ? { resultFile: opts.resultFile } : {}),
  }
}

export function registerPrompt(program: Command): void {
  program
    .command('prompt')
    .description(
      'Print a spawn-ready prompt for a sub-workflow (role + checklist + protocols, no spawn).',
    )
    .argument('<sub>', 'sub-workflow name (e.g. task-code, verify-paranoid)')
    .option('--task <text>', 'task description prepended as a ## Task section')
    .option(
      '--json',
      'emit JSON {prompt, max_iterations, model, specialist, result_file} instead of text',
    )
    .action(async (sub: string, raw: RawOpts) => {
      // Same guard `harnessed run` has had since R10.4; this entry point skipped it,
      // so `harnessed prompt ../../x` resolved and rendered an arbitrary workflow.yaml.
      try {
        checkSafeSegment(sub)
      } catch {
        console.error('error: invalid workflow name (path traversal rejected)')
        process.exit(2)
        return
      }
      const { mutateWorkflow, readCurrentWorkflow, withWorkflowEffects } = await import(
        '../checkpoint/state.js'
      )
      const workflow = await readCurrentWorkflow(true)
      // Phase 92 — RED before implementation. When the ledger carries a
      // mandatory TDD chain, the implementation prompt may only be issued after
      // an ACCEPTED RED: done + evidence verified + completion claim complete +
      // attempt-bound. A failed, pending, unaccepted or --force-overridden RED
      // is not evidence, so the dispatch is refused instead of silently
      // producing implementation work the chain cannot accept. Legacy chains
      // without the mandatory marker are unaffected.
      if (workflow) {
        const tm = await import('../checkpoint/tddMandatory.js')
        const entries = workflow.sub_progress ?? []
        if (sub === tm.TDD_GREEN_SUB && tm.mandatoryRedEntry(entries)) {
          const violations = tm.verifyAcceptedRed(tm.mandatoryRedEntry(entries))
          if (violations.length > 0) {
            console.error(
              `[harnessed] prompt ${sub} REFUSED — the mandatory TDD chain has no accepted RED:\n` +
                violations.map((v) => `  - ${v}`).join('\n') +
                '\nComplete the RED step first: `harnessed prompt task-test` → spawn → ' +
                '`harnessed checkpoint complete task-test --result-file <path>`. ' +
                'If the task is genuinely not TDD-mandatory, fail the sub and re-plan with corrected facts.',
            )
            process.exit(1)
            return
          }
        }
        // Phase 92 — the delivery invariant at the dispatch point: in a
        // mandatory chain the deliver prompt may only be issued after a
        // verified GREEN from the required implementation step. Ledger-scoped
        // (the strict GREEN evaluation already ran at task-code acceptance);
        // legacy chains without the marker are unaffected.
        if (sub === tm.TDD_DELIVER_SUB && tm.mandatoryRedEntry(entries)) {
          const violations = tm.verifyAcceptedGreen(entries)
          if (violations.length > 0) {
            console.error(
              `[harnessed] prompt ${sub} REFUSED — the mandatory TDD chain has no verified GREEN:\n` +
                violations.map((v) => `  - ${v}`).join('\n') +
                '\nComplete the implementation step first: `harnessed prompt task-code` → spawn → ' +
                '`harnessed checkpoint complete task-code --result-file <path>`. ' +
                'If the task is genuinely not TDD-mandatory, fail the sub and re-plan with corrected facts.',
            )
            process.exit(1)
            return
          }
        }
      }
      const sameRun = (current: CurrentWorkflowV1Type | null) =>
        current !== null &&
        current.started_at === workflow?.started_at &&
        current.phase === workflow.phase &&
        current.handoff_authority?.run_id === workflow.handoff_authority?.run_id
      const dispatchChanged = () =>
        new Error(`checkpoint dispatch changed for ${sub}; rerun harnessed prompt`)
      const packageRoot = getAssetsRoot()
      // Phase 86 — the result artifact path is computed ONCE here and threaded into
      // the prompt body, so the text and the --json form carry the SAME path: the
      // sub writes to it, and the orchestrator polls that very file.
      let dispatch: ResultAttempt | undefined
      const candidate = workflow?.sub_progress?.find((e) => e.sub === sub)
      if (
        workflow?.handoff_authority &&
        candidate?.status !== 'pending' &&
        candidate?.status !== 'failed'
      )
        throw new Error('handoff-ready workflow requires a managed dispatch')
      if (candidate?.status === 'pending' || candidate?.status === 'failed') {
        // Git may be slow; prepare the candidate before taking the ledger lock.
        const prepared = newResultAttempt(sub, candidate.fail_count ?? 0)
        await mutateWorkflow((workflow) => {
          if (!sameRun(workflow)) throw dispatchChanged()
          const entries = workflow.sub_progress ?? []
          const entry = entries.find((e) => e.sub === sub)
          if (!entry || (entry.status !== 'pending' && entry.status !== 'failed')) return workflow
          const owner = resultAttemptOwner()
          const number = entry.fail_count ?? 0
          const current = entry.result_attempt
          if (entry.status === 'pending' && current?.owner === owner && current.number === number) {
            dispatch = current
            return workflow
          }
          const attempt = { ...prepared, number }
          dispatch = attempt
          return {
            ...workflow,
            status: workflow.status === 'complete' ? 'active' : workflow.status,
            sub_progress: entries.map((e) =>
              e === entry ? { ...e, status: 'pending', result_attempt: attempt } : e,
            ),
          }
        })
        if (!dispatch) throw dispatchChanged()
      }
      const resultFile = dispatch?.result_file ?? resultArtifactPath(sub)

      const {
        prompt: fullPrompt,
        model,
        specialist,
      } = await buildPromptText(sub, packageRoot, {
        ...(typeof raw.task === 'string' ? { task: raw.task } : {}),
        resultFile,
        ...(dispatch && { resultAttemptId: dispatch.id }),
      })

      const output = raw.json
        ? JSON.stringify({
            prompt: fullPrompt,
            max_iterations: await resolveMaxIterations(sub, packageRoot),
            model,
            specialist,
            result_file: resultFile,
          })
        : fullPrompt
      const issued = dispatch
      if (issued) {
        await withWorkflowEffects((current) => {
          const entry = current?.sub_progress?.find((e) => e.sub === sub)
          const attempt = entry?.result_attempt
          if (
            !sameRun(current) ||
            entry?.status !== 'pending' ||
            attempt?.id !== issued.id ||
            attempt.owner !== issued.owner ||
            attempt.number !== issued.number ||
            attempt.result_file !== issued.result_file ||
            attempt.git_head !== issued.git_head
          )
            throw dispatchChanged()
          // Linearize at the stdout call under the lock. Freeze cannot revoke
          // output already issued; rendering above never includes the lock.
          console.log(output)
        })
      } else {
        console.log(output)
      }
      process.exit(0)
    })
}
