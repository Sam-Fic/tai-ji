/**
 * ModelTiersPopover 内容体测试（model-tiers E18/F11/F17/E24；dev-merge gates coverage
 * 补齐——该组件此前无专测，文件级覆盖 18.2% < 60% 门）。
 *
 * 锚定行为（观察者形态 · DOM 断言）：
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
 * 5. flash（E24）：showFlash prop 驱动「已生效」显隐。
 * 6. ModelTiersButton 宿主节（mock useModelTiers）：关闭态不渲染列表体 + 打开即主动
 *    拉取（refresh 带 sessionId，ADR-0097 拉为主）+ flash 基准同步（重开 popover 吸收
 *    已消费的 writeSeq）。
 *
 * mock 策略：ModelTierRow 以 stub 替身（行内编辑器细节归 model-tier-row.test.ts，本文件
 * 只锚定内容体的编排与条件渲染）；分区纯内存 reactive，无 fs 通路（不触真实数据目录）；
 * i18n 用全局 mock（zh-CN 文案断言）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, reactive, nextTick } from 'vue'
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from '@vue/test-utils'
import ModelTiersPopover from '../ModelTiersPopover.vue'
import ModelTiersButton from '../ModelTiersButton.vue'
import type { ModelTiersPartition, UseModelTiersReturn } from '@/composables/panel/useModelTiers'
import type { ModelTiersView } from '@taiji/shared'

enableAutoUnmount(afterEach)

// ── mock：useModelTiers（仅 ModelTiersButton 宿主节消费；ModelTiersPopover 只 type-import
// 同模块——编译期擦除，不受本 mock 影响）──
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

// ── ModelTierRow stub：行组件细节归 model-tier-row.test.ts；这里只承载「行事件上抛」
// 通道与「行 disabled 透传」对账锚点 ──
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

describe('ModelTiersPopover 列表渲染与来源徽标', () => {
  it('覆盖态（source=session）：按表渲染档位行 + 徽标「本会话覆盖」+ 恢复链接可见 + 无继承提示', () => {
    const actions = makeActions()
    const wrapper = mountPopover(makePartition({ view: sessionView }), actions)
    expect(wrapper.find('[data-testid="model-tiers-popover-body"]').exists()).toBe(true)
    const rows = rowsOf(wrapper)
    expect(rows.map((r) => r.getAttribute('data-tier-id'))).toEqual(['fast', 'deep'])
    expect(wrapper.find('[data-testid="tier-src-badge"]').text()).toContain('本会话覆盖')
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('全局默认档位表')
    expect(wrapper.find('[data-testid="tier-flash"]').exists()).toBe(false)
  })

  it('继承态（source=global）：徽标「继承全局默认」+ 继承提示可见 + 恢复链接隐藏 + 底注显存储路径', () => {
    const actions = makeActions()
    const wrapper = mountPopover(
      makePartition({ view: { ...sessionView, source: 'global' } }),
      actions,
    )
    expect(wrapper.find('[data-testid="tier-src-badge"]').text()).toContain('继承全局默认')
    expect(wrapper.text()).toContain('全局默认档位表')
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').exists()).toBe(false)
    const footer = wrapper.find('[data-testid="tier-footer"]')
    expect(footer.text()).toContain(sessionView.path)
    expect(footer.text()).toContain('改动即保存')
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

  it('writing 单飞锁：添加入口禁用、行 disabled 透传、底注显「保存中」、恢复链接禁用', () => {
    const wrapper = mountPopover(makePartition({ view: sessionView, writing: true }), makeActions())
    expect(wrapper.find('[data-testid="tier-add-btn"]').attributes('disabled')).toBeDefined()
    expect(rowsOf(wrapper).every((r) => r.getAttribute('data-disabled') === '1')).toBe(true)
    expect(wrapper.find('[data-testid="tier-footer"]').text()).toContain('保存中')
    expect(wrapper.find('[data-testid="tier-restore-inherit"]').attributes('disabled')).toBeDefined()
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
