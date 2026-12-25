/**
 * ActivityStrip 组件测试（session-occupancy u6a / D7 展示统一）。
 *
 * 覆盖（三视角，用户可见 DOM 断言优先）：
 * - P1 组件黑盒·四类状态各自渲染：compacting（manual→压缩中 / threshold→自动压缩）、
 *   bash（正在执行 + elapsed mono meta，命令原文在悬停详情）、waiting（turn=dispatching→
 *   三点等待行「等待响应」，demo chat spec 裁决 3A）、thinking（subagentThinking→思考中…）、
 *   settling（turn=settling 且无 compacting/bash→行出现，R3-U1；文案复用 dispatching key，
 *   P-1 探针 V8 校准点）
 * - P1.5 组件黑盒·横线分隔行族（compacting 行自通栏带降级回归本族 / A4+A7）：四行同构
 *   （system-notice + content-col 保留，行内左右各一条渐隐 hairline）、待发 chip count =
 *   内核投递派生视图里「非 direct 且未 delivered」条目数（[u3c/D7] 单源化——原 useCompactQueue
 *   未提交条目口径随队列退役，口径唯一定义点 = core deliveryQueueEntries（U20 下沉））、
 *   count=0 隐藏 chip、bash/waiting/thinking/settling 行同构形态
 * - P2 组件黑盒·优先级堆叠：compacting + bash 并存 → 两行且 compacting 在上；
 *   waiting/thinking 与 compacting/bash 互斥（「无以上但有 dispatching turn / subagentThinking」
 *   才显示，dispatching 归三点等待行）；
 *   settling 与 compacting 并存 → 仅 compacting 行（同档位幂等，不重复堆叠）；
 *   turn=generating 不渲染行（streaming 本体由 TurnMeta「工作中」承担，D6 活动条列）
 * - P3 组件黑盒·全 idle 不渲染（G3：无占用 = 无活动条）
 * - P4 MessageStream 集成·迁移收尾：TurnMeta 旧 dispatching 占位不再渲染 + 三点等待行接管；
 *   executingBash 瞬时行迁入（bashStart 帧驱动）；fork notice 与活动条的文档流定位顺序
 *   （活动条在前——ForkNotice 为文档流 block，按文档序自然堆叠）
 * - P5 i18n key 完整：行文案 + 待发 chip + bash 详情等 key 在 zh/en locale 均定义
 *
 * i18n：vitest 全局 setup（vitest-i18n-setup.ts）mock useI18n → t() 返回 zh-CN 文案。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=chat npx vitest run src/components/panel/message-stream/__tests__/ActivityStrip.test.ts（本文件登记在 domain-map.json chat 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { chatViewDepsModule } from '@/__tests__/helpers/chat-stream-mount'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { createPinia, setActivePinia } from 'pinia'
import { replaceDeliveryProjection, resetDeliveryProjectionForTest } from '@taiji/core'
import type { DeliveryFrameEntry } from '@taiji/core'
import zhPanel from '@taiji/ui/locale/zh-CN/panel'
import enPanel from '@taiji/ui/locale/en-US/panel'

const apiMock = vi.hoisted(() => ({
  send: vi.fn(() => Promise.resolve()),
  streamSubscribe: vi.fn(() => () => {}),
}))

/** 投递派生视图注入助手：副文案 count 口径测试直接写 core 派生视图（帧消费链路由 core useChat 的
 *  session.delivery handler 承担，本组件只读派生视图——单源化后已无本地队列 mock 面）。
 *  W3 单键隔离迁移后写口 = replaceDeliveryProjection（KeyedShallowMap 单键写，读口 value 引用恒定）。 */
function setProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  replaceDeliveryProjection(sid, entries)
}

vi.mock('@/api', () => ({ project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  chat: { send: apiMock.send, streamSubscribe: apiMock.streamSubscribe },
  session: {},
}))
// MessageStream 挂载的重依赖 composable（对齐 MessageStream.wire.test.ts 的隔离策略）
vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({ editAndResend: vi.fn(), loadMoreHistory: vi.fn(), hasMoreHistory: () => false }),
  resetChatModuleState: vi.fn(),
}))
vi.mock('@/composables/features/sidebar/useSidebar', () => ({
  useSidebar: () => ({ forkSession: vi.fn(), abortHandoff: vi.fn(), selectSession: vi.fn() }),
}))
vi.mock('@/composables/panel/useChatViewDeps', () => chatViewDepsModule())

import ActivityStrip from '../ActivityStrip.vue'
import MessageStream from '../../MessageStream.vue'
import { useChatStore } from '@/stores/chat'
import { useForkNoticeFeed, resetForkNoticeFeed } from '@/composables/effects/useForkNoticeEffect'
import type { SessionOccupancyState } from '@taiji/core'

/** 断言侧 t：与组件同一消费方（vitest 全局 setup mock useI18n → zh-CN locale 文案）。
 *  chip/elapsed 等带参文案按「同键同参」比对，不锁措辞——键缺失时 mock 返回裸 key，两侧仍相等。 */
const { t } = useI18n()

/** D3 增强规格分割线 class（两端渐隐：transparent → --border-strong 18% → 82% → transparent，
 *  Tailwind 任意值 bg-[image:…] 承载——jsdom 不加载生成的 CSS，故断言 class 声明本身）。
 *  断言随 6d6ebb905 渐变 hairline 形态更新（组件每行左右各一条 .h-px）。 */
const FADE_LINE_CLASS =
  'bg-[image:linear-gradient(to_right,transparent,var(--border-strong)_18%,var(--border-strong)_82%,transparent)]'

const SID = 'sess-activity-strip'

/** 组件黑盒 mount（真实 pinia chat store 驱动 occupancy/reason，executingBash 走 props）。
 *  pinia 实例先 setActivePinia 再传入 app plugins——保证组件内外的 useChatStore() 同源
 *  （若各自 createPinia()，组件读的 store 与测试写状态的 store 是两个实例，occupancy 不传导）。 */
async function mountStrip(opts: {
  occupancy?: SessionOccupancyState
  reason?: string
  executingBash?: { command: string; startedAt: number }
} = {}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const chat = useChatStore()
  if (opts.occupancy) chat.setOccupancy(SID, opts.occupancy)
  if (opts.reason !== undefined) chat.setCompactingReason(SID, opts.reason)
  const wrapper = mount(ActivityStrip, {
    props: { sessionId: SID, executingBash: opts.executingBash },
    global: { plugins: [pinia] },
  })
  await nextTick()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetForkNoticeFeed()
  // 派生视图是模块级 KeyedShallowMap 单例（跨用例共享），逐用例显式重置（清空全部分区）
  resetDeliveryProjectionForTest()
})


/** compacting 态 strip mount + 行存在断言单源（返回 wrapper/row 供形态差异断言）。 */
async function mountCompactingStrip() {
  const wrapper = await mountStrip({ occupancy: { turn: 'idle', compacting: true, bash: false } })
  const row = wrapper.find('[data-testid="activity-strip-row-compacting"]')
  expect(row.exists()).toBe(true)
  return { wrapper, row }
}

describe('ActivityStrip · 四类状态各自渲染（P1）', () => {
  it('compacting + reason=manual（缺省）→「压缩中」行 + spinner', async () => {
    const { wrapper, row } = await mountCompactingStrip()
    // 用户可见文案（zh-CN）+ 呼吸弧（animate-loader-spin，M3c demo .run-ic 复刻）；行内左右各一条渐隐 hairline
    //（断言随 6d6ebb905 渐变 hairline 形态更新，形态细节断言见下方「横线分隔行族」describe）
    expect(wrapper.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('压缩中')
    expect(row.find('.animate-loader-spin').exists()).toBe(true)
    expect(row.findAll('.h-px').length).toBe(2)
    wrapper.unmount()
  })

  it('compacting + reason=threshold →「正在自动压缩上下文」行（M4 reason 文案源）', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: true, bash: false },
      reason: 'threshold',
    })
    expect(wrapper.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('正在自动压缩上下文')
    wrapper.unmount()
  })

  it('compacting + reason=overflow →「正在自动压缩上下文」行', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: true, bash: false },
      reason: 'overflow',
    })
    expect(wrapper.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('正在自动压缩上下文')
    wrapper.unmount()
  })

  it('bash →「正在执行」+ elapsed meta（方案 A：命令不内联，悬停详情承载）', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: false, bash: false },
      executingBash: { command: 'pnpm test', startedAt: Date.now() },
    })
    const row = wrapper.find('[data-testid="activity-strip-row-bash"]')
    expect(row.exists()).toBe(true)
    const text = wrapper.find('[data-testid="activity-strip-text-bash"]')
    expect(text.text()).toContain('正在执行')
    // elapsed mono meta（同键同参：startedAt=now → 已 0s）
    expect(text.text()).toContain(t('panel.message.executingBashElapsed', { elapsed: '0s' }))
    // 命令原文不再内联（长命令挤没横线的根因摘除）
    expect(row.text()).not.toContain('pnpm test')
    expect(row.find('svg').exists()).toBe(true)
    wrapper.unmount()
  })

  it('bash 行悬停 → 详情含完整命令（方案 A HoverCard，portal 挂 body）', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: false, bash: false },
      executingBash: { command: 'pnpm test', startedAt: Date.now() },
    })
    await wrapper.find('[data-testid="activity-strip-text-bash"]').trigger('pointerenter')
    // vi.waitFor 轮询断言（替代固定 260ms 盲等）：HoverCard open-delay（150ms）+ portal 渲染
    // 完成即通过，CPU 忙时自适应延长，不赌固定余量
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="activity-strip-detail-body-bash"]')?.textContent).toBe('pnpm test')
    }, { interval: 1 })
    expect(document.querySelector('[data-testid="activity-strip-detail-bash"]')?.textContent).toContain(
      t('panel.message.bashCommandLabel'),
    )
    wrapper.unmount()
    document.querySelector('[data-testid="activity-strip-detail-bash"]')?.remove()
  })

  it('turn=dispatching → 三点等待行（demo chat spec 裁决 3A：等待首包阶段，accent 圆点 ×3 错峰跳动）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'dispatching', compacting: false, bash: false } })
    const row = wrapper.find('[data-testid="activity-strip-row-waiting"]')
    expect(row.exists()).toBe(true)
    expect(wrapper.find('[data-testid="activity-strip-text-waiting"]').text()).toBe('等待响应')
    // 三点（.wait-dots 容器 + 3 个 i 圆点），不渲染呼吸弧——首包到达后由 TurnMeta「工作中」行接棒
    const dots = wrapper.find('[data-testid="activity-strip-dots-waiting"]')
    expect(dots.exists()).toBe(true)
    expect(dots.findAll('i')).toHaveLength(3)
    expect(row.find('.animate-loader-spin').exists()).toBe(false)
    wrapper.unmount()
  })

  it('turn=settling（无 compacting/bash）→ settling 行出现（R3-U1：D6 表行 4 活动条列，收尾窗口不回到无指示）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'settling', compacting: false, bash: false } })
    const row = wrapper.find('[data-testid="activity-strip-row-settling"]')
    expect(row.exists()).toBe(true)
    // 文案复用 dispatching key「思考中…」（P-1 探针 V8 校准点：P95 > 2s 常态化则换「收尾中…」）
    expect(wrapper.find('[data-testid="activity-strip-text-settling"]').text()).toBe('思考中…')
    expect(row.find('.animate-loader-spin').exists()).toBe(true)
    wrapper.unmount()
  })

  it('turn=generating → 不渲染行（streaming 本体由 TurnMeta「工作中」承担，D6 活动条列）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'generating', compacting: false, bash: false } })
    expect(wrapper.find('[data-testid="activity-strip"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('ActivityStrip · 横线分隔行族形态（compacting 降级回归 + D3 增强规格 / A4+A7）', () => {
  /** 构造派生视图条目（lane/state 双维决定是否计入待发 chip） */
  function entry(messageId: string, state: DeliveryFrameEntry['state'], lane: DeliveryFrameEntry['lane']): DeliveryFrameEntry {
    return { messageId, preview: messageId, state, lane }
  }

  it('compacting 行降级回归横线分隔行族：content-col/system-notice 保留、无通栏带痕迹、两条渐隐横线', async () => {
    const { wrapper, row } = await mountCompactingStrip()
    // 降级回归本族（2026-09-16 D4 裁决）：通栏活动带形态（-mx-5 通栏 / accent-soft 底 /
    // border-y）全部摘除，与 bash/thinking/settling 行共用横线分隔行 DOM。
    // 断言随 6d6ebb905 渐变 hairline 形态更新
    expect(row.classes()).toContain('content-col')
    expect(row.classes()).toContain('system-notice')
    expect(row.classes()).not.toContain('bg-[var(--accent-soft)]')
    expect(row.classes()).not.toContain('border-y')
    expect(row.classes()).not.toContain('border-hairline')
    expect(row.classes()).not.toContain('-mx-5')
    expect(row.classes()).toContain('py-1.5')
    // 两条渐隐横线（组件每行左右各一条 .h-px，断言随 6d6ebb905 渐变 hairline 形态更新）
    const lines = row.findAll('.h-px')
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line.classes()).toContain('flex-1')
      expect(line.classes()).toContain(FADE_LINE_CLASS)
    }
    // 呼吸弧：15px + accent（M3c demo .run-ic 复刻，替换原 Loader2 13px neutral-mid spinner）
    // 两层形态（[perf:animation]）：testid 外层 = size-[15px] 提层包装，内层 = animate-loader-spin + text-accent
    const loader = row.find('.animate-loader-spin')
    expect(loader.exists()).toBe(true)
    expect(loader.classes()).toContain('text-accent')
    expect(loader.element.parentElement?.className).toContain('size-[15px]')
    expect(loader.element.parentElement?.className).toContain('[transform:translateZ(0)]')
    // 主文案（文本容器首个 span）：text-base / neutral-mid / fw-mid（demo .think .t-name）
    const main = row.find('[data-testid="activity-strip-text-compacting"] > span')
    expect(main.classes()).toContain('text-[length:var(--text-base)]')
    expect(main.classes()).toContain('text-neutral-mid')
    expect(main.classes()).toContain('[font-weight:var(--fw-mid)]')
    wrapper.unmount()
  })

  it('count 口径：只计内核派生视图里「非 direct 且未 delivered」条目（direct 待确认气泡与已送达不计数）', async () => {
    setProjection(SID, [
      entry('u1', 'queued', 'queued'),
      entry('u2', 'delivering', 'steer'),
      // direct（直发路径）的乐观气泡原位保留（不进队列区，D7），不计入
      entry('d1', 'delivering', 'direct'),
      // 已送达：transcript 权威已入流，不计入
      entry('d2', 'delivered', 'steer'),
    ])
    const wrapper = await mountStrip({ occupancy: { turn: 'idle', compacting: true, bash: false } })
    const hint = wrapper.find('[data-testid="activity-strip-flush-hint-compacting"]')
    expect(hint.exists()).toBe(true)
    // 文案 = 同键同参解析结果，不锁措辞（计数错误如把 direct/已送达计入 = 4，两侧文案即不等）。
    // locale 双侧均有真实键定义，断言解析的是真实文案而非裸 key 回退
    expect(hint.text()).toBe(t('panel.message.compactingQueueChip', { count: 2 }))
    // chip 形态：mono text-3xs + border-strong 描边（替代原副文案长句的「·」拼接）
    expect(hint.classes()).toContain('font-mono')
    expect(hint.classes()).toContain('text-[length:var(--text-3xs)]')
    expect(hint.classes()).toContain('border-border-strong')
    // 主文案与 chip 之间无「·」分隔（原副文案长句形态已清除）
    expect(wrapper.find('[data-testid="activity-strip-row-compacting"]').text()).not.toContain('·')
    wrapper.unmount()
  })

  it('count=0：chip 不渲染，行仍在（压缩状态本身独立成立，A4）', async () => {
    setProjection(SID, [entry('d1', 'delivering', 'direct')])
    const { wrapper, row } = await mountCompactingStrip()
    expect(wrapper.find('[data-testid="activity-strip-flush-hint-compacting"]').exists()).toBe(false)
    expect(row.text()).not.toContain('·')
    wrapper.unmount()
  })

  it('bash/thinking/settling 行与 compacting 行同构：system-notice + content-col + 双渐隐横线', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: false, bash: true },
      executingBash: { command: 'pnpm test', startedAt: Date.now() },
    })
    const bashRow = wrapper.find('[data-testid="activity-strip-row-bash"]')
    expect(bashRow.exists()).toBe(true)
    expect(bashRow.classes()).toContain('system-notice')
    expect(bashRow.classes()).toContain('content-col')
    expect(bashRow.classes()).not.toContain('bg-[var(--accent-soft)]')
    // 两条渐隐横线（D3：bg-border 纯色 → 两端渐隐 border-strong）
    const bashLines = bashRow.findAll('.h-px')
    expect(bashLines).toHaveLength(2)
    for (const line of bashLines) {
      expect(line.classes()).toContain(FADE_LINE_CLASS)
    }
    // 呼吸弧 15px / accent（M3c；两层形态：size 在提层包装、animate+accent 在内层）
    const loader = bashRow.find('.animate-loader-spin')
    expect(loader.element.parentElement?.className).toContain('size-[15px]')
    expect(loader.classes()).toContain('text-accent')
    // 主文案 text-base/mid/fw-mid（M3c demo .think .t-name）；方案 A 后无内联命令（命令在悬停详情），行内仅短语 + elapsed meta
    const main = bashRow.find('[data-testid="activity-strip-text-bash"] > span')
    expect(main.classes()).toContain('text-[length:var(--text-base)]')
    expect(main.classes()).toContain('[font-weight:var(--fw-mid)]')
    expect(bashRow.find('[data-testid="activity-strip-text-bash"] .font-mono').exists()).toBe(true)

    wrapper.unmount()
  })

  it('主文案 key 分档：manual→压缩中（band 内）、threshold→正在自动压缩上下文（A7）', async () => {
    const manual = await mountStrip({ occupancy: { turn: 'idle', compacting: true, bash: false } })
    expect(manual.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('压缩中')
    manual.unmount()
    const auto = await mountStrip({
      occupancy: { turn: 'idle', compacting: true, bash: false },
      reason: 'threshold',
    })
    expect(auto.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('正在自动压缩上下文')
    auto.unmount()
  })
})

describe('ActivityStrip · 优先级堆叠与互斥（P2）', () => {
  it('compacting + bash 并存 → 两行堆叠且 compacting 在上（DOM 顺序断言）', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'idle', compacting: true, bash: true },
      executingBash: { command: 'ls -la', startedAt: Date.now() },
    })
    const rows = wrapper.findAll('[data-testid^="activity-strip-row-"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].attributes('data-testid')).toBe('activity-strip-row-compacting')
    expect(rows[1].attributes('data-testid')).toBe('activity-strip-row-bash')
    wrapper.unmount()
  })

  it('compacting 时 turn=dispatching → 只渲染 compacting 行（等待行不与压缩行重复堆叠）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'dispatching', compacting: true, bash: false } })
    const rows = wrapper.findAll('[data-testid^="activity-strip-row-"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].attributes('data-testid')).toBe('activity-strip-row-compacting')
    expect(wrapper.find('[data-testid="activity-strip-row-waiting"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('bash 时 turn=dispatching → 只渲染 bash 行', async () => {
    const wrapper = await mountStrip({
      occupancy: { turn: 'dispatching', compacting: false, bash: true },
      executingBash: { command: 'sleep 1', startedAt: Date.now() },
    })
    const rows = wrapper.findAll('[data-testid^="activity-strip-row-"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].attributes('data-testid')).toBe('activity-strip-row-bash')
    wrapper.unmount()
  })

  it('settling + compacting → 仅 compacting 行（R3-U1 幂等：settling 与 compacting 并存不重复堆叠）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'settling', compacting: true, bash: false } })
    const rows = wrapper.findAll('[data-testid^="activity-strip-row-"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].attributes('data-testid')).toBe('activity-strip-row-compacting')
    expect(wrapper.find('[data-testid="activity-strip-row-settling"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('ActivityStrip · 全 idle 不渲染（P3）', () => {
  it('occupancy 全 idle + 无 executingBash → 容器不存在（G3：无占用 = 无活动条）', async () => {
    const wrapper = await mountStrip({ occupancy: { turn: 'idle', compacting: false, bash: false } })
    // v-if=false 渲染注释占位节点：容器与任意行均不存在
    expect(wrapper.find('[data-testid="activity-strip"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid^="activity-strip-row-"]')).toHaveLength(0)
    wrapper.unmount()
  })
})

describe('ActivityStrip × MessageStream 集成 · 迁移收尾（P4）', () => {
  /** mount MessageStream（真实 chat store 驱动 occupancy；照既有 MessageStream 集成测试的 mountStream 模式） */
  async function mountStream(sessionId: string) {
    const wrapper = mount(MessageStream, {
      props: { sessionId },
      attachTo: document.body,
      global: { plugins: [createPinia()] },
    })
    await nextTick()
    await nextTick()
    return wrapper
  }

  it('dispatching 空窗：TurnMeta 旧占位不再渲染 + ActivityStrip 三点等待行接管（裁决 3A）', async () => {
    // store 取用必须在 mountStream 之后（mount 时 app 安装新 pinia 并 setActivePinia，
    // 先取会拿到 beforeEach 的旧实例，写入不传导——同既有集成测试 P3 模式）
    const wrapper = await mountStream(SID)
    const chat = useChatStore()
    // 制造 dispatching 空窗的对话流形态：user 已入流（空 turn，assistants=[]）、message_start 未到
    chat.appendUser(SID, [{ type: 'text', text: '刚发出的消息' }], 'm-activity-1')
    chat.setOccupancy(SID, { turn: 'dispatching', compacting: false, bash: false })
    await nextTick()
    await nextTick()

    // 旧渲染点清理：空 turn 不再渲染 TurnMeta 占位（原 isPendingPlaceholder「思考中」+ spinner）
    expect(wrapper.find('[data-testid^="turn-meta-"]').exists()).toBe(false)
    // 新渲染位：对话流尾部活动条三点等待行（「已发送、等待首个 token」阶段）
    expect(wrapper.find('[data-testid="activity-strip-row-waiting"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="activity-strip-text-waiting"]').text()).toBe('等待响应')
    wrapper.unmount()
  })

  it('compacting 指示迁入：occupancy compacting → 活动条压缩行（原 compacting 浮层渲染点已删除）', async () => {
    const wrapper = await mountStream(SID)
    const chat = useChatStore()
    chat.setOccupancy(SID, { turn: 'idle', compacting: true, bash: false })
    chat.setCompactingReason(SID, 'manual')
    await nextTick()
    expect(wrapper.find('[data-testid="activity-strip-row-compacting"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="activity-strip-text-compacting"]').text()).toBe('压缩中')
    wrapper.unmount()
  })

  it('executingBash 瞬时行迁入：message.bashStart 帧 → 活动条 bash 行；bashResult 后消失', async () => {
    const wrapper = await mountStream(SID)
    const chat = useChatStore()
    // ephemeral 通道（bash-effects 模块级分区）：bashStart 置 executingBash（不进 messages）
    chat.applyMessageEvent(SID, { type: 'message.bashStart', payload: { sessionId: SID, command: 'pnpm lint', excludeFromContext: false, timestamp: Date.now() } })
    await nextTick()
    const bashRow = wrapper.find('[data-testid="activity-strip-row-bash"]')
    expect(bashRow.exists()).toBe(true)
    // 方案 A：命令原文不内联（悬停详情承载），行内只有「正在执行」+ elapsed
    expect(wrapper.find('[data-testid="activity-strip-text-bash"]').text()).not.toContain('pnpm lint')
    // 旧渲染点清理：原 executing-bash-notice testid 不应再出现（行已迁 ActivityStrip）
    expect(wrapper.find('[data-testid="executing-bash-notice"]').exists()).toBe(false)

    // bashResult 终态 → executingBash 清 → bash 行消失（全 idle 时整条活动条不渲染）
    chat.applyMessageEvent(SID, { type: 'message.bashResult', payload: { sessionId: SID, command: 'pnpm lint', output: 'ok', exitCode: 0, cancelled: false, timestamp: Date.now() } })
    await nextTick()
    expect(wrapper.find('[data-testid="activity-strip"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('fork notice 定位：活动条与 fork notice 同为文档流，活动条在前（fork notice 排对话流尾部之后）', async () => {
    const { feedRef } = useForkNoticeFeed()
    const wrapper = await mountStream(SID)
    const chat = useChatStore()
    // 压缩中 + 一条 fork notice：文档序应为 ActivityStrip → ForkNotice（fork notice 定位结论：
    // 生产路径 fork notice 是 Virtualizer 之后的文档流 block，按文档序自然堆叠在活动条之后，
    // 不依赖任何 absolute 基线——定位链已随 D6 死路径清理删除）
    chat.setOccupancy(SID, { turn: 'idle', compacting: true, bash: false })
    feedRef.value = new Map(feedRef.value).set(SID, [{ id: 1, newSessionId: 'sess-branch-1', branchName: 'fix-branch' }])
    await nextTick()
    await nextTick()

    const strip = wrapper.find('[data-testid="activity-strip"]').element
    const notice = wrapper.find('.fork-notice').element
    expect(strip).toBeDefined()
    expect(notice).toBeDefined()
    // DOCUMENT_POSITION_FOLLOWING：notice 在 strip 之后（文档序）
    expect((strip.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    wrapper.unmount()
  })
})

describe('ActivityStrip · i18n key 完整（P5）', () => {
  /** 直接 import 双侧 locale 模块断言嵌套键（locale 为纯 `export default {}`，可安全导入）——
   *  替代原 readFileSync + 精确文本行镜像（镜像实现把源码格式当契约，格式扰动即误红）。 */
  const ZH_MESSAGE: Record<string, unknown> = zhPanel.message
  const EN_MESSAGE: Record<string, unknown> = enPanel.message

  it('compressing/autoCompressing/compactingQueueChip/executingBash/executingBashElapsed/bashCommandLabel/dispatching/waitingResponse 在 zh/en locale 均定义', () => {
    for (const key of [
      'compressing',
      'autoCompressing',
      'compactingQueueChip',
      'executingBash',
      'executingBashElapsed',
      'bashCommandLabel',
      'dispatching',
      'waitingResponse',
    ]) {
      expect(ZH_MESSAGE[key], `panel.message.${key} 缺 zh-CN 定义`).toEqual(expect.any(String))
      expect(EN_MESSAGE[key], `panel.message.${key} 缺 en-US 定义`).toEqual(expect.any(String))
    }
  })

  it('被迁出的 TurnMeta 占位 key（panel.message.thinking）已随占位删除同批清扫（防复活）', () => {
    expect(ZH_MESSAGE.thinking).toBeUndefined()
    expect(EN_MESSAGE.thinking).toBeUndefined()
  })
})
