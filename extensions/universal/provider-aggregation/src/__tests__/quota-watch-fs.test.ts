/**
 * 守望 fs 读侧 mkdtemp 单测（真 IO，临时目录自建自清；真进程链路走 e2e 探针族）。
 * 覆盖面（coverage-gate 增量面的 fs 适配半边——纯函数半边在 quota-watch.test.ts）：
 *  - provider-quota-config：providers.json quota 窄面读取（缺失/损坏/无条目/字段全集/
 *    表/enabled 畸形 fail-closed/非常规文件守卫；读故障分因上浮——invalid-json /
 *    unreadable 带 errno / irregular，缺失不落故障）
 *  - fetcher-resolve：models.json provider 信息窄面（缺失/损坏/条目收窄/非常规文件守卫，
 *    读故障同分因词表）
 *  - watch-registry：overlay 畸形分因（缺失/非常规文件/权限/坏 JSON/形状不合法）回退
 *    纯基线并告警 + 内容指纹（card-05-4 / card-08-1）+ preset 视图
 *  - fs-read-guard：读前文件类型探测四态（card-05-2 共享助手，符号链接跟随语义）
 *  - cli-path：CLI 产物路径双形态探测（bundle 同目录 / 仓库根 staged 树 / 双缺 null）
 *  - watch-store 写侧与名额占位生命周期（原子写权限位 / slot acquire-busy-回收-release /
 *    残留占位接管 card-02-1 / FIFO 占位 blocked card-05-7 / stop 占位判定 / 旧结果清理
 *    分因 / 日志句柄打开 / 结果文件读取守卫 / tmp 清理 ENOENT 静默 card-05-7）
 */
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

import { EXTENSIONS_ROOT_ENV } from '@zhushanwen/pi-ext-guards'
import { getProviderExtrasPath, getQuotaWatchDir, getQuotaWatchLogPath, getQuotaWatchResultPath, getQuotaWatchStatePath } from '@zhushanwen/extension-protocol/provider-store-paths'

/** logger 捕获（card-05-7 静默断言用；其余用例不断言日志内容）。 */
const loggerWarn = vi.hoisted(() => vi.fn())
vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => ({ warn: loggerWarn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}))

import { buildQuotaFetcherRegistry } from '@taiji/quota-fetchers'

import { quotaWatchCliEnvironmentForm, resolveQuotaWatchCliPath } from '../quota-watch/cli-path.ts'
import { probeReadableFile, readableProbeFailureText } from '../quota-watch/fs-read-guard.ts'
import { buildQuotaPresetView } from '../quota-watch/fetcher-view.ts'
import { readProviderInfoTable } from '../quota-watch/fetcher-resolve.ts'
import { readProviderQuotaConfig, readProviderQuotaTable } from '../quota-watch/provider-quota-config.ts'
import { readOverlaySectionWithFingerprint } from '../quota-watch/watch-registry.ts'
import {
  acquireArmSlot,
  clearWatchResult,
  probeArmSlotHold,
  openWatchLog,
  readWatchResult,
  releaseArmSlot,
  writeWatchState,
} from '../quota-watch/watch-store.ts'

const SESSION = 'fs-unit-sess'

/** makeDataDir 建出的目录登记（afterEach 统一清理——rr2-13：此前 52 处调用只有个别
 * 用例自带 rmSync，每跑一遍在本文件留下数十个系统临时目录）。 */
const madeDataDirs: string[] = []

afterEach(() => {
  loggerWarn.mockClear()
  for (const dir of madeDataDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  madeDataDirs.length = 0
})

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quota-watch-fs-unit-'))
  madeDataDirs.push(dir)
  return dir
}

/** 测试侧注册表装配小助手（rr-17：buildWatchRegistry 生产入口退役，测试走唯一读点
 * + 能力层纯函数组合；warns 收集器供告警断言）。 */
function buildTestRegistry(dataDir: string, warn: (message: string) => void = () => {}) {
  return buildQuotaFetcherRegistry(readOverlaySectionWithFingerprint(dataDir, warn).section)
}

/** 最小合法状态文件（isWatchStateFile guard 可过的显式来源形态）。 */
function validStateJson(sessionId = SESSION): string {
  return JSON.stringify({
    version: 1,
    sessionId,
    status: 'stopped',
    providerId: 'prov-a',
    target: { kind: 'explicit' },
    pid: 1,
    startedAtMs: 1,
    untilMs: null,
    delivered: false,
    updatedAtMs: 1,
  })
}

// ── provider-quota-config ────────────────────────────────────────────────

describe('readProviderQuotaConfig：providers.json quota 窄面', () => {
  it('文件缺失 → config null + fault null（读不到与没配置对入口语义一致）', () => {
    const agentDir = makeDataDir()
    expect(readProviderQuotaConfig(agentDir, 'prov-a')).toEqual({ config: null, fault: null })
  })

  it('损坏 JSON → config null + fault invalid-json 且不抛（值面磁盘异常不发明额外面，分因上浮）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), 'not json {', 'utf8')
    const read = readProviderQuotaConfig(agentDir, 'prov-a')
    expect(read.config).toBeNull()
    expect(read.fault?.kind).toBe('invalid-json')
  })

  it('无该 provider / 无 quota 域 → config null + fault null', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { 'prov-b': { quota: { enabled: true } }, 'prov-c': {} },
    }), 'utf8')
    expect(readProviderQuotaConfig(agentDir, 'prov-a')).toEqual({ config: null, fault: null })
    expect(readProviderQuotaConfig(agentDir, 'prov-c')).toEqual({ config: null, fault: null })
  })

  it('字段全集直投（fetcher/cookieSet/apiKeySet/credentialSource/params/workspace）；enabled 缺省按启用读', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { 'prov-a': { quota: {
        fetcher: 'zai', cookieSet: true, apiKeySet: false,
        credentialSource: 'exclusive', params: { ws: 'https://x' }, workspace: 'legacy-ws',
      } } },
    }), 'utf8')
    const read = readProviderQuotaConfig(agentDir, 'prov-a')
    expect(read.fault).toBeNull()
    expect(read.config).toEqual({
      fetcher: 'zai', enabled: true, cookieSet: true, apiKeySet: false,
      credentialSource: 'exclusive', params: { ws: 'https://x' }, workspace: 'legacy-ws',
    })
  })

  it('enabled=false 照读（停用语义归消费侧判定）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { 'prov-a': { quota: { enabled: false, fetcher: 'zai' } } },
    }), 'utf8')
    expect(readProviderQuotaConfig(agentDir, 'prov-a').config?.enabled).toBe(false)
  })

  it('enabled 畸形值按停用（card-05-6 fail-closed）：字符串 "false" / 0 / null 不按「开」处理', () => {
    for (const malformed of ['false', 0, null, 'off']) {
      const agentDir = makeDataDir()
      mkdirSync(join(agentDir, 'config'), { recursive: true })
      writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
        version: 1,
        providers: { 'prov-a': { quota: { enabled: malformed, fetcher: 'zai' } } },
      }), 'utf8')
      expect(readProviderQuotaConfig(agentDir, 'prov-a').config?.enabled).toBe(false)
    }
  })

  it('providers.json 是非常规文件（目录占位）→ config null / 空表 + fault irregular（card-05-2，不进可能挂起的 open）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config', 'providers.json'), { recursive: true })
    const read = readProviderQuotaConfig(agentDir, 'prov-a')
    expect(read.config).toBeNull()
    expect(read.fault).toEqual({ kind: 'irregular', description: 'directory' })
    const tableRead = readProviderQuotaTable(agentDir)
    expect(tableRead.table).toEqual({})
    expect(tableRead.fault).toEqual({ kind: 'irregular', description: 'directory' })
  })

  it('providers.json 读权限失败（chmod 000 的 owner 读 EACCES）→ fault unreadable 带 errno（读失败与无配置分因）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    const path = getProviderExtrasPath(agentDir)
    writeFileSync(path, '{}', 'utf8')
    chmodSync(path, 0o000)
    try {
      const read = readProviderQuotaConfig(agentDir, 'prov-a')
      expect(read.config).toBeNull()
      expect(read.fault).toEqual({ kind: 'unreadable', detail: 'EACCES' })
      expect(readProviderQuotaTable(agentDir).fault).toEqual({ kind: 'unreadable', detail: 'EACCES' })
    } finally {
      chmodSync(path, 0o644)
    }
  })

  it('readProviderQuotaTable：全表键序读取；providers 域缺失 → 空表 fault null', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: {
        'prov-a': { quota: { enabled: true, fetcher: 'zai' } },
        'prov-b': {},
      },
    }), 'utf8')
    const read = readProviderQuotaTable(agentDir)
    expect(read.fault).toBeNull()
    expect(Object.keys(read.table)).toEqual(['prov-a'])
    expect(read.table['prov-a']?.fetcher).toBe('zai')
    expect(readProviderQuotaTable(makeDataDir())).toEqual({ table: {}, fault: null })
  })
})

// ── fetcher-resolve：models.json 信息窄面 ────────────────────────────────

describe('readProviderInfoTable：models.json provider 信息窄面', () => {
  it('文件缺失 → 空表 fault null；损坏 → 空表 + fault invalid-json（fail-safe：不发明匹配事实，分因上浮）', () => {
    expect(readProviderInfoTable(makeDataDir())).toEqual({ table: {}, fault: null })
    const agentDir = makeDataDir()
    writeFileSync(join(agentDir, 'models.json'), 'broken {', 'utf8')
    const read = readProviderInfoTable(agentDir)
    expect(read.table).toEqual({})
    expect(read.fault?.kind).toBe('invalid-json')
  })

  it('providers 段条目只取 name/baseUrl 两键；非对象条目丢弃', () => {
    const agentDir = makeDataDir()
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        'prov-a': { name: 'A', baseUrl: 'https://a', apiKey: 'ignored' },
        'prov-b': 'not-an-object',
        42: { name: 'numeric-key' },
      },
    }), 'utf8')
    const read = readProviderInfoTable(agentDir)
    expect(read.fault).toBeNull()
    expect(read.table['prov-a']).toEqual({ name: 'A', baseUrl: 'https://a' })
    expect(read.table['prov-b']).toBeUndefined()
    expect(read.table['42']).toEqual({ name: 'numeric-key' })
  })

  it('models.json 是非常规文件（目录占位）→ 空表 + fault irregular（card-05-2，不进可能挂起的 open）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'models.json'), { recursive: true })
    const read = readProviderInfoTable(agentDir)
    expect(read.table).toEqual({})
    expect(read.fault).toEqual({ kind: 'irregular', description: 'directory' })
  })
})

// ── watch-registry：overlay 三畸形回退纯基线并告警（fs 适配半边） ─────────

describe('守望注册表装配（overlay 三畸形） / buildQuotaPresetView', () => {
  /** 完整合法的声明式覆盖条目（域 guard 可过；条目形状权威在能力层 isDeclarativeFetcherConfig）。 */
  const overlayCfg = () => ({
    label: 'Over', auth: ['api-key'], credential: 'bearer',
    requests: [{ name: 'main', url: 'http://127.0.0.1:9/quota' }],
    windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
  })

  it('overlay 缺失（文件不在场）→ 纯基线 ⊕ 手写注册表 + 一行告警（W11）', () => {
    const warns: string[] = []
    const registry = buildTestRegistry(makeDataDir(), (m) => warns.push(m))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('absent')
    // 手写 opendesign 常驻（基线副本已随 assets 退役——注册表只来自能力层包）
    expect(registry.has('opendesign')).toBe(true)
    expect(registry.ids().length).toBeGreaterThan(1)
  })

  it('overlay 是非常规文件（目录占位）→ 回退纯基线 + 一行含原因的告警（card-05-2，干净失败不挂起）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), { recursive: true })
    const warns: string[] = []
    const registry = buildTestRegistry(dataDir, (m) => warns.push(m))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('not a regular file')
    expect(warns[0]).toContain('directory')
    expect(registry.has('opendesign')).toBe(true)
  })

  it('信封形态覆盖（生产磁盘形态）→ 新 id 并入注册表', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(), source: 'test', etags: {},
      data: { version: 1, fetchers: { 'e2e-over': overlayCfg() } },
    }), 'utf8')
    const warns: string[] = []
    const registry = buildTestRegistry(dataDir, (m) => warns.push(m))
    expect(warns).toHaveLength(0)
    expect(registry.has('e2e-over')).toBe(true)
    expect(registry.has('opendesign')).toBe(true)
  })

  it('三种畸形各自回退纯基线并告警：不是合法 JSON / 信封形状不合法 / 数据段或条目畸形连坐（W11）', () => {
    const baselineIds = () => buildTestRegistry(makeDataDir(), () => {}).ids()

    // 畸形一：不是合法 JSON
    const badJson = makeDataDir()
    mkdirSync(join(badJson, 'remote-config'), { recursive: true })
    writeFileSync(join(badJson, 'remote-config', 'quota-fetchers.json'), 'broken {', 'utf8')
    const warnsJson: string[] = []
    const registryJson = buildTestRegistry(badJson, (m) => warnsJson.push(m))
    expect(warnsJson).toHaveLength(1)
    expect(warnsJson[0]).toContain('not valid JSON')
    expect([...registryJson.ids()].sort()).toEqual([...baselineIds()].sort())

    // 畸形二：信封形状不合法（带信封特征键但不满足信封判据——runtime 同形 absent）
    const badEnvelope = makeDataDir()
    mkdirSync(join(badEnvelope, 'remote-config'), { recursive: true })
    writeFileSync(join(badEnvelope, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: 'not-a-number', data: {},
    }), 'utf8')
    const warnsEnvelope: string[] = []
    const registryEnvelope = buildTestRegistry(badEnvelope, (m) => warnsEnvelope.push(m))
    expect(warnsEnvelope).toHaveLength(1)
    expect(warnsEnvelope[0]).toContain('shape rejected')
    expect([...registryEnvelope.ids()].sort()).toEqual([...baselineIds()].sort())

    // 畸形三：数据段被域 guard 整体拒用（data version 不符 / 条目畸形连坐——对比二代价三：
    // 整个 overlay 回退基线，不部分采纳）
    for (const data of [{ version: 2, fetchers: {} }, { version: 1, fetchers: { broken: { label: 'x', requests: [] } } }]) {
      const badData = makeDataDir()
      mkdirSync(join(badData, 'remote-config'), { recursive: true })
      writeFileSync(join(badData, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
        version: 1, checkedAt: Date.now(), data,
      }), 'utf8')
      const warnsData: string[] = []
      const registryData = buildTestRegistry(badData, (m) => warnsData.push(m))
      expect(warnsData).toHaveLength(1)
      expect(warnsData[0]).toContain('shape rejected')
      expect([...registryData.ids()].sort()).toEqual([...baselineIds()].sort())
      expect(registryData.has('broken')).toBe(false)
    }
  })

  it('presets 段在场 → 整体替换基线；段畸形 → 回退基线（单读派生，rr-5）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    const baselineLen = buildQuotaPresetView(null).length
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, presets: [{ fetcher: 'f', label: 'Only', auth: ['api-key'], match: { baseUrlPattern: 'example.com' } }] },
    }), 'utf8')
    expect(buildQuotaPresetView(readOverlaySectionWithFingerprint(dataDir, () => {}).section)).toHaveLength(1)

    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, presets: 'broken' },
    }), 'utf8')
    expect(buildQuotaPresetView(readOverlaySectionWithFingerprint(dataDir, () => {}).section)).toHaveLength(baselineLen)
  })

  it('fetchers 段畸形连坐 presets：注册表段被拒 → presets 一并回退基线（rr-12 单读连坐，与 runtime 对齐）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    // fetchers 段畸形（条目缺字段被域 guard 拒）+ presets 段合法：runtime 的单处读点
    // 连坐整份 overlay → listQuotaPresets 回退基线；守望单读派生后 presets 同步回退。
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: {
        version: 1,
        fetchers: { broken: { label: 'x', requests: [] } },
        presets: [{ fetcher: 'f', label: 'Only', auth: ['api-key'], match: { baseUrlPattern: 'example.com' } }],
      },
    }), 'utf8')
    const outcome = readOverlaySectionWithFingerprint(dataDir, () => {})
    expect(outcome.section).toBeNull()
    expect(outcome.degrade).toBe('shape')
    expect(buildQuotaPresetView(outcome.section)).toHaveLength(buildQuotaPresetView(null).length)
  })

  // ── card-05-4：读失败分因（缺失/特殊文件/权限/解析失败各自文案 + 恢复动作一行） ──

  it('overlay 读权限失败 → 分因文案含 errno 与恢复动作（card-05-4；chmod 000 的 owner 读 EACCES）', () => {
    const dataDir = makeDataDir()
    const overlay = join(dataDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(overlay, '{}', 'utf8')
    chmodSync(overlay, 0o000)
    try {
      const warns: string[] = []
      expect(buildTestRegistry(dataDir, (m) => warns.push(m)).has('opendesign')).toBe(true)
      expect(warns).toHaveLength(1)
      expect(warns[0]).toContain('read failed')
      expect(warns[0]).toContain('permissions')
    } finally {
      chmodSync(overlay, 0o644)
    }
  })

  it('overlay 是 FIFO → 分因文案含 FIFO 形态与恢复动作，快速返回不挂起（card-05-1 / card-05-4）', () => {
    const dataDir = makeDataDir()
    const overlay = join(dataDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    execSync(`mkfifo ${JSON.stringify(overlay)}`)
    const warns: string[] = []
    expect(buildTestRegistry(dataDir, (m) => warns.push(m)).has('opendesign')).toBe(true)
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('not a regular file (FIFO)')
    expect(warns[0]).toContain('move it aside')
  })

  it('overlay 是指向设备文件的符号链接 → 分因拒绝不进无界读（card-05-1；/dev/zero 类形态吃满内存的入口已封）', () => {
    const dataDir = makeDataDir()
    const overlay = join(dataDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    symlinkSync('/dev/zero', overlay)
    const warns: string[] = []
    expect(buildTestRegistry(dataDir, (m) => warns.push(m)).has('opendesign')).toBe(true)
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('not a regular file')
  })

  // ── card-01-2 / card-05-3 / card-08-1 基座：overlay 内容指纹（同一次读同源派生） ──

  it('overlay 在场 → 指纹 = 归一化数据段的 16 位 hex；仅 checkedAt 变 → 同指纹；坏 JSON → 无指纹（rr-2 / card-08-1）', () => {
    const dataDir = makeDataDir()
    const overlay = join(dataDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(overlay, JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, fetchers: {} },
    }), 'utf8')
    const warns: string[] = []
    const outcome = readOverlaySectionWithFingerprint(dataDir, (m) => warns.push(m))
    expect(outcome.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(outcome.degrade).toBeNull()
    expect(warns).toHaveLength(0)

    // 信封 checkedAt 变化（数据段不变）→ 指纹不变（rr-2：归一化数据段基准，不误报）
    writeFileSync(overlay, JSON.stringify({
      version: 1, checkedAt: Date.now() + 5_000,
      data: { version: 1, fetchers: {} },
    }), 'utf8')
    const sameSection = readOverlaySectionWithFingerprint(dataDir, () => {})
    expect(sameSection.fingerprint).toBe(outcome.fingerprint)

    // 数据段变化 → 指纹变（arm↔CLI 比对的身份凭据）
    writeFileSync(overlay, JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, fetchers: { 'x': { label: 'X', auth: ['api-key'], credential: 'bearer', requests: [{ name: 'm', url: 'http://127.0.0.1:9/q' }], windows: [{ slot: 'fiveHour', pct: { path: 'd.p', via: 'direct' }, resetSec: { path: 'd.r', mode: 'relativeMs' } }] } } },
    }), 'utf8')
    const changed = readOverlaySectionWithFingerprint(dataDir, () => {})
    expect(changed.fingerprint).not.toBeNull()
    expect(changed.fingerprint).not.toBe(outcome.fingerprint)

    // 坏 JSON → 缺席哨兵指纹（rr2-3：帧恒带字段，CLI 恒比对；不再是无指纹不比对）
    writeFileSync(overlay, 'not json {{{', 'utf8')
    const after = readOverlaySectionWithFingerprint(dataDir, (m) => warns.push(m))
    expect(after.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(after.fingerprint).not.toBe(outcome.fingerprint)
    expect(after.degrade).toBe('invalid-json')
    expect(warns.some((m) => m.includes('not valid JSON'))).toBe(true)
  })

  it('overlay 缺失 / 非常规文件 → 缺席哨兵指纹（rr2-3：帧恒带该字段，CLI 恒比对）（card-08-1）', () => {
    const absent = readOverlaySectionWithFingerprint(makeDataDir(), () => {})
    // 哨兵值钉死 = sha256('no-overlay') 前 16 位：e2e 直跑探针（lib/harness.mjs
    // OVERLAY_ABSENT_FINGERPRINT）按同一字面量独立计算，两侧漂移在 CLI 恒比对下
    // 必然失配退出——此断言把源侧常量与探针镜像钉在同一值
    expect(absent.fingerprint).toBe('a6ac0ae17ae65106')
    expect(absent.section).toBeNull()

    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), { recursive: true })
    const outcome = readOverlaySectionWithFingerprint(dataDir, () => {})
    expect(outcome.fingerprint).toBe(absent.fingerprint)
  })

  it('数据段深嵌套未知键 → 指纹派生按形状分因降级（rr2-4）：回基线 + 哨兵指纹，不裸抛', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    // 域 guard 不校验未知键：fetchers 段合法 + 深嵌套 junk 键让归一化递归栈溢出
    const junk = `[${'['.repeat(50_000)}${']'.repeat(50_000)}]`
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), `{"version":1,"checkedAt":1,"data":{"version":1,"fetchers":{},"junk":${junk}}}`, 'utf8')
    const warns: string[] = []
    const outcome = readOverlaySectionWithFingerprint(dataDir, (m) => warns.push(m))
    expect(outcome.section).toBeNull()
    expect(outcome.degrade).toBe('shape')
    expect(outcome.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(warns.some((m) => m.includes('shape rejected'))).toBe(true)
  })
})

// ── fs-read-guard：读前文件类型探测（card-05-2 共享助手） ────────────────

describe('probeReadableFile：读前文件类型四态', () => {
  it('absent / regular / irregular（目录）三态', () => {
    const dir = makeDataDir()
    expect(probeReadableFile(join(dir, 'missing.json')).kind).toBe('absent')
    const file = join(dir, 'ok.json')
    writeFileSync(file, '{}', 'utf8')
    expect(probeReadableFile(file).kind).toBe('regular')
    const subdir = join(dir, 'occupied.json')
    mkdirSync(subdir, { recursive: true })
    const probe = probeReadableFile(subdir)
    expect(probe.kind).toBe('irregular')
    if (probe.kind === 'irregular') {
      expect(probe.description).toBe('directory')
      expect(readableProbeFailureText(probe)).toBe('not a regular file (directory)')
    }
  })

  it('符号链接到常规文件 = regular（跟随链接：open 读的是目标，基线行为保留）', () => {
    const dir = makeDataDir()
    const file = join(dir, 'real.json')
    writeFileSync(file, '{}', 'utf8')
    const link = join(dir, 'link.json')
    symlinkSync(file, link)
    expect(probeReadableFile(link).kind).toBe('regular')
  })
})

// ── cli-path：产物路径双形态探测 ─────────────────────────────────────────

describe('resolveQuotaWatchCliPath：双形态探测', () => {
  it('bundle 形态：模块同目录有产物 → 直取', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quota-watch-cli-bundle-'))
    const bundlePath = join(dir, 'quota-watch-cli.js')
    writeFileSync(bundlePath, '', 'utf8')
    expect(resolveQuotaWatchCliPath(pathToFileURL(bundlePath).href)).toBe(bundlePath)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('源码形态：向上找仓库根 → staged 树产物路径', () => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'quota-watch-cli-repo-'))
    mkdirSync(join(fakeRoot, 'scripts'), { recursive: true })
    writeFileSync(join(fakeRoot, 'scripts', 'bundle-extensions.mjs'), '', 'utf8')
    const stagedSegments = ['apps', 'electron', 'resources', 'extensions', '@zhushanwen', 'pi-provider-aggregation']
    const stagedDir = join(fakeRoot, ...stagedSegments)
    mkdirSync(stagedDir, { recursive: true })
    writeFileSync(join(stagedDir, 'quota-watch-cli.js'), '', 'utf8')
    const moduleUrl = pathToFileURL(join(fakeRoot, 'src', 'deep', 'mod.js')).href
    expect(resolveQuotaWatchCliPath(moduleUrl)).toBe(join(stagedDir, 'quota-watch-cli.js'))
    rmSync(fakeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('仓库根不可定位 / staged 产物缺失 → null（入口回执零进程启动）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quota-watch-cli-none-'))
    const moduleUrl = pathToFileURL(join(dir, 'mod.js')).href
    writeFileSync(join(dir, 'mod.js'), '', 'utf8')
    expect(resolveQuotaWatchCliPath(moduleUrl)).toBeNull()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
})

describe('resolveQuotaWatchCliPath：env 资源根 override（TAIJI_EXTENSIONS_ROOT）', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env[EXTENSIONS_ROOT_ENV]
  })

  afterEach(() => {
    if (saved === undefined) delete process.env[EXTENSIONS_ROOT_ENV]
    else process.env[EXTENSIONS_ROOT_ENV] = saved
  })

  it('env 命中 + 产物在场 → 返回 env 包目录下的产物（优先于 bundle/repo 探测）', () => {
    const dir = makeDataDir()
    const pkgDir = join(dir, 'pi-provider-aggregation')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'quota-watch-cli.js'), '', 'utf8')
    process.env[EXTENSIONS_ROOT_ENV] = dir

    expect(resolveQuotaWatchCliPath(pathToFileURL(join(dir, 'src', 'mod.js')).href)).toBe(
      join(pkgDir, 'quota-watch-cli.js'),
    )
  })

  it('env 命中但产物缺失 → 回退现逻辑（独立模块形态 → null，环境形态判定不受 env 影响）', () => {
    const dir = makeDataDir()
    process.env[EXTENSIONS_ROOT_ENV] = dir
    const moduleUrl = pathToFileURL(join(dir, 'mod.js')).href

    expect(resolveQuotaWatchCliPath(moduleUrl)).toBeNull()
    expect(quotaWatchCliEnvironmentForm(moduleUrl)).toBe('standalone')
  })
})

// ── watch-store：写侧与名额占位生命周期 ──────────────────────────────────

describe('watch-store 写侧与占位生命周期', () => {
  it('writeWatchState：原子落盘 0600 + 目录 0700；round-trip 可读', () => {
    const dataDir = makeDataDir()
    writeWatchState(dataDir, SESSION, JSON.parse(validStateJson()))
    const path = getQuotaWatchStatePath(dataDir, SESSION)
    expect(existsSync(path)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(getQuotaWatchDir(dataDir, SESSION)).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(path, 'utf8')).sessionId).toBe(SESSION)
  })

  it('acquireArmSlot：首取 acquired → 再取 busy → release 后可再取', () => {
    const dataDir = makeDataDir()
    const first = acquireArmSlot(dataDir, SESSION)
    expect(first.kind).toBe('acquired')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('busy')
    if (first.kind === 'acquired') releaseArmSlot(first.slot)
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
  })

  it('acquireArmSlot：陈旧占位（持有者 pid 已死）→ 清掉后重取成功', () => {
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    // pid 2^22 上界内几乎不可能存活的本机 pid（macOS pid_max 99999）
    writeFileSync(lockPath, '99998 1', 'utf8')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
  })

  it('probeArmSlotHold：无锁 free；本进程锁 held；合法已死锁清除后 free（rr-6 与 acquire 同一探测）', () => {
    const dataDir = makeDataDir()
    expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('free')
    const acquired = acquireArmSlot(dataDir, SESSION)
    expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('held')
    if (acquired.kind === 'acquired') releaseArmSlot(acquired.slot)
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    writeFileSync(lockPath, '99998 1', 'utf8')
    expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('free')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('arm.lock 是非常规文件（目录占位）→ acquire blocked + stop 探测 blocked 同结论（card-05-7 / rr-6）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock'), { recursive: true })
    const acquired = acquireArmSlot(dataDir, SESSION)
    expect(acquired.kind).toBe('blocked')
    if (acquired.kind === 'blocked') {
      expect(acquired.reason).toContain('directory')
      expect(acquired.reason).toContain('arm.lock')
    }
    const held = probeArmSlotHold(dataDir, SESSION)
    expect(held.kind).toBe('blocked')
    if (held.kind === 'blocked') expect(held.reason).toContain('directory')
  })

  // ── card-02-1 / rr-1：0 字节 / 不可解析占位 = 旧版两步写入或强杀的遗留，保守接管 ──

  it('arm.lock 0 字节残留（旧版写者第二步失败形态）→ warn 留痕后接管；占位负载为原子写入的 pid 负载（rr-1）', () => {
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    writeFileSync(lockPath, '', 'utf8')
    const acquired = acquireArmSlot(dataDir, SESSION)
    expect(acquired.kind).toBe('acquired')
    // 接管后占位内容 = 本进程持有者（`<pid> <pidStartTimeSec>` 负载；不再是残留）
    const tokens = readFileSync(lockPath, 'utf8').trim().split(/\s+/)
    expect(Number(tokens[0])).toBe(process.pid)
    expect(readFileSync(lockPath, 'utf8')).not.toContain('{')
  })

  it('arm.lock 不可解析残留（强杀形态）→ warn 留痕后接管；probeArmSlotHold 同判清除（card-02-1）', () => {
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    writeFileSync(lockPath, 'not json {{{', 'utf8')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
    // probeArmSlotHold：残留 → 清掉返回 free（不再永久回「守望正在启动」）
    writeFileSync(lockPath, '', 'utf8')
    expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('free')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('arm.lock 是 FIFO → acquire blocked + stop 探测 blocked（card-05-7 / rr-6：不进可能挂起的 open）', () => {
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    execSync(`mkfifo ${JSON.stringify(lockPath)}`)
    const acquired = acquireArmSlot(dataDir, SESSION)
    expect(acquired.kind).toBe('blocked')
    if (acquired.kind === 'blocked') expect(acquired.reason).toContain('FIFO')
    const held = probeArmSlotHold(dataDir, SESSION)
    expect(held.kind).toBe('blocked')
    if (held.kind === 'blocked') expect(held.reason).toContain('FIFO')
  })

  it('result.json 是非常规文件（目录占位）→ 按无结果处理（readWatchResult null）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(getQuotaWatchResultPath(dataDir, SESSION)), { recursive: true })
    expect(readWatchResult(dataDir, SESSION)).toBeNull()
  })

  it('clearWatchResult：absent 静默；在场清除；再读 null', () => {
    const dataDir = makeDataDir()
    clearWatchResult(dataDir, SESSION)
    const resultPath = getQuotaWatchResultPath(dataDir, SESSION)
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    writeFileSync(resultPath, validStateJson(), 'utf8')
    clearWatchResult(dataDir, SESSION)
    expect(existsSync(resultPath)).toBe(false)
    expect(readWatchResult(dataDir, SESSION)).toBeNull()
  })

  it('clearWatchResult：路径被目录占位 → 抛分因错误（含形态与路径，card-05-7——EPERM 不再误读成权限不足）', () => {
    const dataDir = makeDataDir()
    const resultPath = getQuotaWatchResultPath(dataDir, SESSION)
    mkdirSync(resultPath, { recursive: true })
    expect(() => clearWatchResult(dataDir, SESSION)).toThrow(/directory/)
    expect(() => clearWatchResult(dataDir, SESSION)).toThrow(/result\.json/)
    rmSync(resultPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('写失败清理的临时文件 ENOENT → 静默（card-05-7：tmp 未创建是必然结果，不是新故障）', () => {
    const dataDir = makeDataDir()
    const dir = getQuotaWatchDir(dataDir, SESSION)
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o500)
    // 只读目录：writeFileSync open 失败 → tmp 未创建 → unlink ENOENT（静默）→ 原始写失败上抛
    expect(() => writeWatchState(dataDir, SESSION, JSON.parse(validStateJson()))).toThrow()
    expect(loggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('tmp cleanup skipped'))
    chmodSync(dir, 0o700)
  })

  it('readWatchResult：损坏形态 → null（guard 拒绝），合法形态 round-trip', () => {
    const dataDir = makeDataDir()
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    const resultPath = getQuotaWatchResultPath(dataDir, SESSION)
    writeFileSync(resultPath, JSON.stringify({ version: 99 }), 'utf8')
    expect(readWatchResult(dataDir, SESSION)).toBeNull()
    rmSync(resultPath, { force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('openWatchLog：新建句柄可写 + 权限位 0600', () => {
    const dataDir = makeDataDir()
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    const fd = openWatchLog(dataDir, SESSION)
    expect(fd).toBeGreaterThan(0)
    const logPath = getQuotaWatchLogPath(dataDir, SESSION)
    writeFileSync(fd, 'probe', 'utf8')
    expect(statSync(logPath).mode & 0o777).toBe(0o600)
  })

  it('目录已存在且 0755 → 收紧到 0700（已存在目录补 chmod）', () => {
    const dataDir = makeDataDir()
    const dir = getQuotaWatchDir(dataDir, SESSION)
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    chmodSync(dir, 0o755)
    writeWatchState(dataDir, SESSION, JSON.parse(validStateJson()))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('写侧顺带清理旧版本固定名 tmp 残留（常规文件才删）', () => {
    const dataDir = makeDataDir()
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    const legacyTmp = `${getQuotaWatchStatePath(dataDir, SESSION)}.tmp`
    writeFileSync(legacyTmp, 'stale', 'utf8')
    writeWatchState(dataDir, SESSION, JSON.parse(validStateJson()))
    expect(existsSync(legacyTmp)).toBe(false)
  })
})

// ── 守望 CLI 不写 overlay（card-08-2：运行前后 sha256 不变 + 正对照） ────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('守望 CLI overlay 写盘纯度（card-08-2）', () => {
  const sha256Of = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

  /** 从源码构建 CLI 产物（与 scripts/bundle-extensions.mjs bundleQuotaWatchCli 同 esbuild 选项）。 */
  async function buildCliBundle(outdir: string): Promise<string> {
    const { build } = await import('esbuild')
    const outfile = join(outdir, 'quota-watch-cli.js')
    await build({
      entryPoints: [join(import.meta.dirname, '..', 'quota-watch', 'cli', 'cli-main.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      keepNames: true,
      outfile,
      logLevel: 'silent',
    })
    return outfile
  }

  it('CLI 完整运行一轮：overlay sha256 前后不变；同一次运行写出的 result.json 在场（正对照）', async () => {
    const { spawn } = await import('node:child_process')
    const { createServer } = await import('node:http')
    const workDir = makeDataDir()
    const cliPath = await buildCliBundle(workDir)

    // mock 额度服务：声明式 fetcher 首查应答（pct=50，600s 后重置）
    const mock = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { pct: 50, resetMs: 600_000 } }))
    })
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve))
    const mockPort = (mock.address() as { port: number }).port

    const overlayPath = join(workDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(workDir, 'remote-config'), { recursive: true })
    writeFileSync(overlayPath, JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, fetchers: { 'purity-fetcher': {
        label: 'Purity Probe', auth: ['api-key'], credential: 'bearer',
        requests: [{ name: 'main', url: `http://127.0.0.1:${mockPort}/quota` }],
        windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
      } } },
    }), 'utf8')

    const stateDir = join(workDir, 'ext-sessions', 'purity-sess', 'quota-watch')
    // rr2-3：CLI 恒比对指纹——直跑帧带上与 arm 同源的读点指纹（同一份 overlay）
    const overlayFingerprint = readOverlaySectionWithFingerprint(workDir, () => {}).fingerprint
    const frame = {
      version: 1, sessionId: 'purity-sess', providerId: 'purity-prov',
      fetcherId: 'purity-fetcher', dataDir: workDir,
      credential: 'bearer-cred', authKind: 'api-key', stateDir,
      overlayFingerprint,
      startedAtMs: Date.now(),
      untilMs: Date.now() + 1500,
      pollIntervalMs: 200,
      resetBufferMs: 300,
    }

    const before = sha256Of(overlayPath)
    const child = spawn(process.execPath, [cliPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.write(`${JSON.stringify(frame)}\n`)
    child.stdin.end()
    const stderr: string[] = []
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')))

    // 等 CLI 收尾（显式截止 1.5s 后到点 → reason=deadline 写 result.json 退出）；
    // 用例自身 30s 超时兜底，CLI 不退即红（异常行为本就该显性失败）
    const resultPath = join(stateDir, 'result.json')
    await vi.waitFor(() => expect(existsSync(resultPath)).toBe(true), { timeout: 15_000, interval: 25 })
    const exitCode = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode)
      child.on('exit', (code) => resolve(code))
    })
    mock.close()

    expect(existsSync(resultPath)).toBe(true)
    const result = JSON.parse(readFileSync(resultPath, 'utf8')) as { reason?: string }
    expect(result.reason).toBe('deadline')
    expect(exitCode).toBe(0)
    expect(sha256Of(overlayPath)).toBe(before)
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }, 30_000)

  it('指纹不一致 = 帧不可执行（rr-2）：exit 2、不写 result.json、stderr 带 cause 标记，模拟服务零命中', async () => {
    const { spawn } = await import('node:child_process')
    const workDir = makeDataDir()
    const cliPath = await buildCliBundle(workDir)

    let mockHits = 0
    const { createServer } = await import('node:http')
    const mock = createServer((_req, res) => {
      mockHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { pct: 50, resetMs: 600_000 } }))
    })
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve))
    const mockPort = (mock.address() as { port: number }).port

    const overlayPath = join(workDir, 'remote-config', 'quota-fetchers.json')
    mkdirSync(join(workDir, 'remote-config'), { recursive: true })
    writeFileSync(overlayPath, JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, fetchers: { 'fp-mismatch-fetcher': {
        label: 'FP Probe', auth: ['api-key'], credential: 'bearer',
        requests: [{ name: 'main', url: `http://127.0.0.1:${mockPort}/quota` }],
        windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
      } } },
    }), 'utf8')

    const stateDir = join(workDir, 'ext-sessions', 'fp-sess', 'quota-watch')
    // 帧指纹 = 陈旧值（arm 之后的 overlay 已被改写的形态）：CLI 不得照常执行
    const frame = {
      version: 1, sessionId: 'fp-sess', providerId: 'fp-prov',
      fetcherId: 'fp-mismatch-fetcher', dataDir: workDir,
      credential: 'bearer-cred', authKind: 'api-key', stateDir,
      startedAtMs: Date.now(),
      untilMs: Date.now() + 1500,
      overlayFingerprint: '0123456789abcdef',
      pollIntervalMs: 1000,
      resetBufferMs: 300,
    }
    const child = spawn(process.execPath, [cliPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.write(`${JSON.stringify(frame)}\n`)
    child.stdin.end()
    const stderr: string[] = []
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')))
    const exitCode = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode)
      child.on('exit', (code) => resolve(code))
    })
    mock.close()

    expect(exitCode).toBe(2)
    expect(existsSync(join(stateDir, 'result.json'))).toBe(false)
    const errText = stderr.join('')
    expect(errText).toContain('exit2 cause=fingerprint-mismatch')
    expect(mockHits).toBe(0)
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }, 30_000)
})

// ── 升格单测：占位原子创建矩阵 + stop 分流（rr-1 / rr-6） ─────────────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('arm 占位与 stop 分流（rr-1 / rr-6 升格）', () => {
  it('占位负载 = 本进程活 pid（新负载形态）→ acquire busy / stop 探测 held', async () => {
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    const { getProcessStartTimeSec } = await import('@zhushanwen/extension-protocol/background-task')
    const startSec = getProcessStartTimeSec(process.pid)
    if (startSec === undefined) throw new Error('ps unavailable in test env')
    writeFileSync(lockPath, `${process.pid} ${startSec}`, 'utf8')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('busy')
    expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('held')
    expect(existsSync(lockPath)).toBe(true)
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('死 pid 唯一名 tmp 残留 → acquire 顺带清扫（rr-1 确定性通道）；活 pid tmp 不动', () => {
    const dataDir = makeDataDir()
    const dir = getQuotaWatchDir(dataDir, SESSION)
    mkdirSync(dir, { recursive: true })
    const deadTmp = join(dir, `arm.lock.99998.deadbeef.tmp`)
    const liveTmp = join(dir, `arm.lock.${process.pid}.cafe01.tmp`)
    writeFileSync(deadTmp, '99998 1', 'utf8')
    writeFileSync(liveTmp, `${process.pid} 1`, 'utf8')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
    expect(existsSync(deadTmp)).toBe(false)
    expect(existsSync(liveTmp)).toBe(true)
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('stop：arm.lock 被 FIFO 占用 → 回执含「移走该路径」且不再声称守望正在启动（rr-6）', async () => {
    const { QuotaWatchService } = await import('../quota-watch/arm.ts')
    const dataDir = makeDataDir()
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    execSync(`mkfifo ${JSON.stringify(lockPath)}`)
    const prev = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    try {
      const service = new QuotaWatchService({} as never, { getRouteView: () => undefined, readFreshQuotaSnapshots: () => new Map() })
      const r = await service.stop(SESSION)
      expect(r.level).toBe('info')
      expect(r.text).toContain('移走该路径')
      expect(r.text).toContain('没有在运行的守望')
      expect(r.text).not.toContain('正在启动')
    } finally {
      if (prev === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
      else process.env.TAIJI_AGENT_DATA_DIR = prev
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
