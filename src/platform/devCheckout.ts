// src/platform/devCheckout.ts — the dev-checkout gate.
//
// A dev checkout is a SOURCE working tree of the harnessed package (the
// package root carries a `.git` directory or file). Running the
// update-reminder chain from one reports the unreleased working-tree version
// as the "installed" one and can spawn a background worker against a real
// state root — so the hook, its worker and the registration of that hook must
// be inert there. An npm/global install has no `.git` at its package root,
// and the compiled binary is excluded by the caller passing `compiled: true`.
//
// The hook bin bundles this module, so it imports ONLY node builtins: no
// assetsRoot.js / packagePath.js / unpackAssets.js, nothing from ../cli
// (tests/compile/update-reminder-entry.test.ts enforces that boundary).

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** True when `<root>/.git` exists, as a directory (plain checkout) or as a
 *  file (a linked worktree records its gitdir there). The probe is injectable
 *  so tests need no fixture filesystem. */
export function isSourceCheckout(
  root: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  try {
    return exists(join(root, '.git')) === true
  } catch {
    return false
  }
}

/** The nearest directory at or above `startDir` whose package.json parses as
 *  JSON with `name === 'harnessed'`, bounded to the start directory plus FOUR
 *  ancestors (five directories in total — deep enough for src/compile and the
 *  bin bundle, shallow enough that an unrelated tree that happens to carry a
 *  harnessed checkout high above it is not claimed). A package.json with
 *  another name or malformed JSON is skipped; the walk continues upward.
 *  Returns null when nothing in range owns the tree. */
export function findOwningPackageRoot(startDir: string): string | null {
  let current = startDir
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const document: unknown = JSON.parse(readFileSync(join(current, 'package.json'), 'utf8'))
      if (
        typeof document === 'object' &&
        document !== null &&
        (document as { name?: unknown }).name === 'harnessed'
      )
        return current
    } catch {
      // absent or malformed package.json — keep walking
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/** True when this runtime executes from a dev checkout of harnessed itself.
 *
 *  Never throws and never defaults to true: the gate protects a chain that is
 *  fail-soft throughout, so any resolution failure (an exotic import.meta.url,
 *  an unreadable tree) must degrade to the normal behavior, not to silence.
 *  The compiled binary is never a dev checkout — its import.meta.url spells a
 *  virtual `$bunfs` path, which is exactly why callers pass `compiled` through
 *  instead of relying on detection. */
export function isDevCheckout(options: { compiled?: boolean; startDir?: string } = {}): boolean {
  if (options.compiled === true) return false
  try {
    const startDir = options.startDir ?? dirname(fileURLToPath(import.meta.url))
    const root = findOwningPackageRoot(startDir)
    return root !== null && isSourceCheckout(root)
  } catch {
    return false
  }
}
