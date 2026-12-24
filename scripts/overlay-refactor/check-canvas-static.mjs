#!/usr/bin/env node
/**
 * overlay 重构 · B14 静态扫描（acceptance.md B14 行）：画布列表/详情承载与 CanvasPane 保护对账。
 *
 * 覆盖（相对仓库根 grep 源码，输出精确含 canvas-static-ok）：
 *  1a-1d. 画布图/详情结构保持（原「七文件 git diff 为空」按 F30 用户裁决改核结构锚——
 *         CanvasPane 编排 / CanvasGraph transform 视口与缩放 / 详情三 tab 与三面板 /
 *         审查五态与导出门禁能力不删；字号与内部 tab a11y 补齐由 T6 覆盖）
 *  2. 详情直接异步挂载且 :key=canvasId 重挂不保活（CanvasDetailHost；无 KeepAlive）
 *  3. 9 类 GUI op 且无 grow（canvas-ops.ts CanvasOpKind 词表：协议 grow 仅 agent 可发）
 *  4. overlay 自建 useCanvasSync（CanvasListPage 首拉 + 广播刷新，不新建通道）
 *  5. store 补 listLoaded/listLoading（canvas store 列表三态标志在册）
 *  6. openCanvasTab 入口幂等（renderer 入口三参带可选 title + core 转移幂等已存在激活仅激活）
 *  7. closedByUser 关单画布 tab 经 renderer 包装打标（use-canvas-sync closeCanvasTab 包装）
 *  8. 不做删除裁剪（壳/pages 无画布 tab 差集自动清理路径——唯一移除 = 会话删除整树回收）
 *  9. CanvasPane 错误路径在册（canvas_not_found 重试 / 刷新失败保留旧视图）
 * 10. TrayCanvasPanel 新建表单保留且文案 panel.canvas.* 同源（托盘与 overlay 分裂防线）
 * 11. 列表三态与详情承载覆盖（CanvasListPage loading/error/empty testid + CanvasDetailHost 挂载位）
 *
 * 运行：node scripts/overlay-refactor/check-canvas-static.mjs（exit 0 + 末行 canvas-static-ok）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (text, needle) => text.includes(needle)

const OVERLAY_DIR = 'packages/renderer/src/components/panel/workflow-viz/overlay'

const CHECKS = [
  {
    id: 'B14-1a/CanvasPane 编排结构保持',
    files: ['packages/renderer/src/components/canvas/CanvasPane.vue'],
    pass(text) {
      // 编排能力不删：头部工具条（标题/阶段/绑定徽标）+ 画布图 + 详情三面板 + 9 类 op
      // 对话框单实例 + 审查/收敛/导出动作 + canvasId 重挂与错误重试（F15 不重画边界；
      // 字号/tab a11y 按 F30 裁决补齐，由 T6 真机覆盖）。方案 C 后头部经 PaneHead 载体、
      // 阶段徽标经 StatusPill 载体（testId prop → DOM data-testid 渲染链在 @taiji/ui，
      // testid 值不变故 e2e 契约不受影响）——锚载体接线 + testid 值
      return (
        has(text, '<PaneHead') &&
        has(text, 'test-id="canvas-pane-header"') &&
        has(text, 'data-testid="canvas-pane-title"') &&
        has(text, '<StatusPill') &&
        has(text, 'test-id="canvas-phase-badge"') &&
        has(text, 'CanvasBindingBadge') &&
        has(text, '<CanvasGraph') &&
        has(text, '<CanvasDetailPanel') &&
        has(text, '<CanvasOpDialog') &&
        has(text, "action: 'review-request'") &&
        has(text, "action: 'converge-check'") &&
        has(text, "action: 'export'") &&
        has(text, 'canvas-pane-retry') &&
        /watch\(\s*\(\) => props\.canvasId/.test(text)
      )
    },
    failReason: 'CanvasPane 编排结构漂移（画布图 + 详情面板 + 9 类 op 单实例 + 审查/收敛/导出入口 + canvasId 重挂/错误重试必须保持——F15 不重画不删内部；字号与 tab a11y 按 F30 裁决由 T6 覆盖）',
  },
  {
    id: 'B14-1b/CanvasGraph transform 视口与缩放保持',
    files: ['packages/renderer/src/components/canvas/CanvasGraph.vue'],
    pass(text) {
      // 视口能力不删：transform 平移缩放视口 + SVG 边层 + 节点卡树 + 约束带 + 缩放控制
      return (
        has(text, 'canvas-viewport') &&
        has(text, 'canvas-plane') &&
        /transform: `translate\(\$\{tx\}px, \$\{ty\}px\) scale\(\$\{k\}\)`/.test(text) &&
        has(text, 'canvas-edges-svg') &&
        has(text, '<CanvasNodeCard') &&
        has(text, 'canvas-constraint-band') &&
        has(text, 'canvas-zoom-in') &&
        has(text, 'canvas-zoom-out') &&
        has(text, 'canvas-fit-view')
      )
    },
    failReason: 'CanvasGraph 视口结构漂移（transform 平移缩放视口 / SVG 边层 / 节点卡 / 约束带 / 缩放控制必须保持——F15 不重画画布图）',
  },
  {
    id: 'B14-1c/详情三 tab 与三面板组件保持',
    files: ['packages/renderer/src/components/canvas/CanvasDetailPanel.vue'],
    pass(text) {
      // 三 tab + 三面板组件 + 审查徽标计数不删（tab a11y 属性按 F30 裁决补齐，不在此拦）
      return (
        has(text, 'canvas-detail-tab-detail') &&
        has(text, 'canvas-detail-tab-review') &&
        has(text, 'canvas-detail-tab-export') &&
        has(text, '<CanvasNodeDetail') &&
        has(text, '<CanvasReviewPanel') &&
        has(text, '<CanvasExportPanel') &&
        has(text, 'canvas-review-tab-count') &&
        has(text, 'openMustFixOf')
      )
    },
    failReason: 'CanvasDetailPanel 三 tab / 三面板结构漂移（节点详情/审查/导出三 tab 与面板组件、审查徽标计数必须保持——F15 不重画详情结构）',
  },
  {
    id: 'B14-1d/审查五态与导出门禁结构保持',
    files: [
      'packages/renderer/src/components/canvas/CanvasReviewPanel.vue',
      'packages/renderer/src/components/canvas/CanvasExportPanel.vue',
    ],
    pass(text, rel) {
      if (rel.endsWith('CanvasReviewPanel.vue')) {
        // 审查报告五状态 + 条目处置 + 定位不删
        return (
          has(text, "'in-progress'") &&
          has(text, 'converged') &&
          has(text, "'max-rounds'") &&
          has(text, 'escalated') &&
          has(text, 'stuck') &&
          has(text, 'canvas-review-status') &&
          has(text, 'canvas-review-entry-counts') &&
          has(text, "kind: 'resolve'")
        )
      }
      // 导出三门禁 + 阻断清单 + rejection 呈现 + 双目标 + 执行清单不删
      return (
        has(text, 'canvas-export-gates') &&
        has(text, 'canvas-export-blockers') &&
        has(text, 'canvas-export-rejection') &&
        has(text, 'canvas-export-unlocked') &&
        has(text, "target: 'planning-doc'") &&
        has(text, "'requirement-card'") &&
        has(text, 'canvas-execution-leaf')
      )
    },
    failReason: '审查/导出面板结构漂移（审查五态/处置/定位与导出三门禁/阻断/rejection/双目标/执行清单必须保持——F15 不重画）',
  },
  {
    id: 'B14-2/:key=canvasId 重挂不保活',
    files: [`${OVERLAY_DIR}/pages/CanvasDetailHost.vue`],
    pass(text) {
      return (
        has(text, ':key="canvasId"') &&
        has(text, 'defineAsyncComponent') &&
        !/<KeepAlive/.test(text) &&
        has(text, 'canvas-id="canvasId"') &&
        has(text, 'session-id="sessionId"')
      )
    },
    failReason: 'CanvasDetailHost 缺 :key=canvasId 重挂 / defineAsyncComponent 解耦，或出现 KeepAlive（画布 tab 不保活）',
  },
  {
    id: 'B14-3/9 类 GUI op 无 grow',
    files: ['packages/renderer/src/components/canvas/canvas-ops.ts'],
    pass(text) {
      const opKinds = text.slice(text.indexOf('export type CanvasOpKind'), text.indexOf('/** 对话框字段规格'))
      const ops = opKinds.match(/'([a-z-]+)'/g) ?? []
      const unique = [...new Set(ops.map((op) => op.replaceAll("'", '')))]
      return unique.length === 9 && !unique.includes('grow')
    },
    failReason: 'CanvasOpKind 非 9 类或含 grow（GUI 用户 op 9 类无 grow——协议 grow 仅 agent 可发，runtime 权限拒绝 user）',
  },
  {
    id: 'B14-4/overlay 自建 useCanvasSync',
    files: [`${OVERLAY_DIR}/pages/CanvasListPage.vue`],
    pass(text) {
      return has(text, 'useCanvasSync(sidRef)') && has(text, "from '@/composables/use-canvas-sync'")
    },
    failReason: 'CanvasListPage 未自建 useCanvasSync（首拉 + canvas.updated 广播刷新必须走既有管线）',
  },
  {
    id: 'B14-5/store listLoaded/listLoading 在册',
    files: ['packages/renderer/src/stores/canvas.ts'],
    pass(text) {
      return has(text, 'listLoaded') && has(text, 'listLoading') && has(text, 'listError')
    },
    failReason: 'canvas store 缺列表三态标志（listLoaded/listLoading/listError——首失败 = error 而非 empty）',
  },
  {
    id: 'B14-6/openCanvasTab 入口幂等（三参可选 title）',
    files: [`${OVERLAY_DIR}/workflow-viz-overlay.ts`, 'packages/core/src/domain/overlay/workspace.ts'],
    pass(text, rel) {
      if (rel.endsWith('workflow-viz-overlay.ts')) {
        return /export function openCanvasTab\(canvasId: string, sessionId: string, title\?: string\)/.test(text) && has(text, 'openOverlayWorkspace(sessionId, { kind: \'canvas\', canvasId, title })')
      }
      return has(text, 'export function openCanvasTab(canvasId: string, title?: string)') && has(text, 'seg.tabs.some((tab) => tab.key === key)')
    },
    failReason: 'openCanvasTab 入口非三参（带可选 title） / core 转移幂等（已存在仅激活）漂移',
  },
  {
    id: 'B14-7/closedByUser 单 tab 打标包装',
    files: ['packages/renderer/src/composables/use-canvas-sync.ts'],
    pass(text) {
      return has(text, 'markCanvasClosedByUser') && /export function closeCanvasTab\(canvasId: string\)/.test(text)
    },
    failReason: 'use-canvas-sync 缺 closeCanvasTab renderer 包装（core 转移 + 仅用户关闭路径打标——core headless 不 import store）',
  },
  {
    id: 'B14-8/无删除裁剪',
    files: [
      `${OVERLAY_DIR}/WorkflowVizOverlay.vue`,
      `${OVERLAY_DIR}/pages/CanvasListPage.vue`,
      `${OVERLAY_DIR}/pages/CanvasDetailHost.vue`,
    ],
    pass(text) {
      // 差集自动裁剪已删除（design F26）：失效画布 tab 保留并经 CanvasPane 呈现
      // canvas_not_found + 重试。壳/pages 不出现「列表差集 → 移除画布 tab」路径。
      return !has(text, 'removeCanvasTab') && !/list\.value\.some[\s\S]{0,120}closeCanvasTab/.test(text)
    },
    failReason: '壳/pages 出现画布 tab 差集自动裁剪路径（design F26 显式删除：唯一移除 = 会话删除整树回收）',
  },
  {
    id: 'B14-9/CanvasPane 错误路径在册',
    files: [
      'packages/renderer/src/components/canvas/CanvasPane.vue',
      'packages/extension-protocol/src/extensions/canvas/errors.ts',
    ],
    pass(text) {
      // errors.ts：canvas_not_found 错误码闭集在册；CanvasPane：错误呈现 + 重试按钮
      // （panel.canvas.retry / canvas-pane-retry testid——经 loadError 通道呈现）
      if (text.includes("'canvas_not_found'")) return true
      return has(text, 'canvas-pane-retry') && has(text, 'panel.canvas.retry') && has(text, 'panel.canvas.loadFailed')
    },
    failReason: 'CanvasPane 错误路径缺失（canvas_not_found 错误 + 重试按钮；失效 tab 走错误呈现而非裁剪）',
  },
  {
    id: 'B14-10/TrayCanvasPanel 新建表单保留',
    files: ['packages/renderer/src/components/panel/tray/TrayCanvasPanel.vue'],
    pass(text) {
      return has(text, 'data-testid="tray-canvas-form"') && has(text, 'panel.tray.canvas.form.')
    },
    failReason: 'TrayCanvasPanel 新建表单缺失（画布新建入口仅 composer 托盘表单——overlay 不新增新建按钮，表单必须保留）',
  },
  {
    id: 'B14-11/列表三态 + 详情承载覆盖',
    files: [`${OVERLAY_DIR}/pages/CanvasListPage.vue`],
    pass(text) {
      // 三态承载（loading/error/empty 互斥分形）经方案 C EmptyState page 档（testId
      // prop → DOM data-testid 渲染链在 @taiji/ui，testid 值不变）——锚载体 + 三态
      // testid 值；阶段标签 canvasPhaseOfEntry 单源 + 待修复计数 canvasMustFixTag 不删
      return (
        has(text, '<EmptyState') &&
        has(text, 'test-id="canvas-list-loading"') &&
        has(text, 'test-id="canvas-list-error"') &&
        has(text, 'test-id="canvas-list-empty"') &&
        has(text, 'canvasPhaseOfEntry') &&
        has(text, 'canvasMustFixTag')
      )
    },
    failReason: 'CanvasListPage 缺三态承载 / 阶段标签 canvasPhaseOfEntry 单源 / 待修复计数',
  },
]

let failures = 0
for (const check of CHECKS) {
  let ok = true
  let missing = []
  if (check.files === undefined) {
    try {
      ok = check.pass()
    } catch (e) {
      ok = false
      missing.push(`git diff 执行失败（${e.message}）`)
    }
  } else {
    for (const rel of check.files) {
      let text
      try {
        text = read(rel)
      } catch (e) {
        ok = false
        missing.push(`${rel}: 文件不可读（${e.message}）`)
        continue
      }
      if (!check.pass(text, rel)) {
        ok = false
        missing.push(rel)
      }
    }
  }
  if (ok) {
    console.log(`[ok] ${check.id}`)
  } else {
    failures++
    console.error(`[FAIL] ${check.id} —— ${check.failReason}`)
    for (const m of missing) console.error(`       落点: ${m}`)
  }
}

if (failures > 0) {
  console.error(`check-canvas-static: ${failures}/${CHECKS.length} 项未落定`)
  process.exit(1)
}
console.log('canvas-static-ok')
