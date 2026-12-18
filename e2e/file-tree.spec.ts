/**
 * 文件树 E2E —— W8 验收 Wave 完整实现（E2E-1~E2E-4 + T4.x/T6.x）。
 *
 * 数据流（W0 harness）：VITE_MOCK=true + VITE_E2E=true → renderer 走 mock API，
 * session list 含 e2eTestSession（id='e2e-files'，cwd=sample-project），
 * file.tree/git.status/file.read/git.diff 走 mock fixture（mock/file.ts + mock/git.ts）。
 *
 * 覆盖用例（execution-plan §测试验收清单）：
 * - E2E-1 (T1.8): 切「文件」tab → 顶层节点 DOM 可见
 * - E2E-2 (UC-1+2): 点目录展开 → 子节点 DOM 出现 → 角标渲染
 * - E2E-3 (UC-6, T6.2): 点文件 → DrawerPanel detail → 内容显示
 *   [R3 退役 2026-09-15] E2E-3b（改动文件 → diff 显示 + 禁 v-html）已删除：diff 视图
 *   已从 raw diff 文本（diff --git 头）改为结构化 hunk 渲染（@@ … @@），断言过期。git 可追溯。
 * - E2E-4 (AC-3.5): 切 session 再切回 → 展开态恢复
 * - T4.1: 过滤命中 → 节点过滤
 * - T4.2: 无匹配 → 空态
 * - T4.5: 清空 → 恢复完整树
 * - T6.12: 已开 drawer 点新文件 → 新增 tab；已开文件再点仅激活（W3 注入语义）
 */
import { test, expect } from './fixtures/launch-app'

/**
 * 激活 e2e-files session 并切到文件 tab（多数用例前置）。
 *
 * app 初始状态不确定（可能在 Landing 态 / files tab / sessions tab），此函数确保：
 * 1. 切到 sessions tab（让 SessionList 渲染）
 * 2. 等 session list 数据加载（mock TIMING.ack ≈ 40ms）
 * 3. 点 e2e-files session 激活（退出 Landing 态 + 设 activeId）
 * 4. 切到 files tab 等 FileView 加载
 */
async function gotoFileTree(page: import('@playwright/test').Page): Promise<void> {
  // 先切到 sessions tab——用 button[title="会话"] 属性选择器（icon-only 模式下 count>0 时按钮
  // 文本变数字、盖掉 title 的 accessible name，getByRole(/会话/) 在 session 加载后定位不到；
  // 属性选择器不受文本篡改影响）
  await page.locator('button[title="会话"]').click()
  // 等 session list 渲染（mock session.list 40ms 延迟）
  // 5b13f3f59（基线内）起默认项目组缺省收起（localStorage 记忆）——会话行不进 DOM 时先展开组
  if (!(await page.getByText('E2E 文件树测试').first().isVisible().catch(() => false))) {
    await page.getByTestId('default-project-head').click().catch(() => {});
    await expect(page.getByText('E2E 文件树测试').first()).toBeVisible({ timeout: 10_000 });
  }

  await expect(page.getByText('E2E 文件树测试')).toBeVisible({ timeout: 10_000 })
  // 点 e2e-files session 激活（SessionItem 文本匹配，激活后退出 Landing 态）
  await page.getByText('E2E 文件树测试').click()
  // 切到「文件」tab（同理 title 属性选择器；文件 tab count=0 时 name 回落 title 可用，但统一走 title 稳定）
  await page.locator('button[title="文件"]').click()
  // 等 FileView 加载完成（mock file.tree 40ms + git.status 40ms）
  await expect(page.getByTestId('file-view-root')).toBeVisible({ timeout: 10_000 })
}

test.describe('文件树 E2E', () => {
  test('harness smoke：Electron app 加载首窗口', async ({ page }) => {
    await expect(page).toHaveTitle(/太极|TaiJi/)
  })

  test('E2E-1 (T1.8): 切「文件」tab → 顶层节点 DOM 可见 @p0-smoke', async ({ page }) => {
    await gotoFileTree(page)
    // 顶层节点：mock/file.ts MOCK_TREE 含 src / README.md / untracked.log / package.json
    await expect(page.getByTestId('file-tree-dir-src')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-README.md')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-package.json')).toBeVisible()
  })

  test('E2E-2 (UC-1+2): 点目录展开 → 子节点 DOM 出现 + 角标渲染', async ({ page }) => {
    await gotoFileTree(page)
    // 初始：src 目录折叠（一级子在 store.tree 但 v-if isExpanded 控制渲染）
    // 点 src 展开（useFileTree.expandNode loaded 复用缓存，mock tree 已含一级子）
    await page.getByTestId('file-tree-dir-src').click()
    // 一级子节点可见（mock src 含 new-feature.ts / existing.ts / index.ts / utils 等）
    await expect(page.getByTestId('file-tree-file-src/index.ts')).toBeVisible()
    await expect(page.getByTestId('file-tree-file-src/new-feature.ts')).toBeVisible()
    // 角标：src/new-feature.ts 在 fixtureGitStatus 是 'added' → 角标 'A'
    const newFeatureRow = page.getByTestId('file-tree-file-src/new-feature.ts')
    await expect(newFeatureRow).toContainText('A')
  })

  test('E2E-3a (T6.2): 点文件 → DrawerPanel detail 打开 + 显示内容', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    // 点 src/index.ts（未改动文件 → file.read 内容预览）
    await page.getByTestId('file-tree-file-src/index.ts').click()
    // DrawerPanel detail tab 打开 + DetailPane 渲染
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    // 内容显示（mock file.read ts 文件返回含 'export function'）
    await expect(page.getByTestId('detail-content')).toBeVisible({ timeout: 5_000 })
    const content = page.getByTestId('detail-content')
    await expect(content).toContainText('export function')
  })

  test('E2E-3c (T6.12): drawer 已开点新文件 → 新增 tab；已开文件再点仅激活', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-tree-dir-src').click()
    // 点第一个文件打开 drawer（首个文件 tab）
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-pane').getByRole('tab')).toHaveCount(1)
    // 记录 drawer 数量（应为 1）
    const drawerCountBefore = await page.getByTestId('detail-pane').count()
    // 点第二个文件（注入语义：未开文件新增 tab 并激活）
    await page.getByTestId('file-tree-file-src/existing.ts').click()
    await expect(page.getByTestId('detail-pane').getByRole('tab')).toHaveCount(2)
    await expect(page.getByTestId('detail-pane')).toBeVisible({ timeout: 5_000 })
    // drawer 仍只有 1 个（tab 是实例层，不是新 drawer）
    const drawerCountAfter = await page.getByTestId('detail-pane').count()
    expect(drawerCountAfter).toBe(drawerCountBefore)
    // 已开文件再点 → 仅激活（tab 计数不变，激活态切到该 tab）
    await page.getByTestId('file-tree-file-src/index.ts').click()
    await expect(page.getByTestId('detail-pane').getByRole('tab')).toHaveCount(2)
    await expect(page.getByTestId('detail-pane').getByRole('tab').first()).toHaveAttribute('data-active', 'true')
  })

  test('E2E-4 (AC-3.5): 切 session 再切回 → 展开态恢复', async ({ page }) => {
    await gotoFileTree(page)
    // 展开 src
    await page.getByTestId('file-tree-dir-src').click()
    await expect(page.getByTestId('file-tree-file-src/index.ts')).toBeVisible()
    // 切回「会话」tab（不销毁 fileTreeStore 状态；title 属性选择器，见 gotoFileTree 注释）
    await page.locator('button[title="会话"]').click()
    // src 子节点应不再可见（files tab 隐藏）
    // 切回「文件」tab
    await page.locator('button[title="文件"]').click()
    await expect(page.getByTestId('file-view-root')).toBeVisible({ timeout: 5_000 })
    // 展开态恢复：src 子节点仍可见（D-019 rehydrate，expandedPaths 持久）
    await expect(page.getByTestId('file-tree-file-src/index.ts')).toBeVisible({ timeout: 5_000 })
  })

  test('T4.1: 输入关键词 → 节点过滤', async ({ page }) => {
    await gotoFileTree(page)
    // 输入 'readme' 过滤
    await page.getByTestId('file-filter-input').fill('readme')
    // README.md 命中保留
    await expect(page.getByTestId('file-tree-file-README.md')).toBeVisible()
    // package.json 被过滤掉
    await expect(page.getByTestId('file-tree-file-package.json')).toHaveCount(0)
  })

  test('T4.2: 无匹配 → 空态', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-filter-input').fill('zzz_no_match_zzz')
    // 空态显示
    await expect(page.getByTestId('file-empty')).toBeVisible()
  })

  test('T4.5: 清空关键词 → 恢复完整树', async ({ page }) => {
    await gotoFileTree(page)
    await page.getByTestId('file-filter-input').fill('readme')
    await expect(page.getByTestId('file-tree-file-package.json')).toHaveCount(0)
    // 清空
    await page.getByTestId('file-filter-input').fill('')
    // 完整树恢复
    await expect(page.getByTestId('file-tree-file-package.json')).toBeVisible()
  })

  test('D-020 修订（2026-10-15 全量显示）: ignored 节点恒显 + 未跟踪文件名非 fg（跟踪态双色）', async ({ page }) => {
    await gotoFileTree(page)
    // 全量显示：ignored 目录 node_modules 无需开关直接可见（开关已退役，无网络重新拉取差异）
    await expect(page.getByTestId('file-tree-dir-node_modules')).toBeVisible({ timeout: 5_000 })
    // 未跟踪文件 untracked.log（gitStatus '??'）→ 文件名无 fg（继承行基线 mid）
    const untrackedName = page.getByTestId('file-tree-file-untracked.log').locator('.fname')
    await expect(untrackedName).toBeVisible()
    await expect(untrackedName).not.toHaveClass(/text-neutral-fg/)
    // 跟踪态文件 README.md（'R'）→ 文件名 fg
    const trackedName = page.getByTestId('file-tree-file-README.md').locator('.fname')
    await expect(trackedName).toHaveClass(/text-neutral-fg/)
  })
})
