// v4.14.0 T3 REVISED — spec.harness_overrides.codex: schema 接受 + runInstall
// dispatch 前按平台合并 + 无 override 的 claude-only method 兜底 harness-mismatch。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveForHarness } from '../../src/installers/index.js'
import { evalTestChain } from '../../src/installers/lib/nativeTest.js'
import { resolveBash } from '../../src/installers/lib/resolveBash.js'
import type { Manifest } from '../../src/installers/lib/types.js'
import { validateManifestFile } from '../../src/manifest/validate.js'

function pwfManifest(withOverride: boolean): Manifest {
  const m = {
    apiVersion: 'harnessed/v1',
    kind: 'Manifest',
    metadata: {
      name: 'planning-with-files',
      display_name: 'x',
      description: 'x',
      upstream: {
        source: 'planning-with-files',
        homepage: 'https://e.com',
        repository: 'https://github.com/e/x.git',
        license: 'MIT',
        notice: 'x',
      },
    },
    spec: {
      type: 'cc-skill-pack',
      component_type: 'command',
      category: 'engineering',
      install_type: 'skill',
      install: {
        method: 'cc-plugin-marketplace',
        cmd: '/plugin marketplace add OthmanAdi/planning-with-files && /plugin install planning-with-files@planning-with-files',
        git_ref: 'v2.37.0',
        idempotent_check: '/plugin list | grep -q planning-with-files',
      },
      verify: { cmd: '/plugin list | grep -q planning-with-files', timeout_ms: 5000 },
      uninstall: { cmd: '/plugin uninstall planning-with-files@planning-with-files' },
      upstream_health: {
        stability: 'stable',
        last_check: '2026-05-11',
        last_known_good_version: '2.37.0',
        fallback_action: 'warn',
      },
      signed_by: 'easyinplay',
      platforms: ['linux', 'darwin', 'win32'],
    },
  } as unknown as Manifest
  if (withOverride) {
    ;(m.spec as { harness_overrides?: unknown }).harness_overrides = {
      codex: {
        install: {
          method: 'npx-skill-installer',
          cmd: 'npx --yes skills@latest add OthmanAdi/planning-with-files --copy -y',
          npm_version: '^1.5.7',
          idempotent_check: 'grep -q name ~/.agents/skills/planning-with-files/SKILL.md',
        },
        verify: {
          cmd: 'grep -q name ~/.agents/skills/planning-with-files/SKILL.md',
          timeout_ms: 5000,
        },
      },
    }
  }
  return m
}

describe('resolveForHarness (v4.14.0)', () => {
  beforeEach(() => {
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('claude → manifest verbatim, no gate', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    const m = pwfManifest(true)
    const r = resolveForHarness(m)
    expect(r.gate).toBeNull()
    expect(r.manifest).toBe(m)
    expect(r.manifest.spec.install.method).toBe('cc-plugin-marketplace')
  })

  it('codex + override → install AND verify replaced wholesale', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(pwfManifest(true))
    expect(r.gate).toBeNull()
    expect(r.manifest.spec.install.method).toBe('npx-skill-installer')
    expect(r.manifest.spec.install.cmd).toContain('skills@latest add OthmanAdi')
    expect(r.manifest.spec.verify.cmd).toContain('~/.agents/skills/planning-with-files')
  })

  it("codex + NO override + claude-only method → gate aborted 'harness-mismatch'", () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(pwfManifest(false))
    expect(r.gate).toMatchObject({ aborted: true, reason: 'harness-mismatch' })
  })

  it('codex + NO override + platform-neutral method → passthrough (no gate)', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const m = pwfManifest(false)
    ;(m.spec as { type: string }).type = 'cli-npm'
    ;(m.spec.install as unknown as { method: string; cmd: string; npm_version: string }).method =
      'npm-cli'
    const r = resolveForHarness(m)
    expect(r.gate).toBeNull()
    expect(r.manifest).toBe(m)
  })
})

describe('harness_overrides schema (v4.14.0)', () => {
  const BASE_YAML = `apiVersion: harnessed/v1
kind: Manifest
metadata:
  name: superpowers
  display_name: superpowers
  description: fixture
  upstream:
    source: superpowers
    homepage: https://github.com/obra/superpowers
    repository: https://github.com/obra/superpowers.git
    license: MIT
    notice: fixture
spec:
  type: cc-plugin
  component_type: command
  category: engineering
  install_type: skill
  install:
    method: cc-plugin-marketplace
    cmd: "/plugin marketplace add obra/superpowers-marketplace && /plugin install superpowers@superpowers-marketplace"
    git_ref: v6.0.3
    idempotent_check: "/plugin list | grep -q superpowers"
  verify:
    cmd: "/plugin list | grep -q superpowers"
    timeout_ms: 5000
  uninstall:
    cmd: "/plugin uninstall superpowers@superpowers-marketplace"
  HARNESS_BLOCK
  upstream_health:
    stability: stable
    last_check: "2026-06-30"
    last_known_good_version: 6.0.3
    fallback_action: warn
  signed_by: easyinplay
  platforms:
    - linux
    - darwin
    - win32
`

  it('accepts a valid codex override block', () => {
    const yaml = BASE_YAML.replace(
      '  HARNESS_BLOCK',
      [
        '  harness_overrides:',
        '    codex:',
        '      install:',
        '        method: cc-plugin-marketplace',
        '        cmd: "codex plugin add superpowers@openai-curated"',
        '        git_ref: v6.0.3',
        '        idempotent_check: "codex plugin list | grep -q superpowers"',
        '      verify:',
        '        cmd: "codex plugin list | grep -q superpowers"',
        '        timeout_ms: 15000',
      ].join('\n'),
    )
    const v = validateManifestFile(yaml, 'superpowers.yaml')
    expect(v.ok).toBe(true)
    if (v.ok) {
      expect(v.manifest.spec.harness_overrides?.codex?.install.method).toBe('cc-plugin-marketplace')
    }
  })

  it('rejects unknown keys inside harness_overrides', () => {
    const yaml = BASE_YAML.replace(
      '  HARNESS_BLOCK',
      ['  harness_overrides:', '    cursor:', '      install:', '        method: npm-cli'].join(
        '\n',
      ),
    )
    const v = validateManifestFile(yaml, 'superpowers.yaml')
    expect(v.ok).toBe(false)
  })

  it('manifest without harness_overrides still validates (A7 additive 守恒)', () => {
    const yaml = BASE_YAML.replace('  HARNESS_BLOCK\n', '')
    const v = validateManifestFile(yaml, 'superpowers.yaml')
    expect(v.ok).toBe(true)
  })
})

// 4.32.21 — codex dispatch cells for the plugin-form manifests (T6/T7/T9).
// cc-plugin-marketplace is CLAUDE_ONLY; each of these REAL manifests must carry
// a harness_overrides.codex block so codex resolves to an installable method
// instead of the harness-mismatch gate (regression guard: the pre-4.32.21
// chrome-devtools mcp-stdio-add manifest installed fine on codex).
describe('codex dispatch — 4.32.21 plugin-form real manifests (T6/T7/T9)', () => {
  // 4.32.22 final — chrome-devtools-mcp row stays removed from THIS describe
  // (its optional fallback manifest is mcp-stdio-add base method, no plugin-form
  // override to exercise); ecc back at manifests/optional/ (bonus tier — the
  // interim base promotion was withdrawn), codex override unchanged.
  // Phase 57 — ecc's codex override moved to the NATIVE codex plugin (upstream
  // deprecated scripts/sync-ecc-to-codex.sh in 2.2), so its codex method is now
  // cc-plugin-marketplace too. Because base and override then share a method,
  // `codexCmdPrefix` is what proves the override actually resolved.
  const CELLS = [
    {
      yamlPath: 'manifests/skill-packs/ui-ux-pro-max.yaml',
      codexMethod: 'git-clone-with-setup',
      codexCmdPrefix: 'rm -rf ~/.agents/skills/.cache/midway-uiux',
    },
    {
      yamlPath: 'manifests/optional/ecc.yaml',
      codexMethod: 'cc-plugin-marketplace',
      codexCmdPrefix: 'codex plugin marketplace add affaan-m/ECC',
    },
  ] as const

  beforeEach(() => {
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  for (const c of CELLS) {
    it(`${c.yamlPath} — codex resolves to ${c.codexMethod}, no harness-mismatch gate`, () => {
      const p = resolvePath(process.cwd(), c.yamlPath)
      const v = validateManifestFile(readFileSync(p, 'utf8'), c.yamlPath)
      expect(v.ok, `${c.yamlPath} schema validate must pass`).toBe(true)
      if (!v.ok) return
      // base install stays cc-plugin-marketplace (claude path unchanged)
      expect(v.manifest.spec.install.method).toBe('cc-plugin-marketplace')
      const r = resolveForHarness(v.manifest as unknown as Manifest)
      expect(r.gate).toBeNull()
      expect(r.manifest.spec.install.method).toBe(c.codexMethod)
      expect(r.manifest.spec.install.cmd.startsWith(c.codexCmdPrefix)).toBe(true)
    })
  }
})

// Phase 91 — planning-with-files codex override contract. The override cmd is
// narrowed to one explicit `--skill planning-with-files` selection plus
// `--global` (user-scope-only install, no cwd copy) so the install footprint is
// provably bounded to ~/.agents/skills/planning-with-files — the exact paths
// the verify cmd checks. `--agent` stays OUT of the manifest: the installer
// injects the per-platform agent id at spawn time (v4.14.0 T4).
describe('planning-with-files codex override contract (Phase 91)', () => {
  const YAML_PATH = 'manifests/skill-packs/planning-with-files.yaml'
  const NARROWED_CMD =
    'npx --yes skills@latest add OthmanAdi/planning-with-files --skill planning-with-files --global --copy -y'

  beforeEach(() => {
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  function loadRealManifest(): Manifest {
    const p = resolvePath(process.cwd(), YAML_PATH)
    const v = validateManifestFile(readFileSync(p, 'utf8'), YAML_PATH)
    expect(v.ok, `${YAML_PATH} schema validate must pass`).toBe(true)
    if (!v.ok) throw new Error('planning-with-files manifest validation failed')
    return v.manifest as unknown as Manifest
  }

  it('resolves codex install to the narrowed explicit-selection command verbatim', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(loadRealManifest())
    expect(r.gate).toBeNull()
    expect(r.manifest.spec.install.method).toBe('npx-skill-installer')
    expect(r.manifest.spec.install.cmd).toBe(NARROWED_CMD)
  })

  it('carries no explicit --agent flag (installer injects --agent codex per platform)', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(loadRealManifest())
    expect(r.manifest.spec.install.cmd).not.toMatch(/(?:^|\s)(?:--agent|-a)(?:\s|=|$)/)
  })

  it('proves its target set: exactly one --skill selection matching installs_skills', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(loadRealManifest())
    const install = r.manifest.spec.install
    if (install.method !== 'npx-skill-installer') {
      throw new Error(`expected npx-skill-installer, got ${install.method}`)
    }
    const selections = [
      ...install.cmd.matchAll(
        /(?:^|\s)(?:--skill|-s)\s+['"]?([a-zA-Z0-9][a-zA-Z0-9._-]*)['"]?(?=\s+-|\s*$)/g,
      ),
    ]
    expect(selections.length).toBe(1)
    expect(selections[0]?.[1]).toBe('planning-with-files')
    expect(install.installs_skills).toEqual(['planning-with-files'])
  })

  it('keeps --copy (mandatory) alongside opt-in --global', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    const r = resolveForHarness(loadRealManifest())
    expect(r.manifest.spec.install.cmd).toMatch(/\B--copy\b/)
    expect(r.manifest.spec.install.cmd).toMatch(/\B--global\b/)
  })

  it('leaves the Claude marketplace install path unchanged', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    const original = loadRealManifest()
    const r = resolveForHarness(original)
    expect(r.manifest).toBe(original)
    expect(r.manifest.spec.install.method).toBe('cc-plugin-marketplace')
    expect(r.manifest.spec.install.cmd).toBe(
      '/plugin marketplace add OthmanAdi/planning-with-files && /plugin install planning-with-files@planning-with-files',
    )
    expect((r.manifest.spec.install as { git_ref?: string }).git_ref).toBe('v3.4.1')
  })
})

// v4.14.0 — 全量真实 manifest schema 校验 sweep(harness_overrides 落地的 5 个
// manifest + 其余全部;此前只有点名校验,schema 演进缺全量回归网)。
describe('GSD installed resource checks', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harnessed-gsd-manifest-'))
    vi.stubEnv('HARNESSED_PLATFORM', 'codex')
    vi.stubEnv('HARNESSED_ROOT_OVERRIDE', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    if (
      dirname(resolvePath(home)) !== resolvePath(tmpdir()) ||
      !home.includes('harnessed-gsd-manifest-')
    ) {
      throw new Error(`Refusing to remove unexpected test root: ${home}`)
    }
    rmSync(home, { recursive: true, force: true })
  })

  function manifest(): Manifest {
    const path = resolvePath(process.cwd(), 'manifests/skill-packs/gsd.yaml')
    const result = validateManifestFile(readFileSync(path, 'utf8'), path)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('GSD manifest validation failed')
    return result.manifest as unknown as Manifest
  }

  function checks(): string[] {
    const result = resolveForHarness(manifest())
    expect(result.gate).toBeNull()
    return [result.manifest.spec.install.idempotent_check ?? '', result.manifest.spec.verify.cmd]
  }

  function evaluate(cmd: string): boolean {
    const native = evalTestChain(cmd, home)
    if (native !== null) return native
    const shell = process.platform === 'win32' ? resolveBash().path : '/bin/sh'
    if (!shell) throw new Error('A usable POSIX shell is required for manifest contract tests')
    const result = spawnSync(shell, ['-c', cmd], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home.replaceAll('\\', '/'),
        USERPROFILE: home,
        CODEX_HOME: '',
      },
      windowsHide: true,
      timeout: 5_000,
      encoding: 'utf8',
    })
    if (result.error) throw result.error
    return result.status === 0
  }

  function writeRuntime(host: 'claude' | 'codex'): string[] {
    const root = join(home, `.${host}`)
    const paths = [
      ...['discuss-phase', 'plan-phase', 'execute-phase', 'verify-work', 'progress'].map((name) =>
        join(root, 'gsd-core/workflows', `${name}.md`),
      ),
      join(root, 'gsd-core/bin/gsd-tools.cjs'),
      join(root, 'gsd-core/references/ui-brand.md'),
      ...['phase-researcher', 'planner', 'plan-checker', 'executor', 'verifier'].map((name) =>
        join(root, 'agents', `gsd-${name}.${host === 'codex' ? 'toml' : 'md'}`),
      ),
    ]
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '# installed resource\n')
    }
    return paths
  }

  it.each([
    '.agents',
    '.codex',
  ])('requires a real SKILL.md under %s/skills and the core runtime', (root) => {
    const dir = join(home, root, 'skills', 'gsd-plan-phase')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '# GSD plan phase\n')

    const [presence, verify] = checks()
    expect(evaluate(presence ?? '')).toBe(true)
    expect(evaluate(verify ?? '')).toBe(false)
    const resources = writeRuntime('codex')
    expect(evaluate(verify ?? '')).toBe(true)
    for (const path of resources) {
      rmSync(path)
      expect(evaluate(verify ?? ''), path).toBe(false)
      writeFileSync(path, '# installed resource\n')
    }
  })

  it.each(['.agents', '.codex'])('rejects empty indicator directories under %s/skills', (root) => {
    mkdirSync(join(home, root, 'skills', 'gsd-plan-phase'), { recursive: true })

    for (const cmd of checks()) expect(evaluate(cmd)).toBe(false)
  })

  it.each(['.agents', '.codex'])('rejects directories named SKILL.md under %s/skills', (root) => {
    mkdirSync(join(home, root, 'skills', 'gsd-plan-phase', 'SKILL.md'), { recursive: true })

    for (const cmd of checks()) expect(evaluate(cmd)).toBe(false)
  })

  it('rejects an absent skill on both paths', () => {
    for (const cmd of checks()) expect(evaluate(cmd)).toBe(false)
  })

  it('preserves the Claude install and version pin while requiring all core resources', () => {
    vi.stubEnv('HARNESSED_PLATFORM', 'claude')
    const original = manifest()
    const result = resolveForHarness(original)

    expect(result.manifest).toBe(original)
    expect(result.manifest.spec.install).toEqual({
      method: 'npm-cli',
      cmd: 'npx --yes @opengsd/gsd-core@latest --claude --global',
      npm_version: '^1.7.0',
      idempotent_check: 'test -d ~/.claude/skills/gsd-plan-phase',
      installs_skills: [],
    })
    expect(result.manifest.spec.verify.timeout_ms).toBe(10_000)
    const cmd = result.manifest.spec.verify.cmd
    const skill = join(home, '.claude/skills/gsd-plan-phase/SKILL.md')
    mkdirSync(dirname(skill), { recursive: true })
    writeFileSync(skill, '# GSD plan phase\n')
    expect(evalTestChain(cmd, home)).toBe(false)
    const resources = writeRuntime('claude')
    expect(evalTestChain(cmd, home)).toBe(true)
    for (const path of [skill, ...resources]) {
      rmSync(path)
      expect(evalTestChain(cmd, home), path).toBe(false)
      writeFileSync(path, '# installed resource\n')
    }
  })
})

describe('all real manifests validate (v4.14.0 sweep)', () => {
  it('every manifests/{tools,skill-packs}/*.yaml passes validateManifestFile', async () => {
    const { readFile, readdir } = await import('node:fs/promises')
    const { resolve } = await import('node:path')
    const dirs = ['manifests/tools', 'manifests/skill-packs']
    let count = 0
    for (const d of dirs) {
      const entries = await readdir(resolve(process.cwd(), d))
      for (const f of entries.filter((e) => e.endsWith('.yaml'))) {
        const p = resolve(process.cwd(), d, f)
        const v = validateManifestFile(await readFile(p, 'utf8'), p)
        expect(v.ok, `${d}/${f}: ${v.ok ? '' : JSON.stringify(v.errors[0])}`).toBe(true)
        count += 1
      }
    }
    // 4.34.x (T2.7) — base set 13 → 12: `karpathy-skills` dropped (its heuristics
    // were already fully carried by workflows/disciplines/karpathy.yaml, so the
    // upstream plugin was pure install cost).
    // 4.36.0 — 12 → 11: `ralph-loop` dropped for the same reason, once the delivery
    // guarantee it supplied ran on harnessed's own live path (ADR-0039).
    // 5 tools + 6 skill-packs.
    expect(count).toBeGreaterThanOrEqual(11)
  })
})

import { spawnSync } from 'node:child_process'
