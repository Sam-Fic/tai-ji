/**
 * GUI 组件渲染 E2E —— Playwright + Electron + mock 层。
 *
 * 验证 GUI 渲染协议的**对话流内**链路（tool result 路径）：
 *
 * 路径 B（tool result __gui__）:
 *   mock tool_call_end 携带 details.__gui__ → 回合 chevron 展开后聚合块摘要行（折叠态聚合块
 *   不渲染，chat-turn-fold-redesign）→ 工具单步行 → 进右抽屉 toolCall tab
 *   ToolCallDetailPanel extractGui 提取（原 Block.vue 挂点已随 chat-flow-process-aggregate
 *   D1 退役、420px 浮层 AggregateToolDetailDrawer 已随 2026-11-28 右抽屉 tab 裁决退役删除，
 *   提取链由右抽屉 toolCall tab 面板承接）→ GuiComponentRenderer 路由 → card 嵌套 progress-bar + stats-line 渲染
 *
 * [R3 退役 2026-09-15] 路径 A ×2（extension:widgetGui → SideDrawer terminal/browser
 * tab 渲染）已删除：SideDrawer 内 gui-stats-line / gui-list-tree testid 已不存在
 * （widgetGui 渲染链路改版），断言永挂。git 可追溯。
 *
 * [改写 2026-09-16 composer-task-tray] widgetGui 的渲染消费端由「对话流 WidgetArea pill」
 * 迁至「composer 任务托盘 widget 区」（设计 docs/design/composer-task-tray.md——已删除，git 可追溯——D3/D11；
 * 托盘为 widget 唯一消费端，pill 组件与 `widget-area`/`widget-pill` testid 已退役）。
 * **本 spec 不再承载 widgetGui 消费端断言**，原因是 mock 层不可达该链路：
 * mock 推帧走 `packages/core/src/transport/mock/index.ts` 的 `pushSession`
 * （只调 `events.dispatchSession`，session 通道），而 ViewHostStore 的消费者
 * （ExtensionHost bridge，useExtensionHostBridge）经 `onCrossSession` 订阅、由
 * route-inbound 的 crossSession 分发路径投递——mock 不进 route-inbound，故 mock 层下
 * `extension:widgetGui` 永远到不了 ViewHostStore（同现象可用 status-bar 空态独立复核）。
 * 修复点（出 e2e 领地，登记为 blocker）= pushSession 增补 route-inbound 同款
 * crossSession 分发路径；修复前 widgetGui 消费端的端到端断言落在 **真实进程层**
 * `e2e/tasks-drawer-real.spec.ts` R2（真 runtime + 真 WS 帧 + 真 route-inbound：断言
 * 托盘 widget icon/badge 出现 + 面板 tab-bar 双段渲染）。
 * 保留范围：对话流内联 `__gui__`（tool call 记录，设计明文不退役）——下方路径 B 用例不变。
 *
 * mock 层数据流：VITE_MOCK=true → chat.send → run-send-stream 自动推送
 * tool_call_end(含 __gui__) + extension:widgetGui × 2（后者当前不可达托盘，见上）。
 *
 * 运行：npx playwright test e2e/gui-components.spec.ts
 */
import { test, expect } from './fixtures/launch-app'

/**
 * 激活 s3 session（「API 性能优化」，空 session 发消息后进入流式）。
 * 与 state-tearing.spec.ts 相同的 activateSession 策略——已验证能成功发消息。
 */
async function activateSession(page: import('@playwright/test').Page): Promise<void> {
  // 侧栏默认 activeTab=sessions，直接等目标 session 可见（不点「会话」tab：icon-only 模式下
  // accessible name 被计数徽标文本抢占，见 v6-shell-baseline.spec.ts activateSession 注释）
  // 5b13f3f59（基线内）起默认项目组缺省收起（localStorage 记忆）——会话行不进 DOM 时先展开组
  if (!(await page.getByText('API 性能优化').first().isVisible().catch(() => false))) {
    await page.getByTestId('default-project-head').click().catch(() => {});
    await expect(page.getByText('API 性能优化').first()).toBeVisible({ timeout: 10_000 });
  }

  await expect(page.getByText('API 性能优化')).toBeVisible({ timeout: 10_000 })
  await page.getByText('API 性能优化').click()
  await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 5_000 })
}

/**
 * 发送消息并等待流式完成。
 * mock run-send-stream 推送序列：message_start → thinking → tool_call_end(含 __gui__)
 * → extension:widgetGui × 2 → text_delta → file_changes → complete。
 *
 * 等待 complete 的信号：stop-btn 消失（isGenerating=false）。
 */
async function sendMessageAndWaitComplete(page: import('@playwright/test').Page): Promise<void> {
  const input = page.getByRole('textbox')
  await input.click()
  await input.pressSequentially('GUI 测试')
  await input.press('Enter')
  // 等 busy → idle（mock complete 后 isGenerating=false → stop-btn 消失）。
  // stop-btn 可能出现得很快又消失（mock 流式快），用 toHaveCount(0) + 长 timeout 兜底。
  // 注意：此处 .catch(() => {}) 非关键断言——stop-btn 可能闪现太快 3s 内没看到。
  // 真实的「消息未发出」失败由下方 `已处理` 文案断言兜底（mock canned reply 才含该词）。
  const stopBtn = page.locator('.stop-btn')
  await expect(stopBtn).toBeVisible({ timeout: 3_000 }).catch(() => {})
  await expect(stopBtn).toHaveCount(0, { timeout: 30_000 })
  // 等 assistant 回复内容可见（mock canned reply 含「已处理」）。.first() + 20s 对齐
  // v6-shell-baseline.spec.ts sendMessageAndWaitComplete 的成熟模式：turn-rail 摘要也含
  // 「已处理」（多匹配），且并发负载下 mock 流式可能较慢
  await expect(page.getByText(/已处理/).first()).toBeVisible({ timeout: 20_000 })
}

test.describe('GUI 组件渲染 E2E', () => {
  test('harness smoke：Electron app 加载首窗口 + 关键交互元素', async ({ page }) => {
    await expect(page).toHaveTitle(/太极|TaiJi/)
    // 首屏关键交互元素：composer 输入区（title 由 App.vue 设 i18n app.title：zh=太极 / en=TaiJi；
    // 原「会话」tab 断言移除——icon-only 模式下 accessible name 被计数徽标抢占，见
    // v6-shell-baseline.spec.ts activateSession 注释）
    await expect(page.getByTestId('app-shell')).toBeVisible({ timeout: 10_000 })
  })

  test('路径 B: tool result __gui__ → 聚合块成员行 → 右抽屉 toolCall tab 富渲染 card（chat-flow-process-aggregate D1/D4 形态适配：Block.vue 退役，420px 浮层 AggregateToolDetailDrawer 已随 2026-11-28 右抽屉 tab 裁决退役删除，__gui__ card 经聚合块单步行 → ToolCallDetailPanel 富渲染通道渲染）', async ({ page }) => {
    await activateSession(page)
    await sendMessageAndWaitComplete(page)

    // 聚合块形态（D1）：回合落成转折叠（chat-turn-fold-redesign）——trace 区只留末位正文，
    // 聚合块不渲染；先点 TurnMeta chevron（.chev，TurnMeta.vue 展开入口标记）展开回合，
    // 聚合块摘要行才进 DOM。再点摘要行展开该段全量（思考行 + 工具组 + 单步行，组头纯标题
    // 无折叠入口，成员逐行全可见——无 run-group-header / tool-block-header 旧锚点）
    const chevron = page.locator('.chev').first()
    await expect(chevron).toBeVisible({ timeout: 15_000 })
    await chevron.click()
    const summaryRow = page.locator('[data-testid="agg-summary-row"]').first()
    await expect(summaryRow).toBeVisible({ timeout: 10_000 })
    await summaryRow.click()
    await expect(page.locator('[data-testid="agg-expanded"]').first()).toBeVisible({ timeout: 10_000 })

    // 点首个单步行（mock 推了 toolName='read'）→ 进右抽屉 toolCall tab（成员行 open-detail →
    // chatViewDeps.openDrawer('toolCall') → core selectToolCall：写选中态 + drawerControl.open，
    // 一步到位开抽屉并切 tab，无需再点 tab 图标；面板根 testid = tool-call-detail）
    const toolRow = page.getByTestId('agg-tool-row').first()
    await expect(toolRow).toBeVisible({ timeout: 10_000 })
    await toolRow.click()
    await expect(page.getByTestId('tool-call-detail')).toBeVisible({ timeout: 10_000 })

    // 展开后 guiComponent 渲染出 card（mock details.__gui__ = card 嵌套 progress-bar + stats-line）
    // card 存在（递归渲染导致 gui-component-renderer 有多个，直接断言 gui-card 更精确）
    const card = page.getByTestId('gui-card')
    await expect(card).toBeVisible({ timeout: 5_000 })
    await expect(card).toContainText('CI Pipeline')

    const progressBar = page.getByTestId('gui-progress-bar')
    await expect(progressBar).toBeVisible()
    await expect(progressBar).toContainText('build')
    await expect(progressBar).toContainText('7')
    await expect(progressBar).toContainText('8')

    const statsLine = page.getByTestId('gui-stats-line')
    await expect(statsLine).toBeVisible()
    await expect(statsLine).toContainText('turns')
    await expect(statsLine).toContainText('15')
  })
})
