// src/checkpoint/completionClaim.ts — T2.7 D-1: move the completion promise off the
// dead path and onto the live one.
//
// harnessed already owns a complete promise machine: `isComplete` (4-layer dual
// signal: structured status > clean-run subtype > verbatim `<promise>COMPLETE</promise>`
// fallback), `extractPromise`, `COMPLETION_SCHEMA`. Its ONLY consumer was
// src/workflow/run.ts, i.e. `harnessed run` — the path every generated SKILL forbids
// ("Do NOT pipe to `harnessed run`"). Built, tested, unreachable.
//
// This adapter re-exposes the SAME predicate to `harnessed checkpoint complete`, which
// is on the live path. The predicate is REUSED verbatim — no reimplementation, its
// existing unit tests keep covering the 4 layers.
//
// Honest scope (ECC gan-style-harness/SKILL.md:15-17): `<promise>COMPLETE</promise>` is
// a string the EVALUATED agent emits, so this gate is structurally a self-report. It
// proves the promise was made, not that the work is done. That is why it is one of
// four checks and not the guarantee by itself — the artifact existence guard, the
// D-4 boundary, and the budget/plateau damping carry the parts a self-report cannot.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isComplete } from '../workflow/lib/ralphLoop.js'

const ATTEMPT_PREFIX = 'Checkpoint-Attempt: '

export function resultAttemptLine(id: string): string {
  return `${ATTEMPT_PREFIX}${id}`
}

/** 'not_provided' — no claim was supplied; the caller WARNS (back-compat: callers
 *      predating this flag must keep working).
 *  'incomplete'   — a claim was supplied and failed the predicate, OR was supplied as
 *      a file that could not be read. Unverifiable is treated as failed (fail-closed):
 *      pointing the gate at a missing file must not be a way to pass it.
 *  'complete'     — the predicate accepted it. */
export type ClaimVerdict = 'complete' | 'incomplete' | 'not_provided'

export interface ClaimInput {
  /** Raw subagent final output, or the SDK result envelope JSON. */
  result?: string
  /** Path to the same, for callers that cannot safely quote it (Windows). Wins
   *  over `result` when both are given. */
  resultFile?: string
  /** Checkpoint-only binding; SDK completion does not supply this. */
  attemptId?: string
}

export interface ClaimResult {
  verdict: ClaimVerdict
  /** Where the text came from — the file path, or '--result'; null when unprovided. */
  source: string | null
  /** Presence of a managed claim, or proof of its exact attempt and accepted bytes. */
  hasAttemptLine?: true
  attemptDigest?: string
}

export async function verifyCompletionClaim(input: ClaimInput): Promise<ClaimResult> {
  if (input.resultFile) {
    let bytes: Buffer
    try {
      bytes = await readFile(input.resultFile)
    } catch {
      return { verdict: 'incomplete', source: input.resultFile }
    }
    const text = bytes.toString('utf8')
    const lines = text.split(/\r?\n/).filter((line) => line.startsWith(ATTEMPT_PREFIX))
    return {
      verdict: isComplete(text) ? 'complete' : 'incomplete',
      source: input.resultFile,
      ...(lines.length > 0 && { hasAttemptLine: true }),
      ...(input.attemptId &&
        lines.length === 1 &&
        lines[0] === resultAttemptLine(input.attemptId) && {
          attemptDigest: createHash('sha256').update(bytes).digest('hex'),
        }),
    }
  }
  if (typeof input.result === 'string' && input.result.trim() !== '') {
    return {
      verdict: isComplete(input.result) ? 'complete' : 'incomplete',
      source: '--result',
      ...(input.result.split(/\r?\n/).some((line) => line.startsWith(ATTEMPT_PREFIX)) && {
        hasAttemptLine: true,
      }),
    }
  }
  return { verdict: 'not_provided', source: null }
}
