#!/usr/bin/env node
/**
 * 跨进程契约字面量多侧对账检查（cross-process-literals）。
 *
 * 两组契约串的定义点分属互相不可 import 的包（runtime ↔ pi extension ↔ 桌面
 * plugin 各为独立进程/独立构建单元），编译期拦截不可行，多侧手抄仅靠注释纪律
 * 同步，无任何机器信号——本脚本把「多侧同步改」变成可机检的失败：
 *   - '<!--taiji:msg:'：投递标记前缀（消息域重构）——shared message-identity
 *     单源（构造/提取/剥离）与 host-bridge internals marker-context-filter、
 *     provider-aggregation quota-watch command 两处窄镜像（各自独立发布不依赖
 *     @taiji/shared）；窄镜像以常量拼接构造正则（RegExp 字面量对 AST 字符串
 *     提取不可见，故强制常量前缀形态，本组锁该前缀字面量）；剥离语义对拍由
 *     pi-semantics-bundle-1 源码重建用例锁定
 *   - 'taiji:revoked'：LabelEntry 撤回信号，runtime 侧以 custom entry 补记失效，
 *     host-bridge internals 扩展（host-commands 模块）消费（scheduler-manager 面板撤回镜像链
 *     已随任务库方案 B 退役，不再登记）
 *   - 'taiji:edited'：LabelEntry 编辑重发审计锚（edit-resend 表 3 N1），runtime 侧
 *     TAIJI_NAV_LABEL_EDITED 拼回退信令（edit-resend-orchestrator），host-bridge internals 扩展
 *     （host-commands 模块）闭集校验消费
 *   - 'taiji' / 'in-flight' / 'reverted-to:'：remote-access 的 /health 自报 app 标识与
 *     换绑 ack detail 机器标记（NF-03/NF-04/NF-05）。值已收到 shared 常量（各消费侧
 *     import 同一来源），登记共享定义点 = 钉住真 wire 值，改值即红灯。const 形态组
 *     断言为「定义点绑定」（binding 字段）：定义常量的初始化式必须逐字等于登记串——
 *     同文件其它位置的同串（类型字面量 / 对象键）不构成在场（remote-link.ts 另有
 *     reason: 'in-flight' discover 拒绝原因类型字面量，含串断言曾对它恒真假绿）。
 *
 * 检查逻辑（TypeScript 编译器 API 语法级 AST 解析，同 check-chat-ops-sync.mjs
 * 惯例）：按组二选一——
 *   - 含串组（无 binding）：对每个登记文件提取代码字符串字面量集合（模板串无插值
 *     形态同算；注释不是字面量不算），断言含登记串。适用于登记侧形态异构（const
 *     声明 / 内联实参）的组：含串断言对全部形态成立，且跨包不可 import 保证每侧
 *     必须本地出现该串——定义点改值、改写形态、删除任一即红，注释残留旧串不构成
 *     误放行（注释不进字面量集合）。
 *   - 定义点绑定组（binding = 常量名）：断言登记文件里 export const <binding> 的
 *     字符串初始化式逐字等于登记串。适用于值已收敛到单源常量的组（remote-access
 *     三组）：含串断言对这类组会被同文件其它位置的同串（类型字面量 / 对象键）恒真
 *     假绿，绑定到定义行后改值必红。
 *
 * 退出码契约：0=全部登记侧同串；1=存在漂移（明细列出缺串文件）；2=检查自身
 * 输入故障（登记文件缺失/不可读——检查看不到定义点了，恢复动作指向登记表，
 * 与「检查不通过」可区分）。
 *
 * 用法：node scripts/check-cross-process-literals.mjs（全量对账，毫秒级，无需
 * 增量）。import 消费导出纯函数不触发主流程（check-chat-ops-sync.mjs 同款惯例）。
 * 新增跨进程契约串时在 GROUPS 登记串值与全部生产定义点文件。
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')

// fileURLToPath 而非 URL.pathname：Windows 上 pathname 返回 /D:/... 形态，resolve 叠加盘符成 D:\D:\（check-doc-symbol-drift.mjs 同款）
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 跨进程契约串登记表：literal 串值必须逐字出现在每个 files 条目的代码字符串
 * 字面量中（不含注释）；binding 在场时改为定义点绑定——files 条目内 export const
 * <binding> 的字符串初始化式必须逐字等于 literal。串值或文件集变更 = 契约范围
 * 变更，须与本表同 commit；登记文件集变更须同步 .githooks/install-hooks.sh 的
 * 跨进程字面量段 pathspec（触发范围 = 登记文件 + 本脚本）。
 */
const GROUPS = [
  {
    // 消息身份标记前缀（消息域重构）：shared message-identity 单源与
    // host-bridge internals marker-context-filter、provider-aggregation quota-watch
    // command 两处窄镜像（各自独立发布不依赖 @taiji/shared），定义点互不可
    // import——含串断言锁字面量（窄镜像必须是常量前缀拼接，正则字面量形态对
    // AST 字符串提取不可见）；剥除语义对拍（宽松标记体 / 前导分隔符）由
    // pi-semantics-bundle-1 源码重建用例锁定
    literal: '<!--taiji:msg:',
    files: [
      'packages/shared/src/message-identity.ts',
      'extensions/taiji/host-bridge/src/internals/marker-context-filter.ts',
      'extensions/universal/provider-aggregation/src/quota-watch/command.ts',
    ],
  },
  {
    literal: 'taiji:revoked',
    files: [
      'packages/runtime/src/services/session/revoke-orchestrator.ts',
      'extensions/taiji/host-bridge/src/internals/host-commands.ts',
    ],
  },
  {
    // 2026-12-01 edit-resend（Q1）：taiji:edited 与撤回同形态——shared 协议常量
    // （TAIJI_NAV_LABEL_EDITED）与 host-bridge internals 闭集同构手抄，登记双文件对拍
    literal: 'taiji:edited',
    files: [
      'packages/shared/src/protocol.ts',
      'extensions/taiji/host-bridge/src/internals/host-commands.ts',
    ],
  },
  {
    // remote-access NF-04：/health 开态自报的 app 标识（跨进程契约串）。值已收到
    // @taiji/shared 的 HEALTH_LAN_BOUND_APP_ID——三处消费（runtime connection-manager
    // 生产 + main 的 lan-discovery / server-binding 判定）全部 import 同一常量，
    // 生产定义点只剩一处；登记它就是钉住真 wire 值（改值 = 契约变更，须与三处消费
    // 同 commit，且值写错时此检查红灯）。const 形态 → 定义点绑定。
    literal: 'taiji',
    binding: 'HEALTH_LAN_BOUND_APP_ID',
    files: ['packages/shared/src/remote-link.ts'],
  },
  {
    // remote-access NF-03/NF-05：换绑 ack 的 detail 机器标记（跨进程判读契约：runtime
    // 生产 detail、main 按它分派回滚支）。值已收到 @taiji/shared 的
    // REMOTE_ACCESS_DETAIL_IN_FLIGHT / REMOTE_ACCESS_DETAIL_REVERTED_TO，两侧 import
    // 同一来源；登记定义点防契约值被静默改写（拼错会使分支静默走错）。const 形态
    // 必须定义点绑定：同文件另有 reason: 'in-flight' 类型字面量（discover 拒绝原因，
    // 另一契约），含串断言对它恒真假绿（改值仍绿）。
    literal: 'in-flight',
    binding: 'REMOTE_ACCESS_DETAIL_IN_FLIGHT',
    files: ['packages/shared/src/remote-link.ts'],
  },
  {
    // 同上：reverted-to: 是前缀形态（后接恢复到的绑定地址），登记值带冒号；
    // 定义点绑定同 REMOTE_ACCESS_DETAIL_IN_FLIGHT。
    literal: 'reverted-to:',
    binding: 'REMOTE_ACCESS_DETAIL_REVERTED_TO',
    files: ['packages/shared/src/remote-link.ts'],
  },
]

/** 读取登记文件；缺失/不可读 = 检查自身输入故障（exit 2，≠ 漂移 exit 1） */
function readSource(rel) {
  try {
    return readFileSync(path.join(PROJECT_ROOT, rel), 'utf-8')
  } catch {
    console.error(`[cross-process-literals] 检查器配置故障：登记文件不存在或不可读: ${rel}`)
    console.error(`恢复动作：确认 ${rel} 路径仍有效；文件已删除/改名时同步更新`)
    console.error(`scripts/check-cross-process-literals.mjs 头部 GROUPS 登记表。`)
    process.exit(2)
  }
}

/**
 * 源文本 → 代码字符串字面量值集合（含无插值模板串；注释不算）。
 * @param {string} sourceText
 * @param {string} rel 仅用于 AST 源文件标注
 * @returns {Set<string>}
 */
export function extractStringLiterals(sourceText, rel) {
  const sf = ts.createSourceFile(rel, sourceText, ts.ScriptTarget.Latest, true)
  const literals = new Set()
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.add(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return literals
}

/**
 * 源文本 → 顶层 export const 字符串定义表（定义点绑定组用）。
 * @param {string} sourceText
 * @param {string} rel 仅用于 AST 源文件标注
 * @returns {Map<string, string>} 常量名 → 字符串初始化式逐字值
 */
export function extractConstStringDefinitions(sourceText, rel) {
  const sf = ts.createSourceFile(rel, sourceText, ts.ScriptTarget.Latest, true)
  const definitions = new Map()
  const visit = (node) => {
    if (ts.isVariableStatement(node) && (node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined && ts.isStringLiteral(decl.initializer)) {
          definitions.set(decl.name.text, decl.initializer.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return definitions
}

/** 主流程：逐组逐文件断言（含串 / 定义点绑定二选一），漂移明细全部列完后统一 exit 1（不首错即停） */
function main() {
  const drifts = []
  for (const group of GROUPS) {
    for (const rel of group.files) {
      const source = readSource(rel)
      if (group.binding !== undefined) {
        const actual = extractConstStringDefinitions(source, rel).get(group.binding)
        if (actual !== group.literal) {
          drifts.push({ literal: group.literal, rel, binding: group.binding, actual })
        }
      } else if (!extractStringLiterals(source, rel).has(group.literal)) {
        drifts.push({ literal: group.literal, rel })
      }
    }
  }
  if (drifts.length > 0) {
    console.error(`[cross-process-literals] 跨进程契约字面量漂移 ${drifts.length} 处：`)
    for (const d of drifts) {
      if (d.binding !== undefined) {
        const current = d.actual === undefined ? '（不存在或非字符串字面量）' : `"${d.actual}"`
        console.error(`  ✗ "${d.literal}" 定义点漂移：export const ${d.binding} 当前初始化式为 ${current}（${d.rel}），与登记值不等`)
      } else {
        console.error(`  ✗ "${d.literal}" 未出现在 ${d.rel} 的代码字符串字面量中（注释残留不算）`)
      }
    }
    console.error('')
    console.error(`恢复动作：该串为跨进程契约（各侧不可互相 import，只能同串手抄），`)
    console.error(`以脚本头部 GROUPS 登记表为清单，把列出的文件同步回登记串值（binding`)
    console.error(`组同步到指定常量的定义初始化式）；确属契约串本身变更时，同步更新全部`)
    console.error(`登记侧与本登记表并同 commit 提交。`)
    process.exit(1)
  }
  const groupSummary = GROUPS.map((g) => `"${g.literal}"×${g.files.length} 侧`).join('、')
  console.log(`[cross-process-literals] OK：${groupSummary}，全部登记侧同串`)
}

// 缺省 CLI 形态（不依赖 cwd）；import 消费导出纯函数时不触发主流程
if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main()
}
