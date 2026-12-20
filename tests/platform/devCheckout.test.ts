// A dev checkout (a source working tree with .git) must never run the
// update-reminder chain and must never register the reminder hook: the
// version it would report is the unreleased working tree, not an install.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  findOwningPackageRoot,
  isDevCheckout,
  isSourceCheckout,
} from '../../src/platform/devCheckout.js'

const repoRoot = resolve('.')
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harnessed-dev-checkout-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('isSourceCheckout', () => {
  it('is true for a .git directory', async () => {
    await mkdir(join(root, '.git'), { recursive: true })
    expect(isSourceCheckout(root)).toBe(true)
  })

  it('is true for a .git file (linked worktree)', async () => {
    await writeFile(join(root, '.git'), 'gitdir: ../elsewhere\n')
    expect(isSourceCheckout(root)).toBe(true)
  })

  it('is false without .git', () => {
    expect(isSourceCheckout(root)).toBe(false)
  })

  it('uses the injected existence probe', () => {
    expect(isSourceCheckout(root, (path: string) => path.endsWith('.git'))).toBe(true)
    expect(isSourceCheckout(root, () => false)).toBe(false)
  })
})

describe('findOwningPackageRoot', () => {
  it('walks up to the nearest package.json named harnessed', async () => {
    await mkdir(join(root, 'a', 'b', 'c'), { recursive: true })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'other' }))
    await writeFile(join(root, 'a', 'package.json'), JSON.stringify({ name: 'harnessed' }))
    expect(findOwningPackageRoot(join(root, 'a', 'b', 'c'))).toBe(join(root, 'a'))
  })

  it('skips a package.json with another name', async () => {
    await mkdir(join(root, 'a'), { recursive: true })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'harnessed' }))
    await writeFile(join(root, 'a', 'package.json'), JSON.stringify({ name: 'other' }))
    expect(findOwningPackageRoot(join(root, 'a'))).toBe(root)
  })

  it('ignores malformed json and returns null when nothing matches', async () => {
    await mkdir(join(root, 'a'), { recursive: true })
    await writeFile(join(root, 'a', 'package.json'), '{ not json')
    expect(findOwningPackageRoot(join(root, 'a'))).toBeNull()
  })

  it('is bounded: a harnessed package five levels up is not found', async () => {
    const deep = join(root, 'l1', 'l2', 'l3', 'l4', 'l5')
    await mkdir(deep, { recursive: true })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'harnessed' }))
    expect(findOwningPackageRoot(deep)).toBeNull()
  })
})

describe('isDevCheckout', () => {
  it('is false for a compiled runtime even inside a source checkout', () => {
    expect(isDevCheckout({ compiled: true, startDir: join(repoRoot, 'src', 'compile') })).toBe(
      false,
    )
  })

  it('is true for this repository', () => {
    expect(isDevCheckout({ startDir: join(repoRoot, 'src', 'compile') })).toBe(true)
  })

  it('is false for a directory outside any harnessed package', () => {
    expect(isDevCheckout({ startDir: root })).toBe(false)
  })
})
