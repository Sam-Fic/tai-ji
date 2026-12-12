#!/usr/bin/env node
// scripts/check-system-notice-contract.mjs
//
// 对话流系统消息接入契约检查（文本级 grep 门）。规则本体在代码里，不在文档里：
//   packages/extension-protocol/src/system-notices/registry.ts 的文件头 + 每项字段注释
// 就是规范全文；本脚本只负责把「没按规范接」变红。
//
// 四族规则：
//   R1 未登记 customType：扫描范围内任何 customType 字面量（`customType: 'x'` /
//      `customType: "x"` / `appendEntry('x', ...)` / `appendEntry("x", ...)` 首位字面量）
//      必须命中登记表（customType 单值，或 customType + source 二元组）。字面量 = 通道
//      身份的显式声明，命中即要登记。两种延伸形态：
//        · 模板字符串（`customType: \`${PREFIX}x\``）：同文件字符串常量可静态求值的按求值
//          结果查表（求值即字面量，R1 + R2 全流程）；不可求值 = 通道身份不可静态判定 → 红
//          （改为常量 import 登记表导出，或加豁免标记）。
//        · 常量形态（customType: SOME_CONST）：契约推荐的写法（写侧永不持有裸字面量），
//          值不可逐字判定 → R1 不拦；但同文件 `const X = 'value'` 可求值的常量仍参与 R2
//          （不会因为写法更规范反而躲过可见性约束），求值不到才退回 source 定位。
//      非对话流通道的 custom entry 不在本表范围：判据与逐条理由见
//      NON_CHAT_STREAM_ENTRY_TYPES（日志 / 审计 / 协议簿记 / trace 检视——消费者在对话流
//      消息通道之外，apply-entry 对 type='custom' 显式 no-op），显式登记后跳过，避免补采
//      双引号形态时把既有的非通道 entry 误红。
//   R2 通道/可见性错配（只看「写点就近可见」的声明，跳过转发式 helper）：
//        · audience='user' 且切片带 `deliverAs:'nextTurn'` → 红（nextTurn 挂到下一条用户
//          消息，携带的判断与数字届时已过期；2026-11-29 实测 17 小时延迟送达过期用量）；
//        · audience='agent' 且同切片声明 `display: true` → 红（内部上下文注入漏进用户视野；
//          双读者例外须在表内登记 dualReader，见 R3）；
//        · audience='user' 且同切片声明 `display: false` → 红（用户行恒不可见 = 通道空转）。
//       result 不在此列：写侧 display:true 即权威（折叠聚合行收录判据，COMPLETE_NOTIFY_
//          CUSTOM_TYPES 按它派生），原始行的隐藏由读侧 shared/message.ts 单点承担
//          （resolveNoticeDisplay 对 result 恒返回 false）——同一事实的隐藏判据只归一处，
//          写侧再判一次就是双判源，故本脚本不重复判。
//   R3 登记表自身完整性（表腐化的可判定形态）：
//        · 键唯一（customType + source 二元组不得重复——重复登记 = 两个用途争一个名字）；
//        · 字段齐全且自洽（audience/channel/display/body/dedupe/owner/trigger 七项必填；
//          user→display:true、user+body:'payload'→必须 channel:'steer' + display:true（原文派发行：
//          到期任务 prompt / 跨会话 send_to_session 文本，两者都是用户要读的原文）；
//          agent→display:false，唯一例外 = 表内显式 dualReader:true；
//          result→display:true（与读侧隐藏判据同时失效 = 折叠聚合行不收原始行也不收聚合行，
//          通知整体消失）；channel 与 audience 不冲突）。
//      为什么不做「登记项必须在扫描范围内出现」：常量形态（import 自 extension-protocol）
//      是契约推荐的写法，字面量才需登记检查——用「值必须出现」会逼所有包退回裸字面量，
//      与本契约的单一来源目标相反。
//   R4 完成通知跨表对拍（登记表与契约面是同一「结果通知」事实的两个登记处，无对拍时
//      新增结果通知只登一处即静默劈叉）：
//        · 登记表 audience='result' ∧ display:true 的 customType ⟺ 契约面文件
//          （packages/extension-protocol/src/contracts/，一文件一面）带 isCompleteNotify: true。
//        两面分工：登记表管「读侧隐藏」（resolveNoticeDisplay 对 result 恒返回 false）；
//        契约标志管「折叠收录」（shared/message.ts 的 COMPLETE_NOTIFY_CUSTOM_TYPES 按
//        CONTRACTS 标志派生，core/runtime 据它把原始行覆写隐藏并折叠成聚合行）。只登一面的
//        后果：漏标 = 原始行被读侧隐藏但聚合行不收（通知整体消失）；多标 = 聚合判据已收录
//        而读侧退回持久化 display（原始行照常可见，同一事实双行）。
//       user+payload+steer 的原文派发行（含跨会话 agent 文本）display:true 属用户行合法形，
//       不因可见就进 result 集合；误标契约标志单独点名红，不按「缺 result 登记」误报。
//
// 转发式 helper（delivery-port / notify-host / mock 之类把 customType 当参数继续传给
// pi.sendMessage）不产生字面量切片，天然不参与 R2——这是有意的：判据是「谁声明这个
// customType 的身份」，不是「谁转发过一次」。
//
// 豁免形态（与仓内其他门同款）：文件内出现 `system-notice-contract:exempt` 注释则整文件
// 放行，理由写在注释里（OK 输出会列出豁免文件，避免静默）。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(process.cwd())
const REGISTRY = 'packages/extension-protocol/src/system-notices/registry.ts'
/** 契约面目录（isCompleteNotify 标志所在面文件；一文件一面约定由 contracts-index-sync 另行把守）。 */
const CONTRACTS_DIR = 'packages/extension-protocol/src/contracts'
const SCAN_ROOTS = [
  'extensions/taiji',
  'extensions/universal',
  'extensions/shared',
  'packages/subagent-core/src',
]
/** 测试夹具 / 生成产物 / 类型声明不参与（它们不是通道身份声明）。 */
const SKIP_SUFFIXES = ['.test.ts', '.test.tsx', '.spec.ts', '.d.ts']
const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'coverage', 'mocks', 'e2e'])
/** 单文件豁免标记。 */
const EXEMPT_MARKER = 'system-notice-contract:exempt'
/** 切片兜底上限（括号配对失败时的最大行数）。 */
const SITE_WINDOW = 24

/**
 * 非对话流通道的 custom entry（appendEntry 纯数据留痕）——不在本表范围，R1/R2 显式跳过。
 *
 * 判据 = 消费者在对话流消息通道之外：这些 entry 不经 pi custom_message、不进 LLM 上下文、
 * 不进对话流消息派生（core apply-entry 对 type='custom' 显式 no-op），`resolveNoticeDisplay`
 * 结构性看不到它们；身份契约归各自协议（如 pending:register/unregister 的 SSOT 在
 * extension-protocol 的 pending-entries.ts）或纯本地日志。R1 的「appendEntry 首位字面量
 * 必须登记」只约束对话流通道的 custom entry；此处逐条登记既有值，避免补采双引号形态时
 * 把非通道 entry 误红（新增同类请附带同样的判据说明，不要静默追加）。
 */
const NON_CHAT_STREAM_ENTRY_TYPES = new Set([
  'goal:log', // goal 扩展调试日志（level/component/message 形，无读侧）
  'workflow:log', // subagent-workflow 调试日志（同形，无读侧）
  'workflow2-tray:log', // workflow2 tray-widget 调试日志（getLogger('workflow2-tray') 派生，同 workflow:log 形，无读侧）
  'unified-hooks:tool-error', // 工具报错审计留痕（无代码消费方，人工检视）
  'rename-session', // 重命名 LLM 调用的用量记账（读侧 = runtime usage-stats，非对话流）
  'pending:unregister', // 后台任务注销协议帧（SSOT = extension-protocol pending-entries.ts）
  'taiji:current-system-prompt', // system prompt 现取全文（读侧 = trace 检视 DATA 行）
])

function listSourceFiles(root) {
  // resolve 而非 join：调用方可传绝对路径（单测在临时目录里铺最小仓库），相对路径按仓库根解析
  const abs = resolve(ROOT, root)
  if (!existsSync(abs)) return []
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(p)
        continue
      }
      if (!/\.(ts|tsx|mjs|js|vue)$/.test(name)) continue
      if (SKIP_SUFFIXES.some((s) => name.endsWith(s))) continue
      out.push(p)
    }
  }
  walk(abs)
  return out
}

/**
 * 解析登记表：直接读源码不 import（脚本要能独立跑，registry 依赖别名解析）。
 * 字段顺序由 authoring 约定固定，正则抽取八项关键字段；解析到 0 项 = 表被写坏 → 报错。
 *
 * 注释行先剥掉再抽字段：表项内部的说明注释常含 `display:false` / `channel:'nextTurn'` 这类
 * 字段形态的文字（subagent-directive 的双读者注释即在案），不剥就会把注释里的值当成字段值
 * ——该条目曾因此被解析成 display:false，R3 的「agent 不得 display:true」对它静默失效。
 */
export function parseRegistry(source) {
  const items = []
  for (const block of source.matchAll(/\{\s*\n(?:    [^\n]*\n)+\s*\}/g)) {
    // 剥注释行（整行 // 或块注释续行 *）；字段行尾的行尾注释不影响字段正则（字段名在前）
    const body = block[0]
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    const customType = body.match(/customType:\s*'([^']+)'/)?.[1]
    if (!customType) continue
    const display = body.match(/display:\s*(true|false)/)?.[1]
    const audience = body.match(/audience:\s*'(user|agent|result|entry)'/)?.[1]
    if (!audience || !display) continue
    items.push({
      customType,
      source: body.match(/source:\s*'([^']+)'/)?.[1],
      audience,
      display: display === 'true',
      dualReader: /dualReader:\s*true/.test(body),
      channel: body.match(/channel:\s*'(immediate|nextTurn|beforeAgentStart|steer)'/)?.[1],
      body: body.match(/body:\s*'(phrase|payload)'/)?.[1],
      dedupe: body.match(/dedupe:\s*'([a-z-]+)'/)?.[1],
      owner: body.match(/owner:\s*'([^']+)'/)?.[1],
      trigger: body.match(/trigger:\s*'([^']+)'/)?.[1],
    })
  }
  return items
}

/** 登记键（customType + source 二元组，与 registry.systemNoticeOf 同语义）。 */
function keyOf(item) {
  return `${item.customType}${item.source ? `#${item.source}` : ''}`
}

/** 开括号集合（闭括号减法对称，净增量即深度变化）。 */
const OPEN_BRACKETS = new Set(['(', '[', '{'])
const CLOSE_BRACKETS = new Set([')', ']', '}'])

/**
 * 跳过字符串体（含反斜杠转义），返回闭引号之后的位置；未闭合 = 行尾。
 *
 * 单独成函数的原因：字符串里的括号（`'a (b'`）不是结构括号，裸数会把深度算歪；
 * 转义与闭引号判定是自包含的小状态机，抽走后主循环只余「跳过区选择 + 计数」。
 */
function skipStringBody(line, start, quote) {
  let i = start + 1
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === quote) return i + 1
    i += 1
  }
  return i
}

/**
 * 逐字符数一行的括号净增量，跳过字符串体（' " `）与注释（// 行注释、跨行块注释）。
 *
 * 为什么不能裸数：字符串里的括号（`'a (b'`、注释里的 `// 见 foo(x)`）会把深度算歪——
 * 提前归零截断语句（漏判 deliverAs/display）或永不归零吃到 24 行封顶（把下一条语句的
 * 字段算进本条）。块注释跨行状态由调用方在行间接力。
 */
function countBrackets(line, inBlockComment) {
  let delta = 0
  let opened = false
  let inBlock = inBlockComment
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    const next = line[i + 1]
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (ch === '/' && next === '/') break // 行注释：本行余下不计括号
    if (ch === '/' && next === '*') {
      inBlock = true
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringBody(line, i, ch)
      continue
    }
    if (OPEN_BRACKETS.has(ch)) {
      delta += 1
      opened = true
    } else if (CLOSE_BRACKETS.has(ch)) {
      delta -= 1
    }
    i += 1
  }
  return { delta, opened, inBlockComment: inBlock }
}

/**
 * 从起点行往下切出「这一条语句」的文本：按括号配对直到深度归零。
 *
 * 为什么不用固定 24 行窗口：多行代码里相邻两条 sendMessage 只隔一两行，固定窗口会把
 * 下一条语句的 deliverAs/display 算进本条（单测实测误报：user 行被下一条 agent 行的
 * `deliverAs:'nextTurn'` 判红）。括号配对是语句边界的事实来源（字符串/注释内的括号不计数，
 * 见 countBrackets）。起点行的开括号在之前行时（属性首行形态），首个净负行即语句结尾。
 *
 * 返回 truncated = 触到 SITE_WINDOW 封顶或文件尾仍未闭合：此时切片可能截断，R2 判定基于
 * 不完整语句，调用方须 warn 提示人工复核（宁可漏判提示，不静默）。
 */
function sliceStatement(lines, startIndex) {
  let depth = 0
  let started = false
  let inBlockComment = false
  let closed = false
  const out = []
  for (let i = startIndex; i < lines.length && i < startIndex + SITE_WINDOW; i += 1) {
    const line = lines[i]
    out.push(line)
    const counted = countBrackets(line, inBlockComment)
    inBlockComment = counted.inBlockComment
    depth += counted.delta
    if (counted.opened) started = true
    // 正常闭合（depth 归零）；起点前已开括号的形态（属性首行）遇净负即语句结尾
    if ((started && depth <= 0) || depth < 0) {
      closed = true
      break
    }
  }
  return { text: out.join('\n'), truncated: !closed }
}

/** 同文件 `const X = 'value'` 映射（模板求值与常量定位用；只认整行字符串字面量，拼接/别名不猜）。 */
function collectStringConstants(lines) {
  const consts = new Map()
  for (const line of lines) {
    const m = line.match(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?=\s*['"]([^'"]+)['"]\s*(?:as\s+const\s*)?[;,]?\s*$/)
    if (m) consts.set(m[1], m[2])
  }
  return consts
}

/**
 * 模板字符串静态求值：`${PREFIX}dispatched` 形态（同文件字符串常量 + 字面量拼接，一次求值）。
 * 全部 hole 能在同文件 const 表里取值才返回拼接结果；任一不可求值 → undefined（通道身份
 * 不可静态判定，调用方报违规而不是猜一个值）。
 */
function evaluateTemplate(templateBody, consts) {
  let value = ''
  let cursor = 0
  for (const m of templateBody.matchAll(/\$\{([A-Za-z_$][\w$]*)\}/g)) {
    const resolved = consts.get(m[1])
    if (resolved === undefined) return undefined
    value += templateBody.slice(cursor, m.index) + resolved
    cursor = m.index + m[0].length
  }
  return value + templateBody.slice(cursor)
}

/**
 * 写点形态识别（单行）：字面量 / 可求值模板 / 常量三选一，注释行与无关行 → null。
 *
 * 形态分工（判据见 collectLiteralSites 头注）：字面量与可求值模板进 R1 + R2；常量形态
 * 值不可逐字判定 → R1 不拦，只带同文件可求值结果供 R2 定位登记项。isEntry 标出
 * appendEntry 首位形态 = custom entry（纯数据留痕），非对话流通道范围按它判。
 */
function matchWriteForm(line) {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return null
  const literal =
    line.match(/customType:\s*'([^']+)'/) ||
    line.match(/customType:\s*"([^"]+)"/) ||
    line.match(/appendEntry\(\s*'([^']+)'/) ||
    line.match(/appendEntry\(\s*"([^"]+)"/)
  if (literal) return { kind: 'literal', value: literal[1], isEntry: literal[0].startsWith('appendEntry(') }
  const tpl = line.match(/customType:\s*`([^`]*)`/)
  if (tpl) return { kind: 'template', value: tpl[1], isEntry: /appendEntry\(\s*`/.test(line) }
  const constant = line.match(/customType:\s*([A-Za-z_$][A-Za-z0-9_$.:]*)/)
  if (constant) return { kind: 'constant', value: constant[1], isEntry: false }
  return null
}

/**
 * 收集文件内所有 customType 写点（字面量 / 可求值模板 / 常量三种形态，带行号与语句切片）。
 *
 * 常量形态也收：R1 无法逐字判定值，但同文件可求值的常量能定位登记项走 R2（求值不到才
 * 退回同语句 source 字面量）——用常量写的写点同样受「user 行不得 nextTurn / agent 行不得
 * 可见」约束，不会因为写法更规范反而躲过检查。
 */
function collectLiteralSites(text) {
  const lines = text.split('\n')
  const consts = collectStringConstants(lines)
  const sites = []
  for (let i = 0; i < lines.length; i += 1) {
    const form = matchWriteForm(lines[i])
    if (!form) continue
    const { text: body, truncated } = sliceStatement(lines, i)
    const site = {
      customType: form.kind === 'literal' ? form.value : null,
      constantName: form.kind === 'constant' ? form.value : null,
      constantValue: undefined,
      templateText: form.kind === 'template' ? form.value : null,
      templateUnresolvable: false,
      isEntry: form.isEntry,
      line: i + 1,
      body,
      truncated,
      // source：同一邻域（写点与 details 常在同一个对象字面量里）
      source: (body.match(/source:\s*'([^']+)'/) || body.match(/source:\s*"([^"]+)"/))?.[1],
    }
    if (form.kind === 'template') {
      const value = evaluateTemplate(form.value, consts)
      if (value === undefined) site.templateUnresolvable = true
      else site.customType = value // 求值结果即字面量：R1 + R2 全流程
    } else if (form.kind === 'constant') {
      site.constantValue = consts.get(form.value)
    }
    sites.push(site)
  }
  return sites
}

/** 切片内是否声明了 nextTurn 投递。 */
function declaresNextTurn(body) {
  return /deliverAs:\s*'nextTurn'/.test(body) || /deliverAs:\s*"nextTurn"/.test(body)
}

/** 切片内的 display 声明（undefined = 未声明）。 */
function declaredDisplay(body) {
  const m = body.match(/display:\s*(true|false)/)
  return m ? m[1] === 'true' : undefined
}

/** 登记表缺失/损坏时的空结果（stats 全零，violations 只带一条原因）。 */
function registryFailure(message) {
  return { violations: [message], stats: { files: 0, entries: 0, sites: 0, exemptFiles: [], warnings: [] } }
}

/**
 * R2 三项通道/可见性规则（字面量与可求值常量两条路径共用）。
 *
 * result 不在此列（MF-5 删分支的理由）：写侧 display:true 即权威 = 折叠聚合行收录判据
 * （COMPLETE_NOTIFY_CUSTOM_TYPES 按 result + display 派生），原始行的隐藏由读侧 shared/
 * message.ts 单点承担（resolveNoticeDisplay 对 result 恒返回 false）。写侧再判一次
 * display 就是同一事实两个判据源，故此处不判；表内 result⇒display:true 的不变量归 R3。
 */
function checkChannelRules(rel, site, reg, violations) {
  const label = site.customType ?? `${site.constantName}(常量)`
  const display = declaredDisplay(site.body)
  if (reg.audience === 'user' && declaresNextTurn(site.body)) {
    violations.push(
      `${rel}:${site.line} 用户可见行 '${label}' 声明 deliverAs:'nextTurn'（挂到下一条用户消息才送达，` +
        `判断与数字届时过期）——改即时形态（{triggerTurn:false} 无 deliverAs，见 registry 文件头 user 通道段）`,
    )
  }
  if (reg.audience === 'agent' && display === true) {
    violations.push(
      `${rel}:${site.line} agent 通道 '${label}' 声明 display:true（内部上下文注入会漏进用户视野；` +
        `登记表要求 false，双读者例外须在表内登记 dualReader）`,
    )
  }
  if (reg.audience === 'user' && display === false) {
    violations.push(`${rel}:${site.line} 用户可见行 '${label}' 声明 display:false（用户看不到 = 通道空转）`)
  }
}

/**
 * R2 常量/模板形态：customType 值不可逐字判定（R1 跳过），靠求值结果或同语句 source
 * 字面量定位登记项后仍受可见性约束。
 *
 * 定位优先序（S-7）：① 同文件可求值的常量值 → 先按 customType 过滤表项；唯一命中即用，
 * 多项命中须切片内 source 字面量按二元组判别（systemNoticeOf 同语义），拿不到 → 跳过并
 * warn（不猜）。② 求值不到 → 退回 source 定位，且 source 必须在表内唯一（表内 source
 * 全局唯一是现状不是保证）；缺失/多命中都不能拿「表里无 source 的项」当命中（否则任意
 * 常量写点都会被动匹配到第一条类项，产生假违规）。
 */
function checkConstantSite(rel, site, entries, violations, warnings) {
  let entry
  if (typeof site.constantValue === 'string') {
    const matches = entries.filter((e) => e.customType === site.constantValue)
    if (matches.length === 0) return // 常量值未登记：R1 不拦常量形态（契约推荐写法）
    if (matches.length === 1) {
      const only = matches[0]
      // 切片带 source 字面量时按二元组判：表项声明了 source 而查询值不同 = 查不到（读侧同语义）
      if (site.source !== undefined && (only.source ?? undefined) !== site.source) return
      entry = only
    } else {
      entry = site.source
        ? entries.find((e) => e.customType === site.constantValue && (e.source ?? undefined) === site.source)
        : undefined
      if (!entry) {
        warnings.push(
          `${rel}:${site.line} 常量 customType '${site.constantValue}' 在登记表有 ${matches.length} 项（按 source 判别）` +
            `且切片无 source 字面量——无法定位登记项，R2 跳过（请人工复核该写点可见性）`,
        )
        return
      }
    }
  } else {
    if (typeof site.source !== 'string') return
    const bySource = entries.filter((e) => e.source === site.source)
    if (bySource.length !== 1) {
      if (bySource.length > 1) {
        warnings.push(`${rel}:${site.line} source='${site.source}' 在登记表命中 ${bySource.length} 项——无法定位登记项，R2 跳过`)
      }
      return
    }
    entry = bySource[0]
  }
  checkChannelRules(rel, site, entry, violations)
}

/**
 * R1 + R2 字面量形态：先查登记（customType 单值，或 customType + source 二元组），
 * 未登记 / source 不在表内 → 红并跳过后续判定；命中登记项后走 R2 可见性判定。
 * 未按 source 判别的项缺省按 agent 通道约束（display:true 会漏进用户视野）。
 */
function checkLiteralSite(rel, site, index, violations) {
  if (!index.customTypeValues.has(site.customType)) {
    violations.push(
      `${rel}:${site.line} 未登记 customType '${site.customType}'——先加到 ${index.registryPath} 的 SYSTEM_NOTICES（` +
        `文件头 Step 1-3 是步骤说明），再实现写侧`,
    )
    return
  }
  const key = `${site.customType}${site.source ? `#${site.source}` : ''}`
  const entry = index.byKey.get(key)
  if (!entry) {
    const requiring = index.sourceRequiring.filter((e) => e.customType === site.customType)
    if (requiring.length > 0) {
      violations.push(
        `${rel}:${site.line} customType '${site.customType}' 在登记表按 source 判别（${requiring
          .map((e) => e.source)
          .join(' / ')}），此处 source=${site.source ? `'${site.source}'` : '缺失'} 不在表内`,
      )
      return
    }
  }
  const reg = entry ?? { customType: site.customType, audience: 'agent', display: false }
  checkChannelRules(rel, site, reg, violations)
}

/** R3 七项必填字段（与 registry.ts 字段注释同源）。 */
const REQUIRED_REGISTRY_FIELDS = ['audience', 'channel', 'display', 'body', 'dedupe', 'owner', 'trigger']

/**
 * user+payload 的合法形单点：channel:'steer' + display:true。
 *
 * 两种写点共用：到期派发行（用户自己写的 task prompt）与跨会话 send_to_session
 * （另一会话 agent 的文本）。两者都是「载荷即用户要读的原文」，不是有界短语，
 * 也不是 result 折叠通知——R3 判登记自洽，R4 据此排除 user 行误入完成通知对拍。
 */
function isUserPayloadSteerNotice(entry) {
  return entry.audience === 'user' && entry.body === 'payload' && entry.channel === 'steer' && entry.display === true
}

/**
 * 单条登记项的 audience/display/body/channel 自洽规则（R3 后半）。
 *
 * 拆出主循环的原因：规则条数与键唯一/字段齐全的收集逻辑混在一个循环里，每加一条不变量
 * 就把整个函数推过复杂度阈值；规则族独立演化，单独成函数后新增不变量不再动收集逻辑。
 */
function checkEntryInvariants(entry, key, violations) {
  if (entry.audience === 'user' && !entry.display) {
    violations.push(`登记项 '${key}' audience='user' 必须 display:true（用户看不到 = 通道空转）`)
  }
  // user + payload 的唯一合法形 = steer + display:true 的原文派发行（到期 task prompt /
  // 跨会话 agent 文本）；其余 user 行必须是有界短语（无界载荷进正文会把渐隐横线挤成 0，
  // DESIGN §6.1 方案 A）。
  if (entry.audience === 'user' && entry.body === 'payload' && !isUserPayloadSteerNotice(entry)) {
    violations.push(
      `登记项 '${key}' audience='user' 且 body:'payload' 必须配 channel:'steer' + display:true（原文派发行：` +
        `到期任务 prompt / 跨会话 send_to_session 文本）；其余用户行必须 body:'phrase'（有界短语，无界载荷进 details）`,
    )
  }
  if (entry.audience === 'agent' && entry.display && !entry.dualReader) {
    violations.push(
      `登记项 '${key}' audience='agent' 却 display:true 且未声明 dualReader:true` +
        `（内部上下文注入漏进用户视野；确需双读者请在表内显式登记，例外清单不放在检查脚本里）`,
    )
  }
  if (entry.dualReader && (entry.audience !== 'agent' || !entry.display)) {
    violations.push(`登记项 '${key}' 声明 dualReader 但 audience/display 不是 agent+true（字段自相矛盾）`)
  }
  // result⇒display:true（S-25）：display:true 是折叠聚合行收录判据（COMPLETE_NOTIFY_
  // CUSTOM_TYPES 按 result + display 派生），而读侧 resolveNoticeDisplay 对 result 恒返回
  // false（隐藏判据）——表内落 false 时收录与隐藏两个判据同时失效，通知整体消失。
  if (entry.audience === 'result' && !entry.display) {
    violations.push(
      `登记项 '${key}' audience='result' 必须 display:true（折叠聚合行收录判据；落 false 时聚合行不收、` +
        `读侧又恒隐藏，通知整体消失）`,
    )
  }
}

/** R3：登记表自身完整性（表腐化的可判定形态：键唯一 + 字段齐全且自洽）。 */
function checkRegistryIntegrity(entries, registryPath, violations) {
  const keys = new Set()
  for (const entry of entries) {
    const key = keyOf(entry)
    if (keys.has(key)) violations.push(`登记表 ${registryPath} 存在重复键 '${key}'（两个用途争一个 customType/source）`)
    keys.add(key)
    for (const field of REQUIRED_REGISTRY_FIELDS) {
      if (entry[field] === undefined) violations.push(`登记项 '${key}' 缺字段 ${field}（七项必填，见字段注释）`)
    }
    checkEntryInvariants(entry, key, violations)
  }
}

/**
 * 解析契约面：每文件一面（contracts-index-sync 的文件约定），抽 customType 字面量与
 * isCompleteNotify: true 标志。注释行先剥再抽（同 parseRegistry 理由：字段形态的文字
 * ——如本文件头对 R4 的描述——会误命中标志正则）。
 */
function parseContractFlags(contractsAbs) {
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(p)
        continue
      }
      if (!name.endsWith('.ts')) continue
      if (SKIP_SUFFIXES.some((s) => name.endsWith(s))) continue
      if (name === 'index.ts' || name === 'assert.ts') continue // 索引/断言工具，不是面文件
      out.push(p)
    }
  }
  walk(contractsAbs)
  return out.map((file) => {
    const code = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    const customTypes = [...new Set([...code.matchAll(/customType:\s*(['"])([^'"]+)\1/g)].map((m) => m[2]))]
    return { file, customTypes, flagged: /isCompleteNotify:\s*true/.test(code) }
  })
}

/** 契约面单文件处置：无 customType 跳过 / 多 customType 报红 / 带 isCompleteNotify 标志则入 flagged 集。 */
function flagContractTypes(item, flagged, violations) {
  if (item.customTypes.length === 0) return
  if (item.customTypes.length > 1) {
    violations.push(
      `契约面文件 ${relative(ROOT, item.file)} 声明多个 customType（${item.customTypes.join(' / ')}）` +
        `——一文件一面约定下对拍无法定位，请拆分文件`,
    )
    return
  }
  if (item.flagged) flagged.set(item.customTypes[0], item.file)
}

/** 扫契约目录，收集 isCompleteNotify:true 的 customType → 文件映射（一文件一面）。 */
function collectFlaggedContractTypes(contractsAbs, violations) {
  const flagged = new Map()
  for (const item of parseContractFlags(contractsAbs)) {
    flagContractTypes(item, flagged, violations)
  }
  return flagged
}

/** 方向一：登记表 result∧display:true 项在契约面缺 isCompleteNotify:true → 报红。 */
function reportResultNoticesMissingFlags(resultNotices, flagged, violations) {
  for (const ct of resultNotices) {
    if (!flagged.has(ct)) {
      violations.push(
        `完成通知劈叉：登记表 result∧display:true 项 '${ct}' 的契约面缺 isCompleteNotify:true` +
          `（COMPLETE_NOTIFY_CUSTOM_TYPES 按契约标志派生，漏标 = 原始行被读侧隐藏但折叠聚合行不收，通知整体消失）` +
          `——在 packages/extension-protocol/src/contracts/ 对应契约面补 isCompleteNotify: true`,
      )
    }
  }
}

/** 方向二：契约面带标志但登记表侧不成立（user 可见原文行 / 无 result 登记）→ 各自报红。 */
function reportFlaggedTypesWithoutResult(flagged, entries, resultNotices, violations) {
  for (const [ct, file] of flagged) {
    // user+payload+steer（含跨会话 agent 文本）是用户可见原文行，display:true 属用户行合法形，
    // 不代表 result：契约面若误标 isCompleteNotify:true，读侧不会隐藏原始行，折叠判据却已
    // 收录 → 同一事实双行。此处点名 user 行，不把它当成「缺 result 登记」来误报。
    if (entries.some((e) => e.customType === ct && isUserPayloadSteerNotice(e))) {
      violations.push(
        `完成通知劈叉：契约面 '${ct}'（${relative(ROOT, file)}）带 isCompleteNotify:true，但登记表是 ` +
          `user+payload+steer 可见原文行（display:true 是用户行合法形，不是 result）` +
          `——删除该标志；跨会话文本的去重由 details.deliveryId / claim 承担`,
      )
      continue
    }
    if (!resultNotices.has(ct)) {
      violations.push(
        `完成通知劈叉：契约面 '${ct}'（${relative(ROOT, file)}）带 isCompleteNotify:true 但登记表无 ` +
          `audience='result' ∧ display:true 项（折叠判据已收录而读侧退回持久化 display，原始行照常可见 = 同一事实双行）` +
          `——在 SYSTEM_NOTICES 补 result 登记或删除该标志`,
      )
    }
  }
}

/**
 * R4：完成通知跨表对拍——登记表 result∧display:true 集合 ⟺ 契约面 isCompleteNotify:true 集合，
 * 两个方向各自报红并给出恢复动作（规则语义见文件头 R4 段）。
 */
function checkCompleteNotifyParity(entries, contractsPath, violations) {
  const contractsAbs = resolve(ROOT, contractsPath)
  if (!existsSync(contractsAbs)) {
    violations.push(`找不到契约目录 ${contractsPath}（isCompleteNotify 对拍无法进行——契约面缺失）`)
    return
  }
  const flagged = collectFlaggedContractTypes(contractsAbs, violations)
  const resultNotices = new Set(entries.filter((e) => e.audience === 'result' && e.display).map((e) => e.customType))
  reportResultNoticesMissingFlags(resultNotices, flagged, violations)
  reportFlaggedTypesWithoutResult(flagged, entries, resultNotices, violations)
}

export function check({ roots = SCAN_ROOTS, registryPath = REGISTRY, contractsPath = CONTRACTS_DIR } = {}) {
  const registryAbs = resolve(ROOT, registryPath)
  if (!existsSync(registryAbs)) {
    return registryFailure(`找不到系统消息登记表 ${registryPath}（契约 SSOT 缺失）`)
  }
  const entries = parseRegistry(readFileSync(registryAbs, 'utf8'))
  if (entries.length === 0) {
    return registryFailure(`${registryPath} 解析出 0 条登记（登记表被写坏，脚本无法判定）`)
  }
  const index = {
    registryPath,
    byKey: new Map(entries.map((e) => [keyOf(e), e])),
    customTypeValues: new Set(entries.map((e) => e.customType)),
    sourceRequiring: entries.filter((e) => e.source),
  }

  const files = roots.flatMap(listSourceFiles)
  const violations = []
  const warnings = []
  const exemptFiles = []
  let sites = 0

  for (const file of files) {
    const rel = relative(ROOT, file)
    const text = readFileSync(file, 'utf8')
    if (text.includes(EXEMPT_MARKER)) {
      exemptFiles.push(rel)
      continue
    }
    for (const site of collectLiteralSites(text)) {
      sites += 1
      if (site.truncated) {
        warnings.push(
          `${rel}:${site.line} 语句切片达到 ${SITE_WINDOW} 行上限（括号未配对或超长语句）——R2 基于截断切片判定，` +
            `可能漏判，请人工复核`,
        )
      }
      // 非对话流通道的 custom entry（日志/审计/协议簿记/trace 检视）不在本表范围，见
      // NON_CHAT_STREAM_ENTRY_TYPES 判据——收集（可见性统计）但不判定。
      if (site.isEntry && site.customType !== null && NON_CHAT_STREAM_ENTRY_TYPES.has(site.customType)) continue
      if (site.templateUnresolvable) {
        violations.push(
          `${rel}:${site.line} 模板字符串 customType 不可静态判定（\`${site.templateText}\`）——改为常量` +
            `（import 登记表导出的 customType）或加 ${EXEMPT_MARKER} 豁免标记`,
        )
        continue
      }
      // 常量/模板未定值形态：值不可逐字判定（R1 跳过），求值结果或同语句 source 可定位登记项
      // → 继续走 R2 可见性判定；定位不到不猜（warn 或静默跳过，不产生假违规）。
      if (site.customType === null) {
        checkConstantSite(rel, site, entries, violations, warnings)
        continue
      }
      checkLiteralSite(rel, site, index, violations)
    }
  }

  checkRegistryIntegrity(entries, registryPath, violations)
  checkCompleteNotifyParity(entries, contractsPath, violations)

  return { violations, stats: { files: files.length, entries: entries.length, sites, exemptFiles, warnings } }
}

function main() {
  const { violations, stats } = check()
  const warnLines =
    stats.warnings.length > 0
      ? [`  警告（${stats.warnings.length} 处切片/定位不确定，R2 可能漏判，建议人工复核）：`, ...stats.warnings.map((w) => `    - ${w}`)]
      : []
  if (violations.length > 0) {
    console.error(`[system-notice-contract] FAIL：${violations.length} 处违规`)
    for (const v of violations) console.error(`  ✗ ${v}`)
    for (const w of warnLines) console.error(w)
    console.error('')
    console.error(`  权威源：${REGISTRY}（文件头 + 每项字段注释；规则即代码，无平行文档）`)
    console.error('  Recovery：按括号里的动作改；改完重跑 node scripts/check-system-notice-contract.mjs')
    if (stats.exemptFiles.length > 0) console.error(`  豁免文件（${stats.exemptFiles.length}）：${stats.exemptFiles.join(', ')}`)
    return 1
  }
  console.log(
    `[system-notice-contract] OK：${stats.files} 个源文件 / ${stats.sites} 处 customType 写点 / ` +
      `${stats.entries} 条登记（R1 未登记 + R2 通道可见性错配 + R3 登记-实现脱节 + R4 完成通知跨表对拍）`,
  )
  for (const w of warnLines) console.log(w)
  if (stats.exemptFiles.length > 0) console.log(`  豁免文件（${stats.exemptFiles.length}）：${stats.exemptFiles.join(', ')}`)
  return 0
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) process.exit(main())
