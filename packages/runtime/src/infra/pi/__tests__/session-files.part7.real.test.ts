/** @real-impl src/infra/pi/pi-paths.ts, src/infra/pi/session-file-external-scan.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-residue-cleanup.ts, src/infra/pi/turn-index-scanner.ts, src/utils/history-reverse-read.ts */
/**
 * P5 落盘：session-files.real 聚合分片（part7/8）——机械合并产物，各节用例逐字迁自只读源文件。
 * 来源：session-model-reverse-read.test.ts / session-residue-cleanup.test.ts /
 *       turn-index-scanner.test.ts / src/__tests__/scan-external.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { READ_PRECHECK_MAX_BYTES } from '@taiji/shared'
import { getSessionsDir } from '../pi-paths.js'
import { extractLatestModelFromJsonl, isScannableSessionFile, scanPiSessions } from '../session-file-utils.js'
import { TMP_RESIDUE_MARKERS, cleanupMigrateResidues, cleanupTmpMigrateResidue, isTmpResidueFileName } from '../session-residue-cleanup.js'
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../turn-index-scanner.js'
import { scanExternalSessions, parseHeaderFromFirstLine } from '../session-file-external-scan.js'

// 真实 fs 引用（vi.mock 替换的是 ESM namespace，createRequire 拿 CJS 原始模块）
const realFs = createRequire(import.meta.url)('fs') as typeof import('node:fs')

const { reverseReads } = vi.hoisted(() => ({ reverseReads: [] as { totalBytesRead: number }[] }))
const { readFileSyncCalls } = vi.hoisted(() => ({ readFileSyncCalls: [] as string[] }))

// 包装真实现 + 记录：分块扫的读取量（「命中即止」断言锚点）
vi.mock('../../../utils/history-reverse-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/history-reverse-read.js')>()
  return {
    ...actual,
    forEachReversedLineChunk: (
      filePath: string,
      options: Parameters<typeof actual.forEachReversedLineChunk>[1],
      visit: Parameters<typeof actual.forEachReversedLineChunk>[2],
    ) => {
      const summary = actual.forEachReversedLineChunk(filePath, options, visit)
      reverseReads.push({ totalBytesRead: summary.totalBytesRead })
      return summary
    },
  }
})

// readFileSync 计数（透传真实现）：区分尾读命中（0 次）与全量 fallback（1 次）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      readFileSyncCalls.push(String(args[0]))
      return actual.readFileSync(...args)
    }),
  }
})

// ════════════════════════════════════════════════════════════════════
// ← session-model-reverse-read.test.ts
// ════════════════════════════════════════════════════════════════════
describe('session-model-reverse-read', () => {
let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'model-reverse-read-'))
  reverseReads.length = 0
  readFileSyncCalls.length = 0
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── fixture helpers ─────────────────────────────────────────────

function headerLine(): string {
  return JSON.stringify({ type: 'session', id: 's-fix', cwd: '/proj', timestamp: '2026-09-17T00:00:00.000Z' })
}

function modelChangeLine(provider: string, modelId: string): string {
  // pi 实锚：provider/modelId 是 model_change entry 顶级平铺字段（dist/core/session-manager.js:148-160）
  return JSON.stringify({ type: 'model_change', provider, modelId, timestamp: '2026-09-17T00:00:01.000Z' })
}

function assistantLine(provider: string, model: string, content = 'ok'): string {
  // pi 实锚：assistant message entry = type:'message' + message.role:'assistant'，模型取 message.provider + message.model
  return JSON.stringify({ type: 'message', message: { role: 'assistant', provider, model, content, timestamp: '2026-09-17T00:00:02.000Z' } })
}

function thinkingChangeLine(level: string): string {
  return JSON.stringify({ type: 'thinking_level_change', thinkingLevel: level, timestamp: '2026-09-17T00:00:03.000Z' })
}

/** 非模型 entry 的 padding 行（user message——携带 role 但不携带 provider/model）。 */
function paddingLine(id: number, contentBytes: number): string {
  return JSON.stringify({ type: 'message', message: { role: 'user', content: 'x'.repeat(contentBytes) }, id: `pad-${id}` })
}

function write(name: string, lines: string[]): string {
  const filePath = join(tmpDir, name)
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
  return filePath
}

describe('U7 尾读 32KB 窗口双维度命中（零全量读 / 零分块）', () => {
  it('>32KB 文件，model_change + thinking_level_change 都在尾窗内 → 双命中提前止', () => {
    const filePath = write('tail-hit.jsonl', [
      headerLine(),
      paddingLine(0, 40 * 1024), // 撑过尾窗：以下 entry 距文件尾 <32KB
      modelChangeLine('prov-a', 'model-a'),
      thinkingChangeLine('high'),
    ])
    expect(statSync(filePath).size).toBeGreaterThan(32 * 1024)

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-a/model-a', thinkingLevel: 'high' })
    expect(readFileSyncCalls).toHaveLength(0) // 双维度集齐，全量 fallback 未触发
    expect(reverseReads).toHaveLength(0) // 分块路径未触发
  })

  it('尾窗内 assistant entry + thinking entry 命中 → modelId 取 message.provider + message.model', () => {
    const filePath = write('tail-assistant.jsonl', [
      headerLine(),
      paddingLine(0, 40 * 1024),
      assistantLine('prov-b', 'model-b'),
      thinkingChangeLine('low'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-b/model-b', thinkingLevel: 'low' })
    expect(readFileSyncCalls).toHaveLength(0)
    expect(reverseReads).toHaveLength(0)
  })
})

describe('U7 单维度尾读命中：另一维度需兜底确认（pi 双变量独立跟踪的语义代价）', () => {
  it('model 在尾窗、全文件无 thinking entry → 全量兜底确认无后返回 pi 默认 off', () => {
    // 正确性要求：thinking 与 model 是 pi 侧独立跟踪的两个变量（getSessionContextSettings
    // 各自正序取最后一条），model 命中即止会漏掉更早区域的 thinking_level_change → 显示
    // 撒谎；「确认无 thinking」必须扫到头。多数存量 session（从未 setThinkingLevel）走本
    // 路径，成本 = 与 extractSessionName/Outcome 的全量 fallback 同构（≤阈值 readFileSync
    // 一次），P-反向读探针按真实分布实测裁决。
    const filePath = write('tail-hit-no-thinking.jsonl', [
      headerLine(),
      paddingLine(0, 40 * 1024),
      modelChangeLine('prov-a2', 'model-a2'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-a2/model-a2', thinkingLevel: 'off' })
    expect(readFileSyncCalls).toHaveLength(1) // 全量兜底恰一次（找 thinking）
    expect(reverseReads).toHaveLength(0)
  })
})

describe('U7 尾读 miss → ≤阈值全量倒序兜底（不触发分块）', () => {
  it('>32KB 且 ≤32MB 文件，assistant entry 在头部（尾窗外）→ 全量倒序命中', () => {
    const filePath = write('head-assistant.jsonl', [
      headerLine(),
      assistantLine('prov-head', 'model-head'),
      paddingLine(0, 40 * 1024), // 把 assistant 推出尾窗
    ])
    expect(statSync(filePath).size).toBeGreaterThan(32 * 1024)

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-head/model-head', thinkingLevel: 'off' })
    expect(readFileSyncCalls).toHaveLength(1) // 全量 fallback 恰一次
    expect(reverseReads).toHaveLength(0)
  })

  it('thinking_level_change 在头部（尾窗外）+ model_change 在尾窗 → 全量兜底补齐 thinking', () => {
    const filePath = write('thinking-head.jsonl', [
      headerLine(),
      thinkingChangeLine('high'),
      paddingLine(0, 40 * 1024),
      modelChangeLine('prov-c', 'model-c'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-c/model-c', thinkingLevel: 'high' })
    expect(readFileSyncCalls).toHaveLength(1)
    expect(reverseReads).toHaveLength(0)
  })
})

describe('U7 thinking_level_change 提取语义', () => {
  it('thinking 无任何 entry → pi 默认 off（会话恢复后 pi 的实际生效值）', () => {
    const filePath = write('no-thinking.jsonl', [headerLine(), modelChangeLine('prov-d', 'model-d')])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-d/model-d', thinkingLevel: 'off' })
  })

  it('只有 thinking_level_change、无 model 信息 → undefined（modelId 必填缺省，不返回半值）', () => {
    const filePath = write('thinking-only.jsonl', [headerLine(), thinkingChangeLine('high')])

    expect(extractLatestModelFromJsonl(filePath)).toBeUndefined()
  })
})

describe('U7 混合分支文件：取物理尾第一条（pi「最近生效」等价语义）', () => {
  it('多条 model_change / assistant 交错 → modelId 与 thinkingLevel 各取物理最靠尾的一条', () => {
    const filePath = write('mixed-branch.jsonl', [
      headerLine(),
      modelChangeLine('prov-old', 'model-old'),
      assistantLine('prov-mid', 'model-mid'),
      thinkingChangeLine('low'),
      modelChangeLine('prov-new', 'model-new'), // 物理尾方向第一条 model 信息
      thinkingChangeLine('high'), // 物理尾方向第一条 thinking 信息
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-new/model-new', thinkingLevel: 'high' })
  })

  it('最新 assistant 在 model_change 之后 → assistant 胜出（后写覆盖前写）', () => {
    const filePath = write('assistant-last.jsonl', [
      headerLine(),
      modelChangeLine('prov-explicit', 'model-explicit'),
      assistantLine('prov-runtime', 'model-runtime'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-runtime/model-runtime', thinkingLevel: 'off' })
  })
})

describe('U7 损坏行与边界', () => {
  it('损坏行跳过继续扫 → 命中其后（更靠文件头）的 model 信息', () => {
    const filePath = write('corrupt-line.jsonl', [
      headerLine(),
      '{broken json without closing brace',
      modelChangeLine('prov-fix', 'model-fix'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-fix/model-fix', thinkingLevel: 'off' })
  })

  it('字段非法的 entry（空串 modelId）不视为命中 → 继续向前扫到合法 entry', () => {
    const filePath = write('invalid-fields.jsonl', [
      headerLine(),
      JSON.stringify({ type: 'model_change', provider: 'prov-x', modelId: '' }), // 非法：空 modelId
      modelChangeLine('prov-y', 'model-y'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-y/model-y', thinkingLevel: 'off' })
  })

  it('全程无模型信息（header + user message + session_end）→ undefined', () => {
    const filePath = write('no-model.jsonl', [
      headerLine(),
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'hello' } }),
      JSON.stringify({ type: 'session_end', outcome: 'done' }),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toBeUndefined()
  })

  it('空文件 → undefined；文件不存在 → undefined（INVAR-tail-7 不抛）', () => {
    const emptyPath = write('empty.jsonl', [])
    expect(extractLatestModelFromJsonl(emptyPath)).toBeUndefined()
    expect(extractLatestModelFromJsonl(join(tmpDir, 'nope.jsonl'))).toBeUndefined()
  })
})

describe('U7 语义切换锚定：sidecar 不再是读取来源（U8 后 readModelBinding 已并合入本函数）', () => {
  it('.model.json sidecar 存在且内容有效，但 JSONL 无模型信息 → undefined（旧实现会返回 sidecar 值）', () => {
    const filePath = write('sidecar-ignored.jsonl', [headerLine(), paddingLine(0, 1024)])
    writeFileSync(filePath + '.model.json', JSON.stringify({ modelId: 'stale/stale', thinkingLevel: 'high', version: 1 }), 'utf-8')

    // U7 前旧实现（读 sidecar）返回 stale/stale；U7 后反向读 JSONL → undefined
    expect(extractLatestModelFromJsonl(filePath)).toBeUndefined()
  })

  it('scanSessionMeta 第七读直调本函数（U8 起 sidecar 模块退役，读取入口唯一）', () => {
    const filePath = write('entry-equal.jsonl', [headerLine(), modelChangeLine('prov-e', 'model-e'), thinkingChangeLine('medium')])

    // U8 前本用例断言 readModelBinding ≡ extractLatestModelFromJsonl；U8 后 readModelBinding
    // 随模块删除，第七读（scanSessionMeta）就是对本函数的同模块直调——断言值不变
    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-e/model-e', thinkingLevel: 'medium' })
  })
})

// ════════════════════════════════════════════════════════════════════
// 活跃路径逆读（message-revoke U6d）：model binding = 未来状态随树——分支下旧子树
// model_change 不命中（等价 pi buildSessionPath 活跃路径语义；census §4.2）
// ════════════════════════════════════════════════════════════════════
// fixture = 真实 pi 文件形态：首行 header（有 id 无 parentId，pi getEntries() 排除、
// 文件直读包含——trimFileEntriesToActivePath 剥离后才不触发 computeActivePathEntries
// 单根检查降级）+ 带 id/parentId 链的 entries。撤回形态 = 被撤子树按文件序先于 label 锚。

describe('U6d 活跃路径逆读：分支下旧子树 model_change 不命中', () => {
  /** 带树链的行（真实 pi entry 均有 id；parentId 指向当时叶子）。 */
  function idLine(id: string, parentId: string | null, base: Record<string, unknown>): string {
    return JSON.stringify({ id, parentId, ...base })
  }

  function userMsgLine(id: string, parentId: string | null): string {
    return idLine(id, parentId, { type: 'message', message: { role: 'user', content: 'x' } })
  }

  function assistantModelLine(id: string, parentId: string | null, provider: string, model: string): string {
    return idLine(id, parentId, { type: 'message', message: { role: 'assistant', provider, model, content: 'ok' } })
  }

  function modelChangeTreeLine(id: string, parentId: string | null, provider: string, modelId: string): string {
    return idLine(id, parentId, { type: 'model_change', provider, modelId })
  }

  function thinkingTreeLine(id: string, parentId: string | null, level: string): string {
    return idLine(id, parentId, { type: 'thinking_level_change', thinkingLevel: level })
  }

  function labelLine(id: string, parentId: string | null, targetId: string): string {
    return idLine(id, parentId, { type: 'label', label: 'taiji:revoked', targetId })
  }

  it('被撤子树的 model_change（物理上更靠尾）不命中 → 取活跃路径生效值（fork 前的 assistant）', () => {
    // 布局：q(assistant, 活跃) → m(被撤 user) → mc(model_change, 被撤子树)；lbl 锚 parent=q 落文件尾。
    // 物理尾逆读（旧行为）会命中 mc → prov-revoked；活跃路径逆读命中 q → prov-active。
    const filePath = write('branched-model.jsonl', [
      headerLine(),
      assistantModelLine('q', null, 'prov-active', 'model-active'),
      userMsgLine('m', 'q'),
      modelChangeTreeLine('mc', 'm', 'prov-revoked', 'model-revoked'),
      labelLine('lbl', 'q', 'm'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-active/model-active', thinkingLevel: 'off' })
  })

  it('被撤子树的 thinking_level_change 不命中 → 取活跃路径生效值（fork 前 thinking）', () => {
    const filePath = write('branched-thinking.jsonl', [
      headerLine(),
      thinkingTreeLine('t0', null, 'low'), // 活跃路径（fork 前）
      userMsgLine('m', 't0'),
      thinkingTreeLine('t1', 'm', 'high'), // 被撤子树（物理更靠尾）
      labelLine('lbl', 't0', 'm'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toBeUndefined() // 活跃路径无 model 信息
    // thinking 单独验证：给活跃路径补一条 model entry，断言 thinking 取活跃值 low
    const withModel = write('branched-thinking-model.jsonl', [
      headerLine(),
      modelChangeTreeLine('mc0', null, 'prov-a', 'model-a'),
      thinkingTreeLine('t0', 'mc0', 'low'),
      userMsgLine('m', 't0'),
      thinkingTreeLine('t1', 'm', 'high'),
      labelLine('lbl', 't0', 'm'),
    ])
    expect(extractLatestModelFromJsonl(withModel)).toEqual({ modelId: 'prov-a/model-a', thinkingLevel: 'low' })
  })

  it('撤回后新分支（label 锚之后）的 model_change 生效——裁剪不过度移除当前分支', () => {
    const filePath = write('branched-new-branch.jsonl', [
      headerLine(),
      assistantModelLine('q', null, 'prov-old', 'model-old'),
      userMsgLine('m', 'q'),
      modelChangeTreeLine('mc', 'm', 'prov-revoked', 'model-revoked'),
      labelLine('lbl', 'q', 'm'),
      modelChangeTreeLine('mc-new', 'lbl', 'prov-new', 'model-new'), // 撤回后用户切换模型
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-new/model-new', thinkingLevel: 'off' })
  })

  it('无分支真实文件形态（header + 链式 entries）→ 行为与物理尾一致（回归）', () => {
    const filePath = write('linear-chained.jsonl', [
      headerLine(),
      modelChangeTreeLine('mc1', null, 'prov-1', 'model-1'),
      assistantModelLine('a1', 'mc1', 'prov-2', 'model-2'),
      thinkingTreeLine('t1', 'a1', 'medium'),
    ])

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-2/model-2', thinkingLevel: 'medium' })
  })
})

describe('U7 >32MB 大文件：forEachReversedLineChunk 分块路径', () => {
  function bigPaddingLines(count: number): string[] {
    const lines: string[] = []
    for (let i = 0; i < count; i++) lines.push(paddingLine(i, 1024 * 1024))
    return lines
  }

  it('34MB 文件，model + thinking 都在第一块内（距尾 >32KB）→ 分块逆序双命中即止，读取量 ≪ 文件大小', () => {
    // 布局：header + 34 条 1MB padding（撑过 32MB 阈值）+ model_change + thinking + 100KB
    // tail-pad——目标 entry 距文件尾 >32KB（尾读 miss），但都在首块（1MB）内
    const lines = [headerLine(), ...bigPaddingLines(34), modelChangeLine('prov-big', 'model-big'), thinkingChangeLine('high')]
    lines.push(paddingLine(90, 100 * 1024))
    const filePath = write('big-tail-hit.jsonl', lines)

    const size = statSync(filePath).size
    expect(size).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-big/model-big', thinkingLevel: 'high' })
    expect(readFileSyncCalls).toHaveLength(0) // 超阈值禁全量读
    expect(reverseReads).toHaveLength(1) // 恰一次分块扫
    expect(reverseReads[0].totalBytesRead).toBeLessThan(2 * 1024 * 1024) // 双命中即止：首块（1MB）量级
    expect(reverseReads[0].totalBytesRead).toBeLessThan(size / 10)
  })

  it('34MB 文件，model 在第一块、全文件无 thinking entry → 扫满逆序窗口截停，仍返回正确值（off）', () => {
    // 单维度命中的大文件形态：「确认无 thinking」必须扫到头，读取量被 READ_PRECHECK_MAX_BYTES
    // 硬帽截停（与错误规格表「超 32MB 且阈值内未找到」同一截停语义），值不受影响
    const lines = [headerLine(), ...bigPaddingLines(34), modelChangeLine('prov-big2', 'model-big2')]
    lines.push(paddingLine(90, 100 * 1024))
    const filePath = write('big-no-thinking.jsonl', lines)
    const size = statSync(filePath).size
    expect(size).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

    expect(extractLatestModelFromJsonl(filePath)).toEqual({ modelId: 'prov-big2/model-big2', thinkingLevel: 'off' })
    expect(reverseReads).toHaveLength(1)
    expect(reverseReads[0].totalBytesRead).toBeLessThanOrEqual(READ_PRECHECK_MAX_BYTES) // 硬帽截停
  })

  it('34MB 文件，模型信息只在头部（32MB 逆序窗口之外）→ undefined，读取量被阈值截停', () => {
    // 错误规格表第 2 行：超大文件头部才有模型信息，接受 undefined 占位（观察哨③ append-only
    // 保证新 append 只会更靠近尾部，下次 mtime 变化重扫收敛）
    const lines = [headerLine(), modelChangeLine('prov-head', 'model-head'), ...bigPaddingLines(34)]
    const filePath = write('big-head-only.jsonl', lines)
    const size = statSync(filePath).size
    expect(size).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

    expect(extractLatestModelFromJsonl(filePath)).toBeUndefined()
    expect(reverseReads).toHaveLength(1)
    expect(reverseReads[0].totalBytesRead).toBeLessThanOrEqual(READ_PRECHECK_MAX_BYTES) // 硬帽截停
  })
})

})

// ════════════════════════════════════════════════════════════════════
// ← session-residue-cleanup.test.ts
// ════════════════════════════════════════════════════════════════════
function makeSessionsDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const sessionsDir = join(dir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  return sessionsDir
}


/** 把文件 mtime 拨回到指定年龄前（清扫按龄闸判定 stale）。 */
function ageFile(filePath: string, ageMs: number): void {
  const atime = new Date(Date.now() - ageMs)
  utimesSync(filePath, atime, atime)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-residue-cleanup', () => {
describe('isTmpResidueFileName（精确后缀形态判定）', () => {
  it('真残留（归一化/导入崩溃中间态）命中', () => {
    expect(isTmpResidueFileName('s-abc.jsonl.tmp-migrate-1770000000000.jsonl')).toBe(true)
    expect(isTmpResidueFileName('s-abc.jsonl.tmp-import-1770000000000.jsonl')).toBe(true)
  })

  it('中段含标记的真实会话文件名不命中（RT-3#10 核心断言）', () => {
    expect(isTmpResidueFileName('a.tmp-migrate-b.jsonl')).toBe(false)
    expect(isTmpResidueFileName('a.tmp-import-b.jsonl')).toBe(false)
  })

  it('标记后非纯数字（伪装/手改）不命中', () => {
    expect(isTmpResidueFileName('x.jsonl.tmp-migrate-notatimestamp.jsonl')).toBe(false)
    expect(isTmpResidueFileName('x.jsonl.tmp-migrate-.jsonl')).toBe(false)
  })

  it('标记家族常量与谓词同源（无第三份判定漂移）', () => {
    // TMP_RESIDUE_MARKERS 仍导出（import-service 拒绝校验等消费方），但本模块判定
    // 不再走 includes 子串——用常量拼出真残留名必须命中谓词，防常量与正则漂移。
    for (const marker of TMP_RESIDUE_MARKERS) {
      expect(isTmpResidueFileName(`f.jsonl${marker}1770000000000.jsonl`)).toBe(true)
    }
  })
})
describe('cleanupTmpMigrateResidue · 精确判定 + 按龄闸', () => {
  it('中段含标记的真实会话文件：不被收录（isScannableSessionFile）也绝不被删除', () => {
    const sessionsDir = makeSessionsDir('rt3-10-real-')
    try {
      const realFile = join(sessionsDir, 'a.tmp-migrate-b.jsonl')
      writeFileSync(realFile, '{"type":"session","id":"a.tmp-migrate-b","cwd":"/tmp","timestamp":"2026-01-01"}\n', 'utf-8')
      ageFile(realFile, 2 * 3_600_000) // 2h：超过 1h 按龄闸，旧判定下必被删

      // 候选侧：中段含标记的真实文件必须可被 scanner 收录（不再被子串判定排除）
      expect(isScannableSessionFile('a.tmp-migrate-b.jsonl')).toBe(true)
      // 真残留仍被排除
      expect(isScannableSessionFile('s.jsonl.tmp-migrate-1770000000000.jsonl')).toBe(false)

      const removed = cleanupTmpMigrateResidue(sessionsDir)
      expect(removed).toBe(0)
      expect(existsSync(realFile)).toBe(true)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('真残留（后缀形态）超龄被删、新鲜保留', () => {
    const sessionsDir = makeSessionsDir('rt3-10-residue-')
    try {
      const stale = join(sessionsDir, 's1.jsonl.tmp-migrate-1770000000000.jsonl')
      const fresh = join(sessionsDir, 's2.jsonl.tmp-import-1770000000001.jsonl')
      writeFileSync(stale, 'x', 'utf-8')
      writeFileSync(fresh, 'x', 'utf-8')
      ageFile(stale, 2 * 3_600_000)
      ageFile(fresh, 1_000) // 1s：阈值内

      const removed = cleanupTmpMigrateResidue(sessionsDir)
      expect(removed).toBe(1)
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(fresh)).toBe(true)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('U9 sidecar 家族（.jsonl.model.json）年龄无关全删（既有语义不回退）', () => {
    const sessionsDir = makeSessionsDir('rt3-10-sidecar-')
    try {
      const freshSidecar = join(sessionsDir, 's.jsonl.model.json')
      writeFileSync(freshSidecar, '{}', 'utf-8')
      const removed = cleanupTmpMigrateResidue(sessionsDir)
      expect(removed).toBe(1)
      expect(existsSync(freshSidecar)).toBe(false)
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('cleanupMigrateResidues · session 级（前缀精确，既有语义）', () => {
  it('只删本 basename 前缀精确匹配的残留，不碰其他文件', () => {
    const sessionsDir = makeSessionsDir('rt3-10-slevel-')
    try {
      const own = join(sessionsDir, 'me.jsonl.tmp-migrate-1770000000000.jsonl')
      const other = join(sessionsDir, 'other.jsonl.tmp-migrate-1770000000000.jsonl')
      const real = join(sessionsDir, 'me.jsonl')
      writeFileSync(own, 'x', 'utf-8')
      writeFileSync(other, 'x', 'utf-8')
      writeFileSync(real, '{"type":"session"}\n', 'utf-8')

      cleanupMigrateResidues(real)
      expect(existsSync(own)).toBe(false)
      expect(existsSync(other)).toBe(true)
      expect(existsSync(real)).toBe(true)
      expect(readdirSync(sessionsDir).sort()).toEqual(['me.jsonl', 'other.jsonl.tmp-migrate-1770000000000.jsonl'])
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
});

// ======================================================================
// ← session-scan-degraded-tolerance.test.ts
// ======================================================================

let prevDataDir: string | undefined

let dir: string

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-scan-degraded-tolerance', () => {
beforeEach(() => {
  prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
  dir = mkdtempSync(join(tmpdir(), 'taiji-scan-degraded-'))
  process.env.TAIJI_AGENT_DATA_DIR = dir
  mkdirSync(getSessionsDir(), { recursive: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  // 权限恢复先于自删（chmod 000 目录 rm 枚举会 EACCES）；已删/已恢复则吞掉。
  try { chmodSync(getSessionsDir(), 0o755) } catch { /* noop */ }
  if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})
describe('scanPiSessions 降级容错（读取故障不炸进程，降级留痕）', () => {
  it('健康轮 → []；顶层 readdir EACCES → 降级 [] 不抛 + console.error 留痕；恢复后正常', () => {
    expect(scanPiSessions({ force: true })).toEqual([])
    expect(console.error).not.toHaveBeenCalled()

    chmodSync(getSessionsDir(), 0o000)
    expect(scanPiSessions({ force: true })).toEqual([]) // 降级空与权威空返回值同形，不抛 EACCES
    expect(console.error).toHaveBeenCalled()

    chmodSync(getSessionsDir(), 0o755)
    expect(scanPiSessions({ force: true })).toEqual([])
  })

  it('cwd 分组子目录列举失败（dirFail，整组缺失）→ 降级为缺失该组，不抛异常', () => {
    const cwdDir = join(getSessionsDir(), 'proj-a')
    mkdirSync(cwdDir, { recursive: true })
    chmodSync(cwdDir, 0o000)

    expect(scanPiSessions({ force: true })).toEqual([])

    chmodSync(cwdDir, 0o755)
    expect(scanPiSessions({ force: true })).toEqual([])
  })
})
});


// ════════════════════════════════════════════════════════════════════
// ← turn-index-scanner.test.ts
// ════════════════════════════════════════════════════════════════════
describe('turn-index-scanner', () => {
let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'turn-index-scanner-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** pi session JSONL 行构造（scanner 收窄口径：type=message + message.role=user + 非空 string id）。 */
function userJson(id: string, content: string): string {
  return JSON.stringify({ type: 'message', id, message: { role: 'user', content } })
}

/** 非边界行（assistant / toolResult 同形态：无 string id 的 user 判定外行都延长当前 turn）。 */
function otherJson(role: string, content: string): string {
  return JSON.stringify({ type: 'message', message: { role, content } })
}

/** session header（首条 turn 之前的前导段：不建记录）。 */
function headJson(sid: string): string {
  return JSON.stringify({ type: 'session', id: sid })
}

function writeJsonl(name: string, lines: string[]): string {
  const file = join(root, name)
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf-8')
}

describe('scanTurnBoundariesForward 全量扫描', () => {
  it('user 边界开新 turn、其余行延长当前 turn，物理与预算口径逐字段成立', async () => {
    const lines = [
      headJson('sess-head'),
      userJson('u1', 'first'),
      otherJson('assistant', 'reply-a'),
      otherJson('toolResult', 'tool-out'),
      userJson('u2', 'second'),
      otherJson('assistant', 'reply-b'),
      userJson('u3', 'third'),
      otherJson('assistant', 'reply-c'),
    ]
    const file = writeJsonl('session.jsonl', lines)
    const result = await scanTurnBoundariesForward(file)
    expect(result).not.toBeNull()
    const { turns, scannedOffset } = result!
    expect(turns.map((t) => t.entryId)).toEqual(['u1', 'u2', 'u3'])
    expect(turns).toHaveLength(3)
    // 物理不变量：turn N 的 [byteOffset, byteOffset+byteLength) 恰到下一边界行首；末 turn 截到已扫完整行末尾
    let cursor = bytes(lines[0]!) + 1
    for (let i = 0; i < turns.length; i++) {
      expect(turns[i]!.byteOffset).toBe(cursor)
      cursor = turns[i]!.byteOffset + turns[i]!.byteLength
      if (i + 1 < turns.length) expect(cursor).toBe(turns[i + 1]!.byteOffset)
    }
    expect(cursor).toBe(scannedOffset)
    expect(scannedOffset).toBe(bytes(lines.join('\n') + '\n'))
    // budgetBytes 对齐尾读口径（session-history.ts collectLineIntoWindow：边界行入列即按
    // Buffer.byteLength 累计、不计行尾换行）——turn1 = 边界行 + assistant + toolResult
    expect(turns[0]!.budgetBytes).toBe(bytes(lines[1]!) + bytes(lines[2]!) + bytes(lines[3]!))
    expect(turns[0]!.byteLength).toBe(turns[0]!.budgetBytes + 3)
    // 前导段不建记录，首 turn 从其边界行首开始（前导段字节由「窗口包含首 turn 时从 byte 0 读」覆盖）
    expect(turns[0]!.byteOffset).toBe(bytes(lines[0]!) + 1)
  })

  it('小块扫描跨块行拼接正确，且与整块结果一致（多字节 UTF-8 行内安全）', async () => {
    const lines = [
      userJson('u1', '中文内容——多字节字符跨块不得产 U+FFFD'),
      otherJson('assistant', 'réponse avec accents 与更多中文'),
      userJson('u2', 'второй turn'),
    ]
    const file = writeJsonl('utf8.jsonl', lines)
    const chunked = await scanTurnBoundariesForward(file, undefined, { chunkBytes: 7 })
    const whole = await scanTurnBoundariesForward(file)
    expect(chunked).toEqual(whole)
    expect(chunked!.turns.map((t) => t.entryId)).toEqual(['u1', 'u2'])
    expect(chunked!.turns[0]!.byteOffset).toBe(0)
  })
})

describe('scanTurnBoundariesForward 残尾与续扫（RL3）', () => {
  it('残尾停在最后完整换行之后，半截行不产 turn 也不入预算', async () => {
    const complete = [userJson('u1', 'one'), otherJson('assistant', 'x')]
    const partial = userJson('u2', 'half-written').slice(0, 18)
    const file = join(root, 'residue.jsonl')
    const text = complete.join('\n') + '\n' + partial
    writeFileSync(file, text)
    const result = await scanTurnBoundariesForward(file)
    expect(result!.turns.map((t) => t.entryId)).toEqual(['u1'])
    expect(result!.scannedOffset).toBe(bytes(complete.join('\n') + '\n'))
    expect(result!.scannedOffset).toBeLessThan(bytes(text))
    // 残尾行字节未计入任何 turn（末 turn 长度恰止于最后一个完整换行）
    expect(result!.turns[0]!.byteOffset + result!.turns[0]!.byteLength).toBe(result!.scannedOffset)
  })

  it('续扫：先延长当前末 turn 的物理与预算长度，遇新 user 边界开新记录且旧末 turn 不越过新边界', async () => {
    const initial = [userJson('u1', 'one'), otherJson('assistant', 'r1'), userJson('u2', 'two'), otherJson('assistant', 'r2')]
    const file = writeJsonl('resume.jsonl', initial)
    const first = await scanTurnBoundariesForward(file)
    expect(first!.turns).toHaveLength(2)
    const appended = [otherJson('assistant', 'r2-extra'), userJson('u3', 'three'), otherJson('assistant', 'r3')]
    writeFileSync(file, initial.join('\n') + '\n' + appended.join('\n') + '\n')
    const resumed = await scanTurnBoundariesForward(file, {
      startOffset: first!.scannedOffset,
      priorTurns: first!.turns,
    })
    expect(resumed!.turns.map((t) => t.entryId)).toEqual(['u1', 'u2', 'u3'])
    // u2 被追加行延长：恰止于 u3 边界行首（不越过新边界），预算含新增行
    expect(resumed!.turns[1]!.byteOffset + resumed!.turns[1]!.byteLength).toBe(resumed!.turns[2]!.byteOffset)
    expect(resumed!.turns[1]!.budgetBytes).toBe(
      bytes(initial[2]!) + bytes(initial[3]!) + bytes(appended[0]!),
    )
    // 末 turn 截到已扫完整行末尾
    expect(resumed!.turns[2]!.byteOffset + resumed!.turns[2]!.byteLength).toBe(resumed!.scannedOffset)
    // 入参不被修改（priorTurns 深拷贝）
    expect(first!.turns[1]!.byteLength).toBeLessThan(resumed!.turns[1]!.byteLength)
  })

  it('startOffset 超出当前文件大小时无迭代返回且原样透传（重写缩小竞态由调用方 stat 判定裁决）', async () => {
    const file = writeJsonl('shrunk.jsonl', [userJson('u1', 'one')])
    const result = await scanTurnBoundariesForward(file, { startOffset: 9999, priorTurns: [] })
    expect(result!.turns).toEqual([])
    expect(result!.scannedOffset).toBe(9999)
  })
})

describe('scanTurnBoundariesForward 边界输入', () => {
  it('空文件返回空 turns；无 user turn 的文件不建记录但推进 scannedOffset', async () => {
    const empty = join(root, 'empty.jsonl')
    writeFileSync(empty, '')
    expect(await scanTurnBoundariesForward(empty)).toEqual({ turns: [], scannedOffset: 0, observedSize: 0 })
    const onlyAssistant = [otherJson('assistant', 'only')]
    const file = writeJsonl('no-user.jsonl', onlyAssistant)
    const result = await scanTurnBoundariesForward(file)
    expect(result!.turns).toEqual([])
    expect(result!.scannedOffset).toBe(bytes(onlyAssistant.join('\n') + '\n'))
  })

  it('畸形行（坏 JSON / 非 object / 无 id 的 user 行）按普通行降级留在当前 turn', async () => {
    const lines = [
      userJson('u1', 'one'),
      '{broken json',
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'no-id' } }),
      otherJson('assistant', 'tail'),
    ]
    const file = writeJsonl('malformed.jsonl', lines)
    const result = await scanTurnBoundariesForward(file)
    expect(result!.turns.map((t) => t.entryId)).toEqual(['u1'])
    expect(result!.turns[0]!.budgetBytes).toBe(
      bytes(lines[0]!) + bytes(lines[1]!) + bytes(lines[2]!) + bytes(lines[3]!),
    )
  })

  it('文件打开失败返回 null（ENOENT 不抛）', async () => {
    expect(await scanTurnBoundariesForward(join(root, 'missing.jsonl'))).toBeNull()
  })

  it('文件不可读（EACCES）显式上抛，不伪装成 null（D5 错误分级：主文件故障不伪装成空历史）', async () => {
    const file = writeJsonl('scan-eacces.jsonl', [userJson('u1', 'one')])
    chmodSync(file, 0o000)
    try {
      await expect(scanTurnBoundariesForward(file)).rejects.toThrow()
    } finally {
      chmodSync(file, 0o644)
    }
  })
})

describe('verifyTurnBoundaries（RL2 校验原语）', () => {
  it('文件不可读（EACCES）显式上抛，不伪装成 parse-failed 失配（D5 错误分级）', async () => {
    const file = writeJsonl('verify-eacces.jsonl', [userJson('u1', 'one')])
    chmodSync(file, 0o000)
    try {
      await expect(verifyTurnBoundaries(file, [{ entryId: 'u1', byteOffset: 0, byteLength: 1, budgetBytes: 1 }])).rejects.toThrow()
    } finally {
      chmodSync(file, 0o644)
    }
  })
  it('记录与实际边界精确相等时 ok', async () => {
    const file = writeJsonl('verify-ok.jsonl', [userJson('u1', 'one'), otherJson('assistant', 'x'), userJson('u2', 'two')])
    const scan = await scanTurnBoundariesForward(file)
    expect(await verifyTurnBoundaries(file, scan!.turns)).toEqual({ ok: true })
  })

  it('边界行解析失败按 parse-failed 报告（含下标与期望 id）', async () => {
    const bad = '{broken json'
    const file = writeJsonl('verify-parse.jsonl', [bad, otherJson('assistant', 'x')])
    const failure = await verifyTurnBoundaries(file, [
      { entryId: 'u1', byteOffset: 0, byteLength: bytes(bad) + 1, budgetBytes: bytes(bad) },
    ])
    expect(failure).toEqual({ ok: false, index: 0, reason: 'parse-failed', expected: 'u1' })
  })

  it('边界位置是非 user 对象按 not-user-boundary 报告', async () => {
    const impostor = otherJson('assistant', 'reply')
    const file = writeJsonl('verify-role.jsonl', [impostor, userJson('u9', 'later')])
    const failure = await verifyTurnBoundaries(file, [
      { entryId: 'u1', byteOffset: 0, byteLength: bytes(impostor) + 1, budgetBytes: bytes(impostor) },
    ])
    expect(failure).toEqual({ ok: false, index: 0, reason: 'not-user-boundary', expected: 'u1' })
  })

  it('entryId 不符按 entry-id-mismatch 报告（同尺寸重写攻击形态，SI4）', async () => {
    const rewritten = userJson('real-id', 'rewritten')
    const file = writeJsonl('verify-id.jsonl', [rewritten])
    const failure = await verifyTurnBoundaries(file, [
      { entryId: 'old-id', byteOffset: 0, byteLength: bytes(rewritten) + 1, budgetBytes: bytes(rewritten) },
    ])
    expect(failure).toEqual({ ok: false, index: 0, reason: 'entry-id-mismatch', expected: 'old-id' })
  })

  it('空校验集合直接 ok；文件打开失败按首记录 parse-failed 收敛', async () => {
    const missing = join(root, 'missing.jsonl')
    expect(await verifyTurnBoundaries(missing, [])).toEqual({ ok: true })
    expect(await verifyTurnBoundaries(missing, [
      { entryId: 'u1', byteOffset: 0, byteLength: 1, budgetBytes: 1 },
    ])).toEqual({ ok: false, index: 0, reason: 'parse-failed', expected: 'u1' })
  })
})

})

// ════════════════════════════════════════════════════════════════════
// ← src/__tests__/scan-external.test.ts
// ════════════════════════════════════════════════════════════════════
describe('scan-external', () => {
let rootDir: string

/** 手写合法 session JSONL：首行 header（type/id/cwd/timestamp）+ session_info name 行。 */
function writeSessionJsonl(filePath: string, id: string, cwd: string, name: string): void {
  const lines = [
    JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-01-01T00:00:00.000Z', version: 1 }),
    JSON.stringify({ type: 'session_info', name }),
    '',
  ]
  writeFileSync(filePath, lines.join('\n'))
}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'scan-external-'))
})

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('scanExternalSessions', () => {
  it('扫出顶层正常文件，meta 字段取自文件内容', async () => {
    writeSessionJsonl(join(rootDir, 'alpha.jsonl'), 'id-alpha-111', '/tmp/proj-alpha', 'Alpha')
    const { items, rootDir: echoed } = await scanExternalSessions(rootDir, { force: true })
    expect(echoed).toBe(rootDir)
    const alpha = items.find((m) => m.id === 'id-alpha-111')
    expect(alpha).toBeDefined()
    expect(alpha!.cwd).toBe('/tmp/proj-alpha')
    expect(alpha!.name).toBe('Alpha')
    expect(alpha!.filePath).toBe(join(rootDir, 'alpha.jsonl'))
  })

  it('.tmp-migrate- / .tmp-import- 标记文件不出现在结果中（正常文件不受波及）', async () => {
    writeSessionJsonl(join(rootDir, 'a.jsonl.tmp-migrate-123.jsonl'), 'id-tmp-mig', '/tmp/x', 'TmpMig')
    writeSessionJsonl(join(rootDir, 'b.jsonl.tmp-import-456.jsonl'), 'id-tmp-imp', '/tmp/x', 'TmpImp')
    const { items } = await scanExternalSessions(rootDir, { force: true })
    expect(items.some((m) => m.id === 'id-tmp-mig')).toBe(false)
    expect(items.some((m) => m.id === 'id-tmp-imp')).toBe(false)
    expect(items.some((m) => m.id === 'id-alpha-111')).toBe(true)
  })

  it('首行非 session header 的 .jsonl 不收录（按内容识别，非仅文件名）', async () => {
    writeFileSync(join(rootDir, 'notes.jsonl'), 'not a session header line\n')
    const { items } = await scanExternalSessions(rootDir, { force: true })
    expect(items.some((m) => m.filePath.endsWith('notes.jsonl'))).toBe(false)
  })

  it('header 缺 id / 缺 cwd / id 空串的 .jsonl 不收录（D1 字段清单，正常文件不受波及）', async () => {
    // 缺 id：修复前会被宽松收录为 id===undefined，令 pi 导入源（import-source-external-file.ts 的
    // matchesQuery）sessionId.slice(0, 6) TypeError（任意搜索词下 listCandidates 整体崩溃）
    writeFileSync(join(rootDir, 'no-id.jsonl'), [
      JSON.stringify({ type: 'session', version: 1, cwd: '/tmp/no-id', timestamp: '2026-01-01T00:00:00.000Z' }),
      '',
    ].join('\n'))
    // 缺 cwd：同清单拒绝（encodeCwd(undefined) 会 TypeError，导入侧本来也拒）
    writeFileSync(join(rootDir, 'no-cwd.jsonl'), [
      JSON.stringify({ type: 'session', version: 1, id: 'no-cwd-id-0001', timestamp: '2026-01-01T00:00:00.000Z' }),
      '',
    ].join('\n'))
    // id 空串：非空字符串校验
    writeFileSync(join(rootDir, 'empty-id.jsonl'), [
      JSON.stringify({ type: 'session', version: 1, id: '', cwd: '/tmp/empty-id', timestamp: '2026-01-01T00:00:00.000Z' }),
      '',
    ].join('\n'))
    const { items } = await scanExternalSessions(rootDir, { force: true })
    expect(items.some((m) => m.filePath.endsWith('no-id.jsonl'))).toBe(false)
    expect(items.some((m) => m.filePath.endsWith('no-cwd.jsonl'))).toBe(false)
    expect(items.some((m) => m.filePath.endsWith('empty-id.jsonl'))).toBe(false)
    expect(items.some((m) => m.id === 'id-alpha-111')).toBe(true)
  })

  it('一层子目录内文件被扫出，两层深目录静默跳过', async () => {
    const sub = join(rootDir, 'proj-sub')
    mkdirSync(sub, { recursive: true })
    writeSessionJsonl(join(sub, 'sub.jsonl'), 'id-sub-333', '/tmp/proj-sub', 'Sub')
    const deep = join(rootDir, 'proj-sub', 'nested')
    mkdirSync(deep, { recursive: true })
    writeSessionJsonl(join(deep, 'deep.jsonl'), 'id-deep-444', '/tmp/deep', 'Deep')
    const { items } = await scanExternalSessions(rootDir, { force: true })
    expect(items.some((m) => m.id === 'id-sub-333')).toBe(true)
    expect(items.some((m) => m.id === 'id-deep-444')).toBe(false)
  })

  it('items 按 lastModified 降序排列', async () => {
    const f1 = join(rootDir, 'older.jsonl')
    writeSessionJsonl(f1, 'id-older-555', '/tmp/sort', 'Older')
    const f2 = join(rootDir, 'newer.jsonl')
    writeSessionJsonl(f2, 'id-newer-666', '/tmp/sort', 'Newer')
    const oldTime = new Date(Date.now() - 60_000)
    utimesSync(f1, oldTime, oldTime)
    const { items } = await scanExternalSessions(rootDir, { force: true })
    const idxOlder = items.findIndex((m) => m.id === 'id-older-555')
    const idxNewer = items.findIndex((m) => m.id === 'id-newer-666')
    expect(idxOlder).toBeGreaterThan(-1)
    expect(idxNewer).toBeGreaterThan(-1)
    expect(idxNewer).toBeLessThan(idxOlder)
  })

  it('独立 TTL 缓存：默认读命中快照，force 绕过强制重扫', async () => {
    // 独立目录：排除本文件其他用例写入对缓存断言的干扰
    const cacheDir = mkdtempSync(join(tmpdir(), 'scan-external-cache-'))
    try {
      writeSessionJsonl(join(cacheDir, 'cache-a.jsonl'), 'id-cache-a', '/tmp/c', 'CacheA')
      const first = await scanExternalSessions(cacheDir) // miss → 重扫并写缓存
      expect(first.items.some((m) => m.id === 'id-cache-a')).toBe(true)
      writeSessionJsonl(join(cacheDir, 'cache-b.jsonl'), 'id-cache-b', '/tmp/c', 'CacheB')
      const second = await scanExternalSessions(cacheDir) // 1s TTL 窗口内 → 命中 pre-write 快照
      expect(second.items.some((m) => m.id === 'id-cache-b')).toBe(false)
      const forced = await scanExternalSessions(cacheDir, { force: true })
      expect(forced.items.some((m) => m.id === 'id-cache-b')).toBe(true)
    } finally {
      rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('根目录不存在 → items 为空，不抛错', async () => {
    const { items, rootDir: echoed } = await scanExternalSessions(join(rootDir, 'no-such-dir'))
    expect(items).toEqual([])
    expect(echoed).toBe(join(rootDir, 'no-such-dir'))
  })

  it('205 文件分批让出：批间 setImmediate >= ceil(205/100)-1 次，且分批不丢文件（D3/MF-3）', async () => {
    // 独立目录：205 个文件只服务本用例的计数断言，不污染共享 rootDir 的其他用例
    const batchDir = mkdtempSync(join(tmpdir(), 'scan-external-batch-'))
    // spy 默认透传原实现（行为零改变，promise 照常 resolve），只计数批间让出。
    // 不用 fake timers：vi.useFakeTimers 会接管 setImmediate 需手动推进 tick，且与
    // fs/promises 的真实线程池 I/O（readdir/stat 回调）交互会引入推进顺序耦合。
    const spy = vi.spyOn(globalThis, 'setImmediate')
    try {
      const TOTAL = 205
      const expectedIds = new Set<string>()
      for (let i = 0; i < TOTAL; i++) {
        const id = `id-batch-${String(i).padStart(3, '0')}`
        expectedIds.add(id)
        writeSessionJsonl(join(batchDir, `batch-${String(i).padStart(3, '0')}.jsonl`), id, '/tmp/batch', `Batch${i}`)
      }
      const { items } = await scanExternalSessions(batchDir, { force: true })
      // 分批不丢文件：205 个全部扫出（批切分对结果集无影响）
      expect(items).toHaveLength(TOTAL)
      const scannedIds = new Set(items.map((m) => m.id))
      for (const id of expectedIds) {
        expect(scannedIds.has(id)).toBe(true)
      }
      // 批间让出下界：205 文件 / 批 100 → 3 批 → 至少 2 次批间 setImmediate 让出
      //（实现每次让出恰 1 次调用；用下界断言容许 fs/promises 等无关路径的偶发调用）
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(Math.ceil(TOTAL / 100) - 1)
    } finally {
      spy.mockRestore()
      rmSync(batchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('scanExternalSessions name 三级定位（D3 二次修订轻量提取）', () => {
  /** 头块/尾块预算与实现一致（64KB）；用例构造以此为边界前提。 */
  const NAME_BLOCK = 64 * 1024

  it('尾块命中：同文件多条 session_info 取最后一条（rename append 尾部覆盖创建期命名）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-name-tail-'))
    try {
      // 小文件：尾块（64KB）覆盖全文件，无残行丢弃
      writeFileSync(join(dir, 'tail.jsonl'), [
        JSON.stringify({ type: 'session', id: 'id-name-tail', cwd: '/tmp/nt', timestamp: '2026-01-01T00:00:00.000Z' }),
        JSON.stringify({ type: 'session_info', name: 'OldName' }),
        JSON.stringify({ type: 'message', m: 'x' }),
        JSON.stringify({ type: 'session_info', name: 'NewName' }),
        '',
      ].join('\n'))
      const { items } = await scanExternalSessions(dir, { force: true })
      expect(items.find((m) => m.id === 'id-name-tail')?.name).toBe('NewName')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('尾块未命中 → 头块第一个 session_info（创建期写入 + 长对话把 session_info 留在头部）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-name-head-'))
    try {
      const head = [
        JSON.stringify({ type: 'session', id: 'id-name-head', cwd: '/tmp/nh', timestamp: '2026-01-01T00:00:00.000Z' }),
        JSON.stringify({ type: 'session_info', name: 'HeadName' }),
      ].map((l) => l + '\n').join('')
      // > 128KB 的 message 行：尾块（最后 64KB）只含 message，session_info 只在头块
      const msgLine = JSON.stringify({ type: 'message', text: 'x'.repeat(200) }) + '\n'
      const count = Math.ceil(((NAME_BLOCK * 2 + 8 * 1024) - head.length) / msgLine.length)
      writeFileSync(join(dir, 'head.jsonl'), head + msgLine.repeat(count))
      const { items } = await scanExternalSessions(dir, { force: true })
      const meta = items.find((m) => m.id === 'id-name-head')
      expect(meta).toBeDefined()
      expect(meta!.name).toBe('HeadName')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('两块均未命中 → name=null 且条目仍收录（header 合法即收录，UI 回退目录名显示）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-name-null-'))
    try {
      const head = JSON.stringify({ type: 'session', id: 'id-name-null', cwd: '/tmp/nn', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n'
      const msgLine = JSON.stringify({ type: 'message', text: 'x'.repeat(200) }) + '\n'
      const count = Math.ceil(((NAME_BLOCK * 2 + 8 * 1024) - head.length) / msgLine.length)
      writeFileSync(join(dir, 'null.jsonl'), head + msgLine.repeat(count))
      const { items } = await scanExternalSessions(dir, { force: true })
      const meta = items.find((m) => m.id === 'id-name-null')
      expect(meta).toBeDefined()
      expect(meta!.name).toBe(null)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('跨 64KB 头块边界的残行不参与 name 定位（半个 JSON 行 skip，对齐 readTailEntries 残行语义）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-name-cut-'))
    try {
      // 整行 = 合法 session_info + 80 空格 + 另一个 JSON 值：整行 JSON.parse 失败（一行两个值），
      // 但被 64KB 边界切断后的前缀（首对象 + 若干空格）trim 后可独立 parse——若头块不丢弃
      // 末残行，会错误命中 name='CutOk'；正确行为是丢弃残行 → 头块无完整 session_info → null
      const header = JSON.stringify({ type: 'session', id: 'id-name-cut', cwd: '/tmp/nc', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n'
      const straddle =
        JSON.stringify({ type: 'session_info', name: 'CutOk' }) + ' '.repeat(80) +
        JSON.stringify({ type: 'message', m: 'second-value-makes-full-line-invalid' })
      // 让 straddle 行起于 64KB-50：首对象（38B）落在边界前，切点落在其后的空格区
      const lineStart = NAME_BLOCK - 50
      const padLine = 'p'.repeat(63) + '\n'
      let pad = ''
      while (header.length + pad.length + padLine.length <= lineStart) pad += padLine
      const remain = lineStart - header.length - pad.length
      if (remain > 0) pad += 'p'.repeat(remain - 1) + '\n'
      // 末尾 message 行（非合法 JSON）确保文件收尾，也验证畸形行被跳过
      writeFileSync(join(dir, 'cut.jsonl'), header + pad + straddle + '\n' + 'm'.repeat(100) + '\n')
      const { items } = await scanExternalSessions(dir, { force: true })
      const meta = items.find((m) => m.id === 'id-name-cut')
      expect(meta).toBeDefined()
      expect(meta!.name).toBe(null)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('readFirstLine 跨块多字节解码（r1-S2）', () => {
  /** header 读块大小与实现一致（4KB）；构造首 CJK 字节跨 4096 边界的首行。 */
  const CHUNK = 4096

  it('多字节 CJK 字符跨 4KB 块边界：cwd 解码无 U+FFFD 损坏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-cjk-'))
    try {
      const prefix = '{"type":"session","version":1,"id":"id-cjk-cross","cwd":"'
      const tail = '","timestamp":"2026-01-01T00:00:00.000Z"}'
      const cjk = '极长的中文路径目录名用于跨越块边界测试'
      // pad 到首 CJK 字节恰在 4095（3 字节字符占 4095-4097，跨 4096 边界）
      const padLen = CHUNK - 1 - prefix.length
      const firstLine = prefix + 'a'.repeat(padLen) + cjk + tail
      writeFileSync(join(dir, 'cjk.jsonl'), firstLine + '\n')
      const { items } = await scanExternalSessions(dir, { force: true })
      const meta = items.find((m) => m.id === 'id-cjk-cross')
      expect(meta).toBeDefined()
      const expectedCwd = 'a'.repeat(padLen) + cjk
      expect(meta!.cwd).toBe(expectedCwd)
      expect(meta!.cwd.includes('\uFFFD')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('parseHeaderFromFirstLine 直测（r1-S15）', () => {
  it('合法首行：id/cwd/timestamp 全取', () => {
    expect(parseHeaderFromFirstLine('{"type":"session","id":"a1","cwd":"/x","timestamp":"2026-01-01T00:00:00.000Z"}'))
      .toEqual({ id: 'a1', cwd: '/x', timestamp: '2026-01-01T00:00:00.000Z' })
  })

  it('畸形首行返回 null：非 JSON / 非 object / type 非 session / id 空串 / cwd 空串', () => {
    expect(parseHeaderFromFirstLine('not json at all')).toBeNull()
    expect(parseHeaderFromFirstLine('42')).toBeNull()
    expect(parseHeaderFromFirstLine('null')).toBeNull()
    expect(parseHeaderFromFirstLine('{"type":"message","id":"a","cwd":"/x"}')).toBeNull()
    expect(parseHeaderFromFirstLine('{"type":"session","id":"","cwd":"/x"}')).toBeNull()
    expect(parseHeaderFromFirstLine('{"type":"session","id":"a","cwd":""}')).toBeNull()
  })

  it('timestamp 非字符串缺省读出为空串（零消费对齐保留字段）', () => {
    expect(parseHeaderFromFirstLine('{"type":"session","id":"a","cwd":"/x"}'))
      .toEqual({ id: 'a', cwd: '/x', timestamp: '' })
  })
})

describe('cleanupTmpMigrateResidue（.tmp-import- 家族扩展）', () => {
  it('.tmp-import- 残留与 .tmp-migrate- 同规则清扫：过期删、新鲜留、正常文件不碰', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-cleanup-'))
    try {
      const staleImport = join(dir, 'x.jsonl.tmp-import-111.jsonl')
      const staleMigrate = join(dir, 'y.jsonl.tmp-migrate-222.jsonl')
      const freshImport = join(dir, 'z.jsonl.tmp-import-333.jsonl')
      const normal = join(dir, 'keep.jsonl')
      writeFileSync(staleImport, 'x')
      writeFileSync(staleMigrate, 'y')
      writeFileSync(freshImport, 'z')
      writeFileSync(normal, 'n')
      // stale 残留拨老 2h（> 默认 1h maxAge）；fresh 保持刚写入的 mtime
      const oldTime = new Date(Date.now() - 7_200_000)
      utimesSync(staleImport, oldTime, oldTime)
      utimesSync(staleMigrate, oldTime, oldTime)

      const removed = cleanupTmpMigrateResidue(dir)
      expect(removed).toBe(2)
      expect(existsSync(staleImport)).toBe(false)
      expect(existsSync(staleMigrate)).toBe(false)
      expect(existsSync(freshImport)).toBe(true)
      expect(existsSync(normal)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('一层子目录内的两前缀残留同样被清扫，返回合计删除数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-external-cleanup-sub-'))
    try {
      const sub = join(dir, 'proj-x')
      mkdirSync(sub, { recursive: true })
      const staleSub = join(sub, 's.jsonl.tmp-import-444.jsonl')
      writeFileSync(staleSub, 's')
      const oldTime = new Date(Date.now() - 7_200_000)
      utimesSync(staleSub, oldTime, oldTime)
      const removed = cleanupTmpMigrateResidue(dir)
      expect(removed).toBe(1)
      expect(existsSync(staleSub)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

})
