// entry-filter.test.ts —— read action 筛选/渲染纯函数测试（纯内存 Entry[]，零 I/O）。
//
// 覆盖：默认纯对话模式（时间线顺序 + 滤噪音 + error/aborted 标注 + 完整 id 头行）、
// 显式 kind 提取（error 含 context_edit 恢复省略标注 / thinking / toolcall 参数全文
// 不截断 / toolresult / bash / notice / custom / compaction）、fromId/toId 闭区间
// （完整 id 与唯一前缀 / 单边 / 逆序报错 / 零命中 / 前缀多义列候选）、keyword 二次
// 过滤、allBranches 旁支视图。

import { describe, expect, it } from 'vitest'

import type { Entry } from '@zhushanwen/session-core'

import { renderReadBlocks, sequenceForView } from '../entry-filter.js'

/** specs 依序构造 parentId 链（首条 parentId=null=root header 形态）。 */
function chain(specs: Array<Record<string, unknown>>): Entry[] {
  let prev: string | null = null
  return specs.map((s) => {
    const e = { parentId: prev, ...s } as Entry
    prev = e.id
    return e
  })
}

/** 覆盖全部 kind 形态的线性时间线 fixture（leafPath = 全链）。 */
function baseEntries(): Entry[] {
  return chain([
    { type: 'session', id: 'root1' },
    {
      type: 'message',
      id: 'u1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
    },
    {
      type: 'message',
      id: 'a1',
      timestamp: '2026-01-01T10:00:05.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'answer one' },
          { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls -la' } },
        ],
        stopReason: 'toolUse',
      },
    },
    {
      type: 'message',
      id: 't1',
      timestamp: '2026-01-01T10:00:06.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'file1\nfile2' }],
        isError: false,
      },
    },
    {
      type: 'message',
      id: 'a2',
      timestamp: '2026-01-01T10:00:07.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'deep thought here' },
          { type: 'text', text: 'final answer' },
        ],
        stopReason: 'stop',
      },
    },
    {
      type: 'message',
      id: 'b1',
      timestamp: '2026-01-01T10:00:08.000Z',
      message: {
        role: 'bashExecution',
        command: 'echo hi',
        output: 'hi\n',
        exitCode: 0,
        cancelled: false,
        excludeFromContext: false,
      },
    },
    {
      type: 'custom_message',
      id: 'cm1',
      timestamp: '2026-01-01T10:00:09.000Z',
      customType: 'notice-x',
      content: [{ type: 'text', text: 'notice body' }],
      display: true,
      details: { k: 1 },
    },
    { type: 'custom', id: 'cu1', timestamp: '2026-01-01T10:00:10.000Z', customType: 'audit-x', data: { op: 'edit' } },
    { type: 'compaction', id: 'cp1', timestamp: '2026-01-01T10:00:11.000Z', summary: 'compacted summary text', tokensBefore: 12345 },
    {
      type: 'message',
      id: 'a3',
      timestamp: '2026-01-01T10:00:12.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial text' }],
        stopReason: 'error',
        errorMessage: 'boom connection reset',
        model: 'gpt-x',
      },
    },
    {
      type: 'message',
      id: 't2',
      timestamp: '2026-01-01T10:00:13.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc2',
        toolName: 'read',
        content: [{ type: 'text', text: 'tool failed badly' }],
        isError: true,
      },
    },
    { type: 'context_edit', id: 'ce1', timestamp: '2026-01-01T10:00:14.000Z', targetId: 'a4', replacement: null },
    {
      type: 'message',
      id: 'a4',
      timestamp: '2026-01-01T10:00:15.000Z',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'transient failure' },
    },
  ])
}

describe('read 默认模式（types 缺省 = 纯对话）', () => {
  const entries = baseEntries()
  const r = renderReadBlocks(entries, {})

  it('时间线顺序输出 user/assistant text 块，toolResult/bash/notice/custom/compaction 全部滤掉', () => {
    expect(r.blocks.map((b) => b.id)).toEqual(['u1', 'a1', 'a2', 'a3', 'a4'])
    expect(r.body).not.toContain('file1')
    expect(r.body).not.toContain('echo hi')
    expect(r.body).not.toContain('notice body')
    expect(r.body).not.toContain('compacted summary text')
    expect(r.body).not.toContain('deep thought')
  })

  it('每块头行带完整 entry id + kind + HH:MM:SS（id 不截断）', () => {
    expect(r.blocks[0]?.text.startsWith('[u1] user 10:00:00\n')).toBe(true)
    expect(r.blocks[1]?.text.startsWith('[a1] assistant 10:00:05\n')).toBe(true)
  })
  it('assistant 纯 toolCall 轮滤掉 text 外内容；thinking 块不进正文', () => {
    expect(r.blocks[1]?.text).toContain('answer one')
    expect(r.blocks[1]?.text).not.toContain('tc1')
    expect(r.blocks[2]?.text).toContain('final answer')
    expect(r.blocks[2]?.text).not.toContain('deep thought')
  })

  it('assistant stopReason=error 附 [error] 行 + errorMessage；aborted 附 [aborted] 行', () => {
    expect(r.blocks[3]?.text).toContain('partial text')
    expect(r.blocks[3]?.text).toContain('[error] boom connection reset')
    const aborted = renderReadBlocks(
      chain([
        { type: 'session', id: 'r' },
        {
          type: 'message',
          id: 'aa',
          timestamp: '2026-01-01T10:00:00.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'cut' }], stopReason: 'aborted' },
        },
      ]),
      {},
    )
    expect(aborted.blocks[0]?.text).toContain('[aborted]')
    expect(aborted.blocks[0]?.text).not.toContain('[error]')
  })

  it('纯 text 为空但有 error 的 assistant 仍产块（[error] 行）', () => {
    expect(r.blocks[4]?.text).toContain('[error] transient failure')
  })

  it('尾部统计：默认模式 matchedCount 与 errorStats', () => {
    expect(r.matchedCount).toBe(5)
    expect(r.errorStats).toEqual({ total: 0, omitted: 0 }) // 默认模式不产 error kind 块，不计数
  })
})

describe('read types:["error"]（含恢复省略标注）', () => {
  it('同时命中 assistant error 与 toolResult isError；context_edit(replacement=null) 标注 omitted vs active', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['error'] })
    // 时间线顺序：t2 在 a4 之前
    expect(r.blocks.map((b) => b.id)).toEqual(['a3', 't2', 'a4'])
    expect(r.blocks[0]?.text).toContain('status=active_error')
    expect(r.blocks[0]?.text).toContain('model=gpt-x')
    expect(r.blocks[0]?.text).toContain('boom connection reset')
    expect(r.blocks[1]?.text).toContain('tool=read isError=true')
    expect(r.blocks[1]?.text).toContain('tool failed badly')
    expect(r.blocks[2]?.text).toContain('status=omitted_recovered')
    expect(r.blocks[2]?.text).toContain('transient failure')
    expect(r.errorStats).toEqual({ total: 3, omitted: 1 })
  })

  it('replacement 非 null 的 context_edit 不算恢复省略', () => {
    const entries = chain([
      { type: 'session', id: 'r' },
      {
        type: 'message',
        id: 'ae',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x' },
      },
      { type: 'context_edit', id: 'ce', timestamp: '2026-01-01T10:00:01.000Z', targetId: 'ae', replacement: { content: 'fixed' } },
    ])
    const r = renderReadBlocks(entries, { types: ['error'] })
    expect(r.blocks[0]?.text).toContain('status=active_error')
    expect(r.blocks[0]?.text).not.toContain('omitted_recovered')
  })

  it('keyword 二次过滤（大小写不敏感）生效', () => {
    const entries = baseEntries()
    expect(renderReadBlocks(entries, { types: ['error'], keyword: 'BOOM' }).blocks.map((b) => b.id)).toEqual(['a3'])
    expect(renderReadBlocks(entries, { types: ['error'], keyword: 'nomatch-xyz' }).matchedCount).toBe(0)
  })
})

describe('read 显式单 kind 提取', () => {
  it('types:["assistant"] 与默认一致：text + error 标注，toolCall 归 toolcall', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['assistant'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['u1', 'a1', 'a2', 'a3', 'a4'].filter((id) => id.startsWith('a')))
  })

  it('types:["user"]：只取 text 块', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['user'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['u1'])
    expect(r.blocks[0]?.text).toContain('hello world')
  })

  it('types:["thinking"]：thinking 块全文', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['thinking'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['a2'])
    expect(r.blocks[0]?.text).toContain('deep thought here')
    expect(r.blocks[0]?.text).not.toContain('final answer')
  })

  it('types:["toolcall"]：工具名 + toolCall id + 参数 JSON 全文（不截断）', () => {
    const longCmd = 'x'.repeat(300)
    const entries = chain([
      { type: 'session', id: 'r' },
      {
        type: 'message',
        id: 'ac',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tcx', name: 'bash', arguments: { command: longCmd } }],
          stopReason: 'toolUse',
        },
      },
    ])
    const r = renderReadBlocks(entries, { types: ['toolcall'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['ac'])
    expect(r.blocks[0]?.text).toContain('tool bash · id=tcx')
    expect(r.blocks[0]?.text).toContain(`"command": "${longCmd}"`) // 300 字符参数完整出现
  })

  it('types:["toolresult"]：toolName + isError + 输出全文 + image 占位', () => {
    const entries = chain([
      { type: 'session', id: 'r' },
      {
        type: 'message',
        id: 'tr',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tc',
          toolName: 'see',
          content: [
            { type: 'text', text: 'some text result' },
            { type: 'image', data: 'AAA' },
          ],
          isError: false,
        },
      },
    ])
    const r = renderReadBlocks(entries, { types: ['toolresult'] })
    expect(r.blocks[0]?.text).toContain('tool=see isError=false')
    expect(r.blocks[0]?.text).toContain('some text result')
    expect(r.blocks[0]?.text).toContain('[image ×1]')
  })

  it('types:["bash"]：command/exitCode/output 全文 + cancelled / excluded 标注', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['bash'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['b1'])
    expect(r.blocks[0]?.text).toContain('$ echo hi')
    expect(r.blocks[0]?.text).toContain('exitCode=0')
    expect(r.blocks[0]?.text).toContain('hi')
    const flagged = renderReadBlocks(
      chain([
        { type: 'session', id: 'r' },
        {
          type: 'message',
          id: 'bf',
          timestamp: '2026-01-01T10:00:00.000Z',
          message: {
            role: 'bashExecution',
            command: 'make test',
            output: null,
            exitCode: null,
            cancelled: true,
            excludeFromContext: true,
          },
        },
      ]),
      { types: ['bash'] },
    )
    expect(flagged.blocks[0]?.text).toContain('exitCode=null')
    expect(flagged.blocks[0]?.text).toContain('(no output)')
    expect(flagged.blocks[0]?.text).toContain('[cancelled]')
    expect(flagged.blocks[0]?.text).toContain('[excluded-from-context]')
  })

  it('types:["notice"]：customType + display + 顶层 content + details JSON', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['notice'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['cm1'])
    expect(r.blocks[0]?.text).toContain('customType=notice-x display=true')
    expect(r.blocks[0]?.text).toContain('notice body')
    expect(r.blocks[0]?.text).toContain('"k": 1')
  })

  it('types:["custom"]：customType + data JSON 全文', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['custom'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['cu1'])
    expect(r.blocks[0]?.text).toContain('customType=audit-x')
    expect(r.blocks[0]?.text).toContain('"op": "edit"')
  })

  it('types:["compaction"]：summary + tokensBefore', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['compaction'] })
    expect(r.blocks.map((b) => b.id)).toEqual(['cp1'])
    expect(r.blocks[0]?.text).toContain('tokensBefore=12345')
    expect(r.blocks[0]?.text).toContain('compacted summary text')
  })

  it('多 kind 合并单块：types:["assistant","error"] 时 error assistant 一个块两节', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['assistant', 'error'] })
    const a3 = r.blocks.find((b) => b.id === 'a3')
    expect(a3?.kinds).toEqual(['assistant', 'error'])
    expect(a3?.text).toContain('partial text') // assistant 节
    expect(a3?.text).toContain('boom connection reset') // error 节
    // a1 只有 assistant 节（无 error）
    const a1 = r.blocks.find((b) => b.id === 'a1')
    expect(a1?.kinds).toEqual(['assistant'])
  })

  it('词表外 types 值静默忽略不回退默认对话（防御非 schema 校验调用形态）', () => {
    const r = renderReadBlocks(baseEntries(), { types: ['bogus-kind'] as unknown as ('user' | 'assistant')[] })
    expect(r.matchedCount).toBe(0)
    const mixed = renderReadBlocks(baseEntries(), {
      types: ['bogus-kind', 'error'] as unknown as 'error'[],
    })
    expect(mixed.blocks.every((b) => b.kinds.includes('error'))).toBe(true)
    expect(mixed.matchedCount).toBeGreaterThan(0)
  })
})

describe('read fromId/toId 区间', () => {
  it('闭区间含两端；只给 fromId 到尾、只给 toId 从头', () => {
    const entries = baseEntries()
    expect(
      renderReadBlocks(entries, { fromId: 'a2', toId: 'a3', types: ['assistant'] }).blocks.map((b) => b.id),
    ).toEqual(['a2', 'a3'])
    expect(renderReadBlocks(entries, { fromId: 'u1', types: ['user'] }).blocks.map((b) => b.id)).toEqual(['u1'])
    expect(renderReadBlocks(entries, { toId: 'u1', types: ['user'] }).blocks.map((b) => b.id)).toEqual(['u1'])
    expect(renderReadBlocks(entries, { fromId: 'u1', types: ['assistant'] }).blocks.map((b) => b.id)).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
    ])
  })

  it('唯一前缀可定位；range 元数据回填完整 id', () => {
    const r = renderReadBlocks(baseEntries(), { fromId: 'a2', toId: 'a3', types: ['assistant'] })
    // 主链序列全长 13（root1 起）：a2 索引 4、a3 索引 9（中间隔 toolResult/bash/notice/custom/compaction）
    expect(r.range).toEqual({ start: 4, end: 9, startId: 'a2', endId: 'a3' })
  })

  it('fromId 位于 toId 之后：报错带两侧 id 与 👉（不静默给空）', () => {
    expect(() => renderReadBlocks(baseEntries(), { fromId: 'a4', toId: 'a1' })).toThrow(
      /fromId（a4）在序列中位于 toId（a1）之后/,
    )
  })

  it('id 零命中：报错带序列示例 id + 👉', () => {
    expect(() => renderReadBlocks(baseEntries(), { fromId: 'zzz-not-there' })).toThrow(
      /fromId "zzz-not-there" 在该 session 的读取序列中无匹配/,
    )
    try {
      renderReadBlocks(baseEntries(), { fromId: 'zzz-not-there' })
    } catch (e) {
      const msg = (e as Error).message
      expect(msg).toContain('👉')
      expect(msg).toContain('root1') // 序列首条示例 id
    }
  })

  it('前缀多义：报错列候选完整 id（克制列出 + 总数）', () => {
    const entries = chain([
      { type: 'session', id: 'r' },
      ...Array.from({ length: 25 }, (_, i) => ({
        type: 'custom',
        id: `pfx${String(i).padStart(2, '0')}`,
        timestamp: '2026-01-01T10:00:00.000Z',
        customType: 'x',
        data: i,
      })),
    ])
    try {
      renderReadBlocks(entries, { fromId: 'pfx' })
      expect.unreachable('should throw')
    } catch (e) {
      const msg = (e as Error).message
      expect(msg).toContain('前缀不唯一（25 个候选）')
      expect(msg).toContain('pfx00')
      expect(msg).toContain('等共 25 个') // 只列前 20，报总数
    }
  })

  it('空序列：matchedCount 0，不抛错', () => {
    const r = renderReadBlocks([], {})
    expect(r.matchedCount).toBe(0)
    expect(r.range).toBeUndefined()
  })
})

describe('read allBranches 视图', () => {
  function branchedEntries(): Entry[] {
    const root = { type: 'session', id: 'root', parentId: null } as unknown as Entry
    const u1 = {
      type: 'message',
      id: 'u1',
      parentId: 'root',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'q' }] },
    } as unknown as Entry
    // 旁支 entry 排在文件顺序中部：主链 leaf = a1（文件末条），side1 归旁支
    const side = {
      type: 'message',
      id: 'side1',
      parentId: 'u1',
      timestamp: '2026-01-01T10:00:02.000Z',
      message: {
        role: 'bashExecution',
        command: 'echo side',
        output: 'side',
        exitCode: 0,
      },
    } as unknown as Entry
    const a1 = {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-01-01T10:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'main line' }], stopReason: 'stop' },
    } as unknown as Entry
    return [root, u1, side, a1]
  }

  it('默认主链视图不含旁支 entry；allBranches 按文件顺序全量含旁支', () => {
    const entries = branchedEntries()
    expect(sequenceForView(entries).map((e) => e.id)).toEqual(['root', 'u1', 'a1'])
    expect(sequenceForView(entries, true).map((e) => e.id)).toEqual(['root', 'u1', 'side1', 'a1'])
    expect(renderReadBlocks(entries, { types: ['bash'] }).matchedCount).toBe(0)
    expect(renderReadBlocks(entries, { types: ['bash'], allBranches: true }).blocks.map((b) => b.id)).toEqual(['side1'])
  })
})
