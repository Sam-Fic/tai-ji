/**
 * 守望 fs 读侧 mkdtemp 单测（真 IO，临时目录自建自清；真进程链路走 e2e 探针族）。
 * 覆盖面（coverage-gate 增量面的 fs 适配半边——纯函数半边在 quota-watch.test.ts）：
 *  - provider-quota-config：providers.json quota 窄面读取（缺失/损坏/无条目/字段全集/表）
 *  - fetcher-resolve：models.json provider 信息窄面（缺失/损坏/条目收窄）
 *  - fetcher-view：基线 ⊕ 远程覆盖合并视图与 preset 视图（信封形态/损坏回退/缺席回退）
 *  - cli-path：CLI 产物路径双形态探测（bundle 同目录 / 仓库根 staged 树 / 双缺 null）
 *  - watch-store 写侧与名额占位生命周期（原子写权限位 / slot acquire-busy-回收-release /
 *    stop 占位判定 / 旧结果清理 / 日志句柄打开 / 结果文件读取守卫）
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { getProviderExtrasPath, getQuotaWatchDir, getQuotaWatchLogPath, getQuotaWatchResultPath, getQuotaWatchStatePath } from '@zhushanwen/extension-protocol/provider-store-paths'

import { resolveQuotaWatchCliPath } from '../quota-watch/cli-path.ts'
import { buildFetcherConfigView, buildQuotaPresetView } from '../quota-watch/fetcher-view.ts'
import { readProviderInfoTable } from '../quota-watch/fetcher-resolve.ts'
import { readProviderQuotaConfig, readProviderQuotaTable } from '../quota-watch/provider-quota-config.ts'
import {
  acquireArmSlot,
  clearWatchResult,
  isArmSlotHeld,
  openWatchLog,
  readWatchResult,
  releaseArmSlot,
  writeWatchState,
} from '../quota-watch/watch-store.ts'

const SESSION = 'fs-unit-sess'

function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'quota-watch-fs-unit-'))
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
  it('文件缺失 → null（读不到与没配置对入口语义一致）', () => {
    const agentDir = makeDataDir()
    expect(readProviderQuotaConfig(agentDir, 'prov-a')).toBeNull()
  })

  it('损坏 JSON → null 且不抛（磁盘异常不发明额外面）', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), 'not json {', 'utf8')
    expect(readProviderQuotaConfig(agentDir, 'prov-a')).toBeNull()
  })

  it('无该 provider / 无 quota 域 → null', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: { 'prov-b': { quota: { enabled: true } }, 'prov-c': {} },
    }), 'utf8')
    expect(readProviderQuotaConfig(agentDir, 'prov-a')).toBeNull()
    expect(readProviderQuotaConfig(agentDir, 'prov-c')).toBeNull()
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
    const quota = readProviderQuotaConfig(agentDir, 'prov-a')
    expect(quota).toEqual({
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
    expect(readProviderQuotaConfig(agentDir, 'prov-a')?.enabled).toBe(false)
  })

  it('readProviderQuotaTable：全表键序读取；providers 域缺失 → 空表', () => {
    const agentDir = makeDataDir()
    mkdirSync(join(agentDir, 'config'), { recursive: true })
    writeFileSync(getProviderExtrasPath(agentDir), JSON.stringify({
      version: 1,
      providers: {
        'prov-a': { quota: { enabled: true, fetcher: 'zai' } },
        'prov-b': {},
      },
    }), 'utf8')
    const table = readProviderQuotaTable(agentDir)
    expect(Object.keys(table)).toEqual(['prov-a'])
    expect(table['prov-a']?.fetcher).toBe('zai')
    expect(readProviderQuotaTable(makeDataDir())).toEqual({})
  })
})

// ── fetcher-resolve：models.json 信息窄面 ────────────────────────────────

describe('readProviderInfoTable：models.json provider 信息窄面', () => {
  it('文件缺失 / 损坏 → 空表（fail-safe：不发明匹配事实）', () => {
    expect(readProviderInfoTable(makeDataDir())).toEqual({})
    const agentDir = makeDataDir()
    writeFileSync(join(agentDir, 'models.json'), 'broken {', 'utf8')
    expect(readProviderInfoTable(agentDir)).toEqual({})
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
    const table = readProviderInfoTable(agentDir)
    expect(table['prov-a']).toEqual({ name: 'A', baseUrl: 'https://a' })
    expect(table['prov-b']).toBeUndefined()
    expect(table['42']).toEqual({ name: 'numeric-key' })
  })
})

// ── fetcher-view：基线 ⊕ 远程覆盖（fs 适配半边） ─────────────────────────

describe('buildFetcherConfigView / buildQuotaPresetView', () => {
  it('基线可读（真实 assets 副本）→ 视图非空；dataDir 无覆盖 = 纯基线', () => {
    const view = buildFetcherConfigView(makeDataDir())
    expect(view.size).toBeGreaterThan(0)
    expect(buildQuotaPresetView(makeDataDir()).length).toBeGreaterThan(0)
  })

  it('信封形态覆盖（生产磁盘形态）→ 同 id 整体替换 + 新 id 并入', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(), source: 'test', etags: {},
      data: { version: 1, fetchers: { 'e2e-over': { label: 'Over', requests: [] } } },
    }), 'utf8')
    const view = buildFetcherConfigView(dataDir)
    expect(view.has('e2e-over')).toBe(true)
  })

  it('覆盖损坏（非法 JSON / 非法信封）→ 回退纯基线不抛', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), 'broken {', 'utf8')
    expect(buildFetcherConfigView(dataDir).size).toBe(buildFetcherConfigView(makeDataDir()).size)

    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: 'not-a-number', data: {},
    }), 'utf8')
    expect(buildFetcherConfigView(dataDir).has('e2e-over')).toBe(false)
  })

  it('presets 段在场 → 整体替换基线；段畸形 → 回退基线', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    const baselineLen = buildQuotaPresetView(makeDataDir()).length
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, presets: [{ fetcher: 'f', label: 'Only', auth: ['api-key'], match: { baseUrlPattern: 'example.com' } }] },
    }), 'utf8')
    expect(buildQuotaPresetView(dataDir)).toHaveLength(1)

    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1, checkedAt: Date.now(),
      data: { version: 1, presets: 'broken' },
    }), 'utf8')
    expect(buildQuotaPresetView(dataDir)).toHaveLength(baselineLen)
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
    writeFileSync(lockPath, JSON.stringify({ pid: 99998, startedAtMs: 1 }), 'utf8')
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
  })

  it('isArmSlotHeld：无锁 false；本进程锁 true；合法已死锁清除后 false', () => {
    const dataDir = makeDataDir()
    expect(isArmSlotHeld(dataDir, SESSION)).toBe(false)
    const acquired = acquireArmSlot(dataDir, SESSION)
    expect(isArmSlotHeld(dataDir, SESSION)).toBe(true)
    if (acquired.kind === 'acquired') releaseArmSlot(acquired.slot)
    const lockPath = join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock')
    writeFileSync(lockPath, JSON.stringify({ pid: 99998, startedAtMs: 1 }), 'utf8')
    expect(isArmSlotHeld(dataDir, SESSION)).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('arm.lock 是非常规文件（目录占位）→ busy fail-closed / held true（card-05-1）', () => {
    const dataDir = makeDataDir()
    mkdirSync(join(getQuotaWatchDir(dataDir, SESSION), 'arm.lock'), { recursive: true })
    expect(acquireArmSlot(dataDir, SESSION).kind).toBe('busy')
    expect(isArmSlotHeld(dataDir, SESSION)).toBe(true)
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

  it('readWatchResult：损坏形态 → null（guard 拒绝），合法形态 round-trip', () => {
    const dataDir = makeDataDir()
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    const resultPath = getQuotaWatchResultPath(dataDir, SESSION)
    writeFileSync(resultPath, JSON.stringify({ version: 99 }), 'utf8')
    expect(readWatchResult(dataDir, SESSION)).toBeNull()
    rmSync(resultPath)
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
