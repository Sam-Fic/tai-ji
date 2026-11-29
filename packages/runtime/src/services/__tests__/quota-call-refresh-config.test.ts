/**
 * quota-call-refresh 阈值配置 helper 单元测试（quota-call-refresh §G4）。
 *
 * 覆盖 getQuotaCallRefreshConfig / setQuotaCallRefreshConfig 的读写语义：
 * - 读：文件不存在 → 缺省 50 + corrupted:false；坏 JSON / 顶层非对象 / threshold 缺字段 /
 *   类型不符 / 越界 → 缺省 50 + corrupted:true（不隔离不覆写，下次 set 即修复）；
 * - 写：threshold 非正整数或越界 → ok:false + error 且不落盘；合法值原子落盘
 *   （tmp + rename，唯一 tmp 后缀，落盘后无 tmp 残留）。
 *
 * 策略：真实 tmpdir（mkdtempSync，fs-guard 白名单内）+ 纯函数 configDir 参数注入，
 * 不 mock fs、不碰真实数据目录。与 terminal-config 的 ConfigService 层测试互补——
 * 本文件直测域模块（读侧判定谓词与写侧校验是同一函数，两侧行为在此同文件锁定）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/quota-call-refresh-config.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
// execSync 走 child_process（fs-guard 的 node:fs mock 不透出它；mkfifo 只能用子进程）
import { execSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT } from '@taiji/shared'
import { getQuotaCallRefreshConfig, setQuotaCallRefreshConfig } from '../quota-call-refresh-config-helper.js'

const CONFIG_FILE = 'quota-call-refresh.json'

describe('quota-call-refresh-config-helper 读侧', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quota-call-refresh-cfg-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('QCR-1: 文件不存在 → 缺省阈值 + corrupted:false', () => {
    const { config, corrupted } = getQuotaCallRefreshConfig(dir)
    expect(corrupted).toBe(false)
    expect(config).toEqual({ threshold: QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT })
    expect(config.threshold).toBe(50)
  })

  it('QCR-2: 完整合法文件 → 原样返回 + corrupted:false', () => {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ threshold: 7 }), 'utf-8')
    const { config, corrupted } = getQuotaCallRefreshConfig(dir)
    expect(corrupted).toBe(false)
    expect(config).toEqual({ threshold: 7 })
  })

  it('QCR-3: 坏 JSON → 缺省阈值 + corrupted:true（不覆写用户文件）', () => {
    writeFileSync(join(dir, CONFIG_FILE), '{ not valid json,,,', 'utf-8')
    const { config, corrupted } = getQuotaCallRefreshConfig(dir)
    expect(corrupted).toBe(true)
    expect(config.threshold).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
    // 读侧不修复：原样保留损坏内容，等用户下次 set 覆盖
    expect(readFileSync(join(dir, CONFIG_FILE), 'utf-8')).toBe('{ not valid json,,,')
  })

  it('QCR-4: 顶层非对象（数组 / 标量）→ 缺省 + corrupted:true', () => {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify([1, 2]), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir)).toEqual({
      config: { threshold: QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT },
      corrupted: true,
    })
    writeFileSync(join(dir, CONFIG_FILE), '50', 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)
  })

  it('QCR-5: threshold 缺字段 / 类型不符 → 缺省 + corrupted:true', () => {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({}), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ threshold: '50' }), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ threshold: 12.5 }), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)
  })

  it('QCR-6: threshold 越界（0 / 10001）→ 缺省 + corrupted:true', () => {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ threshold: 0 }), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir)).toEqual({
      config: { threshold: QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT },
      corrupted: true,
    })
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ threshold: 10001 }), 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)
  })
})

describe('quota-call-refresh-config-helper 写侧', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quota-call-refresh-cfg-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('QCR-7: 阈值越界（0 / 10001 / 非整数 / 非数字）→ ok:false + error 且不落盘', () => {
    for (const bad of [0, 10001, 12.5, Number.NaN]) {
      const result = setQuotaCallRefreshConfig(dir, { threshold: bad })
      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/threshold out of range/)
      // F05-4：越界文案带恢复指引（缺它用户只知道被拒、不知道去哪改）
      expect(result.error).toContain('Settings > Usage')
    }
    // 越界拒写不落盘：目录里既无配置文件也无 tmp 残留
    expect(existsSync(join(dir, CONFIG_FILE))).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  it('QCR-11: FIFO 置位配置路径 → 立即 corrupted 回落（不挂起——F05-1 升格）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcr-fifo-'))
    const fifo = join(dir, CONFIG_FILE)
    execSync(`mkfifo ${fifo}`)
    try {
      // 无 isFile 门禁时 readFileSync 对 FIFO 无限阻塞 → 用例级超时即红
      const r = getQuotaCallRefreshConfig(dir)
      expect(r.corrupted).toBe(true)
      expect(r.config.threshold).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('QCR-13: configDir 不存在但父目录可写 → set 自动建目录并落盘（D4-3：mkdir 在 try 内）', () => {
    const parent = mkdtempSync(join(tmpdir(), 'qcr-mkdir-'))
    const dir = join(parent, 'nested', 'config') // 两层均不存在
    try {
      const w = setQuotaCallRefreshConfig(dir, { threshold: 7 })
      expect(w.ok).toBe(true)
      expect(getQuotaCallRefreshConfig(dir).config.threshold).toBe(7)
    } finally {
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('QCR-12: symlink → 常规文件按目标内容读（D4-5：stat 跟随，FIFO 仍拒）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcr-symlink-'))
    const target = join(dir, 'real.json')
    writeFileSync(target, JSON.stringify({ threshold: 9 }))
    const link = join(dir, CONFIG_FILE)
    symlinkSync(target, link)
    try {
      const r = getQuotaCallRefreshConfig(dir)
      expect(r.corrupted).toBe(false)
      expect(r.config.threshold).toBe(9)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('QCR-10: 只读目录写入 → ok:false + error（不裸抛——F05-2）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qcr-readonly-'))
    chmodSync(dir, 0o555)
    try {
      const r = setQuotaCallRefreshConfig(dir, { threshold: 7 })
      expect(r.ok).toBe(false)
      expect(r.error).toContain('write quota-call-refresh.json failed')
    } finally {
      chmodSync(dir, 0o755)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('QCR-8: 合法值原子落盘（tmp + rename，2 空格缩进，无 tmp 残留）+ 回读一致', () => {
    const result = setQuotaCallRefreshConfig(dir, { threshold: 20 })
    expect(result.ok).toBe(true)
    expect(result.error).toBeUndefined()

    // 落盘内容 = 规范化后的单字段 JSON（2 空格缩进，照 terminal.json 范式）
    expect(readFileSync(join(dir, CONFIG_FILE), 'utf-8')).toBe('{\n  "threshold": 20\n}')
    // 原子写清理：目录里只剩目标文件，无 .tmp_ 残留
    expect(readdirSync(dir)).toEqual([CONFIG_FILE])

    const { config, corrupted } = getQuotaCallRefreshConfig(dir)
    expect(corrupted).toBe(false)
    expect(config).toEqual({ threshold: 20 })
  })

  it('QCR-9: 覆盖写修复损坏文件（坏文件 → set 成功 → corrupted 归 false）', () => {
    writeFileSync(join(dir, CONFIG_FILE), 'not json at all', 'utf-8')
    expect(getQuotaCallRefreshConfig(dir).corrupted).toBe(true)

    expect(setQuotaCallRefreshConfig(dir, { threshold: 3 }).ok).toBe(true)
    const { config, corrupted } = getQuotaCallRefreshConfig(dir)
    expect(corrupted).toBe(false)
    expect(config).toEqual({ threshold: 3 })
  })
})
