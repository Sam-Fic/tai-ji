// parse-first-line-bundle.test.ts —— session-core 集成池合并产物（integration-merge batch-small-b）。
// 共同被测业务模块：jsonl session 文件解析（parse.ts）与首行读取（first-line.ts），
// 同域轻图（包仅 7 个 src 文件，共享 session-core 模块底座）。mock 相容：parse 段零 mock；
// first-line 段的 node:fs/promises 透传型失败注入 mock（failNext 默认 false，其余透传 actual）
// 保持文件级——parse 段经 readFile 的真实 fs 读取不受拦截。顶层正文按来源文件 describe
// 纯前缀分节，it 层名零改动；两段的 tmpdir helper 收进各自 describe（原文件级 afterEach
// 钩子体逐字未动，逐用例钩子覆盖面不变）。
//
// 来源：
//   - src/__tests__/parse.test.ts（11 用例，skip 0）
//   - src/__tests__/first-line.test.ts（7 用例，skip 0）

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseSessionContent, parseSessionFile, UnknownMessageRoleError } from '../parse.js'
import { readFirstJsonlLine, readFirstJsonlLineSync } from '../first-line.js'
import { SESSION_MESSAGE_ROLES } from '../types.js'

// close 失败注入开关（vi.hoisted：vi.mock 工厂提升后仍可引用）。形态对齐
// runtime import-service.test.ts 的 copyFile 失败注入——单次翻转，其余透传 actual。
const closeFailureState = vi.hoisted(() => ({ failNext: false }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args)
      if (!closeFailureState.failNext) return fh
      closeFailureState.failNext = false
      // 包装句柄：read 委托真实句柄，close 先真实关闭（防 fd 泄漏）再抛错（EBADF 形态）
      const failingClose = {
        read: fh.read.bind(fh),
        close: async () => {
          await fh.close()
          throw new Error('EBADF: bad file descriptor, close')
        },
      } as unknown as FileHandle
      return failingClose
    },
  }
})

// ======== 来源：parse.test.ts ========

describe('parseSessionContent', () => {
  it('解析合法 JSONL：message/custom/session 各 type 产出 canonical Entry', () => {
    const content = [
      JSON.stringify({ type: 'session', id: 'sess-1', cwd: '/tmp/proj', timestamp: '2026-09-20T12:00:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: '00000001',
        parentId: null,
        timestamp: '2026-09-20T12:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: '00000002',
        parentId: '00000001',
        message: { role: 'toolResult', content: [{ type: 'text', text: 'ok' }], toolName: 'bash', toolCallId: 'tc-1' },
      }),
      JSON.stringify({ type: 'custom', id: '00000003', parentId: '00000002', customType: 'subagent-record', data: { id: 'sa-1' } }),
      JSON.stringify({ type: 'compaction', id: '00000004', parentId: '00000003', summary: { firstKeptEntryId: '00000001' } }),
    ].join('\n')

    const result = parseSessionContent(content)

    expect(result.entries).toHaveLength(5)
    expect(result.skippedLines).toBe(0)
    expect(result.totalBytes).toBe(Buffer.byteLength(content, 'utf8'))

    expect(result.entries[0]).toMatchObject({ type: 'session', id: 'sess-1', cwd: '/tmp/proj' })
    expect(result.entries[1]?.message).toEqual({ role: 'user', content: [{ type: 'text', text: 'hello' }] })
    expect(result.entries[2]?.message).toMatchObject({ role: 'toolResult', toolName: 'bash', toolCallId: 'tc-1' })
    expect(result.entries[3]).toMatchObject({ type: 'custom', customType: 'subagent-record', data: { id: 'sa-1' } })
    expect(result.entries[4]).toMatchObject({ type: 'compaction' })
  })

  it('缺 type 或 id 的行、非法 JSON 行计 skippedLines 丢弃不占位', () => {
    const content = [
      JSON.stringify({ type: 'message', id: 'a', message: { role: 'user', content: 'x' } }),
      '{broken json',
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'no id' } }),
      JSON.stringify({ id: 'no type' }),
      JSON.stringify({ type: 'message', id: 'b', message: { role: 'user', content: 'y' } }),
    ].join('\n')

    const result = parseSessionContent(content)

    expect(result.entries.map((e) => e.id)).toEqual(['a', 'b'])
    expect(result.skippedLines).toBe(3)
  })

  it('非法 message role → 整文件解析抛 UnknownMessageRoleError（fail-fast，不静默丢内容）', () => {
    const content = [
      JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'ok' } }),
      JSON.stringify({ type: 'message', id: 'b', parentId: 'a', message: { role: 'bot', content: 'x' } }),
    ].join('\n')

    let caught: unknown
    try {
      parseSessionContent(content)
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(UnknownMessageRoleError)
    const err = caught as UnknownMessageRoleError
    expect(err.line).toBe(2)
    expect(err.role).toBe('bot')
    // 错误消息三要素：行号定位、非法值、恢复动作提示（升级 taiji / 修复该行）
    expect(err.message).toContain('第 2 行')
    expect(err.message).toContain('"bot"')
    expect(err.message).toContain(SESSION_MESSAGE_ROLES.join('/'))
    expect(err.message).toContain('升级 taiji')
  })

  it('message 存在但缺失 role 同样抛 UnknownMessageRoleError（role 原值 undefined）', () => {
    const content = JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { content: 'x' } })

    let caught: unknown
    try {
      parseSessionContent(content)
    } catch (e) {
      caught = e
    }

    expect(caught).toBeInstanceOf(UnknownMessageRoleError)
    const err = caught as UnknownMessageRoleError
    expect(err.line).toBe(1)
    expect(err.role).toBeUndefined()
  })

  it('合法 role 词表四值（user/assistant/toolResult/system）照常解析出 message', () => {
    const content = SESSION_MESSAGE_ROLES.map((role, i) =>
      JSON.stringify({ type: 'message', id: `m${i}`, parentId: null, message: { role, content: 'x' } }),
    ).join('\n')

    const result = parseSessionContent(content)

    expect(result.entries.map((e) => e.message?.role)).toEqual([...SESSION_MESSAGE_ROLES])
    expect(result.skippedLines).toBe(0)
  })

  it('message 字段缺省（无 message 键）的行照常产出 entry', () => {
    const result = parseSessionContent(
      JSON.stringify({ type: 'message', id: 'a', parentId: null }),
    )
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.message).toBeUndefined()
    expect(result.skippedLines).toBe(0)
  })

  it('system role 放行（pi 1.0 四值词表，D9①——旧三值时代该形态 message 静默丢失）', () => {
    const result = parseSessionContent(
      JSON.stringify({ type: 'message', id: 'a', message: { role: 'system', content: 'x' } }),
    )
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.message).toEqual({ role: 'system', content: 'x' })
    expect(result.skippedLines).toBe(0)
  })

  it('末行半行与中间坏行同计 skippedLines（坏行统计不区分行位置）', () => {
    const partial = `${JSON.stringify({ type: 'message', id: 'a', parentId: null })}\n{"type":"mess`
    const result = parseSessionContent(partial)

    expect(result.entries).toHaveLength(1)
    expect(result.skippedLines).toBe(1)

    const midBroken = `{"type":"mess\n${JSON.stringify({ type: 'message', id: 'a', parentId: null })}\n`
    const result2 = parseSessionContent(midBroken)

    expect(result2.entries).toHaveLength(1)
    expect(result2.skippedLines).toBe(1)
  })

  it('trailing newline 与中间空行不计 skipped', () => {
    const content = [
      JSON.stringify({ type: 'message', id: 'a', parentId: null }),
      '',
      JSON.stringify({ type: 'message', id: 'b', parentId: 'a' }),
      '',
      '',
    ].join('\n')

    const result = parseSessionContent(content)

    expect(result.entries).toHaveLength(2)
    expect(result.skippedLines).toBe(0)
  })

  it('空文本产出空 ParseResult', () => {
    expect(parseSessionContent('')).toEqual({ entries: [], skippedLines: 0, totalBytes: 0 })
  })
})

describe('parseSessionFile', () => {
  function makeTmpDir(): string {
    return mkdtempSync(join(tmpdir(), 'session-core-parse-'))
  }

  it('读取磁盘 fixture 与 parseSessionContent 结果一致；文件不存在抛原生 ENOENT', async () => {
    const dir = makeTmpDir()
    try {
      const file = join(dir, '2026-09-20T12-00-00-000Z_sess-abc.jsonl')
      const line = { type: 'session', id: 'sess-abc', cwd: '/tmp/proj', timestamp: '2026-09-20T12:00:00.000Z' }
      writeFileSync(file, `${JSON.stringify(line)}\n`, 'utf8')

      const result = await parseSessionFile(file)

      expect(result.entries).toEqual([expect.objectContaining({ type: 'session', id: 'sess-abc' })])
      expect(result.skippedLines).toBe(0)

      await expect(parseSessionFile(join(dir, 'missing.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })

      // 非法 role 文件同样 fail-fast（parseSessionContent 的文件版透传解析错误）
      const badRoleFile = join(dir, 'bad-role.jsonl')
      writeFileSync(
        badRoleFile,
        `${JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { role: 'bot', content: 'x' } })}\n`,
        'utf8',
      )
      await expect(parseSessionFile(badRoleFile)).rejects.toBeInstanceOf(UnknownMessageRoleError)
      await expect(parseSessionFile(badRoleFile)).rejects.toMatchObject({ line: 1, role: 'bot' })
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======== 来源：first-line.test.ts ========

describe('readFirstJsonlLine（sync + async 双形态）', () => {
  const dirs: string[] = []

  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'session-core-first-line-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    closeFailureState.failNext = false
    while (dirs.length > 0) {
      rmSync(dirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  /** 双形态同步断言：同一 fixture 下 sync 与 async 结果必须一致。 */
  async function expectBothForms(file: string, expected: string | undefined): Promise<void> {
    expect(readFirstJsonlLineSync(file)).toBe(expected)
    await expect(readFirstJsonlLine(file)).resolves.toBe(expected)
  }

  it('LF 结尾首行：只返回第一行原文', async () => {
    const dir = makeTmpDir()
    const file = join(dir, 'a.jsonl')
    writeFileSync(file, '{"type":"session","id":"s1"}\n{"type":"message"}\n', 'utf8')

    await expectBothForms(file, '{"type":"session","id":"s1"}')
  })

  it('CRLF 结尾首行：剥行尾 \\r', async () => {
    const dir = makeTmpDir()
    const file = join(dir, 'crlf.jsonl')
    writeFileSync(file, '{"type":"session","id":"s1"}\r\n{"type":"message"}\n', 'utf8')

    await expectBothForms(file, '{"type":"session","id":"s1"}')
  })

  it('空文件返回 undefined；纯空白首行（空格/CR/LF）返回 undefined', async () => {
    const dir = makeTmpDir()
    const empty = join(dir, 'empty.jsonl')
    writeFileSync(empty, '', 'utf8')
    const blank = join(dir, 'blank.jsonl')
    writeFileSync(blank, '   \r\n', 'utf8')

    await expectBothForms(empty, undefined)
    await expectBothForms(blank, undefined)
  })

  it('无换行单行文件：整文件即首行', async () => {
    const dir = makeTmpDir()
    const file = join(dir, 'single.jsonl')
    writeFileSync(file, '{"type":"session","id":"only"}', 'utf8')

    await expectBothForms(file, '{"type":"session","id":"only"}')
  })

  it('超长首行（>8KB 跨块续读）完整返回，首行后内容不混入', async () => {
    const dir = makeTmpDir()
    const file = join(dir, 'long.jsonl')
    // 首行 ~20KB（跨 3 个 8KB 块），内嵌 CJK 保证跨块多字节字符不解码拆字
    const longHeader = JSON.stringify({ type: 'session', id: 's1', cwd: '/tmp/中文路径-' + 'x'.repeat(20480) })
    writeFileSync(file, `${longHeader}\n{"type":"message","id":"second"}\n`, 'utf8')

    await expectBothForms(file, longHeader)
  })

  it('文件不存在：sync 抛原生错误、async rejects（ENOENT 分类不伪装）', async () => {
    const dir = makeTmpDir()
    const missing = join(dir, 'missing.jsonl')

    expect(() => readFirstJsonlLineSync(missing)).toThrowError()
    await expect(readFirstJsonlLine(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('async 形态 close 失败不掩成功读取（finally 吞 close 错误，对齐 sync best-effort 语义）', async () => {
    const dir = makeTmpDir()
    const file = join(dir, 'close-fail.jsonl')
    writeFileSync(file, '{"type":"session","id":"s1"}\n{"type":"message"}\n', 'utf8')

    closeFailureState.failNext = true
    await expect(readFirstJsonlLine(file)).resolves.toBe('{"type":"session","id":"s1"}')
  })
})
