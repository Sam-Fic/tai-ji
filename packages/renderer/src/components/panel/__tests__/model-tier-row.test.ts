/**
 * ModelTierRow / ModelTiersPopover 组件测试（model-tiers F9/F15/E23/F18/E11/F17/E24）。
 *
 * 上半区 —— ModelTierRow 行编辑器（B-3b / C-9 补充），锁四条用户可见行为（观察者形态 ·
 * DOM 断言）：
 * 1. F15「模型不可用」派生展示：tier.model 查目录不中 → 名字位 = 「模型不可用」（danger 色）
 *    + 配置值加注；命中 → 模型名 + 复合串。
 * 2. 行结构：档位名 / 行内模型按钮 / 行内思考按钮 / 删除钮的 testid 锚点与缺省档占位
 *    （thinkingLevel 缺省 = 「默认最高档」）。
 * 3. B-3b 不可用判定：providerId + id 精确匹配，无跨 provider 裸 id 回退
 *    （ghost/gpt-5 不因其他 provider 有 gpt-5 而显示可用）。
 * 4. C-9 换模型档位三分支（fix-r2B N3 后）：原档缺省 → patch 不带 thinkingLevel（保持缺省，
 *    跟随新模型最高档）；原档显式且新模型支持 → 按**新模型** map 重算 runtime value 写入
 *    （carried = UI key 语义，跨 map 不漂移）；原档显式且新模型不支持（含跨体系不可映射）→
 *    patch 钳制写入新模型最高档 runtime value。
 * 5. 写入在途单飞锁禁用面：模型/思考行内触发器与删除钮同锁禁用（disabled 透传），
 *    非在途（设置页路径 disabled 缺省）不受波及照常编辑。
 *
 * 下半区 —— ModelTiersPopover 内容体 + ModelTiersButton 宿主（E18/F11/F17/E24），锚定：
 * 1. 列表渲染：生效表按档位行渲染（stub 层按 data-tier-id 对账）/ 空表空态文案 /
 *    来源徽标两态（会话覆盖 ↔ 继承全局默认）/ 继承态提示条件渲染。
 * 2. 显式失败态（ADR-0122 ⑧ + B9 同族「显式报错不回落」）：loading 骨架（不乐观渲染
 *    空表）/ loadError / invalid（path + reason 插值）/ writeError（表保持写前值）——
 *    各分支替换列表体（行与添加入口不渲染）。
 * 3. 恢复继承链接条件渲染：覆盖态显示（点击 → restoreInherit 带 sessionId）、
 *    继承态隐藏且底注显存储路径。
 * 4. 交互链（stub 层断言调用发生，不真派发）：行 remove/update → actions 带 sessionId；
 *    添加流入口 ↔ 行内输入切换、非法名/重名即时校验（MODEL_TIER_ID_PATTERN 同口径）、
 *    合法提交带 defaultTargetModel/defaultTargetLevel、Enter 提交、成功回入口态、
 *    失败（addTier false）停留输入态；writing 单飞锁的禁用面。
 * 5. flash（E24）：showFlash prop 驱动「已生效」显隐；宿主开合的 flash 基准同步。
 * 6. ModelTiersButton 宿主节（mock useModelTiers）：关闭态不渲染列表体 + 打开即主动
 *    拉取（refresh 带 sessionId，ADR-0097 拉为主）+ flash 基准同步（重开 popover 吸收
 *    已消费的 writeSeq）。
 *
 * mock 策略：上半区 @taiji/core getSettingsStore 打桩（providers + models 目录反查面），
 * useModelPickerData / ModelPickerPanel 真实使用（候选构建链与生产同源）；下半区
 * ModelTierRow 以 stub 替身（行内编辑器细节归上半区，只锚定内容体的编排与条件渲染）、
 * useModelTiers 整体 mock（仅 ModelTiersButton 宿主节消费；ModelTiersPopover 只
 * type-import 同模块——编译期擦除，不受 mock 影响），分区纯内存 reactive，无 fs 通路
 * （不触真实数据目录）。两个 mock 面 member 不相交（ModelTierRow 不依赖 useModelTiers，
 * Popover/Button 不触 getSettingsStore），互不越界。i18n 用全局实例（zh-CN 默认，文案
 * 断言按 zh key 值；ModelPickerPanel 节自带本地 i18n 实例见该节注释）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, defineComponent, reactive, nextTick } from 'vue'
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ModelPickerPanel from '../ModelPickerPanel.vue'
import ModelTiersPopover from '../ModelTiersPopover.vue'
import ModelTiersButton from '../ModelTiersButton.vue'
import type { ModelTiersPartition, UseModelTiersReturn } from '@/composables/panel/useModelTiers'
import type { ModelTiersView } from '@taiji/shared'

enableAutoUnmount(afterEach)

// ═════════ 上半区 mock：@taiji/core getSettingsStore（仅 ModelTierRow 行编辑器消费）═════════
const settingsStoreState = {
  models: ref([]) as unknown as { value: Array<{ id: string; name: string; providerId: string; providerName?: string; thinkingLevelMap?: Record<string, string | null> }> },
  providers: ref([]) as unknown as { value: Array<{ id: string; name?: string; models: Array<{ id: string; thinkingLevelMap?: Record<string, string | null>; supportedLevels?: string[] }> }> },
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

// ═════════ 下半区 mock：useModelTiers（仅 ModelTiersButton 宿主节消费）═════════
const buttonTiersMock = vi.hoisted(() => ({
  partition: { value: null } as { value: unknown },
  refresh: vi.fn(async () => {}),
  addTier: vi.fn(async () => true),
  removeTier: vi.fn(async () => true),
  updateTier: vi.fn(async () => true),
  restoreInherit: vi.fn(async () => true),
}))

vi.mock('@/composables/panel/useModelTiers', () => ({
  useModelTiers: () => buttonTiersMock,
}))

// ── 上半区 helper ──

/** 预置双 provider 目录（m1 带旧体系 map，providers/models 两侧同源；m2 为新模型，各分支测试覆写）。 */
function seedTwoProviders(): void {
  settingsStoreState.models.value = [
    { id: 'm1', name: 'Model One', providerId: 'prov-a', providerName: 'Provider A', thinkingLevelMap: { off: 'off', medium: 'medium', max: 'xhigh' } },
    { id: 'm2', name: 'Model Two', providerId: 'prov-b', providerName: 'Provider B' },
  ]
  settingsStoreState.providers.value = [
    { id: 'prov-a', name: 'Provider A', models: [{ id: 'm1', thinkingLevelMap: { off: 'off', medium: 'medium', max: 'xhigh' } }] },
    { id: 'prov-b', name: 'Provider B', models: [{ id: 'm2' }] },
  ]
}

/** 打开行内模型弹层并点选 prov-b/m2（嵌套 Popover portal 到 body，与思考钮同驱动方式）。 */
async function pickSecondModel(wrapper: { find: (sel: string) => { trigger: (e: string) => Promise<void> } }, tierId: string): Promise<void> {
  await wrapper.find(`[data-testid="tier-model-btn-${tierId}"]`).trigger('click')
  const item = document.body.querySelector(`[data-testid="tier-model-item-${tierId}-m2"]`) as HTMLButtonElement | null
  expect(item, 'model picker item prov-b/m2 should render in portal').not.toBeNull()
  item!.click()
  await Promise.resolve()
}

// ── 下半区 helper ──

// ModelTierRow stub：行组件细节归上半区 describe；这里只承载「行事件上抛」通道与
// 「行 disabled 透传」对账锚点。
const TierRowStub = defineComponent({
  name: 'ModelTierRow',
  props: { tier: { type: Object, required: true }, disabled: { type: Boolean, default: false } },
  emits: ['remove', 'update'],
  template: `
    <div class="tier-row-stub" :data-tier-id="tier.id" :data-disabled="disabled ? '1' : '0'">
      <button data-testid="stub-remove" @click="$emit('remove')" />
      <button data-testid="stub-update" @click="$emit('update', { model: 'prov-b/m2' })" />
    </div>`,
})

const SID = 'sess-1'

function makePartition(over: Partial<ModelTiersPartition> = {}): ModelTiersPartition {
  return reactive({
    view: null,
    loading: false,
    loadError: null,
    writeError: null,
    writing: false,
    writeSeq: 0,
    ...over,
  })
}

const sessionView: ModelTiersView = {
  status: 'ok',
  source: 'session',
  tiers: [
    { id: 'fast', model: 'prov-a/m1' },
    { id: 'deep', model: 'prov-a/m1', thinkingLevel: 'xhigh' },
  ],
  path: '/data/ext-sessions/sess-1/model-tiers.json',
}

type Actions = Pick<UseModelTiersReturn, 'addTier' | 'removeTier' | 'updateTier' | 'restoreInherit' | 'refresh'>

function makeActions(over: Partial<Actions> = {}): Actions {
  return {
    addTier: vi.fn(async () => true),
    removeTier: vi.fn(async () => true),
    updateTier: vi.fn(async () => true),
    restoreInherit: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
    ...over,
  }
}

function mountPopover(partition: ModelTiersPartition, actions: Actions, extra: { showFlash?: boolean; defaultTargetLevel?: string } = {}): VueWrapper {
  return mount(ModelTiersPopover, {
    props: {
      partition,
      actions,
      showFlash: extra.showFlash ?? false,
      sessionId: SID,
      defaultTargetModel: 'prov-a/m1',
      ...(extra.defaultTargetLevel !== undefined ? { defaultTargetLevel: extra.defaultTargetLevel } : {}),
    },
    global: { stubs: { ModelTierRow: TierRowStub } },
  })
}

function rowsOf(scope: VueWrapper | Element | Document): HTMLElement[] {
  const root: Element | Document = 'element' in scope ? scope.element : scope
  return Array.from(root.querySelectorAll('.tier-row-stub'))
}

// ═══════════════════ 上半区一：ModelTierRow 行编辑器 ═══════════════════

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
    // 单行展示：复合串不占行内文字，落 title
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').text()).not.toContain('prov-a/m1')
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').attributes('title')).toBe('prov-a/m1')
    expect(wrapper.text()).not.toContain('模型不可用')
    // 缺省档占位（thinkingLevel 缺省 = 派发时最高可用档）
    expect(wrapper.find('[data-testid="tier-level-btn-fast"]').text()).toContain('默认')
    expect(wrapper.find('[data-testid="tier-del-fast"]').exists()).toBe(true)
  })

  it('目录外（F15/E23）：名字位 = 模型不可用（danger）+ 配置值加注', () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'ghost', model: 'prov-gone/mx' } },
    })
    const modelBtn = wrapper.find('[data-testid="tier-model-btn-ghost"]')
    expect(modelBtn.text()).toContain('模型不可用')
    expect(modelBtn.text()).not.toContain('prov-gone/mx')
    expect(modelBtn.attributes('title')).toContain('prov-gone/mx')
    expect(modelBtn.find('.text-danger').exists()).toBe(true)
    // 思考侧反查不中（provider 不在目录）→ 归一默认五档，缺省占位仍成立
    expect(wrapper.find('[data-testid="tier-level-btn-ghost"]').text()).toContain('默认')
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

  it('写入在途（单飞锁）：模型/思考行内触发器与删除钮同锁禁用，禁用面内点击不开行内弹层', async () => {
    seedTwoProviders()
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' }, disabled: true },
    })
    // 用户可见 DOM 断言：写窗口内两个行内触发器带 disabled（与删除钮 :disabled 对齐，
    // 防在途写窗口内的行内选择被单飞锁静默丢弃）
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="tier-level-btn-fast"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="tier-del-fast"]').attributes('disabled')).toBeDefined()
    // 禁用面内点模型钮不开行内弹层（portal 内无候选行）且不上抛 update
    await wrapper.find('[data-testid="tier-model-btn-fast"]').trigger('click')
    await Promise.resolve()
    expect(document.body.querySelector('[data-testid^="tier-model-item-"]')).toBeNull()
    expect(wrapper.emitted('update')).toBeUndefined()
    wrapper.unmount()
  })

  it('非写入在途（disabled 缺省 = 设置页路径）：行内触发器可开弹层照常上抛，不受写锁波及', async () => {
    seedTwoProviders()
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
      attachTo: document.body,
    })
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').attributes('disabled')).toBeUndefined()
    await pickSecondModel(wrapper, 'fast')
    const patch = wrapper.emitted('update')?.[0]?.[0] as { model?: string } | undefined
    expect(patch?.model).toBe('prov-b/m2')
    wrapper.unmount()
  })
})

describe('模型不可用判定（B-3b：无跨 provider 裸 id 回退）', () => {
  it('provider 段不在目录（ghost/gpt-5）：即使其他 provider 有同名裸 id，仍显模型不可用 + 配置值', () => {
    settingsStoreState.models.value = [
      { id: 'gpt-5', name: 'GPT-5', providerId: 'openai' },
    ]
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'ghost/gpt-5' } },
    })
    const modelBtn = wrapper.find('[data-testid="tier-model-btn-fast"]')
    expect(modelBtn.text()).toContain('模型不可用')
    expect(modelBtn.attributes('title')).toContain('ghost/gpt-5')
    // 不回退：裸 id 命中其他 provider 的行名不出现（目录里只有 openai/gpt-5）
    expect(modelBtn.text()).not.toContain('GPT-5')
    expect(modelBtn.find('.text-danger').exists()).toBe(true)
  })
})

describe('换模型档位三分支（C-9：undefined 保持 / 显式保留 / 钳制写入）', () => {
  it('① 原档缺省（undefined）：换模型 patch 只带 model，不写死钳制值（继续跟随新模型最高档）', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
    })
    await pickSecondModel(wrapper, 'fast')
    const patch = wrapper.emitted('update')?.[0]?.[0] as { model?: string; thinkingLevel?: string } | undefined
    expect(patch).toEqual({ model: 'prov-b/m2' })
    expect(Object.keys(patch!)).not.toContain('thinkingLevel')
    wrapper.unmount()
  })

  it('② 原档显式且新模型支持：按新模型 map 重算 runtime value 写入（carried = UI key 语义）', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'medium' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // m2 无 map（all-levels）→ 重算结果 = key 自身 'medium'
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'medium' }])
    wrapper.unmount()
  })

  it('② 跨 map 重算（sonnet minimal → inkling）：旧 runtime 反查 UI key 后按新模型 map 取值，不保留旧值', async () => {
    seedTwoProviders()
    // 旧模型 = sonnet 形态：minimal → 'low'；新模型 = inkling 形态：minimal → 'minimal'
    // （map 双侧同源覆写：providers 是换模型重算源，models 目录是旧 runtime 反查源）
    const sonnetMap = { off: 'off', minimal: 'low', medium: 'medium', max: 'max' }
    settingsStoreState.providers.value[0]!.models[0]!.thinkingLevelMap = sonnetMap
    settingsStoreState.models.value[0]!.thinkingLevelMap = sonnetMap
    const inklingMap = { off: 'off', minimal: 'minimal', medium: 'medium', high: 'high' }
    settingsStoreState.providers.value[1]!.models[0]!.thinkingLevelMap = inklingMap
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'minimal', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'low' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // 用户原选「极简」：旧 runtime 'low' 反查 UI key 'minimal' ∈ 新模型可用集 → 按新 map
    // 重算为 'minimal'；若保留旧值 'low' 则 UI 反查漂移成「低」（N3 缺陷形态）
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'minimal' }])
    wrapper.unmount()
  })

  it('③ 原档显式且新模型不支持：钳制写入新模型最高档 runtime value', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'xhigh' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // 旧 map max→xhigh 反查 UI key 'max'，新模型可用集不含 → 钳到最高档 medium（m2 无 map，value = key）
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'medium' }])
    wrapper.unmount()
  })

  it('③ 跨体系不可映射（旧 runtime value 无法反查 UI key）：归钳制，不保留原值', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'deep-think' } },
    })
    await pickSecondModel(wrapper, 'fast')
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'high' }])
    wrapper.unmount()
  })
})

// ═════════ 上半区来源节：ModelPickerPanel.route-hit（provider-aggregation M3 呈现面并入）═════════
// 路由行「此刻命中端点」呈现测试（provider-aggregation M3 命中端点展示，终态同步
// F1-31 落地锁定）+ 同名分组全渲染（provider-instance-identity K6/K7）。本组件只锁
// 呈现映射（模板三元），不 mock @/api（组件不感知数据来源）；数据求值半边在
// model-picker-data.route-hit-projection.test.ts。本文件级 '@taiji/core' partial mock
// 对本节无影响（ModelPickerPanel 不触 getSettingsStore，groups 走 props）。

// 文案口径（dmg-r1-1）：routeHitNow 是**条件命中**口径（时间窗 × 额度），不含 burnt
// 软避让——pi 侧选择层重排的状态在 pi session 的 virtual-model-state、renderer 无通道
// 可见，burn 存活期徽标可能与实际路由端点不一致。故 i18n mock 与断言随双语文案同步为
// 「条件命中 →」。
const pickerI18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: {
    'zh-CN': {
      panel: {
        modelSelect: {
          searchPlaceholder: '搜索模型…',
          noMatch: '无匹配模型',
          noModel: '无模型',
          defaultTag: '默认',
          routeGroupTitle: '模型路由',
          routeBadge: '路由',
          routeHitNow: '条件命中 → {name}',
          routeNoHitNow: '路由 · 此刻无命中',
        },
      },
    },
  },
})

function mountPanel(groups: unknown): ReturnType<typeof mount> {
  return mount(ModelPickerPanel, {
    props: { groups } as never,
    global: { plugins: [pickerI18n] },
  })
}

function routeBadgeText(wrapper: ReturnType<typeof mount>): string {
  return wrapper.find('[data-testid="model-picker-route-badge"]').text()
}

describe('ModelPickerPanel 路由行命中端点呈现（M3，F1-31）', () => {
  it('hitEndpoint 为端点名 → 行尾「条件命中 → 端点名」', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'work-route', name: '工作路由', hitEndpoint: '智谱 GLM' }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('条件命中 → 智谱 GLM')
  })

  it('hitEndpoint 为 null（定义在但条件全不满足）→ 行尾「路由 · 此刻无命中」', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'night-route', name: '夜间路由', hitEndpoint: null }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('路由 · 此刻无命中')
  })

  it('hitEndpoint 缺省（视图未到位/非路由行形态）→ 行尾「路由」原样', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'work-route', name: '工作路由' }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('路由')
  })

  it('非聚合组行不渲染路由徽标', () => {
    const wrapper = mountPanel([
      {
        provider: '智谱',
        providerId: 'zhipu',
        models: [{ id: 'glm-5.3' }],
      },
    ])
    expect(wrapper.find('[data-testid="model-picker-route-badge"]').exists()).toBe(false)
  })
})

describe('同名分组全渲染（provider-instance-identity K6 分组 key + K7 testid）', () => {
  /** 同名消歧态（标签投影产出形态）：两组同名渠道各带自己的 id 后缀。 */
  const disambiguated = [
    {
      provider: 'Anthropic (anthropic)',
      providerId: 'anthropic',
      models: [{ id: 'claude-fable-5' }],
    },
    {
      provider: 'Anthropic (pinst-id-custom)',
      providerId: 'pinst-id-custom',
      models: [{ id: 'pinst-id-custom-model' }],
    },
  ]

  it('同名两组各自成组：标题按 data-provider-id 各恰 1 个、文本带 (id) 消歧、两组模型行都渲染', () => {
    const wrapper = mountPanel(disambiguated)
    const titles = wrapper.findAll('[data-testid="model-picker-group-title"]')
    expect(titles).toHaveLength(2)
    for (const [id, label] of [
      ['anthropic', 'Anthropic (anthropic)'],
      ['pinst-id-custom', 'Anthropic (pinst-id-custom)'],
    ] as const) {
      const perId = wrapper.findAll(
        `[data-testid="model-picker-group-title"][data-provider-id="${id}"]`,
      )
      expect(perId).toHaveLength(1)
      expect(perId[0].text()).toBe(label)
    }
    // key 不撞 → 两组模型行都渲染（同名 key 碰撞吞组的回归锁）
    expect(wrapper.find('[data-testid="model-picker-item-claude-fable-5"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="model-picker-item-pinst-id-custom-model"]').exists()).toBe(true)
  })

  it('标签未消歧的同名两组（provider 同串、providerId 不同）仍全渲染——分组 key 落 providerId 而非显示名', () => {
    const wrapper = mountPanel([
      { provider: 'Anthropic', providerId: 'anthropic', models: [{ id: 'm-a' }] },
      { provider: 'Anthropic', providerId: 'anthropic-2', models: [{ id: 'm-b' }] },
    ])
    expect(wrapper.findAll('[data-testid="model-picker-group-title"]')).toHaveLength(2)
    expect(wrapper.find('[data-testid="model-picker-item-m-a"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="model-picker-item-m-b"]').exists()).toBe(true)
  })

  it('无 providerId 的直挂组回落 provider 名作 key（|| 语义保留，ScheduleForm 形态不回归）', () => {
    const wrapper = mountPanel([
      { provider: 'faux', models: [{ id: 'faux-1' }] },
      { provider: '', models: [{ id: 'bare' }] },
    ])
    const titles = wrapper.findAll('[data-testid="model-picker-group-title"]')
    expect(titles).toHaveLength(1)
    expect(titles[0].text()).toBe('faux')
    // 直挂组无 providerId → data-provider-id 属性不渲染（K7 约定，真机选择器不误匹配）
    expect(titles[0].attributes('data-provider-id')).toBeUndefined()
    expect(wrapper.find('[data-testid="model-picker-item-bare"]').exists()).toBe(true)
  })
})

// ═══════════════════ 下半区：ModelTiersPopover 内容体 + ModelTiersButton 宿主 ═══════════════════

describe('ModelTiersPopover 列表渲染与来源徽标', () => {
  it('覆盖态（source=session）：按表渲染档位行 + 标题行「恢复全局」链接可见 + 无全局状态字', () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    expect(wrapper.find('[data-testid="model-tiers-popover-body"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('档位')
    const rows = rowsOf(wrapper)
    expect(rows.map((r) => r.getAttribute('data-tier-id'))).toEqual(['fast', 'deep'])
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').text()).toContain('恢复全局')
    expect(wrapper.text()).not.toContain('全局默认')
    expect(wrapper.find('[data-testid="tier-flash"]').exists()).toBe(false)
    // 底注与存储路径不进 popover 常态视图
    expect(wrapper.text()).not.toContain(sessionView.path)
    expect(wrapper.text()).not.toContain('改动即保存')
  })

  it('继承态（source=global）：标题行显「全局默认」+ 恢复链接隐藏 + 不展示存储路径与底注', () => {
    const actions = makeActions()
    const wrapper = mountPopover(
      makePartition({ view: { ...sessionView, source: 'global' } }),
      actions,
    )
    expect(wrapper.text()).toContain('全局默认')
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tier-footer"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain(sessionView.path)
    expect(wrapper.text()).not.toContain('改动即保存')
  })

  it('空表（status=empty）：空态文案替换行列表，添加入口仍在', () => {
    const actions = makeActions()
    const wrapper = mountPopover(
      makePartition({ view: { ...sessionView, status: 'empty', source: 'none', tiers: [] } }),
      actions,
    )
    expect(wrapper.find('[data-testid="tier-empty"]').text()).toContain('还没有档位')
    expect(rowsOf(wrapper)).toHaveLength(0)
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').exists()).toBe(false)
  })

  it('flash（E24）：showFlash=true 显「已生效」，false 隐', () => {
    const partition = makePartition({ view: sessionView })
    expect(mountPopover(partition, makeActions(), { showFlash: true }).find('[data-testid="tier-flash"]').text()).toContain('已生效')
    expect(mountPopover(partition, makeActions()).find('[data-testid="tier-flash"]').exists()).toBe(false)
  })
})

describe('ModelTiersPopover 显式失败态（各分支替换列表体，不回落渲染另一张表）', () => {
  it('loading 骨架（view 未拉到）：显「加载中」，不乐观渲染空表，行与添加入口缺席', () => {
    const wrapper = mountPopover(makePartition({ loading: true, view: null }), makeActions())
    expect(wrapper.text()).toContain('加载中')
    expect(wrapper.find('[data-testid="tier-empty"]').exists()).toBe(false)
    expect(rowsOf(wrapper)).toHaveLength(0)
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(false)
  })

  it('loadError：显「档位表读取失败：{msg}」，列表体缺席', () => {
    const wrapper = mountPopover(makePartition({ loadError: 'ws 不可用' }), makeActions())
    expect(wrapper.find('[data-testid="tier-load-error"]').text()).toContain('档位表读取失败：ws 不可用')
    expect(rowsOf(wrapper)).toHaveLength(0)
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(false)
  })

  it('loadError 置位时错误态优先于既有 view（表保持上次值是分区职责，渲染层不回落渲染旧行）', () => {
    const wrapper = mountPopover(makePartition({ view: sessionView, loadError: '重拉失败' }), makeActions())
    expect(wrapper.find('[data-testid="tier-load-error"]').text()).toContain('重拉失败')
    expect(rowsOf(wrapper)).toHaveLength(0)
  })

  it('invalid 态（view.status=invalid）：显「档位表损坏」+ path/reason 插值，不回落渲染行', () => {
    const wrapper = mountPopover(
      makePartition({
        view: { ...sessionView, status: 'invalid', error: 'JSON 解析失败', tiers: [] },
      }),
      makeActions(),
    )
    const invalid = wrapper.find('[data-testid="tier-invalid"]')
    expect(invalid.text()).toContain('档位表损坏')
    expect(invalid.text()).toContain(sessionView.path)
    expect(invalid.text()).toContain('JSON 解析失败')
    expect(rowsOf(wrapper)).toHaveLength(0)
    expect(wrapper.find('[data-testid="tier-empty"]').exists()).toBe(false)
  })

  it('writeError：显「保存失败：{msg}」，表保持写前值（行仍在）', () => {
    const wrapper = mountPopover(makePartition({ view: sessionView, writeError: '校验拒绝' }), makeActions())
    expect(wrapper.find('[data-testid="tier-write-error"]').text()).toContain('保存失败：校验拒绝')
    expect(rowsOf(wrapper)).toHaveLength(2)
  })
})

describe('ModelTiersPopover 交互链（stub 层断言 actions 调用）', () => {
  it('行 remove → actions.removeTier(sessionId, tierId)', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await (rowsOf(wrapper)[0]!.querySelector('[data-testid="stub-remove"]') as HTMLElement).click()
    expect(actions.removeTier).toHaveBeenCalledWith(SID, 'fast')
    expect(actions.removeTier).toHaveBeenCalledTimes(1)
  })

  it('行 update → actions.updateTier(sessionId, tierId, patch)', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await (rowsOf(wrapper)[1]!.querySelector('[data-testid="stub-update"]') as HTMLElement).click()
    expect(actions.updateTier).toHaveBeenCalledWith(SID, 'deep', { model: 'prov-b/m2' })
  })

  it('恢复继承链接：覆盖态点击 → actions.restoreInherit(sessionId)', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-restore-inherit"]').trigger('click')
    expect(actions.restoreInherit).toHaveBeenCalledWith(SID)
  })

  it('添加流：入口 ↔ 行内输入切换；取消回到入口态且不调用 addTier', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    expect(wrapper.find('[data-testid="tier-add-input"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(false)
    await wrapper.find('[data-testid="tier-add-cancel"]').trigger('click')
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-add-input"]').exists()).toBe(false)
    expect(actions.addTier).not.toHaveBeenCalled()
  })

  it('非法名校验（MODEL_TIER_ID_PATTERN 同口径即时反馈）：不调用 addTier，停留输入态', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('Bad Name')
    await wrapper.find('[data-testid="tier-add-confirm"]').trigger('click')
    expect(wrapper.find('[data-testid="tier-add-error"]').text()).toContain('小写字母开头')
    expect(actions.addTier).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="tier-add-input"]').exists()).toBe(true)
  })

  it('重名校验：与生效表内既有 id 冲突 → 「档位名已存在」，不调用 addTier', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('fast')
    await wrapper.find('[data-testid="tier-add-confirm"]').trigger('click')
    expect(wrapper.find('[data-testid="tier-add-error"]').text()).toContain('档位名已存在')
    expect(actions.addTier).not.toHaveBeenCalled()
  })

  it('合法提交：addTier(sessionId, { id, model: defaultTargetModel })，成功后回入口态', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('night')
    await wrapper.find('[data-testid="tier-add-confirm"]').trigger('click')
    await flushPromises()
    expect(actions.addTier).toHaveBeenCalledWith(SID, { id: 'night', model: 'prov-a/m1' })
    expect(wrapper.find('[data-testid="tier-add-input"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tier-add-btn"]').exists()).toBe(true)
  })

  it('defaultTargetLevel 透传：提交载荷带初始思考档', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions, { defaultTargetLevel: 'xhigh' })
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('night')
    await wrapper.find('[data-testid="tier-add-confirm"]').trigger('click')
    await flushPromises()
    expect(actions.addTier).toHaveBeenCalledWith(SID, { id: 'night', model: 'prov-a/m1', thinkingLevel: 'xhigh' })
  })

  it('Enter 提交：行内输入回车等价确认钮', async () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('night')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    expect(actions.addTier).toHaveBeenCalledWith(SID, { id: 'night', model: 'prov-a/m1' })
  })

  it('addTier 返回 false（写侧拒绝）：停留输入态不误关（writeError 显式呈现由分区承载）', async () => {
    const actions = makeActions({ addTier: vi.fn(async () => false) })
    const wrapper = mountPopover(makePartition({ view: sessionView, writeError: '校验拒绝' }), actions)
    await wrapper.find('[data-testid="tier-add-btn"]').trigger('click')
    await wrapper.find('input').setValue('night')
    await wrapper.find('[data-testid="tier-add-confirm"]').trigger('click')
    await flushPromises()
    expect(actions.addTier).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="tier-add-input"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-write-error"]').text()).toContain('保存失败：校验拒绝')
  })

  it('writing 单飞锁：添加入口禁用、行 disabled 透传、标题行显「保存中」、恢复链接暂隐', () => {
    const wrapper = mountPopover(makePartition({ view: sessionView, writing: true }), makeActions())
    expect(wrapper.find('[data-testid="tier-add-btn"]').attributes('disabled')).toBeDefined()
    expect(rowsOf(wrapper).every((r) => r.getAttribute('data-disabled') === '1')).toBe(true)
    expect(wrapper.find('[data-testid="model-tiers-popover-body"]').text()).toContain('保存中')
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').exists()).toBe(false)
  })
})

// ═════════ 宿主节：ModelTiersButton（关闭态 / 打开即拉取 / flash 基准同步）═════════
// popover 开合的挂载/卸载由 reka PopoverContent 在宿主承担，内容体自身无关闭态——
// 「关闭态不渲染列表体」锚定在宿主层（本节）。
describe('ModelTiersButton 宿主开合（关闭态不渲染列表体 + 打开即主动拉取）', () => {
  const hostPartition = makePartition({ view: sessionView })

  beforeEach(() => {
    buttonTiersMock.partition = { value: hostPartition }
    buttonTiersMock.refresh.mockClear()
    buttonTiersMock.addTier.mockClear()
    buttonTiersMock.removeTier.mockClear()
    buttonTiersMock.updateTier.mockClear()
    buttonTiersMock.restoreInherit.mockClear()
  })

  function mountHost(): VueWrapper {
    return mount(ModelTiersButton, {
      props: { sessionId: 'sess-9', form: 'expanded', defaultTargetModel: 'prov-a/m1' },
      global: { stubs: { ModelTierRow: TierRowStub } },
    })
  }

  function bodyInPortal(): HTMLElement | null {
    return document.body.querySelector('[data-testid="model-tiers-popover-body"]')
  }

  it('关闭态：内容体（列表体）不渲染，且不预拉', () => {
    const wrapper = mountHost()
    expect(wrapper.find('[data-testid="composer-tiers-btn"]').exists()).toBe(true)
    expect(bodyInPortal()).toBeNull()
    expect(buttonTiersMock.refresh).not.toHaveBeenCalled()
  })

  it('打开：内容体渲染（行按表渲染）+ 打开即主动拉取（refresh 带 sessionId）', async () => {
    const wrapper = mountHost()
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    const body = bodyInPortal()
    expect(body).not.toBeNull()
    expect(rowsOf(document)).toHaveLength(2)
    expect(buttonTiersMock.refresh).toHaveBeenCalledTimes(1)
    expect(buttonTiersMock.refresh).toHaveBeenCalledWith('sess-9')
  })

  it('关闭 → 内容体卸载（列表体消失）', async () => {
    const wrapper = mountHost()
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    expect(bodyInPortal()).not.toBeNull()
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    expect(bodyInPortal()).toBeNull()
  })

  it('flash 基准同步（E24）：打开期写入（writeSeq 自增）→ 显「已生效」；重开 popover 基准吸收 → 隐', async () => {
    hostPartition.writeSeq = 0
    const wrapper = mountHost()
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    expect(document.body.querySelector('[data-testid="tier-flash"]')).toBeNull()
    // 打开期写成功：分区 writeSeq 事实递增 → flash 出现（零定时器，事实驱动）
    hostPartition.writeSeq = 1
    await nextTick()
    expect(document.body.querySelector('[data-testid="tier-flash"]')?.textContent).toContain('已生效')
    // 关闭重开：seenWriteSeq 同步到当前 writeSeq → 已消费的 flash 复位
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    await wrapper.find('[data-testid="composer-tiers-btn"]').trigger('click')
    expect(bodyInPortal()).not.toBeNull()
    expect(document.body.querySelector('[data-testid="tier-flash"]')).toBeNull()
    hostPartition.writeSeq = 0
  })
})
