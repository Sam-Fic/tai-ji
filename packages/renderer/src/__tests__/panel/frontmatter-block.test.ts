// @vitest-environment happy-dom

/**
 * FrontmatterBlock 复制回显键空间隔离（P2-6）：
 * - copy-all 回显键与逐行键分命名空间（frontmatter 有名为 all 的键也不互相点亮）；
 * - 同名重复 key 按项序索引隔离（各行独立回显）。
 *
 * 来源节（frontmatter 特性族单文件：解析 + 块渲染）：
 *  - frontmatter-block.test.ts（复制回显键空间隔离，P2-6）
 *  - lib/frontmatter.test.ts（parseFrontmatter 解析：BOM / YAML 键值判认 / 合法形不回归，F16/E7 / P2-1 + P2-2；原默认档文件，随特性族并入 panel 域档）
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/frontmatter-block.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import FrontmatterBlock from '@/components/panel/shared/FrontmatterBlock.vue'
import { parseFrontmatter } from '@/lib/frontmatter'

const writeText = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

function mountBlock() {
  return mount(FrontmatterBlock, {
    props: {
      frontmatter: '---\nall: top\nname: a\nname: b\n---\n',
      entries: [
        { key: 'all', value: 'top' },
        { key: 'name', value: 'a' },
        { key: 'name', value: 'b' },
      ],
    },
  })
}

describe('FrontmatterBlock 复制回显键空间隔离', () => {
  it('复制整段不点亮名为 all 的键值行', async () => {
    const wrapper = mountBlock()
    await wrapper.find('[data-testid="fm-copy-all"]').trigger('click')
    await nextTick()
    expect(writeText).toHaveBeenCalledWith('---\nall: top\nname: a\nname: b\n---\n')
    expect(wrapper.find('[data-testid="fm-copy-all"] svg').classes()).toContain('text-accent')
    const rows = wrapper.findAll('[data-testid="fm-row-copy"]')
    for (const row of rows) {
      expect(row.find('svg').classes()).not.toContain('text-accent')
    }
  })

  it('同名重复 key 按索引隔离：点第一行只点亮第一行', async () => {
    const wrapper = mountBlock()
    const rows = wrapper.findAll('[data-testid="fm-row-copy"]')
    await rows[1]!.trigger('click')
    await nextTick()
    expect(writeText).toHaveBeenCalledWith('name: a')
    expect(wrapper.find('[data-testid="fm-copy-all"] svg').classes()).not.toContain('text-accent')
    expect(wrapper.findAll('[data-testid="fm-row-copy"]')[1]!.find('svg').classes()).toContain('text-accent')
    expect(wrapper.findAll('[data-testid="fm-row-copy"]')[2]!.find('svg').classes()).not.toContain('text-accent')

    await wrapper.findAll('[data-testid="fm-row-copy"]')[2]!.trigger('click')
    await nextTick()
    expect(wrapper.findAll('[data-testid="fm-row-copy"]')[2]!.find('svg').classes()).toContain('text-accent')
    expect(wrapper.findAll('[data-testid="fm-row-copy"]')[1]!.find('svg').classes()).not.toContain('text-accent')
  })
})

// ══════════ 来源节：lib/frontmatter（解析单测，F16/E7 / P2-1 + P2-2）══════════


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
