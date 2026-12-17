// @vitest-environment happy-dom

/**
 * FrontmatterBlock 复制回显键空间隔离（P2-6）：
 * - copy-all 回显键与逐行键分命名空间（frontmatter 有名为 all 的键也不互相点亮）；
 * - 同名重复 key 按项序索引隔离（各行独立回显）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/frontmatter-block.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import FrontmatterBlock from '@/components/panel/shared/FrontmatterBlock.vue'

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
