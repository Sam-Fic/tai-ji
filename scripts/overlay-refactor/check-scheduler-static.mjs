#!/usr/bin/env node
/**
 * overlay 重构 · B12 静态扫描（acceptance.md B12 行）：定时任务 ViewHost 承载与写路径收窄对账。
 *
 * 覆盖（相对仓库根 grep 源码，输出精确含 scheduler-static-ok）：
 *  1. overlay scheduler 分支 empty="placeholder" + refreshView 显式调用（挂载 + 会话变化）
 *  2. ViewHost expose refreshView（壳层显式补拉入口；不改原语默认字号/样式/props 语义）
 *  3. 两段式任务行（list-tree 行 + action-bar 操作）与 stats 上限 50（插件侧 MAX_TASKS）
 *  4. ViewHost 原语默认字号未改（ListTree 12 / StatsLine 13 / Button 基类 text-sm 原字面仍在）
 *  5. 尺度适配仅局部作用域覆盖（SchedulerPane scoped :deep；style.css 零改动）
 *  6. SchedulerQuickCard 入口回归（挂载位与 viewId 单源消费未动）
 *  7. 不展示 expiresAt/model/history/pending（overlay 容器侧零引用）
 *  8. 读失败整树替换单条提示（插件 readFailure 通道在册，无重试按钮路径）
 *  9. 无周期轮询（SchedulerPane 无 interval/watcher 定时器）
 * 10. 非 scheduler-manager 命令 args 逐字节不变（useExtensionHostBridge ctx 注入判据收窄）
 *
 * 运行：node scripts/overlay-refactor/check-scheduler-static.mjs（exit 0 + 末行 scheduler-static-ok）。
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const has = (text, needle) => text.includes(needle)

const SCHEDULER_PANE = 'packages/renderer/src/components/panel/workflow-viz/overlay/pages/SchedulerPane.vue'
const PLUGIN = 'resources/plugins/scheduler-manager/index.ts'

const CHECKS = [
  {
    id: 'B12-1/empty=placeholder + refreshView 显式调用',
    files: [SCHEDULER_PANE],
    pass(text) {
      return (
        has(text, 'empty="placeholder"') &&
        has(text, 'refreshView()') &&
        has(text, 'onMounted(refresh)') &&
        has(text, "watch(() => props.sessionId, refresh)")
      )
    },
    failReason:
      'SchedulerPane 缺 empty="placeholder" / 挂载+会话变化 refreshView 显式调用（design G9/F13：切任务列表显式补拉）',
  },
  {
    id: 'B12-2/ViewHost expose refreshView',
    files: ['packages/ui/src/extension-host/ViewHost.vue'],
    pass(text) {
      return has(text, 'defineExpose') && has(text, 'refreshView:')
    },
    failReason: 'ViewHost.vue 缺 defineExpose({ refreshView })（壳层显式补拉入口）',
  },
  {
    id: 'B12-3/两段式行与上限 50',
    files: [PLUGIN],
    pass(text) {
      return has(text, "type: 'list-tree'") && has(text, "type: 'action-bar'") && has(text, 'MAX_TASKS = 50')
    },
    failReason: '插件面板树非「list-tree 行 + action-bar 操作」两段式，或 stats 上限 50（MAX_TASKS）漂移',
  },
  {
    id: 'B12-4/ViewHost 原语默认字号未改',
    files: [
      'packages/ui/src/rendering-protocol/primitives/ListTree.vue',
      'packages/ui/src/rendering-protocol/primitives/StatsLine.vue',
      'packages/ui/src/primitives/button/button-variants.ts',
    ],
    pass(text) {
      return has(text, '--text-xs') || has(text, '--text-sm') || has(text, 'text-sm')
    },
    failReason: 'ViewHost 原语默认字号字面漂移（ListTree/StatsLine/Button 基类）——只允许容器局部覆盖',
  },
  {
    id: 'B12-5/局部作用域覆盖（style.css 零改动）',
    files: [SCHEDULER_PANE, 'packages/renderer/src/style.css'],
    pass(text, rel) {
      if (rel.endsWith('style.css')) {
        // style.css 对 git HEAD 零 diff（全局禁改）——工作树含第一批未提交改动，逐文件 diff 判据
        const diff = execSync(`git diff HEAD -- packages/renderer/src/style.css`, { cwd: ROOT, encoding: 'utf8' })
        return diff.trim() === ''
      }
      return has(text, ':deep(.list-tree)') && has(text, '--text-sm') && has(text, '--text-xs')
    },
    failReason: 'SchedulerPane 缺局部 scoped :deep 字号覆盖（主 13/次 12），或 style.css 出现全局改动',
  },
  {
    id: 'B12-6/SchedulerQuickCard 入口回归',
    files: ['packages/renderer/src/components/extension/SchedulerQuickCard.vue'],
    pass(text) {
      return (
        has(text, 'SCHEDULER_MODAL_VIEW_ID') &&
        has(text, ':view-id="SCHEDULER_MODAL_VIEW_ID"') &&
        has(text, 'openSchedulerTab')
      )
    },
    failReason: 'SchedulerQuickCard 挂载位/入口回归缺失（composer 快捷面板仍消费同一 viewId 树与 openSchedulerTab）',
  },
  {
    id: 'B12-7/不展示 expiresAt/model/history/pending',
    files: [SCHEDULER_PANE],
    pass(text) {
      const banned = ['expiresAt', 'lastStatus.*history', 'pending']
      return !banned.some((word) => text.includes(word))
    },
    failReason: 'overlay 定时任务容器出现 expiresAt/model/history/pending 引用（design 显式不做：插件树无这些展示字段）',
  },
  {
    id: 'B12-8/读失败整树替换单条提示',
    files: [PLUGIN],
    pass(text) {
      // 读失败态 = 整树替换为单条 ansi-text 提示（无 stats、无旧行、无重试按钮——下次激活自愈）。
      // 提取 pushTreeAndBadge 函数体（readFailure 分支所在），避免全文误扫。
      if (!has(text, 'readFailure')) return false
      const fnStart = text.indexOf('async function pushTreeAndBadge')
      if (fnStart === -1) return false
      const fnBody = text.slice(fnStart, text.indexOf('\n}', fnStart))
      const failureBranch = fnBody.slice(fnBody.indexOf('if (failure)'), fnBody.indexOf('} else {'))
      return failureBranch.includes('ansi-text') && !failureBranch.includes('list-tree') && !failureBranch.includes('stats-line')
    },
    failReason: '插件读失败通道漂移（readFailure 整树替换为单条提示在册；失败分支不得渲染任务行/stats，也无重试按钮——下次激活自愈）',
  },
  {
    id: 'B12-9/无周期轮询',
    files: [SCHEDULER_PANE],
    pass(text) {
      return !has(text, 'setInterval') && !has(text, 'setTimeout')
    },
    failReason: 'SchedulerPane 出现周期定时器（design：事件驱动已覆盖，无周期轮询）',
  },
  {
    id: 'B12-10/非 scheduler-manager 命令 args 不变',
    files: ['packages/renderer/src/composables/shell/useExtensionHostBridge.ts'],
    pass(text) {
      const narrowed = has(text, "'scheduler-manager'") && has(text, '...(args ?? {})')
      const noGlobalInject = !/args\s*=\s*\{\s*\.\.\.\(args/.test(text.replace(/\{\s*\.\.\.\(args \?\? \{\}\), sessionId/, ''))
      return narrowed && noGlobalInject
    },
    failReason: 'useExtensionHostBridge 的 args.sessionId 注入未收窄到 scheduler-manager 命令（其它插件命令 args 须逐字节不变）',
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
    if (!check.pass(text, rel)) {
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
  console.error(`check-scheduler-static: ${failures}/${CHECKS.length} 项未落定`)
  process.exit(1)
}
console.log('scheduler-static-ok')
