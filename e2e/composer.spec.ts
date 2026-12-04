/**
 * Composer E2E —— 渲染 + 「添加内容」菜单入口（01-chat-panel-composer.md §2（Composer））。
 *
 * [R3 退役 2026-09-15] CF-2/CF-3（# 文件候选 inline 触发/过滤/chip 插入）已删除：
 * composer 符号体系已改为 # session / $ file（ComposerInput.vue session-trigger / file-trigger），
 * 敲 #auth 触发 session 候选而非文件候选，断言永挂。git 可追溯。
 *
 * 覆盖用例：
 * - E2E-CF-1: composer 渲染（输入区可见）+ 工具条左簇任务托盘挂载（D1）
 * - E2E-CF-4: + 菜单含「附件」「图片」「命令」，不含「文件」「引用」
 * - E2E-CF-5: landing 态显示「添加内容」按钮，菜单含「附件」「图片」但不含「命令」；托盘为 0（D1）
 * - E2E-CF-6: 非默认模式会话（launchPresetId='builtin:session-dispatch'）→ 只读模式 chip +
 *   流顶声明行（u4/u5 已落地，本用例为回归断言——见下方用例注释）
 * - E2E-CF-7: 对话流激活 session 后，+ →「附件」→ file chip 插入输入区且路径与 mock 选择结果一致
 *
 * [2026-09-16 composer-task-tray] 工具条结构断言复核：托盘插在 `+ 添加` 菜单之后、
 * composer.toolbar 挂载点之前（设计 D1），不改变本 spec 原有断言范围（输入区 / + 菜单 portal
 * dialog / landing 判据均不受影响）；新增的两条挂载断言 = 托盘在 composer-bar 的挂载与
 * 隐藏判据（`v-if="sessionId"`，与 ComposerMetricsAggregate 同口径）。
 *
 * 约束（见 00-overview.md §6）：
 * - CommandPopover portal 到 body，全局查命令 button
 * - SegmentedTab 按钮文本带计数，用正则前缀匹配
 */
import path from 'node:path'
import os from 'node:os'
import { test, expect } from './fixtures/launch-app'

/**
 * 激活 session（panel variant composer 出现在对话流下方）。
 * 用 s3「API 性能优化」（空消息 session，验证欢迎语）——避免 s1 的复杂流式干扰。
 * 侧栏默认 activeTab=sessions，直接等目标 session 可见后点选——不点「会话」segmented tab
 * （icon-only 模式下其 accessible name 被计数徽标文本抢占，定位时序脆弱，详见
 * v6-shell-baseline.spec.ts activateSession 注释）。
 */
async function activateSession(page: import('@playwright/test').Page): Promise<void> {
  // 5b13f3f59（基线内）起默认项目组缺省收起（localStorage 记忆）——会话行不进 DOM 时先展开组
  if (!(await page.getByText('API 性能优化').first().isVisible().catch(() => false))) {
    await page.getByTestId('default-project-head').click().catch(() => {});
    await expect(page.getByText('API 性能优化').first()).toBeVisible({ timeout: 10_000 });
  }

  await expect(page.getByText('API 性能优化')).toBeVisible({ timeout: 10_000 })
  await page.getByText('API 性能优化').click()
  // 等 composer 渲染（panel variant）
  await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 5_000 })
}

test.describe('Composer 渲染与菜单入口 E2E', () => {
  test('harness smoke：Electron app 加载首窗口', async ({ page }) => {
    await expect(page).toHaveTitle(/太极|TaiJi/)
  })

  test('E2E-CF-1: composer 渲染（输入区可见可聚焦）+ 任务托盘挂载', async ({ page }) => {
    await activateSession(page)
    await page.getByRole('textbox').click()
    await expect(page.getByRole('textbox')).toBeFocused()
    // 工具条左簇任务托盘（D1 挂载点）：session 态可见，随 Composer 实例化（per-session 归属）
    await expect(page.getByTestId('composer-tray')).toBeVisible({ timeout: 5_000 })
  })

  test('E2E-CF-4: + 菜单含「附件」「图片」「命令」（无文件/引用入口）', async ({ page }) => {
    await activateSession(page)
    // [2026-10-19 左簇浮层优化后形态] 触发钮原生 title 退役、改 aria-label
    // （AddMenuPopover.vue :aria-label="t('panel.composer.addContent')"），按 role + name 定位
    await page.getByRole('button', { name: /添加内容/ }).click()
    // + 菜单 portal 到 body 渲染为 dialog。在 dialog 范围内断言，避免匹配侧边栏「文件」tab。
    // 命令项 accessible name 含 hint「/」（命令 /），用正则前缀匹配
    const menu = page.getByRole('dialog')
    await expect(menu.getByRole('button', { name: /^附件/ })).toBeVisible({ timeout: 5_000 })
    await expect(menu.getByRole('button', { name: /^图片/ })).toBeVisible()
    await expect(menu.getByRole('button', { name: /^命令/ })).toBeVisible()
    // 不含「文件」（改走 inline）和「引用」（@ 废弃）
    expect(await menu.getByRole('button', { name: /文件/ }).count()).toBe(0)
    expect(await menu.getByRole('button', { name: /引用/ }).count()).toBe(0)
  })

  /**
   * [u4/u5 已落地：回归断言] u4（mode-visibility-chip，edc77ccf4）/ u5（mode-declaration-row，
   * 43c74c438）均已落地，两条 testid 在 DOM 存在，本用例为回归防线。
   *
   * 数据依赖：mock fixture s3（「API 性能优化」）带 launchPresetId='builtin:session-dispatch'，
   * 且 mock preset 域返回内置模式目录（含 builtin:full / builtin:session-dispatch）——
   * 二者缺一都会让「非默认模式」派生判据落到「未加载不渲染 / 模式已删除」分支。
   * 判据（设计 D5）：渲染 ⇔ session.launchPresetId !== presetStore.defaultPresetId（mock 下
   * defaultPresetId='builtin:full'）→ s3 满足；默认模式会话的反向断言由 u4/u5 单测覆盖。
   */
  test('E2E-CF-6: 非默认模式会话渲染只读模式 chip + 流顶声明行', async ({ page }) => {
    await activateSession(page)
    // composer meta 行只读模式 chip（带锁，不可切换）
    await expect(page.getByTestId('preset-chip')).toBeVisible({ timeout: 5_000 })
    // 对话流首屏声明行（renderer 派生行，零 token；锚在流顶，不随滚动消失）
    await expect(page.getByTestId('mode-declaration-row')).toBeVisible({ timeout: 5_000 })
  })

  test('E2E-CF-7: 对话流 + 菜单选择附件后插入路径一致的 file chip', async ({ electronApp, page }) => {
    await activateSession(page)
    const filePath = path.join(os.tmpdir(), 'taiji-e2e-attachment.txt')
    await electronApp.evaluate(({ ipcMain }, pickedPath) => {
      ipcMain.removeHandler('pick-file')
      ipcMain.handle('pick-file', async () => ({ canceled: false, path: pickedPath }))
    }, filePath)

    await page.getByRole('button', { name: /添加内容/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: /^附件/ }).click()

    const fileChip = page.getByRole('textbox').locator('[data-chip-type="file"]')
    await expect(fileChip).toBeVisible()
    await expect(fileChip).toHaveAttribute('data-chip-path', filePath)
  })

  test('E2E-CF-5: landing 态显示「添加内容」按钮（仅附件/图片，无命令）+ 托盘为 0', async ({ page }) => {
    // 不激活 session，保持 landing 态。等 landing composer 渲染
    await expect(page.getByTestId('new-task-landing')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 10_000 })
    // 任务托盘与指标聚合按钮同判据（D1）：landing 无 session → 不挂载（零视觉噪音）
    await expect(page.getByTestId('composer-tray')).toHaveCount(0)
    // landing 保留附件/图片入口，仅隐藏会话专属的「命令」项
    await page.getByRole('button', { name: /添加内容/ }).click()
    const menu = page.getByRole('dialog')
    await expect(menu.getByRole('button', { name: /^附件/ })).toBeVisible({ timeout: 5_000 })
    await expect(menu.getByRole('button', { name: /^图片/ })).toBeVisible()
    await expect(menu.getByRole('button', { name: /^命令/ })).toHaveCount(0)
  })
})
