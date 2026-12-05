import { lstatSync } from 'node:fs'
import {
  readCurrentWorkflow,
  WorkflowStateError,
  withWorkflowEffects,
} from '../../checkpoint/state.js'
import {
  migrateRepoKeyCase,
  needsRepoKeyFold,
  readStoreAt,
} from '../../checkpoint/workflowStore.js'
import {
  getHarnessedRoot,
  legacyMigrationRoot,
  migrateLegacyHarnessedRoot,
} from '../../platform/harnessedRoot.js'
import { captureHostInstallContext } from '../../platform/hostInstallContext.js'

function pathInfo(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Protect startup writes for an ordinary workflow invocation, not the command's effects. */
export async function prepareWorkflowStartup(unpack?: () => void): Promise<void> {
  const context = captureHostInstallContext()
  let root = getHarnessedRoot()
  const legacy = legacyMigrationRoot(context)
  const legacyInfo = legacy ? pathInfo(legacy) : undefined
  if (legacyInfo && context.platform.stateRoot !== root) {
    throw new WorkflowStateError('legacy migration destination differs from the active state root')
  }
  let legacyImportRefused = false
  if (legacy && legacyInfo && !pathInfo(root)) {
    // The workflow lock creates its parent. Import before it, by atomic rename
    // into the absent native root, not by moving/merging an initialized root.
    // A concurrent initializer may win; rename cannot replace a nonempty root.
    // Never treat a legacy alias or a ledger carrying handoff identity as an import.
    if (!legacyInfo.isDirectory()) throw new WorkflowStateError('legacy state is not a directory')
    const old = await readStoreAt(legacy, true)
    if (old.handoff_claims || Object.values(old.workflows).some((slot) => slot.handoff_authority)) {
      throw new WorkflowStateError('legacy state contains handoff authority; cannot import it')
    }
    migrateLegacyHarnessedRoot(context, true)
    if (!pathInfo(root)) {
      // Phase 91 — a refused cross-device rename (EXDEV) already warned and left
      // the legacy directory in place; that is a designed retain outcome, not a
      // failed import. Ordinary commands continue with a fresh root. Anything
      // else (legacy gone, target still absent) remains fatal.
      if (!pathInfo(legacy)) throw new WorkflowStateError('legacy state was not imported')
      legacyImportRefused = true
    }
    root = getHarnessedRoot()
  }

  const store = process.platform === 'win32' ? await readStoreAt(root, true) : undefined
  if (!unpack && !(legacy && pathInfo(legacy)) && !(store && needsRepoKeyFold(store))) return
  // A refusal can be made without creating .lock. A successful probe grants no
  // permission: recheck inside the same local lock used by workflow freeze.
  await readCurrentWorkflow(true)
  await withWorkflowEffects(async () => {
    // A refused import must not re-enter here: by lock time the fresh root exists,
    // so the remnant would be misclassified as a both-exist rescue and moved to
    // .legacy-bak instead of staying at its original path.
    if (legacy && !legacyImportRefused && context.platform.stateRoot === root)
      migrateLegacyHarnessedRoot(context)
    await migrateRepoKeyCase()
    unpack?.()
  })
}
