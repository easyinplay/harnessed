// src/checkpoint/engineHook.ts — Phase 3.1 W3 T3.2 (W-01 orchestrator promote PRIMARY).
// Extracted from engine.ts to keep engine.ts ≤200L Karpathy hard limit clean.
// Single responsibility: bridge engine.ts events → current-workflow.json +
// checkpoint.json double-write. Analog: src/routing/lib/sdkReconcile.ts ≤56L
// (Phase 2.2 helper extract pattern for testability).
// D-04 WIRE-IN LOCKED + W-04 mitigation (phaseId="unknown" warn-only fail-loud).
//
// v3.0.3 — checkpoint + archive path routed through `getHarnessedRoot()` SoT
// (homedir-rooted; EPERM-free in read-only CWD). Sister v2.0.1 backup pattern.

import { SCHEMA_VERSIONS } from '../types/schemaVersion.js'
import { hasLegacyFailedTask } from './failure.js'
import { ownerPath } from './ownerPath.js'
import {
  activate as stateActivate,
  complete as stateComplete,
  withWorkflowEffects,
} from './state.js'
import { writeCheckpoint } from './template.js'

export interface EngineCheckpointHookCtx {
  phaseId: string
  sessionId?: string
  status: 'active' | 'complete' | 'failed' // 'paused' goes through sigintTrap.ts (W4)
  lastTask?: string
  keyDecisions?: string[]
  canonicalRefs?: string[]
  /** v5.0 Spec 1 — when false, write the per-sub checkpoint envelope but DO NOT
   *  transition the workflow status to 'complete' (the master chain still has
   *  pending subs; completing one sub must not flip the whole chain). Default true
   *  preserves engine.ts runRouting behavior (one phase = whole workflow done). */
  transitionWorkflowComplete?: boolean
}

/** Activate workflow + return projected checkpoint path on phase start.
 *  Lock acquired transitively via stateActivate → writeCurrentWorkflow
 *  (sister W-01 PLAN-CHECK resolve Path A: state.ts self-locks; no double-lock). */
export async function activatePhase(phaseId: string): Promise<{ checkpointPath: string }> {
  const checkpointPath = ownerPath('checkpoints', [`${phaseId}.json`])
  await stateActivate(phaseId, checkpointPath)
  return { checkpointPath }
}

/** Write final checkpoint envelope + transition workflow status='complete' on success.
 *  Lock acquired transitively via stateComplete → writeCurrentWorkflow
 *  (sister W-01 PLAN-CHECK resolve Path A: state.ts self-locks; no double-lock). */
export async function completePhase(ctx: EngineCheckpointHookCtx): Promise<void> {
  // CLI leaf completion and failure already own the workflow lock.
  // v5.0 Spec 1 — only flip workflow status when this completion finishes the
  // whole chain. transitionWorkflowComplete defaults to true (engine.ts path);
  // checkpoint.ts passes false while the ledger still has pending subs (and on
  // fail) so the workflow stays 'active'.
  const publish = () => publishPhaseCheckpoint(ctx)
  if (ctx.transitionWorkflowComplete === false) await withWorkflowEffects(publish)
  else await stateComplete(publish)
}

function publishPhaseCheckpoint(ctx: EngineCheckpointHookCtx): void {
  if (ctx.phaseId === 'unknown') {
    console.error(
      `[harnessed] WARN engineHook: phaseId="unknown" — checkpoint paths fall back to ${ownerPath('checkpoints', ['unknown.json'])} (Karpathy fail-loud non-blocking; W-04 mitigation)`,
    )
  }
  writeCheckpoint({
    schemaVersion: SCHEMA_VERSIONS.checkpoint,
    phase: ctx.phaseId,
    status: ctx.status === 'failed' || hasLegacyFailedTask(ctx.lastTask) ? 'failed' : ctx.status,
    last_task: ctx.lastTask ?? 'engine.runRouting complete',
    key_decisions: ctx.keyDecisions ?? [],
    canonical_refs: ctx.canonicalRefs ?? [],
    ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
    cwd: process.cwd(),
    timestamp: new Date().toISOString(),
    archive_path: `${ownerPath('archive', [`phase-${ctx.phaseId}`])}/`,
  })
}
