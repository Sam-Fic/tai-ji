/** @real-impl src/infra/pi/discovery-store.ts */
/**
 * pi-store 合并目标 part 1（discovery-store：v1→v2 迁移 / 写入过滤 / 外部变更可见性）。
 *
 * 合并来源：test/discovery-store.test.ts + test/skill-dir-config.test.ts（setSkillDirs 脏数据
 * 写入过滤节）。原 test/domains-bundle.test.ts 节内容。保留最外层 describe 名 discovery-store。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtemp, mkdtempSync, readFileSync, rm, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_DISCOVERY_CONFIG, type SkillDirConfig } from '@taiji/shared'
import {
  getAgentDirs,
  getAgentPathScopes,
  getExtensionDirs,
  getExtensionPathScopes,
  getSkillDirs,
  getSkillPathScopes,
  invalidateDiscoveryCache,
  readDiscovery,
  setAgentDirs,
  setDiscoveryPath,
  setExtensionDirs,
  setSkillDirs,
  writeDiscovery,
} from '../discovery-store.js'

// skill-dir 测试的家目录隔离通道：本 vitest 环境里 `process.env.HOME = x` 赋值**不回写
// native environ**（实测：赋值后 os.homedir() 仍返回真实家目录，node -e 同赋值则生效）——
// env-stub 方案结构性失效。改走可包装 homedir（vi.mock 文件级，其余 os 成员原样透传；
// current=undefined 时回落真实值，模块顶层求值与其他域测试零波及）。
const homedirOverride = vi.hoisted(() => ({ current: undefined as string | undefined }))
vi.mock('node:os', async (importActual) => {
  const actual = await importActual<typeof import('node:os')>()
  return {
    ...actual,
    homedir: () => homedirOverride.current ?? actual.homedir(),
  }
})

// ======================================================================
// ← test/discovery-store.test.ts
// ======================================================================

const mkdtempP = promisify(mkdtemp)


const rmP = promisify(rm)


/** v2 空配置（六字段全空）。迁移空 v1 的产物（非 ENOENT 默认态——后者是 preset 全勾）。 */
const EMPTY_V2 = {
  version: 2,
  skill: { projectPaths: [], globalPaths: [] },
  agent: { projectPaths: [], globalPaths: [] },
  extension: { projectPaths: [], globalPaths: [] },
}


/** ENOENT / 损坏回落默认态：全部 preset 目录默认勾选（pi + taiji，无 claude）。 */
const DEFAULTS_V2 = {
  version: 2,
  skill: { ...DEFAULT_DISCOVERY_CONFIG.skill },
  agent: { ...DEFAULT_DISCOVERY_CONFIG.agent },
  extension: { ...DEFAULT_DISCOVERY_CONFIG.extension },
}


/** 包装为 project scope 的 SkillDirConfig。 */
const proj = (path: string): SkillDirConfig => ({ path, enabled: true, scope: 'project' })


/** 包装为 global scope 的 SkillDirConfig。 */
const glob = (path: string): SkillDirConfig => ({ path, enabled: true, scope: 'global' })


let tmpDir: string


let discoveryPath: string

// ======================================================================
// ← test/skill-dir-config.test.ts
// ======================================================================

/** 包装为 project scope。 */
const proj_m2 = (path: string): SkillDirConfig => ({ path, enabled: true, scope: 'project' })


/** 包装为 global scope。 */
const glob_m2 = (path: string): SkillDirConfig => ({ path, enabled: true, scope: 'global' })

describe('message-bus-bundle', () => {
describe('discovery-store', () => {
beforeEach(async () => {
  tmpDir = await mkdtempP(join(tmpdir(), 'discovery-store-test-'))
  discoveryPath = join(tmpDir, 'discovery.json')
  setDiscoveryPath(discoveryPath)
})
afterEach(async () => {
  await rmP(tmpDir, { recursive: true, force: true })
})
describe('discovery-store', () => {
  describe('readDiscovery', () => {
    it('returns default (preset-enabled) v2 config when file does not exist', () => {
      // 默认态 = preset 全勾（pi + taiji 相关目录），新装用户打开设置即见勾选态
      expect(readDiscovery()).toEqual(DEFAULTS_V2)
    })

    it('reads existing v2 config', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 2,
        skill: { projectPaths: ['.agents/skills'], globalPaths: ['~/.pi/agent/skills'] },
        agent: { projectPaths: [], globalPaths: ['~/.agents/agents'] },
        extension: { projectPaths: [], globalPaths: [] },
      }), 'utf-8')
      expect(getSkillDirs()).toEqual(['.agents/skills', '~/.pi/agent/skills'])
      expect(getAgentDirs()).toEqual(['~/.agents/agents'])
      expect(getSkillPathScopes()).toEqual({ projectPaths: ['.agents/skills'], globalPaths: ['~/.pi/agent/skills'] })
    })

    it('returns default on corrupt JSON', () => {
      writeFileSync(discoveryPath, '{ broken', 'utf-8')
      expect(readDiscovery()).toEqual(DEFAULTS_V2)
    })

    it('returns default on non-object JSON (e.g. array)', () => {
      writeFileSync(discoveryPath, '[1,2,3]', 'utf-8')
      expect(readDiscovery()).toEqual(DEFAULTS_V2)
    })

    it('filters non-string entries in v2 projectPaths/globalPaths', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 2,
        skill: { projectPaths: ['ok', 123, null, 'also-ok'], globalPaths: [true, 'glob-ok'] },
        agent: { projectPaths: [], globalPaths: [] },
        extension: { projectPaths: [], globalPaths: [] },
      }), 'utf-8')
      expect(getSkillDirs()).toEqual(['ok', 'also-ok', 'glob-ok'])
      expect(getSkillPathScopes()).toEqual({ projectPaths: ['ok', 'also-ok'], globalPaths: ['glob-ok'] })
    })
  })

  describe('v1→v2 migration on read', () => {
    it('全相对路径 → 全 projectPaths', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 1,
        skillDirs: ['.agents/skills', '.taiji/skills'],
        agentDirs: ['.agents/agents'],
        extensionDirs: [],
      }), 'utf-8')
      expect(getSkillPathScopes()).toEqual({ projectPaths: ['.agents/skills', '.taiji/skills'], globalPaths: [] })
      expect(getAgentDirs()).toEqual(['.agents/agents'])
    })

    it('全绝对/~ 路径 → 全 globalPaths', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 1,
        skillDirs: ['~/.pi/agent/skills', '/abs/skills'],
        agentDirs: [],
        extensionDirs: [],
      }), 'utf-8')
      expect(getSkillPathScopes()).toEqual({ projectPaths: [], globalPaths: ['~/.pi/agent/skills', '/abs/skills'] })
    })

    it('混合路径 → 按 isGlobalPath 分流（相对→project / 绝对/~→global）', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 1,
        skillDirs: ['~/.pi/agent/skills', '.agents/skills', '/abs/x', '.taiji/skills'],
        agentDirs: ['~/.agents/agents'],
        extensionDirs: ['.pi/extensions'],
      }), 'utf-8')
      expect(getSkillPathScopes()).toEqual({
        projectPaths: ['.agents/skills', '.taiji/skills'],
        globalPaths: ['~/.pi/agent/skills', '/abs/x'],
      })
      expect(getAgentDirs()).toEqual(['~/.agents/agents'])
      expect(getExtensionDirs()).toEqual(['.pi/extensions'])
      // 合并顺序：project 在前，global 在后（项目优先级 > 全局）
      expect(getSkillDirs()).toEqual(['.agents/skills', '.taiji/skills', '~/.pi/agent/skills', '/abs/x'])
    })

    it('空 v1 → 空 v2（六字段全空；迁移产物是空态而非 ENOENT 默认态）', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 1,
        skillDirs: [],
        agentDirs: [],
        extensionDirs: [],
      }), 'utf-8')
      expect(readDiscovery()).toEqual(EMPTY_V2)
    })

    it('v1 迁移后写回落盘为 v2（deserialize 迁移值经 writeDiscovery 持久化）', () => {
      writeFileSync(discoveryPath, JSON.stringify({
        version: 1,
        skillDirs: ['.agents/skills', '~/.pi/agent/skills'],
        agentDirs: [],
        extensionDirs: [],
      }), 'utf-8')
      // 触发读取（deserialize 迁移到 v2）
      expect(getSkillPathScopes()).toEqual({ projectPaths: ['.agents/skills'], globalPaths: ['~/.pi/agent/skills'] })
      // 一次写入把迁移结果落盘为 v2（写端经 partitionByScope 脏数据过滤：~/.pi/agent/skills
      // 已移出预设（2026-10 taiji/pi 数据隔离），CI 无该目录会被过滤——写端 fixture 用仍属
      // 预设的 ~/.agents/skills（豁免 existsSync，环境无关）；读端断言上方保留 pi 历史值）
      setSkillDirs([proj('.agents/skills'), glob('~/.agents/skills')])
      invalidateDiscoveryCache()
      const onDisk = JSON.parse(readFileSync(discoveryPath, 'utf-8'))
      expect(onDisk.version).toBe(2)
      expect(onDisk.skill).toEqual({ projectPaths: ['.agents/skills'], globalPaths: ['~/.agents/skills'] })
    })
  })

  describe('setSkillDirs / setAgentDirs / setExtensionDirs (SkillDirConfig[])', () => {
    it('按 scope 分发：project 路径进 projectPaths，global 路径进 globalPaths', () => {
      setSkillDirs([proj('.agents/skills'), glob('~/.agents/skills')])
      expect(getSkillPathScopes()).toEqual({ projectPaths: ['.agents/skills'], globalPaths: ['~/.agents/skills'] })
      // 合并：project 在前
      expect(getSkillDirs()).toEqual(['.agents/skills', '~/.agents/skills'])
    })

    it('writes skillDirs and preserves existing agentDirs', () => {
      // 注：preset 豁免用例值必须用仍属预设的路径（~/.claude/skills、~/.pi/agent/skills
      // 相继移出预设后，存在性过滤在无该目录的环境会吃掉条目——2026-10-29 CI 实发）
      setSkillDirs([glob('~/.agents/skills')])
      setAgentDirs([glob('~/.agents/agents')])
      expect(getSkillDirs()).toEqual(['~/.agents/skills'])
      expect(getAgentDirs()).toEqual(['~/.agents/agents'])
    })

    it('overwrites in order (drag-to-reorder writes new array)', () => {
      setSkillDirs([glob('c'), glob('a'), glob('b')])
      expect(getSkillDirs()).toEqual(['c', 'a', 'b'])
    })

    it('persists to disk as v2 (re-read via fresh cache after invalidate)', () => {
      setSkillDirs([glob('~/.agents/skills')])
      invalidateDiscoveryCache()
      const onDisk = JSON.parse(readFileSync(discoveryPath, 'utf-8'))
      expect(onDisk.version).toBe(2)
      expect(onDisk.skill).toEqual({ projectPaths: [], globalPaths: ['~/.agents/skills'] })
    })

    it('keeps file when all six fields empty（全空 = 用户显式取消全部勾选，不被默认态复活）', () => {
      setSkillDirs([glob('~/.pi/agent/skills')])
      expect(existsSync(discoveryPath)).toBe(true)
      // 清空 → 六字段全空 → 文件保留（旧「空则删」已移除：删文件会让下次读回落默认态，
      // 用户关掉的目录在下次读取时「复活」为勾选）
      setSkillDirs([])
      setAgentDirs([])
      setExtensionDirs([])
      expect(existsSync(discoveryPath)).toBe(true)
      // 再读返回用户显式写入的全空态，而非 preset 默认勾选态
      expect(readDiscovery()).toEqual(EMPTY_V2)
    })
  })

  describe('setExtensionDirs', () => {
    it('writes extensionDirs and preserves existing skillDirs/agentDirs', () => {
      setSkillDirs([glob('~/.agents/skills')])
      setAgentDirs([glob('~/.agents/agents')])
      setExtensionDirs([glob('~/.pi/agent/extensions')])
      expect(getExtensionDirs()).toEqual(['~/.pi/agent/extensions'])
      expect(getSkillDirs()).toEqual(['~/.agents/skills'])
      expect(getAgentDirs()).toEqual(['~/.agents/agents'])
    })

    it('keeps file when extension emptied too（全空文件保留，不再删档）', () => {
      setSkillDirs([glob('~/.pi/agent/skills')])
      setSkillDirs([])
      setAgentDirs([])
      setExtensionDirs([glob('~/.pi/agent/extensions')])
      expect(existsSync(discoveryPath)).toBe(true)
      expect(getExtensionDirs()).toEqual(['~/.pi/agent/extensions'])
      setExtensionDirs([])
      expect(existsSync(discoveryPath)).toBe(true)
      expect(getExtensionDirs()).toEqual([])
    })
  })

  describe('writeDiscovery (full overwrite)', () => {
    it('writes full v2 config object', () => {
      writeDiscovery({
        version: 2,
        skill: { projectPaths: ['x'], globalPaths: ['y'] },
        agent: { projectPaths: [], globalPaths: ['z'] },
        extension: { projectPaths: [], globalPaths: [] },
      })
      expect(readDiscovery()).toEqual({
        version: 2,
        skill: { projectPaths: ['x'], globalPaths: ['y'] },
        agent: { projectPaths: [], globalPaths: ['z'] },
        extension: { projectPaths: [], globalPaths: [] },
      })
    })
  })

  describe('external change visibility (revision fingerprint)', () => {
    it('serves external file change on next read without invalidate; invalidate still forces reread', () => {
      setSkillDirs([glob('v1')])
      writeFileSync(discoveryPath, JSON.stringify({
        version: 2,
        skill: { projectPaths: [], globalPaths: ['v2-external'] },
        agent: { projectPaths: [], globalPaths: [] },
        extension: { projectPaths: [], globalPaths: [] },
      }), 'utf-8')
      // 指纹失配 → 重读：外部改动无需失效即下一次 read 可见
      expect(getSkillDirs()).toEqual(['v2-external'])
      // invalidate 显式失效路径保持可用
      writeFileSync(discoveryPath, JSON.stringify({
        version: 2,
        skill: { projectPaths: [], globalPaths: ['v3-external'] },
        agent: { projectPaths: [], globalPaths: [] },
        extension: { projectPaths: [], globalPaths: [] },
      }), 'utf-8')
      invalidateDiscoveryCache()
      expect(getSkillDirs()).toEqual(['v3-external'])
    })
  })
})
})
})
describe('npm-skill-bundle', () => {
describe('skill-dir-config', () => {
describe('discovery-store setSkillDirs 脏数据写入过滤（v2 SkillDirConfig[]，与 buildDirConfigs 对齐，ADR §5）', () => {
  let discoveryPath: string
  let discoveryTmpDir: string
  let realDir: string

  beforeEach(() => {
    discoveryTmpDir = mkdtempSync(join(tmpdir(), 'discovery-filter-'))
    discoveryPath = join(discoveryTmpDir, 'discovery.json')
    setDiscoveryPath(discoveryPath)
    realDir = mkdtempSync(join(tmpdir(), 'skill-real-'))
  })

  afterEach(() => {
    rmSync(discoveryTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    rmSync(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('剔除不存在的绝对路径脏数据（/path/a 等 pi 占位符），保留存在的', () => {
    setSkillDirs([glob_m2('/path/a'), glob_m2('/path/b'), glob_m2(realDir)])
    expect(getSkillDirs()).toEqual([realDir])
  })

  it('preset 成员即使不存在也保留（推荐候选语义，豁免 existsSync）；已移出预设的路径按普通绝对路径过滤', () => {
    // 家目录隔离走 homedirOverride（env-stub 在本 vitest 环境不回写 native environ）：
    // 本机真实 ~/.pi/agent/skills 若在，pi 路径会因「存在」而保留，测不出「非成员被
    // 过滤」语义（2026-10-29 CI 实发）——pi 路径已移出预设（taiji/pi 数据隔离）
    const fakeHome = mkdtempSync(join(tmpdir(), 'skill-home-preset-'))
    homedirOverride.current = fakeHome
    try {
      setSkillDirs([glob_m2('~/.agents/skills'), glob_m2('~/.pi/agent/skills'), glob_m2('/path/a')])
      expect(getSkillDirs()).toEqual(['~/.agents/skills'])
    } finally {
      homedirOverride.current = undefined
      rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('相对路径不检查存在性（project scope，无 cwd 上下文）', () => {
    setSkillDirs([proj_m2('.agents/skills'), proj_m2('.taiji/skills'), glob_m2('/path/a')])
    expect(getSkillDirs()).toEqual(['.agents/skills', '.taiji/skills'])
  })

  it('~ 展开后存在的路径保留（确定性，不依赖测试机）', () => {
    // 同上：家目录隔离走 homedirOverride，fakeHome 落 tmpdir（fs-guard 白名单），~ 展开语义保留
    const fakeHome = mkdtempSync(join(tmpdir(), 'skill-home-set-'))
    homedirOverride.current = fakeHome
    try {
      const tmpHomeSubdir = mkdtempSync(join(fakeHome, '.skill-settest-'))
      const tildePath = '~/' + basename(tmpHomeSubdir)
      setSkillDirs([glob_m2(tildePath), glob_m2('/path/a')])
      expect(getSkillDirs()).toEqual([tildePath])
    } finally {
      homedirOverride.current = undefined
      // fakeHome 递归删除已覆盖其下 fixture，无需单独清理 tmpHomeSubdir
      rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('按 scope 分发写 projectPaths/globalPaths（getSkillPathScopes 验证）', () => {
    setSkillDirs([glob_m2(realDir), proj_m2('.agents/skills'), glob_m2('~/.agents/skills')])
    expect(getSkillPathScopes()).toEqual({
      projectPaths: ['.agents/skills'],
      globalPaths: [realDir, '~/.agents/skills'],
    })
  })

  it('合并顺序：project 在前（优先级 > 全局），保留各组内顺序', () => {
    setSkillDirs([glob_m2(realDir), glob_m2('~/.agents/skills'), glob_m2('/path/a'), proj_m2('.agents/skills')])
    // '/path/a' 被过滤；project('.agents/skills') 在前，global(realDir, ~/.agents/skills) 在后
    expect(getSkillDirs()).toEqual(['.agents/skills', realDir, '~/.agents/skills'])
  })

  it('文件缺失（ENOENT）→ 读回落到默认态：preset 全勾（.agents 约定，无 claude/pi）', () => {
    // 新装 / 首启：discovery.json 不存在时，UI 打开即见 .agents 约定目录默认勾选，无需手动配置。
    setDiscoveryPath(join(discoveryTmpDir, 'nonexistent', 'discovery.json'))
    const scopes = getSkillPathScopes()
    expect(scopes.projectPaths).toEqual(['.agents/skills'])
    expect(scopes.globalPaths).toEqual(['~/.agents/skills'])
    // agent / extension 同构默认勾选
    expect(getAgentPathScopes().globalPaths).toContain('~/.pi/agent/agents')
    expect(getExtensionPathScopes().projectPaths).toEqual(['.pi/extensions', '.taiji/extensions'])
  })

  it('用户显式取消全部勾选 → 全空态持久保留，不会被默认态复活', () => {
    // 旧「六字段全空 → 删文件」会让下次读回落到默认态，用户关掉的目录重启后「复活」。
    // 现在：全空写入后文件保留，读回仍为全空（用户意图优先于默认值）。
    // （前置 ENOENT 用例改写了 store 路径，此处先拨回本 describe 的固定路径。）
    setDiscoveryPath(discoveryPath)
    setSkillDirs([])
    setAgentDirs([])
    setExtensionDirs([])
    expect(existsSync(discoveryPath)).toBe(true)
    expect(getSkillDirs()).toEqual([])
    expect(getAgentDirs()).toEqual([])
    expect(getExtensionDirs()).toEqual([])
    expect(getSkillPathScopes()).toEqual({ projectPaths: [], globalPaths: [] })
  })
})
})
})
