// src/checkpoint/tddMandatory.ts — Phase 92: the mandatory TDD evidence chain.
//
// tddBoundary.ts bounds the tdd-evidence.md done-criterion for ANY sub that
// declares it, and deliberately accepts a reasoned `SKIPPED — <reason>`: TDD was
// "strongly suggested", so a skip with a reason was legitimate evidence. Phase 92
// upgrades TDD to MANDATORY when the tdd-gate fires, and the mandatory chain has
// a stricter contract this module owns:
//
//   RED   — task-test is the RED step of the /task chain (writes failing tests
//           ONLY). At its completion the evidence must record the red side with
//           a reviewable test path, command and actual failure. A `SKIPPED`
//           declaration is NEVER mandatory evidence.
//   GREEN — task-code is the only production-implementation step. At its
//           completion the SAME evidence file (the exact path recorded at RED
//           acceptance — never a probe result, so another phase's same-named
//           file cannot count) must carry BOTH sides and must have CHANGED
//           since the RED acceptance sha256.
//   BINDING — downstream consumers (prompt task-code, checkpoint complete
//           task-code) require an ACCEPTED RED: done + evidence verified +
//           completion claim complete + an accepted dispatch digest. Failed,
//           unaccepted and --force-overridden checkpoints do not count.
//
// Honest scope (same epistemics as completionClaim.ts): these checks validate
// the RECORD, not the execution. Nothing here runs the commands the evidence
// names, proves they ran, or prevents a hand-written file. The mandatory chain
// raises the cost of a lie from "write one file" to "maintain one consistent
// chain across two accepted checkpoints" — it does not make the lie impossible.
//
// Own module, not new exports on tddBoundary.ts: that module is factory-mocked
// in several suites and a new export there makes every mocker hand the consumer
// `undefined` (project memory: mock-export-gap-extract-module).

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { hashFile } from './evidence.js'
import type { EvidenceRefType, SubProgressEntryType } from './schema/currentWorkflow.v1.js'
import { isTddEvidencePath } from './tddBoundary.js'

/** The two flattened sub names of the mandatory chain. They are stable ledger
 *  identities: workflows/task/auto/workflow.yaml declares the delegation clauses
 *  and gates.ts flattens `<master>-<sub>` when seeding the plan. */
export const TDD_RED_SUB = 'task-test'
export const TDD_GREEN_SUB = 'task-code'
/** The chain's delivery step. Not itself evidence-bearing — the invariant it
 *  carries is that the chain may not close before a verified GREEN exists. */
export const TDD_DELIVER_SUB = 'task-deliver'

export interface MandatoryFinding {
  id: string
  kind: 'block' | 'warn'
  message: string
}

// ── ledger queries (pure) ─────────────────────────────────────────────────

/** The ledger entry of the mandatory RED step, or undefined when this ledger
 *  has no mandatory chain (legacy plans, non-TDD masters, low-risk chains). */
export function mandatoryRedEntry(
  entries: SubProgressEntryType[],
): SubProgressEntryType | undefined {
  return entries.find((e) => e.sub === TDD_RED_SUB && e.mandatory === true)
}

/** True when completing `sub` is the mandatory RED acceptance point. */
export function isMandatoryRedCompletion(entries: SubProgressEntryType[], sub: string): boolean {
  return sub === TDD_RED_SUB && mandatoryRedEntry(entries)?.sub === sub
}

/** True when completing `sub` is the mandatory GREEN acceptance point — the
 *  implementation step of a chain whose RED step carries the marker. */
export function isMandatoryGreenCompletion(entries: SubProgressEntryType[], sub: string): boolean {
  return sub === TDD_GREEN_SUB && mandatoryRedEntry(entries) !== undefined
}

/** True when completing `sub` is the chain-closing delivery step of a mandatory
 *  chain. The delivery invariant: no verified GREEN, no delivery — not even
 *  with --force, and even if that means the workflow can never close (the
 *  escape is `checkpoint fail` + re-planning, never an audited bypass). */
export function isMandatoryDeliverCompletion(
  entries: SubProgressEntryType[],
  sub: string,
): boolean {
  return sub === TDD_DELIVER_SUB && mandatoryRedEntry(entries) !== undefined
}

// ── RED acceptance (pure) ─────────────────────────────────────────────────

/** Violations of the accepted-RED contract, empty when the RED step counts as
 *  accepted evidence. The four failures the plan excludes by name:
 *    - not done (pending / failed / skipped / rejected)
 *    - evidence posture other than 'verified' (a --force override is recorded
 *      as 'overridden' — an audited override, never mandatory evidence)
 *    - completion claim other than 'complete' (unarmed or failed promise)
 *    - no accepted dispatch digest (unaccepted checkpoint / legacy manual mark)
 */
export function verifyAcceptedRed(entry: SubProgressEntryType | undefined): string[] {
  if (!entry) {
    return ['the mandatory RED step (task-test) is missing from the ledger']
  }
  const violations: string[] = []
  if (entry.status !== 'done') {
    violations.push(`the RED step (task-test) is '${entry.status}', not done`)
  }
  if (entry.evidence_status !== 'verified') {
    violations.push(
      `RED evidence posture is '${entry.evidence_status ?? 'unrecorded'}' — 'verified' is required ` +
        '(a --force override or an unchecked completion never counts as mandatory evidence)',
    )
  }
  if (entry.completion_claim !== 'complete') {
    violations.push(
      `RED completion claim is '${entry.completion_claim ?? 'unrecorded'}' — a verified ` +
        '<promise>COMPLETE</promise> is required',
    )
  }
  if (!entry.result_attempt?.accepted_digest) {
    violations.push(
      'the RED completion is not bound to an accepted dispatch attempt ' +
        '(no accepted_digest — an unaccepted or hand-marked checkpoint does not count)',
    )
  }
  return violations
}

/** Violations of the verified-GREEN contract, empty when the implementation
 *  step counts as verified green evidence. Same four excluded postures as the
 *  RED acceptance, evaluated on the task-code entry: the strict GREEN content
 *  and chain binding were already enforced at `checkpoint complete task-code`
 *  time, so this ledger-scoped verdict is all the delivery invariant needs —
 *  no file is re-read here. */
export function verifyAcceptedGreen(entries: SubProgressEntryType[]): string[] {
  const entry = entries.find((e) => e.sub === TDD_GREEN_SUB)
  if (!entry) {
    return ['the mandatory GREEN step (task-code) is missing from the ledger']
  }
  const violations: string[] = []
  if (entry.status !== 'done') {
    violations.push(`the GREEN step (task-code) is '${entry.status}', not done`)
  }
  if (entry.evidence_status !== 'verified') {
    violations.push(
      `GREEN evidence posture is '${entry.evidence_status ?? 'unrecorded'}' — 'verified' is required ` +
        '(a --force override or an unchecked completion never counts as mandatory evidence)',
    )
  }
  if (entry.completion_claim !== 'complete') {
    violations.push(
      `GREEN completion claim is '${entry.completion_claim ?? 'unrecorded'}' — a verified ` +
        '<promise>COMPLETE</promise> is required',
    )
  }
  if (!entry.result_attempt?.accepted_digest) {
    violations.push(
      'the GREEN completion is not bound to an accepted dispatch attempt ' +
        '(no accepted_digest — an unaccepted or hand-marked checkpoint does not count)',
    )
  }
  return violations
}

// ── evidence content checks ───────────────────────────────────────────────

// Same generosity philosophy as tddBoundary.ts: token PRESENCE is mechanically
// decidable, truthfulness is not. The strictness of the mandatory chain is in
// WHICH facts block (skip / one-sided / unchanged / stale / missing), not in a
// template nobody was told about.
const RED_MARKER = /\b(red|fail(?:s|ed|ing|ure)?)\b|红灯|失败/i
const GREEN_PASS = /\bpass(?:es|ed|ing)?\b|通过/i
const GREEN_LABEL = /^(?:green\b|绿灯|绿阶段|绿色阶段)/i
const MIXED_RESULT = /\b[1-9]\d*\s+(?:tests?\s+)?fail(?:ed|ing|ures?)\b/i

/** A pass must be in an explicit GREEN section or labelled result, not RED runner output. */
function hasGreenRecord(text: string): boolean {
  let greenSection = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (/^#{1,6}\s/.test(line)) {
      greenSection = GREEN_LABEL.test(line.replace(/^#{1,6}\s+/, ''))
      continue
    }
    const label = /^(?:[-*]\s+)?(?:\*\*)?(green\b|绿灯|绿阶段|绿色阶段)(?:\*\*)?\s*[:：—–-]\s*/i
    const inline = line.match(label)
    const result = inline ? line.slice(inline[0].length) : line
    if ((greenSection || inline) && GREEN_PASS.test(result) && !MIXED_RESULT.test(result)) {
      return true
    }
  }
  return false
}
const SKIP_DECLARATION = /\bSKIPPED\b\s*[—–:-]\s*\S+/i

/** A test-file token inside the evidence PROSE (path-shaped, not just the word
 *  "test"): covers the JS/TS conventions plus the common Python/Go ones, sister
 *  of tddBoundary.isTestPath but matched against free text. */
const TEST_PATH_TOKEN =
  /[\w./\\-]+\.(?:test|spec)\.[cm]?[jt]sx?\b|(?:^|[\s`])tests?\/[\w./\\-]+|[\w./\\-]+_test\.(?:py|go|rb)\b/

/** A recognizable test-runner invocation in the evidence prose. Warn-level: the
 *  point is a reviewable record, not a enforced runner choice. */
const COMMAND_TOKEN =
  /\b(?:npx|pnpm|npm|yarn|bun|deno)\s+(?:run\s+)?(?:test|vitest|jest)\b|\b(?:vitest|jest|pytest|go test|cargo test|dotnet test)\b/i

function substantiveBody(text: string): string {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '' && !/^\s*#{1,6}\s/.test(l))
    .join('\n')
    .trim()
}

function contentWarns(body: string, phase: 'red' | 'green'): MandatoryFinding[] {
  const warns: MandatoryFinding[] = []
  if (!TEST_PATH_TOKEN.test(body)) {
    warns.push({
      id: `${phase}-no-test-path`,
      kind: 'warn',
      message:
        'the evidence records no test file path — the record is not reviewable ' +
        '(path / command / actual result are required content). Warn-only: presence is decidable, truthfulness is not.',
    })
  }
  if (!COMMAND_TOKEN.test(body)) {
    warns.push({
      id: `${phase}-no-command`,
      kind: 'warn',
      message:
        'the evidence records no test command — the record is not reviewable. ' +
        'Warn-only, same decidable-vs-truthful split.',
    })
  }
  return warns
}

async function readEvidence(
  evidencePath: string,
  missingId: string,
  expectedSha256?: string,
): Promise<{ body: string; text: string } | { missing: MandatoryFinding }> {
  const bytes = await readFile(evidencePath).catch(() => null)
  if (bytes === null) {
    return {
      missing: {
        id: missingId,
        kind: 'block',
        message: `mandatory TDD evidence is missing at ${evidencePath}`,
      },
    }
  }
  if (
    expectedSha256 !== undefined &&
    createHash('sha256').update(bytes).digest('hex') !== expectedSha256
  ) {
    return {
      missing: {
        id: 'tdd-evidence-changed',
        kind: 'block',
        message: 'the evidence SHA-256 changed before content validation',
      },
    }
  }
  const text = bytes.toString('utf8')
  return { body: substantiveBody(text), text }
}

/** Strict RED-side evaluation for the mandatory chain.
 *
 *  Blocks: missing file, empty/headings-only, a SKIPPED-only declaration (a
 *  skip is never mandatory evidence), no red side, and — when `notBefore` is
 *  supplied — a file whose mtime predates the workflow start (the mechanical
 *  half of "another phase's same-named file does not count": evidence older
 *  than the chain itself cannot belong to it).
 *
 *  Warns: no test path / no command token in the record. */
export async function evaluateMandatoryRedEvidence(
  evidencePath: string,
  opts: { notBefore?: string; expectedSha256?: string } = {},
): Promise<MandatoryFinding[]> {
  const read = await readEvidence(evidencePath, 'red-evidence-missing', opts.expectedSha256)
  if ('missing' in read) return [read.missing]
  const findings: MandatoryFinding[] = []
  const { body } = read

  if (body.length === 0) {
    findings.push({
      id: 'red-evidence-empty',
      kind: 'block',
      message:
        'mandatory RED evidence has no content beyond headings — write the red record ' +
        '(test path, command, actual assertion failure).',
    })
    return findings
  }
  if (SKIP_DECLARATION.test(body) && !RED_MARKER.test(body)) {
    findings.push({
      id: 'red-evidence-skipped',
      kind: 'block',
      message:
        'a SKIPPED declaration is never mandatory evidence — the tdd-gate fired, so the ' +
        'RED step must write the failing tests. If the task is genuinely not TDD-mandatory, ' +
        'fail the sub and re-plan with corrected facts instead of skipping.',
    })
    return findings
  }
  if (!RED_MARKER.test(body)) {
    findings.push({
      id: 'red-evidence-no-red',
      kind: 'block',
      message:
        'mandatory RED evidence records no red/failing side — the expected assertion ' +
        'failures of the not-yet-implemented behavior must be recorded first.',
    })
  }
  if (hasGreenRecord(read.text)) {
    findings.push({
      id: 'red-evidence-premature-green',
      kind: 'block',
      message: 'the mandatory RED record must not already contain a GREEN result',
    })
  }
  if (opts.notBefore) {
    const started = Date.parse(opts.notBefore)
    const mtime = await stat(evidencePath)
      .then((s) => s.mtimeMs)
      .catch(() => null)
    // 2s tolerance for filesystem mtime granularity (FAT/exFAT round to 2s).
    if (mtime !== null && Number.isFinite(started) && mtime < started - 2000) {
      findings.push({
        id: 'red-evidence-stale',
        kind: 'block',
        message:
          `mandatory RED evidence predates the workflow start (${opts.notBefore}) — a same-named ` +
          'file from another phase or run does not count as this chain’s evidence. Write the red record for THIS task.',
      })
    }
  }
  findings.push(...contentWarns(body, 'red'))
  return findings
}

/** Strict GREEN-side evaluation for the mandatory chain, bound to the exact
 *  evidence ref recorded at RED acceptance.
 *
 *  Blocks: missing file, byte-identical content since the RED acceptance
 *  (sha256 unchanged — nothing about the green run was recorded), or a record
 *  that does not carry BOTH sides (the chain record is red→green, so a
 *  green-only or red-only file is one-sided). */
export async function evaluateMandatoryGreenEvidence(
  redRef: EvidenceRefType,
): Promise<MandatoryFinding[]> {
  const nowSha = await hashFile(redRef.path).catch(() => null)
  if (nowSha !== null && nowSha === redRef.sha256) {
    return [
      {
        id: 'green-evidence-unchanged',
        kind: 'block',
        message:
          'tdd-evidence.md is byte-identical to the RED acceptance — nothing about the green ' +
          'run was recorded. Implement, re-run the same regression tests, and record the green result.',
      },
    ]
  }
  return evaluateMandatoryGreenContent(redRef.path, nowSha ?? undefined)
}

/** Pick the tdd-evidence.md ref out of an evidence list (basename match, same
 *  rule as the boundary). */
export function tddEvidenceRef(refs: EvidenceRefType[] | undefined): EvidenceRefType | undefined {
  return refs?.find((r) => isTddEvidencePath(r.path))
}

/** Validate GREEN content, optionally against the digest probed by the caller. */
export async function evaluateMandatoryGreenContent(
  evidencePath: string,
  expectedSha256?: string,
): Promise<MandatoryFinding[]> {
  const read = await readEvidence(evidencePath, 'green-evidence-missing', expectedSha256)
  if ('missing' in read) return [read.missing]
  const findings: MandatoryFinding[] = []
  const { body } = read
  if (body.length === 0) {
    findings.push({
      id: 'green-evidence-one-sided',
      kind: 'block',
      message:
        'the mandatory chain record is empty — both the red and the green side are required.',
    })
    return findings
  }
  if (!(RED_MARKER.test(body) && hasGreenRecord(read.text))) {
    findings.push({
      id: 'green-evidence-one-sided',
      kind: 'block',
      message:
        'the mandatory chain record must carry BOTH the red and the green side — ' +
        'one of the two is missing from the evidence file.',
    })
  }
  findings.push(...contentWarns(body, 'green'))
  return findings
}

// ── per-leaf freshness floor (headless path) ──────────────────────────────
//
// The headless `harnessed run` verification used to bind whatever same-named
// artifact the probe resolved — including a complete-looking file written by
// an EARLIER phase and never touched by this run's worker. The floor closes
// that hole: the orchestrator snapshots the resolved artifact BEFORE the
// worker is dispatched, and verification requires the artifact to be evidence
// of THIS run:
//
//   content/path anchors first — never the wall clock alone:
//     - the file did not exist at the floor      → created during the run;
//     - the resolved PATH changed                → the probe outcome moved,
//       meaning the artifact set changed during the run (mtime floor decides
//       the rest, because bytes cannot be compared across paths);
//     - same path, sha changed                   → written during the run.
//   wall clock only where nothing else can decide, with filesystem granularity
//   tolerance: a byte-identical RED record is still fresh when its mtime
//   proves a rewrite inside the run window (an honest re-run records the same
//   red). GREEN is stricter by contract — actual CHANGED evidence is required,
//   so byte-identical content fails regardless of mtime.

/** Filesystem mtime granularity tolerance, used ONLY in the cross-path
 *  wall-clock comparison (the one place no better anchor exists). FAT/exFAT
 *  round to 2s; a write at the floor boundary must not read as predating it. */
export const MTIME_FLOOR_TOLERANCE_MS = 2000

export interface EvidenceFloor {
  /** Whether the probe resolved an artifact before the worker was dispatched. */
  existedBefore: boolean
  /** The resolved absolute path at snapshot time (when it existed). */
  path?: string
  /** sha256 of the pre-dispatch bytes (when it existed). */
  sha256?: string
  /** Wall-clock ms when the floor was taken — before any worker dispatch.
   *  Consulted only in the cross-path case, where nothing better exists. */
  floorTime: number
}

/** Snapshot the resolved evidence artifact before the leaf's worker runs.
 *  `path` is the pre-dispatch probe resolution (undefined when the artifact
 *  does not exist yet). */
export async function snapshotEvidenceFloor(path: string | undefined): Promise<EvidenceFloor> {
  const floorTime = Date.now()
  if (!path) return { existedBefore: false, floorTime }
  const sha256 = await hashFile(path).catch(() => null)
  if (sha256 === null) return { existedBefore: false, floorTime }
  return { existedBefore: true, path, sha256, floorTime }
}

/** Freshness evaluation of the post-run artifact against the floor. Empty
 *  result = the artifact is evidence of this run. A missing file yields NO
 *  finding — the missing-evidence check owns that case.
 *
 *  Anchor precedence (wall clock only where nothing else decides):
 *   - same path, sha changed → written during the run (content anchor — the
 *     only rewrite-proof signal, and the reason the wall clock never decides
 *     same-path freshness);
 *   - same path, sha identical → the record does not demonstrate this run at
 *     all. RED: stale. GREEN: unchanged (same fact, the stricter wording).
 *     A rewrite of identical bytes does not help: filesystem mtime granularity
 *     makes "the mtime moved" unreliable exactly when it would matter, so the
 *     honest contract is that THIS run's record is written down — real red
 *     records differ across runs (output, counts, timestamps);
 *   - different path (the probe outcome moved): bytes cannot be compared
 *     across files, so the wall-clock floor decides with granularity
 *     tolerance, and GREEN additionally rejects a byte-identical copy. */
export async function evaluateEvidenceFreshness(
  evidencePath: string,
  floor: EvidenceFloor,
  phase: 'red' | 'green',
): Promise<MandatoryFinding[]> {
  if (!floor.existedBefore) {
    // Probed-absent before dispatch: whatever the probe resolves now was
    // created during the run — fresh by creation (path anchor).
    return []
  }
  const st = await stat(evidencePath).catch(() => null)
  if (!st) return []
  const staleMessage =
    `mandatory ${phase.toUpperCase()} evidence predates this leaf run — a same-named ` +
    'file from an earlier phase or run does not count as this chain’s evidence. ' +
    'Record the actual test run of THIS task.'
  const unchangedGreen: MandatoryFinding = {
    id: 'green-evidence-unchanged',
    kind: 'block',
    message:
      'the evidence is byte-identical to the pre-dispatch snapshot — nothing about the ' +
      'green run was recorded. A fresh mtime does not help: GREEN requires actual changed ' +
      'evidence (implement, re-run the same regression tests, record the green result).',
  }

  const sha = await hashFile(evidencePath).catch(() => null)

  if (floor.path !== undefined && evidencePath !== floor.path) {
    // The probe outcome moved during the run. Cross-file comparison cannot
    // anchor on mtime movement, so the wall-clock floor decides first…
    if (st.mtimeMs < floor.floorTime - MTIME_FLOOR_TOLERANCE_MS) {
      return [{ id: `${phase}-evidence-stale`, kind: 'block', message: staleMessage }]
    }
    // …and GREEN still rejects a byte-identical copy of the pre-dispatch file.
    if (phase === 'green' && sha !== null && sha === floor.sha256) return [unchangedGreen]
    return []
  }

  if (sha !== floor.sha256) {
    // Content changed since the floor (or the file is unreadable, which the
    // content evaluation owns) — written during the run. The strongest anchor:
    // no wall clock involved.
    return []
  }
  if (phase === 'green') return [unchangedGreen]
  return [{ id: 'red-evidence-stale', kind: 'block', message: staleMessage }]
}
