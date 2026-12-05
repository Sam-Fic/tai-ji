#!/usr/bin/env node
/**
 * check-thinking-levels.mjs —— thinking 档位词表比对检查。
 * （设计：docs/architecture/ext-simplify-17-shared-extraction.md §3.2 D5「机器检查补强」）
 *
 * 背景：extensions 侧 THINKING_LEVELS 白名单是 pi-ai ModelThinkingLevel 联合的本地副本
 * （分层约束禁跨包 import，D5 双登记裁决），副本漂移钉值单测抓不到——单测只锚副本自身
 * 字面量，pi 升级改联合成员时副本静默过期（P1-a 漏 xhigh 即该代价已兑现的实证）。本检查
 * 在提交期做构建期词表比对，补上这个红灯缺口。
 *
 * 与 check-pi-sync.mjs / check-pi-semantics.mjs 的分工——零重叠自查：
 * - check-pi-semantics 管实装互检 + 登记表 + 探针族，不校验 extensions 侧词表副本；
 * - check-pi-sync 管 build.yml/快照/peerDeps 等构建期派生锚点，S6 只比 KnownApi（API 名
 *   词表），不碰 thinking 档位；
 * - 本脚本只管 thinking 档位词表：pi-ai dist types.d.ts 的 ModelThinkingLevel 联合成员
 *   ↔ 两份职责不同的词表（宿主侧校验用 subagent-core THINKING_ORDER + 前端派生源
 *   shared PI_THINKING_LEVELS）单向比对——pi-rpc 改为档位透传（合法性权威 = 宿主与 pi）、
 *   扩展共享库改为非空字符串归一（合法性归写入侧 UI 与 pi），两处副本均已删除。
 *
 * 检查项 2 组：
 *   T3 subagent-core THINKING_ORDER（宿主侧有序数组副本，ext-simplify-18 §3.4 D6
 *      纳入；比对语义 = 成员集合一致性，不判低→高顺序——顺序语义由 subagent-core
 *      自身测试锚定）[fail]
 *   T4 shared PI_THINKING_LEVELS（前端派生源，packages/core 与 packages/renderer 都从它
 *      派生；此前只靠 packages/shared 自身钉值单测兜住，shared 一漂即整体漂且无机器检查。
 *      同款比对语义 = 成员集合一致性，不判低→高顺序——顺序语义由 shared 自身钉值单测
 *      与 runtime ThinkingLevelDriftGuard 锁定）[fail]
 *
 * 用法：
 *   node scripts/check-thinking-levels.mjs               # 常规校验（pre-commit 按路径触发）
 *   node scripts/check-thinking-levels.mjs --self-test   # 纯函数轻量自检
 *
 * 零第三方依赖。退出码：0 = 通过；1 = 存在 fail。
 * 提取失败一律 fail（宁可误报不可漏报，pi-ai 源码形态变化时红灯提示人工同步）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fail, guardExit, reportSetCompare, setDiff } from './lib/guard-report.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PI_AI = '@earendil-works/pi-ai'
const SUBAGENT_CORE_MODEL_REF = join(ROOT, 'packages', 'subagent-core', 'src', 'shared', 'model-ref.ts')
const SHARED_PI_PRESET = join(ROOT, 'packages', 'shared', 'src', 'pi-preset.ts')
const DESIGN_DOC_18 = 'docs/architecture/ext-simplify-18-shared-adoption.md'

// 呈报骨架（✓/✗ 行 + 失败旗标 + 对拍呈报/汇总出口）与 scripts 家族共享：scripts/lib/guard-report.mjs

// ── 纯函数（--self-test 覆盖）────────────────────────────────────────

/**
 * 从 dts 文本提取 ModelThinkingLevel 联合的完整字符串成员集。
 * pi-ai 实装形态 `export type ModelThinkingLevel = "off" | ThinkingLevel;` 引用同文件
 * 类型别名——标识符引用递归展开（同款 `export type X = ...` 定义，循环引用报 error），
 * 使 pi-ai 未来改成完整字面量联合或多级别名都仍可提取。
 */
export function extractModelThinkingLevel(dtsText) {
  const root = dtsText.match(/export\s+type\s+ModelThinkingLevel\s*=\s*([\s\S]*?);/)
  if (!root) return { error: 'types.d.ts 中未找到 export type ModelThinkingLevel 定义（pi-ai 源码形态变化？）' }
  // 1.8.0 形态：`export type ModelThinkingLevel = Static<typeof ModelThinkingLevelSchema>;`
  // ——联合成员不再写在类型别名里，而由 schema 常量承载。此时字面量联合直接在
  // schema 声明的 `Schema<...>` 类型参数里（`export declare const ModelThinkingLevelSchema:
  // Schema<"high" | "low" | ...>`），从那里取。
  if (/^\s*Static\s*</.test(root[1])) {
    const ref = root[1].match(/Static\s*<\s*typeof\s+([A-Za-z_$][\w$]*)\s*>/)
    if (!ref) return { error: 'ModelThinkingLevel 走 Static<...> 形态但取不到 schema 引用（pi-ai 形态变化？）' }
    const schemaDecl = dtsText.match(
      new RegExp(`export\\s+declare\\s+const\\s+${ref[1]}\\s*:\\s*[^;]*?Schema\\s*<([\\s\\S]*?)>\\s*;`),
    )
    if (!schemaDecl) return { error: `未找到 ${ref[1]} 的 Schema<...> 声明（pi-ai 形态变化？）` }
    return expandUnion(schemaDecl[1], dtsText, new Set(['ModelThinkingLevel']))
  }
  return expandUnion(root[1], dtsText, new Set(['ModelThinkingLevel']))
}

/** 展开联合表达式：字符串字面量直取，标识符引用按同文件 type 别名定义递归展开。 */
function expandUnion(expr, dtsText, seen) {
  const values = [...expr.matchAll(/["']([^"']+)["']/g)].map((x) => x[1])
  // 字符串字面量剔除后再找标识符，避免把字面量内容当引用
  const stripped = expr.replace(/["'][^"']*["']/g, '')
  const idents = [...stripped.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((x) => x[1])
  for (const id of idents) {
    if (seen.has(id)) return { error: `类型别名循环引用: ${id}` }
    seen.add(id)
    const def = dtsText.match(new RegExp(`export\\s+type\\s+${id}\\s*=\\s*([\\s\\S]*?);`))
    if (!def) return { error: `联合中引用了 ${id}，但 types.d.ts 无对应 export type 定义（形态变化？）` }
    const sub = expandUnion(def[1], dtsText, seen)
    if (sub.error) return sub
    values.push(...sub.values)
  }
  if (values.length === 0) return { error: 'ModelThinkingLevel 定义中提取不到任何字符串字面量' }
  return { values }
}

/**
 * 从 TS 源码提取 `const <name>: <type> = new Set([...])` / `= [...]` 的字符串成员。
 * 类型标注可选——三真实副本形态一条正则覆盖（ext-simplify-18 D6 适配）：llm-shared
 * Set 带标注 / pi-rpc 数组带标注 / subagent-core THINKING_ORDER 数组无标注
 * （`as const` 字面量联合推导不可加标注，加了会破坏 ThinkingLevel 推导——故适配
 * 正则而非给副本加标注）。
 */
export function extractConstListMembers(text, constName) {
  const m = text.match(new RegExp(`const\\s+${constName}(?:\\s*:[^=]*)?\\s*=\\s*(?:new\\s+Set\\(\\s*)?\\[([\\s\\S]*?)\\]`))
  if (!m) return { error: `源码中未找到 const ${constName} = new Set([...]) / [...] 定义（改名/移动？）` }
  const values = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1])
  if (values.length === 0) return { error: `const ${constName} 列表中提取不到任何字符串字面量` }
  return { values }
}

// ── --self-test：纯函数轻量自检（不触真实仓库文件）────────────────────

function selfTest() {
  const assert = (cond, name) => {
    if (!cond) {
      console.error(`  ✗ self-test: ${name}`)
      process.exitCode = 1
    } else {
      console.log(`  ✓ self-test: ${name}`)
    }
  }

  // extractModelThinkingLevel：0.84.4 实测形态（引用别名）/ 完整字面量 / 多级引用 / 缺失 / 循环
  const dts1 =
    'export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";\nexport type ModelThinkingLevel = "off" | ThinkingLevel;'
  assert(
    JSON.stringify(extractModelThinkingLevel(dts1).values) ===
      JSON.stringify(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    '别名引用展开（实装形态）',
  )
  const dts2 = 'export type ModelThinkingLevel = "off" | "low" | "max";'
  assert(JSON.stringify(extractModelThinkingLevel(dts2).values) === JSON.stringify(['off', 'low', 'max']), '完整字面量联合直取')
  const dts3 = 'export type A = "x" | "y";\nexport type B = "z" | A;\nexport type ModelThinkingLevel = "off" | B;'
  assert(JSON.stringify(extractModelThinkingLevel(dts3).values) === JSON.stringify(['off', 'z', 'x', 'y']), '多级别名递归展开')
  assert(extractModelThinkingLevel('export type KnownApi = "a";').error !== undefined, '缺 ModelThinkingLevel 定义报 error')
  const dts4 = 'export type A = A;\nexport type ModelThinkingLevel = A;'
  assert(extractModelThinkingLevel(dts4).error !== undefined, '别名循环引用报 error')
  // extractConstListMembers：Set 多行（llm-shared 形态）/ 数组单行（pi-rpc 形态）/
  // 无标注数组（subagent-core 形态，D6 适配后类型标注可选）/ 缺失
  const ts1 = 'const THINKING_LEVELS: ReadonlySet<string> = new Set([\n\t"off",\n\t"max",\n]);'
  assert(JSON.stringify(extractConstListMembers(ts1, 'THINKING_LEVELS').values) === JSON.stringify(['off', 'max']), 'Set 多行字面量提取（llm-shared 形态）')
  const ts2 = "const THINKING_LEVELS: readonly string[] = ['off', 'max']"
  assert(JSON.stringify(extractConstListMembers(ts2, 'THINKING_LEVELS').values) === JSON.stringify(['off', 'max']), '数组单行提取（pi-rpc 形态）')
  const ts3 = 'export const THINKING_ORDER = ["off", "minimal", "max"] as const;'
  assert(JSON.stringify(extractConstListMembers(ts3, 'THINKING_ORDER').values) === JSON.stringify(['off', 'minimal', 'max']), '无标注数组提取（subagent-core 形态）')
  // T4 新增提取路径：shared PI_THINKING_LEVELS 实装形态（`= [...] as const` 无标注 + 名字含下划线）
  const ts4 = "export const PI_THINKING_LEVELS = ['off', 'minimal', 'max'] as const"
  assert(JSON.stringify(extractConstListMembers(ts4, 'PI_THINKING_LEVELS').values) === JSON.stringify(['off', 'minimal', 'max']), '无标注数组提取（shared PI_THINKING_LEVELS 形态）')
  assert(extractConstListMembers(ts4, 'OTHER_LEVELS').error !== undefined, '常量名不匹配报 error（防跨常量误取）')
  assert(extractConstListMembers('const OTHER = 1;', 'THINKING_LEVELS').error !== undefined, '常量缺失报 error')
  // setDiff
  const d = setDiff(['a', 'b'], ['b', 'c'])
  assert(JSON.stringify(d.extra) === '["a"]' && JSON.stringify(d.missing) === '["c"]', 'setDiff 双向差异')

  if (process.exitCode === 1) {
    console.error('thinking-levels self-test 未通过')
    process.exit(1)
  }
  console.log('✓ thinking-levels self-test 全部通过')
  process.exit(0)
}

if (process.argv.includes('--self-test')) selfTest()

// ── 实装定位（与 check-pi-sync.mjs resolvePiAiRoot 同款爬包根手法，校验 name 防爬出包）──

/** 定位 node_modules 实装 pi-ai 包根，返回 {root} 或 {error}。不执行 pi-ai 代码，纯路径解析。 */
export function resolvePiAiRoot() {
  let dir
  try {
    // exports 封锁 './package.json'，只能从可导入子路径入口爬（check-pi-sync 已验证）
    dir = dirname(fileURLToPath(import.meta.resolve(`${PI_AI}/providers/all`)))
  } catch (e) {
    return { error: `无法解析 ${PI_AI} 入口（未安装？）：${e.message.split('\n')[0]}` }
  }
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'))
      if (pkg.name === PI_AI) return { root: dir }
    } catch {
      // 当前目录无 package.json，继续向上
    }
    const parent = dirname(dir)
    if (parent === dir) return { error: `从 providers/all 入口向上未定位到 ${PI_AI} 包根` }
    dir = parent
  }
}

/**
 * 读取权威源 dts 全文（入参 = pi-ai 包根）。1.8.0 起 dist/types.d.ts 退化为 re-export 壳
 * （`export type {... ModelThinkingLevel ...} from "./providers/model-schema.ts"`），
 * 定义本体搬进 providers/model-schema.d.ts——跟随 re-export 把该文件文本合并进提取源
 * （类型别名可能跨文件引用）。main() 与 check-thinking-levels.test.mjs 权威源读取共用
 * 本函数：形态变化时两处同步适配，不再各养一套读源逻辑。
 */
export function readPiAiDtsText(piAiRoot) {
  const dtsPath = join(piAiRoot.root, 'dist', 'types.d.ts')
  let dtsText = readFileSync(dtsPath, 'utf-8')
  const reexport = dtsText.match(/from\s+["'](\.\/providers\/model-schema\.[jt]s)["']/)
  if (reexport && !/export\s+type\s+ModelThinkingLevel\s*=/.test(dtsText)) {
    const resolved = join(piAiRoot.root, 'dist', 'providers', 'model-schema.d.ts')
    if (existsSync(resolved)) dtsText = `${dtsText}\n${readFileSync(resolved, 'utf-8')}`
  }
  return dtsText
}

// ── main()：CLI 直跑才执行（vitest import 纯函数导出时不触发扫描/exit，check-publish-surface 先例）──

function main() {
  // 权威源读取
  const piAiRoot = resolvePiAiRoot()
  if (piAiRoot.error) {
    console.error(
      `  ✗ node_modules 实装 pi-ai 不可用（${piAiRoot.error}）——恢复动作：仓库根执行 pnpm install 后重跑 node scripts/check-thinking-levels.mjs`,
    )
    process.exit(1)
  }
  const dtsPath = join(piAiRoot.root, 'dist', 'types.d.ts')
  if (!existsSync(dtsPath)) {
    console.error(
      `  ✗ 实装 pi-ai 的 dist/types.d.ts 缺失: ${dtsPath}——恢复动作：确认 pnpm install 完整；若 pi-ai 改了类型文件布局，同步 scripts/check-thinking-levels.mjs 的定位逻辑`,
    )
    process.exit(1)
  }
  // 1.8.0：dist/types.d.ts 退化为 re-export 壳，定义本体搬进 providers/model-schema.d.ts
  // （跟随逻辑见 readPiAiDtsText）。
  const dtsText = readPiAiDtsText(piAiRoot)
  const piAiVersion = JSON.parse(readFileSync(join(piAiRoot.root, 'package.json'), 'utf-8')).version

  const extracted = extractModelThinkingLevel(dtsText)
  if (extracted.error) {
    console.error(
      `  ✗ ModelThinkingLevel 提取失败: ${extracted.error}——恢复动作：人工核对 ${dtsPath} 的定义形态后同步 scripts/check-thinking-levels.mjs 的提取正则，重跑 node scripts/check-thinking-levels.mjs`,
    )
    process.exit(1)
  }
  const piMembers = extracted.values
  console.log(`thinking-levels 检查：权威源 pi-ai ${piAiVersion} ModelThinkingLevel（${piMembers.length} 值）↔ 两份词表（subagent-core shared/model-ref THINKING_ORDER + shared src/pi-preset PI_THINKING_LEVELS）`)

  // 词表比对（两个比对面：宿主侧校验用 core 副本 + 前端派生源 shared）
  const T3_RECOVERY_SUFFIX = `——恢复动作：人工核对 ${dtsPath} 的 ModelThinkingLevel 定义后同步 THINKING_ORDER 与 ${DESIGN_DOC_18} D6（pi 升级新增/移除档位即红灯），重跑 node scripts/check-thinking-levels.mjs`
  const T4_RECOVERY_SUFFIX = `——恢复动作：人工核对 ${dtsPath} 的 ModelThinkingLevel 定义后同步 PI_THINKING_LEVELS（前端派生源，core/renderer 都从它派生）与 packages/shared/src/pi-preset.ts 头部锚点注释（pi 升级新增/移除档位即红灯），重跑 node scripts/check-thinking-levels.mjs`

  const compareCopy = (label, filePath, values, recoverySuffix) => {
    reportSetCompare(values, piMembers, {
      okMsg: `${label} 与 pi-ai ${piAiVersion} ModelThinkingLevel 一致（${values.length} 值）`,
      extraPart: (xs) => `副本多出: ${xs.join(', ')}`,
      missingPart: (xs) => `副本缺失: ${xs.join(', ')}`,
      failHeader: `${label} 与 pi-ai ${piAiVersion} ModelThinkingLevel 漂移: `,
      failSuffix: recoverySuffix,
    })
  }

  // T3：subagent-core THINKING_ORDER（宿主侧唯一副本，ext-simplify-18 D6 纳入比对面）。
  // 有序数组但比对语义 = 成员集合一致性（setDiff 集合差异天然不判序）——低→高顺序语义
  // 由 subagent-core 自身测试锚定，检查只抓成员漂移。
  {
    if (!existsSync(SUBAGENT_CORE_MODEL_REF)) {
      fail(`T3 subagent-core model-ref.ts 缺失: ${SUBAGENT_CORE_MODEL_REF}——恢复动作：确认文件未被移动/删除（副本迁移时同步本检查路径与 ${DESIGN_DOC_18} D6）`)
    } else {
      const r = extractConstListMembers(readFileSync(SUBAGENT_CORE_MODEL_REF, 'utf-8'), 'THINKING_ORDER')
      if (r.error) {
        fail(`T3 subagent-core THINKING_ORDER 提取失败: ${r.error}（${SUBAGENT_CORE_MODEL_REF}）${T3_RECOVERY_SUFFIX}`)
      } else {
        compareCopy('T3 subagent-core THINKING_ORDER', SUBAGENT_CORE_MODEL_REF, r.values, T3_RECOVERY_SUFFIX)
      }
    }
  }

  // T4：shared PI_THINKING_LEVELS（前端派生源，core 的 thinking-levels 与 mock fixture 都从它
  // 派生）。此前只靠 packages/shared 自身钉值单测兜住副本字面量——shared 漂移时前端整体漂。
  // 同款集合比对（不判序：顺序语义由 shared 钉值单测 + runtime ThinkingLevelDriftGuard 锁定）。
  {
    if (!existsSync(SHARED_PI_PRESET)) {
      fail(`T4 shared pi-preset.ts 缺失: ${SHARED_PI_PRESET}——恢复动作：确认文件未被移动/删除（文件迁移时同步本检查路径）`)
    } else {
      const r = extractConstListMembers(readFileSync(SHARED_PI_PRESET, 'utf-8'), 'PI_THINKING_LEVELS')
      if (r.error) {
        fail(`T4 shared PI_THINKING_LEVELS 提取失败: ${r.error}（${SHARED_PI_PRESET}）${T4_RECOVERY_SUFFIX}`)
      } else {
        compareCopy('T4 shared PI_THINKING_LEVELS', SHARED_PI_PRESET, r.values, T4_RECOVERY_SUFFIX)
      }
    }
  }

  // 汇总
  guardExit(
    `✓ thinking-levels 检查通过（pi-ai ${piAiVersion} 权威源 ↔ 宿主侧 core 与前端派生源 shared 两份词表一致）`,
    'thinking-levels 检查未通过，按上方 ✗ 明细修复后重跑（每条报错自带恢复动作）',
  )
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) main()
