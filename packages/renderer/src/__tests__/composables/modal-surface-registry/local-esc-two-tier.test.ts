/**
 * 局部表面两档对照基线（display-containers §6.7 局部表面 Esc 消费方登记 / §8.2 验收条款 2）。
 *
 * 对账语义（§6.7 R6 判据轴：按相对编排器执行序分档）：
 * - **先行档八成员**（CommandPopover / AmbiguousFilePopover / ScheduleForm / PlanCommentPopover /
 *   useFlatListNav / SessionList 创建输入 / ProjectGroup 重命名输入 / FindBar）：消费即
 *   preventDefault（defaultPrevented 约定）——逐成员真实事件驱动断言（输入框两成员的事件驱动
 *   覆盖在 session-list-project-groups.test.ts 的 Esc 取消用例）；
 * - **后行档 SessionList**（window bubble 注册晚于编排器，preventDefault 不可达）：入聚合让位
 *   （yieldsEsc ✓），开合态绑定**删除确认态本体**（SessionItem 后代确认态 ∪ folderConfirmingCwd）
 *   ——反向断言 escCount 广播计数器不参与聚合（误绑 = 全局 Esc 死键）。
 * - **全仓重扫门禁（护栏机器承载，集成门控组）**：scanEscConsumers 三形态全仓扫描
 *   （@keydown.esc / @keydown.escape / 'Escape'），命中必须已登记或在下方豁免清单
 *   （各有归宿：编排器本体 / 所有权第 2 层输入编辑态 / 未收编模态族 / 模态内消费方）——
 *   「新增消费方不登记即红」机器防线。全仓源文件扫描属重负载（负载态耗时无稳定上界，
 *   判据见 docs/TEST-STRATEGY.md「新写测试判据」节），挂 TAIJI_TEST_INTEGRATION 门控：
 *   本地默认跳过，CI / 集成组真跑（门控 SSOT = test-guard/integration-gate.ts）。
 *
 * 三视角：构建者白盒（登记清单全等 + 执行序断言）+ 使用者黑盒（每用例 DOM 断言：浮条/浮层/
 * 确认态按钮的可见性与文案翻转）+ 观察者形态（真实事件序 yield→act 递进）。
 *
 * 测试框架：vitest + @vue/test-utils（真实 KeyboardEvent/MouseEvent，无 fake timer）。
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=app-shell npx vitest run src/__tests__/composables/modal-surface-registry/local-esc-two-tier.test.ts（本文件登记在 domain-map.json app-shell 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick, ref } from 'vue'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionGroup } from '@taiji/shared'
import type { ScheduleDraft, ScheduleQuestion } from '@zhushanwen/extension-protocol'

import {
  LOCAL_ESC_CONSUMERS,
  registerModalSurface,
  anyModalSurfaceYieldsEsc,
  resetModalSurfaceRegistry,
} from '@/composables/features/app/modal-surface-registry'
import { AmbiguousFilePopover, useFlatListNav } from '@taiji/ui'
import { useCommandPopoverKeyboard } from '@/composables/panel/command-popover-keyboard'
import ScheduleForm from '@/components/extension/form/ScheduleForm.vue'
import PlanCommentPopover from '@/components/panel/plan/PlanCommentPopover.vue'
import SessionList from '@/components/sidebar/SessionList.vue'
import { findRepoRoot, scanEscConsumers } from './z-scan-helper'
import { SESSION_MODE_KEY } from '@/composables/features/sidebar/use-sidebar-session-mode'
import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from '../../../../../../test-guard/integration-gate.ts'

function escEvent(): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
}

// ── 对照基线登记（§6.7 扫描清单固化）────────────────────────────────────────

const EXPECTED_IDS = [
  'ambiguous-file-popover',
  'command-popover',
  'find-bar',
  'flat-list-nav',
  'plan-comment-popover',
  'project-group-rename-input',
  'schedule-form',
  'session-list-confirm',
  'session-list-create-input',
]

describe('两档登记清单 ↔ §6.7 扫描清单全等（检查类）', () => {
  it('九成员基线全等：八先行档 prevent-default + 一后行档 aggregate-yield', () => {
    expect(LOCAL_ESC_CONSUMERS.map((e) => e.id).sort()).toEqual(EXPECTED_IDS)
    expect(LOCAL_ESC_CONSUMERS.filter((e) => e.tier === 'first')).toHaveLength(8)
    expect(LOCAL_ESC_CONSUMERS.filter((e) => e.tier === 'second')).toHaveLength(1)
    for (const entry of LOCAL_ESC_CONSUMERS) {
      expect(entry.contract).toBe(entry.tier === 'first' ? 'prevent-default' : 'aggregate-yield')
    }
  })

  it('登记文件在盘且含 Esc 消费点（字面量或模板修饰符形态；后行档另含确认态本体注册键）', () => {
    const root = findRepoRoot()
    for (const entry of LOCAL_ESC_CONSUMERS) {
      const full = join(root, entry.file)
      expect(existsSync(full), entry.file).toBe(true)
      const text = readFileSync(full, 'utf8')
      // 两形态任一：'Escape' 字面量（JS 判定形）或 @keydown.esc/.escape 模板修饰符形
      const hasEscPoint = text.includes("'Escape'") || /@keydown\.esc(?:ape)?[.="'\s]/.test(text)
      expect(hasEscPoint, entry.file).toBe(true)
      if (entry.tier === 'second') expect(text, entry.file).toContain('session-delete-confirm')
    }
  })
})

// ── 全仓重扫门禁（集成门控组）───────────────────────────────────────────────
// 全仓源文件扫描的重负载护栏（e 类，判据见 docs/TEST-STRATEGY.md「新写测试判据」节）：
// 本地默认跳过，CI / 集成组设 TAIJI_TEST_INTEGRATION=1 真跑。护栏语义（漏登即红 +
// 豁免行反向锚）完整保留在本用例，不与 pre-commit / scripts 检查重复（无同源实装）。

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  '全仓三形态重扫' + (INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''),
  () => {
    it('每个 Esc 消费点已登记或在豁免清单（F1-15 护栏机器承载，防漏登回归）', () => {
      const root = findRepoRoot()
      const registeredFiles = new Set(LOCAL_ESC_CONSUMERS.map((e) => e.file))
      // 豁免清单（§6.7 各有归宿，非局部表面两档成员——新增命中落入此处时先判断归宿再登记/豁免）：
      const exempt: Record<string, string> = {
        // 编排器本体（Esc 唯一属主，非局部消费方）
        'packages/renderer/src/composables/features/app/key-orchestrator/orchestrator.ts': 'Esc 唯一属主（编排器本体）',
        // 第 2 层输入编辑态：输入编辑态消费方（各有真实 Esc 语义，不入两档）
        'packages/core/src/domain/composer/dispatch/staging-mode.ts': '第 2 层输入编辑态（staging handleEsc）',
        // provider 分组路由名行内编辑：Esc 取消改名（.stop 不冒泡——弹层 focus-scope 的
        // window 级 Escape 兜底不触发，不参与编排器聚合）
        'packages/ui/src/features/settings/provider/RouteCard.vue': '第 2 层输入编辑态（provider 路由名行内编辑 Esc 取消改名）',
        'packages/renderer/src/components/panel/BrowserPane.vue': '第 2 层输入编辑态（浮层地址栏 @keydown.escape 回填放弃）',
        'packages/renderer/src/components/panel/message-stream/UserBubbleEditComposer.vue':
          '第 2 层输入编辑态（编辑态 Esc 取消编辑；CommandPopover 开启时先经已登记 command-popover 成员消费，组件级 Esc 仅浮层关闭时可达）',
        // 模态内消费方：仅模态开着时可达，编排器经聚合让位不参与
        'packages/renderer/src/components/settings/system/SystemShortcutSection.vue': '模态内消费方（改键录制）',
        // 设置弹层 ModelRoutePage 路由卡行内改名输入：元素级 Esc 取消编辑，.stop 不入 window
        // bubble（防连带触发弹层 focus-scope 的 window 级 Escape 关弹层兜底）
        'packages/ui/src/features/settings/provider/RouteCard.vue': '模态内消费方（路由名行内改名 Esc 取消编辑）',
        // 非模态提示覆盖层：hover 参数卡（仅卡在场时挂 window bubble 监听）按 Esc 只自隐藏，
        // 不 preventDefault 不消费、不入聚合——编排器 Esc 决策不受其影响（u-aggregate-ui 存量）
        'packages/ui/src/features/chat/process-aggregate/SegmentToolRow.vue': '非模态提示覆盖层（Esc 自隐藏 hover 卡，不消费不入聚合）',
        // 重试失败提示卡（auto-retry omitted 折叠卡）：Esc 自隐藏，同 SegmentToolRow 档
        'packages/ui/src/features/chat/process-aggregate/SegmentRetryRow.vue': '非模态提示覆盖层（Esc 自隐藏 hover 卡，不消费不入聚合）',
        // 未收编模态族：模态自消费 + 聚合让位（modal-surface-registry 登记表成员）
        'packages/renderer/src/components/settings/SettingsModal.vue': '未收编模态族（自消费 + 聚合让位）',
        'packages/ui/src/overlays/SearchModal.vue': '未收编模态族（自消费 + 聚合让位）',
        // 远程目录浏览器模态（remote-host-parity F1，桌面）：reka Dialog 模态自消费 Esc——
        // 元素级 @keydown.esc 与 reka Escape-dismiss 同一取消出口（emit cancel → closeOverlay），
        // 聚合让位经 DialogContent 原语注册的 dialog-confirm 成员（yieldsEsc）生效
        'packages/renderer/src/components/new-task/DirectoryBrowserDialog.vue': '未收编模态族（自消费 + 聚合让位）',
        // 设置懒加载错误占位态的自关兜底（宿主 AppShell 装配）：占位表面
        // async-error-fallback-overlay 让位后的消费通道，与 SettingsModal window 兜底同档
        'packages/renderer/src/composables/shell/useSettingsErrorEsc.ts': '未收编模态族（错误占位态自关兜底 + 聚合让位）',
        // 托盘改模型浮卡（popover-content 成员，挂载即开态）：window bubble 自消费 + otherSurfaceYieldsEsc
        // 让位给上层弹层，pending 中只 preventDefault 不关闭——与 useSettingsErrorEsc 同档
        'packages/renderer/src/components/panel/workflow-next/WorkflowSetModelPopover.vue': '未收编模态族（浮卡自消费 + popover-content 聚合让位）',
        // 移动壳浮层（独立壳无 key-orchestrator 聚合；Esc 浮层自关语义，不参与桌面编排器聚合）：
        // sheet 收起（含候选 open 态优先关候选的分支）
        'packages/mobile-renderer/src/features/InputOverlay.vue': '移动壳浮层自消费（Esc 收起 sheet，无桌面聚合）',
        'packages/mobile-renderer/src/features/TimingMenu.vue': '移动壳浮层自消费（Esc 关定时菜单）',
        // 输入候选面板 dismissed（第 2 层输入编辑态同族——Esc 取消候选不关浮层）
        'packages/mobile-renderer/src/features/candidate.ts': '移动壳输入候选浮层（Esc dismissed，第 2 层输入编辑态同族）',
        // 第 2 层输入编辑态：模型路由卡片的内联改名输入，Esc 取消本次编辑（不关任何浮层，
        // 无 preventDefault 聚合语义）——与 UserBubbleEditComposer 同档
        'packages/ui/src/features/settings/provider/RouteCard.vue': '第 2 层输入编辑态（内联改名 Esc 取消编辑）',
        // 独立壳（mobile 壳 packages/mobile-renderer）：不挂桌面 Esc 编排器（key-orchestrator
        // 仅桌面 AppShell 装配）——壳内表面 Esc 语义自足（sheet/菜单/候选各自关闭），
        // 不参与桌面编排器聚合，不入两档登记
        'packages/mobile-renderer/src/features/InputOverlay.vue': '独立壳（mobile）：浮层输入 sheet Esc 收起（候选 open 态优先关候选），无桌面编排器',
        'packages/mobile-renderer/src/features/TimingMenu.vue': '独立壳（mobile）：timing 菜单 Esc 关闭，无桌面编排器',
        'packages/mobile-renderer/src/features/candidate.ts': '独立壳（mobile）：候选列表状态机 Esc 关闭（经 InputOverlay sheet keydown 通路消费），无桌面编排器',
      }
      const hits = scanEscConsumers(root)
      const unaccounted = hits.filter(
        (h) => !registeredFiles.has(h.file) && exempt[h.file] === undefined,
      )
      expect(
        unaccounted,
        `未登记且未豁免的 Esc 消费方（新增局部表面按 §6.7 两档登记；豁免需在 exempt 补行并写明归宿）：\n${unaccounted.map((h) => `${h.file} [${h.form}] ${h.snippet}`).join('\n')}`,
      ).toEqual([])
      // 豁免清单反向锚：清单内文件必须仍有命中（改名/删除后清理豁免行，防腐化）
      const hitFiles = new Set(hits.map((h) => h.file))
      for (const file of Object.keys(exempt)) {
        expect(hitFiles.has(file), `豁免行过期（文件已无 Esc 命中，请清理）：${file}`).toBe(true)
      }
    })
  },
)

// ── 先行档：消费即 preventDefault（真实事件驱动）───────────────────────────

describe('先行档契约：消费 Esc 即 preventDefault（defaultPrevented 约定）', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('useFlatListNav（元素级）：Esc 放出 onEscape 回调且置位 defaultPrevented（DOM 计数）', async () => {
    const escaped = ref(0)
    const wrapper = mount(defineComponent({
      setup() {
        const nav = useFlatListNav({
          getTotal: () => 3,
          onActivate: () => {},
          onEscape: () => {
            escaped.value += 1
          },
        })
        return () =>
          h('div', { 'data-testid': 'navbox', onKeydown: nav.onKeydown }, [
            h('span', { 'data-testid': 'escaped' }, `esc:${escaped.value}`),
          ])
      },
    }))

    const evt = escEvent()
    wrapper.get('[data-testid="navbox"]').element.dispatchEvent(evt)
    expect(evt.defaultPrevented).toBe(true)
    await nextTick()
    expect(wrapper.get('[data-testid="escaped"]').text()).toBe('esc:1')
    wrapper.unmount()
  })

  it('AmbiguousFilePopover（window capture）：浮层候选可见 → Esc 关浮层 + defaultPrevented', async () => {
    const wrapper = mount(AmbiguousFilePopover, {
      props: {
        open: true,
        basename: 'design.md',
        candidates: [{ path: 'docs/design.md', name: 'design.md', type: 'file' }],
      },
      attachTo: document.body,
    })
    await nextTick()
    expect(document.body.textContent).toContain('design.md')

    const evt = escEvent()
    window.dispatchEvent(evt)
    expect(evt.defaultPrevented).toBe(true)
    expect(wrapper.emitted('update:open')).toContainEqual([false])
    wrapper.unmount()
  })

  it('CommandPopover 键盘层（window capture）：候选非空 Esc 关浮层 + defaultPrevented；空态按注记放行', async () => {
    const items = ref([{ name: '/deploy' }])
    const closes = ref(0)
    const wrapper = mount(defineComponent({
      setup() {
        const kb = useCommandPopoverKeyboard<{ name: string }>({
          open: () => true,
          items: () => items.value,
          onSelect: () => {},
          close: () => {
            closes.value += 1
          },
          resetKeys: () => [],
          query: () => 'deploy',
          type: () => 'slash',
          onSelectAndSend: () => {},
        })
        return () =>
          h('div', [
            h('span', { 'data-testid': 'cmd-idx' }, `idx:${kb.activeIndex.value}`),
            h('span', { 'data-testid': 'cmd-closes' }, `closes:${closes.value}`),
          ])
      },
    }))
    expect(wrapper.get('[data-testid="cmd-idx"]').text()).toBe('idx:0')

    const evt = escEvent()
    window.dispatchEvent(evt)
    expect(evt.defaultPrevented, '有候选开着 = 消费').toBe(true)
    await nextTick()
    expect(wrapper.get('[data-testid="cmd-closes"]').text()).toBe('closes:1')

    // §6.7 空态路径注记：候选为空时监听放行 Esc 交 reka 兜底（空态 = 未开无消费）
    items.value = []
    await nextTick()
    const emptyEvt = escEvent()
    window.dispatchEvent(emptyEvt)
    expect(emptyEvt.defaultPrevented, '空态放行').toBe(false)
    await nextTick()
    expect(wrapper.get('[data-testid="cmd-closes"]').text()).toBe('closes:1')
    wrapper.unmount()
  })

  it('ScheduleForm（document capture）：表单可见 → Esc 取消 + defaultPrevented', async () => {
    const draft: ScheduleDraft = {
      kind: 'recurring',
      schedule: '0 9 * * *',
      prompt: '总结昨天的工作进展',
      models: ['m-1'],
      currentModel: 'm-1',
    }
    const question: ScheduleQuestion = { type: 'schedule', question: '确认创建定时任务', initial: draft }
    const wrapper = mount(ScheduleForm, { props: { question }, attachTo: document.body })
    await nextTick()
    expect(wrapper.find('[data-testid="schedule-create-cron-chip-0 9 * * *"]').exists()).toBe(true)

    const evt = escEvent()
    document.dispatchEvent(evt)
    expect(evt.defaultPrevented).toBe(true)
    expect(wrapper.emitted('cancel')).toBeTruthy()
    wrapper.unmount()
  })

  it('PlanCommentPopover（document 级）：划选浮条可见 → Esc 关闭 + defaultPrevented（R6 回先行档锚）', async () => {
    const target = document.createElement('div')
    target.innerHTML = '<p>token 在过期前自动刷新，业务零感知</p>'
    document.body.appendChild(target)
    const wrapper: VueWrapper = mount(PlanCommentPopover, {
      props: { target, disabled: false },
      attachTo: document.body,
    })

    const para = target.querySelector('p')!
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: para,
      anchorOffset: 0,
      focusNode: para,
      focusOffset: 4,
      toString: () => 'token',
      removeAllRanges: vi.fn(),
      getRangeAt: () => ({
        startContainer: para,
        endContainer: para,
        commonAncestorContainer: para,
        getBoundingClientRect: () => ({ left: 100, top: 200, width: 120, height: 20 }),
      }),
    } as unknown as Selection)
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await nextTick()
    expect(document.querySelector('[data-testid="plan-comment-popover"]'), '划选浮条可见').not.toBeNull()

    const evt = escEvent()
    document.dispatchEvent(evt)
    expect(evt.defaultPrevented, '消费即 preventDefault').toBe(true)
    await nextTick()
    expect(document.querySelector('[data-testid="plan-comment-popover"]'), '浮条已关').toBeNull()
    wrapper.unmount()
  })
})

// ── 后行档：SessionList 入聚合绑删除确认态本体 ─────────────────────────────

function makeGroups(): SessionGroup[] {
  return [
    {
      cwd: '/p',
      sessions: [
        { id: 's1', label: '会话 1', cwd: '/p', status: 'idle', lastActiveAt: 1 },
      ],
    },
  ]
}

function mountList(): VueWrapper {
  return mount(SessionList, {
    props: { groups: makeGroups(), activeId: 's1', statusOf: () => 'done' as never },
    attachTo: document.body,
  })
}

describe('后行档契约：SessionList 确认态本体入聚合（yieldsEsc 让位）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetModalSurfaceRegistry()
    document.body.innerHTML = ''
  })

  it('folder 确认态开着 → 聚合让位；无确认态时 escCount 广播不误绑（反向断言）', async () => {
    const wrapper = mountList()
    await nextTick()
    // N8 A/C 双模式（U15 改造）：folder 删除确认态本体移至 C 分组模式组头——切 groups 取确认态载体
    await wrapper.find('[data-testid="session-mode-groups"]').trigger('click')
    await nextTick()
    expect(anyModalSurfaceYieldsEsc(), '挂载未确认 ⇒ 不让位').toBe(false)

    // 反向断言：Esc 广播计数器自增（无确认态）不得触发让位——误绑计数器 = 全局 Esc 死键
    window.dispatchEvent(escEvent())
    await nextTick()
    expect(anyModalSurfaceYieldsEsc(), 'escCount 广播与聚合解耦').toBe(false)

    const btn = wrapper.find('[data-testid="folder-delete-btn"]')
    await btn.trigger('click')
    expect(wrapper.find('[data-testid="folder-delete-btn"]').attributes('title')).toBe('确认删除此文件夹下所有会话？')
    expect(anyModalSurfaceYieldsEsc(), '确认态本体开着 ⇒ 让位').toBe(true)
    wrapper.unmount()
    window.localStorage.removeItem(SESSION_MODE_KEY)
  })

  it('SessionItem 后代归档确认态开着 → 聚合让位（N 后代确认态聚合谓词）', async () => {
    const wrapper = mountList()
    await nextTick()
    // [session-archive D6] 悬停第三钮已从「删除」迁移为「归档」（两段确认 accent 态）
    // ——确认态载体不变（confirming ref 注入聚合集合），title 文案随语义迁移
    const itemArchive = wrapper.find('.session-item button[title="归档"]')
    expect(itemArchive.exists(), 'session 归档按钮在 DOM').toBe(true)

    await itemArchive.trigger('click')
    expect(wrapper.find('.session-item button[title="再次点击确认归档"]').exists(), '确认态 DOM').toBe(true)
    expect(anyModalSurfaceYieldsEsc(), '后代确认态 ⇒ 让位').toBe(true)

    await wrapper.find('.session-item').trigger('mouseleave')
    await nextTick()
    expect(wrapper.find('.session-item button[title="归档"]').exists(), '确认态已复位').toBe(true)
    expect(anyModalSurfaceYieldsEsc(), '确认态清 ⇒ 让位解除').toBe(false)
    wrapper.unmount()
  })

  it('真实事件序：Esc#1 只清确认态（编排器让位）→ Esc#2 才走层级序', async () => {
    // 编排器模拟（window bubble 首位注册 = AppShell 根 setup 位次，先于 SessionList 挂载）
    const decisions: string[] = []
    const onOrchestratorKeydown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (e.defaultPrevented) {
        decisions.push('skip-prevented')
        return
      }
      if (anyModalSurfaceYieldsEsc()) {
        decisions.push('yield')
        return
      }
      decisions.push('act')
    }
    window.addEventListener('keydown', onOrchestratorKeydown)

    const wrapper = mountList()
    await nextTick()
    // N8 A/C 双模式（U15 改造）：确认态载体在 C 分组模式组头——切 groups 后走原事件序断言
    await wrapper.find('[data-testid="session-mode-groups"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="folder-delete-btn"]').trigger('click')
    expect(wrapper.find('[data-testid="folder-delete-btn"]').attributes('title')).toBe('确认删除此文件夹下所有会话？')

    window.dispatchEvent(escEvent())
    expect(decisions, '第一次 Esc：让位（只清确认态）').toEqual(['yield'])

    await nextTick()
    expect(wrapper.find('[data-testid="folder-delete-btn"]').attributes('title'), '确认态已清').toBe('删除')
    expect(anyModalSurfaceYieldsEsc(), 'flush 后聚合已关').toBe(false)

    window.dispatchEvent(escEvent())
    expect(decisions, '第二次 Esc：层级序剥层').toEqual(['yield', 'act'])

    window.removeEventListener('keydown', onOrchestratorKeydown)
    wrapper.unmount()
    window.localStorage.removeItem(SESSION_MODE_KEY)
  })
})
