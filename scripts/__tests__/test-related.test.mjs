/**
 * test-related.mjs 纯函数单测（realtime-file-refresh 设计实体 E23，related-test 派发脚本）。
 *
 * 覆盖：路径 → 包归属（packages / apps / extensions 三形态 + 无归属）、输入归一（绝对 / 相对 / 越界）、
 * 按包分组（去重 / 保序 / 跳过清单）、fs-pool 登记表读取（门控文件可见化的判据源）、vitest 输出摘要
 * （零用例标记 / 三种摘要行形态）。进程级端到端由 acceptance T9 承接（真跑 vitest related）。
 *
 * 运行（仓根）：pnpm exec vitest run scripts/__tests__/test-related.test.mjs
 */
import { describe, it, expect } from 'vitest'
import {
  NO_TEST_FILES_MARKER,
  OK_MARKER,
  packageDirOf,
  toRepoRelative,
  groupByPackage,
  loadFsPoolPaths,
  siblingTestCandidates,
  summarizeVitestOutput,
  parseArgs,
  resolveBaseRef,
  decidePackageMode,
  usageText,
} from '../test-related.mjs'

describe('packageDirOf：仓根相对路径 → 包目录', () => {
  it('packages / apps 两段，extensions 三段', () => {
    expect(packageDirOf('packages/renderer/src/stores/fileTree.ts')).toBe('packages/renderer')
    expect(packageDirOf('apps/electron/main/main.ts')).toBe('apps/electron')
    expect(packageDirOf('extensions/universal/todo/src/index.ts')).toBe('extensions/universal/todo')
    expect(packageDirOf('packages/runtime/src/infra/system/git-head-watcher.ts')).toBe('packages/runtime')
  })
  it('无包归属 → null（根级配置 / docs / scripts / e2e / 只有包目录本身）', () => {
    expect(packageDirOf('package.json')).toBeNull()
    expect(packageDirOf('docs/testing/e2e-map.json')).toBeNull()
    expect(packageDirOf('scripts/test-related.mjs')).toBeNull()
    expect(packageDirOf('e2e/file-live/tree-new-file-appears.mjs')).toBeNull()
    expect(packageDirOf('packages/renderer')).toBeNull()
    expect(packageDirOf('extensions/universal')).toBeNull()
  })
})

describe('toRepoRelative：输入归一', () => {
  const root = '/repo'
  it('相对路径原样；绝对路径（仓内）转相对；越界路径以 .. 开头', () => {
    expect(toRepoRelative('packages/shared/src/a.ts', root)).toBe('packages/shared/src/a.ts')
    expect(toRepoRelative('/repo/packages/shared/src/a.ts', root)).toBe('packages/shared/src/a.ts')
    expect(toRepoRelative('../outside/x.ts', root)).toMatch(/^\.\./)
  })
})

describe('groupByPackage：按包分组 + 去重 + 保序 + 跳过清单', () => {
  it('同包多文件合并为一个条目（文件去重、保插入序）；包序按首次出现；无归属进 skipped', () => {
    const { grouped, skipped } = groupByPackage([
      'packages/renderer/src/stores/fileTree.ts',
      'docs/testing/e2e-map.json',
      'packages/runtime/src/services/git/git-state-service.ts',
      'packages/renderer/src/stores/fileTree.ts',
      'packages/renderer/src/composables/features/file-tree/useFileTree.ts',
      'packages/runtime/src/infra/system/git-head-watcher.ts',
    ], '/repo')
    expect([...grouped.keys()]).toEqual(['packages/renderer', 'packages/runtime'])
    expect(grouped.get('packages/renderer').files).toEqual([
      'src/stores/fileTree.ts',
      'src/composables/features/file-tree/useFileTree.ts',
    ])
    expect(grouped.get('packages/runtime').files).toEqual([
      'src/services/git/git-state-service.ts',
      'src/infra/system/git-head-watcher.ts',
    ])
    expect(skipped).toEqual(['docs/testing/e2e-map.json'])
  })
  it('全部无归属 → 空分组', () => {
    const { grouped, skipped } = groupByPackage(['package.json', 'pnpm-lock.yaml'], '/repo')
    expect(grouped.size).toBe(0)
    expect(skipped).toEqual(['package.json', 'pnpm-lock.yaml'])
  })
})

describe('loadFsPoolPaths：门控登记表（零用例可见化的判据源）', () => {
  it('含 runtime git-head-watcher 测试文件；非门控文件不在集合内', () => {
    const pool = loadFsPoolPaths()
    expect(pool.has('packages/runtime/src/infra/system/git-head-watcher.test.ts')).toBe(true)
    expect(pool.has('packages/runtime/src/services/git/git-state-service.test.ts')).toBe(false)
  })
})

describe('siblingTestCandidates：源文件 → 同名测试候选（门控零用例可见化）', () => {
  it('源文件给三个同名候选；输入本身是测试文件时即自身', () => {
    expect(siblingTestCandidates('src/infra/system/git-head-watcher.ts')).toEqual([
      'src/infra/system/git-head-watcher.test.ts',
      'src/infra/system/git-head-watcher.test.tsx',
      'src/infra/system/git-head-watcher.spec.ts',
    ])
    expect(siblingTestCandidates('src/__tests__/foo.test.mjs')).toEqual(['src/__tests__/foo.test.mjs'])
    expect(siblingTestCandidates('src/a.spec.ts')).toEqual(['src/a.spec.ts'])
  })
  it('git-head-watcher 源文件的同名测试在门控池（T9 的 warning 判据）', () => {
    const pool = loadFsPoolPaths()
    expect(siblingTestCandidates('src/infra/system/git-head-watcher.ts').some((c) => pool.has(`packages/runtime/${c}`))).toBe(true)
    expect(siblingTestCandidates('src/services/git/git-state-service.ts').some((c) => pool.has(`packages/runtime/${c}`))).toBe(false)
  })
})

describe('summarizeVitestOutput：vitest 摘要行解析', () => {
  it('全通过形态（Test Files / Tests 两行）', () => {
    const s = summarizeVitestOutput(
      [' Test Files  2 passed (2)', '      Tests  71 passed (71)'].join('\n'),
      '',
    )
    expect(s).toEqual({ noTestFiles: false, testsPassed: 71, filesPassed: 2 })
  })
  it('含 failed 形态取 passed 数；零用例标记在 stderr 也命中', () => {
    const s = summarizeVitestOutput(
      [' Test Files  1 failed | 2 passed (3)', '      Tests  3 failed | 68 passed (71)'].join('\n'),
      '',
    )
    expect(s.testsPassed).toBe(68)
    expect(s.filesPassed).toBe(2)
    const none = summarizeVitestOutput('', `${NO_TEST_FILES_MARKER}, exiting with code 0`)
    expect(none.noTestFiles).toBe(true)
    expect(none.testsPassed).toBeNull()
  })
  it('成功锚常量固定', () => {
    expect(OK_MARKER).toBe('related-ok')
  })
})

describe('parseArgs / usageText：既有 CLI 接口（P2-8 恢复）', () => {
  it('--help / -h 置 help 且不算文件；显式文件原样保留', () => {
    expect(parseArgs(['--help'])).toEqual({ files: [], base: null, help: true })
    expect(parseArgs(['-h'])).toEqual({ files: [], base: null, help: true })
    expect(parseArgs(['packages/runtime/a.ts', 'packages/shared/b.ts'])).toEqual({
      files: ['packages/runtime/a.ts', 'packages/shared/b.ts'],
      base: null,
      help: false,
    })
  })
  it('--base <ref> 与 --base=<ref> 两种形态都接受', () => {
    expect(parseArgs(['--base', 'main', 'packages/runtime/a.ts'])).toEqual({
      files: ['packages/runtime/a.ts'], base: 'main', help: false,
    })
    expect(parseArgs(['--base=dev-1.2.3'])).toEqual({ files: [], base: 'dev-1.2.3', help: false })
  })
  it('--base 缺 ref → 抛错（带原因）', () => {
    expect(() => parseArgs(['--base'])).toThrow(/--base 需要一个 ref 参数/)
  })
  it('usageText 含用法与两个环境变量（--help 退出 0 的输出锚）', () => {
    const u = usageText()
    expect(u).toContain('用法:')
    expect(u).toContain('--base <ref>')
    expect(u).toContain('TAIJI_TEST_RELATED_BASE')
    expect(u).toContain('TAIJI_TEST_RELATED_CAP')
  })
})

describe('resolveBaseRef：--base > env > 自动推导（P2-8 恢复）', () => {
  it('参数优先于 env；env 优先于未设（null = 自动）', () => {
    expect(resolveBaseRef('main', { TAIJI_TEST_RELATED_BASE: 'dev-1' })).toBe('main')
    expect(resolveBaseRef(null, { TAIJI_TEST_RELATED_BASE: 'dev-1' })).toBe('dev-1')
    expect(resolveBaseRef(null, {})).toBeNull()
    expect(resolveBaseRef(null, { TAIJI_TEST_RELATED_BASE: '' })).toBeNull()
  })
})

describe('decidePackageMode：预检枚举结果 → 执行模式（超限回退 / 静态回退 / 无关联）', () => {
  it('0 关联 → no-related；<=cap → related；>cap → full-fallback', () => {
    expect(decidePackageMode({ pkgDir: 'packages/runtime', relatedCount: 0, cap: 60 })).toEqual({ mode: 'no-related' })
    expect(decidePackageMode({ pkgDir: 'packages/runtime', relatedCount: 3, cap: 60 })).toEqual({ mode: 'related' })
    expect(decidePackageMode({ pkgDir: 'packages/runtime', relatedCount: 60, cap: 60 })).toEqual({ mode: 'related' })
    expect(decidePackageMode({ pkgDir: 'packages/runtime', relatedCount: 61, cap: 60 })).toEqual({
      mode: 'full-fallback',
      reason: 'cap-61-gt-60',
    })
  })
  it('静态不兼容名单（subagent-core）直接回退包全量', () => {
    expect(decidePackageMode({ pkgDir: 'packages/subagent-core', relatedCount: 2, cap: 60 })).toEqual({
      mode: 'full-fallback',
      reason: 'static-fallback-list',
    })
  })
})
