// 真机渲染采样管道（共享函数库）——基线采集 / 真机验收共用的六环节流水线：
// 连接 CDP → 定位选择器 → 注入样本 → 等待渲染信号 → DOM/截图采样 → 落盘。
// 场景差异只在「注入什么样本」与「采样后断言什么」；本库覆盖与场景无关的部分，
// 场景专属断言由验收脚本自行 import 本库后编写。
//
// 资产纪律见 docs/testing/render-sampling.md（资产清单表 SSOT + closeout 回写/删减规则）。
// 选择器与等待信号均来自真机实测（2026-09 markdown HTML 支持验收记录在案），
// DOM 结构变化导致失效时按 closeout 纪律更新，禁止各场景现场重写管道。

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

import {
  collectRenderState,
  isRenderSettled,
  probeSendButton,
  restoreWindowBounds,
  windowBoundsForContent,
} from './decisions.mjs'

/** 默认 composer 输入框选择器：contenteditable 而非 textarea/input——
 *  原生表单元素禁令（前端编码规范）下 fill/click 行为与表单元素不同（须先 click 聚焦）。 */
export const COMPOSER_SELECTOR = '.composer-input[contenteditable="true"]'

/** 新建任务按钮文案（Landing 页入口；文案变化时此处是第一处需更新的落点）。 */
export const NEW_SESSION_BUTTON_TEXT = '新建任务'

/**
 * 连接 dev 实例并定位主页面。CDP 端口来源：
 * `node apps/electron/scripts/dev-instance.mjs --print` 的 banner（实例隔离用
 * --data-dir 时各实例端口互不相同，禁硬编码）。
 *
 * @returns {Promise<{browser, context, page}>} page 为首个匹配 urlPattern 的标签页
 */
export async function connectPage({ cdpPort, urlPattern = 'localhost:1' }) {
  const browser = await chromium.connectOverCDP(`http://localhost:${cdpPort}`)
  const context = browser.contexts()[0]
  if (!context) throw new Error(`CDP ${cdpPort} 无可用 browser context——确认 dev 实例已启动`)
  const page = context.pages().find((p) => p.url().includes(urlPattern))
  if (!page) {
    const urls = context.pages().map((p) => p.url())
    throw new Error(`未找到匹配 ${urlPattern} 的页面；现有页面: ${urls.join(' | ')}`)
  }
  return { browser, context, page }
}

/** 挂 console/pageerror 抓取（须在触发渲染的操作之前挂，否则丢启动期告警）。 */
export function captureConsole(page) {
  const lines = []
  page.on('console', (msg) => lines.push(`[console.${msg.type()}] ${msg.text()}`))
  page.on('pageerror', (err) => lines.push(`[pageerror] ${err.message}`))
  return {
    lines,
    /** flush 落盘内容（尾部统一调用；返回后监听继续，可多次快照）。 */
    flush: () => [...lines],
  }
}

/** 点击「新建任务」进入对话页（已在新会话页时由调用方跳过）。 */
export async function newSession(page) {
  await page.locator('button', { hasText: NEW_SESSION_BUTTON_TEXT }).first().click()
  await page.waitForTimeout(800)
}

/** 把样本全文注入 composer（不发送）。fill 前 click 聚焦是 contenteditable 必需。 */
export async function injectToComposer(page, text) {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  await composer.waitFor({ state: 'visible', timeout: 10000 })
  await composer.click()
  await composer.fill(text)
}

/**
 * 发送消息：优先 composer 容器内的发送按钮（DOM 探测 aria-label/title/testid 命中
 * send|发送|submit 的未禁用 button），fallback Enter 提交。返回实际使用的通道，
 * 供产物日志归因（按钮形态变化时先看此返回值定位失效点）。
 * 探测逻辑抽在 decisions.mjs probeSendButton（jsdom 直测）；page.evaluate 传函数
 * 引用序列化函数体，故该函数必须自包含（见 decisions.mjs 头注）。
 */
export async function clickSendOrSubmit(page) {
  const viaButton = await page.evaluate(probeSendButton)
  if (viaButton) return { channel: 'button', hit: viaButton }
  await page.locator(COMPOSER_SELECTOR).first().press('Enter')
  return { channel: 'enter', hit: null }
}

/**
 * 划选注入（环节③ 新姿势，plan 划选评论类场景）：在 rootSelector 容器内选中包含
 * substring 的首个文本片段（DOM Range + Selection），随后浮层/触发钮随 mouseup/selectionchange
 * 语义由场景脚本自行点击。substring 不含在容器文本内时抛错（防静默空选）。
 * 函数自包含（page.evaluate 序列化无闭包），与 probeSendButton 同纪律。
 */
export async function selectTextInElement(page, rootSelector, substring) {
  return page.evaluate(({ rootSelector, substring }) => {
    const root = document.querySelector(rootSelector)
    if (!root) return { ok: false, reason: `root not found: ${rootSelector}` }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
      const idx = (node.textContent || '').indexOf(substring)
      if (idx >= 0) {
        const range = document.createRange()
        range.setStart(node, idx)
        range.setEnd(node, idx + substring.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        return { ok: true, selected: sel.toString() }
      }
      node = walker.nextNode()
    }
    return { ok: false, reason: `substring not found in ${rootSelector}: ${substring.slice(0, 40)}` }
  }, { rootSelector, substring })
}

/**
 * 等待渲染稳定：图片全部完成加载（naturalWidth > 0）或无图 + 布局静默。
 * img.naturalWidth 是图片加载完成的唯一可靠信号——complete 属性在加载失败时
 * 也为 true（2026-09 验收 403 缺陷即以此区分 0x0 失败与真实加载）。
 */
export async function waitForRenderSettled(page, { timeout = 15000, settleMs = 600 } = {}) {
  const deadline = Date.now() + timeout
  let lastHeight = -1
  for (;;) {
    const state = await page.evaluate(collectRenderState)
    if (isRenderSettled(state, lastHeight)) return state
    lastHeight = state.height
    if (Date.now() > deadline) return state // 超时返回末态：由断言判定 pending/broken 是否可接受
    await page.waitForTimeout(settleMs)
  }
}

/**
 * DOM 形态采样：rootSelector 作用域内的元素序列（tag / class / 尺寸 / 文本摘要），
 * 输出与基线同构的 JSON——基线与终态直接结构化 diff，替代人工截图判读。
 * 计算样式抽查面（display/overflow 等）按 selectorIncludes 追加，供表格 CSS 化类改动核对。
 *
 * styleProbeProps（L47）：可配置的计算样式属性集——GPU 枝的 content-visibility /
 * animation-play-state / mask-image 判读按属性名声明，不在库里写死属性清单。
 */
export async function sampleDomShape(page, { rootSelector = 'body', textLimit = 60, styleProbeSelectors = [], styleProbeProps = [] } = {}) {
  return page.evaluate(({ rootSelector, textLimit, styleProbeSelectors, styleProbeProps }) => {
    const root = document.querySelector(rootSelector)
    if (!root) return null
    const nodes = [...root.querySelectorAll('*')].map((el) => {
      const rect = el.getBoundingClientRect()
      const item = {
        tag: el.tagName.toLowerCase(),
        cls: el.getAttribute('class') || '',
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        text: (el.textContent || '').trim().slice(0, textLimit),
      }
      if (el instanceof HTMLImageElement) {
        item.img = { natural: `${el.naturalWidth}x${el.naturalHeight}`, src: el.getAttribute('src')?.slice(0, 120) }
      }
      return item
    })
    const styleProbes = styleProbeSelectors.map((sel) => {
      const el = document.querySelector(sel)
      if (!el) return { sel, found: false }
      const cs = getComputedStyle(el)
      const probe = { sel, found: true, display: cs.display, overflowX: cs.overflowX, maxWidth: cs.maxWidth, width: cs.width }
      for (const prop of styleProbeProps) probe[prop] = cs.getPropertyValue(prop)
      return probe
    })
    return { rootSelector, count: nodes.length, nodes, styleProbes }
  }, { rootSelector, textLimit, styleProbeSelectors, styleProbeProps })
}

/**
 * CDP 长任务观测（chat-log P1 指标①，design.md 未决点 U6 / 论据 L47）。
 *
 * 两条互补通道：
 * - `PerformanceObserver('longtask')`（页内）：>50ms 的主线程任务逐条计数，是「renderer
 *   每秒长任务数」的直接事实源；longtask 在 Electron 42 的 renderer 里可用（实测通道）。
 * - CDP `Performance.getMetrics`（域级）：TaskDuration / LayoutDuration / RecalcStyleDuration /
 *   ScriptDuration 的进程累计值，作交叉校验（观测窗口内取差分）。
 *
 * 形态：`begin()` 在任何触发渲染的操作之前调用（PerformanceObserver 只能看到挂载后的事件），
 * `end()` 返回两通道读数。页内 observer 的函数体必须自包含（page.evaluate 序列化无闭包）。
 */
export async function beginLongTaskWatch(page) {
  await page.evaluate(() => {
    const w = window
    w.__longTasks = { count: 0, totalMs: 0, maxMs: 0 }
    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration <= 0) continue
          w.__longTasks.count += 1
          w.__longTasks.totalMs += entry.duration
          if (entry.duration > w.__longTasks.maxMs) w.__longTasks.maxMs = entry.duration
        }
      })
      po.observe({ entryTypes: ['longtask'] })
      w.__longTaskObserver = po
    } catch {
      /* 通道不可用：读数恒 0，由调用方按 degraded 处置 */
    }
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const metricsBefore = await readPerformanceMetrics(cdp)
  return { cdp, metricsBefore }
}

export async function endLongTaskWatch(page, watch) {
  const inPage = await page.evaluate(() => {
    const w = window
    w.__longTaskObserver?.disconnect?.()
    return { ...(w.__longTasks ?? { count: 0, totalMs: 0, maxMs: 0 }) }
  })
  const metricsAfter = await readPerformanceMetrics(watch.cdp)
  return {
    longTasks: inPage,
    metricsDelta: diffPerformanceMetrics(watch.metricsBefore, metricsAfter),
    metrics: metricsAfter,
  }
}

async function readPerformanceMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const out = {}
  for (const m of metrics) out[m.name] = m.value
  return out
}

/** CDP Performance 指标差分（观测窗口内的累计增量；Timestamp/Timestamp 类不差分）。 */
function diffPerformanceMetrics(before, after) {
  const out = {}
  for (const [k, v] of Object.entries(after)) {
    const b = before[k]
    if (typeof b !== 'number') continue
    out[k] = Number((v - b).toFixed(4))
  }
  return out
}

/**
 * CDP 合成层观测（chat-log P1 指标③ / GPU 枝 G1，论据 L47）。
 *
 * `LayerTree.enable` 后每帧的 `layerTreeDidChange` 就是一次合成器提交；本函数统计窗口内的
 * 提交次数，并取携带 `layers` 列表的事件里的层数峰值 / 末值。
 *
 * **通道特性（实测，Electron 42）**：① 事件只在真实合成提交时出现——静态页面零事件，故采样
 * 末端必须做一次确定性提交（`forceCompositingCommit`）才能稳定拿到全量层清单；② 并非每个
 * 事件都携带 `layers` 数组（流式期的事件 params 恒空），携带的是末端那次提交。合成层常驻是
 * GPU 成本的事实源——`mask-image` / `filter` / 动画中的 `transform` 都会把元素提成独立层
 * （streaming-perf-design §6.1），GPU 枝改造前后的层数对照走同一通道。
 */
export async function beginLayerTreeWatch(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('LayerTree.enable')
  const seen = { commits: 0, peak: 0, last: 0, peakCommit: 0, peakLayers: [] }
  const onEvent = (params) => {
    seen.commits += 1
    const layers = params?.layers
    if (Array.isArray(layers)) {
      seen.last = layers.length
      if (layers.length > seen.peak) {
        seen.peak = layers.length
        seen.peakCommit = seen.commits
        // 峰值层摘要（不存 CDP 原始对象、不做额外 CDP 往返）：层数回归时用于区分「多出的
        // 是动画/滚动提层」还是「正文块被整体提层」，不改变 peak 口径，也不污染采样时序。
        seen.peakLayers = layers.map((layer) => ({
          backendNodeId: layer?.backendNodeId ?? 0,
          width: layer?.width ?? 0,
          height: layer?.height ?? 0,
          drawsContent: layer?.drawsContent ?? false,
          invisible: layer?.invisible ?? false,
          paintCount: layer?.paintCount ?? 0,
        }))
      }
    }
  }
  cdp.on('LayerTree.layerTreeDidChange', onEvent)
  return {
    cdp,
    async end() {
      cdp.off('LayerTree.layerTreeDidChange', onEvent)
      await cdp.send('LayerTree.disable').catch(() => {})
      return { ...seen }
    },
  }
}

/**
 * 确定性合成提交（LayerTree 观测的末端锚点）：取一张视口裁图——截图强制走一遍合成器，
 * 既保证静态窗口也有观测点，又让「携带 layers 列表的那次提交」稳定出现在采样末端
 * （流式期的事件不携带层清单）。裁图而非全页：只付一次小图的代价。
 */
export async function forceCompositingCommit(page) {
  try {
    await page.screenshot({ clip: { x: 0, y: 0, width: 240, height: 240 } })
  } catch {
    /* 截图失败不影响其余指标 */
  }
}

/** 统一落盘：JSON 与截图同目录同前缀（与验收产物命名约定一致，供结构化 diff）。 */export async function saveArtifacts(outDir, name, { page, domShape, consoleLines }) {
  mkdirSync(outDir, { recursive: true })
  if (domShape) writeFileSync(join(outDir, `${name}-dom.json`), JSON.stringify(domShape, null, 2))
  if (consoleLines) writeFileSync(join(outDir, `${name}-console.log`), consoleLines.join('\n') + '\n')
  if (page) await page.screenshot({ path: join(outDir, `${name}-fullpage.png`), fullPage: true })
}

/**
 * Electron 窗口/视口 resize（真机窄窗验收用）：page.setViewportSize 在 Electron CDP 页面
 * 上常不生效（viewportSize()=null），先走 viewport 通道，未生效 fallback CDP
 * Browser.setWindowBounds（外框 = 目标内容区 + 实测边框余量）。返回原尺寸与生效通道，
 * 供 restoreViewport 成对恢复。
 */
export async function resizeViewport(page, width, height) {
  const before = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  let applied = 'viewport'
  try {
    await page.setViewportSize({ width, height })
  } catch {
    applied = 'failed'
  }
  await page.waitForTimeout(800)
  let now = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  if (applied === 'failed' || Math.abs(now.w - width) > 30) {
    applied = 'windowBounds'
    try {
      const cdp = await page.context().newCDPSession(page)
      const { windowId } = await cdp.send('Browser.getWindowForTarget')
      const { bounds } = await cdp.send('Browser.getWindowForTarget', { windowId })
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: windowBoundsForContent({ width, height }, bounds, { width: before.w, height: before.h }),
      })
    } catch (e) {
      applied = `failed: ${String(e).slice(0, 80)}`
    }
    await page.waitForTimeout(800)
    now = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  }
  return { ...before, applied, nowW: now.w }
}

/** 恢复 resizeViewport 前的内容区宽度（windowBounds/viewport 两条路都重试）。 */
export async function restoreViewport(page, orig) {
  try {
    await page.setViewportSize({ width: orig.w, height: orig.h })
  } catch { /* fallthrough 到 windowBounds */ }
  await page.waitForTimeout(600)
  let now = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  if (Math.abs(now.w - orig.w) > 30) {
    try {
      const cdp = await page.context().newCDPSession(page)
      const { windowId } = await cdp.send('Browser.getWindowForTarget')
      const { bounds } = await cdp.send('Browser.getWindowForTarget', { windowId })
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: restoreWindowBounds(bounds.width, orig.nowW ?? orig.w, orig.w, bounds.height),
      })
    } catch { /* 调用方留证 */ }
    await page.waitForTimeout(600)
    now = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  }
  return now
}
