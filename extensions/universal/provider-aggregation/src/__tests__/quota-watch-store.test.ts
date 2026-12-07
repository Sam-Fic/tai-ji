/**
 * 守望状态存储 mkdtemp 单测（真 IO，临时目录自建自清——S7 建议的仓库内回归面）。
 * 覆盖面：
 *  - readWatchStateDetailed 损坏分类与留证边界（M4：非常规文件与不可读不留证，
 *    解析失败留证改名 + 稳定标记——恢复回执的动作必须与目录事实一致）
 *  - 损坏拒绝回执按类别分流（arm / stop 共用 builder；M4）
 *  - 名额占位被占的 busy 回执（M3：显式 null，不给工具出口 undefined）
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { getQuotaWatchDir, getQuotaWatchStatePath } from '@zhushanwen/extension-protocol/provider-store-paths'

import { buildCorruptStateReceipt, QuotaWatchService } from '../quota-watch/arm.ts'
import { readWatchStateDetailed } from '../quota-watch/watch-store.ts'

const SESSION = 'store-unit-sess'

function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'quota-watch-store-unit-'))
}

function watchJsonPath(dataDir: string): string {
  return getQuotaWatchStatePath(dataDir, SESSION)
}

/** 最小合法状态文件（isWatchStateFile guard 可过的显式来源形态）。 */
function validStateJson(): string {
  return JSON.stringify({
    version: 1,
    sessionId: SESSION,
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

describe('readWatchStateDetailed：损坏分类与留证边界（M4）', () => {
  it('合法记录 → ok（分类基线：不是「一切皆损坏」）', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, validStateJson())
      const read = readWatchStateDetailed(dataDir, SESSION)
      expect(read.kind).toBe('ok')
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('非常规文件（目录占位，与 FIFO 同判）→ corrupt 且不留证：目录里没有标记与备份（M4）', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      mkdirSync(path)
      const read = readWatchStateDetailed(dataDir, SESSION)
      expect(read).toEqual({ kind: 'corrupt', reason: 'not a regular file', quarantined: false })
      // 挡路的只有 watch.json 本身——回执若让用户删标记与备份，动作不可执行
      expect(readdirSync(dirname(path))).toEqual(['watch.json'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('不可读（权限 000）→ corrupt 且不留证（M4）', () => {
    const dataDir = makeDataDir()
    const path = watchJsonPath(dataDir)
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, validStateJson())
      chmodSync(path, 0o000)
      const read = readWatchStateDetailed(dataDir, SESSION)
      expect(read).toEqual({ kind: 'corrupt', reason: 'unreadable', quarantined: false })
      expect(readdirSync(dirname(path))).toEqual(['watch.json'])
    } finally {
      // 恢复权限让临时目录可清理
      chmodSync(path, 0o600)
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('非法 JSON → 留证：watch.json 改名 + 稳定标记在场，quarantined true（M4 对照类）', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'not json {{{')
      const read = readWatchStateDetailed(dataDir, SESSION)
      expect(read.kind).toBe('corrupt')
      if (read.kind !== 'corrupt') return
      expect(read.quarantined).toBe(true)
      const files = readdirSync(dirname(path))
      expect(files).toContain('watch.json.corrupt-marker')
      expect(files.some((f) => f.startsWith('watch.json.corrupt-') && f !== 'watch.json.corrupt-marker')).toBe(true)
      expect(files).not.toContain('watch.json')
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('留证标记在场（watch.json 已不在）→ fail-closed corrupt，quarantined true（card-05-7）', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(`${path}.corrupt-marker`, '')
      const read = readWatchStateDetailed(dataDir, SESSION)
      expect(read).toEqual({ kind: 'corrupt', reason: 'quarantined corrupt state present', quarantined: true })
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('buildCorruptStateReceipt：恢复动作按损坏类别分流（M4）', () => {
  const statePath = '/data/ext-sessions/s/quota-watch/watch.json'
  const ARM_IMPACT = '无法判定单名额，已拒绝启动以免留下第二个守望'

  it('已留证（解析失败）→ 删标记与备份的既有指引，带状态文件路径', () => {
    const r = buildCorruptStateReceipt('not valid JSON', true, statePath, ARM_IMPACT)
    expect(r.level).toBe('error')
    expect(r.text).toContain(statePath)
    expect(r.text).toContain('watch.json.corrupt-marker')
    expect(r.text).toContain('.corrupt-*')
    expect(r.text).toContain(ARM_IMPACT)
  })

  it('非常规文件 → 移走或删除该文件本身，不指向不存在的标记与备份', () => {
    const r = buildCorruptStateReceipt('not a regular file', false, statePath, ARM_IMPACT)
    expect(r.level).toBe('error')
    expect(r.text).toContain(statePath)
    expect(r.text).toContain('移走或删除')
    expect(r.text).not.toContain('corrupt-marker')
  })

  it('不可读 → 修正文件与所在目录读取权限，不指向不存在的标记与备份', () => {
    const r = buildCorruptStateReceipt('unreadable', false, statePath, '无法判定是否有守望在运行')
    expect(r.level).toBe('error')
    expect(r.text).toContain(statePath)
    expect(r.text).toContain('读取权限')
    expect(r.text).not.toContain('corrupt-marker')
  })
})

describe('QuotaWatchService.arm：名额占位被占（M3）', () => {
  it('占位被本进程持有 → busy 回执显式 providerId/untilMs null，alreadyRunning true', async () => {
    const dataDir = makeDataDir()
    const dir = getQuotaWatchDir(dataDir, 'store-unit-busy')
    mkdirSync(dir, { recursive: true })
    // 占位负载 = acquireArmSlot 的写方形态：只有持有者 pid 与获取时刻
    writeFileSync(join(dir, 'arm.lock'), `${JSON.stringify({ pid: process.pid, startedAtMs: Date.now() })}\n`)
    const prev = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    try {
      const service = new QuotaWatchService({} as never, { getRouteView: () => undefined, readFreshQuotaSnapshots: () => new Map() })
      const busy = await service.arm({ sessionId: 'store-unit-busy', explicitProviderId: 'prov-a', untilMs: null, ctx: {} as never })
      expect(busy.level).toBe('info')
      expect(busy.alreadyRunning).toBe(true)
      expect(busy.providerId).toBeNull()
      expect(busy.untilMs).toBeNull()
      expect(busy.text).not.toContain('undefined')
    } finally {
      if (prev === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
      else process.env.TAIJI_AGENT_DATA_DIR = prev
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
