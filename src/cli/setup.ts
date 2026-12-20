// v1.0.3 T1.1 — Step B serial → parallel Promise.allSettled (~75% speedup; 16 manifests 30-50s → 5-10s).
// v1.0.2 T1.3+T1.4 — cli subcommand `setup` full one-shot onboarding (UX redesign post-v1.0.1).
// Phase v2.0-2.6 W0 close cleanup — Karpathy ≤200L split: helpers moved to ./lib/setup-helpers.ts (CK deferred).
//
// IMPL NOTE (immediate-install default + --dry-run opt-in, non-expert UX):
// `harnessed setup` executes immediately by default (non-expert UX; v1.0.2 user feedback).
// `--dry-run` flag opt-in for advanced preview. Sister install.ts pattern REVERSED.
// Step A: copies each workflows/<name>/ dir with SKILL.md to ~/.claude/skills/<name>/.
// Step B: chains install-base auto-glob (installs all manifests/{tools,skill-packs}/*.yaml).
// Workflows without SKILL.md are skipped in Step A.
//
// Exit codes:
//   0 → at least 1 workflow installed + no base or selected optional failures (skips are OK)
//   1 → fs.cp failed or base/selected optional failed (after all setup tail work)
//   2 → no SKILL.md workflows found (nothing to install)

import { access, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Command } from 'commander'
import { resolveUpdateReminderRuntime } from '../compile/updateReminderEntrypoint.js'
import { getLocale, t } from '../i18n/index.js'
import { getBackupRoot } from '../installers/lib/backup.js'
import { getAssetsRoot } from '../platform/assetsRoot.js'
import { isSourceCheckout } from '../platform/devCheckout.js'
import {
  captureHostInstallContext,
  type HostInstallContext,
} from '../platform/hostInstallContext.js'
import { HOST_IDS } from '../platform/platform.js'
import { loadRolePrompts } from '../workflow/rolePrompts.js'
import { readInstalledPlugins, readInstalledUserSkills } from './lib/capabilityResolver.js'
import { enableAgentTeamsInSettings } from './lib/enableAgentTeamsInSettings.js'
import { enableUserLangInSettings } from './lib/enableUserLangInSettings.js'
import { type CommandRenderOptions, writeAllCommands } from './lib/generateCommands.js'
import { loadHostPrimitives, renderHostPrimitives, toHostId } from './lib/hostPrimitives.js'
import { removeLegacyClaudeCommands } from './lib/legacyCommandCleanup.js'
import { loadCapabilities, renderAllSkills } from './lib/renderSkillTemplates.js'
import {
  makeIdempotentProbe,
  reclassifyForceUpdateFailures,
  runStepBInstall,
  type StepBProgressEvent,
  type StepBResult,
  scanWorkflowsWithSkill,
  warnIfAgentTeamsMissing,
} from './lib/setup-helpers.js'
import { readUpdateReminderPreferencesFile } from './lib/updateReminderPreferences.js'
import { printSetupVersionBanner } from './lib/version-banner.js'

interface RawOpts {
  dryRun?: boolean
  system?: boolean
  userLang?: string
  platform?: string // Phase C / D5 — target harness platform (claude | codex)
  nonInteractive?: boolean
  autoInstall?: boolean // v3.9.0 P4 — commander `--no-auto-install` flag flips this to false
  updateInstalled?: boolean // v3.9.6 — force re-install for already-installed plugins (excludes MCP)
  trustCodexHooks?: boolean // v16.0 Phase 64 (R8) — explicit codex hook trust consent
  updateReminder?: boolean
}

/** Known platform ids accepted by `setup --platform <id>`.
 *  v16.0 Phase 67 / D16 — derived from the single exported host-id list in
 *  platform.ts, not a second literal of its own. */
const KNOWN_PLATFORMS = HOST_IDS

function isAdvisorySettingsWarning(message: string): boolean {
  return message.includes('capability-absent')
}

function isCommandFailureWarning(warning: string): boolean {
  // 'no role-prompts.yaml entry' is NOT a failure: a workflow without a
  // standalone slash-command surface (the conditional verify-phase sub-skills
  // harnessed ships but does not expose as commands) is skipped on purpose.
  // The update path already treats it as an expected skip
  // (`isExpectedCommandSkip` in refreshOwnedUpdate.ts) — counting it here made
  // every codex setup exit 1 even when nothing failed. It stays visible as a
  // warning; only an unrenderable or unwritable command is a failure.
  return warning.startsWith('host-primitive render failed') || warning.startsWith('write failed')
}

function isDuplicateCommandFailureSummary(warning: string): boolean {
  return (
    warning.startsWith('role-prompts.yaml missing entry') ||
    /^commands\/.+: host-primitive render failed$/.test(warning)
  )
}

/**
 * Phase C / D5: apply `setup --platform <id>`. Validates the id, sets
 * `process.env.HARNESSED_PLATFORM` for the run (so the resolver-backed
 * getSkillsDir/getCommandsDir/getHarnessedRoot route to the chosen platform).
 * Invalid id → error + exit(1).
 */
function applyPlatformOption(platform: string): void {
  if (!(KNOWN_PLATFORMS as readonly string[]).includes(platform)) {
    console.error(
      `--platform: unknown id '${platform}' (expected one of: ${KNOWN_PLATFORMS.join(' | ')})`,
    )
    process.exit(1)
  }
  process.env.HARNESSED_PLATFORM = platform
}

/** Persist the selected host only after its native root has been captured. */
async function persistPlatformPin(context: HostInstallContext): Promise<void> {
  const platform = context.hostId
  const own = join(context.nativeHome, 'harnessed')
  try {
    await mkdir(own, { recursive: true })
    await writeFile(join(own, '.platform'), platform, 'utf8')
  } catch (e) {
    console.warn(`  [--platform] could not persist .platform pin (${(e as Error).message})`)
  }
}

async function listBaseManifests(pkgRoot: string, updateReminder: boolean): Promise<string[]> {
  const out: string[] = []
  for (const d of ['manifests/tools', 'manifests/skill-packs']) {
    try {
      const entries = await readdir(resolve(pkgRoot, d))
      for (const f of entries.sort()) if (f.endsWith('.yaml')) out.push(resolve(pkgRoot, d, f))
    } catch {}
  }
  // A dev checkout never registers the reminder hook: it would report the
  // unreleased working-tree version (the entrypoint refuses to act, but the
  // registration must not be written either). Base tools/skill-packs are
  // unaffected — they carry no version-reporting chain.
  if (updateReminder && !isSourceCheckout(pkgRoot)) {
    const reminder = resolve(pkgRoot, 'manifests/cc-hooks/update-reminder.yaml')
    try {
      await access(reminder)
      out.push(reminder)
    } catch {}
  }
  return out
}

function mergeStepBResults(first: StepBResult, next: StepBResult): void {
  const failureName = (failure: string): string => failure.split(': ', 1)[0] ?? failure
  // A skipped retry must not replace a prior result, including a rescuable skip.
  const known = new Set([
    ...first.installed,
    ...first.alreadyInstalled,
    ...first.skipped.map((entry) => entry.name),
    ...first.failed.map(failureName),
    ...(first.keptExisting ?? []).map((entry) => entry.name),
  ])
  const skipped = next.skipped.filter((entry) => !known.has(entry.name))
  const replaced = new Set([
    ...next.installed,
    ...next.alreadyInstalled,
    ...next.failed.map(failureName),
    ...(next.keptExisting ?? []).map((entry) => entry.name),
    ...skipped.map((entry) => entry.name),
  ])
  first.installed = first.installed.filter((name) => !replaced.has(name)).concat(next.installed)
  first.alreadyInstalled = first.alreadyInstalled
    .filter((name) => !replaced.has(name))
    .concat(next.alreadyInstalled)
  first.failed = first.failed
    .filter((entry) => !replaced.has(failureName(entry)))
    .concat(next.failed)
  first.skipped = first.skipped.filter((entry) => !replaced.has(entry.name)).concat(skipped)
  first.keptExisting = (first.keptExisting ?? [])
    .filter((entry) => !replaced.has(entry.name))
    .concat(next.keptExisting ?? [])
  // The next pass owns the surviving failure entries, so its keywords win —
  // without this a second-pass failure loses its classification (e.g. a lock
  // contention would silently count as a fatal failure again).
  first.failureKeywords = { ...first.failureKeywords, ...next.failureKeywords }
  first.componentTypes = { ...first.componentTypes, ...next.componentTypes }
  first.elapsedMs += next.elapsedMs
}

/** v3.9.21 — grouped output by component_type. Order: MCP servers →
 *  Commands & Skills → CLI Tools → Other. Within each group, status order
 *  is: failed → installed → skipped → already-installed (highlight changes).
 *  v4.13.0 — table rendering: glyph + status | component | note columns, name
 *  column width computed per group, notes truncated (user UX feedback:
 *  "检查结果类的能否用表格或者列表输出"). Exported for direct unit testing. */
export function printGrouped(b: StepBResult, prefix = ''): void {
  const GROUP_LABELS: Record<string, string> = {
    'mcp-tool': 'MCP servers',
    command: 'Commands & Skills',
    'cli-binary': 'CLI tools',
    other: 'Other',
  }
  const GROUP_ORDER = ['mcp-tool', 'command', 'cli-binary', 'other']
  const NOTE_MAX = 100
  const GLYPHS: Record<string, string> = {
    failed: '✗',
    installed: '✓',
    skipped: '↷',
    'already-installed': '○',
    'kept-existing': '⚠',
  }
  const groupOf = (n: string): string => b.componentTypes[n] ?? 'other'
  // v4.16.0 T4 — `full` carries the untruncated reason for the post-table
  // detail block (dogfood v4.15.2: the note truncation ate exactly the
  // diagnostic part of gstack / mattpocock refresh failures).
  type Entry = { status: string; name: string; note?: string; full?: string }
  const buckets: Record<string, Entry[]> = {}
  const push = (group: string, entry: Entry): void => {
    if (!buckets[group]) buckets[group] = []
    buckets[group].push(entry)
  }
  for (const n of b.failed) {
    // failed entries arrive verbatim as "<name>: <reason>" — split into columns.
    const m = n.match(/^([^:]+):\s*(.*)$/s)
    push(groupOf(m?.[1] ?? n), { status: 'failed', name: m?.[1] ?? n, note: m?.[2], full: m?.[2] })
  }
  for (const n of b.installed) push(groupOf(n), { status: 'installed', name: n })
  for (const s of b.skipped)
    push(groupOf(s.name), { status: 'skipped', name: s.name, note: s.reason })
  for (const n of b.alreadyInstalled) push(groupOf(n), { status: 'already-installed', name: n })
  // Patch 4.10.1 Fix C — kept-existing: refresh failed but prior version retained.
  // Rendered as a WARN row (not error red) — component is still usable.
  // v4.15.2 T3 — note surfaces the underlying failure reason (previously swallowed
  // by reclassification; user dogfood could not diagnose refresh fails).
  for (const k of b.keptExisting ?? []) {
    const why = k.reason ? `refresh failed: ${k.reason.slice(0, 90)}` : 'refresh failed'
    push(groupOf(k.name), {
      status: 'kept-existing',
      name: k.name,
      note: `${why} — prior version retained`,
      full: k.reason,
    })
  }

  for (const g of GROUP_ORDER) {
    const entries = buckets[g]
    if (!entries || entries.length === 0) continue
    console.log(`\n  ${prefix}${GROUP_LABELS[g] ?? g} (${entries.length})`)
    const nameW = Math.max(...entries.map((e) => e.name.length), 'component'.length)
    // v4.15.1 — render rows first so the separator matches the REAL widest row
    // (the previous fixed `+24` estimate under/overshot with long failure notes).
    const rows = entries.map((e) => {
      const note = e.note && e.note.length > NOTE_MAX ? `${e.note.slice(0, NOTE_MAX)}…` : e.note
      const line = `    ${GLYPHS[e.status] ?? ' '} ${e.status.padEnd(18)} ${e.name.padEnd(nameW)}${note ? `  ${note}` : ''}`
      return { status: e.status, line }
    })
    const sepW = Math.max(...rows.map((r) => r.line.length)) - 4
    console.log(`    ${'—'.repeat(sepW)}`)
    for (const r of rows) {
      if (r.status === 'failed') console.error(r.line)
      else if (r.status === 'kept-existing') console.warn(r.line)
      else console.log(r.line)
    }
    // v4.16.0 T4 — full-reason detail block: any failed / kept-existing entry
    // whose reason outgrew the note column gets an untruncated (capped 400)
    // line after the table, on the same stream as its row.
    // v4.16.1 T2 — dead-zone fix: the old `full.length <= NOTE_MAX` gate
    // suppressed the ↳ block for 90-100 char reasons whose note WAS truncated
    // (kept-existing notes embed only `full.slice(0, 90)` inside a decorated
    // string — gstack dogfood v4.16.0). Print whenever the rendered note does
    // not carry the complete reason.
    for (const e of entries) {
      if (!e.full) continue
      const shownNote = (e.note ?? '').slice(0, NOTE_MAX)
      if (shownNote.includes(e.full)) continue
      const full = e.full.length > 400 ? `${e.full.slice(0, 400)}…` : e.full
      const line = `      ↳ ${e.name}: ${full}`
      if (e.status === 'failed') console.error(line)
      else console.warn(line)
    }
  }
}

/** Minimal write sink — `process.stdout` in production, a fake in tests. */
export interface ProgressSink {
  isTTY?: boolean
  write(chunk: string): unknown
}

/** 4.36.0 — Step B progress is TRANSIENT now, not a permanent transcript.
 *
 *  Why progress exists at all: v4.13.0 added one line per finished component
 *  because Step B was silent for its whole runtime and read as a hang (a cold
 *  install runs for minutes with nothing on screen).
 *
 *  What broke: those lines were permanent, so every component rendered twice —
 *  once as a `[n/N]` row and again in the grouped table right below it. User
 *  dogfood report: "分组和上游检测1-13重复了" (13 components listed twice).
 *
 *  The fix keeps the reassurance and drops the duplicate: one line rewritten in
 *  place with `\r`, padded to the widest line seen so far so a short name never
 *  leaves residue from a longer predecessor, then erased by `done()` so the
 *  grouped table starts on a clean row.
 *
 *  Why non-TTY emits NOTHING: the hang perception this solves is a live-terminal
 *  problem only — nobody watches a redirected log for signs of life, `\r`
 *  rewriting is meaningless there, and a captured log (CI, `| tee`, `> file`)
 *  must not carry the duplicate rows either. The `installing N upstream
 *  components...` header already tells a log reader the step started. */
export function makeProgressPrinter(out: ProgressSink = process.stdout): {
  onProgress: (ev: StepBProgressEvent) => void
  done: () => void
} {
  if (out.isTTY !== true) return { onProgress: () => {}, done: () => {} }
  let width = 0
  return {
    onProgress(ev) {
      const line = `  [${ev.done}/${ev.total}] ${ev.status} ${ev.name}`
      width = Math.max(width, line.length)
      out.write(`\r${line.padEnd(width)}`)
    },
    done() {
      if (width === 0) return
      out.write(`\r${' '.repeat(width)}\r`)
      width = 0
    },
  }
}

export function registerSetup(program: Command): void {
  program
    .command('setup')
    .description(
      'One-shot onboarding: install workflow skills + base manifests for the selected host (immediate by default — use --dry-run for preview)',
    )
    .option('--dry-run', 'preview only — do not write to disk (opt-in for advanced users)')
    .option(
      '--user-lang <code>',
      'override detected OS locale for env.HARNESSED_USER_LANG (en | zh-Hans / zh-CN / zh-TW)',
    )
    // Phase C / D5 — target a specific harness platform (claude | codex). Sets
    // HARNESSED_PLATFORM for the run + persists a `.platform` pin so subsequent
    // runs resolve the same platform. Default: auto-detect (claude-first).
    .option('--platform <id>', 'target harness platform (claude | codex); default: auto-detect')
    // v3.9.0 P4 — auto-install third-party plugins via Clack confirm prompt
    // (default opt-in). `--non-interactive` skips prompts for CI/scripts;
    // `--no-auto-install` keeps v3.8.x advisory-only behavior.
    .option('--non-interactive', 'skip all confirm prompts (CI / scripted setup)')
    .option('--system', 'allow L4 system-wide installs (e.g. global npm install)')
    .option('--no-auto-install', 'do not prompt to auto-install missing plugins (advisory only)')
    .option(
      '--no-update-reminder',
      'persistently disable update reminders; to re-enable, remove update-reminder-preferences.json from the reminder state root and run setup',
    )
    // v3.9.6 — force re-install for already-installed third-party plugins
    // (skip idempotent_check probe). MCP installers ignore this flag —
    // existing mcpServers config is never overwritten unconditionally.
    .option(
      '--update-installed',
      'force re-install already-installed plugins (excludes MCP servers); default: skip if installed',
    )
    // v16.0 Phase 64 (R8) — codex hook plugins picked in the optional offer are
    // trusted without a per-hook prompt (default: ask per hook).
    .option(
      '--trust-codex-hooks',
      "codex: trust harnessed's own hook plugins chosen in the optional offer without prompting",
    )
    .action(async (raw: RawOpts) => {
      // Version banner FIRST — print this build's version + an npm-latest check so
      // users know exactly which harnessed ran (a stale log was mistaken for a
      // new-version regression). Fail-soft + timeout-bounded (offline → null,
      // never blocks). Printed in --dry-run too — version is wanted regardless of
      // mode. Extracted to ./lib/version-banner.js so the setup-helpers mock in
      // setup-locale/setup-platform tests needn't carry this export.
      await printSetupVersionBanner()

      const dryRun = raw.dryRun === true
      const setupFailures: string[] = []
      // Phase C / D5 — apply --platform FIRST so all resolver-backed paths below
      // (skills/commands/state) route to the chosen platform for this run.
      if (raw.platform !== undefined) applyPlatformOption(raw.platform)
      const setupContext = captureHostInstallContext(
        raw.platform === undefined ? {} : { hostId: raw.platform },
      )
      if (raw.platform !== undefined && !dryRun) await persistPlatformPin(setupContext)
      const skillLedgerPath = join(setupContext.platform.stateRoot, 'skill-hashes.json')
      const pkgRoot = getAssetsRoot()
      const workflowsDir = resolve(pkgRoot, 'workflows')
      const skillsBase =
        setupContext.hostId === 'codex'
          ? setupContext.platform.skillsDir
          : join(setupContext.nativeHome, 'skills')

      // Agent Teams env probe (non-blocking warn) — sister R20.11 acceptance e.
      await warnIfAgentTeamsMissing()

      // ── Step A: workflow SKILL.md scan ──────────────────────────────────────
      let entries: string[]
      try {
        entries = await readdir(workflowsDir)
      } catch {
        console.error(t('setup.workflows_not_found', { path: workflowsDir }))
        process.exit(1)
      }

      const { workflows: toInstall } = await scanWorkflowsWithSkill(workflowsDir, entries)

      if (toInstall.length === 0) {
        console.log(t('setup.nothing_to_install'))
        process.exit(2)
      }

      if (dryRun) {
        console.log(t('setup.dry_run.header', { count: toInstall.length, path: skillsBase }))
        for (const wf of toInstall) {
          const masterTag = wf.isMaster ? ' (master)' : ''
          console.log(`  ${wf.name}  →  ${join(skillsBase, wf.name)}${masterTag}`)
        }
        console.log(t('setup.dry_run.run_hint'))
        process.exit(0)
      }

      // ── Step B: install-base auto-glob chain (parallel) ─────────────────────
      // v3.9.7 — flow corrected per user UX feedback. First pass: default
      // (updateInstalled=false) — idempotent_check probes short-circuit
      // already-installed entries. AFTER summary prints, prompt user with
      // the concrete already-installed list so they can decide informed.
      // CLI flag `--update-installed` skips the prompt and forces from the
      // first pass (CI / scripted use).
      const reminder = resolveUpdateReminderRuntime({ args: ['--platform', setupContext.hostId] })
      if (reminder) {
        try {
          await mkdir(reminder.stateRoot, { recursive: true })
          if (raw.updateReminder === false) {
            // `--no-update-reminder` only turns the reminder off. The same
            // document carries the independent auto-update consent, so a full
            // overwrite would silently revoke it → read-modify-write that
            // keeps every key we do not own.
            const existing = readUpdateReminderPreferencesFile(reminder.preferencesPath)
            await writeFile(
              reminder.preferencesPath,
              JSON.stringify({ ...(existing.document ?? { schemaVersion: 1 }), enabled: false }),
              { encoding: 'utf8', flag: 'w' },
            )
          } else {
            // 'wx' → an existing file (which may carry an auto-update
            // consent) is left untouched.
            await writeFile(
              reminder.preferencesPath,
              JSON.stringify({ schemaVersion: 1, enabled: true }),
              { encoding: 'utf8', flag: 'wx' },
            )
          }
        } catch (error) {
          if (raw.updateReminder === false) throw error
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
            console.warn(
              `  [update-reminder] could not initialize preferences (${(error as Error).message})`,
            )
        }
      }
      const manifestPaths = await listBaseManifests(pkgRoot, raw.updateReminder !== false)
      const forceFirstPass = raw.updateInstalled === true
      // v4.13.0 live progress, 4.36.0 transient — see makeProgressPrinter.
      const progress = makeProgressPrinter()
      console.log(
        `\ninstalling ${manifestPaths.length} upstream components (MCP serialized, rest parallel)...`,
      )
      const b = await runStepBInstall(manifestPaths, {
        hostContext: setupContext,
        updateInstalled: forceFirstPass,
        system: raw.system === true,
        quiet: true,
        onProgress: progress.onProgress,
      })
      progress.done()
      if (forceFirstPass && b.failed.length > 0) {
        const probe = await makeIdempotentProbe(manifestPaths, setupContext)
        const failed: string[] = []
        for (const entry of b.failed) {
          const match = entry.match(/^([^:]+):\s*(.*)$/s)
          const name = (match?.[1] ?? entry).trim()
          let retained = false
          if (b.failureKeywords?.[name] === 'update-unsupported') {
            try {
              retained = await probe(name)
            } catch {}
          }
          if (retained) {
            b.keptExisting ??= []
            // Phase 85 — an `update-unsupported` refusal is a CONTRACT decision
            // (the existing source is not provably ours), not a transient
            // failure: re-running the same setup cannot change the outcome.
            b.keptExisting.push({
              name,
              reason: match?.[2]?.trim() ?? '',
              retryable: b.failureKeywords?.[name] !== 'update-unsupported',
            })
          } else failed.push(entry)
        }
        b.failed = failed
      }
      const stepBMs = (b.elapsedMs / 1000).toFixed(1)
      console.log(
        t('setup.step_b_complete', {
          installed: b.installed.length,
          already: b.alreadyInstalled.length,
          skipped: b.skipped.length,
          failed: b.failed.length,
          seconds: stepBMs,
        }),
      )
      printGrouped(b)

      // v3.9.7 — Post-summary force-update prompt. Shows concrete list of
      // already-installed third-party plugins so user can make informed
      // decision. MCP installers (mcpStdioAdd / mcpHttpAdd) ignore the
      // updateInstalled flag — existing mcpServers config is never
      // overwritten by force-update.
      // Phase 85 — the components the force pass upgraded with system scope.
      // The L4 rescue below must not offer them a second time.
      let forceInstalledNames: string[] = []
      if (
        !forceFirstPass &&
        !dryRun &&
        raw.nonInteractive !== true &&
        b.alreadyInstalled.length > 0
      ) {
        const isTty = process.stdin.isTTY === true && process.stdout.isTTY === true
        if (isTty) {
          const { confirm, isCancel } = await import('@clack/prompts')
          // 4.32.22 — the force-update exclusion set is derived from the
          // method-based bucket (componentTypes is method-bucketed since
          // 4.32.22): only mcp-stdio-add / mcp-http-add installers ignore the
          // updateInstalled flag. cc-plugin-shaped entries (e.g.
          // chrome-devtools-mcp) ARE force-updatable and are not excluded.
          const mcpExcluded = b.alreadyInstalled.filter((n) => b.componentTypes[n] === 'mcp-tool')
          const exclusionNote =
            mcpExcluded.length > 0
              ? ` (${mcpExcluded.length} MCP server(s) excluded — they ignore force-update: ${mcpExcluded.join(', ')})`
              : ''
          // Phase 85 — the force pass runs global npm tools with the official
          // `npm install -g` command, which is a system-scope write. Name them
          // in the consent prompt: the scope change is the point of the
          // question, so it has to be visible before it is granted. The list
          // is the components the force pass WILL touch — including a global
          // tool the first pass could not install (it was skipped for the very
          // same system-scope reason).
          const globalNpm = b.globalNpmComponents ?? []
          const systemNote =
            globalNpm.length > 0
              ? ` (${globalNpm.join(', ')} will be installed/upgraded in system scope via the official \`npm install -g\` command)`
              : ''
          const ans = await confirm({
            message: `Update ${b.alreadyInstalled.length} already-installed plugin(s) listed above?${exclusionNote}${systemNote}`,
            initialValue: false,
          })
          if (!isCancel(ans) && ans === true) {
            // Second pass: force-update path. runInstall sees
            // opts.updateInstalled=true → bypasses idempotent_check probe →
            // runs install command. MCP installers ignore the flag per design.
            // v4.15.1 — symmetric progress header (first pass has one; the
            // second pass previously started dumping [n/m] lines with no lead-in).
            console.log(`\nforce-updating ${b.alreadyInstalled.length} plugin(s)...`)
            const b2 = await runStepBInstall(manifestPaths, {
              hostContext: setupContext,
              updateInstalled: true,
              system: raw.system === true,
              // Phase 85 — the force pass upgrades global npm tools with the
              // official command (`npm install -g <pkg>`). The user already
              // confirmed this pass; the L4 gate does not apply to the official
              // npm upgrade path.
              forceSystemScope: true,
              quiet: true,
              onProgress: progress.onProgress,
            })
            progress.done()
            // Patch 4.10.1 Fix C — fail-soft reclassification (comet ensureOpenSpecCli):
            // a refresh that failed but whose component is still on disk is NOT a
            // failure — the prior version is retained. Move failed→keptExisting when
            // the idempotent_check probe still passes for a previously-installed comp.
            const probe = await makeIdempotentProbe(manifestPaths, setupContext)
            const reclass = await reclassifyForceUpdateFailures(b, b2, probe)
            b2.failed = reclass.failed
            b2.keptExisting = reclass.keptExisting
            const stepB2Ms = (b2.elapsedMs / 1000).toFixed(1)
            console.log(
              `\nForce-update pass complete: ${b2.installed.length} installed / ${b2.keptExisting.length} kept-existing / ${b2.alreadyInstalled.length} still-already-installed (MCP) / ${b2.skipped.length} skipped / ${b2.failed.length} failed [parallel ${stepB2Ms}s]`,
            )
            forceInstalledNames = b2.installed
            printGrouped(b2, '[force-update] ')
            if (b2.keptExisting.length > 0) {
              // Phase 85 — honest split. A refusal (unproven source / external
              // write footprint) is a CONTRACT decision: re-running setup cannot
              // change the outcome, so telling the user to retry is a lie.
              const blocked = b2.keptExisting.filter((entry) => entry.retryable === false)
              const retryable = b2.keptExisting.filter((entry) => entry.retryable !== false)
              if (retryable.length > 0) {
                console.warn(
                  `\n  ${retryable.length} plugin(s) kept their existing version — refresh failed but the prior install is still usable. Re-run \`harnessed setup\` later to retry the update.`,
                )
              }
              if (blocked.length > 0) {
                console.warn(
                  `\n  ${blocked.length} component(s) kept their existing version — harnessed refuses to replace them (existing source or write footprint not provably ours). Update them with their upstream tool: ${blocked.map((entry) => entry.name).join(', ')}`,
                )
              }
            }
            mergeStepBResults(b, b2)
          }
        }
      }

      // ── Step A (4.23.0: moved AFTER Step B — issue #3): the skill packs above
      // copy upstream skills into the same flat ~/.claude/skills namespace and were
      // observed clobbering shipped workflows (mattpocock research, gstack retro).
      // Installing the workflows LAST makes the engine the last writer; the end-of-run
      // integrity pass below is the backstop for later writers (auto-install).
      // 4.24.0 (intel gap G2 — Trellis/comet adapted): before overwriting an
      // existing skill dir whose content is not the pristine install-time
      // ledger state (or has no usable baseline — conservative), back it up
      // under ~/.claude/harnessed/backups/<ts>-step-a/. The engine still wins
      // the name (4.23.0 last-writer contract) — we preserve data, not refuse.
      // Whole surface is fail-soft: backup trouble never blocks Step A.
      let skillBackupApi: typeof import('./lib/skillBackup.js') | null = null
      let stepALedger: import('./lib/skillIntegrity.js').SkillHashLedger | null = null
      try {
        skillBackupApi = await import('./lib/skillBackup.js')
        const { readHashLedger } = await import('./lib/skillIntegrity.js')
        stepALedger = await readHashLedger(skillLedgerPath)
      } catch {
        skillBackupApi = null
      }
      let stepASession: string | null = null
      const stepABackups: { name: string; dir?: string; error?: string }[] = []

      let skillsInstalled = 0
      for (const wf of toInstall) {
        const src = join(workflowsDir, wf.relPath)
        const dst = join(skillsBase, wf.name)
        try {
          if (skillBackupApi) {
            try {
              const pristine = await skillBackupApi.skillContentMatchesLedger(
                wf.name,
                skillsBase,
                stepALedger,
              )
              if (pristine !== true) {
                stepASession ??= skillBackupApi.newBackupSessionDir(
                  'step-a',
                  getBackupRoot(setupContext),
                )
                const b = await skillBackupApi.backupSkillDir(wf.name, skillsBase, stepASession)
                if (b.ok) stepABackups.push({ name: wf.name, dir: b.dir })
                else if (b.code !== 'ENOENT') stepABackups.push({ name: wf.name, error: b.message })
                // ENOENT → fresh install, nothing on disk to preserve.
              }
            } catch {
              /* fail-soft — install proceeds without a backup */
            }
          }
          await (await import('./lib/workflowArtifacts.js')).copyWorkflowArtifacts(src, dst)
          skillsInstalled++
        } catch (e) {
          console.error(t('setup.copy_failed', { name: wf.name, message: (e as Error).message }))
          process.exit(1)
        }
      }
      if (stepABackups.length > 0) {
        console.warn(
          `\n  ${stepABackups.length} existing skill dir(s) were not the pristine installed state — backed up before overwriting:`,
        )
        for (const b of stepABackups) {
          console.warn(
            b.dir
              ? `    ${b.name} → ${b.dir}`
              : `    ⚠ ${b.name}: backup FAILED (${b.error}) — overwritten anyway (engine integrity first)`,
          )
        }
      }

      console.log(t('setup.step_a_complete', { count: skillsInstalled, path: skillsBase }))

      // ── Step A.5: Render `{{ capabilities.<name>.cmd }}` placeholders ───────
      // v3.4.1 hotfix — sub-workflow SKILL.md files contain Jinja-style template
      // refs that were never substituted at install time; end users saw literal
      // `{{ capabilities.gstack-review.cmd }}` strings in installed skills so
      // `/verify-paranoid` (and 20+ siblings) never invoked the real plugin cmd.
      // Resolver reads ~/.claude/plugins/installed_plugins.json + capabilities.yaml,
      // renders to namespaced form (`/gstack:review`) when plugin installed, OR
      // leaves bare cmd + emits warning when plugin missing. Non-blocking — any
      // unexpected error reduces to per-skill warn-and-continue (sister fallback
      // 铁律 1).
      const skillNames = toInstall.map((wf) => wf.name)
      // Phase 29 — resolve locale ONCE and thread it into the render loop so the
      // dest SKILL.md carries the locale-correct body. `--lang` is a global flag
      // pre-parsed in src/cli.ts (→ setLocale) BEFORE this action runs, so
      // getLocale() already reflects it; en → byte-identical to pre-29 behavior.
      let rendered: Awaited<ReturnType<typeof renderAllSkills>>
      try {
        rendered = await renderAllSkills(
          skillNames,
          skillsBase,
          workflowsDir,
          undefined,
          getLocale(),
          setupContext.hostId,
          setupContext,
        )
      } catch (err) {
        const message = `skill render failed: ${(err as Error).message}`
        setupFailures.push(message)
        rendered = { results: [], aggregatedWarnings: [message] }
      }
      const renderErrors = new Set(
        rendered.results.filter((result) => result.error).map((result) => result.error as string),
      )
      setupFailures.push(...renderErrors)
      // (Step A.5 render count suppressed — internal detail)
      if (rendered.aggregatedWarnings.length > 0) {
        console.warn(t('setup.step_a_render.warnings_header'))
        for (const w of rendered.aggregatedWarnings) {
          console.warn(`    - ${w}`)
        }
      }

      // 4.23.0 (T1) — pin the RENDERED state into the install-time hash ledger
      // (<stateRoot>/skill-hashes.json). The integrity audit's baseline is this
      // ledger, NOT the bundled source: render divergence (capability cmd +
      // locale substitutions) is legal; post-install divergence from the ledger
      // is not. recordSkillHashes is fail-soft (unwritable ledger → audit reads
      // 'stale' next run, never breaks setup).
      try {
        const { recordSkillHashes } = await import('./lib/skillIntegrity.js')
        await recordSkillHashes(skillNames, skillsBase, skillLedgerPath)
      } catch {
        /* advisory ledger — see above */
      }

      // ── Step A.6: Codex prompts; Claude legacy command cleanup ──────────────
      // Current Claude Code registers user skills directly in `/`, so generated
      // commands duplicate every workflow. Codex still requires prompts/ files.
      const commandsBase = join(
        setupContext.nativeHome,
        setupContext.hostId === 'codex' ? 'prompts' : 'commands',
      )
      let rolePrompts: Awaited<ReturnType<typeof loadRolePrompts>> = {}
      let commandHostRender: CommandRenderOptions | undefined
      const commandLocale = getLocale()
      if (setupContext.hostId === 'claude') {
        const cleanup = await removeLegacyClaudeCommands(commandsBase)
        for (const warning of cleanup.warnings) console.warn(`  [A.6] ${warning}`)
        if (cleanup.removed.length > 0) {
          console.log(`  removed ${cleanup.removed.length} legacy commands/<x>.md file(s)`)
        }
      } else {
        try {
          await mkdir(commandsBase, { recursive: true })
        } catch (e) {
          console.warn(
            `  [A.6] could not create ${commandsBase} — skipping commands/ generation (${(e as Error).message})`,
          )
        }
        let capabilitiesMap = {}
        try {
          capabilitiesMap = await loadCapabilities(workflowsDir)
        } catch (e) {
          console.warn(
            `  [A.6] capabilities.yaml unreadable — skipping commands/ generation (${(e as Error).message})`,
          )
        }
        rolePrompts = await loadRolePrompts(workflowsDir)
        const installedPlugins = readInstalledPlugins(undefined, setupContext)
        const installedUserSkills = readInstalledUserSkills(undefined, setupContext)
        commandHostRender = {
          host: toHostId(setupContext.hostId),
          table: await loadHostPrimitives({ workflowsDir, locale: 'en' }),
          descriptionTable:
            commandLocale === 'en'
              ? undefined
              : await loadHostPrimitives({ workflowsDir, locale: commandLocale }),
        }
        const cmdResult = await writeAllCommands(
          skillNames,
          commandsBase,
          rolePrompts,
          capabilitiesMap,
          installedPlugins,
          installedUserSkills,
          async (p, c) => writeFile(p, c, 'utf8'),
          undefined,
          undefined,
          commandHostRender,
        )
        const writtenCount = cmdResult.results.filter((r) => r.written).length
        const skippedCount = cmdResult.results.filter((r) => !r.written && r.warning).length
        const commandWarnings = new Set<string>()
        for (const result of cmdResult.results) {
          if (!result.warning) continue
          commandWarnings.add(result.warning)
          if (isCommandFailureWarning(result.warning)) setupFailures.push(result.warning)
        }
        for (const warning of cmdResult.warnings ?? []) {
          if (!isDuplicateCommandFailureSummary(warning)) commandWarnings.add(warning)
        }
        for (const warning of commandWarnings) {
          console.warn(t('setup.command_warning', { message: warning }))
        }
        if (writtenCount > 0 || skippedCount > 0) {
          console.log(
            `  generated ${writtenCount} commands/<x>.md file(s) (${skippedCount} skipped)`,
          )
        }
      }

      // ── Step A.7: <CODEX_HOME>/agents/harnessed-<sub>.toml (v16.0 Phase 66) ─
      // codex-only. A `commands/<x>.md` is what the USER types; an agent role is
      // what the MODEL names in `spawn_agent(agent_type: …)` — codex discovers
      // them by scanning `<CODEX_HOME>/agents/` (no config.toml write, ADR 0041).
      // Host render is mandatory here: the role body is what a codex sub-agent
      // reads, so `{{ host.* }}` must resolve on the CODEX column, never claude's.
      // Locale follows the registry that was loaded above (`getLocale()`), unlike
      // the commands pass, whose English body template has no localized sibling.
      // Dynamic imports mirror l4-rescue / optional-offer — setup tests that
      // factory-mock this module's static imports need no new mock exports.
      if (setupContext.hostId === 'codex' && commandHostRender) {
        try {
          const [agentRoles, { renderRolePromptsForHost }] = await Promise.all([
            import('../installers/lib/codexAgentRoles.js'),
            import('./lib/rolePromptHostRender.js'),
          ])
          // `description` is the one field renderRolePromptsForHost holds back
          // (raw yaml frontmatter on the commands surface). In an agent role it
          // is prose codex reads, so it gets the same locale-matched second-table
          // treatment generateCommands gives `prompt.description`.
          const descTable = commandHostRender.descriptionTable ?? commandHostRender.table
          const roles = agentRoles.buildCodexAgentRoles(
            await renderRolePromptsForHost(rolePrompts, {
              workflowsDir,
              host: 'codex',
              locale: commandLocale,
            }),
            skillNames,
            {
              renderDescription: (body) =>
                renderHostPrimitives(body, { host: 'codex', table: descTable }),
            },
          )
          const r = await agentRoles.writeCodexAgentRoles(
            agentRoles.codexAgentsDir(setupContext.nativeHome),
            roles,
          )
          if (r.written.length > 0 || r.skipped.length > 0) {
            console.log(
              `  generated ${r.written.length} codex agent role(s) in agents/ (${r.skipped.length} skipped)`,
            )
          }
          for (const s of r.skipped) console.warn(`    - ${s.path}: ${s.reason}`)
        } catch (e) {
          // Advisory surface: codex still runs every workflow through the
          // generated prompts/ commands without these roles.
          console.warn(`  [A.7] codex agent roles skipped (${(e as Error).message})`)
        }
      }

      // ── Step C: Agent Teams auto-enable ────────────────────────────────
      const agentTeamsResult = await enableAgentTeamsInSettings(setupContext)
      if (agentTeamsResult?.status === 'warn') {
        console.warn(t('setup.step_c.skipped', { message: agentTeamsResult.message }))
        if (!isAdvisorySettingsWarning(agentTeamsResult.message)) {
          setupFailures.push(agentTeamsResult.message)
        }
      }
      const userLangResult = await enableUserLangInSettings(raw.userLang, setupContext)
      if (userLangResult?.status === 'warn') {
        console.warn(t('setup.step_d.skipped', { message: userLangResult.message }))
        if (!isAdvisorySettingsWarning(userLangResult.message)) {
          setupFailures.push(userLangResult.message)
        }
      }

      // Phase 85 — a component the force pass already upgraded in system scope
      // has nothing left to repair: drop its first-pass skip/failure so the L4
      // rescue does not ask the same question twice.
      if (forceInstalledNames.length > 0) {
        const upgraded = new Set(forceInstalledNames)
        b.skipped = b.skipped.filter((entry) => !upgraded.has(entry.name))
        b.failed = b.failed.filter((failure) => {
          const name = failure.split(': ', 1)[0] ?? failure
          return !upgraded.has(name)
        })
      }

      // L4 rescue: repair explicit level-gate skips and verified broken global
      // CLI binaries. The latter is restricted inside l4-rescue to reviewed
      // tools manifests with an effective L4 npm-cli declaration.
      let pendingNonInteractiveL4Repair = false
      const hasL4RepairCandidate =
        b.skipped.some((s) => s.reason === 'level-flag-missing') ||
        b.failed.some((failure) => {
          const name = failure.split(': ', 1)[0] ?? failure
          return (
            b.failureKeywords?.[name] === 'verify-failed' && b.componentTypes[name] === 'cli-binary'
          )
        })
      if (!dryRun && hasL4RepairCandidate) {
        const isTty = process.stdin.isTTY === true && process.stdout.isTTY === true
        const interactive = isTty && raw.nonInteractive !== true
        const { runL4Rescue } = await import('./lib/l4-rescue.js')
        const rescue = await runL4Rescue(
          manifestPaths,
          {
            skipped: b.skipped,
            failed: b.failed,
            failureKeywords: b.failureKeywords,
            componentTypes: b.componentTypes,
          },
          setupContext,
          { interactive },
        )
        pendingNonInteractiveL4Repair = !interactive && (rescue.pending?.length ?? 0) > 0
        if (interactive) {
          const repairCandidates = new Set(rescue.repairCandidates ?? [])
          const resolved = new Set([
            ...rescue.installed,
            ...rescue.failed.map((failure) => failure.name),
          ])
          b.failed = b.failed.filter((failure) => {
            const name = failure.split(': ', 1)[0] ?? failure
            return !resolved.has(name)
          })
          b.installed.push(...rescue.installed)
          for (const failure of rescue.failed) {
            const detail = `${failure.name}: ${failure.reason}`
            b.failed.push(detail)
            console.error(`  [L4 rescue] ${detail}`)
          }
          b.skipped = b.skipped.filter(
            (skip) =>
              skip.reason !== 'level-flag-missing' ||
              (!resolved.has(skip.name) && !repairCandidates.has(skip.name)),
          )
        }
      }

      if (
        raw.system !== true &&
        (pendingNonInteractiveL4Repair ||
          b.skipped.some(
            (skip) =>
              skip.reason === 'level-flag-missing' || skip.reason.startsWith('L4 system-scope'),
          ))
      ) {
        console.warn(
          '\nL4 system-wide installs remain skipped or need repair. Run: harnessed setup --system --non-interactive --update-installed',
        )
      }

      // v4.18.0 — optional-tier offer (manifests/optional/: codegraph / ecc /
      // chrome-devtools-mcp / perturn-inject; 4.32.22 final
      // — ecc stays optional as BONUS TIER with an informed offer note, and
      // chrome-devtools-mcp is the either/or fallback for non-ecc users).
      // Phase 18 D2 keeps optional/ out of Step B's auto-glob
      // (opt-in locked); pre-4.18.0 setup gave the tier NO surface at all — it
      // was only reachable by users who already knew `harnessed install <name>`.
      // Interactive → per-component confirm (default No); non-TTY → one advisory
      // line. Dynamic import mirrors l4-rescue (setup-tests mock-factory safety).
      let optionalFailed = 0
      if (!dryRun) {
        const optIsTty = process.stdin.isTTY === true && process.stdout.isTTY === true
        const { runOptionalOffer } = await import('./lib/optional-offer.js')
        const optional = await runOptionalOffer(
          resolve(pkgRoot, 'manifests', 'optional'),
          {
            interactive: optIsTty && raw.nonInteractive !== true,
            trustCodexHooks: raw.trustCodexHooks === true,
          },
          setupContext,
        )
        optionalFailed = optional.failed.length
        for (const failure of optional.failed) {
          console.error(`  [optional] ${failure.name}: ${failure.reason}`)
        }
      }

      // v4.15.1 — honest failure trailer: a long grouped table scrolls the
      // failed rows away; restate the count + retry path right before the
      // "setup complete" line so a failed setup never reads as fully green.
      // Lock contention is NOT a broken install: the component was never
      // touched, the shared ownership lock was just busy. Re-running finishes
      // it, so it must not count toward the fatal failures.
      const lockContentionFailures = b.failed.filter(
        (failure) =>
          b.failureKeywords?.[failure.split(': ', 1)[0] ?? failure] === 'lock-contention',
      )
      const fatalBaseFailures = b.failed.length - lockContentionFailures.length
      const failedCount = fatalBaseFailures + optionalFailed + setupFailures.length
      if (failedCount > 0) {
        console.error(
          `\n${failedCount} component(s) failed — see the notes above; re-run \`harnessed setup\` to retry, or run \`harnessed doctor\` for environment diagnostics.`,
        )
      }
      if (lockContentionFailures.length > 0) {
        console.warn(
          `\n${lockContentionFailures.length} component(s) hit install lock contention — re-run \`harnessed setup\` to finish them.`,
        )
      }
      const configured =
        b.installed.length + b.alreadyInstalled.length + (b.keptExisting?.length ?? 0)
      if (failedCount > 0) {
        console.error(
          `setup incomplete - ${skillsInstalled} workflow(s) installed; ${configured} base component(s) configured; ${failedCount} component(s) failed (${fatalBaseFailures} base, ${optionalFailed} optional, ${setupFailures.length} setup).`,
        )
      } else if (lockContentionFailures.length > 0) {
        // Retryable, not fatal — the components were never touched, so the
        // setup is unfinished but a plain re-run completes it.
        console.warn(
          `setup finished with ${lockContentionFailures.length} component(s) awaiting a re-run — ${configured} base component(s) configured.`,
        )
      } else {
        console.log(
          t('setup.complete', {
            skills: skillsInstalled,
            manifests: configured,
          }),
        )
      }
      if (configured > 0) {
        // v4.14.0 — hint follows the active platform ("/mcp in Claude Code" is
        // meaningless on codex; there the check is `codex mcp list`).
        console.log(t(setupContext.hostId === 'codex' ? 'setup.mcp_hint_codex' : 'setup.mcp_hint'))
      }

      // 4.32.22 — search-MCP API-key tail hint: tavily/exa installed but their
      // key (TAVILY_API_KEY / EXA_API_KEY) resolvable from no source → one line
      // per missing key. Fail-soft: any probe error must never break setup.
      try {
        const { searchMcpKeyHintLines } = await import('./lib/search-mcp-keys.js')
        for (const line of await searchMcpKeyHintLines(setupContext)) console.warn(line)
      } catch {
        /* advisory only */
      }

      // ── Phase v2.0-2.3 W1.1: Pure bundled distribution highlight (D-01) ───
      // workflows live in <packageRoot>/workflows/ — share-only readonly,
      // NOT user-dir override (~/.harnessed/ NOT used per D-01 LOCKED).
      console.log(t('setup.bundled_summary'))
      console.log(t('setup.bundled_location'))
      // v3.8.0 P3 — advisory doctor hint (NO auto-invoke to avoid CLI subprocess
      // complexity + scope creep; user opts in by running `harnessed doctor`).
      console.log(t('setup.doctor_hint'))

      // 4.32.4 — cross-channel install warning: both flows (npm + binary
      // installer's auto-setup) converge here, so this is the one place that
      // catches "installed via the other channel too" in both directions.
      const { detectInstallChannels, dualChannelLines } = await import(
        './lib/check-install-channels.js'
      )
      const channels = detectInstallChannels()
      if (channels.both) {
        console.log('')
        for (const line of dualChannelLines(channels)) console.log(line)
      }

      // v3.9.0 P4 — auto-install missing third-party plugins (default opt-in,
      // confirm prompt per plugin). Skips on --non-interactive, --no-auto-install,
      // dry-run path (no side effects per Phase 1 dry-run contract), or non-TTY
      // stdin (CI / piped invocation — can't prompt anyway, fall back to advisory).
      if (!dryRun) {
        const isTty = process.stdin.isTTY === true && process.stdout.isTTY === true
        const { runAutoInstall } = await import('./lib/auto-install.js')
        await runAutoInstall(
          {
            nonInteractive: raw.nonInteractive === true || !isTty,
            autoInstall: raw.autoInstall !== false, // commander default = true; --no-auto-install flips
          },
          setupContext,
        )
      }

      // ── 4.23.0 (issue #3): end-of-run skill integrity audit + SELF-HEAL ─────
      // Runs LAST (after Step B / force-update / L4 / optional / auto-install —
      // every path that can invoke an external skill writer). Baseline = the
      // install-time hash ledger written after Step A.5 above (four bad states:
      // foreign = marker gone = pack clobber; tampered = marker kept, hash
      // diverged; stale = old version / no ledger record; missing). Every bad
      // entry is re-installed from the bundle + re-rendered + re-pinned, with
      // the likely culprit pack (foreign only) named via manifests'
      // installs_skills declarations.
      // Wholly fail-soft: degraded envs (tests, partial installs) audit to [].
      try {
        const {
          attachCulprits,
          auditInstalledSkills,
          buildCulpritIndex,
          integrityReportLines,
          recordSkillHashes,
          readHashLedger,
        } = await import('./lib/skillIntegrity.js')
        const audit = attachCulprits(
          await auditInstalledSkills(toInstall, skillsBase, workflowsDir, {
            ledger: await readHashLedger(skillLedgerPath),
          }),
          await buildCulpritIndex(manifestPaths),
        )
        const bad = audit.filter((e) => e.status !== 'ok')
        if (bad.length > 0) {
          for (const line of integrityReportLines(audit)) console.warn(line)
          let healed = 0
          const healedNames: string[] = []
          // 4.24.0 (intel gap G1 — Trellis backup-before-overwrite): the content
          // being healed away may be a pack's ONLY copy of that skill, or a user
          // edit. Back it up before restoring the engine version. Backup failure
          // warns but never blocks the heal (engine integrity outranks it).
          let healSession: string | null = null
          let healBackedUp = false
          for (const e of bad) {
            const wf = toInstall.find((w) => w.name === e.name)
            if (!wf) continue
            try {
              try {
                const skb = await import('./lib/skillBackup.js')
                healSession ??= skb.newBackupSessionDir('skill-heal', getBackupRoot(setupContext))
                const b = await skb.backupSkillDir(e.name, skillsBase, healSession)
                if (b.ok) healBackedUp = true
                else if (b.code !== 'ENOENT') {
                  console.warn(
                    `    ⚠ backup of '${e.name}' FAILED (${b.message}) — healing anyway (engine integrity first)`,
                  )
                }
                // ENOENT ('missing' entries): nothing on disk, nothing to back up.
              } catch {
                /* fail-soft */
              }
              await (await import('./lib/workflowArtifacts.js')).copyWorkflowArtifacts(
                join(workflowsDir, wf.relPath),
                join(skillsBase, wf.name),
              )
              healed++
              healedNames.push(e.name)
            } catch {
              console.warn(`    ✗ could not restore '${e.name}' — re-run \`harnessed setup\``)
            }
          }
          if (healed > 0) {
            try {
              await renderAllSkills(
                healedNames,
                skillsBase,
                workflowsDir,
                undefined,
                getLocale(),
                setupContext.hostId,
                setupContext,
              )
            } catch {
              /* render is best-effort during heal; the copy already restored the engine */
            }
            // Re-pin the healed rendered state so the next audit reads 'ok'.
            await recordSkillHashes(healedNames, skillsBase, skillLedgerPath)
            console.warn(
              `  ✓ restored ${healed} harnessed workflow skill(s) from the bundle (packs keep their other skills; the colliding name belongs to the engine)${
                healBackedUp && healSession ? ` — replaced content backed up to ${healSession}` : ''
              }`,
            )
          }
        }
      } catch {
        /* integrity audit is advisory + self-healing — never fails setup */
      }

      // ── 4.23.0 (T7): explicit GateGuard conflict surface at setup end ───────
      // Dogfood: after a full reinstall the 4.22.x guard-conflict work was
      // invisible — auto-install only lists warn checks WITH install_commands.
      // Print the check verbatim here; the message/fix are variant-aware (T8:
      // env-capable ecc → `harnessed exempt-gateguard`; legacy ecc → upgrade
      // advice; exempted/inactive → pass, silent).
      try {
        const { checkGuardConflict } = await import('./lib/check-guard-conflict.js')
        const guard = await checkGuardConflict()
        if (guard.status === 'warn') {
          console.warn(`\n⚠ ${guard.name} — ${guard.message}`)
          if (guard.fix) console.warn(`    fix: ${guard.fix}`)
        }
      } catch {
        /* advisory only */
      }
      process.exit(failedCount > 0 ? 1 : 0)
    })
}
