#!/usr/bin/env node
/**
 * task-panels-composer 枝验收探针（B7）：后台命令 / 计划产物 / 旁路提问三面板结构对齐。
 *
 * 纯静态源码扫描（不加载 TS/Vue 模块），自包含可重复运行：
 * - BackgroundTaskDetailPanel：phead（状态 pill + 任务 ID、不重复「后台命令」标题）、命令卡、
 *   2×3 kv-grid、输出终端卡（截断提示/文件路径/复制/逐行着色按文本节点 + 剥 ANSI，无 v-html/innerHTML）、
 *   底部状态行、killArmed 两段式（armed 聚焦确认钮 + 成功 toast「已终止后台命令」）、
 *   exitCode null 显示 —、不追写输出；
 * - PlanDocsPanel：ItabStrip（无关闭 + vN + 5px 修订点）、meta 行来源 chip accent + 绝对路径 +
 *   修订中 chip warn + 复制路径钮（useCopy 28px）、空态文案、PlanCommentPopover 保留；
 * - BtwPanel：线程 chip（ItabStrip + pending 6px 点）+ 新建提问钮 28px + 快照 chip +
 *   新建线程追加激活聚焦输入框 + toast、无线程空态隐藏 composer。
 *
 * 运行：node scripts/drawer-restyle/probe-task-panels.mjs
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const failures = []

function read(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function check(name, fn) {
  try {
    fn()
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const BASH = 'packages/renderer/src/components/extension/BackgroundTaskDetailPanel.vue'
const BASH_OUTPUT = 'packages/renderer/src/lib/background-task-output.ts'
const PLAN = 'packages/renderer/src/components/panel/plan/PlanDocsPanel.vue'
const BTW = 'packages/renderer/src/components/panel/BtwPanel.vue'
const ZH_PANEL = 'packages/ui/src/locale/zh-CN/panel.ts'
const EN_PANEL = 'packages/ui/src/locale/en-US/panel.ts'
const ZH_PLAN = 'packages/renderer/src/i18n/locales/zh-CN/plan.ts'
const EN_PLAN = 'packages/renderer/src/i18n/locales/en-US/plan.ts'
const ZH_BTW = 'packages/renderer/src/i18n/locales/zh-CN/btw.ts'
const EN_BTW = 'packages/renderer/src/i18n/locales/en-US/btw.ts'

check('后台命令 phead：状态 pill（运行中 accent 软底 + 脉冲点 / 已结束 surface-hover + 灰点）+ 任务 ID；不重复标题', () => {
  const src = read(BASH)
  assert(/data-testid="bash-task-phead"/.test(src), '缺 phead 容器（bash-task-phead）')
  assert(/data-testid="bash-task-status-pill"/.test(src), '缺状态 pill（bash-task-status-pill）')
  assert(/bg-accent-soft text-accent/.test(src), '运行中 pill 应为 accent 软底')
  assert(/bg-surface-hover text-neutral-mid/.test(src), '已结束 pill 应为 surface-hover 底')
  assert(/animate-pulse-dot bg-accent/.test(src), '运行中状态点应为 accent 脉冲点')
  assert(/bg-neutral-dim/.test(src), '已结束状态点应为灰点')
  assert(/bashTaskStatusRunning/.test(src) && /bashTaskStatusEnded/.test(src), '缺运行中/已结束文案键')
  const pheadStart = src.indexOf('data-testid="bash-task-phead"')
  const pheadBlock = src.slice(pheadStart, src.indexOf('<!-- panel body', pheadStart))
  assert(!/tabBashTask|后台命令/.test(pheadBlock), 'phead 不应重复「后台命令」标题')
  assert(/font-mono text-\[length:var\(--text-xs\)\]/.test(pheadBlock), '任务 ID 应为 mono 12')
})

check('后台命令命令卡：标题 + 复制按钮 + 等宽全文', () => {
  const src = read(BASH)
  assert(/data-testid="bash-task-command-card"/.test(src), '缺命令卡容器')
  assert(/bashTaskCommandTitle/.test(src), '缺「命令」标题键')
  assert(/data-testid="bash-task-copy"/.test(src), '缺命令复制钮')
  assert(/data-testid="bash-task-command"[\s\S]{0,120}\{\{ displayEntry\.command \}\}/.test(src), '缺命令全文（等宽 pre）')
})

check('后台命令 2×3 kv-grid：进程 / 开始 / 时长 / 退出码 / 终止原因 / 输出范围 + 缺失占位 —', () => {
  const src = read(BASH)
  assert(/data-testid="bash-task-kv-grid"/.test(src) && /grid-cols-2/.test(src), '缺 2 列 kv-grid')
  for (const testid of [
    'bash-task-meta-pid',
    'bash-task-meta-started',
    'bash-task-meta-duration',
    'bash-task-meta-exit',
    'bash-task-meta-reason',
    'bash-task-output-scope',
  ]) {
    assert(src.includes(`data-testid="${testid}"`), `kv-grid 缺单元格 ${testid}`)
  }
  for (const key of [
    'bashTaskKVProcess',
    'bashTaskKVStarted',
    'bashTaskKVDuration',
    'bashTaskKVExit',
    'bashTaskKVReason',
    'bashTaskKVOutput',
  ]) {
    assert(src.includes(key), `kv-grid 缺标签键 ${key}`)
  }
  assert(/value\.exitCode === undefined\) return '—'/.test(src), '退出码缺失应显式占位 —')
  assert(/value\.exitCode === null\) return '—'/.test(src), '退出码 null 应显示纯 —（runtime SIGKILL 契约）')
  assert(/reasonText\.value \|\| '—'/.test(src), '终止原因缺失应占位 —')
  assert(/bashTaskOutputTailOnly/.test(src) && /bashTaskOutputFull/.test(src), '输出范围两态（仅显示尾部 / 全量）缺失')
})

check('后台命令输出终端卡：卡头 + 截断提示 + 路径行 + 复制 + 逐行着色（文本节点 + 剥 ANSI，非 raw innerHTML）', () => {
  const src = read(BASH)
  const helper = read(BASH_OUTPUT)
  assert(/data-testid="bash-task-output-card"/.test(src), '缺输出终端卡')
  assert(/bg-\[var\(--bg-stage\)\]/.test(src), '输出终端卡背景应为 --bg-stage')
  assert(/data-testid="bash-task-output-truncated"/.test(src), '缺截断提示')
  assert(/data-testid="bash-task-output-file-row"/.test(src) && /data-testid="bash-task-copy-output-file"/.test(src), '缺输出文件路径行/复制钮')
  assert(/v-for="\(line, index\) in outputLines"/.test(src), '输出未逐行 v-for 渲染')
  assert(/\{\{ line\.text \|\| ' ' \}\}/.test(src), '输出行未按文本节点插值渲染')
  assert(!/v-html/.test(src), 'BackgroundTaskDetailPanel 禁止 v-html')
  assert(!/\.innerHTML\b/.test(src) && !/innerHTML\s*=/.test(src), 'BackgroundTaskDetailPanel 禁止 innerHTML 写入')
  assert(/data-testid="bash-task-output-line"/.test(src), '缺逐行 testid')
  assert(/OUTPUT_LINE_TONE_CLASS/.test(src), '缺逐行色档映射')
  for (const cls of ['text-success', 'text-danger', 'text-accent', 'text-neutral-dim', 'text-neutral-fg [font-weight:var(--fw-mid)]']) {
    assert(src.includes(cls), `逐行着色缺 class：${cls}`)
  }
  assert(/backgroundTaskOutputLines/.test(src), '输出渲染未走逐行解析 helper')
  assert(/stripAnsiSequences/.test(helper), 'helper 缺 ANSI 剥离')
  assert(/ANSI_ESCAPE_RE/.test(helper), 'helper 缺 ANSI 转义正则')
  assert(/backgroundTaskOutputLines/.test(helper) && /split\('\\n'\)/.test(helper), 'helper 未按行切分')
  assert(!/\.innerHTML\b/.test(helper) && !/insertAdjacentHTML|v-html/.test(helper), 'helper 禁止 DOM 注入')
  assert(/\u2713|\\u2713/.test(helper), 'helper 缺成功行前缀判定')
  assert(/FAIL|\\u2717|\u2717/.test(helper), 'helper 缺错误行判定')
})

check('后台命令底部状态行 + 两段式 killArmed + 成功 toast + 不追写输出', () => {
  const src = read(BASH)
  assert(/data-testid="bash-task-foot"/.test(src), '缺底部状态行')
  assert(/bashTaskFootFollow/.test(src), '缺运行中提示文案键')
  assert(/bashTaskFootConfirmHint/.test(src), '缺确认终止提示文案键')
  assert(/bashTaskFootEnded/.test(src), '缺结束态状态行文案键「任务已结束 · {reason}」')
  assert(/const killArmedTaskIds = reactive\(new Set<string>\(\)\)/.test(src) && /const killArmed = computed/.test(src), 'killArmed 两段式状态缺失（按任务 id 分区）')
  assert(/if \(!killArmedTaskIds\.has\(taskId\)\)[\s\S]{0,160}killArmedTaskIds\.add\(taskId\)/.test(src), '首次点击未进入确认态')
  assert(/await nextTick\(\)[\s\S]{0,80}killBtnRef\.value\?\.\$el\?\.focus\(\)/.test(src), 'armed 后未聚焦确认按钮')
  assert(/bashTaskKillConfirm/.test(src) && /bashTaskKill/.test(src), '两段式按钮文案缺失')
  assert(/bg-danger-soft text-danger/.test(src), '确认态按钮应为 danger 样式')
  assert(/bashTaskKilledToast/.test(src), '成功终止 toast 文案键缺失')
  assert(/toast\.info\(t\('panel\.sideDrawer\.bashTaskKilledToast'\)\)/.test(src), '成功终止未接 toast.info')
  assert(/outputText\.value\s*\+=/.test(src) === false, '不应向输出文本追写追加行')
  assert(!/\^C/.test(src), '面板不应硬编码 ^C 追加行')
  const zh = read(ZH_PANEL)
  const en = read(EN_PANEL)
  assert(/bashTaskKilledToast: '已终止后台命令'/.test(zh), 'zh-CN 缺「已终止后台命令」')
  assert(/bashTaskKilledToast:/.test(en), 'en-US 缺 bashTaskKilledToast')
  assert(/bashTaskKVProcess: '进程'/.test(zh) && /bashTaskKVProcess:/.test(en), 'kv-grid 标签双语缺失')
})

check('计划产物面板：ItabStrip（无关闭 / vN / 5px 修订点）+ meta 行（来源 chip accent + 路径 + 修订中 warn + 复制路径 28px）+ 划选评论保留', () => {
  const src = read(PLAN)
  assert(/<ItabStrip/.test(src), 'PlanDocsPanel 未使用 ItabStrip')
  assert(/closable:\s*false/.test(src), '计划 tab 应为无关闭项')
  assert(/plan-docs-tab-version/.test(src) && /v\{\{ docItems\[index\]\?\.version \}\}/.test(src), '缺 tab vN 版本号')
  assert(/plan-docs-tab-revising/.test(src) && /size-\[5px\]/.test(src), '缺 5px 修订点')
  assert(/data-testid="plan-docs-meta"/.test(src), '缺 meta 行')
  assert(!/plan-docs-meta-version/.test(src), 'meta 行不应重复版本标题（版本留在 tab）')
  assert(/data-testid="plan-docs-meta-skill"/.test(src), '缺来源 chip')
  assert(/bg-accent-soft/.test(src) && /text-accent/.test(src), '来源 chip 应为 accent 色调')
  assert(/data-testid="plan-docs-meta-path"/.test(src) && /truncate/.test(src) && /:title="selectedDoc\.absPath"/.test(src), '绝对路径应 mono 12 截断 + title 全路径')
  assert(/data-testid="plan-docs-meta-revising"/.test(src) && /bg-warn-soft/.test(src) && /text-warn/.test(src), '修订中 chip 应为 warn 色调')
  assert(/data-testid="plan-docs-meta-copy-path"/.test(src), '缺复制路径钮')
  assert(/h-\[var\(--ctl-h-sm\)\] w-\[var\(--ctl-h-sm\)\]/.test(src), '复制路径钮应为 28px')
  assert(/useCopy\(\)/.test(src) && /copy\(doc\.absPath, 'path'\)/.test(src), '复制路径未复用 useCopy')
  assert(/<PlanCommentPopover/.test(src), '划选评论 PlanCommentPopover 丢失')
  const zh = read(ZH_PLAN)
  const en = read(EN_PLAN)
  assert(/copyPath:/.test(zh) && /copyPath:/.test(en), '复制路径文案双语缺失')
})

check('旁路提问面板：线程 chip + pending 6px 点 + 新建钮 28px + 快照 chip + 空态隐藏 composer + 新建聚焦/toast', () => {
  const src = read(BTW)
  assert(/<ItabStrip/.test(src), 'BtwPanel 未使用 ItabStrip')
  assert(/closable:\s*false/.test(src), '旁路线程应为无关闭项')
  assert(/data-testid="btw-thread-pending"/.test(src) && /size-1\.5/.test(src), '缺 pending 6px 点')
  assert(/data-testid="btw-new-thread"/.test(src), '缺新建提问钮')
  const newBtnIdx = src.indexOf('data-testid="btw-new-thread"')
  const newBtnBlock = src.slice(newBtnIdx - 260, newBtnIdx)
  assert(/h-\[var\(--ctl-h-sm\)\]/.test(newBtnBlock), '新建提问钮应为 28px（--ctl-h-sm）')
  assert(/btw\.pill\.full/.test(src), '缺「已含主对话快照」快照文案键')
  assert(/data-testid="btw-fork-pill"/.test(src) && /rounded-full/.test(src) && /bg-surface-hover/.test(src), '快照 chip 形态缺失')
  assert(/state\.threads\.length > 0/.test(src), '缺有线分支')
  assert(/btw-composer/.test(src) && /v-if="selectedSessionId"/.test(src), 'composer 应只在选中线时渲染')
  assert(/btw-empty/.test(src) && /btw\.drawer\.noThread/.test(src) && /btw\.panel\.emptyList/.test(src), '空态文案缺失')
  assert(/createdToast/.test(src) && /toastInfo\(/.test(src), '新建线程 toast 缺失')
  assert(/composerRef\.value\?\.focusInput\?\.\(\)/.test(src), '新建线程后未聚焦输入框')
  assert(/useComposer|Composer/.test(src) && /:show-btw="false"/.test(src), '旁路 composer 未复用 Composer 单源或未屏蔽 btw')
  const composerIdx = src.indexOf('data-testid="btw-composer"')
  const threadsBranchIdx = src.indexOf('state.threads.length > 0')
  assert(composerIdx > threadsBranchIdx, 'composer 不应出现在无线程空态分支')
  const zh = read(ZH_BTW)
  const en = read(EN_BTW)
  assert(/createdToast: '已新建旁路线 \{label\}'/.test(zh), 'zh-CN 新建旁路线 toast 文案不符')
  assert(/createdToast:/.test(en), 'en-US 缺 createdToast')
})

if (failures.length > 0) {
  console.error('DRAWER_B7_FAIL')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('DRAWER_B7_OK')
