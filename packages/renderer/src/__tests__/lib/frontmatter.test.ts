/**
 * frontmatter 解析单测（drawer-restyle F16/E7 / P2-1 + P2-2）：
 * - UTF-8 BOM 先剥再解析（否则 `^---` 不命中，YAML 泄漏进正文）；
 * - 仅当 `---` 块内首内容行像 YAML 键值时才认定为 frontmatter（Markdown 分隔线不吞正文）；
 * - 合法 frontmatter（引号 / 列表 / 缩进续行 / CRLF）不回归。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/lib/frontmatter.test.ts
 */
import { describe, it, expect } from 'vitest'
import { parseFrontmatter } from '@/lib/frontmatter'

describe('parseFrontmatter', () => {
  it('BOM 前缀：frontmatter 正常解析且 YAML 不泄漏进正文', () => {
    const r = parseFrontmatter('\uFEFF---\nname: x\n---\n# Body')
    expect(r.frontmatter).toBe('---\nname: x\n---\n')
    expect(r.body).toBe('# Body')
    expect(r.entries).toEqual([{ key: 'name', value: 'x' }])
  })

  it('无 frontmatter 且带 BOM：剥 BOM 后原样返回正文', () => {
    const r = parseFrontmatter('\uFEFF# Title\n\nbody')
    expect(r.frontmatter).toBeNull()
    expect(r.body).toBe('# Title\n\nbody')
    expect(r.entries).toEqual([])
  })

  it('Markdown 分隔线（---\\n\\n正文\\n---）不当作 frontmatter 吞正文', () => {
    const content = '---\n\nUser visible paragraph\n\n---\n\ntail paragraph'
    const r = parseFrontmatter(content)
    expect(r.frontmatter).toBeNull()
    expect(r.body).toBe(content)
    expect(r.body).toContain('User visible paragraph')
    expect(r.entries).toEqual([])
  })

  it('合法 frontmatter：引号剥除 / 列表项 / 缩进续行', () => {
    const longDesc = 'long line'
    const content = [
      '---',
      'name: "demo"',
      'tags:',
      '  - one',
      "  - 'two'",
      `description: ${longDesc}`,
      '  second line',
      '---',
      'body text',
    ].join('\n')
    const r = parseFrontmatter(content)
    expect(r.frontmatter).not.toBeNull()
    expect(r.body).toBe('body text')
    expect(r.entries).toEqual([
      { key: 'name', value: 'demo' },
      { key: 'tags', value: 'one\ntwo' },
      { key: 'description', value: longDesc + '\nsecond line' },
    ])
  })

  it('CRLF 行尾 frontmatter 正常解析', () => {
    const r = parseFrontmatter('---\r\nname: x\r\n---\r\nbody')
    expect(r.frontmatter).not.toBeNull()
    expect(r.entries).toEqual([{ key: 'name', value: 'x' }])
    expect(r.body).toBe('body')
  })

  it('合法 YAML 引号键（changeset `"@scope/pkg": minor`）：仍识别为 frontmatter 且键已剥引号（R1-6）', () => {
    const r = parseFrontmatter('---\n"@zhushanwen/pi-base-tool-enhance": minor\n---\n\nchange body\n')
    expect(r.frontmatter).toBe('---\n"@zhushanwen/pi-base-tool-enhance": minor\n---\n')
    expect(r.entries).toEqual([{ key: '@zhushanwen/pi-base-tool-enhance', value: 'minor' }])
    expect(r.body).toBe('\nchange body\n')
  })

  it('单引号键与含斜杠的裸键：均可解析（R1-6）', () => {
    const r = parseFrontmatter("---\n'x': y\nscope/pkg: patch\n---\nbody")
    expect(r.frontmatter).not.toBeNull()
    expect(r.entries).toEqual([
      { key: 'x', value: 'y' },
      { key: 'scope/pkg', value: 'patch' },
    ])
    expect(r.body).toBe('body')
  })

  it('首行像键值的 `---` 块（如 key: value 被误判为正文分隔线）仍按 frontmatter 解析', () => {
    const r = parseFrontmatter('---\na: b\n---\n\nparagraph\n\n---\n')
    expect(r.frontmatter).toBe('---\na: b\n---\n')
    expect(r.entries).toEqual([{ key: 'a', value: 'b' }])
    expect(r.body).toBe('\nparagraph\n\n---\n')
  })
})
