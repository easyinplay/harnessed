// Phase 93 Finding 7 — HARNESSED_ROOT_OVERRIDE moves the state root of the CLI
// and nothing else. `harnessed update` derives every write from the install
// context (captureHostInstallContext), which never reads the override, so the
// binary swap, bin-backup, the gc after an update and the owned refresh land
// under the real home: a rehearsal that set the override changed the real
// ~/.claude on 2026-12-11. Following the override is not an option either, since
// skills and hooks live in the host home and the update would split one install
// across two roots. The command refuses while the two roots disagree.
//
// harnessed pins the variable to the context root for the children it spawns
// (withHostInstallEnv), so a smoke, identity, continuation or refresh child is
// never refused.
//
// Own module, not a new export on hostInstallContext.ts or stateRoot.ts: test
// files factory-mock both, and a new export there reaches those callers as
// undefined (project memory: mock-export-gap-extract-module).

import { resolve } from 'node:path'
import type { HostInstallContext } from '../../platform/hostInstallContext.js'

/**
 * The refusal for an update in this environment, or null when it may run.
 *
 * The override is compared with the context state root after `resolve`, so a
 * trailing separator and, on win32, forward slashes do not refuse it. Case and
 * short names are not folded: a variant that differs only there is refused, and
 * the message names both paths.
 */
export function rootOverrideRefusal(
  context: HostInstallContext,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.HARNESSED_ROOT_OVERRIDE?.trim()
  if (!override) return null
  const stateRoot = context.platform.stateRoot
  if (resolve(override) === resolve(stateRoot)) return null
  return (
    `harnessed update refuses to run: HARNESSED_ROOT_OVERRIDE is set to ${override}, which is not the state root of this install (${stateRoot}). ` +
    'The update replaces harnessed, writes its backups under that state root and refreshes the workflow skills and hooks in the host home; none of that follows HARNESSED_ROOT_OVERRIDE. ' +
    'Unset HARNESSED_ROOT_OVERRIDE to update that install. To rehearse an update, point HOME, USERPROFILE and CLAUDE_CONFIG_DIR (or CODEX_HOME) at a scratch directory instead.'
  )
}
