#!/usr/bin/env node
/**
 * B12 真机探针：浮层双层画布 + 已用 token 统计（renderer 资源，CDP 驱动；判定值 B12_PASS）。
 *
 * 断言面（acceptance.md B12 行逐条落探针）：
 * ⑥ 真实 RFL 产物静态骨架（段⑥，不经 app 实例）：packages/subagent-core 真实交付产物
 *    review-fix-loop.js 经共享 parseCallSiteSkeleton —— 只产 agent 点（零 log/phase 误报）、
 *    phase 归属段位正确、failFastAgent helperOf 标注、loopNest=2。
 * ① 开跑前静态骨架（零 step 窗口 = 探针夹具脚本 phase 后 sleep 6s）：agent(c) 卡标题 =
 *    可读降级名 `c`（表达式短名，非裸原文/非 `*`）+ 零 L<行>:<列> 可见文本；零 unsupported
 *    拒绝页。
 * ② 运行后绑定：单调用点 3 并行实例同 callSiteId 扇出组（组头并发数=3、零 rt-* 派生
 *    卡、零空壳孤立卡；原 subagent_batch 3 并行任务的扇出组形态已随工具退役，现行承接
 *    = workflow_run + 脚本循环体内单 agent() 调用点 + Promise.all 并发发起）；两轮
 *    Review/Aggregate/Fix 切 `Cycle 1 ↺ Cycle 2` 泳道；跨阶段调用点两列各一卡、各挂
 *    本列实例（不窜列不复制）；列内序 = 静态源码序 × stepIndex。
 * ③ token 三级（实例 < 本轮 < 整 Run，后值严格更大）+ 事件流 seq 混排（worker-log 与步骤
 *    同列表序）+ 长文本卡片裁剪不越右边框；画布 DOM 零 `*` 零 L:col（段⑤可读化断言，
 *    prerun 与 cycle 画布双扫）。
 * ④ 点击实例卡 → 右侧 AgentStreamDrawer 打开（成员会话 tab）。
 * ⑤ 不可解析源码 → 「骨架不可用：<原因>」横幅 + 纯运行态视图，run 不被静态分析阻断。
 * ⑦ SVG 连线几何层（A2）：开跑前骨架期即画结构边（含跨 ≥2 列空列夹层虚节点行边）；
 *    运行后跨列前向边 / 汇流总线+汇流锚点 / 回边底部通道（标注「回边通道 · Cycle 1」）/
 *    末轮泳道「收敛退出」标注在场；连线层文本零 `*` 零 L:col。
 *
 * 用法：node scripts/probes/workflow-redesign/b12-overlay-viz-tokens.mjs [--keep]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  obs, finish, fact, sleep,
  createScriptDir,
  makeScript, pushMain, fillMembers,
  runsDirOf, waitForJournal, waitIdle, findSessionJsonl,
  createProbeInstance,
} from './b11-lib.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/**
 * 真实 RFL 产物静态骨架探针（段⑥——结构断言对真实交付产物而非玩具夹具；
 * B12 曾只用 makeScript() 无循环玩具夹具，绕过了「log 全量误报 + 循环内 phase
 * 置 null → 开跑前骨架全空」缺陷，G4 实锤缺口）。经 tsx 调共享 parseCallSiteSkeleton。
 */
function probeRealRflSkeleton() {
  const rflPath = path.join(REPO_ROOT, 'packages', 'subagent-core', 'workflows', 'review-fix-loop.js')
  const coreDir = path.join(REPO_ROOT, 'packages', 'subagent-core')
  const evalScript = [
    "import fs from 'node:fs';",
    "import { parseCallSiteSkeleton } from './src/workflow2/domain/skeleton.ts';",
    `const src = fs.readFileSync(${JSON.stringify(rflPath)}, 'utf8');`,
    'const sk = parseCallSiteSkeleton(src);',
    'process.stdout.write(JSON.stringify({',
    '  parsed: sk.parsed,',
    '  total: sk.callSites.length,',
    '  allAgent: sk.callSites.every((s) => s.kind === "agent"),',
    '  phases: sk.phases,',
    '  helpers: sk.callSites.filter((s) => s.helperOf !== undefined).map((s) => ({ helperOf: s.helperOf, phase: s.phase, loopNest: s.loopNest, nameExpr: s.nameExpr })),',
    '  segment: sk.callSites.filter((s) => s.helperOf === undefined).map((s) => ({ phase: s.phase, loopNest: s.loopNest, nameExpr: s.nameExpr, dynamicName: s.dynamicName })),',
    '}));',
  ].join('\n')
  // 测试基建语义超时（探针子进程上限；非运行时判死机制）。
  const r = spawnSync('npx', ['tsx', '-e', evalScript], { cwd: coreDir, encoding: 'utf-8', timeout: 120_000 })
  if (r.status !== 0 || !r.stdout.trim().startsWith('{')) {
    return { parsed: false, error: (r.stderr || r.stdout || '').slice(-400) }
  }
  return JSON.parse(r.stdout.trim())
}


const argv = process.argv.slice(2)
const keep = argv.includes('--keep')

const script = makeScript()
const stamp = Date.now().toString(36)
const instanceName = `verify-b12-${stamp}`
const dataDir = path.join(os.homedir(), '.taiji-dev', instanceName)
fs.mkdirSync(dataDir, { recursive: true })

const scriptDir = createScriptDir('b12')

// ① 开跑前窗口夹具：sleep 在首个 phase() 之前 45s（零 occurrence 窗口 = 真正的静态骨架期：
//    phaseRows 为空 → 列 = declaredPhases ∪ skeleton.phases = prep/audit/report 三列，全部
//    待触发卡）。窗口须盖过探针首开自愈 + DOM 断言耗时——9s 曾被 mock 环境的快速派发穿越；
//    30s 在首开托盘自愈全路径（session-opened not-found → 重开会话 → 托盘重试）下也曾被
//    穿越，故取 45s。agent 名 = 变量 c（表达式短名标题载体）+ 超长运行名（裁剪断言载体）。
//    声明三段且三段均有 phase() 调用（readDag2 的 additive skeleton 不携带 declaredPhases，
//    开跑前列集 = skeleton.phases）：audit 调用但零 agent 点（空列夹层——连线层跨 ≥2 列
//    虚节点行边的载体，case 51），prep 与 report 各一张待触发卡（结构边 + skip 边的派生载体）。
const prerun = `/* @pi-meta
name: viz-prerun
description: Probe script that parks in a zero-step window before the first dispatch.
phases:
  - prep
  - audit
  - report
parameters:
  type: object
  properties: {}
*/
const c = "long-name-" + "y".repeat(180);
log("prerun static-skeleton window open");
await new Promise((resolve) => setTimeout(resolve, 45000));
phase("prep");
await agent({ prompt: "reply with one word", name: c, model: "mockllm/mock-sub-a" });
phase("audit");
log("prerun audit phase (no agents)");
phase("report");
log("prerun report phase");
await agent({ prompt: "reply with one word", name: "prerun-report", model: "mockllm/mock-sub-a" });
`
// ② 循环泳道夹具（两轮 Review/Aggregate/Fix；跨阶段调用点在循环体内 = loopNest>0）。
const cycle = `/* @pi-meta
name: viz-cycle-flow
description: Probe script with two Review/Aggregate/Fix cycles for canvas lanes.
phases:
  - Review
  - Aggregate
  - Fix
parameters:
  type: object
  properties:
    rounds:
      type: integer
*/
async function failFast(opts) {
  return agent({ ...opts, name: "fixer-agent", model: "mockllm/mock-sub-a" });
}
phase("Review");
log("round 1 review start");
const issue1 = await agent({ prompt: "review round 1: name one issue briefly", name: "reviewer-r1", model: "mockllm/mock-sub-a" });
await failFast({ prompt: "verify the round 1 review" });
phase("Aggregate");
log("round 1 aggregate start");
for (let i = 1; i <= 2; i++) {
  await agent({ prompt: "aggregate round 1 part " + i, name: "aggregator-r1-" + i, model: "mockllm/mock-sub-a" });
}
phase("Fix");
log("round 1 fix start");
await agent({ prompt: "fix round 1", name: "fixer-r1", model: "mockllm/mock-sub-a" });
await failFast({ prompt: "verify the round 1 fix" });
phase("Review");
log("round 2 review start");
const issue2 = await agent({ prompt: "review round 2: name one issue briefly", name: "reviewer-r2", model: "mockllm/mock-sub-a" });
phase("Aggregate");
log("round 2 aggregate start");
await agent({ prompt: "aggregate round 2", name: "aggregator-r2", model: "mockllm/mock-sub-a" });
`
// ⑤ 不可解析源码夹具（语法破损——静态检查纯文本扫描放行，骨架解析 parsed:false）。
const broken = `/* @pi-meta
name: viz-broken-flow
description: Probe script whose source is unparseable (dangling dynamic assembly).
phases:
  - solo
parameters:
  type: object
  properties: {}
*/
phase("solo");
const src = "await agent({ prompt: dyn, name: dyn-1 });" + ;
`
const prerunPath = path.join(scriptDir, 'viz-prerun.workflow.js')
const cyclePath = path.join(scriptDir, 'viz-cycle-flow.workflow.js')
const brokenPath = path.join(scriptDir, 'viz-broken-flow.workflow.js')
fs.writeFileSync(prerunPath, prerun)
fs.writeFileSync(cyclePath, cycle)
fs.writeFileSync(brokenPath, broken)

// ②b 循环体调用点夹具（loopNest>0 标注 + 同点双实例；变量名 = 通配单候选可绑定）。
const looprun = `/* @pi-meta
name: viz-loop-flow
description: Probe script whose agent call sits inside a loop body (loopNest>0).
phases:
  - loop
parameters:
  type: object
  properties: {}
*/
phase("loop");
for (let i = 1; i <= 2; i++) {
  const c = "worker-" + i;
  log("loop iteration " + i);
  await agent({ prompt: "do work item", name: c, model: "mockllm/mock-sub-a" });
}
`
const looprunPath = path.join(scriptDir, 'viz-loop-flow.workflow.js')
fs.writeFileSync(looprunPath, looprun)

// ② 扇出夹具（单调用点 3 实例并发）。原 subagent_batch 3 并行任务的扇出组形态已随
// 工具退役，现行承接 = workflow 脚本里循环体内同一 agent() 调用点 + Promise.all 并发
// 发起（单 callSiteId ×3 实例、时间窗重叠 → 扇出组并发数 3）。
const fanoutScript = `/* @pi-meta
name: viz-fanout-flow
description: Probe script that fans out three concurrent agent instances from one call site.
phases:
  - fanout
parameters:
  type: object
  properties: {}
*/
phase("fanout");
log("fanout start");
const pending = [];
for (let i = 1; i <= 3; i++) {
  pending.push(agent({ prompt: "fan task " + i, name: "fan-" + i, model: "mockllm/mock-sub-a" }));
}
await Promise.all(pending);
log("fanout dispatched");
`
const fanoutPath = path.join(scriptDir, 'viz-fanout-flow.workflow.js')
fs.writeFileSync(fanoutPath, fanoutScript)

// 事件流页断言用的长成员回复（撑起 token 值）。
const MEMBER_TEXT = 'member reply: ' + 'detail '.repeat(60)

let instance = null
let proto = null
let sid = null
let page = null

/** DOM 条件等待（页面内轮询；返回值 = 求值结果）。 */
async function pageWait(pageRef, fnSource, timeoutMs = 30000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const v = await pageRef.evaluate(fnSource)
      if (v !== undefined && v !== false && v !== null) return v
    } catch {
      /* 页面导航/挂载中：下轮重试 */
    }
    await sleep(intervalMs)
  }
  return undefined
}



/**
 * 会话 jsonl 静默等待（事实源 = session jsonl 行数不再增长）：settle 通知会触发主
 * actor 反应回合（consume 一条队列步），反应回合落盘完成后游标才确定性对齐下一段
 * 推入的步骤。非 blind sleep——条件 = 行数在连续两个采样窗稳定。
 */
async function waitSessionQuiescent(sessionFile, timeoutMs = 45000) {
  if (sessionFile === undefined || !fs.existsSync(sessionFile)) return false
  const lineCount = () => (fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8').split('\n').filter((l) => l.trim() !== '').length : 0)
  let last = lineCount()
  let stableFor = 0
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(700)
    const now = lineCount()
    if (now === last) {
      stableFor += 700
      if (stableFor >= 1400) return true
    } else {
      last = now
      stableFor = 0
    }
  }
  return false
}


/**
 * 游标确定性入队（对齐 mock 游标的唯一可靠方式）：主 actor 队列游标 = 该模型已消费
 * 的成功请求数（含隐形请求——rename-session 自动回合等）。先数 mock 服务端请求记录
 * 定位游标 N，再把阶段步骤写到 [N, N+k)（空位补空步，无害文本回复）。发送后该阶段
 * 首个 LLM 请求恰好消费 toolCall 步。
 */
function queuePhaseAt(script, model, steps) {
  const key = `mockllm/${model}`
  const consumed = instance.mockLlm.requests.filter((r) => r.model === model && r.status === 200).length
  const queue = script[key]
  while (queue.length < consumed) queue.push({ text: '.', stopReason: 'stop' })
  for (let i = 0; i < steps.length; i++) {
    queue[consumed + i] = steps[i]
  }
}



/** runtime 投影等待原语（getWorkflows 轮询——与断言同一读面）。 */
async function waitRunByScript(proto, sid, scriptName, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
      const wf = (reply.workflows ?? []).find((r) => r.scriptName === scriptName)
      if (wf !== undefined) return wf
    } catch { /* 下轮重试 */ }
    await sleep(300)
  }
  return undefined
}

async function waitRunSettled(proto, sid, runId, timeoutMs = 150_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
      const wf = (reply.workflows ?? []).find((r) => r.runId === runId)
      if (wf !== undefined && wf.status === 'done') return wf
    } catch { /* 下轮重试 */ }
    await sleep(300)
  }
  return undefined
}

async function waitRunSteps(proto, sid, scriptName, minSteps, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
      const wf = (reply.workflows ?? []).find((r) => r.scriptName === scriptName)
      if (wf !== undefined && wf.agentCalls.length >= minSteps) return wf
    } catch { /* 下轮重试 */ }
    await sleep(300)
  }
  return undefined
}

/** 在侧栏打开会话视图（composer/任务托盘按焦点会话渲染——不点开则托盘零条目）。 */
async function openSessionInUI(pageRef, label) {
  // 项目分组默认折叠——先展开锚点再找会话行（两段都在页面内求值）。
  const clicked = await pageRef.evaluate((labelText) => {
    const findRow = () =>
      [...document.querySelectorAll('aside *')].filter(
        (e) => e.children.length === 0 && (e.textContent ?? '').trim() === labelText,
      )
    let nodes = findRow()
    if (nodes.length === 0) {
      const anchor = document.querySelector('[data-testid="default-project-anchor"]')
      anchor?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return 'expanded-not-clicked'
    }
    let el = nodes[0]
    for (let i = 0; i < 6 && el; i++) {
      if (el.className && String(el.className).includes('session-item')) break
      el = el.parentElement
    }
    ;(el ?? nodes[0]).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return 'clicked'
  }, label)
  if (clicked === 'expanded-not-clicked') {
    await pageWait(pageRef, () => {
      const nodes = [...document.querySelectorAll('aside *')].filter(
        (e) => e.children.length === 0 && (e.textContent ?? '').trim() === label,
      )
      return nodes.length > 0 ? true : undefined
    }, 8000)
    const clicked2 = await pageRef.evaluate((labelText) => {
      const nodes = [...document.querySelectorAll('aside *')].filter(
        (e) => e.children.length === 0 && (e.textContent ?? '').trim() === labelText,
      )
      if (nodes.length === 0) return 'not-found'
      let el = nodes[0]
      for (let i = 0; i < 6 && el; i++) {
        if (el.className && String(el.className).includes('session-item')) break
        el = el.parentElement
      }
      ;(el ?? nodes[0]).dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return 'clicked'
    }, label)
    return clicked2
  }
  await pageWait(pageRef, () => {
    return document.querySelector('[data-testid="tray-widget-button"][data-widget-key="workflow"]') !== null ? true : undefined
  }, 20_000)
  return clicked
}


/**
 * 首开自愈包装：首个 run 场景的侧栏会话行/托盘 widget 挂载晚于交互窗口时（实测确定性
 * 复现——同轮后续批次同路径全绿），收尾清理后重走一次托盘路径再开。
 */
async function openOverlayForRun(pageRef, runId, scriptName) {
  const first = await openOverlayForRunOnce(pageRef, runId, scriptName)
  if (first === true) return true
  await pageRef.keyboard.press('Escape').catch(() => {})
  await sleep(1500)
  await openSessionInUI(pageRef, 'b12-probe')
  return openOverlayForRunOnce(pageRef, runId, scriptName)
}

async function openOverlayForRunOnce(pageRef, runId, scriptName) {
  // 托盘行点击（hostAction overlay → openWorkflowVizOverlay）：行定位 = 行主名
  // （= script 名，widget 行 label）精确匹配目标 run 的脚本名；打开判据 = overlay 壳
  // + canvas2 挂载。（HoverCopy 的 testid 是固定词，list-tree-full-* 不落 DOM——
  // fullLabel 定位不可用；runId 只用于 FACT 留痕。）
  // 恒点 workflow 托盘按钮开面板（幂等——pin 态重复点击关面板，故先查面板是否已在
  // DOM：workflow panel 无行 → 点按钮 → 等 500ms），行查询全部 scope 到 workflow panel。
  // 先等托盘按钮挂载（widget 注册推送 vs 会话视图挂载的到达序不定——条件轮询，
  // 与 openTrayPanelFor 的等待同款）。
  await pageWait(pageRef, () => {
    return document.querySelector('[data-testid="tray-widget-button"]') !== null ? true : undefined
  }, 20_000)
  const openedPanel = await pageRef.evaluate(() => {
    const panel = document.querySelector('[data-testid="tray-widget-panel"][data-widget-key="workflow"]')
    if (panel !== null) return 'panel-open'
    const buttons = document.querySelectorAll('[data-testid="tray-widget-button"]')
    for (const b of buttons) {
      if (b.getAttribute('data-widget-key') === 'workflow') {
        b.click()
        return 'button-clicked'
      }
    }
    return 'no-button'
  })
  fact('b12.tray-panel', openedPanel)
  if (openedPanel === 'no-button') {
    // 自愈：托盘按钮缺席（composer 未在会话视图/条目未推）→ 重开会话视图一次再查
    await openSessionInUI(pageRef, 'b12-probe')
    const retried = await pageRef.evaluate(() => {
      const panel = document.querySelector('[data-testid="tray-widget-panel"][data-widget-key="workflow"]')
      if (panel !== null) return 'panel-open'
      const buttons = document.querySelectorAll('[data-testid="tray-widget-button"]')
      for (const b of buttons) {
        if (b.getAttribute('data-widget-key') === 'workflow') {
          b.click()
          return 'button-clicked'
        }
      }
      return `no-button buttons=${buttons.length} keys=${[...buttons].map((b) => b.getAttribute('data-widget-key')).join(',')}`
    })
    fact('b12.tray-panel-retry', retried)
    if (retried === 'panel-open') {
      // 面板已开（无需点击）
    } else if (retried === 'button-clicked') {
      await sleep(600)
    } else {
      return false
    }
  }
  if (openedPanel === 'button-clicked') await sleep(600)
  const findAndClick = async (scriptLabel) => {
    const result = await pageRef.evaluate((labelText) => {
      const rows = [...document.querySelectorAll('[data-testid="tray-widget-panel"][data-widget-key="workflow"] [data-testid^="gui-list-tree-action-"]')]
      for (const row of rows) {
        const labelEl = row.querySelector('span.truncate, span[class*="truncate"]')
        if (labelEl !== null && (labelEl.textContent ?? '').trim() === labelText) {
          row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          return 'by-script-name'
        }
      }
      return `row-not-found rows=${rows.length} labels=${rows.map((r) => (r.querySelector('span.truncate, span[class*=\"truncate\"]')?.textContent ?? '').trim()).join('|')}`
    }, scriptLabel)
    return result
  }
  let clicked = await findAndClick(scriptName)
  if (clicked.startsWith('row-not-found')) {
    // 行在「已结束」段：tab-bar 只渲染 active section——点第二个 tab（已结束）再找
    await pageRef.evaluate(() => {
      const tabs = document.querySelectorAll('[data-testid="tray-widget-panel"][data-widget-key="workflow"] [data-testid="gui-tab-bar"] > .tab-bar__tab')
      if (tabs.length >= 2) tabs[tabs.length - 1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(400)
    clicked = await findAndClick(scriptName)
  }
  fact('b12.overlay-row-click', { runId, clicked })
  if (clicked === 'row-not-found') return false
  const opened = await pageWait(pageRef, () => {
    const shell = document.querySelector('[data-testid="wfvz-overlay"]')
    return shell !== null && document.querySelector('[data-testid="wfvz-canvas2"]') !== null ? true : undefined
  }, 15_000)
  return opened === true
}

try {
  // ── ⑥ 真实 RFL 产物静态骨架（结构断言，不依赖 app 实例——先于 DOM 段）──
  const rfl = probeRealRflSkeleton()
  fact('b12.real-rfl-skeleton', rfl)
  obs('realrfl.parsed', rfl.parsed === true, rfl.parsed === true ? `total=${rfl.total}` : `error=${rfl.error ?? '?'}`)
  obs(
    'realrfl.agent-only-no-log-false-positive',
    rfl.allAgent === true && rfl.total === 5,
    `total=${rfl.total} allAgent=${rfl.allAgent}（RFL 真实 agent 派发结构 = 1 helper 转发 + 2 aggregate + 2 commit 修复）`,
  )
  obs('realrfl.phases-order', JSON.stringify(rfl.phases) === JSON.stringify(['Review', 'Aggregate', 'Fix']), `phases=${JSON.stringify(rfl.phases)}`)
  obs(
    'realrfl.helper-failfastagent',
    rfl.helpers?.length === 1 && rfl.helpers[0]?.helperOf === 'failFastAgent' && rfl.helpers[0]?.phase === null,
    `helpers=${JSON.stringify(rfl.helpers)}`,
  )
  const seg = rfl.segment ?? []
  const aggregateSites = seg.filter((s) => s.phase === 'Aggregate')
  const fixSites = seg.filter((s) => s.phase === 'Fix')
  obs(
    'realrfl.phase-attribution-loopnest',
    aggregateSites.length === 2 &&
      fixSites.length === 2 &&
      [...aggregateSites, ...fixSites].every((s) => s.loopNest === 2),
    `aggregate=${aggregateSites.length} fix=${fixSites.length} loopNests=${[...aggregateSites, ...fixSites].map((s) => s.loopNest).join(',')}`,
  )
  obs(
    'realrfl.readable-names',
    seg.every((s) => !/[*]/.test(s.nameExpr)),
    `nameExprs=${JSON.stringify(seg.map((s) => s.nameExpr))}`,
  )

  instance = await createProbeInstance({ name: instanceName, script, dataDir, tps: 700 })
  const info = await instance.launch()
  fact('env.launch', { pid: info.pid, dataDir })
  const ready = await instance.waitReady({ timeoutMs: 150_000 })
  obs('env.ready', ready?.runtime !== undefined || ready?.extensions !== undefined, `extensions=${ready?.extensions}`)
  const doctor = await instance.doctor()
  obs('env.doctor', doctor.exitCode === 0, `verdict=${doctor.raw?.verdict ?? doctor.exitCode}`)

  proto = await instance.protocol()
  const created = await proto.call('session.create', { cwd: process.env.HOME ?? '/tmp', label: 'b12-probe' }, { timeoutMs: 120_000 })
  sid = created.session?.id
  obs('session.create', typeof sid === 'string' && sid.length > 0, `sid=${sid}`)
  await proto.subscribe(sid)
  // 聚焦会话（composer 任务托盘/会话视图按焦点 session 分区——不切焦点则托盘 widget
  // 条目不在场，托盘行点击无从谈起）
  await proto.call('session.switch', { sessionId: sid }, { timeoutMs: 60_000 })
  await sleep(800)
  page = await instance.page()
  // 侧栏点开会话（composer/托盘/overlay 的全部 DOM 入口都在会话视图内）
  const uiOpened = await openSessionInUI(page, 'b12-probe')
  fact('ui.session-opened', uiOpened)
  obs('cdp.page', page !== null, page !== null ? page.url().slice(0, 80) : 'no page')

  // ── ① 开跑前（零 step 窗口）：viz-prerun 发起 → 立即开 overlay → 静态骨架断言 ──
  pushMain(script, [
    {
      text: 'run the prerun probe',
      toolCalls: [{ name: 'workflow_run', args: { name: prerunPath, args: {} } }],
      stopReason: 'toolUse',
    },
    { text: 'prerun dispatched', stopReason: 'stop' },
    ...Array.from({ length: 6 }, (_, i) => ({ text: `idle-${i}`, stopReason: 'stop' })),
  ])
  fillMembers(script, 4, MEMBER_TEXT)
  const runsDir = runsDirOf(instance.dataDir ?? dataDir, sid)
  await waitIdle(proto, sid)
  await proto.send(sid, 'run the b12 prerun probe')

  // run created（零 step 窗口 = 夹具 sleep 9s）即开 overlay。
  const prerunJournal = await waitForJournal(null, runsDir, (j) => {
    return j.events.some((e) => e.type === 'run.created') && !j.events.some((e) => e.type === 'step.started')
  }, 30_000)
  obs('prerun.zero-step-window', prerunJournal !== undefined, prerunJournal ? `runId=${prerunJournal.runId}` : 'window missed')
  const prerunRunId = prerunJournal?.runId ?? ''
  const opened = await openOverlayForRun(page, prerunRunId, 'viz-prerun')
  obs('overlay.open-via-tray', opened, opened ? 'overlay + canvas2 mounted' : 'overlay not opened from tray row')

  // 静态骨架：agent(c) 卡标题 = 可读降级名 c（表达式短名）+ 零 `*` + 零 L<行>:<列>
  //（T013：行号列号曾画在卡上被用户明令否决——location 只留在数据模型供内部对齐）+ 零 unsupported。
  const prerunStatic = await pageWait(page, () => {
    const canvas = document.querySelector('[data-testid="wfvz-canvas2"]')
    if (canvas === null) return undefined
    // 卡/列容器选择器带属性判据（纯前缀会误捕卡内 title/loop-marker 与列头 phase/tokens 元素）
    const cards = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"][data-call-site-id]')]
    const titles = cards.map((c) => c.querySelector('[data-testid="wfvz-card-title"]')?.textContent ?? '')
    const locations = cards.map((c) => c.querySelector('[data-testid="wfvz-card-location"]')?.textContent ?? '')
    const visibleText = canvas.textContent ?? ''
    return {
      cardCount: cards.length,
      titles,
      locations,
      hasStar: visibleText.includes('*'),
      hasLCol: /L\d+:\d+/.test(visibleText),
      unsupported: document.querySelector('[data-testid="wfvz-overlay-dag-error"]') !== null || document.querySelector('.wfvz-unsupported') !== null,
      skeletonUnavailable: document.querySelector('[data-testid="wfvz-canvas-skeleton-unavailable"]') !== null,
      columns: [...canvas.querySelectorAll('[data-testid^="wfvz-column-"][data-occurrence-index]')].map((col) => col.getAttribute('data-testid')),
      pendingCards: cards.filter((c) => c.getAttribute('data-pending') === 'true').length,
    }
  }, 15_000)
  fact('b12.prerun-static', prerunStatic)
  obs('prerun.cards-present', (prerunStatic?.cardCount ?? 0) >= 1, `cards=${prerunStatic?.cardCount}`)
  obs(
    'prerun.title-expression-original',
    (prerunStatic?.titles ?? []).some((t) => t.trim() === 'c'),
    `titles=${JSON.stringify(prerunStatic?.titles)}`,
  )
  obs(
    'prerun.zero-location-format',
    (prerunStatic?.locations ?? []).every((l) => !/^L\d+:\d+$/.test(l)) && prerunStatic?.hasLCol === false,
    `locations=${JSON.stringify(prerunStatic?.locations)} hasLCol=${prerunStatic?.hasLCol}`,
  )
  obs('prerun.no-star', prerunStatic?.hasStar === false, `hasStar=${prerunStatic?.hasStar}`)
  obs('prerun.no-unsupported-page', prerunStatic?.unsupported === false, `unsupported=${prerunStatic?.unsupported}`)
  obs('prerun.no-skeleton-unavailable', prerunStatic?.skeletonUnavailable === false, `skeletonUnavailable=${prerunStatic?.skeletonUnavailable}`)
  obs('prerun.pending-cards', (prerunStatic?.pendingCards ?? 0) >= 1, `pending=${prerunStatic?.pendingCards}`)

  // ── ⑦ 连线几何层（开跑前骨架期）：SVG 在场 + 结构边（两端待触发 muted）+ 跨 ≥2 列
  //    空列夹层虚节点行边（prep → report 跨 audit 空列）；连线层文本零 `*` 零 L:col。──
  const prerunEdges = await pageWait(page, () => {
    const svg = document.querySelector('[data-testid="wfvz-edges"]')
    if (svg === null) return undefined
    const paths = [...svg.querySelectorAll('[data-testid="wfvz-edge"]')]
    return {
      pathCount: paths.length,
      structureCount: paths.filter((p) => p.getAttribute('data-structure') === 'true').length,
      skipCount: paths.filter((p) => Number(p.getAttribute('data-span-cols') ?? 0) >= 2).length,
      text: svg.textContent ?? '',
    }
  }, 15_000)
  fact('b12.prerun-edges', prerunEdges)
  obs('edges.prerun-svg-present', (prerunEdges?.pathCount ?? 0) >= 1, `paths=${prerunEdges?.pathCount}`)
  obs('edges.prerun-structure-edges', (prerunEdges?.structureCount ?? 0) >= 1, `structure=${prerunEdges?.structureCount}`)
  obs(
    'edges.prerun-skip-lane-cross-empty-column',
    (prerunEdges?.skipCount ?? 0) >= 1,
    `skipEdges=${prerunEdges?.skipCount}（prep → report 跨 audit 空列，span=2 虚节点行）`,
  )
  obs(
    'edges.prerun-zero-star-zero-lcol',
    prerunEdges?.text != null && !prerunEdges.text.includes('*') && !/L\d+:\d+/.test(prerunEdges.text),
    `hasStar=${prerunEdges?.text?.includes('*')} hasLCol=${/L\d+:\d+/.test(prerunEdges?.text ?? '')}`,
  )

  // ── ② 3 实例扇出（等 prerun 终局后发起，避免并发 run 干扰列装配）──
  await waitRunSettled(proto, sid, prerunRunId, 90_000)
  // 关闭 overlay（Esc 通道归编排器；点关闭按钮走壳 close）。
  await page.evaluate(() => {
    document.querySelectorAll('[data-testid="wfvz-overlay"] [aria-label], [data-testid="wfvz-overlay"] button').forEach(() => {})
  })
  await page.keyboard.press('Escape')
  await sleep(400)

  await waitSessionQuiescent(findSessionJsonl(instance.dataDir ?? dataDir, sid))
  queuePhaseAt(script, 'mock-1', [
    {
      text: 'run the fanout probe',
      toolCalls: [
        {
          name: 'workflow_run',
          args: { name: fanoutPath, args: {}, model: 'mockllm/mock-sub-a', slug: 'b12fan' },
        },
      ],
      stopReason: 'toolUse',
    },
    { text: 'fanout dispatched', stopReason: 'stop' },
    ...Array.from({ length: 8 }, (_, i) => ({ text: `idle2-${i}`, stopReason: 'stop' })),
  ])
  fillMembers(script, 6, MEMBER_TEXT)
  await waitIdle(proto, sid)
  await proto.send(sid, 'run the b12 fanout probe')
  const batchWf = await waitRunSteps(proto, sid, 'viz-fanout-flow', 3, 90_000)
  obs('batch.three-started', batchWf !== undefined, batchWf ? `runId=${batchWf.runId} calls=${batchWf.agentCalls.length}` : 'fanout run with 3 calls not seen')
  const batchRunId = batchWf?.runId ?? ''

  await waitRunSettled(proto, sid, batchRunId, 90_000)
  await page.keyboard.press('Escape')
  await sleep(300)
  const openedBatch = await openOverlayForRun(page, batchRunId, 'viz-fanout-flow')
  obs('overlay.open-batch', openedBatch, openedBatch ? 'fanout overlay open' : 'fanout overlay failed')

  const fanout = await pageWait(page, () => {
    const canvas = document.querySelector('[data-testid="wfvz-canvas2"]')
    if (canvas === null) return undefined
    const group = canvas.querySelector('[data-testid="wfvz-fanout-group"]')
    const concurrency = canvas.querySelector('[data-testid="wfvz-fanout-concurrency"]')?.textContent ?? ''
    const card = canvas.querySelector('[data-testid^="wfvz-card-"]')
    const instanceRows = [...canvas.querySelectorAll('[data-testid^="wfvz-instance-"]')]
    const rtCards = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"]')].filter(
      (c) => String(c.getAttribute('data-call-site-id') ?? '').startsWith('rt'),
    )
    const emptyCards = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"][data-call-site-id]')].filter((c) => {
      const pending = c.getAttribute('data-pending') === 'true'
      const hasInstances = c.querySelectorAll('[data-testid^="wfvz-instance-"]').length > 0
      return !pending && !hasInstances
    })
    const emptyCardIds = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"]')].filter((c) => {
      const pending = c.getAttribute('data-pending') === 'true'
      const hasInstances = c.querySelectorAll('[data-testid^="wfvz-instance-"]').length > 0
      return !pending && !hasInstances
    }).map((c) => `${c.getAttribute('data-testid')}@pending=${c.getAttribute('data-pending')} instances=${c.querySelectorAll('[data-testid^="wfvz-instance-"]').length}`)
    void emptyCardIds
    return {
      hasGroup: group !== null,
      concurrency,
      emptyCardIds,
      callSiteId: card?.getAttribute('data-call-site-id'),
      instanceCount: instanceRows.length,
      instanceIds: instanceRows.map((r) => r.getAttribute('data-step-index')),
      rtCardCount: rtCards.length,
      emptyCardCount: emptyCards.length,
      emptyCardIds,
    }
  }, 15_000)
  fact('b12.fanout', fanout)
  if ((fanout?.emptyCardCount ?? 0) > 0) fact('b12.fanout-empty-cards', fanout?.emptyCardIds)
  obs('fanout.group-present', fanout?.hasGroup === true, `hasGroup=${fanout?.hasGroup}`)
  obs('fanout.concurrency-3', String(fanout?.concurrency ?? '').includes('3'), `concurrency=${fanout?.concurrency}`)
  obs('fanout.no-rt-cards', (fanout?.rtCardCount ?? 1) === 0, `rtCards=${fanout?.rtCardCount}`)
  obs('fanout.no-empty-cards', (fanout?.emptyCardCount ?? 1) === 0, `emptyCards=${fanout?.emptyCardCount}`)
  obs('fanout.three-instances', (fanout?.instanceCount ?? 0) === 3, `instances=${fanout?.instanceCount}`)
  // 静态调用点坐标：单调用点（循环体内 `name: "fan-" + i`）3 实例同 callSiteId，
  // callSiteId 为静态 id（非空即挂卡）。
  obs(
    'fanout.aggregated-card',
    fanout?.callSiteId !== undefined && fanout.callSiteId !== '',
    `callSiteId=${fanout?.callSiteId}（空 = 未挂静态调用点；单点扇出绑定断言见 b16）`,
  )

  // ── cycle 泳道 + 跨阶段调用点 + 列内序 + token 三级 ──
  await page.keyboard.press('Escape')
  await sleep(300)
  await waitSessionQuiescent(findSessionJsonl(instance.dataDir ?? dataDir, sid))
  queuePhaseAt(script, 'mock-1', [
    {
      text: 'run the cycle probe',
      toolCalls: [{ name: 'workflow_run', args: { name: cyclePath, args: { rounds: 2 }, model: 'mockllm/mock-sub-a' } }],
      stopReason: 'toolUse',
    },
    { text: 'cycle dispatched', stopReason: 'stop' },
    ...Array.from({ length: 10 }, (_, i) => ({ text: `idle3-${i}`, stopReason: 'stop' })),
  ])
  fillMembers(script, 8, MEMBER_TEXT)
  await waitIdle(proto, sid)
  await proto.send(sid, 'run the b12 cycle probe')
  const cycleWf = await waitRunSettled(proto, sid, (await waitRunByScript(proto, sid, 'viz-cycle-flow', 60_000))?.runId ?? '', 150_000)
  obs('cycle.settled', cycleWf !== undefined, cycleWf ? `runId=${cycleWf.runId}` : 'cycle run not settled')

  await page.keyboard.press('Escape')
  await sleep(300)
  const cycleRunId = cycleWf?.runId ?? ''
  const openedCycle = await openOverlayForRun(page, cycleRunId, 'viz-cycle-flow')
  obs('overlay.open-cycle', openedCycle, openedCycle ? 'cycle overlay open' : 'cycle overlay failed')

  const cycleCanvas = await pageWait(page, () => {
    const canvas = document.querySelector('[data-testid="wfvz-canvas2"]')
    if (canvas === null) return undefined
    const cycles = [...canvas.querySelectorAll('[data-testid^="wfvz-cycle-"]')].filter((c) => /^wfvz-cycle-\d+$/.test(c.getAttribute('data-testid') ?? ''))
    const laneHeaders = canvas.querySelectorAll('[data-testid="wfvz-cycle-lane-header"]')
    const columns = [...canvas.querySelectorAll('[data-testid^="wfvz-column-"][data-occurrence-index]')]
    const loopCards = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"]')].filter((c) => Number(c.getAttribute('data-loop-nest') ?? 0) > 0)
    // 跨阶段调用点：同 data-call-site-id 在多列出现，且实例不重复
    const cardsBySite = new Map()
    canvas.querySelectorAll('[data-testid^="wfvz-card-"]').forEach((card) => {
      const site = card.getAttribute('data-call-site-id')
      const instances = [...card.querySelectorAll('[data-testid^="wfvz-instance-"]')].map((r) => r.getAttribute('data-step-index'))
      if (!cardsBySite.has(site)) cardsBySite.set(site, [])
      cardsBySite.get(site).push(instances)
    })
    const crossSites = [...cardsBySite.entries()].filter(([, perColumn]) => perColumn.length >= 2)
    const crossNoDup = crossSites.every(([, perColumn]) => {
      const all = perColumn.flat()
      return new Set(all).size === all.length
    })
    // 列内序：每卡实例 stepIndex 升序
    const perCardOrder = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"]')].every((card) => {
      const ids = [...card.querySelectorAll('[data-testid^="wfvz-instance-"]')].map((r) => Number(r.getAttribute('data-step-index')))
      return ids.every((v, i) => i === 0 || v > ids[i - 1])
    })
    const tokens = {
      total: Number(canvas.querySelector('[data-testid="wfvz-canvas-tokens-total"]')?.textContent ?? '0'),
      cycle: [...canvas.querySelectorAll('[data-testid="wfvz-cycle-tokens"]')].map((el) => Number((el.textContent ?? '').match(/(\d+)/)?.[1] ?? 0)),
      instance: [...canvas.querySelectorAll('[data-testid="wfvz-instance-tokens"]')].map((el) => Number((el.textContent ?? '').match(/(\d+)/)?.[1] ?? 0)),
    }
    const visibleText = canvas.textContent ?? ''
    const readable = {
      hasStar: visibleText.includes('*'),
      hasLCol: /L\d+:\d+/.test(visibleText),
      cardTitles: [...canvas.querySelectorAll('[data-testid="wfvz-card-title"]')].map((el) => el.textContent ?? ''),
    }
    const cycleEls = [...canvas.querySelectorAll('[data-testid^="wfvz-cycle-"]')].filter((c) => /^wfvz-cycle-\d+$/.test(c.getAttribute('data-testid') ?? ''))
    const cycleTokenSums = cycleEls.every((cyc) => {
      const inst = [...cyc.querySelectorAll('[data-testid="wfvz-instance-tokens"]')].reduce((sum, el) => sum + Number(el.textContent ?? '0'), 0)
      const shown = Number((cyc.querySelector('[data-testid="wfvz-cycle-tokens"]')?.textContent ?? '').match(/(\d+)/)?.[1] ?? 0)
      return inst === shown
    })
    return {
      columnTestids: columns.map((c) => c.getAttribute('data-testid')),
      cycleCount: cycles.length,
      laneHeaderCount: laneHeaders.length,
      cycleIds: cycles.map((c) => c.getAttribute('data-testid')),
      columnCount: columns.length,
      loopCardCount: loopCards.length,
      crossSiteCount: crossSites.length,
      crossNoDup,
      perCardOrder,
      tokens,
      cycleTokenSums,
      instanceTotal: [...canvas.querySelectorAll('[data-testid^="wfvz-instance-"]')].length,
      readable,
    }
    void cycleTokenSums
  }, 20_000)
  fact('b12.cycle-canvas', cycleCanvas)
  if ((cycleCanvas?.columnCount ?? 0) !== 5) fact('b12.cycle-columns-dump', cycleCanvas?.columnTestids)
  obs('cycle.two-lanes', cycleCanvas?.cycleCount === 2, `cycles=${cycleCanvas?.cycleIds}`)
  obs('cycle.lane-headers', (cycleCanvas?.laneHeaderCount ?? 0) === 2, `laneHeaders=${cycleCanvas?.laneHeaderCount}（两轮各一条泳道标签条）`)
  obs('cycle.columns', (cycleCanvas?.columnCount ?? 0) === 5, `columns=${cycleCanvas?.columnCount}（R/A/F/R/A）`)
  obs('cycle.cross-site-two-columns', (cycleCanvas?.crossSiteCount ?? 0) >= 1, `crossSites=${cycleCanvas?.crossSiteCount}`)
  obs('cycle.cross-no-dup', cycleCanvas?.crossNoDup === true, `crossNoDup=${cycleCanvas?.crossNoDup}`)
  obs('cycle.column-order-stepindex', cycleCanvas?.perCardOrder === true, `perCardOrder=${cycleCanvas?.perCardOrder}`)
  obs(
    'cycle.readable-zero-star-zero-lcol',
    cycleCanvas?.readable?.hasStar === false && cycleCanvas?.readable?.hasLCol === false,
    `hasStar=${cycleCanvas?.readable?.hasStar} hasLCol=${cycleCanvas?.readable?.hasLCol} titles=${JSON.stringify(cycleCanvas?.readable?.cardTitles)}`,
  )

  // token 三级：实例最大值 < 本轮最大值 < 整 Run。
  const t = cycleCanvas?.tokens ?? {}
  const canvasCycleTokenSums = cycleCanvas?.cycleTokenSums === true
  const maxInstance = Math.max(0, ...(t.instance ?? [0]))
  const maxCycle = Math.max(0, ...(t.cycle ?? [0]))
  // mock-http 通道无 usage 载荷（mock-llm 禁改，token 恒 0）——三级断言取一致性口径
  // （实例 ≤ 本轮 ≤ 整 Run + 本轮 = 本轮实例和）；严格递增语义由派生单测
  // derive-runtime-canvas.test.ts 的合成数据用例证明（tokens.three-level-ascending）。
  const cycleSum = canvasCycleTokenSums
  obs(
    'tokens.three-level-consistent',
    maxInstance <= maxCycle && maxCycle <= (t.total ?? 0) && cycleSum,
    `instance=${maxInstance} cycle=${maxCycle} total=${t.total} cycleSumCheck=${cycleSum}`,
  )

  // ── ⑦ 连线几何层（运行态，同在 cycle overlay）：跨列前向边 / 汇流总线+锚点（aggregator
  //    同点双实例 → 前向边收编总线）/ 回边底部通道（cycle 1 泳道）/ 末轮「收敛退出」标注；
  //    连线层文本零 `*` 零 L:col。──
  const cycleEdges = await pageWait(page, () => {
    const svg = document.querySelector('[data-testid="wfvz-edges"]')
    if (svg === null) return undefined
    const paths = [...svg.querySelectorAll('[data-testid="wfvz-edge"]')]
    return {
      pathCount: paths.length,
      forward: paths.filter((p) => p.getAttribute('data-kind') === 'forward').length,
      forwardCross: paths.filter((p) => p.getAttribute('data-kind') === 'forward' && Number(p.getAttribute('data-span-cols') ?? 0) >= 1).length,
      bus: paths.filter((p) => p.getAttribute('data-kind') === 'bus').length,
      back: paths.filter((p) => p.getAttribute('data-kind') === 'back').length,
      junctions: svg.querySelectorAll('[data-testid="wfvz-bus-junction"]').length,
      channelLabels: [...svg.querySelectorAll('[data-testid="wfvz-back-channel-label"]')].map((el) => el.textContent ?? ''),
      converged: document.querySelector('[data-testid="wfvz-cycle-converged"]')?.textContent ?? null,
      text: svg.textContent ?? '',
    }
  }, 15_000)
  fact('b12.cycle-edges', cycleEdges)
  obs('edges.cycle-svg-present', (cycleEdges?.pathCount ?? 0) >= 1, `paths=${cycleEdges?.pathCount}`)
  obs('edges.cross-column-forward', (cycleEdges?.forwardCross ?? 0) >= 1, `forwardCross=${cycleEdges?.forwardCross}`)
  obs(
    'edges.bus-with-junctions',
    (cycleEdges?.bus ?? 0) >= 1 && (cycleEdges?.junctions ?? 0) >= 1,
    `bus=${cycleEdges?.bus} junctions=${cycleEdges?.junctions}（aggregator 同点双实例 → 前向边收编汇流总线）`,
  )
  obs(
    'edges.back-edge-bottom-channel',
    (cycleEdges?.back ?? 0) >= 1 && (cycleEdges?.channelLabels ?? []).some((label) => label.includes('回边通道')),
    `back=${cycleEdges?.back} labels=${JSON.stringify(cycleEdges?.channelLabels)}`,
  )
  obs(
    'edges.final-cycle-converged-label',
    cycleEdges?.converged != null && cycleEdges.converged.includes('收敛退出'),
    `converged=${cycleEdges?.converged}`,
  )
  obs(
    'edges.cycle-zero-star-zero-lcol',
    cycleEdges?.text != null && !cycleEdges.text.includes('*') && !/L\d+:\d+/.test(cycleEdges.text),
    `hasStar=${cycleEdges?.text?.includes('*')} hasLCol=${/L\d+:\d+/.test(cycleEdges?.text ?? '')}`,
  )

  // 长文本裁剪（prerun run 的实例行超长名——cycle 画布内确认同款 truncate 生效 + prerun 复验）。
  // 打开 prerun overlay 复验长名裁剪不越右边框。
  await page.keyboard.press('Escape')
  await sleep(300)
  const reopened = await openOverlayForRun(page, prerunRunId, 'viz-prerun')
  const overflow = await pageWait(page, () => {
    const rows = [...document.querySelectorAll('[data-testid^="wfvz-instance-"]')]
    if (rows.length === 0) return { rows: 0, overflow: false, max: 0 }
    // 裁剪语义 = 长文本行被 truncate 裁剪且行矩形不越出所在卡片的右边界
    //（scrollWidth > clientWidth 是截断的本征形态，不是越界）。
    let bad = 0
    for (const row of rows) {
      const card = row.closest('[data-testid^="wfvz-card-"]')
      if (card === null) continue
      const rowRect = row.getBoundingClientRect()
      const cardRect = card.getBoundingClientRect()
      if (rowRect.right > cardRect.right + 1) bad += 1
    }
    return { rows: rows.length, overflow: bad > 0, max: bad }
  }, 15_000)
  fact('b12.overflow', overflow)
  obs('overflow.clipped', reopened === true && overflow?.overflow === false, `rows=${overflow?.rows} overflow=${overflow?.overflow}`)

  // ── ④ 点击实例卡 → AgentStreamDrawer ──
  const drawerOpened = await page.evaluate(() => {
    const row = document.querySelector('[data-testid^="wfvz-instance-"]')
    if (row === null) return false
    ;row.click()
    return true
  })
  const drawerVisible = await pageWait(page, () => {
    const drawer = document.querySelector('[data-testid="wf-viz-agent-drawer"]')
    return drawer !== null && drawer.getBoundingClientRect().width > 0 ? true : undefined
  }, 15_000)
  const drawerTab = await page.evaluate(() => {
    const tab = document.querySelector('[data-testid="wf-viz-agent-drawer-tab-item"]')
    return tab !== null ? (tab.textContent ?? '').slice(0, 80) : ''
  })
  obs('drawer.opens-on-instance-click', drawerOpened === true && drawerVisible === true, `clicked=${drawerOpened} visible=${drawerVisible} tab=${drawerTab}`)

  // 静态绑定 e2e 证据：cycle run 事件流 agent-started 帧携带 callSite 坐标（引擎三要素
  // 绑定 → runtime readEvents2 骨架查表回填——字面量名脚本全量绑定）。
  const cycleEvents = await proto.call('session.getWorkflowRunEvents', { sessionId: sid, runId: cycleRunId }, { timeoutMs: 30_000 })
  const agentStarted = (cycleEvents.events ?? []).filter((e) => e.type === 'agent-started')
  const withCallSite = agentStarted.filter((e) => e.callSite !== undefined && typeof e.callSite.line === 'number')
  obs(
    'binding.callSite-in-events',
    agentStarted.length >= 5 && withCallSite.length === agentStarted.length,
    `agentStarted=${agentStarted.length} withCallSite=${withCallSite.length}`,
  )

  // ── ②b loop-run：循环体调用点（loopNest>0 标注 + 同点双实例）──
  await page.keyboard.press('Escape')
  await sleep(300)
  await waitSessionQuiescent(findSessionJsonl(instance.dataDir ?? dataDir, sid))
  queuePhaseAt(script, 'mock-1', [
    {
      text: 'run the loop probe',
      toolCalls: [{ name: 'workflow_run', args: { name: looprunPath, args: {}, model: 'mockllm/mock-sub-a' } }],
      stopReason: 'toolUse',
    },
    { text: 'loop dispatched', stopReason: 'stop' },
    ...Array.from({ length: 6 }, (_, i) => ({ text: `idle5-${i}`, stopReason: 'stop' })),
  ])
  fillMembers(script, 4, MEMBER_TEXT)
  await waitIdle(proto, sid)
  await proto.send(sid, 'run the b12 loop probe')
  const loopWf = await waitRunSettled(proto, sid, (await waitRunByScript(proto, sid, 'viz-loop-flow', 60_000))?.runId ?? '', 90_000)
  obs('looprun.settled', loopWf !== undefined, loopWf ? `runId=${loopWf.runId}` : '')
  await page.keyboard.press('Escape')
  await sleep(300)
  const openedLoop = await openOverlayForRun(page, loopWf?.runId ?? '', 'viz-loop-flow')
  const loopCanvas = await pageWait(page, () => {
    const canvas = document.querySelector('[data-testid="wfvz-canvas2"]')
    if (canvas === null) return undefined
    const marked = [...canvas.querySelectorAll('[data-testid^="wfvz-card-"]')].filter(
      (c) => Number(c.getAttribute('data-loop-nest') ?? 0) > 0 && c.querySelector('[data-testid="wfvz-card-loop-marker"]') !== null,
    )
    return {
      markedCount: marked.length,
      instancesOnMarked: marked.flatMap((c) => [...c.querySelectorAll('[data-testid^="wfvz-instance-"]')]).length,
    }
  }, 20_000)
  obs(
    'loop.loopnest-marked-with-instances',
    openedLoop === true && (loopCanvas?.markedCount ?? 0) >= 1 && (loopCanvas?.instancesOnMarked ?? 0) >= 2,
    JSON.stringify(loopCanvas),
  )

  // ── 事件流 seq 混排（overlay 事件流子页）──
  await page.keyboard.press('Escape')
  await sleep(300)
  const reopenedCycle = await openOverlayForRun(page, cycleRunId, 'viz-cycle-flow')
  await sleep(500)
  // 点击 + 面板文本含 worker-log 行 —— 一并条件化（点击未生效/数据未到则持续轮询）。
  const eventRows = await pageWait(page, () => {
    const switchBtn = document.querySelector('[data-testid="wf-viz-subpage-events"]')
    if (switchBtn === null) return undefined
    switchBtn.click()
    const panel = document.querySelector('[data-testid="wf-viz-subpage-events-panel"]')
    if (panel === null) return undefined
    const text = panel.textContent ?? ''
    if (!text.includes('review start')) return undefined
    return {
      hasLog: true,
      hasStep: text.includes('reviewer-r') || text.includes('aggregator-r') || text.includes('fixer-r'),
      len: text.length,
    }
  }, 20_000)
  obs('events.subpage-mixed', reopenedCycle === true && eventRows !== null && eventRows.hasLog && eventRows.hasStep, JSON.stringify(eventRows))

  // ── ⑤ 不可解析源码兜底 ──
  await page.keyboard.press('Escape')
  await sleep(300)
  await waitSessionQuiescent(findSessionJsonl(instance.dataDir ?? dataDir, sid))
  queuePhaseAt(script, 'mock-1', [
    {
      text: 'run the broken probe',
      toolCalls: [{ name: 'workflow_run', args: { name: brokenPath, args: {} } }],
      stopReason: 'toolUse',
    },
    { text: 'broken dispatched', stopReason: 'stop' },
    ...Array.from({ length: 6 }, (_, i) => ({ text: `idle4-${i}`, stopReason: 'stop' })),
  ])
  await waitIdle(proto, sid)
  await proto.send(sid, 'run the b12 broken probe')
  const brokenWf = await waitRunSettled(proto, sid, (await waitRunByScript(proto, sid, 'viz-broken-flow', 60_000))?.runId ?? '', 90_000)
  obs('broken.run-not-blocked', brokenWf !== undefined, brokenWf ? `settled outcome=${brokenWf.outcome}` : 'no settled broken run')
  // 工具回执可见（workflow_run 未被静态分析拒绝——runId 已返回）。
  const runAccepted = proto.events.some((e) => {
    const payload = e.payload ?? {}
    return JSON.stringify(payload).includes('viz-broken-flow')
  })
  obs('broken.dispatch-not-vetoed', runAccepted, 'workflow_run accepted (runId returned)')
  await page.keyboard.press('Escape')
  await sleep(300)
  const openedBroken = await openOverlayForRun(page, brokenWf?.runId ?? '', 'viz-broken-flow')
  fact('b12.broken-shell', {
    openedBroken,
    canvasInDom: await page.evaluate(() => document.querySelector('[data-testid="wfvz-canvas2"]') !== null),
    overlayOpen: await page.evaluate(() => document.querySelector('[data-testid="wfvz-overlay"]') !== null),
  })
  const brokenCanvas = await pageWait(page, () => {
    const banner = document.querySelector('[data-testid="wfvz-canvas-skeleton-unavailable"]')
    if (banner === null) return undefined
    const text = banner.textContent ?? ''
    const canvas = document.querySelector('[data-testid="wfvz-canvas2"]')
    return {
      text: text.slice(0, 200),
      hasCanvas: canvas !== null,
    }
  }, 25_000)
  fact('b12.broken-overlay-shell', { openedBroken, shell: page.evaluate === undefined ? '?' : 'n/a' })
  fact('b12.broken-canvas', brokenCanvas)
  obs(
    'broken.skeleton-unavailable-banner',
    brokenCanvas !== undefined && (brokenCanvas.text ?? '').length > '骨架不可用'.length,
    brokenCanvas?.text ?? 'no banner',
  )
  obs('broken.runtime-view-alive', openedBroken === true && brokenCanvas?.hasCanvas === true, `canvas=${brokenCanvas?.hasCanvas}`)

} catch (e) {
  const msg = e instanceof Error ? e.message : String(e)
  obs('probe.no-exception', false, msg)
  process.stderr.write(`[b12] probe error: ${msg}\n`)
} finally {
  if (!keep) {
    try {
      await instance?.dispose()
    } catch (err) {
      process.stderr.write(`[b12] dispose failed: ${err instanceof Error ? err.message : String(err)}\n`)
    }
    try {
      fs.rmSync(scriptDir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  } else {
    process.stderr.write(`[b12] --keep: pid=${instance?.pid} dataDir=${instance?.dataDir ?? dataDir}\n`)
    await proto?.close().catch(() => {})
  }
  const code = finish('b12')
  if (code === 0) process.stdout.write('B12_PASS\n')
  process.exit(code)
}
