// @vitest-environment happy-dom

/**
 * FilesPanel doc 保留键与真实文件路径键空间隔离（P2-4）：
 * 文件可合法命名为旧保留键 '@@drawer-doc'——doc 条目不得与之碰撞：
 * 标签 / 选中路由 / 关闭各归其位，二者可同时存在（items 不重复 key）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/files-panel-doc-key.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import {
  bindDrawerSessionId,
  openDrawerTab,
  selectedCommandName,
  _resetDrawerForTest,
} from '@taiji/core/domain/drawer'

const detailState = vi.hoisted(() => ({
  tabs: null as unknown,
  activePath: null as unknown,
  state: null as unknown,
  activateTab: null as unknown,
  closeTab: null as unknown,
  sessionCwd: null as unknown,
}))

vi.mock('@/composables/features/file-tree/useDetailPane', () => ({
  useDetailPane: () => ({
    tabs: detailState.tabs,
    activePath: detailState.activePath,
    state: detailState.state,
    activateTab: detailState.activateTab,
    closeTab: detailState.closeTab,
    toggleView: () => {},
    saveScroll: () => {},
    sessionCwd: detailState.sessionCwd,
    setupLiveInvalidation: () => {},
  }),
}))

vi.mock('@/components/panel/CommandDocPanel.vue', () => ({
  default: { name: 'CommandDocPanel', template: '<div data-testid="doc-panel" />' },
  [Symbol.toStringTag]: 'Module',
}))

vi.mock('@/components/panel/DetailPane.vue', () => ({
  default: { name: 'DetailPane', template: '<div data-testid="detail-panel" />' },
  [Symbol.toStringTag]: 'Module',
}))

import FilesPanel from '@/components/panel/FilesPanel.vue'

const FILE_PATH = '@@drawer-doc'
let activateTab: ReturnType<typeof vi.fn>
let closeTab: ReturnType<typeof vi.fn>

beforeEach(() => {
  _resetDrawerForTest()
  bindDrawerSessionId(ref('s1'))
  detailState.tabs = ref([{ path: FILE_PATH }, { path: 'normal.ts' }])
  detailState.activePath = ref('normal.ts')
  activateTab = vi.fn((path: string) => {
    ;(detailState.activePath as { value: string }).value = path
  })
  closeTab = vi.fn()
  detailState.state = ref(null)
  detailState.activateTab = activateTab
  detailState.closeTab = closeTab
  detailState.sessionCwd = ref('/repo')
})

describe('FilesPanel doc 保留键与真实文件路径隔离', () => {
  it('同名 @@drawer-doc 文件与 doc 条目共存：标签 / 选中 / 关闭互不误伤', async () => {
    openDrawerTab('files', { commandName: 'cmd-demo' })
    const wrapper = mount(FilesPanel, { props: { sessionId: 's1' } })
    await flushPromises()

    expect(wrapper.findAll('[role="tab"]')).toHaveLength(3)
    const docTab = wrapper.find('[data-testid="doc-tab"]')
    const fileTab = wrapper.find(`[data-testid="detail-tab"][data-path="${FILE_PATH}"]`)
    expect(docTab.exists()).toBe(true)
    expect(fileTab.exists()).toBe(true)
    // doc 标签取 commandName；真实文件标签取 basename（不因重名被 doc 分支吞成空串）
    expect(docTab.text()).toBe('cmd-demo')
    expect(fileTab.text()).toBe(FILE_PATH)

    // 点真实文件 tab → 走文件分支 activateTab（不路由到 doc）
    await fileTab.trigger('click')
    expect(activateTab).toHaveBeenCalledWith(FILE_PATH)
    expect(wrapper.find('[data-testid="doc-tab"]').attributes('data-active')).toBe('false')
    expect(wrapper.find(`[data-testid="detail-tab"][data-path="${FILE_PATH}"]`).attributes('data-active')).toBe('true')

    // 关闭真实文件 tab → closeTab(FILE_PATH)，doc 条目仍保留
    const fileClose = wrapper
      .find(`[data-testid="detail-tab"][data-path="${FILE_PATH}"]`)
      .element.parentElement!.querySelector('[data-testid="detail-tab-close"]') as HTMLElement
    fileClose.click()
    await flushPromises()
    expect(closeTab).toHaveBeenCalledWith(FILE_PATH)
    expect(selectedCommandName.value).toBe('cmd-demo')
    expect(wrapper.find('[data-testid="doc-tab"]').exists()).toBe(true)

    // 关闭 doc 条目 → 清 transient commandName，doc tab 消失
    const docClose = wrapper
      .find('[data-testid="doc-tab"]')
      .element.parentElement!.querySelector('[data-testid="detail-tab-close"]') as HTMLElement
    docClose.click()
    await flushPromises()
    expect(selectedCommandName.value).toBeNull()
    expect(wrapper.find('[data-testid="doc-tab"]').exists()).toBe(false)
  })
})
