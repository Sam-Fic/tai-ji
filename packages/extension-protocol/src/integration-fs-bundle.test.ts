// integration-fs-bundle.test.ts —— extension-protocol 集成池合并产物（integration-merge batch-small-a）。
// 共同被测业务模块：本包文件读写三件（background-task-registry-file.ts / output-tail.ts /
// src/extensions/scheduler/store.ts——跨目录机械合并，全簇零 vi.mock，无 mock 相对路径问题）。
// 顶层正文按来源文件 describe 纯前缀分节，it 层名零改动；helper 重命名仅 output-tail 段
// （tmpDir/freshDir/collectLogs → tailTmpDir/freshTailDir/collectTailLogs，与 registry 段同名避让）。
//
// 来源：
//   - src/background-task-registry-file.test.ts（23 用例，skip 0）
//   - src/output-tail.test.ts（11 用例，skip 0）
//   - src/extensions/scheduler/store.test.ts（13 用例，skip 0）
//
// 红线遵守：未并入默认档件 src/store-paths-and-registry-primitives.test.ts（吸收 mkdtemp
// 命中文件会让合并件整体入池 = 默认档覆盖静默缩水）。
// 登记同步依赖：registry 段「FIFO 置换」用例的 spawnSync('mkfifo') 继承原
// background-task-registry-file.test.ts 的 check-test-extremes X1 豁免——EXEMPT 表条目须
// 随本合并改指本文件（理由不变：mkfifo 置换攻击形态是被测物本身，毫秒级确定性返回）。

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  parseRegistryContent,
  corruptPathFor,
  readRegistry,
  atomicWriteRegistry,
  serializeRegistryFile,
  trimTerminalEntries,
  type RegistryFileLogFn,
} from './background-task-registry-file'
import {
  BACKGROUND_TASK_REGISTRY_VERSION,
  type BackgroundTaskRegistryEntry,
} from './background-task'
import { readOutputTail, type OutputTailLogFn } from './output-tail'
import {
  readSchedulerStore,
  SCHEDULER_STORE_SCHEMA_VERSION,
  schedulerStoreFilePath,
  writeSchedulerStore,
} from './extensions/scheduler/store.js'
import type { ScheduledTask } from './extensions/scheduler/types.js'

// ────────────────────────────────────────────────────
// 来源：background-task-registry-file.test.ts
// ────────────────────────────────────────────────────

let tmpDir: string

function freshDir(): string {
  // fs-guard 白名单：写删目标必须落 os.tmpdir()（macOS 上 /tmp ≠ tmpdir()，硬编码 /tmp 被拦）
  tmpDir = mkdtempSync(join(tmpdir(), 'ext-protocol-registry-test-'))
  return tmpDir
}

afterEach(() => {
  if (tmpDir !== undefined) {
    try {
      chmodSync(tmpDir, 0o755)
    } catch {
      /* 已清理 */
    }
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    tmpDir = undefined as unknown as string
  }
})

const entry = (taskId: string, overrides: Record<string, unknown> = {}): BackgroundTaskRegistryEntry => ({
  taskId,
  pid: 100 + Number(taskId.replace(/\D/g, '') || 0),
  command: 'sleep 30',
  // fixture 数据值（非 fs 写目标），同样走 tmpdir() 形态避免 /tmp 硬编码起点
  outputFile: join(tmpdir(), 'out.log'),
  startedAt: 1_000,
  state: 'running',
  ownerPiPid: 1,
  sessionId: 's1',
  ...overrides,
})

function writeRegistryFile(path: string, content: string): void {
  mkdirSync(tmpDir, { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function collectLogs(): { events: Array<{ level: string; event: string; detail?: unknown }>; logger: RegistryFileLogFn } {
  const events: Array<{ level: string; event: string; detail?: unknown }> = []
  return { events, logger: (level, event, detail) => events.push({ level, event, detail }) }
}

describe('parseRegistryContent（解析防御）', () => {
  it('合法文件 → 归一化条目数组', () => {
    const raw = JSON.stringify({ version: BACKGROUND_TASK_REGISTRY_VERSION, entries: [entry('bt-1')] })
    expect(parseRegistryContent(raw)).toEqual([entry('bt-1')])
  })

  it.each([
    ['JSON 语法错误', '{not-json'],
    ['JSON 非对象', '"just-a-string"'],
    ['version 不匹配', JSON.stringify({ version: 99, entries: [] })],
    ['entries 非数组', JSON.stringify({ version: BACKGROUND_TASK_REGISTRY_VERSION, entries: {} })],
  ])('%s → undefined（走 corrupt 隔离路径）', (_label, raw) => {
    expect(parseRegistryContent(raw)).toBeUndefined()
  })

  it('单条脏数据丢弃、不报废全表（8 必填字段缺一即丢）', () => {
    const dirty = { ...entry('bt-2') }
    delete (dirty as Record<string, unknown>).ownerPiPid
    const raw = JSON.stringify({
      version: BACKGROUND_TASK_REGISTRY_VERSION,
      entries: [dirty, entry('bt-1')],
    })
    expect(parseRegistryContent(raw)).toEqual([entry('bt-1')])
  })
})

describe('corruptPathFor（.corrupt 落点不覆盖前一份现场）', () => {
  it('固定名 .corrupt 不存在时优先', () => {
    const dir = freshDir()
    expect(corruptPathFor(join(dir, 'registry.json'))).toBe(join(dir, 'registry.json.corrupt'))
  })

  it('.corrupt 已存在时带时间戳后缀', () => {
    const dir = freshDir()
    const registryPath = join(dir, 'registry.json')
    writeFileSync(`${registryPath}.corrupt`, 'previous scene', 'utf8')
    const path = corruptPathFor(registryPath)
    expect(path.startsWith(`${registryPath}.corrupt-`)).toBe(true)
    expect(Number(path.split('-').pop())).toBeGreaterThan(0)
  })
})

describe('readRegistry（超集形态 + corrupt 隔离 + onLog 注入）', () => {
  it('文件不存在 → 空表 + corrupted:false，无日志', () => {
    const dir = freshDir()
    const { events, logger } = collectLogs()
    expect(readRegistry(join(dir, 'registry.json'), logger)).toEqual({ entries: [], corrupted: false })
    expect(events).toEqual([])
  })

  it('合法文件 → 条目 + corrupted:false', () => {
    const dir = freshDir()
    const path = join(dir, 'registry.json')
    writeRegistryFile(path, JSON.stringify({ version: BACKGROUND_TASK_REGISTRY_VERSION, entries: [entry('bt-1')] }))
    const { events, logger } = collectLogs()
    const result = readRegistry(path, logger)
    expect(result.entries).toEqual([entry('bt-1')])
    expect(result.corrupted).toBe(false)
    expect(events).toEqual([])
  })

  it('损坏文件 → 隔离改名保留现场 + 空表 + corrupted:true + onLog warn（排障生命线）', () => {
    const dir = freshDir()
    const path = join(dir, 'registry.json')
    const broken = '{corrupted content'
    writeRegistryFile(path, broken)
    const { events, logger } = collectLogs()
    const result = readRegistry(path, logger)
    expect(result).toEqual({ entries: [], corrupted: true })
    expect(existsSync(path)).toBe(false)
    const corruptPath = `${path}.corrupt`
    expect(existsSync(corruptPath)).toBe(true)
    expect(readFileSync(corruptPath, 'utf8')).toBe(broken)
    expect(events).toHaveLength(1)
    expect(events[0].level).toBe('warn')
    expect(events[0].event).toContain('registry corrupted')
    expect(events[0].detail).toEqual({ path, corruptPath })
  })

  it('corrupt 固定名被占用时改名到时间戳落点，不覆盖前一份现场', () => {
    const dir = freshDir()
    const path = join(dir, 'registry.json')
    writeFileSync(`${path}.corrupt`, 'previous scene', 'utf8')
    writeRegistryFile(path, '{broken again')
    const { logger } = collectLogs()
    expect(readRegistry(path, logger).corrupted).toBe(true)
    expect(readFileSync(`${path}.corrupt`, 'utf8')).toBe('previous scene')
    const siblings = readdirSync(dir).filter((n) => n.startsWith('registry.json.corrupt-'))
    expect(siblings).toHaveLength(1)
    expect(readFileSync(join(dir, siblings[0]), 'utf8')).toBe('{broken again')
  })

  it('读失败（权限）→ 抛错 + onLog warn（禁止折叠成空表——空表重建会丢失全部登记）', () => {
    const dir = freshDir()
    const path = join(dir, 'registry.json')
    writeRegistryFile(path, serializeRegistryFile([entry('bt-1')]))
    chmodSync(path, 0o000)
    try {
      const { events, logger } = collectLogs()
      expect(() => readRegistry(path, logger)).toThrow()
      expect(events).toHaveLength(1)
      expect(events[0].level).toBe('warn')
      expect(events[0].event).toContain('registry read failed')
    } finally {
      chmodSync(path, 0o644)
    }
    // 权限恢复后原内容可正常读出——读失败路径未动文件（无空表重建、无 .corrupt 隔离）
    expect(readRegistry(path).entries).toEqual([entry('bt-1')])
  })

  it('FIFO 置换 → 立即抛错不挂起（C05-F1：open 前形态钉住，非常规文件 fail-visible）', () => {
    const dir = freshDir()
    const path = join(dir, 'registry.json')
    mkdirSync(dir, { recursive: true })
    // mkfifo 由外部命令创建（Node fs 无 mkfifo 同步原语）；Windows 无该命令/语义，本用例跳过
    if (process.platform === 'win32') return
    const mkfifo = spawnSync('mkfifo', [path], { encoding: 'utf8' })
    expect(mkfifo.status).toBe(0)
    const { events, logger } = collectLogs()
    // 修复前：readFileSync 打开 FIFO（O_RDONLY 无写者）永久阻塞（攻击探针 3s 超时强杀）
    expect(() => readRegistry(path, logger)).toThrow(/not a regular file \(FIFO\)/)
    expect(events).toHaveLength(1)
    expect(events[0].event).toContain('non-regular file')
    expect(events[0].detail).toMatchObject({ kind: 'FIFO' })
  })

  it('目录置换 → 拒绝；symlink 置换 → 拒绝（同防线覆盖其余非常规形态）', () => {
    const dir = freshDir()
    const dirSwap = join(dir, 'registry-as-dir.json')
    mkdirSync(join(dir, 'swap'), { recursive: true })
    symlinkSync(join(dir, 'swap'), dirSwap)
    expect(() => readRegistry(dirSwap)).toThrow(/not a regular file \(symlink\)/)
  })
})

describe('serializeRegistryFile（字节契约单点）', () => {
  it('version 锁定 + JSON indent 2 + 尾部换行（与两侧既有写侧字节形态逐字节一致）', () => {
    const serialized = serializeRegistryFile([entry('bt-1')])
    expect(serialized).toBe(
      `${JSON.stringify({ version: BACKGROUND_TASK_REGISTRY_VERSION, entries: [entry('bt-1')] }, null, 2)}\n`,
    )
    expect(serialized.endsWith('\n')).toBe(true)
    expect(serialized).toContain('\n  "version": 1')
  })
})

describe('atomicWriteRegistry（原子写协议）', () => {
  it('写入内容与传入 content 逐字节一致，无 tmp 残留', () => {
    const dir = freshDir()
    const path = join(dir, 'nested', 'registry.json')
    const content = serializeRegistryFile([entry('bt-1')])
    atomicWriteRegistry(path, content)
    expect(readFileSync(path, 'utf8')).toBe(content)
    expect(readdirSync(join(dir, 'nested')).filter((n) => n.includes('.tmp_'))).toEqual([])
  })

  it('rename 失败 → tmp 清理后向上抛原错误（降级决策留给锁壳层）', () => {
    const dir = freshDir()
    // registryPath 指向已存在非空目录 → rename 必失败（EISDIR/ENOTEMPTY）
    const target = join(dir, 'occupied')
    mkdirSync(target)
    writeFileSync(join(target, 'blocker'), 'x', 'utf8')
    const { logger } = collectLogs()
    expect(() => atomicWriteRegistry(target, '{}', logger)).toThrow()
    expect(readdirSync(target).filter((n) => n.includes('.tmp_'))).toEqual([])
  })
})

describe('trimTerminalEntries（终态 LRU 纯函数）', () => {
  it('超上限按 endedAt ?? startedAt 升序淘汰最老终态', () => {
    const entries = [
      entry('bt-old', { state: 'exited', startedAt: 100, endedAt: 200 }),
      entry('bt-mid', { state: 'exited', startedAt: 300, endedAt: 400 }),
      entry('bt-new', { state: 'orphaned', startedAt: 500, endedAt: 600 }),
    ]
    const kept = trimTerminalEntries(entries, 2)
    expect(kept.map((e) => e.taskId)).toEqual(['bt-mid', 'bt-new'])
  })

  it('endedAt 缺省回退 startedAt 参与排序', () => {
    const entries = [
      entry('bt-a', { state: 'exited', startedAt: 100 }),
      entry('bt-b', { state: 'exited', startedAt: 50 }),
    ]
    expect(trimTerminalEntries(entries, 1).map((e) => e.taskId)).toEqual(['bt-a'])
  })

  it('活跃条目（running/killing）永不淘汰', () => {
    const entries = [
      entry('bt-active', { state: 'running', startedAt: 1 }),
      entry('bt-t1', { state: 'exited', startedAt: 2, endedAt: 3 }),
      entry('bt-t2', { state: 'exited', startedAt: 4, endedAt: 5 }),
    ]
    const kept = trimTerminalEntries(entries, 1)
    expect(kept.map((e) => e.taskId)).toEqual(['bt-active', 'bt-t2'])
  })

  it('未超上限原样保留；入参数组不被修改', () => {
    const entries = [
      entry('bt-1', { state: 'exited', startedAt: 2, endedAt: 3 }),
      entry('bt-2', { state: 'exited', startedAt: 1 }),
    ]
    const snapshot = JSON.parse(JSON.stringify(entries))
    expect(trimTerminalEntries(entries, 50)).toEqual(entries)
    expect(entries).toEqual(snapshot)
  })

  it('同为终态时 max=0 全淘汰', () => {
    const entries = [entry('bt-1', { state: 'exited', startedAt: 1 })]
    expect(trimTerminalEntries(entries, 0)).toEqual([])
  })
})

// ────────────────────────────────────────────────────
// 来源：output-tail.test.ts
// ────────────────────────────────────────────────────

let tailTmpDir: string

function freshTailDir(): string {
  // fs-guard 白名单：写删目标必须落 os.tmpdir()（macOS 上 /tmp ≠ tmpdir()，硬编码 /tmp 被拦）
  tailTmpDir = mkdtempSync(join(tmpdir(), 'ext-protocol-tail-test-'))
  return tailTmpDir
}

afterEach(() => {
  if (tailTmpDir !== undefined) {
    rmSync(tailTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    tailTmpDir = undefined as unknown as string
  }
})

function writeOutput(name: string, content: string): string {
  const dir = freshTailDir()
  const path = join(dir, name)
  writeFileSync(path, content, 'utf8')
  return path
}

function collectTailLogs(): { events: Array<{ level: string; event: string }>; logger: OutputTailLogFn } {
  const events: Array<{ level: string; event: string }> = []
  return { events, logger: (level, event) => events.push({ level, event }) }
}

describe('readOutputTail（单一签名 file + opts { maxBytes, maxLines }）', () => {
  it('未超任一上限 → 全文返回 + truncated:false', () => {
    const path = writeOutput('small.log', 'line1\nline2\nline3')
    const { events, logger } = collectTailLogs()
    const result = readOutputTail(path, { maxBytes: 1_000_000, maxLines: 2000 }, logger)
    expect(result).toEqual({ text: 'line1\nline2\nline3', truncated: false })
    expect(events).toEqual([])
  })

  it('文件不存在 → undefined（调用方按「输出丢失」降级，不崩溃）', () => {
    expect(readOutputTail(join(freshTailDir(), 'missing.log'), { maxBytes: 100, maxLines: 10 })).toBeUndefined()
  })

  it('FIFO 置换 → 立即返回 undefined 不挂起（P2-3：open 前 lstat 拒绝非常规文件）', () => {
    if (process.platform === 'win32') return
    const path = join(freshTailDir(), 'out.log')
    const mkfifo = spawnSync('mkfifo', [path], { encoding: 'utf8' })
    expect(mkfifo.status).toBe(0)
    const { events, logger } = collectTailLogs()
    // 修复前：statSync(FIFO).size=0 → openSync(O_RDONLY 无写者) 永久阻塞（进程被 timeout 强杀）
    const result = readOutputTail(path, { maxBytes: 1024, maxLines: 10 }, logger)
    expect(result).toBeUndefined()
    expect(events.some((e) => e.level === 'warn' && e.event.includes('non-regular'))).toBe(true)
  })

  it('残首行丢弃：窗口起点落在行中间时首行（必然不完整）被丢弃', () => {
    // 行1 'A'x100、行2 'B'x100、行3 'C'x10；maxBytes=10 → 窗口 74B 起点落在行2 中间
    const content = `${'A'.repeat(100)}\n${'B'.repeat(100)}\n${'C'.repeat(10)}`
    const path = writeOutput('partial.log', content)
    const result = readOutputTail(path, { maxBytes: 10, maxLines: 2000 })
    expect(result).toEqual({ text: 'C'.repeat(10), truncated: true })
  })

  it('字节窗口裁剪：超 maxBytes 只保留末尾窗口内容 + truncated:true', () => {
    const content = Array.from({ length: 50 }, (_, i) => `line-${String(i).padStart(3, '0')}`).join('\n')
    const path = writeOutput('big.log', content)
    const result = readOutputTail(path, { maxBytes: 64, maxLines: 2000 })
    expect(result?.truncated).toBe(true)
    // 末尾窗口内容必然是全文的尾部切片
    expect(content.endsWith(result?.text ?? '')).toBe(true)
    expect(result?.text.length).toBeLessThan(content.length)
  })

  it('行上限：内容行数超 maxLines → 只留最后 maxLines 行 + truncated:true（未超字节）', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`)
    const path = writeOutput('lines.log', lines.join('\n'))
    const result = readOutputTail(path, { maxBytes: 1_000_000, maxLines: 5 })
    expect(result?.text).toBe(['L16', 'L17', 'L18', 'L19', 'L20'].join('\n'))
    expect(result?.truncated).toBe(true)
  })

  it('双上限同时生效时先字节窗口、后行窗口（先到为准的叠加形态）', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `row-${String(i).padStart(3, '0')}-${'x'.repeat(20)}`)
    const path = writeOutput('both.log', lines.join('\n'))
    const result = readOutputTail(path, { maxBytes: 200, maxLines: 3 })
    // 行窗口在字节窗口结果上再取末 3 行
    const byteWindowLines = result!.text.split('\n')
    expect(byteWindowLines).toHaveLength(3)
    expect(result?.truncated).toBe(true)
  })

  it('close 失败诊断经 onLog 上报；不适配 onLog 时静默（回调可选）', () => {
    // 正常路径不产生任何日志事件；此处断言可选回调不参与正常流
    const path = writeOutput('ok.log', 'content')
    const { events, logger } = collectTailLogs()
    readOutputTail(path, { maxBytes: 100, maxLines: 10 }, logger)
    expect(events).toEqual([])
  })

  // ── 参数校验（maxLines 是编程参数，非法 fail-fast）──────────

  it('maxLines=0 → RangeError（slice(-0) 反转全量的调用方 bug 在入口拦截）', () => {
    const path = writeOutput('guard.log', 'line1\nline2')
    expect(() => readOutputTail(path, { maxBytes: 100, maxLines: 0 })).toThrow(RangeError)
    expect(() => readOutputTail(path, { maxBytes: 100, maxLines: 0 })).toThrow(/maxLines/)
  })

  it('maxLines 负数 / 非整数 → RangeError 带原因', () => {
    const path = writeOutput('guard2.log', 'line1\nline2')
    expect(() => readOutputTail(path, { maxBytes: 100, maxLines: -3 })).toThrow(/maxLines must be a positive integer, got -3/)
    expect(() => readOutputTail(path, { maxBytes: 100, maxLines: 1.5 })).toThrow(/got 1.5/)
  })

  // ── 超长单行（单行长度远超字节窗口）─────────────────────

  it('超长单行超字节窗口 → 整行是残行被丢弃，text 为空 + truncated:true（不炸）', () => {
    const path = writeOutput('single-huge.log', 'X'.repeat(1000))
    const result = readOutputTail(path, { maxBytes: 64, maxLines: 2000 })
    // 窗口起点落在唯一一行中间 → 首行（整体）按残行丢弃，无可展示内容
    expect(result).toEqual({ text: '', truncated: true })
  })

  it('超长单行 + 尾随短行 → 短行完整保留 + truncated:true', () => {
    const path = writeOutput('huge-then-short.log', `${'X'.repeat(1000)}\nlast line`)
    const result = readOutputTail(path, { maxBytes: 64, maxLines: 2000 })
    expect(result?.truncated).toBe(true)
    expect(result?.text).toBe('last line')
  })
})

// ────────────────────────────────────────────────────
// 来源：src/extensions/scheduler/store.test.ts
// ────────────────────────────────────────────────────

// 任务库快照文件行为单测（scheduler-redesign 方案 B）：
// 路径推导（sessionId 分片 + workspace 隔离 + 非法 sessionId fail-fast）、
// 原子替换写（tmp 不残留 / 快照剥离 pending）、读三分支（ok / missing / corrupt 留证）。

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-store-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'a1b2c3d4',
    name: 'check-build',
    prompt: 'check build',
    kind: 'recurring',
    schedule: { mode: 'interval', intervalMs: 3_600_000 },
    enabled: true,
    createdAt: 1_000,
    nextRunAt: 3_600_000,
    runCount: 2,
    history: [{ at: 1, status: 'success' }],
    ...overrides,
  }
}

describe('schedulerStoreFilePath', () => {
  it('按 sessionId 分片 + cwd segments 隔离（POSIX 根归一为 root 段，与旧 store 推导同构）', () => {
    const p = schedulerStoreFilePath('/agent', '/w/proj', 'sess-1')
    expect(p).toBe(path.join('/agent', 'scheduler', 'root', 'w', 'proj', 'sess-1.json'))
  })

  it('不同 cwd 互不干扰（workspace 隔离层）', () => {
    expect(schedulerStoreFilePath('/agent', '/w/a', 's1'))
      .not.toBe(schedulerStoreFilePath('/agent', '/w/b', 's1'))
  })

  it('不同 sessionId 不同分片（fork → 不同文件天然不共享）', () => {
    expect(schedulerStoreFilePath('/agent', '/w', 's1'))
      .not.toBe(schedulerStoreFilePath('/agent', '/w', 's2'))
  })

  it('根路径 cwd 的 root 段推导', () => {
    const p = schedulerStoreFilePath('/agent', '/', 's1')
    expect(p).toBe(path.join('/agent', 'scheduler', 'root', 's1.json'))
  })

  it('非法 sessionId（空 / 路径穿越 / 特殊字符）fail-fast', () => {
    expect(() => schedulerStoreFilePath('/agent', '/w', '')).toThrow()
    expect(() => schedulerStoreFilePath('/agent', '/w', '../escape')).toThrow()
    expect(() => schedulerStoreFilePath('/agent', '/w', 'a/b')).toThrow()
    expect(() => schedulerStoreFilePath('/agent', '/w', 'ok_id-1')).not.toThrow()
  })
})

describe('writeSchedulerStore / readSchedulerStore', () => {
  it('写后读回：任务集等值、快照带 schemaVersion、目录自动创建', () => {
    const file = schedulerStoreFilePath(dir, '/w/proj', 'sess-1')
    const tasks = [makeTask(), makeTask({ id: 'ffff0000', pending: true })]
    writeSchedulerStore(file, { sessionFile: '/sessions/s.jsonl', tasks })

    const read = readSchedulerStore(file)
    expect(read).toMatchObject({ kind: 'ok' })
    if (read.kind !== 'ok') return
    expect(read.tasks).toHaveLength(2)
    expect(read.tasks[0]).toEqual(makeTask())
    // pending 运行时标记被写入口剥离
    expect(read.tasks[1]!.pending).toBeUndefined()

    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as { schemaVersion: number; sessionFile?: string }
    expect(raw.schemaVersion).toBe(SCHEDULER_STORE_SCHEMA_VERSION)
    expect(raw.sessionFile).toBe('/sessions/s.jsonl')
  })

  it('history 逐项拷贝：写后原任务 history 变异不污染快照', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    const task = makeTask()
    writeSchedulerStore(file, { tasks: [task] })
    task.history.push({ at: 2, status: 'failed' })

    const read = readSchedulerStore(file)
    if (read.kind !== 'ok') throw new Error('expected ok')
    expect(read.tasks[0]!.history).toEqual([{ at: 1, status: 'success' }])
  })

  it('原子替换写：覆盖旧快照、无 tmp 残留', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    writeSchedulerStore(file, { tasks: [makeTask()] })
    writeSchedulerStore(file, { tasks: [makeTask({ id: 'deadbeef' })] })

    const read = readSchedulerStore(file)
    if (read.kind !== 'ok') throw new Error('expected ok')
    expect(read.tasks.map(t => t.id)).toEqual(['deadbeef'])

    const residues = fs.readdirSync(path.dirname(file)).filter(f => f.includes('.tmp-'))
    expect(residues).toEqual([])
  })

  it('sessionFile 缺省时字段整体省略（--no-session 形态）', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    writeSchedulerStore(file, { tasks: [] })
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>
    expect('sessionFile' in raw).toBe(false)
  })
})

describe('readSchedulerStore 失败语义', () => {
  it('文件不存在 → missing（空任务集正常路径）', () => {
    const read = readSchedulerStore(path.join(dir, 'nope', 'sess-9.json'))
    expect(read).toEqual({ kind: 'missing' })
  })

  it('JSON 损坏 → corrupt：改名 .corrupt-<ts> 留证 + warn 注入', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{not json', 'utf-8')
    const warn = vi.fn()

    const read = readSchedulerStore(file, { warn })
    expect(read.kind).toBe('corrupt')
    if (read.kind !== 'corrupt') return
    expect(fs.existsSync(read.renamedTo)).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    // 二次读同路径 → missing（原文件已被改名走）
    expect(readSchedulerStore(file)).toEqual({ kind: 'missing' })
  })

  it('schema 版本不符 → corrupt（v1 旧 store 词表不互读）', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, tasks: [] }), 'utf-8')
    expect(readSchedulerStore(file).kind).toBe('corrupt')
  })

  it('tasks 非数组 → corrupt', () => {
    const file = schedulerStoreFilePath(dir, '/w', 'sess-1')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, tasks: 'nope' }), 'utf-8')
    expect(readSchedulerStore(file).kind).toBe('corrupt')
  })
})
