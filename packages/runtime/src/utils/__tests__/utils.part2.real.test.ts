/**
 * utils 纯函数单测合并目标（part 2）。
 *
 * 机械合并产物（P5 落盘，bucket B61 part 2）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { describe, expect, it } from 'vitest'
import { extractDescription, extractFrontmatter } from '../frontmatter.js'

// ======================================================================
// ← test/frontmatter.test.ts
// ======================================================================

describe('npm-skill-bundle', () => {
describe('frontmatter', () => {
describe('extractFrontmatter', () => {
  it('标准首尾 --- 分割 frontmatter 与正文', () => {
    const content = ['---', 'name: x', '---', 'body line'].join('\n')
    expect(extractFrontmatter(content)).toEqual({
      frontmatter: 'name: x',
      body: 'body line',
      bodyStartLine: 3,
    })
  })

  it('首行非 --- 时整体当正文（无 frontmatter）', () => {
    const content = 'just a title\n# heading'
    const parts = extractFrontmatter(content)
    expect(parts.frontmatter).toBe('')
    expect(parts.body).toBe(content)
    expect(parts.bodyStartLine).toBe(0)
  })

  it('只有开头 --- 无结束时，首个 --- 之后内容都算 frontmatter（容错；body 退化为全文）', () => {
    const content = ['---', 'name: x', 'description: y'].join('\n')
    const parts = extractFrontmatter(content)
    expect(parts.frontmatter).toBe('name: x\ndescription: y')
    // 无结束时 frontmatterEnd 保持 0，body = slice(0) = 全文（含开头 ---）
    expect(parts.body).toBe(content)
    expect(parts.bodyStartLine).toBe(0)
  })

  it('frontmatter 含空行（空行被收集进 frontmatter）', () => {
    const content = ['---', 'name: x', '', 'tools: a', '---', 'body'].join('\n')
    const parts = extractFrontmatter(content)
    expect(parts.frontmatter).toBe('name: x\n\ntools: a')
    expect(parts.body).toBe('body')
    expect(parts.bodyStartLine).toBe(5)
  })
})
describe('extractDescription', () => {
  it('单行裸值', () => {
    expect(extractDescription('description: 一个 agent')).toBe('一个 agent')
  })

  it('多行 >- 折叠块：trim 后空格连接', () => {
    const fm = ['description: >-', '  第一行', '  第二行', 'name: x'].join('\n')
    expect(extractDescription(fm)).toBe('第一行 第二行')
  })

  it('多行 |- 字面块：同样 trim 后空格连接（与 > 一致，不保留换行）', () => {
    const fm = ['description: |-', '  literal', '  text'].join('\n')
    expect(extractDescription(fm)).toBe('literal text')
  })

  it('chomping indicator +（保留尾部换行）仍按 trim 空格连接', () => {
    const fm = ['description: >+', '  a', '  b'].join('\n')
    expect(extractDescription(fm)).toBe('a b')
  })

  it('单行 description: > 文本（同行内容）', () => {
    expect(extractDescription('description: > 同行文本')).toBe('同行文本')
  })

  it('无 description 字段返回空串', () => {
    expect(extractDescription('name: x\ntools: a')).toBe('')
  })

  it('块结束后回到顶层键即截断（不吞下一个键值）', () => {
    const fm = ['description: >-', '  block line', 'name: keep-me'].join('\n')
    expect(extractDescription(fm)).toBe('block line')
  })
})
})
})
