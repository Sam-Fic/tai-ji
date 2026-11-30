#!/usr/bin/env node
// scripts/check-system-notice-contract.mjs
//
// 对话流系统消息接入契约检查（文本级 grep 门）。规则本体在代码里，不在文档里：
//   packages/extension-protocol/src/system-notices/registry.ts 的文件头 + 每项字段注释
// 就是规范全文；本脚本只负责把「没按规范接」变红。
//
// 三族规则：
//   R1 未登记 customType：扫描范围内任何 customType 字面量（`customType: 'x'` 形态，
//      含 `appendEntry('x', ...)` 首位字面量）必须命中登记表（customType 单值，或
//      customType + source 二元组）。字面量 = 通道身份的显式声明，命中即要登记。
//   R2 通道/可见性错配（只看「写点就近可见」的字面量声明，跳过转发式 helper）：
//        · audience='user' 且切片带 `deliverAs:'nextTurn'` → 红（nextTurn 挂到下一条用户
//          消息，携带的判断与数字届时已过期；2026-11-29 实测 17 小时延迟送达过期用量）；
//        · audience='agent' 且同切片声明 `display: true` → 红（内部上下文注入漏进用户视野）；
//        · audience='user' 且同切片声明 `display: false` → 红（用户行恒不可见 = 通道空转）。
//   R3 登记表自身完整性（表腐化的两类可判定形态）：
//        · 键唯一（customType + source 二元组不得重复——重复登记 = 两个用途争一个名字）；
//        · 字段齐全且自洽（audience/channel/display/body/dedupe/owner/trigger 七项必填；
//          user→display:true、user+body:'payload'→必须 channel:'steer'（到期派发行的载荷形）；
//          agent→display:false，唯一例外 = 表内显式 dualReader:true；channel 与 audience 不冲突）。
//      为什么不做「登记项必须在扫描范围内出现」：常量形态（import 自 extension-protocol）
//      是契约推荐的写法，字面量才需登记检查——用「值必须出现」会逼所有包退回裸字面量，
//      与本契约的单一来源目标相反。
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

/**
 * 从起点行往下切出「这一条语句」的文本：按括号配对直到深度归零。
 *
 * 为什么不用固定 24 行窗口：多行代码里相邻两条 sendMessage 只隔一两行，固定窗口会把
 * 下一条语句的 deliverAs/display 算进本条（单测实测误报：user 行被下一条 agent 行的
 * `deliverAs:'nextTurn'` 判红）。括号配对是语句边界的事实来源。
 */
function sliceStatement(lines, startIndex) {
  let depth = 0
  let started = false
  const out = []
  for (let i = startIndex; i < lines.length && i < startIndex + SITE_WINDOW; i += 1) {
    const line = lines[i]
    out.push(line)
    for (const ch of line) {
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1
        started = true
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1
      }
    }
    if (started && depth <= 0) break
    // 单行形态（无括号，如 appendEntry 对象字面量已闭合）也到此为止
  }
  return out.join('\n')
}

/** 收集文件内所有 customType 字面量（带行号与语句切片）。 */
function collectLiteralSites(text) {
  const lines = text.split('\n')
  const sites = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    // `customType: 'x'` / `customType:"x"` / `appendEntry('x', ...)`
    // 注释行（// 或 /* 段内的 *）里的 customType 只是文字描述，不是通道声明 → 跳过
    const trimmed = line.trimStart()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    const literal =
      line.match(/customType:\s*'([^']+)'/) ||
      line.match(/customType:\s*"([^"]+)"/) ||
      line.match(/appendEntry\(\s*'([^']+)'/)
    // 常量形态（customType: SOME_CONSTANT）也收——R1 无法逐字判定值，但 R2 可以靠同
    // 语句里的 source 字面量定位登记项（source 在表内唯一）。这样用常量写的写点同样受
    // 「user 行不得 nextTurn / agent 行不得可见」约束，不会因为写法更规范反而躲过检查。
    const constant = !literal && line.match(/customType:\s*[A-Za-z_$][A-Za-z0-9_$.:]*/)
    if (!literal && !constant) continue
    const m = literal
    const site = {
      customType: m ? m[1] : null,
      constantName: m ? null : constant[0].split(':')[1].trim(),
      line: i + 1,
      body: sliceStatement(lines, i),
    }
    // source：同一邻域（写点与 details 常在同一个对象字面量里）
    const src = site.body.match(/source:\s*'([^']+)'/) || site.body.match(/source:\s*"([^"]+)"/)
    site.source = src?.[1]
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
  return { violations: [message], stats: { files: 0, entries: 0, sites: 0, exemptFiles: [] } }
}

/**
 * R2 常量形态：customType 写成常量（值不可逐字判定，R1 跳过），靠同语句的 source
 * 字面量定位登记项后仍受可见性约束。source 必须是字面量才能定位登记项；缺失时不能拿
 * 「表里无 source 的项」当命中（否则任意常量写点都会被动匹配到第一条类项，产生假违规）。
 */
function checkConstantSite(rel, site, entries, violations) {
  const entry = typeof site.source === 'string' ? entries.find((e) => e.source === site.source) : undefined
  if (!entry) return
  if (entry.audience === 'user' && declaresNextTurn(site.body)) {
    violations.push(
      `${rel}:${site.line} 用户可见行（source='${site.source}'）声明 deliverAs:'nextTurn'（挂到下一条用户消息才送达，` +
        `判断与数字届时过期）——改即时形态`,
    )
  }
  if (entry.audience === 'agent' && declaredDisplay(site.body) === true) {
    violations.push(`${rel}:${site.line} agent 通道（source='${site.source}'）声明 display:true（会漏进用户视野）`)
  }
}

/** R2 字面量形态的通道/可见性判定（写点就近可见的声明 vs 登记 audience）。 */
function checkSiteVisibility(rel, site, reg, violations) {
  const display = declaredDisplay(site.body)
  if (reg.audience === 'user' && declaresNextTurn(site.body)) {
    violations.push(
      `${rel}:${site.line} 用户可见行 '${site.customType}' 声明 deliverAs:'nextTurn'（挂到下一条用户消息才送达，` +
        `判断与数字届时过期）——改即时形态（{triggerTurn:false} 无 deliverAs，见 registry 文件头 user 通道段）`,
    )
  }
  if (reg.audience === 'agent' && display === true) {
    violations.push(
      `${rel}:${site.line} agent 通道 '${site.customType}' 声明 display:true（内部上下文注入会漏进用户视野；登记表要求 false）`,
    )
  }
  if (reg.audience === 'user' && display === false) {
    violations.push(`${rel}:${site.line} 用户可见行 '${site.customType}' 声明 display:false（用户看不到 = 通道空转）`)
  }
  if (reg.audience === 'result' && display === true) {
    violations.push(
      `${rel}:${site.line} 结果语义 '${site.customType}' 声明 display:true（用户侧可见形态由折叠聚合行/分界行承担，` +
        `原始行必须隐藏，否则同一事实两行可见）`,
    )
  }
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
  checkSiteVisibility(rel, site, reg, violations)
}

/** R3 七项必填字段（与 registry.ts 字段注释同源）。 */
const REQUIRED_REGISTRY_FIELDS = ['audience', 'channel', 'display', 'body', 'dedupe', 'owner', 'trigger']

/** R3：登记表自身完整性（表腐化的两类可判定形态：键唯一 + 字段齐全且自洽）。 */
function checkRegistryIntegrity(entries, registryPath, violations) {
  const keys = new Set()
  for (const entry of entries) {
    const key = keyOf(entry)
    if (keys.has(key)) violations.push(`登记表 ${registryPath} 存在重复键 '${key}'（两个用途争一个 customType/source）`)
    keys.add(key)
    for (const field of REQUIRED_REGISTRY_FIELDS) {
      if (entry[field] === undefined) violations.push(`登记项 '${key}' 缺字段 ${field}（七项必填，见字段注释）`)
    }
    if (entry.audience === 'user' && !entry.display) {
      violations.push(`登记项 '${key}' audience='user' 必须 display:true（用户看不到 = 通道空转）`)
    }
    // user + payload 的唯一合法形 = steer 到期派发行（载荷 = 用户自己写的 task prompt）；
    // 其余 user 行必须是有界短语（无界载荷进行内会把渐隐横线挤成 0，DESIGN §6.1 方案 A）。
    if (entry.audience === 'user' && entry.body === 'payload' && entry.channel !== 'steer') {
      violations.push(
        `登记项 '${key}' audience='user' 且 body:'payload' 必须配 channel:'steer'（载荷即消息本体的到期派发行）；` +
          `其余用户行必须 body:'phrase'（有界短语，无界载荷进 details）`,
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
  }
}

export function check({ roots = SCAN_ROOTS, registryPath = REGISTRY } = {}) {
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
      // 常量形态：值不可逐字判定（R1 跳过），但若同语句带 source 字面量可定位登记项 → 继续
      // 走 R2 可见性判定；未带 source 无从定位，交由「文件是否引用登记表」的软约束负责
      //（R1 只拦裸字面量，登记表的类型/常量写法本来就合规）。
      if (site.customType === null) {
        checkConstantSite(rel, site, entries, violations)
        continue
      }
      checkLiteralSite(rel, site, index, violations)
    }
  }

  checkRegistryIntegrity(entries, registryPath, violations)

  return { violations, stats: { files: files.length, entries: entries.length, sites, exemptFiles } }
}

function main() {
  const { violations, stats } = check()
  if (violations.length > 0) {
    console.error(`[system-notice-contract] FAIL：${violations.length} 处违规`)
    for (const v of violations) console.error(`  ✗ ${v}`)
    console.error('')
    console.error(`  权威源：${REGISTRY}（文件头 + 每项字段注释；规则即代码，无平行文档）`)
    console.error('  Recovery：按括号里的动作改；改完重跑 node scripts/check-system-notice-contract.mjs')
    if (stats.exemptFiles.length > 0) console.error(`  豁免文件（${stats.exemptFiles.length}）：${stats.exemptFiles.join(', ')}`)
    return 1
  }
  console.log(
    `[system-notice-contract] OK：${stats.files} 个源文件 / ${stats.sites} 处 customType 字面量 / ` +
      `${stats.entries} 条登记（R1 未登记 + R2 通道可见性错配 + R3 登记-实现脱节）`,
  )
  if (stats.exemptFiles.length > 0) console.log(`  豁免文件（${stats.exemptFiles.length}）：${stats.exemptFiles.join(', ')}`)
  return 0
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) process.exit(main())
