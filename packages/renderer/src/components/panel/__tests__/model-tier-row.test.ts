/**
 * ModelTierRow 渲染测试（model-tiers F9/F15/E23，wave-2）。
 *
 * 锁两条用户可见行为（观察者形态 · DOM 断言）：
 * 1. F15「模型不可用」派生展示：tier.model 查目录不中 → 名字位 = 「模型不可用」（danger 色）
 *    + 配置值加注；命中 → 模型名 + 复合串。
 * 2. 行结构：档位名 / 行内模型按钮 / 行内思考按钮 / 删除钮的 testid 锚点与缺省档占位
 *    （thinkingLevel 缺省 = 「默认最高档」）。
 *
 * mock 策略：@taiji/core getSettingsStore 打桩（providers + models 目录反查面），
 * useModelPickerData / useSessionEvents 真实使用（候选构建链与生产同源）。i18n 用全局实例
 * （zh-CN 默认，文案断言按 zh key 值）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'

const settingsStoreState = {
  models: ref([]) as unknown as { value: Array<{ id: string; name: string; providerId: string }> },
  providers: ref([]) as unknown as { value: Array<{ id: string; models: Array<{ id: string; thinkingLevelMap?: Record<string, string | null> }> }> },
  defaultModel: ref(''),
}

vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getSettingsStore: () => settingsStoreState,
  }
})

const ModelTierRow = (await import('@/components/panel/ModelTierRow.vue')).default

describe('ModelTierRow（F9/F15 行编辑器）', () => {
  beforeEach(() => {
    settingsStoreState.models.value = [
      { id: 'm1', name: 'Model One', providerId: 'prov-a' },
    ]
    settingsStoreState.providers.value = [
      { id: 'prov-a', models: [{ id: 'm1', thinkingLevelMap: undefined }] },
    ]
  })

  it('目录命中：模型按钮显模型名 + 复合串；思考钮显缺省占位；锚点齐全', () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
    })
    // 档位名 / 模型名（用户可见 DOM 断言）
    expect(wrapper.find('[data-testid="model-tier-row"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').text()).toContain('Model One')
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').text()).toContain('prov-a/m1')
    expect(wrapper.text()).not.toContain('模型不可用')
    // 缺省档占位（thinkingLevel 缺省 = 派发时最高可用档）
    expect(wrapper.find('[data-testid="tier-level-btn-fast"]').text()).toContain('默认最高档')
    expect(wrapper.find('[data-testid="tier-del-fast"]').exists()).toBe(true)
  })

  it('目录外（F15/E23）：名字位 = 模型不可用（danger）+ 配置值加注', () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'ghost', model: 'prov-gone/mx' } },
    })
    const modelBtn = wrapper.find('[data-testid="tier-model-btn-ghost"]')
    expect(modelBtn.text()).toContain('模型不可用')
    expect(modelBtn.text()).toContain('prov-gone/mx')
    expect(modelBtn.find('.text-danger').exists()).toBe(true)
    // 思考侧反查不中（provider 不在目录）→ 归一默认五档，缺省占位仍成立
    expect(wrapper.find('[data-testid="tier-level-btn-ghost"]').text()).toContain('默认最高档')
  })

  it('删除与行编辑上抛：del 点击 emit remove；行 update 事件透传 patch', async () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
      attachTo: document.body,
    })
    await wrapper.find('[data-testid="tier-del-fast"]').trigger('click')
    expect(wrapper.emitted('remove')).toHaveLength(1)
    // 行内思考选择上抛（ThinkingLevelList select → resolveThinkingValue 映射 → update patch）：
    // 列表在嵌套 Popover 内（portal 到 body，关闭时不渲染）→ 先点开思考钮再点 off 行
    await wrapper.find('[data-testid="tier-level-btn-fast"]').trigger('click')
    const offRow = document.body.querySelector('[data-testid="thinking-level-row-off"]') as HTMLButtonElement | null
    expect(offRow).not.toBeNull()
    offRow!.click()
    await Promise.resolve()
    expect(wrapper.emitted('update')?.[0]).toEqual([{ thinkingLevel: 'off' }])
    wrapper.unmount()
  })
})
