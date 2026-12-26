/** @real-impl src/infra/pi/file-change-reconciler.ts, src/infra/pi/session-file-regular.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-model-tail-read.ts, src/utils/history-reverse-read.ts */
// part6 合并目标：file-change-reconciler / session-file-regular / session-file-utils-find-last-entry / session-file-utils-header-version
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { READ_PRECHECK_MAX_BYTES } from '@taiji/shared'
import type { FileChange } from '@taiji/shared'

// vi.hoisted 承载 mock 记录与 fixture 标定值（vi.mock factory 被 hoist，不能引用未初始化的外部 let/const）
const { reverseReads, TEST_READ_PRECHECK_MAX_BYTES, TEST_REVERSE_CHUNK_BYTES } = vi.hoisted(() => ({
  reverseReads: [] as { totalBytesRead: number }[],
  // fixture 预检阈值（生产 = 32MB，shared SSOT；缩数据量标定，语义比例不变）
  TEST_READ_PRECHECK_MAX_BYTES: 1024 * 1024,
  // fixture 逆序块大小（生产默认 = 1MB，DEFAULT_REVERSE_CHUNK_BYTES；与缩小的阈值/文件同比）
  TEST_REVERSE_CHUNK_BYTES: 128 * 1024,
}))

// 缩数据量：预检阈值 mock——session-file-utils 与本测试 import 的是同一 mock 视图，
// 分流判定与断言锚点天然一致（importOriginal 保留 shared 其余真实导出）。
vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return { ...actual, READ_PRECHECK_MAX_BYTES: TEST_READ_PRECHECK_MAX_BYTES }
})

// 包装真实现（行为不变）+ 记录每次逆序扫的读取字节数——「不触全量」的机械断言锚点。
// 历史注释：之所以不 spy node:fs.readSync（ESM 内置模块 spy 不可靠），改在共享工具模块
// 边界包装：findLastEntryField 是逆序扫在 session-file-utils 的唯一入口。
vi.mock('../../../utils/history-reverse-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/history-reverse-read.js')>()
  return {
    ...actual,
    forEachReversedLineChunk: (
      filePath: string,
      options: Parameters<typeof actual.forEachReversedLineChunk>[1],
      visit: Parameters<typeof actual.forEachReversedLineChunk>[2],
    ) => {
      const summary = actual.forEachReversedLineChunk(
        filePath,
        // fixture 块大小注入（调用方未显式传 chunkBytes 时生效）——与缩小的阈值/文件同比（见文件头）
        { chunkBytes: TEST_REVERSE_CHUNK_BYTES, ...options },
        visit,
      )
      reverseReads.push({ totalBytesRead: summary.totalBytesRead })
      return summary
    },
  }
})

import { computeLineCounts } from '../file-change-reconciler.js'
import { isRegularSessionFile } from '../session-file-regular.js'
import {
  _resetSessionHeaderVersionWarnForTest,
  extractSessionOutcome,
  getSessionHeaderUnknownVersionCounts,
  parseSessionHeader,
} from '../session-file-utils.js'
import { extractLatestModelChangeFromJsonl } from '../session-model-tail-read.js'

// ======================================================================
// ← src/infra/pi/__tests__/file-change-reconciler.test.ts
// ======================================================================

// computeLineCounts 纯函数单测（parity 循环 round-4）：untracked 读盘回退——行数 = 仓库状态
// 纯函数，任意回合对同一文件算出同一行数（等值判据 fileChangesEqual 的前提）。
const dirs: string[] = []

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reconciler-'))
  dirs.push(dir)
  return dir
}

const fc = (filePath: string, status: FileChange['status'] = 'added'): FileChange => ({ filePath, status })

describe('computeLineCounts untracked 读盘回退（round-4）', () => {
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    dirs.length = 0
  })

  it('writeContents 缺失 + cwd → 读文件按行计（与写入轮算出同一行数）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), '# 笔记\n\n演示文件。\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBe(4) // split 原式：尾随换行产生空尾元素
  })

  it('writeContents 优先于读盘（两者等价，write 兜住盘读失败的写入轮）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), 'a\nb\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, new Map([['notes.md', 'x\ny\nz\n']]), dir)
    expect(changes[0].addLines).toBe(4) // split 原式（'x\ny\nz\n' → 4 元素）
  })

  it('读失败（不存在/目录/超限）→ 保持无行数降级不抛错', () => {
    const dir = makeRepo()
    mkdirSync(join(dir, 'sub'))
    const changes = [fc('missing.md'), fc('sub'), fc('notes.md')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBeUndefined()
    expect(changes[1].addLines).toBeUndefined()
    expect(changes[2].addLines).toBeUndefined()
  })

  it('cwd 缺省 → 第 3 路不可用（保持旧行为）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), 'a\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, undefined)
    expect(changes[0].addLines).toBeUndefined()
  })

  it('bash 创建的 untracked 文件经读盘自然获得行数（旧限制消除）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'gen.txt'), 'l1\nl2\nl3\nl4\n', 'utf-8')
    const changes = [fc('gen.txt', 'modified')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBe(5) // split 原式（4 内容行 + 尾随空元素）
  })
})

// ======================================================================
// ← src/infra/pi/__tests__/session-file-regular.test.ts
// ======================================================================

let root: string

describe('isRegularSessionFile', () => {
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'session-file-regular-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); vi.restoreAllMocks() })

  it('常规文件与指向常规文件的符号链接接受', () => {
    const file = join(root, 'session.jsonl')
    writeFileSync(file, '{}\n')
    const link = join(root, 'link.jsonl')
    symlinkSync(file, link)
    expect(isRegularSessionFile(file)).toBe(true)
    expect(isRegularSessionFile(link)).toBe(true)
  })

  it('目录拒绝并 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(isRegularSessionFile(root)).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('non-regular session file skipped'))
  })

  it('断链符号链接拒绝并 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(isRegularSessionFile(join(root, 'missing.jsonl'))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    const link = join(root, 'broken.jsonl')
    symlinkSync(join(root, 'missing.jsonl'), link)
    expect(isRegularSessionFile(link)).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stat failed'))
  })
})

// ======================================================================
// ← src/infra/pi/__tests__/session-file-utils-find-last-entry.test.ts
// ======================================================================

/**
 * D5③ findLastEntryField 逆序分块读测试（u4c-read-paths，crash-resilience §3.3 D5③）。
 *
 * 必测断言（impl-plan u4c 验收）：
 * - 大文件（>READ_PRECHECK_MAX_BYTES）目标在尾部附近：命中即止，读取字节数远小于文件大小
 *   （不触全量——经 vi.mock 包装 forEachReversedLineChunk 统计 summary.totalBytesRead）
 * - 大文件目标在逆序窗口（阈值上限）之外：返回 null（全量 fallback 已删除——设计接受的
 *   读取量降级，消费方 outcome=null 的既有降级语义承接）
 * - 小文件（>32KB 尾窗但 ≤ 阈值）行为不变：仍走全量 fallback 命中，且不触发逆序扫
 * - 文件不存在：返回 null 不抛（INVAR-tail-7 回归）
 *
 * fixture：mkdtempSync 自建自删（fs-guard 白名单 tmpdir）。缩数据量 fixture 标定（用例级
 * junit 慢用例门禁 ≤2s，判据 docs/TEST-STRATEGY.md「新写测试判据」）：生产值
 * READ_PRECHECK_MAX_BYTES=32MB / 块 1MB / padding 行 1MB 下，超阈值用例需真读 32MB 且逐行
 * JSON.parse，单用例 2s+；此处把阈值/块/行三件套同比缩小（1MB / 128KB / 64KB），
 * 「文件 > 阈值」「命中即止读取量 ≪ 文件」「超阈值截停无全量读」三条语义断言的结构与
 * 比例关系逐字保留，仅体积缩小。
 */
let tmpDir: string

function write(name: string, content: string): string {
  const filePath = join(tmpDir, name)
  writeFileSync(filePath, Buffer.from(content, 'utf-8'))
  return filePath
}

/** ~64KB 的合法 assistant entry 行（padding：撑体积 + 保证 JSONL 形态真实；缩数据量标定）。 */
function bigPaddingLine(id: number): string {
  return JSON.stringify({ type: 'assistant', id: `pad-${id}`, parentId: `pad-${id - 1}`, message: { content: 'x'.repeat(64 * 1024) } })
}

function sessionEndLine(outcome = 'done'): string {
  return JSON.stringify({ type: 'session_end', outcome })
}

function headerLine(): string {
  return JSON.stringify({ type: 'session', id: 's-fix', cwd: '/tmp', timestamp: '2026-09-09T00:00:00.000Z' })
}

describe('D5③ 大文件：逆序分块扫命中即止（全量读 fallback 已删除）', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'find-last-entry-'))
    reverseReads.length = 0
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('大文件（fixture 阈值 1MB）session_end 在尾部附近（>32KB 尾窗外）→ 命中 done，读取量 ≪ 文件大小', () => {
    // 布局：header + 34 条 64KB padding（撑过 fixture 阈值 1MB）+ session_end + 100KB tail-pad
    // + 尾行——session_end 距文件尾 >32KB，readTailEntries 尾读不命中，必须走预检+逆序扫
    const lines = [headerLine()]
    for (let i = 0; i < 34; i++) lines.push(bigPaddingLine(i))
    lines.push(sessionEndLine('done'))
    lines.push(JSON.stringify({ type: 'assistant', id: 'tail-pad', parentId: 'pad-33', message: { content: 'y'.repeat(100 * 1024) } }))
    lines.push(JSON.stringify({ type: 'assistant', id: 'tail-last', parentId: 'tail-pad', message: { content: 'end' } }))
    const filePath = write('big-tail-hit.jsonl', lines.join('\n') + '\n')

    const size = statSync(filePath).size
    expect(size).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

    const outcome = extractSessionOutcome(filePath)

    expect(outcome).toBe('done')
    // 命中即止：恰好一次逆序扫，读取量 ~首块（fixture 128KB）量级，远小于 ~2.3MB 文件
    expect(reverseReads).toHaveLength(1)
    expect(reverseReads[0].totalBytesRead).toBeLessThan(2 * TEST_REVERSE_CHUNK_BYTES)
    expect(reverseReads[0].totalBytesRead).toBeLessThan(size / 10)
  })

  it('大文件 session_end 在文件头（逆序窗口 fixture 阈值 1MB 之外）→ 返回 null（读取量被阈值截停，无全量读）', () => {
    // 原实现此场景 fallback 全量读会命中——D5③ 刻意删除：读取量降级由消费方
    // outcome=null（idle）承接，换取退出收尾路径的内存安全（设计已接受代价）
    const lines = [headerLine(), sessionEndLine('error')]
    for (let i = 0; i < 35; i++) lines.push(bigPaddingLine(i))
    const filePath = write('big-head-only.jsonl', lines.join('\n') + '\n')

    const outcome = extractSessionOutcome(filePath)

    expect(outcome).toBeNull()
    expect(reverseReads).toHaveLength(1)
    // 逆序扫被 maxTotalBytes=READ_PRECHECK_MAX_BYTES（fixture 1MB）硬帽截停
    expect(reverseReads[0].totalBytesRead).toBeLessThanOrEqual(READ_PRECHECK_MAX_BYTES)
  })
})

describe('D5③ 小文件路径行为不变', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'find-last-entry-'))
    reverseReads.length = 0
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('≤阈值且 >32KB 尾窗：session_end 在头部 → 仍走全量 fallback 命中（不触发逆序扫）', () => {
    // session_end 距尾 >32KB（尾读未命中）但文件 ≤32MB（预检放行）——原 fallback 路径
    // 必须原样保留（INVAR-tail-2 SR1：目标可能在文件头部）
    const lines = [headerLine(), sessionEndLine('stopped')]
    lines.push(JSON.stringify({ type: 'assistant', id: 'pad', parentId: 's-fix', message: { content: 'z'.repeat(100 * 1024) } }))
    const filePath = write('small-head-hit.jsonl', lines.join('\n') + '\n')

    const outcome = extractSessionOutcome(filePath)

    expect(outcome).toBe('stopped')
    expect(reverseReads).toHaveLength(0) // 未走逆序扫（小文件走原全量 fallback）
  })

  it('文件不存在 → null 不抛（INVAR-tail-7 回归）', () => {
    const outcome = extractSessionOutcome(join(tmpDir, 'nope.jsonl'))
    expect(outcome).toBeNull()
    expect(reverseReads).toHaveLength(0) // statSync 失败即短路，不进逆序扫
  })
})

// ── extractLatestModelChangeFromJsonl（model_change 尾读，dmg-r1-5 下沉 + 裁剪）──

function modelChangeLine(id: string, parentId: string | null, provider: string): string {
  return JSON.stringify({ type: 'model_change', id, parentId, timestamp: '2026-10-07T00:00:00Z', provider, modelId: `m-${provider}` })
}

function assistantLine(id: string, parentId: string): string {
  return JSON.stringify({ type: 'message', id, parentId, timestamp: '2026-10-07T00:00:01Z', message: { role: 'assistant', content: [] } })
}

describe('extractLatestModelChangeFromJsonl — 活跃路径裁剪（dmg-r1-5）', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'find-last-entry-'))
    reverseReads.length = 0
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('分支文件：被撤子树的 model_change 不命中，取活跃路径上的最近值（物理尾逆读会命中被撤值而漂移）', () => {
    // 树形态（合法 pi 单根形态，文件尾 leaf = d）：
    //   a: model_change(p-a) ← b: assistant ← { c: model_change(p-c) 被撤分支 / d: assistant 活跃分支 }
    // 活跃路径 d→b→a，c 不在路径上被裁；物理尾逆读（修复前形态）会先命中 c——
    // 被撤回合切过模型的显示残留，正是 dmg-r1-5 证据描述的漂移
    const lines = [
      headerLine(),
      modelChangeLine('a', null, 'p-a'),
      assistantLine('b', 'a'),
      modelChangeLine('c', 'b', 'p-c'),
      assistantLine('d', 'b'),
    ]
    const filePath = write('branch-active-path.jsonl', lines.join('\n') + '\n')

    expect(extractLatestModelChangeFromJsonl(filePath)).toEqual({ provider: 'p-a', modelId: 'm-p-a' })
  })

  it('线性活跃路径多条 model_change：逆扫取最近生效值（最后热切胜出）', () => {
    const lines = [
      headerLine(),
      modelChangeLine('a', null, 'p-a'),
      assistantLine('b', 'a'),
      modelChangeLine('c', 'b', 'p-c'),
    ]
    const filePath = write('linear-chain.jsonl', lines.join('\n') + '\n')

    expect(extractLatestModelChangeFromJsonl(filePath)).toEqual({ provider: 'p-c', modelId: 'm-p-c' })
  })
})

// ======================================================================
// ← src/infra/pi/__tests__/session-file-utils-header-version.test.ts
// ======================================================================

/**
 * pi 会话 header 版本防御测试（startup 设计 §7.2「pi 格式版本防御」，终态同步修复 design-code-sync R1 G3〔§7.2 pi 格式版本防御条款〕）。
 *
 * 必测断言（设计条款：解析器读 pi 会话文件的版本标记，遇到不认识版本 → 显式告警计数，
 * 替代静默降级）：
 * - header version 高于已知最高（实测现行 3）：console.warn 出声 + 计数登记；
 *   header 本身仍宽松解析返回（字段守卫照常，不因版本未知产出 null）
 * - 同版本多文件：warn 按版本去重（扫描热路径防刷屏），计数持续累计
 * - version ≤ 已知最高（历史 1 在档可读）与缺 version 字段：安静，零计数
 *
 * fixture：mkdtempSync 自建自删（fs-guard 白名单 tmpdir），header 首行 + 一条占位 entry。
 */
let hvTmpDir: string
let hvWarnSpy: ReturnType<typeof vi.spyOn>

function writeHeader(name: string, headerJson: string): string {
  const filePath = join(hvTmpDir, name)
  writeFileSync(filePath, `${headerJson}\n{"type":"message","id":"e1"}\n`, 'utf-8')
  return filePath
}

describe('parseSessionHeader 版本防御（startup 设计 §7.2）', () => {
  beforeEach(() => {
    hvTmpDir = mkdtempSync(join(tmpdir(), 'header-version-'))
    _resetSessionHeaderVersionWarnForTest()
    hvWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    hvWarnSpy.mockRestore()
    rmSync(hvTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('version 高于已知最高：告警一次 + 计数登记，header 仍宽松解析返回（不静默 null）', () => {
    const filePath = writeHeader(
      'v4.jsonl',
      '{"type":"session","version":4,"id":"s-v4","cwd":"/w","timestamp":"2026-10-31T00:00:00.000Z"}',
    )
    const header = parseSessionHeader(filePath)
    expect(header).not.toBeNull()
    expect(header?.id).toBe('s-v4')
    expect(getSessionHeaderUnknownVersionCounts().get(4)).toBe(1)
    expect(hvWarnSpy).toHaveBeenCalledTimes(1)
    expect(String(hvWarnSpy.mock.calls[0]?.[0])).toContain('version 4')
  })

  it('同版本多文件：warn 按版本去重只出声一次，计数持续累计', () => {
    for (const name of ['a.jsonl', 'b.jsonl', 'c.jsonl']) {
      expect(parseSessionHeader(writeHeader(name, '{"type":"session","version":5,"id":"s-x"}'))).not.toBeNull()
    }
    expect(getSessionHeaderUnknownVersionCounts().get(5)).toBe(3)
    expect(hvWarnSpy).toHaveBeenCalledTimes(1)
  })

  it('不同未知版本各告警一次，计数按版本分列', () => {
    expect(parseSessionHeader(writeHeader('a.jsonl', '{"type":"session","version":4,"id":"s-a"}'))).not.toBeNull()
    expect(parseSessionHeader(writeHeader('b.jsonl', '{"type":"session","version":7,"id":"s-b"}'))).not.toBeNull()
    expect(getSessionHeaderUnknownVersionCounts().get(4)).toBe(1)
    expect(getSessionHeaderUnknownVersionCounts().get(7)).toBe(1)
    expect(hvWarnSpy).toHaveBeenCalledTimes(2)
  })

  it('version=3（现行）与历史 version=1：安静零计数（旧版本文件在档可读）', () => {
    const h3 = writeHeader(
      'v3.jsonl',
      '{"type":"session","version":3,"id":"s-3","cwd":"/w","timestamp":"2026-10-31T00:00:00.000Z"}',
    )
    const h1 = writeHeader('v1.jsonl', '{"type":"session","version":1,"id":"s-1"}')
    expect(parseSessionHeader(h3)?.id).toBe('s-3')
    expect(parseSessionHeader(h1)?.id).toBe('s-1')
    expect(getSessionHeaderUnknownVersionCounts().size).toBe(0)
    expect(hvWarnSpy).not.toHaveBeenCalled()
  })

  it('缺 version 字段（测试 fixture 常见形态）：安静零计数', () => {
    const filePath = writeHeader('nov.jsonl', '{"type":"session","id":"s-nov"}')
    expect(parseSessionHeader(filePath)?.id).toBe('s-nov')
    expect(getSessionHeaderUnknownVersionCounts().size).toBe(0)
    expect(hvWarnSpy).not.toHaveBeenCalled()
  })
})
