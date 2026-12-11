// T2.7 D-1 — the completion promise moves from the DEAD path to the LIVE path.
//
// `isComplete` (src/workflow/lib/ralphLoop.ts, 4-layer dual signal) had exactly one
// consumer: src/workflow/run.ts, i.e. `harnessed run` — the path every SKILL forbids
// ("Do NOT pipe to `harnessed run`", workflows/auto/SKILL.md). This adapter lets
// `harnessed checkpoint complete` verify the same claim. The predicate itself is
// REUSED verbatim (tests/routing + tests/workflow already cover its 4 layers); this
// file only covers the adapter: input sourcing and the three-way verdict.

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyCompletionClaim } from '../../src/checkpoint/completionClaim.js'

describe('verifyCompletionClaim', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harnessed-claim-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('no input → not_provided (the gate is unarmed; the caller warns, never blocks)', async () => {
    expect(await verifyCompletionClaim({})).toEqual({ verdict: 'not_provided', source: null })
    expect(await verifyCompletionClaim({ result: '   ' })).toEqual({
      verdict: 'not_provided',
      source: null,
    })
  })

  it('verbatim promise in raw text → complete', async () => {
    const r = await verifyCompletionClaim({ result: 'done here <promise>COMPLETE</promise>' })
    expect(r.verdict).toBe('complete')
    expect(r.source).toBe('--result')
  })

  it('think-out-loud "COMPLETE" without the wrapper → incomplete (promiseExtract disambiguation)', async () => {
    const r = await verifyCompletionClaim({ result: 'I think the task is COMPLETE in nature.' })
    expect(r.verdict).toBe('incomplete')
  })

  it('structured BLOCKED envelope → incomplete', async () => {
    const env = JSON.stringify({ subtype: 'success', structured_output: { status: 'BLOCKED' } })
    expect((await verifyCompletionClaim({ result: env })).verdict).toBe('incomplete')
  })

  it('structured COMPLETE on an ERRORED run → incomplete (a claim on a broken run is not trusted)', async () => {
    const env = JSON.stringify({
      subtype: 'error_during_execution',
      structured_output: { status: 'COMPLETE' },
    })
    expect((await verifyCompletionClaim({ result: env })).verdict).toBe('incomplete')
  })

  it('reads --result-file (Windows quoting-safe channel) and reports it as the source', async () => {
    const p = join(dir, 'out.txt')
    writeFileSync(p, '<promise>COMPLETE</promise>\n')
    const r = await verifyCompletionClaim({ resultFile: p })
    expect(r.verdict).toBe('complete')
    expect(r.source).toBe(p)
  })

  it('--result-file wins over --result when both are supplied', async () => {
    const p = join(dir, 'out.txt')
    writeFileSync(p, 'nothing here')
    const r = await verifyCompletionClaim({ result: '<promise>COMPLETE</promise>', resultFile: p })
    expect(r.verdict).toBe('incomplete')
    expect(r.source).toBe(p)
  })

  it('unreadable --result-file → incomplete, NOT not_provided (an unverifiable claim is fail-closed)', async () => {
    const r = await verifyCompletionClaim({ resultFile: join(dir, 'missing.txt') })
    expect(r.verdict).toBe('incomplete')
  })
})

// Phase 91 D2 — a result file that starts with a byte order mark.
//
// A Windows writer can prepend one unasked: EF BB BF for UTF-8, FF FE for
// UTF-16 LE, FE FF for UTF-16 BE. The attempt line is then not the first line a
// UTF-8-only decode sees, and a UTF-16 body is not text at all under it — so a
// file that carries the right attempt and the right promise still waits out
// `checkpoint complete --result-file <file> --wait <n>`.
//
// TDD: written RED. The body is decoded by its mark, a leading U+FEFF does not
// hide the first line, and `attemptDigest` stays the SHA-256 of the RAW file
// bytes, mark included — that is what the dispatch receipt binds.

const ATTEMPT_ID = '2b9d5c1e-7a4f-4e3b-9c8d-6f1a2b3c4d5e'
const OTHER_ATTEMPT_ID = '7c3e9a10-5d2b-4f8a-b1c6-0e9d8a7b6c5f'

/** [label, byte order mark, encoding]. */
const MARKS = [
  ['UTF-8', [0xef, 0xbb, 0xbf], 'utf8'],
  ['UTF-16 LE', [0xff, 0xfe], 'utf16le'],
  ['UTF-16 BE', [0xfe, 0xff], 'utf16be'],
] as const

type MarkEncoding = (typeof MARKS)[number][2]

/** `text` in `encoding`, the byte order mark prepended. UTF-16 BE has no Buffer
 *  encoding: it is the UTF-16 LE buffer with every byte pair swapped (never
 *  TextDecoder, which only ever yields UTF-8). */
function withByteOrderMark(text: string, mark: readonly number[], encoding: MarkEncoding): Buffer {
  const body = Buffer.from(text, encoding === 'utf16be' ? 'utf16le' : encoding)
  return Buffer.concat([Buffer.from(mark), encoding === 'utf16be' ? body.swap16() : body])
}

describe('verifyCompletionClaim — byte order mark', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harnessed-claim-bom-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const write = (name: string, bytes: Buffer) => {
    const file = join(dir, name)
    writeFileSync(file, bytes)
    return file
  }

  // Attempt line first, then the promise: complete, the attempt line is seen,
  // and the digest is the SHA-256 of the whole file, mark included. The same
  // mark on a file that carries ONLY the promise: complete, no attempt line.
  it.each(MARKS)('%s mark: digest binds, bare promise complete', async (_label, mark, encoding) => {
    const bytes = withByteOrderMark(
      `Checkpoint-Attempt: ${ATTEMPT_ID}\n<promise>COMPLETE</promise>\n`,
      mark,
      encoding,
    )
    const bound = await verifyCompletionClaim({
      resultFile: write('attempt.md', bytes),
      attemptId: ATTEMPT_ID,
    })
    expect(bound.verdict).toBe('complete')
    expect(bound.hasAttemptLine).toBe(true)
    expect(bound.attemptDigest).toBe(createHash('sha256').update(bytes).digest('hex'))

    const bare = await verifyCompletionClaim({
      resultFile: write(
        'promise.md',
        withByteOrderMark('<promise>COMPLETE</promise>\n', mark, encoding),
      ),
    })
    expect(bare.verdict).toBe('complete')
    expect(bare.hasAttemptLine).toBeUndefined()
  })

  // The same file offered as a different dispatch: the attempt line is still
  // seen, and no digest is bound to an id the file does not carry.
  it.each(MARKS)('%s mark: a foreign attempt binds no digest', async (_label, mark, encoding) => {
    const file = write(
      'other.md',
      withByteOrderMark(
        `Checkpoint-Attempt: ${ATTEMPT_ID}\n<promise>COMPLETE</promise>\n`,
        mark,
        encoding,
      ),
    )
    const r = await verifyCompletionClaim({ resultFile: file, attemptId: OTHER_ATTEMPT_ID })
    expect(r.hasAttemptLine).toBe(true)
    expect(r.attemptDigest).toBeUndefined()
  })

  it('UTF-16 LE mark: JSON envelope reads complete, no marker reads incomplete', async () => {
    const envelope = write(
      'envelope.md',
      withByteOrderMark(
        '{"subtype":"success","structured_output":{"status":"COMPLETE"}}',
        [0xff, 0xfe],
        'utf16le',
      ),
    )
    expect((await verifyCompletionClaim({ resultFile: envelope })).verdict).toBe('complete')

    const silent = write(
      'nomarker.md',
      withByteOrderMark('still working, no signal yet\n', [0xff, 0xfe], 'utf16le'),
    )
    expect((await verifyCompletionClaim({ resultFile: silent })).verdict).toBe('incomplete')
  })
})
