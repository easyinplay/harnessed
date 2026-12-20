// src/cli/updateReminderHookMain.ts — the SessionStart hook.
//
// Two independent jobs (Phase 84):
//
//   1. the REMINDER — "a new version is available" (reminder consent). The
//      text is only printed when the reminder consent is on.
//   2. the UPDATE NOTICE — "harnessed updated X -> Y" (the auto-update
//      consent). The notice is written by the NEW binary during the handover
//      and printed here EXACTLY once: after the print the notice is stamped
//      as consumed, so the next session stays quiet. The hook runs on every
//      session start — a notice that is never consumed would re-print the
//      whole changelog excerpt forever.
//
// A half-written notice (empty `to` — the handover has not finished filling
// it in) is never printed and never consumed: it stays pending as a
// diagnostic (R25).
//
// The output is ONE bare JSON object, not plain text. Plain stdout only
// reaches the MODEL (Claude Code documents it as "context that Claude can
// see"; codex adds it as extra developer context) — the user never sees it.
// `systemMessage` is shown to the user as a warning and carries the summary
// (the notice WITHOUT its changelog excerpt), while
// `hookSpecificOutput.additionalContext` is injected as model context and
// carries the full text. Codex rejects unknown fields (openai/codex#45999),
// so the payload carries nothing else — same shape on both hosts.

import type { SpawnOptions } from 'node:child_process'
import childProcess from 'node:child_process'
import {
  consumeAutoUpdateNotice,
  formatAutoUpdateNotice,
  formatAutoUpdateNoticeSummary,
  isPrintableAutoUpdateNotice,
} from './lib/autoUpdateNotice.js'
import {
  type AutoUpdateNotice,
  hasResumableAutoUpdateWork,
  readAutoUpdateStatus,
} from './lib/autoUpdateStatus.js'
import {
  isReminderWorkerActive,
  type ReminderIdentity,
  readReminderCache,
  shouldRefreshReminder,
} from './lib/updateReminderCache.js'

// Claude Code caps each hook-output string at 10,000 characters and replaces
// a longer one with a file path plus preview — keep a margin under that cap.
// Truncation keeps the HEAD of the text, so the version-change line (always
// the first line) survives any excerpt of any size.
const HOOK_OUTPUT_CAP = 9000

function capHookOutput(text: string): string {
  return text.length <= HOOK_OUTPUT_CAP ? text : text.slice(0, HOOK_OUTPUT_CAP)
}

interface DetachedChild {
  once(event: 'error', listener: (error: Error) => void): unknown
  unref(): void
}

export interface UpdateReminderHookOptions {
  cachePath: string
  identity: ReminderIdentity
  /** The reminder consent — may the "update available" line be printed? */
  enabled: boolean
  /** The auto-update consent — may the background worker run? */
  autoUpdate?: boolean
  /** The status file of this host — the pending notice lives in it. */
  statusPath?: string
  worker: { executable: string; args: string[] }
  now?: () => number
  write?: (text: string) => void
  spawn?: (executable: string, args: string[], options: SpawnOptions) => DetachedChild
}

export async function runUpdateReminderHook(options: UpdateReminderHookOptions): Promise<0> {
  try {
    const now = (options.now ?? Date.now)()
    const write =
      options.write ??
      ((text: string) => {
        process.stdout.write(text)
      })

    // 1. read both inputs first — the notice text and the reminder line go
    // into ONE write, so nothing is written (or consumed) piecemeal.
    //
    // The status-file read also tells the hook whether a download is waiting
    // to be RESUMED (D2) — bytes on disk from a stalled round must not wait
    // for the reminder cache's 24 h TTL before the next attempt.
    let resumable = false
    let printableNotice: AutoUpdateNotice | null = null
    if (options.statusPath) {
      try {
        const status = readAutoUpdateStatus(options.statusPath)
        const notice = status?.notice ?? null
        if (notice && isPrintableAutoUpdateNotice(notice)) printableNotice = notice
        resumable = hasResumableAutoUpdateWork(status)
      } catch {
        /* a broken status file must not break the session start */
      }
    }

    const cache = readReminderCache(options.cachePath, options.identity, now)

    // 2. assemble the two texts — user-facing summary, model-facing full
    // text. The notice comes first, then the reminder line; blocks join with
    // a single newline in both.
    const userLines: string[] = []
    const modelLines: string[] = []
    if (printableNotice) {
      userLines.push(formatAutoUpdateNoticeSummary(printableNotice))
      modelLines.push(formatAutoUpdateNotice(printableNotice))
    }
    if (options.enabled && cache?.state === 'behind') {
      // A stale record is a RETAINED observation: the version is known, but
      // the last probe failed. Say so instead of implying a fresh check.
      const known = cache.stale === true ? ' (last known)' : ''
      const line = `Harnessed update available: ${cache.installed} -> ${cache.latest}${known}. Run /harnessed-update.`
      userLines.push(line)
      modelLines.push(line)
    }

    // 3. the single write — one bare JSON object on both hosts. The notice is
    // consumed only AFTER the write SUCCEEDS: a notice that was printed but
    // not stamped is printed again next session (annoying), while a notice
    // that was stamped but never printed is lost forever (worse). A failed
    // write must not stop the worker decision below either.
    if (userLines.length > 0) {
      let written = false
      try {
        const payload = {
          systemMessage: capHookOutput(userLines.join('\n')),
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: capHookOutput(modelLines.join('\n')),
          },
        }
        write(`${JSON.stringify(payload)}\n`)
        written = true
      } catch {
        /* a closed stdout must not break the session start */
      }
      if (written && printableNotice && options.statusPath) {
        try {
          consumeAutoUpdateNotice(options.statusPath, now)
        } catch {
          /* a consume failure only re-prints the notice once more */
        }
      }
    }

    // 4. the worker — needed by EITHER consent: the reminder refresh AND the
    // automatic update both run inside it.
    //
    // `resumable` adds the second wake-up reason: a round that left bytes on
    // disk is continued in THIS session, not in the next 24 h window (R5).
    if (
      (options.enabled || options.autoUpdate) &&
      (shouldRefreshReminder(cache, now) || resumable) &&
      !isReminderWorkerActive(options.cachePath, now)
    ) {
      try {
        const spawn = options.spawn ?? childProcess.spawn
        const child = spawn(options.worker.executable, options.worker.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        })
        child.once('error', () => {})
        child.unref()
      } catch {
        /* an unavailable runtime must not break the session start */
      }
    }
  } catch {}
  return 0
}
