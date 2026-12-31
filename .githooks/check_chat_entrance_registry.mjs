#!/usr/bin/env node
/**
 * check_chat_entrance_registry.mjs — 对话域一次性入场动画登记门禁（chat-enter 标记）。
 *
 * 背景：一次性入场动画的 from/0% 帧是 opacity:0，一旦被动画暂停源按在透明帧（或 Chromium
 * 在 virtua contain wrapper 重排压力下跳过动画启动，见 d0a54b997），内容占高度但不可见。
 * 结构性防御 = chat-enter 标记类（零视觉语义，登记点 = packages/renderer/src/style.css）：
 *   - .app-hidden .chat-enter { animation-play-state: running !important }  失焦时播完（A 源）
 *   - .turn-offscreen .chat-enter { animation: none !important }            屏外跳终态（B 源，
 *     packages/ui/src/features/chat/process-aggregate/aggregate-motion.css）
 * 本脚本对账：扫描范围内 from/0% 帧含 opacity:0 的动画名 → 消费类 → 消费处必须与
 * chat-enter 出现在同一个引号字符串内；两处暂停规则必须在场且语义正确。
 *
 * 扫描范围（AUDIT_ROOTS）：packages/ui/src/features/chat/** 与
 * packages/renderer/src/components/panel/**；keyframes 另扫全局定义源
 * GLOBAL_KEYFRAMES_FILES（style.css 的 keyframes SSOT——notice-in 等定义在范围外、
 * 消费在范围内）。消费类若只在范围外使用（如 extension/form 的 ask-user 表单）则
 * 提示跳过不拦截；消费类全仓无使用点 = 消费解析失败，红灯。
 *
 * 判定细则：
 *   - 「一次性」= 存在非 infinite 的消费声明；全 infinite 的候选（rbi-scan-y 等循环
 *     装饰动画）跳过——暂停对它们只是暂停，不产生透明帧滞留。
 *   - opacity 判定只认整数 0（opacity:0 / opacity: 0），0.3 等非零透明度不是候选。
 *   - 消费处扫描只认引号字符串（模板 class / :class / cn() 参数），注释行跳过；
 *     <style> 块不算消费处（选择器不是使用点）。
 *
 * 用法：
 *   node .githooks/check_chat_entrance_registry.mjs                 # 全量扫描（pre-commit / CI）
 *   node .githooks/check_chat_entrance_registry.mjs --root <dir>    # 指定仓库根（单测 fixture）
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER = 'chat-enter'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = join(SCRIPT_DIR, '..')

/** 审计范围：keyframes 与消费处都在这两个目录树内 */
const AUDIT_ROOTS = ['packages/ui/src/features/chat', 'packages/renderer/src/components/panel']
/** keyframes 全局定义源（定义在范围外、消费在范围内的动画 SSOT） */
const GLOBAL_KEYFRAMES_FILES = ['packages/renderer/src/style.css']
/** tailwind 动画工具类注册表（'notice-in' → animate-notice-in） */
const TAILWIND_CONFIG = 'packages/renderer/tailwind.config.ts'
/** 消费使用点的宽网（判定「消费类是否只在范围外使用」） */
const WIDE_NET_ROOTS = ['packages/ui/src', 'packages/renderer/src']

/** A 源（全局失焦暂停）放行规则：登记点文件与选择器 */
const RULE_A = { file: 'packages/renderer/src/style.css', selector: '.app-hidden .chat-enter' }
/** B 源（回合级屏外暂停）跳终态规则：文件与选择器 + 语义锁定（animation: none !important） */
const RULE_B = {
  file: 'packages/ui/src/features/chat/process-aggregate/aggregate-motion.css',
  selector: '.turn-offscreen .chat-enter',
}
/** B 源持续动画通配暂停规则（不得随本门禁丢失） */
const RULE_B_PAUSE = { file: RULE_B.file, selector: '.turn-offscreen *' }

const SCAN_EXTS = new Set(['.vue', '.css', '.ts'])
const USAGE_EXTS = new Set(['.vue', '.ts'])

function walkFiles(rootDir, baseDir, out) {
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(rootDir, e.name)
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue
      walkFiles(full, baseDir, out)
    } else if (SCAN_EXTS.has(e.name.slice(e.name.lastIndexOf('.')))) {
      if (e.name.includes('.test.') || e.name.includes('.spec.')) continue
      out.push(relative(baseDir, full).split(sep).join('/'))
    }
  }
}

function collectFiles(root, roots, exts) {
  const out = []
  for (const r of roots) walkFiles(join(root, r), root, out)
  return out.filter((f) => exts.has(f.slice(f.lastIndexOf('.'))))
}

/** 去注释（/* *\/ 与 <!-- -->），保留行结构 */
function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
}

/** 解析 @keyframes：[{ name, body }]（brace 配平，含嵌套帧块） */
function parseKeyframes(text) {
  const out = []
  const re = /@keyframes\s+([a-zA-Z][\w-]*)\s*\{/g
  let m
  while ((m = re.exec(text))) {
    let depth = 1
    let i = m.index + m[0].length
    while (i < text.length && depth > 0) {
      const ch = text[i]
      if (ch === '{') depth++
      else if (ch === '}') depth--
      i++
    }
    out.push({ name: m[1], body: text.slice(m.index + m[0].length, i - 1) })
    re.lastIndex = i
  }
  return out
}

/** keyframes 首帧（from 或 0% 开头的第一个帧块）声明体 */
function firstFrameBody(keyframesBody) {
  const stripped = stripBlockComments(keyframesBody)
  const m = stripped.match(/^\s*(?:from|0(?:\.0)?%)\s*\{([^}]*)\}/)
  return m ? m[1] : null
}

function hasZeroOpacity(decls) {
  return /(?:^|[;{])\s*opacity\s*:\s*0(?![.\d])/.test(decls)
}

/** CSS 内层块平铺解析：[{ selector, body }]（嵌套外层块由内层匹配自然剥掉） */
function parseCssBlocks(text) {
  const stripped = stripBlockComments(text)
  const out = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(stripped))) {
    out.push({ selector: m[1].trim(), body: m[2] })
  }
  return out
}

/** 选择器最右侧的类名（动画落在哪个元素上） */
function rightmostClass(selector) {
  const classes = [...selector.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1])
  return classes.length > 0 ? classes[classes.length - 1] : null
}

function classTokenRegex(cls) {
  return new RegExp(`(?<![\\w-])${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`)
}

/** tailwind config animation 映射：{ keyframesName → utility 类名 } */
function parseTailwindAnimationMap(root, relPath) {
  let text
  try {
    text = readFileSync(join(root, relPath), 'utf8')
  } catch {
    return {}
  }
  const anchor = text.match(/animation\s*:\s*\{/)
  if (!anchor) return {}
  let depth = 1
  let i = anchor.index + anchor[0].length
  while (i < text.length && depth > 0) {
    const ch = text[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    i++
  }
  const region = text.slice(anchor.index + anchor[0].length, i - 1)
  const map = {}
  const entry = /['"]?([a-zA-Z][\w-]*)['"]?\s*:\s*['"]([^'"]+)['"]/g
  let m
  while ((m = entry.exec(region))) {
    map[m[2].trim().split(/\s+/)[0]] = `animate-${m[1]}`
  }
  return map
}

// ── 主流程 ─────────────────────────────────────────────────────

function readRepoText(root, rel) {
  try {
    return readFileSync(join(root, rel), 'utf8')
  } catch {
    return null
  }
}

// 1. 收集 keyframes 候选（from/0% 帧 opacity:0） → name → 定义位置（首个）
function collectOpacityCandidates(root, auditFiles) {
  const keyframeSources = [...auditFiles, ...GLOBAL_KEYFRAMES_FILES]
  const candidates = new Map()
  for (const rel of keyframeSources) {
    const text = readRepoText(root, rel)
    if (text === null) continue
    for (const kf of parseKeyframes(text)) {
      const first = firstFrameBody(kf.body)
      if (first && hasZeroOpacity(first) && !candidates.has(kf.name)) {
        candidates.set(kf.name, rel)
      }
    }
  }
  return candidates
}

function findAnimationConsumers(root, auditFiles, name) {
  const consumers = []
  const animRe = new RegExp(`animation(?:-name)?\\s*:[^;]*\\b${name}\\b`)
  for (const rel of auditFiles) {
    const text = readRepoText(root, rel)
    if (text === null) continue
    for (const block of parseCssBlocks(text)) {
      if (!animRe.test(block.body)) continue
      const cls = rightmostClass(block.selector)
      if (!cls || cls === MARKER || block.selector.includes('@keyframes')) continue
      consumers.push({ cls, continuous: /infinite/.test(block.body) })
    }
  }
  return consumers
}

// 3. 候选 → 消费类（区分一次性 vs 循环）
function buildEntranceClasses(root, auditFiles, candidates, twMap, problems, notes) {
  const entrance = []
  for (const [name, defFile] of candidates) {
    const consumers = findAnimationConsumers(root, auditFiles, name)
    const twCls = twMap[name]
    if (twCls) consumers.push({ cls: twCls, continuous: false })
    if (consumers.length === 0) {
      problems.push(
        `[候选 ${name}]（定义于 ${defFile}）from 帧 opacity:0，但找不到消费类。\n` +
          `  修法：确认动画的消费方式；类消费应写成 .类名 { animation: ${name} ... }，tailwind 消费应登记 tailwind.config.ts animation 映射。`
      )
      continue
    }
    const oneShot = consumers.some((c) => !c.continuous)
    if (!oneShot) {
      notes.push(`[跳过] ${name}：全部消费均为 infinite 循环动画，不产生透明帧滞留。`)
      continue
    }
    const seen = new Set()
    const classes = []
    for (const c of consumers) {
      if (c.continuous || seen.has(c.cls)) continue
      seen.add(c.cls)
      classes.push(c.cls)
    }
    entrance.push({ name, defFile, classes })
  }
  return entrance
}

/** 单文件扫描：返回 { hits: [{line, text}], markerOk: 同串含标记的命中数 } */
function scanUsage(root, rel, cls) {
  let text = readRepoText(root, rel)
  if (text === null) return { hits: [], markerOk: 0 }
  if (rel.endsWith('.vue')) {
    text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/g, (m) => m.replace(/[^\n]/g, ' '))
  }
  const token = classTokenRegex(cls)
  const markerRe = classTokenRegex(MARKER)
  const lines = text.split('\n')
  let inHtmlComment = false
  const hits = []
  let markerOk = 0
  lines.forEach((rawLine, idx) => {
    const line = stripBlockComments(rawLine)
    const t = line.trim()
    if (inHtmlComment) {
      if (t.includes('-->')) inHtmlComment = false
      return
    }
    if (t.startsWith('<!--') && !t.includes('-->')) {
      inHtmlComment = true
      return
    }
    if (t.startsWith('//') || t.startsWith('*')) return
    const quoted = [...line.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2])
    for (const q of quoted) {
      if (!token.test(q)) continue
      if (markerRe.test(q)) markerOk++
      else hits.push({ line: idx + 1, text: t })
    }
  })
  return { hits, markerOk }
}

function countWideHits(root, wideFiles, inRangeSet, cls) {
  let hits = 0
  for (const rel of wideFiles) {
    if (inRangeSet.has(rel)) continue
    const { hits: h, markerOk } = scanUsage(root, rel, cls)
    hits += h.length + markerOk
  }
  return hits
}

// 4. 消费类 → 使用点必须与 MARKER 同引号字符串
function auditOneUsageClass(root, ctx, name, defFile, cls) {
  const { usageFiles, wideFiles, inRangeSet, problems, notes } = ctx
  let inRangeHits = 0
  const inRangeMissing = []
  for (const rel of usageFiles) {
    const { hits, markerOk } = scanUsage(root, rel, cls)
    inRangeHits += hits.length + markerOk
    if (hits.length > 0) inRangeMissing.push(...hits.map((h) => ({ rel, ...h })))
  }
  if (inRangeHits === 0) {
    // 范围内无使用点：查宽网——范围外在用则跳过（提示），全无则消费解析失败
    if (countWideHits(root, wideFiles, inRangeSet, cls) > 0) {
      notes.push(`[跳过] ${cls}（动画 ${name}）：使用点均在扫描范围外（${AUDIT_ROOTS.join(' / ')} 之外），不在本门禁拦截面。`)
    } else {
      problems.push(
        `[消费类 ${cls}]（动画 ${name}，定义于 ${defFile}）全仓找不到使用点。\n` +
          `  修法：确认类名是否被改名；改名后同步更新本检查的候选解析（CSS 选择器 / tailwind animation 映射）。`
      )
    }
    return
  }
  for (const miss of inRangeMissing) {
    problems.push(
      `[${miss.rel}:${miss.line}] 入场动画类 ${cls}（${name}）的使用串未挂 ${MARKER} 标记。\n` +
        `  修法：把 ${MARKER} 加进同一个引号字符串（如 '${cls} ${MARKER}'）。登记点 = packages/renderer/src/style.css（.app-hidden ${MARKER}），\n` +
        `  回合级对侧规则 = packages/ui/src/features/chat/process-aggregate/aggregate-motion.css（.turn-offscreen ${MARKER}）。`
    )
  }
}

function auditEntranceUsage(root, entrance) {
  const problems = []
  const notes = []
  const usageFiles = collectFiles(root, AUDIT_ROOTS, USAGE_EXTS)
  const wideFiles = collectFiles(root, WIDE_NET_ROOTS, USAGE_EXTS)
  const ctx = { usageFiles, wideFiles, inRangeSet: new Set(usageFiles), problems, notes }
  for (const { name, defFile, classes } of entrance) {
    for (const cls of classes) auditOneUsageClass(root, ctx, name, defFile, cls)
  }
  return { problems, notes }
}

// 5. 登记规则在位校验
function findRule(root, rel, selector) {
  let text
  try {
    text = stripBlockComments(readFileSync(join(root, rel), 'utf8'))
  } catch {
    return null
  }
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = text.match(new RegExp(`${esc}\\s*\\{([^}]*)\\}`))
  return m ? m[1] : null
}

function checkRegistryRules(root) {
  const problems = []
  const ruleA = findRule(root, RULE_A.file, RULE_A.selector)
  if (!ruleA || !/animation-play-state\s*:\s*running/.test(ruleA)) {
    problems.push(
      `[登记点缺失] ${RULE_A.file} 缺少 \`${RULE_A.selector} { animation-play-state: running !important }\`。\n` +
        `  修法：恢复登记点规则（A 源 = 全局失焦暂停 .app-hidden *，入场动画须播完）；标记类零视觉语义，不要给它加样式属性。`
    )
  }
  const ruleB = findRule(root, RULE_B.file, RULE_B.selector)
  if (!ruleB || !/animation\s*:\s*none\s*!important/.test(ruleB)) {
    problems.push(
      `[登记点缺失] ${RULE_B.file} 缺少 \`${RULE_B.selector} { animation: none !important }\`。\n` +
        `  修法：恢复屏外跳终态规则（B 源 = .turn-offscreen *，屏外入场块必须停在可见的自然态而非 from 帧透明态）。`
    )
  }
  const ruleBPause = findRule(root, RULE_B_PAUSE.file, RULE_B_PAUSE.selector)
  if (!ruleBPause || !/animation-play-state\s*:\s*paused/.test(ruleBPause)) {
    problems.push(
      `[登记点缺失] ${RULE_B_PAUSE.file} 缺少 \`${RULE_B_PAUSE.selector} { animation-play-state: paused !important }\`。\n` +
        `  修法：恢复屏外持续动画通配暂停（chat-enter 只豁免一次性入场动画，循环动画仍须压住）。`
    )
  }
  return problems
}

function run(root) {
  const problems = []
  const notes = []
  const auditFiles = collectFiles(root, AUDIT_ROOTS, SCAN_EXTS)
  const candidates = collectOpacityCandidates(root, auditFiles)
  // 2. tailwind 动画映射（keyframes 名 → animate-* 工具类）
  const twMap = parseTailwindAnimationMap(root, TAILWIND_CONFIG)
  const entrance = buildEntranceClasses(root, auditFiles, candidates, twMap, problems, notes)
  const usage = auditEntranceUsage(root, entrance)
  problems.push(...usage.problems)
  notes.push(...usage.notes)
  problems.push(...checkRegistryRules(root))
  return {
    problems,
    notes,
    candidateCount: candidates.size,
    entranceCount: entrance.length,
    classCount: entrance.reduce((n, e) => n + e.classes.length, 0),
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
let root = DEFAULT_ROOT
const rootIdx = argv.indexOf('--root')
if (rootIdx !== -1) {
  root = argv[rootIdx + 1]
  if (!root) {
    console.error('[FAIL] --root 需要一个目录参数')
    process.exit(2)
  }
}

const { problems, notes, candidateCount, entranceCount, classCount } = run(root)
for (const n of notes) console.log(`[INFO] ${n}`)
if (problems.length > 0) {
  console.error(`[FAIL] chat-enter 入场动画登记对账失败（${problems.length} 处）：`)
  for (const p of problems) console.error(`\n${p}`)
  console.error(
    `\n原则：一次性入场动画 from 帧 opacity:0，被暂停源按在透明帧时内容不可见；` +
      `消费处与 ${MARKER} 标记必须同串出现（登记点 packages/renderer/src/style.css）。`
  )
  process.exit(1)
}
console.log(`[OK] chat-enter 入场动画登记对账通过（候选 ${candidateCount} 个，一次性入场 ${entranceCount} 个，消费类 ${classCount} 个）`)
