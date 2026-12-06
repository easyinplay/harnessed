// Phase 92 — mandatory TDD evidence chain (RED-first).
//
// Unit tests for src/checkpoint/tddMandatory.ts:
//   - ledger queries: which completion is the mandatory RED/GREEN step
//   - verifyAcceptedRed: only a done + verified + complete + attempt-bound RED
//     counts — SKIPPED, failed, unaccepted and --force-overridden checkpoints
//     are NOT mandatory evidence
//   - evaluateMandatoryRedEvidence / evaluateMandatoryGreenEvidence: strict
//     content and chain-binding checks on tdd-evidence.md

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashFile } from '../../src/checkpoint/evidence.js'
import type { SubProgressEntryType } from '../../src/checkpoint/schema/currentWorkflow.v1.js'
import {
  evaluateEvidenceFreshness,
  evaluateMandatoryGreenEvidence,
  evaluateMandatoryRedEvidence,
  isMandatoryDeliverCompletion,
  isMandatoryGreenCompletion,
  isMandatoryRedCompletion,
  mandatoryRedEntry,
  snapshotEvidenceFloor,
  verifyAcceptedGreen,
  verifyAcceptedRed,
} from '../../src/checkpoint/tddMandatory.js'

const blocks = (f: { id: string; kind: string }[]) =>
  f.filter((x) => x.kind === 'block').map((x) => x.id)
const warns = (f: { id: string; kind: string }[]) =>
  f.filter((x) => x.kind === 'warn').map((x) => x.id)

function entry(partial: Partial<SubProgressEntryType> & { sub: string }): SubProgressEntryType {
  return { status: 'pending', gate_fired: true, ...partial } as SubProgressEntryType
}

const ATTEMPT = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  owner: 'claude:repo::session',
  number: 0,
  result_file:
    '/proj/.harnessed/results/abc/task-test.attempt-123e4567-e89b-42d3-a456-426614174000.md',
  git_head: null,
}

const RED_TEXT = [
  '# TDD evidence',
  '',
  '## Red',
  'test: tests/widget.test.ts',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: 2 failing assertions — expected add() to exist, received undefined (assertion failure, not an environment error)',
  '',
].join('\n')

const GREEN_TEXT = [
  '# TDD evidence',
  '',
  '## Red',
  'test: tests/widget.test.ts',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: 2 failing assertions — expected add() to exist, received undefined',
  '',
  '## Green',
  'command: `npx vitest run tests/widget.test.ts`',
  'result: all 2 tests passed after implementing add()',
  '',
].join('\n')

// ── ledger queries ────────────────────────────────────────────────────────
describe('mandatory chain queries', () => {
  it('mandatoryRedEntry finds only the task-test entry carrying the marker', () => {
    const entries = [entry({ sub: 'task-test', mandatory: true }), entry({ sub: 'task-code' })]
    expect(mandatoryRedEntry(entries)?.sub).toBe('task-test')
    expect(mandatoryRedEntry([entry({ sub: 'task-test' })])).toBeUndefined()
    expect(mandatoryRedEntry([entry({ sub: 'verify-paranoid', mandatory: true })])).toBeUndefined()
    expect(mandatoryRedEntry([])).toBeUndefined()
  })

  it('isMandatoryRedCompletion: only the marked task-test completion', () => {
    const entries = [entry({ sub: 'task-test', mandatory: true })]
    expect(isMandatoryRedCompletion(entries, 'task-test')).toBe(true)
    expect(isMandatoryRedCompletion(entries, 'task-code')).toBe(false)
    // legacy chain — no marker → no mandatory behavior
    expect(isMandatoryRedCompletion([entry({ sub: 'task-test' })], 'task-test')).toBe(false)
  })

  it('isMandatoryGreenCompletion: task-code only when the chain is mandatory', () => {
    const mandatory = [entry({ sub: 'task-test', mandatory: true }), entry({ sub: 'task-code' })]
    expect(isMandatoryGreenCompletion(mandatory, 'task-code')).toBe(true)
    expect(isMandatoryGreenCompletion(mandatory, 'task-test')).toBe(false)
    const legacy = [entry({ sub: 'task-test' }), entry({ sub: 'task-code' })]
    expect(isMandatoryGreenCompletion(legacy, 'task-code')).toBe(false)
    // deliver is never the green step
    expect(isMandatoryGreenCompletion(mandatory, 'task-deliver')).toBe(false)
  })
})

// ── verifyAcceptedRed ─────────────────────────────────────────────────────
describe('verifyAcceptedRed — what counts as RED evidence for the chain', () => {
  const accepted = entry({
    sub: 'task-test',
    mandatory: true,
    status: 'done',
    evidence_status: 'verified',
    completion_claim: 'complete',
    result_attempt: { ...ATTEMPT, accepted_digest: 'a'.repeat(64) },
  })

  it('a fully accepted RED passes', () => {
    expect(verifyAcceptedRed(accepted)).toEqual([])
  })

  it('a pending RED step does not count', () => {
    const v = verifyAcceptedRed(
      entry({ ...accepted, status: 'pending', result_attempt: { ...ATTEMPT } }),
    )
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/pending|not done/i)
  })

  it('a FAILED checkpoint does not count', () => {
    const v = verifyAcceptedRed(entry({ ...accepted, status: 'failed', result_attempt: null }))
    expect(v.length).toBeGreaterThan(0)
  })

  it('a --force-overridden completion does not count (evidence_status overridden)', () => {
    const v = verifyAcceptedRed(entry({ ...accepted, evidence_status: 'overridden' }))
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/overridden|force|verified/i)
  })

  it('an unverified completion claim does not count', () => {
    expect(
      verifyAcceptedRed(entry({ ...accepted, completion_claim: 'not_provided' })).length,
    ).toBeGreaterThan(0)
    expect(
      verifyAcceptedRed(entry({ ...accepted, completion_claim: 'incomplete' })).length,
    ).toBeGreaterThan(0)
  })

  it('an unaccepted dispatch (no accepted_digest) does not count', () => {
    const v = verifyAcceptedRed(entry({ ...accepted, result_attempt: { ...ATTEMPT } }))
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/accepted|attempt|dispatch/i)
  })

  it('a missing ledger entry is a violation, not a pass', () => {
    expect(verifyAcceptedRed(undefined).length).toBeGreaterThan(0)
  })
})

// ── evaluateMandatoryRedEvidence ──────────────────────────────────────────
describe('evaluateMandatoryRedEvidence', () => {
  let cwd: string
  let evidence: string

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harnessed-tddm-red-')))
    evidence = join(cwd, 'tdd-evidence.md')
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  it('accepts a red record with test path, command and failure detail', async () => {
    writeFileSync(evidence, RED_TEXT)
    expect(blocks(await evaluateMandatoryRedEvidence(evidence))).toEqual([])
  })

  it('BLOCKS a SKIPPED-only declaration — a skip is never mandatory evidence', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nSKIPPED — crud only, no core logic.\n')
    expect(blocks(await evaluateMandatoryRedEvidence(evidence))).toContain('red-evidence-skipped')
  })

  it('BLOCKS an empty or headings-only artifact', async () => {
    writeFileSync(evidence, '# TDD evidence\n\n')
    expect(blocks(await evaluateMandatoryRedEvidence(evidence))).toContain('red-evidence-empty')
  })

  it('BLOCKS content with no red/failing side', async () => {
    writeFileSync(evidence, '# TDD evidence\n\nEverything is done and looks good here.\n')
    expect(blocks(await evaluateMandatoryRedEvidence(evidence))).toContain('red-evidence-no-red')
  })

  it('BLOCKS a missing file', async () => {
    expect(blocks(await evaluateMandatoryRedEvidence(join(cwd, 'nope.md')))).toContain(
      'red-evidence-missing',
    )
  })

  it('BLOCKS a stale artifact predating the workflow start (other-phase same-name exclusion)', async () => {
    mkdirSync(join(cwd, 'old'), { recursive: true })
    writeFileSync(evidence, RED_TEXT)
    // backdate the file well before the workflow start
    const { utimesSync } = await import('node:fs')
    const old = new Date('2026-01-01T00:00:00Z')
    utimesSync(evidence, old, old)
    const f = await evaluateMandatoryRedEvidence(evidence, {
      notBefore: '2026-06-01T00:00:00.000Z',
    })
    expect(blocks(f)).toContain('red-evidence-stale')
  })

  it('accepts a fresh artifact when notBefore is set', async () => {
    writeFileSync(evidence, RED_TEXT)
    const f = await evaluateMandatoryRedEvidence(evidence, {
      notBefore: '2020-01-01T00:00:00.000Z',
    })
    expect(blocks(f)).toEqual([])
  })

  it('WARNS (never blocks) when no test path or command is recorded', async () => {
    writeFileSync(
      evidence,
      '# TDD evidence\n\n## Red\nstuff failed badly, very red, much failure.\n',
    )
    const f = await evaluateMandatoryRedEvidence(evidence)
    expect(blocks(f)).toEqual([])
    expect(warns(f)).toContain('red-no-test-path')
    expect(warns(f)).toContain('red-no-command')
  })
})

// ── evaluateMandatoryGreenEvidence ────────────────────────────────────────
describe('evaluateMandatoryGreenEvidence', () => {
  let cwd: string
  let evidence: string

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harnessed-tddm-green-')))
    evidence = join(cwd, 'tdd-evidence.md')
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  async function redRef() {
    writeFileSync(evidence, RED_TEXT)
    return { path: evidence, sha256: await hashFile(evidence) }
  }

  it('accepts the chain: same path, sha changed, both red and green present', async () => {
    const ref = await redRef()
    writeFileSync(evidence, GREEN_TEXT) // the green record is appended after implementation
    expect(blocks(await evaluateMandatoryGreenEvidence(ref))).toEqual([])
  })

  it('BLOCKS when the file is byte-identical to the RED acceptance (nothing green was recorded)', async () => {
    const ref = await redRef()
    // file untouched since RED acceptance
    expect(blocks(await evaluateMandatoryGreenEvidence(ref))).toContain('green-evidence-unchanged')
  })

  it('BLOCKS when the green side is missing', async () => {
    const ref = await redRef()
    writeFileSync(evidence, `${RED_TEXT}\nmore red detail, still failing.\n`)
    expect(blocks(await evaluateMandatoryGreenEvidence(ref))).toContain('green-evidence-one-sided')
  })

  it('BLOCKS when the red side was dropped (the chain record must carry both)', async () => {
    const ref = await redRef()
    writeFileSync(evidence, '# TDD evidence\n\n## Green\nall tests pass now, fully green.\n')
    expect(blocks(await evaluateMandatoryGreenEvidence(ref))).toContain('green-evidence-one-sided')
  })

  it('BLOCKS when the file is missing', async () => {
    const ref = { path: join(cwd, 'nope.md'), sha256: 'a'.repeat(64) }
    expect(blocks(await evaluateMandatoryGreenEvidence(ref))).toContain('green-evidence-missing')
  })
})

// ── deliver chain queries + verifyAcceptedGreen ───────────────────────────
describe('mandatory deliver chain', () => {
  const acceptedGreenEntry = entry({
    sub: 'task-code',
    status: 'done',
    gate_fired: true,
    evidence_status: 'verified',
    completion_claim: 'complete',
    evidence: [{ path: '/proj/tdd-evidence.md', sha256: 'b'.repeat(64) }],
    result_attempt: { ...ATTEMPT, accepted_digest: 'c'.repeat(64) },
  })
  const mandatoryChain = [entry({ sub: 'task-test', mandatory: true }), acceptedGreenEntry]

  it('isMandatoryDeliverCompletion: task-deliver only when the chain is mandatory', () => {
    expect(isMandatoryDeliverCompletion(mandatoryChain, 'task-deliver')).toBe(true)
    expect(isMandatoryDeliverCompletion(mandatoryChain, 'task-code')).toBe(false)
    expect(isMandatoryDeliverCompletion(mandatoryChain, 'task-test')).toBe(false)
    // legacy chain — no marker → deliver is never gated
    expect(
      isMandatoryDeliverCompletion(
        [entry({ sub: 'task-test' }), acceptedGreenEntry],
        'task-deliver',
      ),
    ).toBe(false)
  })

  it('verifyAcceptedGreen passes on a done + verified + complete + attempt-bound task-code', () => {
    expect(verifyAcceptedGreen(mandatoryChain)).toEqual([])
  })

  it('verifyAcceptedGreen: a missing task-code entry is a violation, not a pass', () => {
    const v = verifyAcceptedGreen([entry({ sub: 'task-test', mandatory: true })])
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/task-code|missing/i)
  })

  it('verifyAcceptedGreen: a pending task-code does not count', () => {
    const v = verifyAcceptedGreen([
      entry({ sub: 'task-test', mandatory: true }),
      entry({ ...acceptedGreenEntry, status: 'pending', result_attempt: { ...ATTEMPT } }),
    ])
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/pending|not done/i)
  })

  it('verifyAcceptedGreen: a --force-overridden GREEN does not count', () => {
    const v = verifyAcceptedGreen([
      entry({ sub: 'task-test', mandatory: true }),
      entry({ ...acceptedGreenEntry, evidence_status: 'overridden' }),
    ])
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/overridden|verified/i)
  })

  it('verifyAcceptedGreen: an incomplete or unarmed completion claim does not count', () => {
    for (const completion_claim of ['incomplete', 'not_provided'] as const) {
      const v = verifyAcceptedGreen([
        entry({ sub: 'task-test', mandatory: true }),
        entry({ ...acceptedGreenEntry, completion_claim }),
      ])
      expect(v.length).toBeGreaterThan(0)
    }
  })

  it('verifyAcceptedGreen: an unaccepted dispatch (no accepted_digest) does not count', () => {
    const v = verifyAcceptedGreen([
      entry({ sub: 'task-test', mandatory: true }),
      entry({ ...acceptedGreenEntry, result_attempt: { ...ATTEMPT } }),
    ])
    expect(v.length).toBeGreaterThan(0)
    expect(v.join(' ')).toMatch(/accepted|attempt|dispatch/i)
  })
})

// ── evidence freshness floor (headless per-leaf snapshot) ─────────────────
describe('snapshotEvidenceFloor + evaluateEvidenceFreshness', () => {
  let cwd: string
  let evidence: string

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harnessed-tddm-fresh-')))
    evidence = join(cwd, 'tdd-evidence.md')
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  it('a file absent at the floor is fresh by creation (red and green)', async () => {
    const floor = await snapshotEvidenceFloor(undefined)
    expect(floor.existedBefore).toBe(false)
    writeFileSync(evidence, RED_TEXT)
    expect(await evaluateEvidenceFreshness(evidence, floor, 'red')).toEqual([])
    expect(await evaluateEvidenceFreshness(evidence, floor, 'green')).toEqual([])
  })

  it('snapshot records existence + sha of a pre-dispatch artifact', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    expect(floor.existedBefore).toBe(true)
    expect(floor.path).toBe(evidence)
    expect(floor.sha256).toBe(await hashFile(evidence))
  })

  it('RED: byte-identical content untouched since the floor is STALE (the earlier-phase hole)', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    // worker does nothing — the file is exactly the pre-dispatch one. Wall-clock
    // age is irrelevant: nothing was written during the run, so it is stale even
    // if the file was created a millisecond before the floor.
    const f = await evaluateEvidenceFreshness(evidence, floor, 'red')
    expect(blocks(f)).toContain('red-evidence-stale')
  })

  it('RED: content changed since the floor is fresh (content anchor, no wall clock)', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    writeFileSync(evidence, `${RED_TEXT}\nmore detail recorded during the run.\n`)
    expect(await evaluateEvidenceFreshness(evidence, floor, 'red')).toEqual([])
  })

  it('RED: a byte-identical REWRITE still reads as stale — identical bytes demonstrate nothing about THIS run', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    // rewrite the identical bytes — filesystem mtime granularity makes "the
    // mtime moved" unreliable exactly when it would matter, so the honest
    // contract is content: this run's record must be written down
    writeFileSync(evidence, RED_TEXT)
    expect(blocks(await evaluateEvidenceFreshness(evidence, floor, 'red'))).toContain(
      'red-evidence-stale',
    )
  })

  it('GREEN: byte-identical content is NEVER fresh — actual changed evidence is required', async () => {
    writeFileSync(evidence, GREEN_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    // rewrite the identical bytes — mtime advances, but the content anchor governs GREEN
    writeFileSync(evidence, GREEN_TEXT)
    expect(blocks(await evaluateEvidenceFreshness(evidence, floor, 'green'))).toContain(
      'green-evidence-unchanged',
    )
  })

  it('GREEN: content changed since the floor passes freshness', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    writeFileSync(evidence, GREEN_TEXT)
    expect(await evaluateEvidenceFreshness(evidence, floor, 'green')).toEqual([])
  })

  it('GREEN: an untouched both-sided file from an earlier phase is stale', async () => {
    writeFileSync(evidence, GREEN_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    // worker does nothing — the both-sided record predates THIS leaf run
    expect(blocks(await evaluateEvidenceFreshness(evidence, floor, 'green'))).toContain(
      'green-evidence-unchanged',
    )
  })

  it('cross-path resolution falls back to the wall-clock floor (content anchor unavailable)', async () => {
    writeFileSync(evidence, RED_TEXT)
    const floor = await snapshotEvidenceFloor(evidence)
    const other = join(cwd, 'other-tdd-evidence.md')
    const { utimesSync } = await import('node:fs')
    const old = new Date(Date.now() - 60_000)

    // a DIFFERENT-content file backdated before the floor — the wall clock is
    // the only cross-file anchor, and it says the write did not happen in this run
    writeFileSync(other, GREEN_TEXT)
    utimesSync(other, old, old)
    expect(blocks(await evaluateEvidenceFreshness(other, floor, 'red'))).toContain(
      'red-evidence-stale',
    )
    expect(blocks(await evaluateEvidenceFreshness(other, floor, 'green'))).toContain(
      'green-evidence-stale',
    )

    // the same file written inside the window is fresh for both phases
    writeFileSync(other, GREEN_TEXT)
    expect(await evaluateEvidenceFreshness(other, floor, 'red')).toEqual([])
    expect(await evaluateEvidenceFreshness(other, floor, 'green')).toEqual([])

    // a byte-identical COPY of the pre-dispatch bytes inside the window: red reads
    // it as a rewrite, but GREEN still rejects it — copying the red record is not
    // changed evidence
    writeFileSync(other, RED_TEXT)
    expect(await evaluateEvidenceFreshness(other, floor, 'red')).toEqual([])
    expect(blocks(await evaluateEvidenceFreshness(other, floor, 'green'))).toContain(
      'green-evidence-unchanged',
    )
  })
})
