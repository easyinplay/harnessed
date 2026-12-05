// Phase 91 — volume identity probe for rename-based migration decisions.
//
// `renameSync` fails with EXDEV across volumes, so a migration that must rename
// can never succeed when source and target live on different volumes. Comparing
// `stat.dev` is the markerless way to detect that situation: same volume id =
// a rename is at least possible; different id = it is not. Verified empirically
// on win32 (distinct stable ids per volume) and reliable on POSIX.
//
// Failure posture is CONSERVATIVE: any probe error (or an fs that reports no
// useful dev) degrades to `true` — callers keep their pre-existing same-volume
// behavior rather than widening into a new refusal.

import { statSync } from 'node:fs'

/** True when both existing paths live on the same volume (or the probe cannot prove otherwise). */
export function shareVolume(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev
  } catch {
    return true
  }
}
