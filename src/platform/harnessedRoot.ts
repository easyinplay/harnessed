// v3.0.3 hotfix — Claude-Code-co-located state/checkpoint/audit/lock/governance roots.
//
// Problem: pre-v3.0.3 the harness rooted ALL of its own state directories at
// `process.cwd()` via the literal path `.harnessed/...`. When a user launches
// `harnessed setup` from a read-only CWD (e.g. Warp terminal default
// `C:\Program Files\Warp\`) the very first mkdir call inside a successful
// install path (`updateInstalled` → write `<cwd>/.harnessed/state.json`)
// throws `EPERM: operation not permitted, mkdir 'C:\Program Files\Warp\.harnessed'`,
// surfacing in the Step B parallel batch as the anonymous `[B] failed  ?:` line
// (Promise.allSettled rejection → fallback to `name: '?'`).
//
// Historical context:
//   - v2.0.1 already migrated `.harnessed-backup/` → `~/.harnessed/backups/`
//     via `getBackupRoot()` in `backup.ts` (sister pattern, single SoT).
//   - v3.0.2 added `getMcpSpawnCwd()` for the MCP-install spawn cwd surface.
//   - v3.0.3 generalises the migration to the **rest** of the harness-owned
//     state directories (state.json + checkpoints/ + current-workflow.json +
//     .lock + audit.log + governance.json + archive/) AND co-locates the
//     entire root under `~/.claude/harnessed/` next to `~/.claude/skills/`
//     and `~/.claude.json` — the user's Claude Code state directory is the
//     natural neighbor for the harness's Claude-Code-managing state.
//
// Solution: `getHarnessedRoot()` returns `homedir()/.claude/harnessed`
// unconditionally (sister `getBackupRoot()` v2.0.1 posture). All callers
// compose their subdir via `harnessedSubdir(name)` so the SoT is honored.
//
// Auto-migration: `migrateLegacyHarnessedRoot()` detects pre-v3.0.3
// `~/.harnessed/` (v2.0.1+ users with existing backups) and renames it
// atomically to `~/.claude/harnessed/`. Called lazily on first
// `getHarnessedRoot()` use so any harnessed CLI command triggers the move
// without requiring a re-run of `harnessed setup`.
//
// Why unconditional (no probe + fallback)? Symmetric with v2.0.1 + v3.0.2 —
// homedir is reliably writable on Win/Mac/Linux; falling back to ctx.cwd
// re-introduces the EPERM bug we are fixing. `~/.claude/` is already created
// by Claude Code itself when the user installs CC, so the parent always exists.

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { captureHostInstallContext, type HostInstallContext } from './hostInstallContext.js'
import { detectPlatform } from './platform.js'
import { shareVolume } from './volumeIdentity.js'

/**
 * Return the homedir-rooted harness state root, co-located under Claude Code's
 * state directory.
 *
 * Sister: `src/installers/lib/backup.ts:32` `getBackupRoot()` v2.0.1 and
 * `src/installers/lib/safeCwd.ts` `getMcpSpawnCwd()` v3.0.2 — same unconditional
 * homedir posture.
 *
 * Returns absolute path `<homedir>/.claude/harnessed`. Callers should use
 * `harnessedSubdir(name)` for nested directories rather than `join` directly,
 * to keep all path composition routed through the single SoT.
 *
 * Pure path composition — no filesystem side effects. Legacy directory
 * migration is performed explicitly by CLI entry points via
 * `migrateLegacyHarnessedRoot()` (called from `src/cli.ts` before any
 * subcommand runs), keeping unit tests free of fs side-effects.
 *
 * Test isolation: if `HARNESSED_ROOT_OVERRIDE` is set, return that value
 * verbatim. This is the supported mechanism for e2e tests to redirect the
 * harness root into a per-test tmpdir without polluting the real user home
 * directory. Production code never sets this env var; the override has no
 * effect on real CLI invocations.
 *
 * v9.0 Phase A: routed through the `detectPlatform()` seam — the state root is
 * now `detectPlatform().stateRoot` rather than a literal here. Behavior is
 * UNCHANGED: the claude descriptor returns `~/.claude/harnessed`, and the
 * `HARNESSED_ROOT_OVERRIDE` precedence moved into `detectPlatform()` verbatim.
 * The seam lets Phase C target a second harness without touching this SoT.
 */
export function getHarnessedRoot(): string {
  return detectPlatform().stateRoot
}

/**
 * Compose a subdirectory under the harness root. Convenience over
 * `join(getHarnessedRoot(), name)` so callers do not have to import `path`.
 *
 * Example: `harnessedSubdir('checkpoints')` →
 * `<homedir>/.claude/harnessed/checkpoints`.
 */
export function harnessedSubdir(name: string): string {
  return join(getHarnessedRoot(), name)
}

/**
 * Compose a file path under the harness root.
 *
 * Example: `harnessedFile('state.json')` →
 * `<homedir>/.claude/harnessed/state.json`.
 */
export function harnessedFile(name: string): string {
  return join(getHarnessedRoot(), name)
}

function renameLegacyRoot(source: string, target: string): boolean {
  try {
    renameSync(source, target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    console.error(
      `[harnessed] WARN: could not rename legacy state directory ${source} to ${target} (EXDEV); leaving legacy data in place`,
    )
    return false
  }
}

/**
 * Migrate the legacy `~/.harnessed/` directory (created by v2.0.1+ for
 * `backups/` and by v3.0.2 for state surfaces) to the new co-located
 * `~/.claude/harnessed/` location.
 *
 * Four cases:
 *   1. Only legacy exists  → atomic rename to new path.
 *   2. Only new exists     → no-op (already migrated or fresh install).
 *   3. Both exist          → rename legacy to `~/.harnessed.legacy-bak/`
 *                            and emit a stderr warning. Preserves user data;
 *                            avoids data loss from a clobbering merge.
 *   4. Neither exists      → no-op (fresh install).
 *
 * Sync API (renameSync) because this runs once at startup and we want the
 * harnessed root to be in its final location before any other helper composes
 * a path against it. The performance cost of a single rename is negligible.
 *
 * Cross-device renames warn and leave legacy data in place. Other filesystem
 * errors propagate so the harness fails loudly rather than writing elsewhere.
 * Idempotency is preserved by the `migrationAttempted` guard above + by
 * checking the legacy-bak sentinel before renaming a second time.
 *
 * Skips the migration entirely when `HARNESSED_ROOT_OVERRIDE` is set to a
 * nonempty value — the override redirects the caller's state root but not
 * `context.userHome`, so migrating would still mutate the real/native home.
 */
export function legacyMigrationRoot(context: HostInstallContext): string | undefined {
  if (process.env.HARNESSED_ROOT_OVERRIDE) return undefined
  return join(context.userHome, '.harnessed')
}

export function migrateLegacyHarnessedRoot(
  context: HostInstallContext = captureHostInstallContext(),
  missingTargetOnly = false,
): void {
  const legacyRoot = legacyMigrationRoot(context)
  if (!legacyRoot) return
  const newRoot = context.platform.stateRoot
  const targetParent = dirname(newRoot)

  if (!existsSync(legacyRoot)) return // cases 2 + 4: nothing to do

  if (!existsSync(newRoot)) {
    // Case 1: clean migration.
    mkdirSync(targetParent, { recursive: true })
    if (!renameLegacyRoot(legacyRoot, newRoot)) return
    console.error(
      `[harnessed] migrated legacy state directory ${legacyRoot} → ${newRoot} (v3.0.3 path change)`,
    )
    return
  }

  if (missingTargetOnly) return

  // Phase 91 — both exist across DIFFERENT volumes: this is not a reappeared
  // duplicate but the retained remnant of a cross-device (EXDEV) import refusal
  // — the rename into the new root can never succeed, so the legacy data stays
  // stranded at its original path either way. Moving it to the bak sibling
  // would only relabel the stranded copy; keep the original path instead.
  if (!shareVolume(legacyRoot, newRoot)) {
    console.error(
      `[harnessed] WARN: legacy state directory ${legacyRoot} is on a different volume than ${newRoot} and cannot be imported by rename; leaving legacy data in place — copy it manually if you need it`,
    )
    return
  }

  // Case 3: both exist — preserve legacy under a sibling bak path. If the
  // bak path already exists, a prior run already did the rescue + the legacy
  // path is somehow back; surface that clearly rather than overwriting.
  const safetyBak = join(context.userHome, '.harnessed.legacy-bak')
  if (existsSync(safetyBak)) {
    console.error(
      `[harnessed] WARN: ${legacyRoot} reappeared after a prior migration (existing bak at ${safetyBak}); leaving in place — inspect manually if needed`,
    )
    return
  }
  if (!renameLegacyRoot(legacyRoot, safetyBak)) return
  console.error(
    `[harnessed] both ${legacyRoot} and ${newRoot} existed — legacy directory preserved at ${safetyBak} (review manually if you need data from it; v3.0.3 path change)`,
  )
}
