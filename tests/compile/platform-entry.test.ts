import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repoKey } from '../../src/checkpoint/workflowStore.js'

describe('compiled pre-assets platform hint', () => {
  let root: string
  let entry: string
  let marker: string

  beforeEach(async () => {
    // MUST be canonicalized with realpathSync.native: the spawned CLI computes
    // repoKey() from process.cwd(), which on POSIX is the PHYSICAL path (getcwd
    // resolves symlinks — macOS /var/folders/... lands as /private/var/...),
    // while on win32 fs.promises.realpath expands 8.3 spellings that the
    // GitHub runner's os.tmpdir() carries (C:\Users\RUNNER~1\...). The freeze
    // fixture below writes its ledger keys and frozen.repo_key from this root,
    // so an un-resolved root splits the key spelling and the frozen slot is
    // never found — freeze detection silently no-ops and assets unpack.
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'harnessed platform entry ')))
    entry = join(root, 'entry.mjs')
    marker = join(root, 'cli-started.json')
    await build({
      entryPoints: ['src/compile/entry.ts'],
      outfile: entry,
      bundle: true,
      format: 'esm',
      platform: 'node',
      banner: {
        js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
      },
      plugins: [
        {
          name: 'platform-assets-fixture',
          setup(builder) {
            builder.onResolve({ filter: /assets-bundle\.gen\.json$/ }, () => ({
              path: 'bundle',
              namespace: 'platform-fixture',
            }))
            builder.onResolve({ filter: /\/cli\.js$/ }, (args) => {
              if (!args.importer.replaceAll('\\', '/').endsWith('/compile/entry.ts'))
                return undefined
              return { path: args.path, namespace: 'platform-fixture' }
            })
            builder.onLoad({ filter: /.*/, namespace: 'platform-fixture' }, (args) => ({
              loader: 'js',
              contents:
                args.path === 'bundle'
                  ? `export default { schema: 'harnessed.assets-bundle.v1', version: 'fixture', fileCount: 1, files: { 'workflows/probe/SKILL.md': 'cHJvYmU=' } };`
                  : `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ host: process.env.HARNESSED_PLATFORM, args: process.argv.slice(2) }));`,
            }))
          },
        },
      ],
    })
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function run(args: string[], ambient = 'claude', stateRoot = '') {
    return spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8',
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        HARNESSED_PLATFORM: ambient,
        HARNESSED_ROOT_OVERRIDE: stateRoot,
        HARNESSED_ASSETS_OVERRIDE: '',
        CLAUDE_CODE_SESSION_ID: 'ambient-session',
        CODEX_SESSION_ID: '',
        CLAUDE_CONFIG_DIR: ambient === 'claude' ? join(root, '.claude') : '',
        CODEX_HOME: ambient === 'codex' ? join(root, '.codex') : '',
      },
    })
  }

  it.each([
    { ambient: 'claude', host: 'codex', flag: ['--platform', 'codex'] },
    { ambient: 'claude', host: 'codex', flag: ['--platform=codex'] },
    { ambient: 'codex', host: 'claude', flag: ['--platform', 'claude'] },
    { ambient: 'codex', host: 'claude', flag: ['--platform=claude'] },
  ])('unpacks for $host instead of ambient $ambient with $flag', ({ ambient, host, flag }) => {
    const args = ['update', '--json', ...flag]
    const result = run(args, ambient)
    expect(result.status).toBe(0)
    expect(
      readFileSync(
        join(root, `.${host}`, 'harnessed/assets/fixture/workflows/probe/SKILL.md'),
        'utf8',
      ),
    ).toBe('probe')
    expect(existsSync(join(root, `.${ambient}`, 'harnessed/assets'))).toBe(false)
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ host, args })
  })

  it.each(['claude', 'codex'])('preserves ambient %s without a platform option', (ambient) => {
    const result = run(['setup'], ambient)
    expect(result.status).toBe(0)
    expect(existsSync(join(root, `.${ambient}`, 'harnessed/assets/fixture/workflows'))).toBe(true)
    expect(JSON.parse(readFileSync(marker, 'utf8')).host).toBe(ambient)
  })

  it.each([
    ['checkpoint', 'adopt', '--from', 'claude', '--transfer-id', 'fixture'],
    ['--lang', 'en', 'checkpoint', '--from', 'claude', 'adopt', '--transfer-id=fixture'],
    ['checkpoint', 'handoff', '--to', 'claude'],
    ['status', '--recover'],
  ])('does not unpack before handoff preflight: %j', (...args) => {
    const source = join(root, '.claude', 'harnessed')
    const result = run(args, 'codex', source)
    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(marker, 'utf8')).args).toEqual(args)
    expect(existsSync(source)).toBe(false)
  })

  it.each([
    ['--lang', 'en', 'prompt', 'task-code', '--json'],
    ['run', 'task-code', '--dry-run'],
    ['checkpoint', 'complete', 'task-code'],
    // Phase 91 — 'handoff' here is the VALUE of --summary, not the subcommand;
    // the token scan must not classify this writer as a ledger-only invocation.
    ['checkpoint', 'complete', 'task-code', '--summary', 'handoff'],
  ])('refuses a frozen ordinary command before unpacking cold assets: %j', (...args) => {
    const source = join(root, '.claude', 'harnessed')
    const key = repoKey(root)
    mkdirSync(source, { recursive: true })
    const ledger = join(source, 'workflows.json')
    const contents = JSON.stringify({
      schemaVersion: 'harnessed.workflow-store.v1',
      workflows: {
        [`${key}::ambient-session`]: {
          schemaVersion: 'harnessed.current-workflow.v1',
          phase: 'task',
          status: 'active',
          started_at: '2026-10-01T00:00:00.000Z',
          last_checkpoint_path: null,
          handoff_authority: {
            run_id: '10000000-0000-4000-8000-000000000001',
            host: 'claude',
            session_id: 'ambient-session',
            frozen: {
              transfer_id: '20000000-0000-4000-8000-000000000002',
              source_root: source,
              target_host: 'codex',
              target_root: join(root, '.codex', 'harnessed'),
              repo_key: key,
            },
          },
        },
      },
    })
    writeFileSync(ledger, contents)
    const result = run(args)
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('workflow source is frozen for handoff')
    expect(result.stderr).not.toContain('bundled asset unpack failed')
    expect(existsSync(join(source, 'assets'))).toBe(false)
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(ledger, 'utf8')).toBe(contents)
  })

  // Phase 91 — freeze the source slot in `source` exactly like the cold-refusal
  // cases above; returns the ledger path and its bytes for immutability assertions.
  function freezeSourceWorkflow(source: string) {
    const key = repoKey(root)
    mkdirSync(source, { recursive: true })
    const ledger = join(source, 'workflows.json')
    const contents = JSON.stringify({
      schemaVersion: 'harnessed.workflow-store.v1',
      workflows: {
        [`${key}::ambient-session`]: {
          schemaVersion: 'harnessed.current-workflow.v1',
          phase: 'task',
          status: 'active',
          started_at: '2026-10-01T00:00:00.000Z',
          last_checkpoint_path: null,
          handoff_authority: {
            run_id: '10000000-0000-4000-8000-000000000001',
            host: 'claude',
            session_id: 'ambient-session',
            frozen: {
              transfer_id: '20000000-0000-4000-8000-000000000002',
              source_root: source,
              target_host: 'codex',
              target_root: join(root, '.codex', 'harnessed'),
              repo_key: key,
            },
          },
        },
      },
    })
    writeFileSync(ledger, contents)
    return { ledger, contents }
  }

  function warmAssets(source: string) {
    mkdirSync(join(source, 'assets/fixture/workflows/probe'), { recursive: true })
    writeFileSync(join(source, 'assets/fixture/workflows/probe/SKILL.md'), 'probe')
  }

  it('still refuses a cold run --list under freeze before any unpack write', () => {
    const source = join(root, '.claude', 'harnessed')
    const { ledger, contents } = freezeSourceWorkflow(source)
    const result = run(['run', '--list'])
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('workflow source is frozen for handoff')
    expect(result.stderr).not.toContain('bundled asset unpack failed')
    expect(existsSync(join(source, 'assets'))).toBe(false)
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(ledger, 'utf8')).toBe(contents)
  })

  it('unpacks cold assets for a run --list without a frozen slot', () => {
    const result = run(['run', '--list'])
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(root, '.claude/harnessed/assets/fixture/workflows'))).toBe(true)
    expect(JSON.parse(readFileSync(marker, 'utf8')).args).toEqual(['run', '--list'])
  })

  it('serves a warm run --list under freeze without the writer startup path', () => {
    const source = join(root, '.claude', 'harnessed')
    const { ledger, contents } = freezeSourceWorkflow(source)
    warmAssets(source)
    const result = run(['run', '--list'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(marker, 'utf8')).args).toEqual(['run', '--list'])
    expect(result.stderr).not.toContain('workflow source is frozen for handoff')
    expect(readFileSync(ledger, 'utf8')).toBe(contents)
  })

  it('still refuses a warm writer run under freeze', () => {
    const source = join(root, '.claude', 'harnessed')
    const { ledger, contents } = freezeSourceWorkflow(source)
    warmAssets(source)
    const result = run(['run', 'task-code'])
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('workflow source is frozen for handoff')
    expect(result.stderr).not.toContain('bundled asset unpack failed')
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(ledger, 'utf8')).toBe(contents)
  })

  it('unpacks cold assets for an ordinary prompt without a frozen slot', () => {
    const result = run(['prompt', 'task-code', '--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(root, '.claude/harnessed/assets/fixture/workflows'))).toBe(true)
    expect(existsSync(marker)).toBe(true)
  })

  it('preserves an explicit state root containing spaces', () => {
    const stateRoot = join(root, 'selected state root')
    const result = run(['setup', '--platform=codex'], 'claude', stateRoot)
    expect(result.status).toBe(0)
    expect(existsSync(join(stateRoot, 'assets/fixture/workflows'))).toBe(true)
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.codex'))).toBe(false)
    expect(JSON.parse(readFileSync(marker, 'utf8')).host).toBe('codex')
  })

  it.each([
    ['--platform'],
    ['--platform='],
    ['--platform', '--json'],
    ['--platform', 'other'],
    ['--platform=CODEX'],
    ['--platform= codex'],
    ['--platform=codex=claude'],
    ['--platform', 'codex', '--platform', 'claude'],
    ['--platform=codex', '--platform=codex'],
    ['--platform=codex', '--platform=other'],
  ])('rejects invalid hints before unpacking: %j', (...flags) => {
    const result = run(['update', '--json', ...flags])
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      host: null,
      status: 'failed',
      error: { reasonCode: 'asset-preflight-failed' },
    })
    expect(result.stderr).toContain('--platform')
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.codex'))).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })

  it.each([
    ['setup', '--', '--platform', 'codex'],
    ['setup', '--platform-extra=codex'],
    ['setup', '--plat', 'codex'],
  ])('leaves non-hints unchanged for final CLI validation: %j', (...args) => {
    const result = run(args)
    expect(result.status).toBe(0)
    expect(existsSync(join(root, '.claude/harnessed/assets/fixture/workflows'))).toBe(true)
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ host: 'claude', args })
  })

  it.each([
    'update-reminder',
    'update-reminder-worker',
  ])('keeps %s before hint validation and assets', (operation) => {
    const result = run([operation, '--platform', 'other'])
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.codex'))).toBe(false)
    expect(existsSync(marker)).toBe(false)
  })
})
