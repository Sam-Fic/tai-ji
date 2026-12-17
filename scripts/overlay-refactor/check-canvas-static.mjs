#!/usr/bin/env node
/**
 * overlay 重构 · B14 静态扫描（acceptance.md B14 行）：画布列表/详情承载与 CanvasPane 保护对账。
 *
 * 覆盖（相对仓库根 grep 源码 + git diff 判据，输出精确含 canvas-static-ok）：
 *  1. CanvasPane 族七文件未改（git diff HEAD 为空——「不重画不删内部」保护）
 *  2. 详情直接异步挂载且 :key=canvasId 重挂不保活（CanvasDetailHost；无 KeepAlive）
 *  3. 9 类 GUI op 且无 grow（canvas-ops.ts CanvasOpKind 词表：协议 grow 仅 agent 可发）
 *  4. overlay 自建 useCanvasSync（CanvasListPage 首拉 + 广播刷新，不新建通道）
 *  5. store 补 listLoaded/listLoading（canvas store 列表三态标志在册）
 *  6. openCanvasTab 两参幂等（renderer 入口两参 + core 转移幂等已存在激活仅激活）
 *  7. closedByUser 关单画布 tab 经 renderer 包装打标（use-canvas-sync closeCanvasTab 包装）
 *  8. 不做删除裁剪（壳/pages 无画布 tab 差集自动清理路径——唯一移除 = 会话删除整树回收）
 *  9. CanvasPane 错误路径在册（canvas_not_found 重试 / 刷新失败保留旧视图）
 * 10. TrayCanvasPanel 新建表单保留且文案 panel.canvas.* 同源（托盘与 overlay 分裂防线）
 * 11. 列表三态与详情承载覆盖（CanvasListPage loading/error/empty testid + CanvasDetailHost 挂载位）
 *
 * 运行：node scripts/overlay-refactor/check-canvas-static.mjs（exit 0 + 末行 canvas-static-ok）。
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (text, needle) => text.includes(needle)

const OVERLAY_DIR = 'packages/renderer/src/components/panel/workflow-viz/overlay'
const CANVAS_PANE_FAMILY = [
  'packages/renderer/src/components/canvas/CanvasPane.vue',
  'packages/renderer/src/components/canvas/CanvasGraph.vue',
  'packages/renderer/src/components/canvas/CanvasDetailPanel.vue',
  'packages/renderer/src/components/canvas/CanvasReviewPanel.vue',
  'packages/renderer/src/components/canvas/CanvasExportPanel.vue',
  'packages/renderer/src/components/canvas/CanvasOpDialog.vue',
  'packages/renderer/src/components/canvas/canvas-ops.ts',
]

const CHECKS = [
  {
    id: 'B14-1/CanvasPane 族七文件未改',
    pass() {
      const diff = execSync(`git diff HEAD -- ${CANVAS_PANE_FAMILY.join(' ')}`, { cwd: ROOT, encoding: 'utf8' })
      return diff.trim() === ''
    },
    failReason: 'CanvasPane 内部组件族出现改动（design F15/F30：「不重画不删内部」——内部字号与三 tab a11y 豁免保持）',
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
    id: 'B14-6/openCanvasTab 两参幂等',
    files: [`${OVERLAY_DIR}/workflow-viz-overlay.ts`, 'packages/core/src/domain/overlay/workspace.ts'],
    pass(text, rel) {
      if (rel.endsWith('workflow-viz-overlay.ts')) {
        return /export function openCanvasTab\(canvasId: string, sessionId: string\)/.test(text) && has(text, 'openOverlayWorkspace(sessionId, { kind: \'canvas\', canvasId })')
      }
      return has(text, 'export function openCanvasTab(canvasId: string, title?: string)') && has(text, 'seg.tabs.some((tab) => tab.key === key)')
    },
    failReason: 'openCanvasTab 入口非两参 / core 转移幂等（已存在仅激活）漂移',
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
      return (
        has(text, 'data-testid="canvas-list-loading"') &&
        has(text, 'data-testid="canvas-list-error"') &&
        has(text, 'data-testid="canvas-list-empty"') &&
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
