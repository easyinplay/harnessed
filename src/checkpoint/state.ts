// Phase 3.1 W1 T1.3 — workflow state machine (D-02 KARPATHY 3-state, no FSM
// lib). Sister of `src/workflow/loadPhases.ts` (Value.Check validate-and-throw).
// Persists singleton state to `<harnessed-root>/current-workflow.json`. Hard limit
// ≤ 80L per D-02 (3 transitions + read/write helpers).
// Phase 5.1 W2 T2.2 — R10.2 concurrent write lock (D-05+D-06+D-07+D-08 LOCKED)
// proper-lockfile dir-level lock `<harnessed-root>/.lock` wraps writeCurrentWorkflow.
// W-01 PLAN-CHECK Path A: state.ts self-locks; engineHook acquires transitively.
//
// v3.0.3 hotfix — state + lock path migrated from `<cwd>/.harnessed/...` to
// `<homedir>/.harnessed/...` via `getHarnessedRoot()` SoT. Sister v2.0.1
// backup-root migration verbatim — EPERM-free when user CWD is read-only.

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Value } from '@sinclair/typebox/value'
import lockfile from 'proper-lockfile'
import { getHarnessedRoot, harnessedFile } from '../platform/harnessedRoot.js'
import {
  descriptorForConfiguredHome,
  isHostId,
  resolveHostWithReason,
} from '../platform/platform.js'
import { SCHEMA_VERSIONS } from '../types/schemaVersion.js'
import { writeFileAtomic } from './atomicWrite.js'
import { ownerPath } from './ownerPath.js'
import { HANDOFF_SESSION_ID_PATTERN, HANDOFF_UUID_PATTERN } from './schema/currentWorkflow.v1.js'
import {
  CurrentWorkflowV1,
  type CurrentWorkflowV1Type,
  type SubProgressEntryType,
} from './schema/index.js'
import {
  activeKey,
  type HandoffClaimType,
  normalizeRepoKey,
  readRecoveryStore,
  readStoreAt,
  readStoreRaw,
  repoKey,
  type WorkflowStoreV1Type,
  writeStoreRaw,
} from './workflowStore.js'

// v3.0.3 — lazy path resolution so HARNESSED_ROOT_OVERRIDE in e2e tests
// applies before the first write (module-level const captured the path
// at import time, before the test set the env var).
function statePath(): string {
  return harnessedFile('current-workflow.json')
}
function lockTarget(): string {
  return getHarnessedRoot()
}
function lockOpts() {
  return {
    stale: 10_000,
    retries: { retries: 20, factor: 1.3, minTimeout: 50, maxTimeout: 250, randomize: true },
    lockfilePath: harnessedFile('.lock'),
  }
}

export class WorkflowStateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowStateError'
  }
}

/** Thrown when another harnessed process holds the harness-root `.lock` (D-06 LOCKED). */
export class LockHeldError extends Error {
  constructor() {
    super(
      `another harnessed process holds the lock at ${harnessedFile('.lock')} — wait or kill stale process (try: harnessed status)`,
    )
    this.name = 'LockHeldError'
    Object.setPrototypeOf(this, LockHeldError.prototype)
  }
}

/** Acquire dir-level lock then run fn(); release in finally (D-05+D-06+D-08).
 *  v3.0.3: lock target is the homedir-rooted harness root (ensures the lock
 *  directory exists before proper-lockfile tries to write `.lock` into it —
 *  proper-lockfile will fail if the lockfilePath parent does not exist). */
const lockScope = new AsyncLocalStorage<{ root: string; held: boolean }>()

async function withLock<T>(fn: () => Promise<T>, existingRootOnly = false): Promise<T> {
  const target = lockTarget()
  // Ensure the harness root exists before proper-lockfile tries to write.
  if (!existingRootOnly) await mkdir(target, { recursive: true })
  let release: (() => Promise<void>) | undefined
  try {
    release = await lockfile.lock(target, lockOpts())
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOCKED') throw new LockHeldError()
    throw e
  }
  const scope = { root: target, held: true }
  try {
    return await lockScope.run(scope, fn)
  } finally {
    scope.held = false
    await release?.()
  }
}

async function withLocalLock<T>(fn: () => Promise<T>): Promise<T> {
  const scope = lockScope.getStore()
  return scope?.held && scope.root === lockTarget() ? fn() : withLock(fn)
}

/** Fence effectful publication even when its caller already owns this lock. */
export async function withWorkflowEffects<T>(
  fn: (workflow: CurrentWorkflowV1Type | null) => T | Promise<T>,
): Promise<T> {
  return withLocalLock(async () => fn(await readCurrentWorkflow(true)))
}

/** Read state; returns null on missing/corrupt/unknown-version (CD-5 rule (b)
 *  fail-soft). Throws only via writeCurrentWorkflow on known-version drift. */
export async function readCurrentWorkflow(
  forMutation = false,
  recovery = false,
): Promise<CurrentWorkflowV1Type | null> {
  // Phase 15 — resolve the active repo's slot from the per-repo multi-workflow
  // store. readStoreRaw validates the store (each slot is a CurrentWorkflowV1),
  // returns an empty store when workflows.json is missing/corrupt (issue #10 — it
  // no longer reads the unkeyed legacy singleton), so CD-5 fail-soft null holds.
  if (forMutation) return writableWorkflow(await readStoreAt(getHarnessedRoot(), true))
  const store = recovery ? await readRecoveryStore() : await readStoreRaw()
  // Phase 34 (Spec 2/D) — prefer this session's composite slot; fall back to the
  // bare repoKey slot so an in-flight workflow started without session-scoping
  // stays visible. With no session id, activeKey()===repoKey() → the fallback
  // branch is redundant and byte-identical to the pre-Phase-34 single slot.
  return store.workflows[activeKey()] ?? store.workflows[repoKey()] ?? null
}

function writableWorkflow(store: WorkflowStoreV1Type): CurrentWorkflowV1Type | null {
  const base = repoKey()
  const key = activeKey()
  const slot = store.workflows[key] ?? store.workflows[base] ?? null
  if (slot?.handoff_authority?.frozen) {
    throw new WorkflowStateError('workflow source is frozen for handoff')
  }
  if (
    slot?.handoff_authority &&
    (key !== `${base}::${slot.handoff_authority.session_id}` ||
      slot !== store.workflows[key] ||
      resolveHostWithReason().descriptor.id !== slot.handoff_authority.host)
  ) {
    throw new WorkflowStateError('handoff workflow requires its exact session slot')
  }
  if (
    !store.workflows[key] &&
    Object.values(store.handoff_claims ?? {}).some(
      (claim) =>
        claim.repo_key === base && (key === `${base}::${claim.target_session_id}` || key === base),
    )
  ) {
    throw new WorkflowStateError('cannot recreate a pruned handoff claim')
  }
  if (
    !slot &&
    key === base &&
    Object.entries(store.workflows).some(
      ([k, wf]) => k.startsWith(`${base}::`) && wf.handoff_authority,
    )
  ) {
    throw new WorkflowStateError('handoff workflow requires its exact session slot')
  }
  return slot
}

/** Lock-FREE write kernel: self-validate (loadPhases.ts pattern) + create parent
 *  dir + atomic write. The caller MUST already hold the dir-level lock — this is
 *  the shared inner body of `writeCurrentWorkflow` (lock → kernel) and
 *  `mutateSubProgress` (lock → read → fn → kernel). Keeping it lock-free is what
 *  lets `mutateSubProgress` do a single-lock read-modify-write without the
 *  double-lock deadlock that proper-lockfile (non-reentrant) would otherwise
 *  cause (pre-v4 review C5 lost-update fix). */
async function writeCurrentWorkflowUnlocked(input: CurrentWorkflowV1Type): Promise<void> {
  // Every slot write goes through here, so this is the one place the per-slot
  // activity stamp can be kept honest (see the schema's updated_at note).
  const s: CurrentWorkflowV1Type = { ...input, updated_at: new Date().toISOString() }
  if (!Value.Check(CurrentWorkflowV1, s)) {
    const errs = [...Value.Errors(CurrentWorkflowV1, s)].map((e) => e.message).join('; ')
    throw new WorkflowStateError(`current-workflow schema validation failed: ${errs}`)
  }
  // Phase 15 — write into the active repo's slot in the per-repo store. The
  // store IS the SoT (one write path → no stale-index drift; fixes rogue F4/F5).
  const store = await readStoreAt(getHarnessedRoot(), true)
  writableWorkflow(store)
  // Phase 34 — write into this session's composite slot (bare repoKey when no
  // session id). No migration of a pre-existing bare slot: the read-fallback
  // covers it until this session-keyed slot exists, then shadows it.
  const key = activeKey()
  const authority = store.workflows[key]?.handoff_authority
  if (authority && s.handoff_authority?.run_id !== authority.run_id) {
    throw new WorkflowStateError('cannot replace a --handoff-ready workflow run')
  }
  store.workflows[key] = s
  await writeStoreRaw(store)
  // Enrolled runs must never publish an unkeyed copy.
  if (s.handoff_authority) return
  // D7 mirror — write the active envelope to the legacy singleton as a WRITE-ONLY
  // artifact: a one-release rollback anchor (a code revert to a pre-Phase-15
  // harnessed still finds current data) and the source `harnessed eval record
  // --from <harness-root>` reads. issue #10 — readStoreRaw NO LONGER reads this
  // file back, so the unkeyed global singleton can never be attributed to a repo
  // (the cross-repo leak). The harness-root dir already exists (withLock mkdir +
  // writeStoreRaw mkdir).
  await writeFileAtomic(statePath(), JSON.stringify(s, null, 2))
}

/** Write state with self-validate (loadPhases.ts pattern); creates parent dir;
 *  acquires dir-level lock (D-05+D-08) before writeFile (R10.2 concurrent safety). */
export async function writeCurrentWorkflow(s: CurrentWorkflowV1Type): Promise<void> {
  await withLock(() => writeCurrentWorkflowUnlocked(s))
}

/** v5.0 Spec 1 (ADR-0033) — atomic read-modify-write of the sub-progress ledger.
 *  The read + transform + write happen inside a SINGLE `withLock` so concurrent
 *  `checkpoint complete`/`fail` calls cannot lost-update each other (pre-v4 review
 *  C5: locking only the write, not the read, drops the loser's update).
 *
 *  `fn` receives the current ledger array (`sub_progress ?? []`) and returns the
 *  next array (e.g. a `markSub(...)` result). No-ops if there is no active
 *  workflow record (nothing seeded yet) — returns silently, sister to
 *  `pause()`/`complete()` graceful no-op. */
export async function mutateSubProgress(
  fn: (entries: SubProgressEntryType[]) => SubProgressEntryType[],
): Promise<void> {
  await withLock(async () => {
    const s = await readCurrentWorkflow(true)
    if (!s) return
    const next = fn(s.sub_progress ?? [])
    await writeCurrentWorkflowUnlocked({ ...s, sub_progress: next })
  })
}

/** Locked read-modify-write of the WHOLE current-workflow record.
 *
 *  The sibling of `mutateSubProgress` for callers that change more than the
 *  ledger. Before this existed those callers read a snapshot outside the lock and
 *  wrote `{ ...snapshot, <change> }` back through `writeCurrentWorkflow`, which
 *  replaces the record wholesale — so anything written between the read and the
 *  write was silently rolled back. `checkpoint reopen` did exactly that to
 *  ITSELF: it reopened the sub via `mutateSubProgress`, then wrote the pre-reopen
 *  snapshot back to flip status to active, restoring `done` on the very path
 *  (a verify rejection arriving after the chain closed) reopen exists for.
 *
 *  Returning the same record skips the write. The optional missing-record handler
 *  and async transform both run inside the lock and must not re-enter it. */
export async function mutateWorkflow(
  fn: (s: CurrentWorkflowV1Type) => CurrentWorkflowV1Type | Promise<CurrentWorkflowV1Type>,
  onMissing?: () => void | Promise<void>,
): Promise<void> {
  await withLock(async () => {
    const s = await readCurrentWorkflow(true)
    if (!s) {
      await onMissing?.()
      return
    }
    const next = await fn(s)
    if (next !== s) await writeCurrentWorkflowUnlocked(next)
  })
}

/** Phase 22 — locked read-modify-write of the WHOLE per-repo store (used for the
 *  `retro_meta` sidecar, which lives at the store level so it survives the fresh
 *  envelope `activate()` writes each phase). Single `withLock` read→fn→write so it
 *  cannot lost-update a concurrent envelope write. No-op-safe: `fn` gets the parsed
 *  store (empty when none) and returns the next store. */
export async function mutateStore(
  fn: (store: WorkflowStoreV1Type) => WorkflowStoreV1Type,
): Promise<void> {
  await withLocalLock(async () => {
    const store = await readStoreAt(getHarnessedRoot(), true)
    writableWorkflow(store)
    const frozen = Object.entries(store.workflows)
      .filter(([, slot]) => slot.handoff_authority?.frozen)
      .map(([key, slot]) => [key, JSON.stringify(slot)] as const)
    const next = fn(store)
    if (frozen.some(([key, slot]) => JSON.stringify(next.workflows[key]) !== slot)) {
      throw new WorkflowStateError('cannot change a frozen handoff source slot')
    }
    if (next !== store) await writeStoreRaw(next)
  })
}

/** Publish the exact slot, run identity and initial progress in one store write. */
export async function enrollHandoffRun(
  phase: string,
  entries: SubProgressEntryType[],
): Promise<string> {
  const { descriptor, reason } = resolveHostWithReason()
  const { id: host, sessionIdEnv } = descriptor
  const sid = sessionIdEnv ? process.env[sessionIdEnv] : undefined
  if (
    !isHostId(host) ||
    !sid ||
    !new RegExp(HANDOFF_SESSION_ID_PATTERN).test(sid) ||
    (reason.kind !== 'host-session-env' && reason.kind !== 'env-platform') ||
    process.env.HARNESSED_HEADLESS === '1'
  ) {
    throw new WorkflowStateError(
      '--handoff-ready requires an exact live session on the active host',
    )
  }
  const base = repoKey()
  if (base.includes('::'))
    throw new WorkflowStateError('ambiguous repository key for --handoff-ready')
  const key = `${base}::${sid}`
  const checkpointPath = ownerPath('checkpoints', [`${phase}.json`], key)
  const now = new Date().toISOString()
  const slot: CurrentWorkflowV1Type = {
    schemaVersion: SCHEMA_VERSIONS.currentWorkflow,
    phase,
    status: 'active',
    last_checkpoint_path: checkpointPath,
    started_at: now,
    updated_at: now,
    sub_progress: entries,
    handoff_authority: { run_id: randomUUID(), host, session_id: sid },
  }
  if (!Value.Check(CurrentWorkflowV1, slot)) {
    throw new WorkflowStateError('--handoff-ready requires a valid --plan ledger')
  }
  await withLock(async () => {
    const store = await readStoreAt(getHarnessedRoot(), true)
    const occupied = Object.keys(store.workflows).some((existing) => {
      const separator = existing.indexOf('::')
      const canonical =
        separator < 0
          ? normalizeRepoKey(existing)
          : normalizeRepoKey(existing.slice(0, separator)) + existing.slice(separator)
      return canonical === key || canonical === base
    })
    if (
      occupied ||
      Object.values(store.handoff_claims ?? {}).some(
        (claim) => claim.repo_key === base && claim.target_session_id === sid,
      )
    ) {
      throw new WorkflowStateError('an exact or bare workflow slot already exists or was claimed')
    }
    store.workflows[key] = slot
    if (store.intents) {
      delete store.intents[key]
      delete store.intents[base]
    }
    await writeStoreRaw(store)
  })
  return checkpointPath
}

// Resolve the existing prefix, but never create the other host's root.
async function canonicalHandoffRoot(path: string, allowMissing = false): Promise<string> {
  // Phase 91 D1 — compare in the native separator spelling: Git Bash hands a
  // root over as `C:/…` and a shell variable often carries a trailing
  // separator, and neither names a different directory. The refusal still
  // prints the path as it was given.
  const native = process.platform === 'win32' ? path.replaceAll('/', '\\') : path
  // One trailing separator is dropped, but never a root's own (`C:\`, `C:/`, `/`):
  // what is left of those is not absolute, or is still a bare separator.
  const body = native.endsWith(sep) ? native.slice(0, -1) : native
  const spelled = isAbsolute(body) && !body.endsWith(sep) ? body : native
  if (
    path.includes('\0') ||
    !isAbsolute(spelled) ||
    resolve(spelled) !== spelled ||
    (process.platform === 'win32' && spelled.startsWith('\\\\'))
  ) {
    throw new WorkflowStateError(`malformed handoff root: ${path}`)
  }
  let entry: Awaited<ReturnType<typeof lstat>>
  try {
    entry = await lstat(spelled)
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(spelled)
    if (parent === spelled) throw error
    return join(await canonicalHandoffRoot(parent, true), basename(spelled))
  }
  const canonical = await realpath(spelled)
  if (!entry.isDirectory() || normalizeRepoKey(spelled) !== normalizeRepoKey(canonical)) {
    throw new WorkflowStateError('handoff root is not a canonical directory')
  }
  return canonical
}

async function assertHandoffLedgerFile(root: string): Promise<void> {
  const file = await lstat(join(root, 'workflows.json')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (file && (!file.isFile() || file.nlink !== 1)) {
    throw new WorkflowStateError('handoff ledger must be a regular, unaliased file')
  }
}

function distinctHandoffRoots(source: string, target: string): boolean {
  const a = normalizeRepoKey(source)
  const b = normalizeRepoKey(target)
  return a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep)
}

async function checkHandoffClaimRoots(source: string, target: string, configured: string) {
  const src = await canonicalHandoffRoot(source, true)
  const dest = await canonicalHandoffRoot(target, true)
  if (!distinctHandoffRoots(src, dest)) {
    throw new WorkflowStateError('handoff requires separate host roots')
  }
  if (normalizeRepoKey(dest) !== normalizeRepoKey(await canonicalHandoffRoot(configured, true))) {
    throw new WorkflowStateError('active root is not the configured handoff target root')
  }
  return { src, dest }
}

async function assertHandoffLockPath(root: string): Promise<void> {
  const lock = await lstat(join(root, '.lock')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (lock && !lock.isDirectory()) throw new WorkflowStateError('invalid handoff destination lock')
}

async function hasHandoffConflict(
  store: WorkflowStoreV1Type,
  base: string,
  session: string,
  runId: string,
  allowed?: string,
): Promise<boolean> {
  for (const [key, slot] of Object.entries(store.workflows)) {
    if (key === allowed) continue
    if (slot.handoff_authority?.run_id === runId) return true
    const [repo, sid, archive] = key.split('::')
    if (!repo || (sid && (sid !== session || archive))) continue
    if (normalizeRepoKey(repo) === base) return true
    if (!isAbsolute(repo) || (process.platform === 'win32' && repo.startsWith('\\\\'))) continue
    try {
      if (normalizeRepoKey(await realpath(repo)) === base) return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }
  return false
}

function pendingHandoffAttempt(slot: CurrentWorkflowV1Type): boolean {
  return (
    slot.sub_progress?.some(
      (e) => e.result_attempt && !(e.status === 'done' && e.result_attempt.accepted_digest),
    ) ?? false
  )
}

/** Only the destination lock is acquired. A prepared source is immutable to
 * compatible writers, so no cross-root lock or acknowledgement is needed. */
export async function claimHandoff(from: string, transferId: string): Promise<HandoffClaimType> {
  const { descriptor, reason } = resolveHostWithReason()
  const { id: host, sessionIdEnv } = descriptor
  const sid = sessionIdEnv ? process.env[sessionIdEnv] : undefined
  if (
    !isHostId(host) ||
    !sid ||
    !new RegExp(HANDOFF_SESSION_ID_PATTERN).test(sid) ||
    (reason.kind !== 'host-session-env' && reason.kind !== 'env-platform') ||
    process.env.HARNESSED_HEADLESS === '1'
  ) {
    throw new WorkflowStateError('handoff claim requires an exact live destination session')
  }
  if (!isHostId(from) || from === host || !new RegExp(HANDOFF_UUID_PATTERN).test(transferId)) {
    throw new WorkflowStateError(
      'handoff claim requires --from <opposite host> and a valid transfer ID',
    )
  }
  const base = repoKey()
  if (base.includes('::') || normalizeRepoKey(await realpath(base)) !== base) {
    throw new WorkflowStateError('handoff requires a canonical repository key')
  }
  const key = `${base}::${sid}`
  const source = descriptorForConfiguredHome(from)
  const target = getHarnessedRoot()
  const roots = () => checkHandoffClaimRoots(source.stateRoot, target, descriptor.stateRoot)
  await canonicalHandoffRoot(source.homeDir, true)
  await canonicalHandoffRoot(descriptor.homeDir, true)
  await roots()
  await assertHandoffLedgerFile(target)
  await assertHandoffLockPath(target)

  return withLock(async () => {
    const { src, dest } = await roots()
    await assertHandoffLedgerFile(dest)
    const store = await readStoreAt(dest, true)
    const receipt = store.handoff_claims?.[transferId]
    if (receipt) {
      if (
        receipt.repo_key !== base ||
        receipt.target_session_id !== sid ||
        receipt.source_host !== from ||
        receipt.target_host !== host ||
        normalizeRepoKey(receipt.source_root) !== normalizeRepoKey(src) ||
        normalizeRepoKey(receipt.target_root) !== normalizeRepoKey(dest)
      ) {
        throw new WorkflowStateError(
          'handoff transfer already claimed by another destination identity',
        )
      }
      return receipt
    }

    // Read only after acquiring the destination lock, not from a stale pre-lock snapshot.
    await assertHandoffLedgerFile(src)
    const sourceStore = await readStoreAt(src, true)
    const candidates = Object.entries(sourceStore.workflows).filter(
      ([, slot]) => slot.handoff_authority?.frozen?.transfer_id === transferId,
    )
    const [sourceKey, slot] = candidates[0] ?? []
    const authority = slot?.handoff_authority
    const frozen = authority?.frozen
    if (
      candidates.length !== 1 ||
      !slot ||
      !authority ||
      !frozen ||
      sourceKey !== `${base}::${authority.session_id}` ||
      authority.host !== from ||
      frozen.repo_key !== base ||
      frozen.target_host !== host ||
      normalizeRepoKey(frozen.source_root) !== normalizeRepoKey(src) ||
      normalizeRepoKey(frozen.target_root) !== normalizeRepoKey(dest) ||
      slot.status !== 'active' ||
      !slot.sub_progress?.length ||
      pendingHandoffAttempt(slot)
    ) {
      throw new WorkflowStateError(
        'no matching prepared handoff for this host, root and repository',
      )
    }
    if (
      await hasHandoffConflict(sourceStore, base, authority.session_id, authority.run_id, sourceKey)
    ) {
      throw new WorkflowStateError('conflicting source workflow slot')
    }
    if (
      (await hasHandoffConflict(store, base, sid, authority.run_id)) ||
      Object.values(store.handoff_claims ?? {}).some(
        (claim) =>
          claim.run_id === authority.run_id ||
          (claim.repo_key === base && claim.target_session_id === sid),
      )
    ) {
      throw new WorkflowStateError('destination workflow slot is occupied or already claimed')
    }
    const claimedAt = new Date().toISOString()
    const claim: HandoffClaimType = {
      run_id: authority.run_id,
      repo_key: base,
      source_host: from,
      source_root: src,
      target_host: host,
      target_root: dest,
      target_session_id: sid,
      claimed_at: claimedAt,
    }
    store.workflows[key] = {
      ...slot,
      updated_at: claimedAt,
      handoff_authority: { host, session_id: sid, run_id: authority.run_id },
      sub_progress: slot.sub_progress.map((entry) =>
        entry.result_attempt ? { ...entry, result_attempt: null } : entry,
      ),
    }
    store.handoff_claims = { ...store.handoff_claims, [transferId]: claim }
    await writeStoreRaw(store)
    return claim
  })
}

export async function freezeHandoffSource(to: string): Promise<string> {
  const { descriptor, reason } = resolveHostWithReason()
  const { id: host, sessionIdEnv } = descriptor
  const sid = sessionIdEnv ? process.env[sessionIdEnv] : undefined
  if (
    !isHostId(host) ||
    !sid ||
    !new RegExp(HANDOFF_SESSION_ID_PATTERN).test(sid) ||
    (reason.kind !== 'host-session-env' && reason.kind !== 'env-platform') ||
    process.env.HARNESSED_HEADLESS === '1'
  ) {
    throw new WorkflowStateError('handoff requires an exact live source session')
  }
  if (!isHostId(to) || to === host)
    throw new WorkflowStateError('handoff requires the opposite host')
  const target = descriptorForConfiguredHome(to)
  const requestedRoot = getHarnessedRoot()
  await canonicalHandoffRoot(requestedRoot)
  const base = repoKey()
  if (base.includes('::') || normalizeRepoKey(await realpath(base)) !== base) {
    throw new WorkflowStateError('handoff requires a canonical repository key')
  }
  const key = `${base}::${sid}`
  return withLock(async () => {
    const sourceRoot = await canonicalHandoffRoot(requestedRoot)
    await canonicalHandoffRoot(target.homeDir, true)
    const targetRoot = await canonicalHandoffRoot(target.stateRoot, true)
    const source = normalizeRepoKey(sourceRoot)
    const dest = normalizeRepoKey(targetRoot)
    if (source === dest || source.startsWith(dest + sep) || dest.startsWith(source + sep)) {
      throw new WorkflowStateError('handoff requires separate host roots')
    }
    const configuredSource = await canonicalHandoffRoot(
      descriptorForConfiguredHome(host).stateRoot,
      true,
    )
    if (normalizeRepoKey(configuredSource) !== source) {
      throw new WorkflowStateError('active root is not the configured handoff source root')
    }
    const store = await readStoreAt(sourceRoot, true)
    const slot = store.workflows[key]
    const authority = slot?.handoff_authority
    if (!slot || authority?.host !== host || authority.session_id !== sid) {
      throw new WorkflowStateError('handoff requires the exact enrolled source slot')
    }
    const frozen = authority.frozen
    if (frozen) {
      if (
        frozen.target_host === to &&
        frozen.repo_key === base &&
        normalizeRepoKey(frozen.source_root) === source &&
        normalizeRepoKey(frozen.target_root) === dest
      )
        return frozen.transfer_id
      throw new WorkflowStateError('source already frozen; cannot retarget handoff')
    }
    if (
      Object.values(store.handoff_claims ?? {}).some((claim) => claim.run_id === authority.run_id)
    ) {
      throw new WorkflowStateError('a claimed handoff cannot be handed off again')
    }
    if (slot.status !== 'active') throw new WorkflowStateError('handoff source is not active')
    if (await hasHandoffConflict(store, base, sid, authority.run_id, key)) {
      throw new WorkflowStateError('conflicting source workflow slot')
    }
    if (pendingHandoffAttempt(slot)) {
      throw new WorkflowStateError('handoff source has an unsettled managed attempt')
    }
    const transferId = randomUUID()
    store.workflows[key] = {
      ...slot,
      handoff_authority: {
        ...authority,
        frozen: {
          transfer_id: transferId,
          source_root: sourceRoot,
          target_host: to,
          target_root: targetRoot,
          repo_key: base,
        },
      },
    }
    await writeStoreRaw(store)
    return transferId
  }, true)
}

/** Transition 1/3 — start a new workflow for `phase`. */
export async function activate(phase: string, checkpointPath: string | null = null): Promise<void> {
  await writeCurrentWorkflow({
    schemaVersion: SCHEMA_VERSIONS.currentWorkflow,
    phase,
    status: 'active',
    last_checkpoint_path: checkpointPath,
    started_at: new Date().toISOString(),
  })
}

/** Transition 2/3 — pause active workflow; preserves started_at. */
export async function pause(publish?: () => void): Promise<void> {
  // Locked RMW: an unlocked read here lost-updated any concurrent
  // `checkpoint complete` that landed between the read and the write — and the
  // SIGINT trap calls pause() while other writers may still be running.
  await mutateWorkflow((s) => {
    publish?.()
    return { ...s, status: 'paused', paused_at: new Date().toISOString() }
  }, publish)
}

/** Transition 3/3 — complete active/paused workflow; preserves timestamps. */
export async function complete(publish?: () => void): Promise<void> {
  await mutateWorkflow((s) => {
    publish?.()
    return { ...s, status: 'complete', completed_at: new Date().toISOString() }
  }, publish)
}
