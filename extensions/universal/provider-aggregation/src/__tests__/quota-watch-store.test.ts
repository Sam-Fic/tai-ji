/**
 * 守望状态存储 mkdtemp 单测（真 IO，临时目录自建自清——S7 建议的仓库内回归面）。
 * 覆盖面：
 *  - readWatchStateDetailed 损坏分类与留证边界（M4：非常规文件与不可读不留证，
 *    解析失败留证改名 + 稳定标记——恢复回执的动作必须与目录事实一致）
 *  - 损坏拒绝回执按类别分流（arm / stop 共用 builder；M4）
 *  - 名额占位被占的 busy 回执（M3：显式 null，不给工具出口 undefined）
 */
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { getQuotaWatchDir, getQuotaWatchLogPath, getQuotaWatchResultPath, getQuotaWatchStatePath } from '@zhushanwen/extension-protocol/provider-store-paths'

import { buildCorruptStateReceipt, QuotaWatchService } from '../quota-watch/arm.ts'
import { WATCH_LOG_MAX_BYTES } from '../quota-watch/quota-watch-constants.ts'
import { acquireArmSlot, openWatchLog, probeArmSlotHold, readWatchResult, readWatchStateDetailed, writeWatchState } from '../quota-watch/watch-store.ts'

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

// ── 存取异常分支补口（2026-12-07 coverage-gate round 2：warn 通道与降级语义） ──

describe('watch-store 存取异常分支补口', () => {
  it('watch 目录无搜索权限 → 标记探测不可判按 fail-closed「留证标记在场」分类', () => {
    // 目录 0o000：标记 lstat 与 watch.json lstat 同败——hasCorruptMarker 先判，
    // 「不可判」≠ absent → 按留证标记在场收口（宁误报损坏不漏报）
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, validStateJson())
      chmodSync(dirname(path), 0o000)
      try {
        const read = readWatchStateDetailed(dataDir, SESSION)
        expect(read.kind).toBe('corrupt')
        if (read.kind === 'corrupt') {
          expect(read.reason).toBe('quarantined corrupt state present')
          expect(read.quarantined).toBe(true)
        }
      } finally {
        chmodSync(dirname(path), 0o700)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('非法 JSON + 状态目录只读 → 留证改名与标记写失败只记 warn，损坏判定不变', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'not-json{')
      chmodSync(dirname(path), 0o555)
      try {
        const read = readWatchStateDetailed(dataDir, SESSION)
        expect(read.kind).toBe('corrupt')
        if (read.kind === 'corrupt') expect(read.quarantined).toBe(true)
      } finally {
        chmodSync(dirname(path), 0o700)
      }
      // 改名未发生：watch.json 原样在场（隔离动作失败的降级面）
      expect(readWatchStateDetailed(dataDir, SESSION).kind).toBe('corrupt')
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('result.json 读盘异常（权限 000）→ null（状态机按无结果文件）', () => {
    const dataDir = makeDataDir()
    try {
      const path = getQuotaWatchResultPath(dataDir, SESSION)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ version: 1, sessionId: SESSION, providerId: 'prov-a', pid: 1, startedAtMs: 1, finishedAtMs: 2, exitCode: 0, reason: 'recovered', untilMs: null, expectedResetAt: null, firstQuery: null, lastQuery: null, polledRounds: 0 }))
      chmodSync(path, 0o000)
      try {
        expect(readWatchResult(dataDir, SESSION)).toBeNull()
      } finally {
        chmodSync(path, 0o600)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('result.json 非法 JSON → null', () => {
    const dataDir = makeDataDir()
    try {
      const path = getQuotaWatchResultPath(dataDir, SESSION)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '{broken')
      expect(readWatchResult(dataDir, SESSION)).toBeNull()
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('writeWatchState：状态目录只读 → 写入抛错（遗留 tmp 清理失败只记 warn）', () => {
    const dataDir = makeDataDir()
    try {
      const path = watchJsonPath(dataDir)
      mkdirSync(dirname(path), { recursive: true })
      // 遗留固定名 tmp（旧版本残留形态）：常规文件在场，清理走 unlink 失败 warn 面
      writeFileSync(`${path}.tmp`, 'legacy')
      chmodSync(dirname(path), 0o555)
      try {
        expect(() => writeWatchState(dataDir, SESSION, JSON.parse(validStateJson()))).toThrow()
      } finally {
        chmodSync(dirname(path), 0o700)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('acquireArmSlot：目录只读（唯一名 tmp 建不了）→ 抛错由 arm 回执「占位失败」（rr-1 单步创建）', () => {
    const dataDir = makeDataDir()
    try {
      const dir = getQuotaWatchDir(dataDir, SESSION)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'arm.lock'), '4194304 1')
      chmodSync(dir, 0o555)
      try {
        expect(() => acquireArmSlot(dataDir, SESSION)).toThrowError()
      } finally {
        chmodSync(dir, 0o700)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('probeArmSlotHold：锁内容不可解析 → stale 清掉按 free（rr-1 保守接管，不再永久「正在启动」）', () => {
    const dataDir = makeDataDir()
    try {
      const dir = getQuotaWatchDir(dataDir, SESSION)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'arm.lock'), '{not-json')
      expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('free')
      expect(readdirSync(dir).some((n) => n === 'arm.lock')).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('probeArmSlotHold：陈旧锁（持锁 pid 已死）清理失败 → 保守按 held', () => {
    const dataDir = makeDataDir()
    try {
      const dir = getQuotaWatchDir(dataDir, SESSION)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'arm.lock'), '4194304 1')
      chmodSync(dir, 0o555)
      try {
        expect(probeArmSlotHold(dataDir, SESSION).kind).toBe('held')
      } finally {
        chmodSync(dir, 0o700)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('acquireArmSlot：死进程遗留的暂扣文件（rr2-2 withhold）随 acquire 清扫，活进程的不动', () => {
    const dataDir = makeDataDir()
    try {
      const dir = getQuotaWatchDir(dataDir, SESSION)
      mkdirSync(dir, { recursive: true })
      // 死 pid 的暂扣残留（接管方在暂扣与删除之间崩溃的形态）与活 pid（本进程）的 tmp
      const deadWithhold = join(dir, 'arm.lock.withhold.99998.0a1b2c')
      writeFileSync(deadWithhold, '99998 1', 'utf8')
      const ownTmp = join(dir, `arm.lock.${process.pid}.0a1b2c.tmp`)
      writeFileSync(ownTmp, `${process.pid} 1`, 'utf8')
      expect(acquireArmSlot(dataDir, SESSION).kind).toBe('acquired')
      expect(existsSync(deadWithhold)).toBe(false)
      expect(existsSync(ownTmp)).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ── watch.log 尺寸上限轮转（dmg-r1-7：追加打开零上限 = 跨多次 arm 无界增长） ──

describe('openWatchLog：watch.log 尺寸上限轮转', () => {
  function makeOversizedLog(): string {
    const dataDir = makeDataDir()
    mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
    writeFileSync(getQuotaWatchLogPath(dataDir, SESSION), 'x'.repeat(WATCH_LOG_MAX_BYTES + 1))
    return dataDir
  }

  it('超限 → 轮转 .old（原内容整体保留在 .old，新句柄写新文件）', () => {
    const dataDir = makeOversizedLog()
    try {
      const logPath = getQuotaWatchLogPath(dataDir, SESSION)
      const fd = openWatchLog(dataDir, SESSION)
      try {
        writeFileSync(fd, 'fresh', 'utf8')
      } finally {
        closeSync(fd)
      }
      expect(readFileSync(`${logPath}.old`, 'utf8')).toBe('x'.repeat(WATCH_LOG_MAX_BYTES + 1))
      expect(readFileSync(logPath, 'utf8')).toBe('fresh')
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('未超限 → 不轮转（无 .old 产生，原内容保留）', () => {
    const dataDir = makeDataDir()
    try {
      const logPath = getQuotaWatchLogPath(dataDir, SESSION)
      mkdirSync(getQuotaWatchDir(dataDir, SESSION), { recursive: true })
      writeFileSync(logPath, 'under-cap', 'utf8')
      const fd = openWatchLog(dataDir, SESSION)
      closeSync(fd)
      expect(existsSync(`${logPath}.old`)).toBe(false)
      expect(readFileSync(logPath, 'utf8')).toContain('under-cap')
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('轮转失败（.old 被目录占位，rename EISDIR）→ warn 不抛，句柄照常返回、超限日志原样在场', () => {
    const dataDir = makeOversizedLog()
    try {
      const logPath = getQuotaWatchLogPath(dataDir, SESSION)
      mkdirSync(`${logPath}.old`, { recursive: true })
      const fd = openWatchLog(dataDir, SESSION)
      try {
        expect(fd).toBeGreaterThan(0)
        // 轮转未发生：超限日志留在 watch.log（降级 = 按超限日志继续追加），路径原样
        expect(readFileSync(logPath, 'utf8')).toBe('x'.repeat(WATCH_LOG_MAX_BYTES + 1))
      } finally {
        closeSync(fd)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
