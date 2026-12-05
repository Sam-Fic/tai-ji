/**
 * discovery-store agent dirs env 单测（agent-dir-bridge A-2 runtime 漏斗）。
 *
 * 被测 = resolveAgentDirsWithScope（纯函数）+ getDiscoveryAgentDirsSpawnEnv（SSOT 读 +
 * JSON 组装）。断言面：
 * - scope 序反转（设置页「靠前胜出」→ pi LWW「靠后胜」的逆序映射）
 * - expandHome / 相对路径按 session cwd resolve / 存在性过滤（对齐 resolveSkillPaths）
 * - preset 成员剔除（与 core 硬编码槽同目录，防重复扫描）
 * - 跨 scope 去重保 project（高优先级）
 * - env 组装：空目录无键、JSON 值可解析回 scope 保留形态、含空格路径无歧义
 *
 * homedir mock（pi-host.test.ts 同款手法）：preset 路径含 ~/ 前缀，需可控 home 才能
 * 断言展开形态；mock 保留 node:os 其余导出（tmpdir 仍真实）。
 *
 * 落点说明：被测函数归 infra/pi/discovery-store.ts（消费点 ProcessManager.createSession
 * 在 infra，三层单向禁止反向 import services 实现；discovery.json SSOT 读 + env 组装同文件
 * 单源）。env 组装用例经 writeDiscovery 落测试数据目录（vitest 防线白名单 $TAIJI_AGENT_DATA_DIR，
 * mkdtemp 自建语义由 global-setup 保证），用例后重置空态防进程内缓存污染。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.hoisted：vi.mock 工厂被提升到顶层声明之前执行（discovery-store import 链在模块
// 加载期即调 homedir）——mockHomeDir 必须同域提升（pi-host.test.ts 同款手法）。
const mockHomeDir = vi.hoisted(() => {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adb-discovery-store-home-'))
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mockHomeDir }
})

import { DISCOVERY_AGENT_DIRS_ENV } from '@taiji/shared'
import {
  getDiscoveryAgentDirsSpawnEnv,
  resolveAgentDirsWithScope,
  writeDiscovery,
  type ScopedPaths,
} from '../discovery-store.js'

const EMPTY_DISCOVERY = {
  version: 2 as const,
  skill: { projectPaths: [], globalPaths: [] },
  agent: { projectPaths: [], globalPaths: [] },
  extension: { projectPaths: [], globalPaths: [] },
}

function scopesWith(projectPaths: string[], globalPaths: string[]): ScopedPaths {
  return { projectPaths, globalPaths }
}

describe('resolveAgentDirsWithScope（agent-dir-bridge runtime 侧）', () => {
  let workDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'adb-discovery-store-cwd-'))
  })

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('scope 序反转：global 段整体在前（低优先级）、project 段在后（高优先级），段内数组序反转', () => {
    const g1 = join(workDir, 'g1')
    const g2 = join(workDir, 'g2')
    const p1 = join(workDir, 'p1')
    const p2 = join(workDir, 'p2')
    for (const d of [g1, g2, p1, p2]) mkdirSync(d)

    const dirs = resolveAgentDirsWithScope(scopesWith([p1, p2], [g1, g2]), workDir)

    expect(dirs).toEqual([
      { path: g2, scope: 'global' },
      { path: g1, scope: 'global' },
      { path: p2, scope: 'project' },
      { path: p1, scope: 'project' },
    ])
  })

  it('~/ 前缀 expandHome 展开；相对路径按 session cwd resolve 为绝对路径', () => {
    const homeAgents = join(mockHomeDir, 'adb-home-agents')
    const relAgents = join(workDir, 'adb-rel-agents')
    mkdirSync(homeAgents)
    mkdirSync(relAgents)

    const dirs = resolveAgentDirsWithScope(
      scopesWith(['adb-rel-agents'], [`~${homeAgents.slice(mockHomeDir.length)}`]),
      workDir,
    )

    expect(dirs).toEqual([
      { path: homeAgents, scope: 'global' },
      { path: relAgents, scope: 'project' },
    ])
  })

  it('不存在路径被过滤（对齐 resolveSkillPaths 存在性过滤先例）', () => {
    const existing = join(workDir, 'exists')
    mkdirSync(existing)

    const dirs = resolveAgentDirsWithScope(scopesWith([join(workDir, 'missing')], [existing]), workDir)

    expect(dirs).toEqual([{ path: existing, scope: 'global' }])
  })

  it('preset 成员剔除（与 core 硬编码槽同目录，防重复扫描）：~/ 形态与 cwd 相对形态均剔', () => {
    const presetPi = join(mockHomeDir, '.pi', 'agent', 'agents')
    const presetUserAgents = join(mockHomeDir, '.agents', 'agents')
    const presetProjectAgents = join(workDir, '.agents', 'agents')
    for (const d of [presetPi, presetUserAgents, presetProjectAgents]) mkdirSync(d, { recursive: true })
    const custom = join(workDir, 'custom-agents')
    mkdirSync(custom)

    const dirs = resolveAgentDirsWithScope(
      scopesWith([presetProjectAgents, custom], ['~/.pi/agent/agents', '~/.agents/agents']),
      workDir,
    )

    expect(dirs).toEqual([{ path: custom, scope: 'project' }])
  })

  it('跨 scope 重复路径保 project（高优先级胜出），同 scope 内重复去重', () => {
    const both = join(workDir, 'both-scope')
    const pOnly = join(workDir, 'p-only')
    mkdirSync(both)
    mkdirSync(pOnly)

    const dirs = resolveAgentDirsWithScope(scopesWith([both, pOnly], [both]), workDir)

    expect(dirs).toEqual([
      { path: pOnly, scope: 'project' },
      { path: both, scope: 'project' },
    ])
  })

  it('空配置返回空数组', () => {
    expect(resolveAgentDirsWithScope(scopesWith([], []), workDir)).toEqual([])
  })
})

describe('getDiscoveryAgentDirsSpawnEnv（agent-dir-bridge env 组装，discovery.json SSOT 读）', () => {
  let workDir: string

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'adb-spawn-env-'))
    // 重置进程内缓存态（JsonStore 模块级单例，防跨用例/跨文件污染）
    writeDiscovery(EMPTY_DISCOVERY)
  })

  afterEach(() => {
    writeDiscovery(EMPTY_DISCOVERY)
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('无目录返回空对象（缺省不注入——pi 壳读 env 缺失回落既有发现链）', () => {
    expect(getDiscoveryAgentDirsSpawnEnv(workDir)).toEqual({})
  })

  it('env 键名 = shared SSOT 常量；值为 JSON 数组，解析回后 path/scope 保留', () => {
    const dir = join(workDir, 'd')
    mkdirSync(dir)
    writeDiscovery({ ...EMPTY_DISCOVERY, agent: { projectPaths: [dir], globalPaths: [] } })

    const env = getDiscoveryAgentDirsSpawnEnv(workDir)

    expect(Object.keys(env)).toEqual([DISCOVERY_AGENT_DIRS_ENV])
    expect(JSON.parse(env[DISCOVERY_AGENT_DIRS_ENV])).toEqual([{ path: dir, scope: 'project' }])
  })

  it('JSON 形态容忍含空格路径（R-2：分隔符拼接的歧义由 JSON 消解）', () => {
    const spaced = join(workDir, 'my agents dir')
    mkdirSync(spaced)
    writeDiscovery({ ...EMPTY_DISCOVERY, agent: { projectPaths: [], globalPaths: [spaced] } })

    const env = getDiscoveryAgentDirsSpawnEnv(workDir)

    expect(JSON.parse(env[DISCOVERY_AGENT_DIRS_ENV])).toEqual([{ path: spaced, scope: 'global' }])
  })
})
