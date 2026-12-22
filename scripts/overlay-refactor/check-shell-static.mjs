#!/usr/bin/env node
/**
 * overlay 重构 · B4 静态扫描（acceptance.md B4 行）：浮层 chrome 的 a11y 与样式约束。
 *
 * 覆盖（相对仓库根 grep 源码，输出精确含 shell-static-ok）：
 *  1. 新壳 L1/L2 tablist 语义：壳委派两个 tab 载体（L1 SegmentedControl / L2 ItabStrip，
 *     载体自带 role=tablist/role=tab/aria-selected）；壳侧保留 tabpanel id 锚 +
 *     aria-labelledby + attrs 透传通道（aria-controls overlay-view-*）
 *  2. roving tabindex（激活位 tabindex=0 其余 -1 的动态绑定）+ 方向键/Home/End keydown
 *     handler：由两个 tab 载体组件内建（SegmentedControl 桌面档 / ItabStrip 键盘激活）
 *  3. 关闭钮为 L1 tab 兄弟独立可聚焦按钮（overlay-close 在 tablist nav 之外）
 *  4. aria-pressed（运行明细开关，E 实装 InstanceHeader）
 *  5. 新增 chrome 无 text-3xs / text-2xs（新壳 + overlay/ 下 pages/model/run 组件；
 *     CanvasPane 内部豁免）
 *  6. 动效仅 transform/opacity：壳与 pages 的 transition 声明不含 width/height/box-shadow/
 *     margin/padding 等布局属性（reduced-motion 由 style.css 全局双通道兜底）
 *  7. 命中区基准（方案 C token 统一档）：L1 栏 --panel-head-h（44，与抽屉/九头行共源）、
 *     关闭钮 --ctl-h-sm（28）、L2 条委派 ItabStrip（--itab-strip-h 44 / --itab-h 30 内建）；
 *     退役中间态 px 字面（54/48/36/32/34）负守卫不得回潮
 *  8. i18n 双语文案键存在（新 chrome key 双侧 locale 齐备）
 *
 * 运行：node scripts/overlay-refactor/check-shell-static.mjs [demo-v2.html]
 *   demo-v2.html 为可选样式基准（路径作为 argv[2] 传入）：传入且存在 → 解析其尺寸
 *   基准与本壳命中区对照（S9）；传入但不存在 → fail-visible 报错退出（exit 1，不
 *   静默跳过——显式传入的基准缺失是调用方参数错误）；无参 → 不做 S9 对照（输出
 *   提示，其余判据照常）。
 * exit 0 + 末行 shell-static-ok = 全绿；任一判据缺失 exit 1 逐条列出。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const OVERLAY_DIR = 'packages/renderer/src/components/panel/workflow-viz/overlay'
const SHELL = `${OVERLAY_DIR}/WorkflowVizOverlay.vue`
/** tab 语义载体组件（方案 C：壳委派，ARIA/键盘语义内建） */
const SEGMENTED_CONTROL = 'packages/ui/src/primitives/segmented-control/SegmentedControl.vue'
const ITAB_STRIP = 'packages/renderer/src/components/panel/shared/ItabStrip.vue'
const PAGES = [
  `${OVERLAY_DIR}/pages/WorkflowListPage.vue`,
  `${OVERLAY_DIR}/pages/SchedulerPane.vue`,
  `${OVERLAY_DIR}/pages/CanvasListPage.vue`,
  `${OVERLAY_DIR}/pages/CanvasDetailHost.vue`,
]

/** overlay 新增 chrome 子目录（model/run）顶层 .vue 清单（S5 判据面；__tests__ 子目录非组件不扫）。 */
const overlayChromeVues = (dir) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.vue'))
    .map((e) => `${dir}/${e.name}`)
const MODEL_VUES = overlayChromeVues(`${OVERLAY_DIR}/model`)
const RUN_VUES = overlayChromeVues(`${OVERLAY_DIR}/run`)

const read = (p) => readFileSync(p, 'utf8')
const has = (text, needle) => text.includes(needle)

const CHECKS = [
  {
    id: 'S1/L1-L2 tablist 语义',
    // 方案 C 壳：tab 语义随迁载体组件（SegmentedControl / ItabStrip 内建 role=tablist/tab/
    // aria-selected）；壳侧锚委派接线（两载体 + testid + attrs 透传）与 tabpanel id 锚
    files: [SHELL, SEGMENTED_CONTROL, ITAB_STRIP],
    pass(text, rel) {
      if (rel === SHELL) {
        const tabpanels = (text.match(/role="tabpanel"/g) ?? []).length
        return (
          has(text, 'SegmentedControl') && has(text, 'overlay-l1-tablist') && has(text, 'option-attrs')
          && has(text, 'ItabStrip') && has(text, 'overlay-l2-tablist') && has(text, 'item-attrs')
          && has(text, 'aria-labelledby') && has(text, 'aria-controls') && tabpanels >= 2
        )
      }
      return has(text, 'role="tablist"') && has(text, 'role="tab"') && has(text, 'aria-selected')
    },
    failReason: '新壳 tab 语义断链：壳未委派 SegmentedControl/ItabStrip 载体（含 attrs 透传与 tabpanel 锚）或载体缺 role=tablist/tab/aria-selected（WAI-ARIA tabs 模式）',
  },
  {
    id: 'S2/roving tabindex + 键盘导航',
    // 键盘导航由两个载体组件内建（方案 C）：逐载体断言 roving 动态绑定 + 四键；
    // key needle 取共同子串，兼容 e.key / event.key 形态
    files: [SEGMENTED_CONTROL, ITAB_STRIP],
    pass(text) {
      const roving = /:tabindex="[^"]*(===|!==)[^"]*\?\s*0\s*:\s*-1/.test(text)
      const keys = has(text, "key === 'ArrowRight'") && has(text, "key === 'ArrowLeft'")
        && has(text, "key === 'Home'") && has(text, "key === 'End'")
      return roving && keys
    },
    failReason: 'tab 载体（SegmentedControl/ItabStrip）缺 roving tabindex 动态绑定（激活 0 / 非激活 -1）或方向键/Home/End keydown 处理',
  },
  {
    id: 'S3/关闭钮为 tab 兄弟独立按钮',
    pass(shell) {
      // overlay-close 独立可聚焦：不在任一 tab 载体元素内部（SegmentedControl/ItabStrip 区间外）
      const closeIdx = shell.indexOf('data-testid="overlay-close"')
      const outsideCarrier = (openTag, closeTag) => {
        const start = shell.indexOf(openTag)
        if (start === -1) return true
        const end = shell.indexOf(closeTag, start)
        return end === -1 || closeIdx < start || closeIdx > end
      }
      return (
        closeIdx !== -1
        && outsideCarrier('<SegmentedControl', '</SegmentedControl>')
        && outsideCarrier('<ItabStrip', '</ItabStrip>')
      )
    },
    failReason: 'overlay-close 关闭钮落在 tab 载体（SegmentedControl/ItabStrip）内部，非 tab 兄弟独立可聚焦位',
  },
  {
    id: 'S4/aria-pressed（运行明细开关）',
    files: [`${OVERLAY_DIR}/run/InstanceHeader.vue`],
    pass(text) {
      return has(text, 'aria-pressed')
    },
    failReason: 'InstanceHeader 运行明细开关缺 aria-pressed（design F6 明细开关语义）',
  },
  {
    id: 'S5/新增 chrome 无 text-3xs 与 2xs',
    files: [SHELL, ...PAGES, ...MODEL_VUES, ...RUN_VUES],
    pass(text) {
      return !has(text, 'text-3xs') && !has(text, 'text-2xs')
    },
    failReason: '新增 chrome 出现 text-3xs / text-2xs（design G2/F4：新增 chrome 字号回到主界面 13px 尺度，最小 12px）',
  },
  {
    id: 'S6/动效仅 transform-opacity',
    files: [SHELL, ...PAGES],
    pass(text) {
      // 模板 transition-[...] 任意类 + scoped <style> transition 声明均不含布局属性
      const layoutTransition = /transition[^"'`\n]*(width|height|box-shadow|margin|padding|top|left|right|bottom)/.test(text)
      return !layoutTransition
    },
    failReason: '壳/pages 的 transition 声明含布局属性（width/height/box-shadow/边距）——动效仅 transform/opacity（design G2；布局过渡触发重排）',
  },
  {
    id: 'S7/命中区基准（方案 C token 统一档）',
    pass(shell) {
      // 命中区锚定 token 档（数值单源 style.css：--panel-head-h 44 与抽屉/九头行共源、
      // --ctl-h-sm 28、ItabStrip 条 44/项 30 内建）——本判据锚壳的 token 接线；退役中间态
      // px 字面负守卫不得回潮（手写 px bar 会绕开 token 单源）
      const retiredPx = ['h-[54px]', 'h-[48px]', 'h-[36px]', 'h-[32px]', 'size-[34px]'].some((px) => has(shell, px))
      return (
        !retiredPx
        && has(shell, 'h-[var(--panel-head-h)]') // L1 栏 44px（方案 C 与抽屉 L1 共档）
        && has(shell, 'size-[var(--ctl-h-sm)]') // 唯一关闭钮 28px
        && has(shell, 'strip-test-id="overlay-l2-bar"') // L2 条委派 ItabStrip（44/30 档内建）
      )
    },
    failReason: '新壳命中区未锚定方案 C token 统一档（--panel-head-h / --ctl-h-sm / ItabStrip L2 委派）或退役 px 字面（54/48/36/32/34）回潮',
  },
  {
    id: 'S8/i18n 双语 chrome 键',
    files: [
      'packages/renderer/src/i18n/locales/zh-CN/workflow-viz.ts',
      'packages/renderer/src/i18n/locales/en-US/workflow-viz.ts',
    ],
    pass(text) {
      const keys = [
        'overlayL1Workflow',
        'overlayTabWorkflowList',
        'overlayTabSchedulerList',
        'overlayTabCanvasList',
        'l1TablistAriaLabel',
        'l2TablistAriaLabel',
        'workflowListTitle',
        'canvasMustFixTag',
        'instanceDetailOff',
        'instanceDetailOn',
        'legendAriaLabel',
        'detailAriaLabel',
        'detailHint',
        'eventsCount',
        'agentTabsAriaLabel',
        'agentPaneCollapse',
        'modelTerminalTitle',
        'thinkingTerminalTitle',
        'thinkingNextDispatchNote',
      ]
      return keys.every((k) => has(text, k))
    },
    failReason: '新增 chrome 文案键双侧 locale 缺失（design G11/F3：i18n 双侧 key 对齐，组件不硬编码可见文案）',
  },
]

// ── demo-v2.html 样式基准对照（参数可选；运行目录 docs/ 下）────────────────────────

let demoChecks = []
const demoPath = process.argv[2]
if (demoPath === undefined) {
  console.log('[info] 未传 demo 样式基准——S9 对照不做（其余判据照常；启用对照传入 demo-v2.html 路径）')
} else {
  const resolved = existsSync(demoPath) ? demoPath : join(process.cwd(), demoPath)
  if (!existsSync(resolved)) {
    console.error(`[FAIL] demo 样式基准不存在：${demoPath}（已尝试 ${resolved}）——显式传入的基准缺失是调用方参数错误，不做静默跳过`)
    process.exit(1)
  }
  const demo = read(resolved)
  const rule = (re) => re.test(demo)
  demoChecks = [
    { id: 'S9a/demo .bar1 54px', ok: rule(/\.bar1\s*\{[^}]*height:\s*54px/) },
    { id: 'S9b/demo .bar2 48px', ok: rule(/\.bar2\s*\{[^}]*height:\s*48px/) },
    { id: 'S9c/demo .seg-btn 36px', ok: rule(/\.seg-btn\s*\{[^}]*height:\s*36px/) },
    { id: 'S9d/demo .l2-tab 32px', ok: rule(/\.l2-tab\s*\{[^}]*height:\s*32px/) },
    { id: 'S9e/demo .icon-btn 34px', ok: rule(/\.icon-btn\s*\{[^}]*width:\s*34px/) },
    { id: 'S9f/demo .agent-pane clamp', ok: rule(/\.agent-pane[^{]*\{[^}]*width:\s*clamp\(400px,\s*40%,\s*640px\)/) },
    { id: 'S9g/demo reduced-motion 双通道', ok: rule(/data-reduce-motion/) && rule(/prefers-reduced-motion/) },
  ]
}

// ── 执行 ─────────────────────────────────────────────────────────────────────────

let failures = 0
const runCheck = (id, ok, failReason, detail) => {
  if (ok) {
    console.log(`[ok] ${id}`)
  } else {
    failures++
    console.error(`[FAIL] ${id} —— ${failReason}`)
    if (detail !== undefined) console.error(`       落点: ${detail}`)
  }
}

const shellText = read(join(ROOT, SHELL))
for (const check of CHECKS) {
  if (check.files === undefined) {
    runCheck(check.id, check.pass(shellText), check.failReason, SHELL)
    continue
  }
  let ok = true
  let missing = []
  for (const rel of check.files) {
    let text
    try {
      text = read(join(ROOT, rel))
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
  runCheck(check.id, ok, check.failReason, missing.join('; '))
}

for (const dc of demoChecks) {
  runCheck(dc.id, dc.ok, 'demo-v2.html 基准样式值缺失或形态漂移（样式基准文件侧）', demoPath)
}

if (failures > 0) {
  console.error(`check-shell-static: ${failures} 项未落定`)
  process.exit(1)
}
console.log('shell-static-ok')
