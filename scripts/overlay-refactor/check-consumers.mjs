#!/usr/bin/env node
/**
 * overlay 重构 · B2 静态扫描（acceptance.md B2 行）：8 处消费者替代落点 + 跨进程挂点落定对账。
 *
 * 覆盖（相对仓库根 grep 源码，输出精确含 consumers-ok）：
 *  1. overlayTab ref 与关闭复位 watch 删除（workflow-viz-overlay.ts）
 *  2. Host 壳开合读 workspace 判据（isOverlayShellOpen 锚 core isOpen + workspace 家族 kind：
 *     workspace 主体 / artifact 共壳；不消费 deriveOverlayHostedKinds）
 *  3. openOverlayContent 的 scheduler/workflow 分支走 openOverlayWorkspace（core coordination）
 *  4. closeOverlayForSession 按 workspace.sessionId / payload.sessionId 判据（core coordination）
 *  5. main.ts canvas 桥快照读 workspace + L1/激活画布映射
 *  6. WorkflowVizOverlay 不再读 core current 的 canvas 载荷（payload.canvasId）
 *  7. openableWithoutData workflow=true 两处同步（content-slot-registry.ts + useExtensionHostBridge.ts）
 *  8. closedByUser 关单画布 tab 打标桥（use-canvas-sync.ts 导出 closeCanvasTab 包装 + markCanvasClosedByUser）
 *  9. shared OverlayContentKind 含 'workspace'
 * 10. main display-gate 白名单接受 workspace
 * 11. useBrowserOverlayStateSync 上报 content: cur.kind（workspace 透传）
 * 12. core overlayControl.close 与 _resetOverlayControlForTest 同步清空 workspace（resetWorkspace）
 *
 * 运行：node scripts/overlay-refactor/check-consumers.mjs（exit 0 + 末行 consumers-ok = 全绿；
 * 任一落点缺失 exit 1 并逐条列出——含并行任务尚未落盘的落点，属「待宿主整合」态）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (text, needle) => text.includes(needle)
const count = (text, re) => (text.match(re) ?? []).length

const CHECKS = [
  {
    id: 'C1/overlayTab 删除',
    files: ['packages/renderer/src/components/panel/workflow-viz/overlay/workflow-viz-overlay.ts'],
    pass(text) {
      return (
        !has(text, 'export const overlayTab') &&
        !has(text, 'export function setOverlayTab') &&
        !/\(\s*open\s*\)\s*=>\s*\{\s*\n\s*if\s*\(!open\)\s*overlayTab/.test(text)
      )
    },
    failReason:
      'workflow-viz-overlay.ts 仍持有 overlayTab ref / setOverlayTab / 关闭复位 watch（模块级 tab 状态须删除——tab 维度归 core workspace）',
  },
  {
    id: 'C2/Host workspace 判据',
    files: ['packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlayHost.vue'],
    pass(text) {
      // 判据锚 isOverlayShellOpen computed 本体（到下一个顶层 const），不认全文件任意出现：
      // 壳开合 = core isOpen + workspace 家族 kind（workspace 主体；artifact 复用本壳，
      // 词表 OverlayContentKind / core payload 同源），browser/plugin 各归专属壳不在判据内。
      const start = text.indexOf('const isOverlayShellOpen')
      if (start === -1) return false
      const next = text.indexOf('\nconst ', start + 1)
      const body = text.slice(start, next === -1 ? undefined : next)
      return (
        body.includes('overlayOpen.value') &&
        body.includes("kind === 'workspace'") &&
        !/deriveOverlayHostedKinds\s*\(/.test(text)
      )
    },
    failReason:
      'WorkflowVizOverlayHost.vue 的 isOverlayShellOpen 未锚定 core isOpen + workspace 家族 kind 判据（workspace / artifact 共壳）或仍消费 deriveOverlayHostedKinds',
  },
  {
    id: 'C3/openOverlayContent 走 openOverlayWorkspace',
    files: ['packages/core/src/domain/overlay/coordination.ts'],
    pass(text) {
      const body = text.slice(text.indexOf('export function openOverlayContent'))
      return has(body, "openOverlayWorkspace(sessionId, { kind: 'scheduler' })") && has(body, "openOverlayWorkspace(sessionId, { kind: 'workflow', runId })")
    },
    failReason:
      'core coordination.openOverlayContent 的 scheduler/workflow 分支未走 openOverlayWorkspace（先写 workspace 目标 tab 再开层）',
  },
  {
    id: 'C4/closeOverlayForSession 判据',
    files: ['packages/core/src/domain/overlay/coordination.ts'],
    pass(text) {
      return has(text, "cur.kind === 'workspace' ? getWorkspaceState().sessionId : cur.payload.sessionId")
    },
    failReason:
      'core coordination.closeOverlayForSession 未按 workspace.sessionId（workspace 内容）与 payload.sessionId（browser/plugin）双判据收敛',
  },
  {
    id: 'C5/main.ts 快照映射',
    files: ['packages/renderer/src/main.ts'],
    pass(text) {
      return has(text, 'deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())')
    },
    failReason:
      'main.ts canvas 桥 snapshot 未改读 workspace（须注入 deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())）',
  },
  {
    id: 'C6/WorkflowVizOverlay 不读 current canvasId',
    files: ['packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizOverlay.vue'],
    pass(text) {
      return !has(text, 'payload.canvasId') && !/cur\.kind\s*===\s*'canvas'/.test(text)
    },
    failReason:
      'WorkflowVizOverlay.vue 仍读 core current 的 canvas 载荷（payload.canvasId / kind===canvas 判据）——canvas props 须由 Host 按 workspace 口径传入',
  },
  {
    id: 'C7a/openableWithoutData(content-slot-registry)',
    files: ['packages/core/src/extension-host/content-slot-registry.ts'],
    pass(text) {
      return !has(text, "openableWithoutData: entry.content !== 'workflow'")
    },
    failReason:
      "content-slot-registry.ts 的 builtinOverlayTypeViews 仍对 workflow 显式 false（entry.content !== 'workflow'）——须改 true（有列表页空数据可开）",
  },
  {
    id: 'C7b/openableWithoutData(useExtensionHostBridge)',
    files: ['packages/renderer/src/composables/shell/useExtensionHostBridge.ts'],
    pass(text) {
      return !has(text, "builtin.content !== 'workflow'") && has(text, 'openableWithoutData: true,')
    },
    failReason:
      "useExtensionHostBridge.ts 内置投影仍对 workflow 显式 false（builtin.content !== 'workflow'）——须改 openableWithoutData: true（两处同步）",
  },
  {
    id: 'C8/closedByUser 单 tab 打标桥',
    files: ['packages/renderer/src/composables/use-canvas-sync.ts'],
    pass(text) {
      const body = text.slice(text.indexOf('export function closeCanvasTab'))
      return (
        text.indexOf('export function closeCanvasTab') !== -1 &&
        has(body, 'markCanvasClosedByUser(') &&
        has(body, 'closeWorkspaceCanvasTab(')
      )
    },
    failReason:
      'use-canvas-sync.ts 未导出关单画布 tab 的 renderer 包装 closeCanvasTab（core closeCanvasTab 转移 + markCanvasClosedByUser 打标）',
  },
  {
    id: 'C9/shared 词表含 workspace',
    files: ['packages/shared/src/ipc-payloads.ts'],
    pass(text) {
      const line = text.split('\n').find((l) => l.includes('export type OverlayContentKind'))
      return line !== undefined && line.includes("'workspace'")
    },
    failReason: "packages/shared/src/ipc-payloads.ts 的 OverlayContentKind 词表未含 'workspace'",
  },
  {
    id: 'C10/display-gate 接受 workspace',
    files: ['apps/electron/main/browser/gateway/display-gate.ts'],
    pass(text) {
      return has(text, "'workspace'")
    },
    failReason:
      "apps/electron/main/browser/gateway/display-gate.ts 的 parseOverlayDisplayState 白名单未接受 'workspace'",
  },
  {
    id: 'C11/browser-overlay-state 上报透传',
    files: ['packages/renderer/src/composables/features/browser/useBrowserOverlayStateSync.ts'],
    pass(text) {
      return has(text, 'content: cur.kind')
    },
    failReason:
      'useBrowserOverlayStateSync.ts 未按 cur.kind 原样透传上报（workspace kind 须随上报到达 main；上报方不做本地词表过滤）',
  },
  {
    id: 'C12/reset 清 workspace',
    files: ['packages/core/src/domain/overlay/state.ts'],
    pass(text) {
      return count(text, /resetWorkspace\(''\)/g) >= 2
    },
    failReason:
      "core state.ts 的 overlayControl.close 与 _resetOverlayControlForTest 未同步 resetWorkspace('')（关闭卸载清空 / 测试复位清空 workspace）",
  },
]

let failures = 0
for (const check of CHECKS) {
  let ok = true
  let missing = []
  for (const rel of check.files) {
    let text
    try {
      text = read(rel)
    } catch (e) {
      ok = false
      missing.push(`${rel}: 文件不可读（${e.message}）`)
      continue
    }
    if (!check.pass(text)) {
      ok = false
      missing.push(rel)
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
  console.error(`check-consumers: ${failures}/${CHECKS.length} 项未落定（含并行任务尚未落盘的落点时属「待宿主整合」态）`)
  process.exit(1)
}
console.log('consumers-ok')
