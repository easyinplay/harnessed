// src/cli/lib/resultArtifact.ts — Phase 86 transport: the deterministic path a
// spawned sub writes its final result to.
//
// WHY this exists. The CC-native orchestration path (`harnessed prompt` → spawn →
// `harnessed checkpoint complete --result-file <path>`) used to treat the final
// chat message as the completion signal. Under claude-code's agent-teams mode a
// re-parented subagent's completion notification is routed to the parent and never
// reaches the orchestrator (open-gsd/gsd-core#1355), so the completion signal has
// to be an artifact the orchestrator goes and READS — never a notification it hopes
// to receive.
//
// The path is a pure function of (cwd, session, sub, optional dispatch ID).
// Managed dispatch IDs come from the ledger, not from the caller or file mtime.
// The orchestrator and sub use the same path from the generated prompt.

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'
import type { SubProgressEntryType } from '../../checkpoint/schema/currentWorkflow.v1.js'
import { activeKey, repoKey } from '../../checkpoint/workflowStore.js'
import { checkSafeSegment } from '../../manifest/lib/path-guard.js'
import { detectPlatform } from '../../platform/platform.js'

const ATTEMPT_ID = '[0-9a-f-]{36}'
const MANAGED_FILENAME = new RegExp(`\\.attempt-${ATTEMPT_ID}\\.md$`, 'i')
export type ResultAttempt = NonNullable<SubProgressEntryType['result_attempt']>

export function resultAttemptOwner(): string {
  return `${detectPlatform().id}:${activeKey()}`
}

function gitOutput(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim()
  } catch {
    return null
  }
}

export function newResultAttempt(sub: string, number: number): ResultAttempt {
  const cwd = process.cwd()
  const id = randomUUID()
  const head = gitOutput(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])
  return {
    id,
    owner: resultAttemptOwner(),
    number,
    result_file: resultArtifactPath(sub, cwd, id),
    git_head: head && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) ? head : null,
  }
}

export function matchesResultBaseline(attempt: ResultAttempt): boolean {
  return (
    attempt.git_head === null ||
    gitOutput(process.cwd(), ['merge-base', '--is-ancestor', attempt.git_head, 'HEAD']) !== null
  )
}

export function isManagedResultPath(path: string): boolean {
  return MANAGED_FILENAME.test(basename(path))
}

/** Scope digest length (hex chars). Short enough to stay readable inside a path,
 *  long enough that two sessions of one repo do not collide in practice. */
const SCOPE_HEX_LEN = 8

/** Stand-in for the missing session half of the scope key. `activeKey()` degrades
 *  to the BARE repo key when the host exposes no session id, which would collide
 *  with the repo's single-session slot; the literal keeps the two apart while
 *  staying deterministic (no clock, no randomness). */
const NO_SESSION = 'nosession'

/** 8-hex-char scope digest of the active (repo, session) slot.
 *
 *  The digest input is `activeKey()` — `repoKey::sessionId` — verbatim, so the
 *  scope moves with the ledger slot the checkpoint store already uses. When the
 *  host exposes no session id, `activeKey()` returns the bare repo key and the
 *  missing half is pinned to `nosession` rather than dropped (dropping it would
 *  make the no-session slot indistinguishable from a real one). */
export function resultArtifactScope(cwd: string = process.cwd()): string {
  const base = repoKey(cwd)
  const key = activeKey(cwd)
  const composite = key === base ? `${base}::${NO_SESSION}` : key
  return createHash('sha256').update(composite, 'utf8').digest('hex').slice(0, SCOPE_HEX_LEN)
}

/**
 * Absolute path of the result artifact for `sub`.
 *
 *  `<cwd>/.harnessed/results/<scope>/<sub>.md`
 *
 *  `sub` goes through the existing safe-segment guard first: it is a path segment
 *  built from a CLI argument, and a `../` in it must never escape the results dir.
 */
export function resultArtifactPath(
  sub: string,
  cwd: string = process.cwd(),
  attemptId?: string,
): string {
  checkSafeSegment(sub)
  if (attemptId !== undefined) checkSafeSegment(attemptId)
  const name = attemptId === undefined ? `${sub}.md` : `${sub}.attempt-${attemptId}.md`
  return resolve(cwd, '.harnessed', 'results', resultArtifactScope(cwd), name)
}
