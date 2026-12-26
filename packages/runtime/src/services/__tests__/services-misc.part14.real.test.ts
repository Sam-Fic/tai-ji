/**
 * services-misc 合并目标 part 14（gated 真实进程层，源：test/mcp-codemode-bundle.test.ts 的
 * FsExecutor.listDir withSize / handoff-formatter / workspace-message-handler 节）。
 *
 * 机械合并产物（P5 落盘，bucket B40 part 14）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FsExecutor } from '../../infra/fs-executor.js'
import { wrapWithXmlTag } from '../handoff-formatter.js'
import type { NonSharedBuffer } from 'node:buffer'
import { Stats, type Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'

// ======================================================================
// ← test/fs-executor-listdir.test.ts（vi.mock / helper）
// ======================================================================
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readdir: vi.fn(),
  stat: vi.fn(),
  readFile: vi.fn(), }
})

const readdirMock = vi.mocked(readdir)


const statMock = vi.mocked(stat)


/**
 * Dirent 鸭子形状 mock（FsExecutor 只用 name/isDirectory/isSymbolicLink）。
 * as unknown as Dirent<NonSharedBuffer>：mock 形状缺 Dirent 其余方法（isFile/isBlockDevice
 * 等），类型断言到 readdir({ withFileTypes:true }) 的精确返回元素类型——运行时只消费
 * 上述三个成员，行为与真 Dirent 等价。
 */
function dirent(name: string, type: 'dir' | 'file', symlink = false): Dirent<NonSharedBuffer> {
  return {
    name,
    isDirectory: () => type === 'dir',
    isSymbolicLink: () => symlink,
  } as unknown as Dirent<NonSharedBuffer>
}


/** stat 结果鸭子形状（FsExecutor 只用 size）。 */
function statResult(size: number): Stats {
  return { size } as unknown as Stats
}
// ======================================================================
// ← test/handoff-formatter.test.ts（helper）
// ======================================================================

const ACTION_SUFFIX =
  'Immediately execute the next incomplete item in the document. If you encounter a blocker or blocked item, stop and ask me. After completing each step, proceed to the next one.'
// ======================================================================
// ← FsExecutor.listDir withSize 参数化（wrapper 在 part 13）
// ======================================================================

describe('test-extra2 > fs-executor-listdir', () => {
describe('FsExecutor.listDir withSize 参数化 (D7-3)', () => {
beforeEach(() => {
  vi.clearAllMocks()
  // 坏 symlink 跳过路径有 console.warn，压掉保持测试输出干净
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
  it('默认（无 opts）：file entry 逐个 stat 取 size，dir entry 不 stat（现状行为不变）', async () => {
    readdirMock.mockResolvedValue([dirent('a.txt', 'file'), dirent('src', 'dir'), dirent('b.md', 'file')])
    statMock.mockResolvedValue(statResult(42))

    const entries = await new FsExecutor().listDir('/repo')

    expect(entries).toEqual([
      { name: 'a.txt', type: 'file', size: 42 },
      { name: 'src', type: 'dir' },
      { name: 'b.md', type: 'file', size: 42 },
    ])
    expect(statMock).toHaveBeenCalledTimes(2)
    expect(statMock).toHaveBeenCalledWith('/repo/a.txt')
    expect(statMock).toHaveBeenCalledWith('/repo/b.md')
  })

  it('withSize=false：非 symlink 的 file entry 免 stat（零 stat 调用），size 缺省', async () => {
    readdirMock.mockResolvedValue([dirent('a.txt', 'file'), dirent('src', 'dir'), dirent('b.md', 'file')])

    const entries = await new FsExecutor().listDir('/repo', { withSize: false })

    expect(entries).toEqual([
      { name: 'a.txt', type: 'file' },
      { name: 'src', type: 'dir' },
      { name: 'b.md', type: 'file' },
    ])
    expect(statMock).not.toHaveBeenCalled()
  })

  it('withSize=false：symlink entry 仍 stat——好 symlink 收录（带 size），坏 symlink（ELOOP）跳过', async () => {
    readdirMock.mockResolvedValue([
      dirent('good.lnk', 'file', true),
      dirent('bad.lnk', 'file', true),
      dirent('plain.txt', 'file', false),
    ])
    statMock.mockImplementation(async (p) => {
      if (String(p).endsWith('bad.lnk')) {
        throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
      }
      return statResult(7)
    })

    const entries = await new FsExecutor().listDir('/repo', { withSize: false })

    // bad.lnk 被跳过——与 withSize=true 的坏 symlink 跳过语义严格一致（结果集成员不变）
    expect(entries).toEqual([
      { name: 'good.lnk', type: 'file', size: 7 },
      { name: 'plain.txt', type: 'file' },
    ])
    // 仅两个 symlink entry 触发 stat（plain.txt 免）
    expect(statMock).toHaveBeenCalledTimes(2)
    expect(statMock).toHaveBeenCalledWith('/repo/good.lnk')
    expect(statMock).toHaveBeenCalledWith('/repo/bad.lnk')
  })

  it('withSize=true 显式：与默认一致（file entry 带 size）', async () => {
    readdirMock.mockResolvedValue([dirent('a.txt', 'file')])
    statMock.mockResolvedValue(statResult(9))

    const entries = await new FsExecutor().listDir('/repo', { withSize: true })

    expect(entries).toEqual([{ name: 'a.txt', type: 'file', size: 9 }])
    expect(statMock).toHaveBeenCalledTimes(1)
  })
})
})
// ======================================================================
// ← handoff-formatter 节
// ======================================================================

describe('test-extra2', () => {
describe('handoff-formatter', () => {
describe('wrapWithXmlTag (TC1/TC2 纯函数)', () => {
  it('TC1 基本包装：含 handoff_document 开标签 + doc + 结束标签 + action 后缀', () => {
    const doc = '# 交接文档\n\n- 任务A\n- 任务B'
    const out = wrapWithXmlTag(doc, 'src')

    // 开标签含 source + created 属性
    expect(out.startsWith('<handoff_document source="src" created="')).toBe(true)
    // doc 原样嵌入（标签行后紧跟 doc）
    expect(out).toContain(`>\n${doc}\n</handoff_document>`)
    // action 后缀在结束标签之后（空行分隔）
    expect(out.endsWith(`</handoff_document>\n\n${ACTION_SUFFIX}`)).toBe(true)
  })

  it('TC1 filePath undefined 时不出现 file 属性', () => {
    const out = wrapWithXmlTag('doc', 'src')
    // 仅 source + created 两个属性，无 file
    expect(out).toMatch(/^<handoff_document source="src" created="[^"]+">/)
    expect(out).not.toContain(' file=')
  })

  it('TC1 filePath 非空时含 file="..."', () => {
    const out = wrapWithXmlTag('doc', 'src', '/path/to/doc.jsonl')
    // 开标签含 file 属性，位置在 created 之后
    expect(out).toMatch(
      /^<handoff_document source="src" created="[^"]+" file="\/path\/to\/doc\.jsonl">/,
    )
  })

  it('TC2 created 是有效 ISO8601（new Date 解析不为 NaN）', () => {
    const out = wrapWithXmlTag('doc', 'src')
    const match = out.match(/created="([^"]+)"/)
    expect(match).not.toBeNull()
    const created = match![1]
    expect(Number.isNaN(new Date(created).getTime())).toBe(false)
  })

  it('TC2 source 含特殊字符 " & < > 时被转义', () => {
    // escapeXmlAttr：& → &amp; (先)，" → &quot;，< → &lt;，> → &gt;
    const out = wrapWithXmlTag('doc', 'a"b&c<d>e')
    // source 属性整体应为 source="a&quot;b&amp;c&lt;d&gt;e"
    expect(out).toContain('source="a&quot;b&amp;c&lt;d&gt;e"')
    // 原始特殊字符不应在属性值里出现（& 已变成 &amp;，等）
    expect(out).not.toContain('source="a"b&c<d>e"')
  })

  it('TC2 filePath 含特殊字符时也被转义', () => {
    const out = wrapWithXmlTag('doc', 'src', 'pa&th"with<spec>ials')
    expect(out).toContain('file="pa&amp;th&quot;with&lt;spec&gt;ials"')
  })

  it('SUGGESTION 2：source 含换行 \\n \\r 时被转义为 &#10; &#13;（防破坏 xml 属性边界）', () => {
    // session label 含换行时，不转义会让属性值跨行（属性引号边界被切断），且 xml parser
    // 规范化属性 CR/CRLF/LF → LF 致 round-trip 不可逆。
    const out = wrapWithXmlTag('doc', 'multi\nline\rlabel')
    // source 属性应含 &#10;（\n）和 &#13;（\r），原换行不应在属性值里出现
    expect(out).toContain('source="multi&#10;line&#13;label"')
    // 原始换行不应出现在开标签里
    const openTag = out.slice(0, out.indexOf('>'))
    expect(openTag).not.toContain('\n')
    expect(openTag).not.toContain('\r')
  })

  it('SUGGESTION 2：filePath 含换行时也被转义', () => {
    const out = wrapWithXmlTag('doc', 'src', 'path/with\nnewline')
    expect(out).toContain('file="path/with&#10;newline"')
    const openTag = out.slice(0, out.indexOf('>'))
    expect(openTag).not.toContain('\n')
  })

  it('TC2 action 后缀文案精确匹配', () => {
    const out = wrapWithXmlTag('doc', 'src')
    expect(out.endsWith(ACTION_SUFFIX)).toBe(true)
    // 后缀完整文案逐字校验（防止后续改动静默漂移）
    expect(out).toContain(ACTION_SUFFIX)
  })
})
})
})
