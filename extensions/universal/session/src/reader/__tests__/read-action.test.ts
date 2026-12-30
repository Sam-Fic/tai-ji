// read-action.test.ts —— read action 的 handler 集成测试（mkdtemp 临时 JSONL，自建自删）。
//
// 覆盖：真实 JSONL 形态（含 bashExecution / stopReason:error / context_edit /
// custom_message）经 handleSessionRead 走通；真实形态含 bashExecution 不再整文件
// UnknownMessageRoleError 崩（session-core 词表修复的端到端锚）；无损外置（>200k
// 单条 assistant text → 落盘文件内容 == 完整原文）；summary 一行摘要；expand/detail
// 输出完整 entry id（read 的 fromId/toId 抄写入口）。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import sessionReaderExtension from '../index.js'
import { READ_KINDS } from '../entry-filter.js'
import {
  handleSessionRead,
  type SessionReadParams,
  type SessionReadSignals,
  type ToolResult,
} from '../tool-handler.js'
import { buildSessionReadSummary, withResultSummary } from '../summary.js'

/** schema types 枚举与 READ_KINDS 同源对拍（两处手写清单漂移即红）。 */
function schemaTypesEnum(): string[] {
  const registerTool = vi.fn()
  const pi = { registerTool, registerCommand: vi.fn(), addAutocompleteProvider: vi.fn(), on: vi.fn() }
  ;(sessionReaderExtension as unknown as (p: unknown) => void)(pi)
  const params = (registerTool.mock.calls[0]?.[0] as { parameters: { properties: { types?: { items?: { enum?: string[] } } } } }).parameters
  return params.properties.types?.items?.enum ?? []
}

const tmpDirs: string[] = []

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

function newTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'session-read-action-'))
  tmpDirs.push(dir)
  return dir
}

function writeJsonl(name: string, lines: unknown[]): string {
  const dir = newTmp()
  const file = join(dir, name)
  writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8')
  return file
}

function signals(agentDir: string): SessionReadSignals {
  return { agentDir, env: process.env }
}

/** 线性时间线（parentId 链）的 JSONL 行构造。 */
function chainLines(specs: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  let prev: string | null = null
  return specs.map((s) => {
    const line = { parentId: prev, ...s }
    prev = line.id as string
    return line
  })
}

function mixedSessionLines(): Array<Record<string, unknown>> {
  return chainLines([
    { type: 'session', id: 'sess-mixed-1' },
    {
      type: 'message',
      id: 'mu1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'run the failing command' }] },
    },
    {
      type: 'message',
      id: 'ma1',
      timestamp: '2026-01-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'exit 2' } }],
        stopReason: 'toolUse',
      },
    },
    {
      type: 'message',
      id: 'mt1',
      timestamp: '2026-01-01T10:00:02.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'cmd failed' }],
        isError: true,
      },
    },
    {
      type: 'message',
      id: 'mb1',
      timestamp: '2026-01-01T10:00:03.000Z',
      message: {
        role: 'bashExecution',
        command: 'pnpm test',
        output: 'FAIL 1\n',
        exitCode: 1,
        cancelled: false,
        truncated: false,
        excludeFromContext: false,
      },
    },
    {
      type: 'custom_message',
      id: 'mcm1',
      timestamp: '2026-01-01T10:00:04.000Z',
      customType: 'notice-y',
      content: [{ type: 'text', text: 'notice content' }],
      display: true,
    },
    {
      type: 'message',
      id: 'ma2',
      timestamp: '2026-01-01T10:00:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'recovered answer' }],
        stopReason: 'stop',
      },
    },
  ])
}

describe('read action（handleSessionRead 集成，真实 JSONL 形态）', () => {
  it('含 bashExecution 的真实 session 不再整文件崩：默认模式走通并输出纯对话', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'read', session: file } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    // bashExecution 在场（旧词表下该行抛 UnknownMessageRoleError → 整文件失败）
    expect(text).toContain('Read 2 items')
    expect(text).toContain('[mu1] user 10:00:00')
    expect(text).toContain('run the failing command')
    expect(text).toContain('[ma2] assistant 10:00:05')
    expect(text).toContain('recovered answer')
    // 工具轮默认滤掉
    expect(text).not.toContain('cmd failed')
    expect(text).not.toContain('pnpm test')
    // 默认模式尾部深挖提示
    expect(text).toContain('Tool calls / thinking omitted by default')
    expect(result.details).toMatchObject({ action: 'read', matchedCount: 2 })
  })

  it('types:["error"]：toolResult isError 命中，bashExecution/notice 不混入', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'read', session: file, types: ['error'] } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('[mt1] error 10:00:02')
    expect(text).toContain('tool=bash isError=true')
    // status=… 标注仅针对 assistant error（规格）；toolResult error 节首行是 tool=/isError 元信息
    expect(text).not.toContain('status=')
    expect(text).toContain('errors: 1 (0 omitted-recovered, 1 active)')
    expect(text).not.toContain('pnpm test')
    expect(text).not.toContain('notice content')
  })

  it('types:["bash"]：bashExecution 全文（command/exitCode/output）', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'read', session: file, types: ['bash'] } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('$ pnpm test')
    expect(text).toContain('exitCode=1')
    expect(text).toContain('FAIL 1')
  })

  it('fromId/toId 闭区间（完整 id 回传形态）', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      {
        action: 'read',
        session: file,
        fromId: 'mt1',
        toId: 'mcm1',
        types: ['notice', 'toolresult'],
      } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('range mt1→mcm1')
    expect(text).toContain('tool=bash isError=true')
    expect(text).toContain('customType=notice-y display=true')
    expect(result.details).toMatchObject({ action: 'read', matchedCount: 2 })
  })

  it('fromId > toId 与零命中 id 走统一错误通道（isError tool result 语义由 pi 外层承接）', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    await expect(
      handleSessionRead(
        { action: 'read', session: file, fromId: 'mcm1', toId: 'mu1' } as unknown as SessionReadParams,
        signals(dirname(file)),
      ),
    ).rejects.toThrow(/fromId（mcm1）在序列中位于 toId（mu1）之后/)
    await expect(
      handleSessionRead(
        { action: 'read', session: file, fromId: 'nope' } as unknown as SessionReadParams,
        signals(dirname(file)),
      ),
    ).rejects.toThrow(/无匹配[\s\S]*👉/)
  })
})

describe('read 无损外置（>200k 单条输出）', () => {
  it('超上限完整落盘：正文含路径 + 预览说明，文件内容 == 完整原文（无静默截断）', async () => {
    const big = 'A'.repeat(250_000)
    const file = writeJsonl('big.jsonl', [
      ...chainLines([
        { type: 'session', id: 'sess-big-1' },
        {
          type: 'message',
          id: 'bu1',
          timestamp: '2026-01-01T10:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'big' }] },
        },
        {
          type: 'message',
          id: 'ba1',
          timestamp: '2026-01-01T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: big }],
            stopReason: 'stop',
          },
        },
      ]),
    ])
    const result: ToolResult = await handleSessionRead(
      { action: 'read', session: file } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toMatch(/Output is \d+ chars > inline cap 200000\. Full content written losslessly to: (.+)\n/)
    expect(text).toContain('Preview below shows the first 200000 chars only (full content is in the file above; nothing is lost)')
    const outPath = (result.details as { outputFile?: string }).outputFile ?? ''
    tmpDirs.push(dirname(outPath))
    expect(outPath).toContain('session-read-')
    expect(outPath.endsWith('session-read-output.txt')).toBe(true)
    const fileContent = readFileSync(outPath, 'utf8')
    expect(fileContent).toContain(big) // 完整原文无损
    expect(fileContent.length).toBeGreaterThan(250_000)
    // details 只放轻量索引，不重复 200KB 正文
    expect(JSON.stringify(result.details).length).toBeLessThan(5000)
    // 正文预览是原文前缀
    expect(text).toContain('='.repeat(40))
  }, 30_000)

  it('未超上限时不落盘，正文直接内联', async () => {
    const file = writeJsonl('mixed.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'read', session: file } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    expect((result.details as { outputFile?: string }).outputFile).toBeUndefined()
    expect(result.content[0]?.text).toContain('recovered answer')
  })
})

describe('read summary 一行摘要', () => {
  it('schema types 枚举与 READ_KINDS 逐值逐序一致（双清单对拍）', () => {
    expect(schemaTypesEnum()).toEqual([...READ_KINDS])
  })

  it('常规：Read N items；外置：output to file 标注', () => {
    const params = { action: 'read', session: 'sess-mixed-1' } as unknown as SessionReadParams
    expect(buildSessionReadSummary(params, { content: [], details: { action: 'read', matchedCount: 42 } })).toBe(
      'Read 42 items',
    )
    expect(
      buildSessionReadSummary(params, {
        content: [],
        details: { action: 'read', matchedCount: 3, outputFile: '/tmp/x/session-read-output.txt' },
      }),
    ).toBe('Read 3 items · output to file')
    // withResultSummary 链路保留现有 details 字段并追加 summary
    const result = withResultSummary(params, { content: [], details: { action: 'read', matchedCount: 7 } })
    expect((result.details as Record<string, unknown>).summary).toBe('Read 7 items')
    expect((result.details as Record<string, unknown>).matchedCount).toBe(7)
  })
})

describe('expand/detail 输出完整 entry id（fromId/toId 抄写入口）', () => {
  it('expand 行含完整 entry id', async () => {
    const file = writeJsonl('turns.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'expand', session: file, turn: 'T000' } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('(mu1)')
    expect(text).toContain('(mb1)')
  })

  it('detail 段头含完整 entry id（toolResult 摘要态同样）', async () => {
    const file = writeJsonl('turns.jsonl', mixedSessionLines())
    const result: ToolResult = await handleSessionRead(
      { action: 'detail', session: file, turns: 'T000' } as unknown as SessionReadParams,
      signals(dirname(file)),
    )
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('message/user (mu1)')
    expect(text).toContain('toolResultSummary (mt1)')
    expect(text).not.toContain('message/user (mu1'.slice(0, 6) + '…') // 无省略号形态
  })
})
