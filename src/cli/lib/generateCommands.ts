// Generate ~/.claude/commands/<x>.md from workflows/role-prompts.yaml.
//
// SCHEMA EVOLUTION:
//   v3.4.3 — dual-path body (SlashCommand "Preferred path" + Task-spawn fallback).
//   v3.4.4 — single-path body that piped to `harnessed run <name>` (SDK spawn).
//   v4.0   — orchestration-brain bodies (3 types: INTERACTIVE / ORCHESTRATOR /
//     EXECUTION). Bodies tell the CC main session to drive CC-native subagent
//     spawns via `harnessed gates` + `harnessed prompt` + `harnessed checkpoint`,
//     and explicitly NOT to pipe to `harnessed run` (which is now CI/headless).
//   v4.1   — `harnessed prompt` injects tools_available + disciplines_applied
//     from the yaml SoT; ORCHESTRATOR bodies recurse on `is_master` fired subs.
//
// MARKER-BASED OVERWRITE:
//   Each generated file emits a `<!-- harnessed-generated:vX.Y.Z -->` trailing
//   marker. `writeAllCommands` overwrites files carrying that marker OR the
//   legacy v3.4.3 dual-path signature; truly user-authored files (with neither)
//   are preserved with a warning, so `harnessed setup` re-renders its own files
//   in place without clobbering customs.
//
// Karpathy simplicity: pure functions, single yaml load, no new deps.

import { existsSync, readFileSync as nodeReadFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { getAssetsRoot } from '../../platform/assetsRoot.js'
import {
  claudeDescriptor,
  codexDescriptor,
  detectPlatform,
  getSkillsDir,
} from '../../platform/platform.js'
import type { RolePrompt } from '../../workflow/rolePrompts.js'
import type { CapabilityMap } from './capabilityResolver.js'
import {
  type HostId,
  type HostPrimitiveTable,
  type RenderHostPrimitivesOptions,
  renderHostPrimitives,
  toHostId,
} from './hostPrimitives.js'
import { shouldOverwriteFile } from './legacyCommandCleanup.js'

export { shouldOverwriteFile } from './legacyCommandCleanup.js'

/** Single generated command file (filename + content). */
export interface GeneratedCommand {
  /** Bare filename — e.g. `verify-paranoid.md`. Caller joins with commands dir. */
  filename: string
  /** Full file content (frontmatter + body) ready to write. */
  content: string
}

/** Outcome per attempted write — skip when user's commands/ file already exists. */
export interface CommandWriteResult {
  /** Slash name (e.g. `verify-paranoid`). */
  name: string
  /** Absolute path the file would be / was written to. */
  path: string
  /** True = wrote new file; false = skipped because user file already existed. */
  written: boolean
  /** Warning text when skipped or when role-prompt missing for the workflow. */
  warning?: string
}

/** v4.0 — INTERACTIVE: pure clarification requiring user dialogue. Headless
 *  subagents cannot ask the user questions (brainstorming degenerates into
 *  self-Q&A), so these run entirely in the main CC session. Per user CLAUDE.md
 *  铁律: "澄清必须在主 session 完成后再下放". */
const INTERACTIVE_COMMANDS = new Set([
  'discuss',
  'discuss-strategic',
  'discuss-phase',
  'discuss-subtask',
  'task-clarify',
])

/** v4.0 — ORCHESTRATOR: master stages that gate-eval which subs fire, then
 *  drive CC-native subagent spawns (NOT harnessed-run SDK spawn). `auto` also
 *  runs interactive discuss inline first. */
const ORCHESTRATOR_COMMANDS = new Set(['auto', 'plan', 'task', 'verify', 'ship'])

const MARKER = `<!-- harnessed-generated:v3.4.4 -->`

// ─────────────────────────────────────────────────────────────────────────────
// v16.0 Phase 65 batch D — host primitives on the S2 (generated command) surface.
//
// The bodies below are SYNTHESISED here, so until Phase 65 they were pure Claude
// Code idiom: they told the reader to spawn a "CC-native Task / Agent tool", to
// call `AskUserQuestion`, and — worst — to read `~/.claude/rules/agent-teams.md`
// and open `~/.claude/skills/<name>/SKILL.md`, neither of which exists on codex.
//
// Same mechanism as the S1 (SKILL.md) surface: the body names the primitive
// abstractly with `{{ host.<primitive>[.<variant>] }}` and
// workflows/host-primitives.yaml supplies the word the active harness uses. The
// `claude` column is the verbatim pre-Phase-65 wording, so the claude artifact is
// byte-identical — pinned by tests/cli/generateCommandsGolden.test.ts.
//
// Two things deliberately do NOT go through the table:
//   - the skills dir (see `skillsDirProse`) — a PATH is structure, not wording,
//     so it is derived from the platform descriptor.
//   - `<name>` inside the two `harnessed_run_warning_note.command_*` cells — this
//     generator runs in TypeScript with the workflow name in hand, so it
//     substitutes the name itself (see `runWarning`). The sister SKILL surface
//     cannot: renderHostPrimitives is a plain table splice with no template
//     context, which is why the SKILL side had to split those sentences into a
//     literal prefix + a `*_tail` variant.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Render options for ONE generated command file.
 *
 * Extends {@link RenderHostPrimitivesOptions} (so every pre-existing caller that
 * passes a bare `{host, table}` still type-checks) with the one thing this
 * surface needs on top: a SECOND table for `prompt.description`.
 *
 * Why two tables. The command BODY is an English template literal, so it renders
 * off the `en` table — the zh sibling would splice e.g. `Task / Agent 工具` into
 * an English sentence. `prompt.description` is the one field that comes from the
 * LOCALIZED `role-prompts.<locale>.yaml`, so it must render off the table of that
 * same locale or a zh install would get the English codex gloss ("a multi-agent
 * formation (repeated `spawn_agent`)") inside a Chinese sentence. Omitted →
 * `table`, i.e. the single-table behaviour every existing caller already had.
 */
export interface CommandRenderOptions extends RenderHostPrimitivesOptions {
  /** Locale-matched table for `prompt.description` only. Defaults to `table`. */
  descriptionTable?: HostPrimitiveTable
}

/** Host-specific inputs one command body needs. Resolved ONCE per call. */
export interface CommandHostContext {
  /** Placeholder render options — host column + already-loaded table. */
  render: RenderHostPrimitivesOptions
  /** Same host, but the locale-matched table — `prompt.description` only. */
  descriptionRender: RenderHostPrimitivesOptions
  /** `~`-relative skills dir prose for the host (e.g. `~/.claude/skills`). */
  skillsDir: string
}

/** Packaged en table, read once and cached for the back-compat call path. */
let packagedEnTableCache: HostPrimitiveTable | undefined

/**
 * The `host-primitives.yaml` BASE (en) table from the packaged assets.
 *
 * Always the base file, never a locale sibling: this surface's body template is
 * English by construction (only `prompt.description` is localized, and it comes
 * from role-prompts.yaml). The zh sibling localizes e.g. `spawn_subagent.plural`
 * to `Task / Agent 工具`, which would splice Chinese into an English sentence.
 */
function packagedEnTable(): HostPrimitiveTable {
  if (packagedEnTableCache) return packagedEnTableCache
  const path = join(getAssetsRoot(), 'workflows', 'host-primitives.yaml')
  const doc = parseYaml(nodeReadFileSync(path, 'utf8')) as {
    primitives?: HostPrimitiveTable
  } | null
  packagedEnTableCache = doc?.primitives ?? {}
  return packagedEnTableCache
}

/**
 * `~`-relative skills dir for `host`, as BODY PROSE (forward slashes).
 *
 * Production path: setup.ts renders for the ACTIVE platform (it applies
 * `--platform` before anything resolves), so this is `getSkillsDir()` — the
 * descriptor-derived value that already honours the platform pin. When a caller
 * renders for a host OTHER than the detected one (the codex sanity check running
 * on a claude machine), fall back to that host's own descriptor so the artifact
 * never names the wrong tree.
 *
 * Tildified because the reader — not a resolver — consumes this: the artifact
 * must read `~/.claude/skills/...` on every machine, which is also what keeps the
 * byte golden reproducible off this developer's homedir.
 */
function skillsDirProse(host: HostId): string {
  const home = homedir()
  const abs =
    toHostId(detectPlatform().id) === host
      ? getSkillsDir()
      : host === 'codex'
        ? codexDescriptor(home).skillsDir
        : claudeDescriptor(home).skillsDir
  const posix = abs.replace(/\\/g, '/')
  const homePosix = home.replace(/\\/g, '/').replace(/\/+$/, '')
  return posix.startsWith(`${homePosix}/`) ? `~${posix.slice(homePosix.length)}` : posix
}

/** Resolve the host context, defaulting to (claude, packaged en table) so the
 *  pre-Phase-65 five-arg call still produces the exact claude bytes. */
function resolveHostContext(render?: CommandRenderOptions): CommandHostContext {
  const r = render ?? { host: 'claude', table: packagedEnTable() }
  // `descriptionTable` omitted -> same table as the body, which is exactly the
  // single-table behaviour every pre-Phase-65 caller already had.
  const descriptionRender: RenderHostPrimitivesOptions = render?.descriptionTable
    ? { host: r.host, table: render.descriptionTable }
    : { host: r.host, table: r.table }
  return { render: r, descriptionRender, skillsDir: skillsDirProse(r.host) }
}

/** Render ONE `{{ host.<key> }}` for this host. Throws on an unknown key /
 *  variant / missing host column (hostPrimitives.ts is strict by design);
 *  `writeAllCommands` turns that into a per-command warning. */
function hostText(ctx: CommandHostContext, key: string): string {
  return renderHostPrimitives(`{{ host.${key} }}`, ctx.render)
}

/** The `harnessed run` warning sentence with `<name>` resolved to the real
 *  workflow name — the substitution the SKILL surface cannot do (see the block
 *  comment above). */
function runWarning(ctx: CommandHostContext, name: string, variant: string): string {
  return hostText(ctx, `harnessed_run_warning_note.${variant}`).replaceAll('<name>', name)
}

/** v4.0.1 — language directive for the CC main session's own narration +
 *  clarification dialogue. The `language` discipline says output follows
 *  env.HARNESSED_USER_LANG (set by `harnessed setup`). Spawned subagents get
 *  this via `harnessed prompt`; the main session reading this command file needs
 *  it stated here. */
const LANG_DIRECTIVE = `> **Language**: respond to the user in the language set by \`env.HARNESSED_USER_LANG\` (e.g. \`zh-Hans\` → 简体中文, \`en\` → English). If unset, mirror the user's input language. Keep code / commands / identifiers / error messages / URLs verbatim.`

/** Shared spawn-loop snippet (v4.0) — how CC executes ONE sub via native spawn
 *  with prompt from `harnessed prompt`, harnessed's own completion gate,
 *  NEEDS_CLARIFICATION round-trip, and checkpoint. Reused by ORCHESTRATOR
 *  (per-sub) + EXECUTION.
 *
 *  4.36.0 (ADR 0039, supersedes ADR 0036) — the completion guarantee was
 *  internalized in 4.35.0 (`checkpoint complete` verifies artifacts + the TDD
 *  boundary + the verbatim promise; `checkpoint fail` emits BUDGET-EXHAUSTED /
 *  NO-PROGRESS / BREAK-LOOP). The upstream `/ralph-loop` plugin and the native
 *  `/goal` fallback are both gone from the instruction surface: the two flags
 *  they supplied (`--max-iterations` / `--completion-promise`) are now the three
 *  stop reasons the ledger prints, on a path with no availability question. */
function spawnLoopSteps(indent: string): string[] {
  const i = indent
  return [
    `${i}a. Bash: \`harnessed prompt <sub> --task "<spec>" --json\` → parse \`{prompt, max_iterations, model, result_file}\`.`,
    `${i}b. Spawn a {{ host.native }} subagent ({{ host.spawn_subagent }}) with that \`prompt\` and \`model\`. The sub writes its own final result into \`result_file\` — the path that prompt names — so the FILE is the completion signal: do NOT wait for the sub's chat message, because a background or re-parented agent's message may never arrive. Then drive delivery with harnessed's own completion gate:`,
    `${i}   - the gate is \`harnessed checkpoint complete <sub> --result-file <result_file> --wait 60\` — one call waits at most 60 seconds, so run the SAME command again when the sub needs longer; it is fail-closed on the declared artifacts, the TDD boundary, and the verbatim \`<promise>COMPLETE</promise>\`.`,
    `${i}   - if it blocks, run \`harnessed checkpoint fail <sub> --failing-tests <n>\` to record the attempt; it prints BUDGET-EXHAUSTED / NO-PROGRESS / BREAK-LOOP when a stop condition is reached.`,
    `${i}   - respawn ONLY while none of those three has fired. Any one of them means stop: re-scope the subtask, fix the blocker, or escalate to the user. Never respawn past a stop directive.`,
    `${i}c. If the sub's output contains \`STATUS: NEEDS_CLARIFICATION\` + a question list (read it from \`result_file\` — the chat message may never arrive): STOP. Use {{ host.ask_user }} to relay those exact questions to the user. Append the user's answers to the spec, then re-spawn the same sub. (This is the round-trip headless spawn cannot do.)`,
    `${i}d. When \`result_file\` carries the completion marker: Bash \`harnessed checkpoint complete <sub> --result-file <result_file> --wait 60 --summary "<one-line>"\`. A \`result-wait-timeout\` exit means the sub has not signalled YET — run the same command again; any other non-zero exit means the sub is NOT done.`,
  ]
}

/** INTERACTIVE body — main-session clarification, never spawn. */
function buildInteractiveBody(name: string, prompt: RolePrompt): string {
  return [
    `# /${name}`,
    ``,
    prompt.description,
    ``,
    LANG_DIRECTIVE,
    ``,
    `## How to run (interactive — in THIS session)`,
    ``,
    `Clarification requires real user dialogue. Spawned subagents cannot ask the user questions, so run this stage directly in this session — do NOT spawn it.`,
    ``,
    // v4.21.0 (KidsTetris dogfood) — bootstrap step + GSD-standard phase-dir
    // convention: the loose \`.planning/\` wording let agents invent their own
    // layout (phase-0-discuss/ etc.) on fresh projects with no ROADMAP.
    `0. New-project bootstrap — if \`.planning/ROADMAP.md\` does not exist: invoke \`/gsd-new-project\` when available; otherwise create a minimal \`ROADMAP.md\` (one table row per phase), \`STATE.md\` (digest, <100 lines), and \`REQUIREMENTS.md\` (numbered acceptance criteria) before continuing.`,
    `1. Evaluate the clarification criteria for "$ARGUMENTS":`,
    `   - Strategic layer: evaluate each gate independently. Run gstack \`/office-hours\` for a new project, milestone, or feature; run \`/plan-ceo-review\` for a new project or major release. An explicit request overrides only the named gate; a mention is not a request. Run both only when both fire.`,
    `   - Phase layer: ≥2 open implementation decisions / unclear cross-phase API contract → run GSD \`/gsd-discuss-phase\``,
    `   - Subtask layer: ≥2 distinct approaches / core algorithm / API contract design / high error cost → run superpowers brainstorming`,
    `2. For each layer that fires, hold the dialogue with the user (use {{ host.ask_user }} for option-style decisions). Lock every open decision.`,
    `3. Skip layers that don't fire — state which were skipped and why (transparent skip).`,
    `4. Persist locked decisions to \`.planning/phases/<NN>-<slug>/\` via planning-with-files (\`findings.md\` / \`task_plan.md\`; NN = two-digit, one above the highest existing phase dir; slug = kebab-case short name).`,
    ``,
    `Output: a locked spec the execution stages can consume without further user input. Then run \`/plan\` → \`/task\` → \`/verify\` with that spec.`,
    ``,
    `## Notes`,
    ``,
    `- Generated by \`harnessed setup\`. Re-run after a harnessed upgrade to refresh.`,
    ``,
    MARKER,
    ``,
  ].join('\n')
}

/** ORCHESTRATOR body (v4.0; v5.0 state-machine sequence) — gate-eval via
 *  `harnessed gates`, seed the sub-progress ledger via `checkpoint start --plan`,
 *  then drive CC-native subagent spawns per fired sub (or escalate to Agent
 *  Teams), checkpointing each outcome (complete on success / fail on error).
 *
 *  v5.0 Spec 1 (STATE-MACHINE-CORE-DESIGN.md §2/§4, D3) — the body deterministically
 *  emits the orchestration sequence so the main CC session drives the state machine
 *  by following the file, not from memory:
 *    1. `harnessed gates <master> --task` → plan JSON (SoT, no spawn)
 *    2. `harnessed checkpoint start <master> --plan '<gates-json>'` → seed ledger
 *    3. per fired sub: `harnessed prompt` → spawn → `checkpoint complete` (evidence
 *       guard auto-runs) on success / `checkpoint fail` on failure
 *    4. is_master fired subs RECURSE (`harnessed gates <sub>`) instead of spawning
 *    5. `harnessed status --recover` to re-orient after compaction. */
function buildOrchestratorBody(name: string, prompt: RolePrompt, ctx: CommandHostContext): string {
  const autoDiscussStep =
    name === 'auto'
      ? [
          `1. FIRST run the discuss stage interactively in THIS session (spawned subagents cannot ask the user questions). Evaluate strategic / phase / subtask clarification criteria for "$ARGUMENTS"; for each that fires, dialogue with the user ({{ host.ask_user }}) and lock decisions; transparent-skip the rest. Produce a locked spec.`,
        ]
      : [
          `1. If the clarification criteria fire for "$ARGUMENTS" (≥2 approaches / core algorithm / API contract / high error cost), clarify interactively in THIS session first ({{ host.ask_user }}) and lock decisions. Otherwise transparent-skip. Produce a locked spec.`,
        ]
  // v5.0 — the deterministic state-machine spawn loop for ONE leaf sub: prompt →
  // spawn → completion gate → NEEDS_CLARIFICATION round-trip → checkpoint complete
  // (on COMPLETE) OR checkpoint fail (on unrecoverable failure). Steps a-c are the
  // shared `spawnLoopSteps` (indented 5sp); the leaf variant overrides step d with
  // the evidence-guard (fail-CLOSED) detail and appends step e (checkpoint fail +
  // the three stop reasons) — both absent from the simpler EXECUTION body.
  const leafIndent = '     '
  // spawnLoopSteps emits steps a-d as 7 lines (b spans 4: the `b.` line + the 3
  // completion-gate bullets); the first 6 are a + b(×4) + c, which the leaf
  // reuses verbatim.
  const leafSpawnLoop = [
    ...spawnLoopSteps(leafIndent).slice(0, 6),
    `${leafIndent}d. When \`result_file\` carries the completion marker: Bash \`harnessed checkpoint complete <sub> --result-file <result_file> --wait 60 --summary "<one-line>"\`. The evidence guard runs here (fail-CLOSED) and blocks unless ALL hold: every declared \`artifacts_expected\` file exists, the TDD boundary passes (non-empty evidence / both the red and green sides present / the test file was not deleted), and the result file carries a verbatim \`<promise>COMPLETE</promise>\` (or a structured COMPLETE status). \`--wait 60\` bounds ONE call to 60 seconds — run the SAME command again when the sub needs longer, never an unbounded wait. \`--result <text>\` is the inline variant; \`--result-file\` wins and is quoting-safe on Windows. A \`result-wait-timeout\` exit means the sub has not signalled YET — repeat the same command; any other non-zero exit means the sub is NOT done — re-spawn to fix the gap, or pass \`--force\` only to deliberately override (records \`evidence_status: overridden\` — an audited override, not a silent pass).`,
    `${leafIndent}e. If the complete gate blocked: Bash \`harnessed checkpoint fail <sub> --failing-tests <n>\` to record the attempt (omit the flag when the sub has no tests — the evidence-artifact digest is the fallback progress metric). It prints \`BUDGET-EXHAUSTED\` (attempts spent vs \`workflows/defaults.yaml ralph_max_iterations\`), \`NO-PROGRESS\` (no improvement for N consecutive attempts) or \`BREAK-LOOP\` (this sub failed >= the threshold) when a stop condition is reached. Respawn ONLY while none of those three has fired; any one of them means STOP — re-scope the subtask, fix the blocker, or escalate to the user, and report it. Never respawn past a stop directive.`,
  ]
  return [
    `# /${name}`,
    ``,
    prompt.description,
    ``,
    LANG_DIRECTIVE,
    ``,
    `## How to run (orchestrator — clarify in THIS session, then drive native subagent spawns)`,
    ``,
    // 4.22.0 (L1 anti-freestyle) — CC pre-executes this at prompt-assembly time
    // (before the model sees anything): registers the invocation intent so the
    // per-turn inject nags until steps 2-3 seed the ledger. The CLI is fail-soft
    // (silent exit 0 on any error) because CC's failing-pre-exec behavior is
    // undocumented.
    `!\`harnessed checkpoint intent ${name}\``,
    ``,
    `> The banner above (when present) means this invocation is REGISTERED with the engine (an intent marker) — not yet compliant: steps 2-3 below seed the ledger, and a per-turn \`<workflow-intent>\` reminder persists until they run.`,
    ``,
    `harnessed is the orchestration brain: \`harnessed gates\` tells you which subs fire, \`harnessed prompt\` gives you each sub's spawn-ready prompt, and \`harnessed checkpoint\` records the per-sub state-machine ledger. YOU (the main session) do the spawning with {{ host.native }} {{ host.spawn_subagent.plural }} — keeping the session responsive, enabling {{ host.team }}, and letting clarification round-trips reach the user.`,
    ``,
    `Drive this exact sequence (it is the state machine — follow the file, don't improvise from memory):`,
    ``,
    ...autoDiscussStep,
    // T2.1 — MUST stay in lockstep with `factsStepEn` in
    // scripts/rewrite-skill-invoke-sections.mjs (copied verbatim; the SKILL is
    // the sister rendering of this same sequence). Without this step the gates
    // below evaluate against generic defaults, which is the audit-S2 defect
    // itself: every judgement-call fact pinned to its firing side and no caller
    // ever passing context, i.e. criteria with zero discriminating power.
    `1b. Bash: \`harnessed facts ${name} --out .harnessed-facts.json\` → it lists ONLY the facts this stage’s gates actually read: deterministic ones already filled (change size / files touched / stage, from git), judgement calls left \`null\` with a one-line hint of what to judge. Edit the file and replace each \`null\` in \`facts\` with your honest answer from the locked spec — leave one null only if you genuinely cannot judge it (it then falls back to the built-in default). Do NOT skip this step and do NOT invent facts the command did not ask for.`,
    `2. Bash: \`harnessed gates ${name} --task "<locked spec>" --context-file .harnessed-facts.json --skip-sub discuss\` → parse the JSON \`{fire: [{sub, order, mode, is_master}], skip: [{sub, reason}], parallelism: {escalate_to_teams, teams_active, transport, result_contract, bounded_wait}}\`. \`escalate_to_teams: false\` means the run cannot form a team — drive the fired subs as a plain subagent fan-out (parallel where \`order\` allows) instead. \`teams_active\` says whether a team is actually running, \`transport\` names the transport this plan uses, \`result_contract\` is \`result-file\` and \`bounded_wait\` is \`true\`: every sub signals completion through its result file, never through a chat message. This is the plan SoT (no spawn). Keep the verbatim JSON for the next step.${name === 'auto' ? ' For a small self-contained task (single-file / single-page class), the sanctioned lite path is adding `--skip-sub verify --skip-sub retro` (repeatable / comma-separated) — skipped subs are still recorded in the ledger with reasons; lite ≠ freestyle (the ledger/evidence IS the difference).' : ''}`,
    `3. Bash: \`harnessed checkpoint start ${name} --plan '<the verbatim gates JSON from step 2>'\` → seeds the sub-progress ledger in \`current-workflow.json\` (fired subs → \`pending\`, skipped subs → \`skipped\` + reason). This makes \`harnessed status --recover\` able to tell you where you are after compaction.`,
    // Phase 65 — this step's text is NOT maintained by hand any more. It is
    // `host.teams_step_note.command` in workflows/host-primitives.yaml; the
    // sister SKILL.md rendering is `host.teams_step_note.skill` in the SAME
    // primitive, so the two wordings sit adjacent in one table and any drift
    // between them is visible on sight instead of relying on this comment.
    //
    // History: the pre-Phase-65 comment claimed the two were kept "in lockstep",
    // but they had already diverged in 5 places (an extra lead-in sentence, `and`
    // vs `;`, a dropped comma, `the \`team_name\` input is` vs \`team_name\` is`,
    // and two trailing sentences this surface inlined from TEAMS_TEARDOWN_*).
    // Both wordings are preserved verbatim in their own variant so each side's
    // golden stays byte-identical; the codex column of both variants is a single
    // convergent text, which is where the drift actually gets retired.
    //
    // Deliberately not naming the removed CC team lifecycle tools here —
    // tests/workflow/agentTeamsApiMigration.test.ts fails on those literals
    // anywhere in the live instruction surface, and this generator IS that surface.
    `{{ host.teams_step_note.command }}`,
    `5. Otherwise, for each fired sub in \`order\` (serial subs sequentially, parallel subs concurrently via parallel {{ host.spawn_subagent.call_plural }}):`,
    `   - **If the fired entry has \`is_master: true\`** (it is itself a stage master, e.g. \`/auto\` firing \`plan\`/\`task\`/\`verify\`): do NOT prompt+spawn it directly — that would yield a vague dispatcher. RECURSE: run that master's orchestration — \`harnessed facts <sub> --out .harnessed-facts.json\` (fill the nulls) → \`harnessed gates <sub> --task "<spec>" --context-file .harnessed-facts.json --skip-sub discuss\` → \`harnessed checkpoint start <sub> --plan '<that JSON>'\` → repeat this whole loop for ITS fired subs. Only leaf subs (no \`is_master\`) reach the spawn loop below.`,
    `   - **Else (leaf sub)** — spawn it, then checkpoint the outcome:`,
    ...leafSpawnLoop,
    `6. After all fired subs are \`done\` (or recorded \`failed\`), Bash \`harnessed status --recover\` to confirm the ledger position (what's done, what's still pending, any evidence drift). Report a per-sub fired/skipped/done/failed summary to the user. ${name === 'auto' ? 'Then run the `retro` stage to capture lessons.' : ''}`,
    ``,
    `**If you lose context (compaction / resume):** run \`harnessed status --recover\` first — it reads the ledger and prints "you are here, this is next" so you can resume the loop at the first \`pending\` sub instead of restarting. If the ledger is empty (no \`--plan\` was seeded), re-run steps 2-3.`,
    ``,
    runWarning(ctx, name, 'command_orchestrator'),
    ``,
    `## Notes`,
    ``,
    `- Generated by \`harnessed setup\`. Re-run after a harnessed upgrade to refresh.`,
    `- gate/discipline SoT: \`workflows/${nameToYamlHintPath(name)}\` + \`workflows/judgments/\` — consumed by \`harnessed gates\` + \`harnessed prompt\`.`,
    `- The per-sub ledger + evidence guard live in \`workflows.json\` (per-repo store, sole SoT) — written only by \`harnessed checkpoint\`; never edit state files directly.`,
    ``,
    MARKER,
    ``,
  ].join('\n')
}

/** EXECUTION body (v4.0) — single sub: prompt → native spawn → clarify → checkpoint. */
function buildExecutionBody(name: string, prompt: RolePrompt, ctx: CommandHostContext): string {
  return [
    `# /${name}`,
    ``,
    prompt.description,
    ``,
    LANG_DIRECTIVE,
    ``,
    `## How to run (execution — native subagent spawn)`,
    ``,
    // 4.22.0 T6 — same L1 anti-freestyle pre-exec as the orchestrator body:
    // registers a LEAF intent (absorbed by this sub's checkpoint complete/fail);
    // the per-turn inject nags while it is fresh and unresolved. Fail-soft CLI.
    `!\`harnessed checkpoint intent ${name}\``,
    ``,
    `> The banner above (when present) means this invocation is REGISTERED with the engine (an intent marker) — not yet compliant: the steps below (prompt → spawn → checkpoint complete) resolve it, and a per-turn \`<workflow-intent>\` reminder persists until they run.`,
    ``,
    `harnessed gives you the spawn-ready prompt; YOU spawn the subagent with a {{ host.native }} {{ host.spawn_subagent }} (keeps the session responsive + lets clarification round-trips reach the user).`,
    ``,
    ...spawnLoopSteps('').map((s) =>
      s.replace('<sub>', name).replace('--task "<spec>"', '--task "$ARGUMENTS"'),
    ),
    // Phase 91 — research-only persistence contract (sister of the step-6 text
    // in scripts/rewrite-skill-invoke-sections.mjs executionEn/Zh, which is the
    // bilingual canonical pair; this surface is English-only by design). The
    // standalone `/research` trap: the main session improvised a localized PWF
    // variant's init-session triple at the project root and the sub wrote
    // .planning/phases/.../findings.md, tripping the planning-sync gate. The
    // trailing `` keeps exactly one blank line before the run warning in both
    // the research and non-research layouts.
    ...(name === 'research'
      ? [
          ``,
          `Persistence — the \`result_file\` IS the research report: the sub writes its full findings there and you read them back from that file. Do NOT create a planning-with-files triple (\`task_plan.md\` / \`progress.md\` / \`findings.md\`) or a GSD skeleton (\`.planning/STATE.md\` / \`ROADMAP.md\` / \`REQUIREMENTS.md\`) around a standalone research run, and do not invoke \`planning-with-files\` or any localized variant of it (e.g. \`planning-with-files-de\`): the canonical skill belongs to managed phase workflows whose caller explicitly asks for planning-doc persistence, and a localized variant is never a substitute for it. If you explicitly direct the report into an existing phase dir or a dedicated report path, \`result_file\` still carries the link + one-paragraph summary + completion marker.`,
        ]
      : []),
    ``,
    runWarning(ctx, name, 'command_execution'),
    ``,
    `## Notes`,
    ``,
    `- Generated by \`harnessed setup\`. Re-run after a harnessed upgrade to refresh.`,
    `- The sister \`${ctx.skillsDir}/${name}/SKILL.md\` is the Skill-tool entry point ({{ host.name.short }} loads it when triggers match). gate/discipline SoT: \`workflows/${nameToYamlHintPath(name)}\`.`,
    ``,
    MARKER,
    ``,
  ].join('\n')
}

/**
 * Build `~/.claude/commands/<name>.md` content for a single workflow.
 *
 * v4.0 — harnessed = orchestration brain + prompt library. Three body types:
 *   INTERACTIVE (discuss family + task-clarify): main-session dialogue, never spawn
 *   ORCHESTRATOR (auto / plan / task / verify): `harnessed gates` → CC-native
 *     subagent spawns per fired sub (or Agent Teams escalation) with prompts
 *     from `harnessed prompt`, harnessed's own completion gate (`harnessed
 *     checkpoint complete` / `fail`), NEEDS_CLARIFICATION round-trip
 *   EXECUTION (everything else): single sub — `harnessed prompt` → native spawn
 *
 * The CC main session is the executor; harnessed CLIs are秒级 advisors (gates /
 * prompt / checkpoint). Replaces v3.x `harnessed run` SDK-spawn (which blocked
 * the session, bypassed Agent Teams, broke clarification round-trips).
 *
 * The 5-arg signature is preserved for back-compat; no `{{ capabilities }}`
 * placeholders are rendered (warnings always empty).
 *
 * v16.0 Phase 65 batch D — `hostRender` (6th, optional) picks the host column of
 * workflows/host-primitives.yaml for the `{{ host.* }}` family in the body.
 * Omitting it resolves to (claude, packaged en table), i.e. the exact
 * pre-Phase-65 bytes. Throws if a placeholder cannot be resolved (strict by
 * design in ./hostPrimitives.ts); `writeAllCommands` turns that into a
 * per-command warning rather than aborting setup.
 */
export function generateCommandFile(
  name: string,
  prompt: RolePrompt,
  _capabilities: CapabilityMap,
  _installedPlugins: Set<string>,
  _installedUserSkills: Set<string>,
  hostRender?: CommandRenderOptions,
): { content: string; warnings: string[] } {
  const isMaster = prompt.is_master === true
  const argHint = isMaster ? '[task description]' : '[requirement text or omit]'
  const ctx = resolveHostContext(hostRender)

  // `prompt.description` is the ONE localized field on this surface, so it renders
  // off the locale-matched table, and it renders HERE — before the body pass. Letting
  // the en body pass reach it would splice the English codex gloss into a zh
  // sentence; pre-rendering is also what makes it safe to put in frontmatter, which
  // the body pass deliberately never touches.
  const description = renderHostPrimitives(prompt.description, ctx.descriptionRender)
  const localized: RolePrompt = { ...prompt, description }

  let rawBody: string
  if (INTERACTIVE_COMMANDS.has(name)) {
    rawBody = buildInteractiveBody(name, localized)
  } else if (ORCHESTRATOR_COMMANDS.has(name)) {
    rawBody = buildOrchestratorBody(name, localized, ctx)
  } else {
    rawBody = buildExecutionBody(name, localized, ctx)
  }
  // ONE host pass over the assembled body. The sentences `runWarning` already
  // resolved carry no placeholders, so re-scanning them is inert — there is
  // deliberately no render-until-fixpoint loop (sister renderSkillTemplates.ts).
  // Frontmatter is built below and stays OUT of the pass: `prompt.description`
  // is yaml content, not a template.
  const body = renderHostPrimitives(rawBody, ctx.render)

  const warnings: string[] = []

  const frontmatter = [
    '---',
    `description: ${JSON.stringify(description)}`,
    `argument-hint: ${JSON.stringify(argHint)}`,
    '---',
    '',
  ].join('\n')

  return { content: frontmatter + body, warnings }
}

/** Returns the relative `workflows/...` path matching the 3-tier
 *  resolveWorkflowYaml lookup in src/cli/run.ts. Used in the Notes section
 *  to hint where the runtime yaml lives. */
function nameToYamlHintPath(name: string): string {
  if (['auto', 'research', 'retro'].includes(name)) return `${name}/workflow.yaml`
  if (['discuss', 'plan', 'task', 'verify', 'ship'].includes(name))
    return `${name}/auto/workflow.yaml`
  const dashIdx = name.indexOf('-')
  if (dashIdx > 0) {
    return `${name.slice(0, dashIdx)}/${name.slice(dashIdx + 1)}/workflow.yaml`
  }
  return `${name}/workflow.yaml`
}

/** v3.4.4 marker — every command file generated by this tool emits this trailing
 *  comment as the last non-blank body line. `harnessed setup` overwrites any file
 *  containing this marker (or the older v3.4.3 dual-path signature) and preserves
 *  files with neither (true user-authored). Pattern is digit-loose so future
 *  v3.4.5+ patches can re-overwrite without losing the property. */
// v4.1.2 — digit-loose across majors so a future marker bump (e.g. v4.x) stays
// self-overwriting instead of being misread as user-authored + skipped on upgrade.
/** One rendered command payload; writeAllCommands applies the existing marker
 * policy before consuming it. No directory-wide ownership is inferred. */
export function generateCommandArtifact(
  name: string,
  commandsDir: string,
  prompt: RolePrompt,
  capabilities: CapabilityMap,
  installedPlugins: Set<string>,
  installedUserSkills: Set<string>,
  hostRender?: CommandRenderOptions,
): GeneratedCommand & { path: string; warnings: string[] } {
  const generated = generateCommandFile(
    name,
    prompt,
    capabilities,
    installedPlugins,
    installedUserSkills,
    hostRender,
  )
  const filename = `${name}.md`
  return { ...generated, filename, path: join(commandsDir, filename) }
}

/**
 * Write all sub-workflow commands files to `<commandsDir>`. v3.4.4 marker-based
 * overwrite: a file is overwritten when it carries the harnessed marker OR
 * matches the v3.4.3 dual-path signature; truly user-authored files (with
 * neither) are skipped with a warning. The 9-arg signature stays backwards-
 * compatible because `fileExists` and `readFileSync` have default values —
 * existing 7-arg callers in setup.ts continue to work.
 *
 * v16.0 Phase 65 batch D — `hostRender` (10th, optional) is threaded straight to
 * `generateCommandFile`; setup.ts resolves the host + loads the table ONCE and
 * passes the same object for every command.
 */
export async function writeAllCommands(
  slashNames: string[],
  commandsDir: string,
  rolePrompts: Record<string, RolePrompt>,
  capabilities: CapabilityMap,
  installedPlugins: Set<string>,
  installedUserSkills: Set<string>,
  writer: (path: string, content: string) => Promise<void>,
  fileExists: (path: string) => boolean = existsSync,
  readFileSync: (path: string) => string = (p) => nodeReadFileSync(p, 'utf8'),
  hostRender?: CommandRenderOptions,
): Promise<{ results: CommandWriteResult[]; warnings: string[] }> {
  const results: CommandWriteResult[] = []
  const aggregatedWarnings = new Set<string>()

  for (const name of slashNames) {
    const path = join(commandsDir, `${name}.md`)
    const prompt = rolePrompts[name]
    if (!prompt) {
      results.push({
        name,
        path,
        written: false,
        warning: `no role-prompts.yaml entry for '${name}' — skipping commands/${name}.md generation`,
      })
      aggregatedWarnings.add(`role-prompts.yaml missing entry for '${name}'`)
      continue
    }

    // v3.4.4 — marker-based overwrite. Skip ONLY when file exists AND is
    // user-authored (neither harnessed marker nor v3.4.3 dual-path signature
    // present). Harnessed-generated files get re-rendered (in case role-prompts
    // .yaml changed) — that's the upgrade path from v3.4.3 → v3.4.4.
    if (fileExists(path)) {
      let existing = ''
      try {
        existing = readFileSync(path)
      } catch {
        existing = ''
      }
      if (!shouldOverwriteFile(existing)) {
        results.push({
          name,
          path,
          written: false,
          warning: `commands/${name}.md is user-authored (no harnessed marker) — leaving unchanged. Delete the file to force regenerate.`,
        })
        continue
      }
      // Else: harnessed-generated (v3.4.3 or older v3.4.4) → overwrite below.
    }

    // Phase 65 — the host pass is strict (unknown primitive / variant / missing
    // host column all throw). Degrade to a per-command warning instead of letting
    // it escape into setup.ts's unwrapped Step A.6 call: one unrenderable body
    // must not take the whole commands/ generation down with it.
    let artifact: ReturnType<typeof generateCommandArtifact>
    try {
      artifact = generateCommandArtifact(
        name,
        commandsDir,
        prompt,
        capabilities,
        installedPlugins,
        installedUserSkills,
        hostRender,
      )
    } catch (e) {
      results.push({
        name,
        path,
        written: false,
        warning: `host-primitive render failed for commands/${name}.md — ${(e as Error).message}`,
      })
      aggregatedWarnings.add(`commands/${name}.md: host-primitive render failed`)
      continue
    }
    try {
      await writer(artifact.path, artifact.content)
      results.push({ name, path, written: true })
    } catch (e) {
      results.push({
        name,
        path,
        written: false,
        warning: `write failed for commands/${name}.md: ${(e as Error).message}`,
      })
    }
    for (const w of artifact.warnings) aggregatedWarnings.add(w)
  }

  return { results, warnings: [...aggregatedWarnings] }
}
