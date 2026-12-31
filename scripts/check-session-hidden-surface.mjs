#!/usr/bin/env node
/**
 * check-session-hidden-surface.mjs — 会话 `hidden` 字段退场 + `surface` 读取点白名单门禁。
 *
 * 背景（设计 §3.3.7 / §3.3.8 / §5-W5，约束登记 C-data-28 / C-data-29）：
 * W5 起会话 `hidden` 字段完整退场（五处类型 + 内部 CreateOptions 均已删），`surface`
 * 成为展示归属的唯一字段。本脚本是两条判据的机器执行：
 *
 * ① **hidden 检查**（C-data-29）：会话语义的 `hidden` 在 scope 内只允许出现在文件内
 *    ALLOWLIST 登记的同名列（插件 headerAction 的 hidden / `document.hidden` /
 *    canvas 布局 `opts.hidden` / locale 键等——与「会话隐藏」同形不同义）。双形态
 *    pattern：对象键 `\bhidden\s*:`（含可选声明 `hidden\s*\??\s*:`——防 `hidden?:`
 *    逃过对象键形态）+ 属性访问 `\.hidden\b`。清单外命中即红。
 *
 * ② **surface 读取点检查**（C-data-28）：`surface` 只允许三个用途——① 导航过滤与
 *    工作区历史判据（usage=nav-filter / workspace-history）② 抑制类只读判别
 *    （usage=suppression，W4b 收编后判别器 = session.list {surface:'btw'} 拉取缓存，
 *    入口 = renderer btw-line-membership 模块）③ 其余一律禁止（含任何状态写入判据）。
 *    四形态 pattern：属性访问 `\.surface\b` + 对象键 `\bsurface\s*:`（含可选声明形态
 *    `surface\s*\??\s*:`——与 hidden 侧同规格，设计 §3.3.8 末句「与 hidden 检查的双
 *    pattern + 同名排除规格对称」；防 `surface?:` 逃过对象键形态）+ 标识符
 *    `isKnownBtwLine|ensureBtwLineMembership|refreshBtwLineMembership|noteBtwLinesPulled`
 *    （抑制读取点经拉取缓存成员判别，naive `\.surface\b` 会漏掉；已退役的
 *    surfaceBySessionId/isBtwSession 标识符随派生表删除不再作为 pattern）。命中必须 ⊆
 *    登记清单（读取点带 usage 分类）+ runtime 注册表写入侧（registerSession 形参/记录
 *    字段/透传/deps 链/协议与 mock 载体）；
 *    `buildSessionSummary` 的 `surface: s.surface` 透传行按设计排除（同名列排除族）。
 *    非会话 `surface` 同名载体（modal-surface-registry / 浮层 surface id / canvas
 *    渐焦 surface / tailwind token）按文件级排除并逐条附理由。
 *
 * scope：`packages/<任意包>/src` 全部包；排除 `__tests__/` 目录、`*.test.*` / `*.spec.*`
 * 文件与注释行（块注释/行注释/Vue 模板注释逐行剥离，行号保持原文件行号）。
 *
 * 退出码：0=合规；3=清单外命中（输出 diff）；1=脚本自身异常（仓库根缺失 /
 * scope 缺失——packages/ 不可读或为空时拒绝出绿，fail-closed）。
 *
 * 用法：
 *   node scripts/check-session-hidden-surface.mjs            # 全仓扫描
 *   node scripts/check-session-hidden-surface.mjs --selftest # 样本树自测（预期红/绿）
 *
 * 登记纪律：新增/移动命中点先改本脚本 ALLOWLIST / READ_POINTS / WRITE_SIDE /
 * SAME_NAME_EXCLUDE（唯一登记处，逐条附理由）再合入；清单外命中即红，禁放宽 pattern。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/**
 * 扫描根：packages 下各包的 src 目录（缺省 = 仓库根；自测传 fixture 根）。
 *
 * fail-closed（设计 §3.3.8「清单外命中即红」+ C-data-28/C-data-29 红线门禁语义）：
 * packages/ 读取失败时上抛而不返回 []——「什么都没扫」不得报成「扫过且全合规」。
 * 包内无 src 目录 = 该包无源码可扫（合法，跳过）；全部包皆无 src 由 runCheck 的
 * roots.length===0 检查拒绝出绿。
 */
function scanRoots(rootDir) {
  const pkgsDir = path.join(rootDir, 'packages')
  let entries
  try {
    entries = readdirSync(pkgsDir, { withFileTypes: true })
  } catch (e) {
    throw new Error(`scope 缺失：无法读取 ${pkgsDir}（${e.code ?? e.message}）——packages/ 不存在或不可读，拒绝出绿（fail-closed）`)
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => path.join(pkgsDir, e.name, 'src'))
    .filter((p) => existsSync(p) && statSync(p).isDirectory())
}

const SKIP_DIRS = new Set(['__tests__', 'node_modules', 'dist', 'build', 'coverage', 'test-results'])
const SOURCE_FILE = /\.(ts|tsx|vue)$/
const TEST_FILE = /\.(spec|test)\.(ts|tsx|vue)$/
/** import 声明行（置 inImport 前先排除下面三类非跨行形态）。 */
const IMPORT_DECL = /^\s*import\b/
/** 命中即「不是跨行 import 块」：对象键 `import:` / 副作用 `import './x'` / 动态 `import(`。 */
const NOT_IMPORT_BLOCK = /^\s*import\s*(?:\(|:|['"`])/

/**
 * 逐行剥注释（行号保持原文件行号——块注释跨行延续状态）：
 * `/* *\/` 块、`//` 行注释、Vue 模板 `<!-- -->` 注释。字符串字面量（`'` / `"` / `` ` ``，
 * 本行内生效）内的注释起始形态不作处理——`'https://x'` 的 `//` 若按行注释截断，
 * 该行后续的 hidden/surface 命中被静默丢弃；`'/*'` 若按块注释开会把后续行吞进
 * 注释态。两者都是「清单外命中即红」（设计 §3.3.8）的漏报通道。字符串内容原样
 * 保留（不剥离）——字符串内的 hidden/surface 形态与代码内同样计命中，与加状态机
 * 前的口径一致（修的是截断漏报，不放宽 pattern）。
 * 拆分说明：四态（块注释 / Vue 模板注释 / 字符串 / 代码）各由一个 step 函数承载，
 * 跨行态（inBlock/inHtml）挂 st 上逐行延续，quote 态行内生效、每行重置。
 */
export function codeLines(text) {
  const st = { inBlock: false, inHtml: false, quote: null }
  return text.split('\n').map((raw) => {
    st.quote = null
    return stripLine(raw, st)
  })
}

/** 单行剥注释：返回该行剥离后的文本（逐字符经 stripChar 分派，行内位置由 next 推进）。 */
function stripLine(raw, st) {
  let res = ''
  let i = 0
  while (i < raw.length) {
    const step = stripChar(raw, i, st)
    res += step.text
    i = step.next
  }
  return res
}

/** 单字符步进：按当前态分派，返回 { text, next }——text = 追加进结果的内容，next = 下一位置。 */
function stripChar(raw, i, st) {
  if (st.inBlock) return blockStep(raw, i, st)
  if (st.inHtml) return htmlStep(raw, i, st)
  if (st.quote !== null) return quoteStep(raw, i, st)
  return codeStep(raw, i, st)
}

/** 块注释态：吃到 `*\/` 结束（态内字符不产出文本）；否则原样跳过。 */
function blockStep(raw, i, st) {
  if (raw[i] === '*' && raw[i + 1] === '/') {
    st.inBlock = false
    return { text: '', next: i + 2 }
  }
  return { text: '', next: i + 1 }
}

/** Vue 模板注释态：吃到 `-->` 结束（态内字符不产出文本）。 */
function htmlStep(raw, i, st) {
  if (raw[i] === '-' && raw[i + 1] === '-' && raw[i + 2] === '>') {
    st.inHtml = false
    return { text: '', next: i + 3 }
  }
  return { text: '', next: i + 1 }
}

/** 字符串态：内容原样产出（字符串内的 hidden/surface 与代码内同样计命中）；反斜杠吞下一字符。 */
function quoteStep(raw, i, st) {
  if (raw[i] === '\\') return { text: raw[i] + (raw[i + 1] ?? ''), next: i + 2 }
  if (raw[i] === st.quote) st.quote = null
  return { text: raw[i], next: i + 1 }
}

/** 代码态：块注释开 / Vue 注释开 / 行注释截断 / 字符串开；其余原样产出。 */
function codeStep(raw, i, st) {
  if (raw[i] === '/' && raw[i + 1] === '*') {
    st.inBlock = true
    return { text: '', next: i + 2 }
  }
  if (raw[i] === '<' && raw[i + 1] === '!' && raw[i + 2] === '-' && raw[i + 3] === '-') {
    st.inHtml = true
    return { text: '', next: i + 4 }
  }
  if (raw[i] === '/' && raw[i + 1] === '/') return { text: '', next: raw.length }
  if (raw[i] === "'" || raw[i] === '"' || raw[i] === '`') {
    st.quote = raw[i]
    return { text: raw[i], next: i + 1 }
  }
  return { text: raw[i], next: i + 1 }
}

// ─────────────────────────────────────────────────────────────────────────────
// 检查①：会话 hidden 退场（双形态 pattern + ALLOWLIST）
// ─────────────────────────────────────────────────────────────────────────────

/** 双形态：对象键（含可选声明形态 `hidden\s*\??\s*:`）+ 属性访问。 */
export const HIDDEN_PATTERNS = [/\bhidden\s*\??\s*:/, /\.hidden\b/]

/**
 * 非会话 hidden 同名名列白名单（唯一登记处；键 = `file:line`，值 = 同名理由）。
 * 基线来源 = 本脚本实测（设计 §5-W5 判据 2 记载 R3 基线 12 处为「用法行」口径；
 * 可选声明形态纳入后实测含 7 处类型声明行——按「数量以脚本输出为准」全部登记）。
 *
 * 终态（2026-10-24 同步修复登记）：会话语义 hidden 的承载/写点已随 W5 字段退场与
 * u-w5b 协议收缩整体删除（五处类型 + 内部 CreateOptions.hidden + 协议
 * session.create.hidden + session-service 兼容委托形参 + session-message-handler
 * 透传三处均已删），当前 scope 内 hidden 命中全部为非会话同名列（插件 headerAction /
 * document.hidden / canvas 布局 opts.hidden / locale 键）。规则保留：会话语义 hidden
 * 承载点一律不得进本表（那些是退场对象，出现即新写入点、须先删除再合入）。
 */
export const HIDDEN_ALLOWLIST = new Map([
  // 插件 headerAction 的 hidden（入口整体不渲染语义；与「会话隐藏」同形不同义）
  ['packages/core/src/extension-host/header-action-store.ts:27', '插件 headerAction 运行时条目 hidden（HeaderActionEntry 声明，入口整体不渲染）'],
  ['packages/core/src/extension-host/header-action-store.ts:38', '插件 headerAction 声明侧静态形状 hidden（ContributionRegistry 侧）'],
  ['packages/core/src/extension-host/header-action-store.ts:78', '插件 headerAction 帧载荷 hidden 透传（set 写入）'],
  ['packages/core/src/extension-host/message-bus-bridge.ts:300', '插件 headerActionUpdate 帧 hidden 解析透传（241→251 两次分支合并漂移、251→287 登记 plugin:commandRegistered normalizer 漂移、287→295 随并入 main ignoreFrame 三登记漂移、295→301 随并入 dev-0.12.4（composer-tray-protocol U1 views.update placement/meta 处理代码上移）漂移、299→300 随 branch-review r2 requestsInvalidated reason 守卫归一（新增 10 行）漂移，同号收口）'],
  ['packages/renderer/src/composables/shell/useExtensionHostBridge.ts:362', '插件 headerAction 运行时 hidden 开关消费（isVisibleHeaderAction 谓词：显式推送 hidden 即隐藏，两类入口一视同仁，入口整体不渲染；与「会话隐藏」同形不同义；256→267 随插件化分支合并漂移、267→341 随 refactor-plugin-implement isVisibleHeaderAction 注释扩写漂移、341→349 随 feat-tray-panel-interact 文件头注宿主薄命令段（+5）与 import 块（+3）扩写漂移、349→354 随 composer-tray-protocol U1 views.update 载荷 placement/meta 处理代码上移漂移、354→362 随并入 dev-0.12.4（fix-console-problem bridge 补 plugin:commandRegistered 解析增量）漂移）'],
  ['packages/plugin-sdk/src/types.ts:881', 'plugin-sdk updateHeaderAction opts.hidden 声明（wire 契约 HeaderActionUpdatePayload.hidden，入口整体不渲染；884→892 随 refactor-plugin-implement opts 字段注释扩写漂移、892→905 随并入 dev-0.12.1 漂移、905→881 随 dev-merge 审查修复波 viewSessionArg 声明上移漂移；原 HeaderActionOptions.hidden 独立声明行随 refactor-plugin-implement 声明收敛删除）'],
  ['packages/runtime/src/services/plugin-service/api/ui-api.ts:175', '插件 ui.updateHeaderAction 入参 hidden 校验（原 176，2026-11-29 注释清理 -1 漂移）'],
  ['packages/runtime/src/services/plugin-service/api/ui-api.ts:177', '插件 ui.updateHeaderAction hidden 校验错误文案（原 178，注释清理 -1）'],
  ['packages/runtime/src/services/plugin-service/api/ui-api.ts:192', '插件 ui.updateHeaderAction hidden 透传（原 193，注释清理 -1）'],
  ['packages/runtime/src/services/plugin-service/api/ui-api.ts:228', '插件 ui.updateHeaderAction 方法签名 hidden 形参（跨行断言的声明行；原 229，注释清理 -1）'],
  ['packages/runtime/src/services/plugin-service/api/ui-api.ts:249', '插件 ui.updateHeaderAction 实现签名 hidden 形参（346→352 两次分支合并行号漂移同号收口；原 250，注释清理 -1）'],
  ['packages/core/src/domain/usage/stats-compare.ts:50', 'StatsSeries.hidden 序列显隐字段（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/core/src/domain/usage/stats-compare.ts:66', 'StatsCompareState.hidden 图例隐藏集合（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/core/src/domain/usage/stats-compare.ts:390', 'buildComparison 图例隐藏集合读取（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/core/src/domain/usage/stats-compare.ts:402', 'makeSeries 序列初始 hidden 字段（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/core/src/domain/usage/stats-compare.ts:404', 'makeSeries 按隐藏集合置序列显隐（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/StatsChart.vue:221', '图表可见序列计算（过滤 hidden）（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/StatsCompareCard.vue:89', '图例按钮 aria-pressed 显隐态（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/StatsCompareCard.vue:94', '图例按钮置灰样式（显隐态）（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:83', '页面状态 hidden 字段声明（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:101', '页面状态初始空隐藏集（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:161', '状态投影携带 hidden（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:194', '清隐藏动作空集短路（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:196', '清空隐藏集合（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:200', '剪除失效隐藏键（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:201', '隐藏集收缩回写（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:226', '切维度清空隐藏集（统计页图例显隐态（非会话 hidden 语义；统计页重构新增））'],
  ['packages/renderer/src/components/settings/usage/use-stats-page-state.ts:291', '统计页图例显隐状态机赋值（state.hidden = toggled(state.hidden, key)；图例隐藏是页面 UI 态，非会话 hidden 语义；复制动作已收进 toggled helper——286/289 随 code-simplify helper 抽取漂移合并为一条）'],
  ['packages/shared/src/protocol.ts:998', '协议 plugin headerAction 条目 hidden 字段声明（HeaderActionUpdatePayload；… 999→1008 随 workflow-next B5/G5-3 协议新增（workflowAction 动词扩展 + workflowNextList/Events 两 RPC + workflowNext:event 帧）插入漂移）：611→624 随 fix-chat-flow-order、624→642 随插件化分支合并加字段漂移、642→703 随 connection-datasync-ssot 协议新增类型漂移、703→712 随启动线 u-m0 协议 readiness/sessionsRecovery 四消息类型登记漂移、712→716 随 feat-compaction-closure ClientMessageType 加 setSmartContextAutoCompactThresholdRatio 与 session.compactBackground（含注释）漂移、716→720 随 composer-tray-protocol U1 views.update 载荷 placement/meta 处理代码上移漂移、720→738 随 provider-aggregation u-foundation 协议三路由 wire 帧插入漂移、738→845 随 ClientMessageType 运行时清单 CLIENT_MESSAGE_TYPES 插入（plugin.listVersions 路由对账门禁）漂移、845→846 随断言类型 export 修复注释行插入漂移、846→853 随 quota-call-refresh config.quotaCallRefresh 帧与 get/set RPC 条目插入漂移、853→858 随 edit-resend session.editAndResend 协议七处登记插入漂移、858→887 随 provider-instances 四 RPC wire 帧与 ClientMessageType 条目插入（864）叠 remote-link M1 RuntimeTargetSnapshot 可选字段（mode/hostInfo/linkStatus 含注释）插入漂移、887→893 随 chat-log T-a1 ClientMessageType 域加 client.ack（类型 + 注释）漂移、893→897 随 chat-log T-b1 ServerMessageType / ServerMessageMap 补 message.bind（类型 + 载荷 + 注释）与 session.logDump reply 字段漂移、897→901 随 chat-log T-b2 notice.append（ClientMessageMap 请求 + ServerMessageMap reply + ClientMessageType / ServerMessageType 清单）字段漂移、901→907 随 chat-log perf-batch body.subscribe（ClientMessageType / ClientMessageMap 请求 + ServerMessageType / ServerMessageMap reply + 清单）与 text_delta / thinking_delta 偏移锚字段注释漂移、907→921 随 feat-mobile-optimize 移动端视觉 parity 协议新增与 import 并集漂移、921→925 随并入 feat-session-manager（v13.1 E 档 session.revokeMessage/editAndResend 三处 @deprecated 注释〔V-12〕插入）漂移、925→933 随 desktop-remote-connect M2 runtime.remoteAccess 控制帧六处登记（类型/清单/映射/注释）漂移、（dev 线）933→934 随 realtime-file-refresh import FileChangedPayload 一行漂移、934→938 随 realtime-file-refresh bashtail 枝 backgroundTask.outputWatch/outputUnwatch RPC 与 backgroundTask:outputChanged 帧四处协议登记插入漂移、938→941 随并入 dev-0.13.13 双侧协议新增叠加漂移、（feat 线）933→941 随 remote-host-parity file.listDir 协议七处登记（类型/清单/映射/reply 三表 + DirListResult import，含注释）漂移、941→948 随 remote-host-parity file.readBinary / readBinaryIfChanged 协议登记漂移（file-binary import + ClientMessageType 域双条目含注释，+7）、948→956 随合并收口双侧协议段共存叠加漂移（+8）、956→955 随统计页重构删除 usage.getStats 协议六处登记（净减 1 行）漂移、955→969 随 artifacts + preview + comment 基建协议登记（ClientMessageType/ServerMessageType/ClientMessageMap/ServerMessageMap/ReplyPayloadMap 域条目与注释）漂移、969→985 随 model-tiers wave-1 session/config 档位消息协议六处登记（get/set RPC 与广播帧 + ModelTiersView 类型）插入漂移、985→999 随 dev-0.13.15 吸收双线后的同段共存再漂（comments 域与 model-tiers 域协议段同段叠加）漂移、999 并入 fix-subagent-no-chat 后行号不变、1008→999 随 workflow 域删旧（protocol 旧 workflow 消息类型删除）漂移、999→1003 随官网目录直拉 SetProviderData.models 补 userLocked/discoveredFromCatalog 声明净 +4 行漂移、1003→1006 随统一升级域 update 域协议登记（update-domain import + ClientMessageType 联合 + CLIENT_MESSAGE_TYPES 清单三处插入，+3）漂移）'],  // document.hidden（浏览器 API）
  ['packages/mobile-renderer/src/features/RunBand.vue:23', 'document.hidden（浏览器 API：页面可见性——r2-s2 T10 脉冲收敛 gate，reduced-motion 同族呈现收敛；非会话语义；22→23 随 mobile 债务 W4 openRunSettings 载荷收缩插行漂移）'],
  ['packages/mobile-renderer/src/features/RunBand.vue:25', 'document.hidden（浏览器 API：页面可见性事件同步，T10 同上；24→25 同上漂移）'],
  ['packages/ui/src/features/chat/composables/useTurnElapsed.ts:123', 'document.hidden（浏览器 API：页面可见性，计时器暂停判据）'],
  ['packages/renderer/src/boot/hidden-animation-pause.ts:46', 'document.hidden（浏览器 API：页面可见性，窗口后台化/失焦动画暂停判据；19→32 随 2026-11 [perf:animation] shouldPause 加 !document.hasFocus() 判定（失焦但可见时动画照跑，实测与风扇一致）：+13 行 = 文件头注释扩写 +10 / shouldPause 提取 +2 / 新增 blur+focus 监听 +1；32→46 随同批分支审查 S1 安装幂等改造（shouldPause/sync 提到模块作用域 + uninstall 导出）再漂 +14，同号收口）'],
  ['packages/ui/src/features/chat/composables/useProcessAggregate.ts:349', 'document.hidden（浏览器 API：页面可见性，过程卡活动计时器暂停 / 恢复补算判据；309→318 随过程卡行锚点常量块（AGG_ROW_ANCHOR/AGG_ROW_SELECTOR，import 后 +9 行）漂移、318→349 随 [ro-raf 2026-12-15] useTapeScroll 的 RO 回调 rAF 调度块（syncAfterResize/scheduleRoSync + attach 改造，+31 行）漂移，同号收口）'],
  // canvas 布局 opts.hidden（节点显隐回调）
  ['packages/renderer/src/components/canvas/CanvasGraph.vue:249', 'canvas 布局 opts.hidden（节点显隐回调注入）'],
  ['packages/renderer/src/components/canvas/canvas-display.ts:243', 'canvas 布局 opts.hidden 形参声明'],
  ['packages/renderer/src/components/canvas/canvas-display.ts:246', 'canvas 布局 opts.hidden 属性访问（computeCanvasLayout 隐藏子树布局参数）'],
  // renderer 扩展宿主桥的插件条目 hidden（帧面透传）
  // locale 键（设置页「注册但不可达」开关的字面键名；1393/1392→1394/1393 随插件化分支合并漂移；
  // 1394/1393→1399/1398 随 feat-quota-cookie-refresh 在 quota 段加 5 行漂移；
  // 1399/1398→1398/1396 随 main 合并（stepfun i18n 键 + genstats locale 编辑）漂移；
  // 1398/1396→1400/1398 随 refactor-plugin-implement 并入 dev-0.12.1 漂移；
  // 1400/1398→1405/1403 随 feat-compaction-closure smart-context 压缩设置页 i18n 键新增漂移；
  // 1405/1403→1624/1632 [HISTORICAL] 实为 import 跳过状态机漏报所致的「假绿」（对象键 `import:`
  // 在 :58 置 inImport 永不复位，此后 1600+ 行被吞）——2026-11 分支审查 data-governance MF1
  // 修状态机后露出真实行号；该两条自 1393 起从未与实况对齐过，靠漏报维持绿）
  ['packages/ui/src/locale/en-US/settings.ts:1944', 'locale 键 hidden（设置项字面键名，非会话语义；1625→1632 随 quota-call-refresh usage 节 i18n 键漂移（6 键 + 1 注释行）、1632→1746 随 remote-link M1 settings.remoteLink 词条块插入漂移、1746→1753 随裁决补丁/审查波次词条漂移、1753→1762 随 provider-instances i18n 键新增漂移、1762→1813 随 usage-ledger 深度分析键新增（43 键 + 7 注释行）、1813→1816 随 agent-dir-bridge loadPaths 词条新增（3 键）合并入 dev 漂移、1816→1823 随 provider-instances 修剪 wave 3 实例 i18n 键新增（4 键 + 3 注释行）漂移、1823→1831 随 provider-instances 修剪 wave 5 实例存储降级态定位文案键新增（4 键）漂移、1831→1838 随 independent-update 升级确认/pi 中断分档词条新增（7 键）漂移、1838→1841 随 provider-instances refix RX-06 保存进行中提示键新增（1 键 + 2 注释行）漂移、1841→1827 随 desktop-remote-connect M2 页面合并词条收口（净减 14 行）漂移、1827→1834 随 M2 M 系精调连接串/手机行词条新增（5 键 + 2 注释行）漂移、1834→1844 随 M2 局域网扫描词条新增（10 键）漂移、1844→1841 随 F11 保存勾选框废除词条收口（删 saveLabel/namePlaceholder/nameError，净减 3 行）漂移、1841→1843 随 remote-connection B-③/NF-01 词条漂移（stateUnknown 键 + 注释行，+2 行）漂移、1843→1813 随统计页重构 settings.usage 词条整段重写（旧 43 键删、新 113 键，净减 30 行）漂移、1813→1814 随统计页 overviewCost 词条新增（1 键）漂移、1814→1846 随 model-tiers wave-2 settings.menu.modelTiers 词条块插入漂移、1846→1842 随审计 B-3 设置页共用 ModelTierRow 后 4 个孤儿 locale 键删除漂移、1842→1841 随审计 N7 修复删孤儿键 thinkingTitle 漂移、1841→1848 随 provider 官网目录直拉锁定 toggle/官网新模型条目 i18n 键新增（5 键 + 2 注释行）漂移、1848→1859 随 provider 手动模型刷新行 i18n 键新增（11 键）漂移、1859→1863 随 provider 方案 A 精简删旧教学/徽章词条并新增折叠/网格词条（净 +4 行）漂移、1863→1885 随模型特征卡词条新增漂移、1886→1902 随模型特征卡回复形态/工具功能族/思考 CV 指纹词条新增（16 键）漂移、1902→1933 随合并入 dev-0.13.22 线既有 usage 词条增量（净 +31 行）对账漂移、1933→1957 随单模型特征趋势卡 i18n 键新增（24 键 + 2 注释行）漂移、1957→1944 随多引擎退役删 subagentEngine 词条块（净 -13 行）合并对账漂移）'],
  ['packages/ui/src/locale/zh-CN/settings.ts:1949', 'locale 键 hidden（设置项字面键名，非会话语义；1633→1640 随 quota-call-refresh usage 节 i18n 键漂移（6 键 + 1 注释行）、1640→1757 随 remote-link M1 词条块插入与裁决补丁/审查波次词条漂移、1757→1769 随 provider-instances i18n 键新增漂移、1769→1820 随 usage-ledger 深度分析键新增（43 键 + 7 注释行）、1820→1823 随 agent-dir-bridge loadPaths 词条新增（3 键）合并入 dev 漂移、1823→1830 随 provider-instances 修剪 wave 3 实例 i18n 键新增（4 键 + 3 注释行）漂移、1830→1836 随 provider-instances 修剪 wave 5 实例存储降级态定位文案键新增（4 键）漂移、1836→1843 随 independent-update 升级确认/pi 中断分档词条新增（7 键）漂移、1843→1846 随 provider-instances refix RX-06 保存进行中提示键新增（1 键 + 2 注释行）漂移、1846→1832 随 desktop-remote-connect M2 页面合并词条收口（remoteAccess 组并入 remoteConnection + 删重启确认/toast/安全卡等词条，净减 14 行）漂移、1832→1839 随 M2 M 系精调连接串/手机行词条新增（5 键 + 2 注释行）漂移、1839→1849 随 M2 局域网扫描词条新增（10 键）漂移、1849→1846 随 F11 保存勾选框废除词条收口（删 saveLabel/namePlaceholder/nameError，净减 3 行）漂移、1846→1848 随 remote-connection B-③/NF-01 词条漂移（stateUnknown 键 + 注释行，+2 行）漂移、1848→1818 随统计页重构 settings.usage 词条整段重写（旧 43 键删、新 113 键，净减 30 行）漂移、1818→1819 随统计页 overviewCost 词条新增（1 键）漂移、1819→1851 随 model-tiers wave-2 settings.menu.modelTiers 词条块插入漂移、1851→1847 随审计 B-3 设置页共用 ModelTierRow 后 4 个孤儿 locale 键删除漂移、1847→1846 随审计 N7 修复删孤儿键 thinkingTitle 漂移、1846→1853 随 provider 官网目录直拉锁定 toggle/官网新模型条目 i18n 键新增（5 键 + 2 注释行）漂移、1853→1864 随 provider 手动模型刷新行 i18n 键新增（11 键）漂移、1864→1868 随 provider 方案 A 精简删旧教学/徽章词条并新增折叠/网格词条（净 +4 行）漂移、1868→1890 随模型特征卡词条新增漂移、1891→1907 随模型特征卡回复形态/工具功能族/思考 CV 指纹词条新增（16 键）漂移、1907→1938 随合并入 dev-0.13.22 线既有 usage 词条增量（净 +31 行）对账漂移、1938→1962 随单模型特征趋势卡 i18n 键新增（24 键 + 2 注释行）漂移、1962→1949 随多引擎退役删 subagentEngine 词条块（净 -13 行）合并对账漂移）'],
])

// ─────────────────────────────────────────────────────────────────────────────
// 检查②：surface 读取点白名单（四形态 pattern + 清单 + 同名排除）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 四形态：属性访问 + 对象键（含可选声明形态 `surface\s*\??\s*:`——与 hidden 检查的双
 * pattern + 同名排除规格对称，设计 §3.3.8 末句；防 `surface?:` 逃过对象键形态）+ 标识符
 * （拉取缓存成员判别入口与抑制读取点经标识符命中）。
 * W4b 收编：原派生表标识符（surfaceBySessionId / isBtwSession）随该表删除，替换为
 * btw-line-membership 模块的四个出口（唯一成员判别入口——新读取点必须经它，禁另起口径）。
 */
export const SURFACE_PATTERNS = [
  /\.surface\b/,
  /\bsurface\s*\??\s*:/,
  /\bisKnownBtwLine\b/,
  /\bensureBtwLineMembership\b/,
  /\brefreshBtwLineMembership\b/,
  /\bnoteBtwLinesPulled\b/,
]

/**
 * 非会话 `surface` 同名载体（文件级排除，逐条附理由）：
 * modal-surface-registry 族的「界面 surface」（浮层/模态 id）与 canvas 渐焦 surface、
 * tailwind token、i18n 参数名——与「会话展示归属」同形不同义，不进登记清单。
 */
export const SURFACE_SAME_NAME_EXCLUDE = new Map([
  ['packages/session-core/src/facet/session-origin.ts', 'Slice A origin 读侧 legacy 事实输入类型声明（surface?: sidebar | btw；类型声明非运行时读取点，由调用方注入旧字段事实）'],
  ['packages/renderer/src/App.vue', '界面 surface id（memory-pressure-bar，modal-surface-registry 族）'],
  ['packages/renderer/src/components/extension/form/FormOverlay.vue', '界面 surface id（form-overlay）'],
  ['packages/renderer/src/components/panel/ModeDeclarationRow.vue', 'i18n 参数名 surface（toolChip 文案插值）'],
  ['packages/renderer/src/components/panel/workflow-next/WorkflowSetModelPopover.vue', '界面 surface id（popover-content，modal-surface-registry 族）'],
  ['packages/renderer/src/components/settings/SettingsModal.vue', '界面 surface id（settings-modal）'],
  ['packages/renderer/src/components/sidebar/SessionList.vue', '界面 surface id（session-delete-confirm）'],
  ['packages/renderer/src/components/sidebar/session-item/SessionItemContextMenu.vue', '界面 surface id（session-item-context-menu）'],
  ['packages/renderer/src/components/ui/AsyncErrorFallback.vue', '界面 surface id（async-error-fallback-overlay）'],
  ['packages/renderer/src/components/ui/ToastContainer.vue', '界面 surface id（toast-container）'],
  ['packages/renderer/src/composables/features/app/modal-surface-registry/registry.ts', 'modal-surface-registry 本体（界面 surface 注册表）'],
  ['packages/shared/src/tailwind-preset.ts', 'tailwind token 名 surface（设计系统 token，非会话语义）'],
  ['packages/ui/src/extension-host/CompanionBand.vue', '界面 surface id（companion-band）'],
  ['packages/ui/src/features/chat/BlockScrollBox.vue', 'canvas 渐焦 surface（fade 形态键，非会话语义）'],
  ['packages/ui/src/modal-surface-registrar.ts', '界面 surface 类型声明（ui 侧 modal-surface 族）'],
  ['packages/ui/src/overlays/SearchModal.vue', '界面 surface id（search-modal）'],
  ['packages/ui/src/primitives/dialog/DialogContent.vue', '界面 surface id（dialog-confirm）'],
  ['packages/ui/src/primitives/popover/PopoverContent.vue', '界面 surface id（popover-content）'],
  ['packages/ui/src/primitives/select/SelectContent.vue', '界面 surface id（select-content）'],
])

/**
 * buildSessionSummary 的 `surface: s.surface` 透传行（设计 §3.3.8 点名的同名列排除族：
 * IManagedSessionView → SessionSummary 的透传，非读取点）。
 */
export const SURFACE_PASSTHROUGH_EXCLUDE = new Set([
  // R2：buildSessionSummary 的 origin 缺省 fallback 读取（旧构造点兼容，origin 在场时不读）；
  // 正常写侧载体见下方 WRITE_SIDE_FILES 的 session-summary.ts 登记。
  'packages/runtime/src/services/session/session-summary.ts:53',
])

/**
 * surface 读取点登记清单（C-data-28 合并全集：I2 用途① 三处 + 用途② 抑制类）。
 * 键 = `file:line`，值 = usage 分类（词表 = nav-filter / workspace-history / suppression）。
 * 新增读取点先登记再合入；清单外命中即红。
 */
export const SURFACE_READ_POINTS = new Map([
  // 用途①：导航过滤（两处过滤点，surface === 'sidebar' 正向谓词）
  ['packages/runtime/src/services/session/session-scanner.ts:59', 'nav-filter'],
  ['packages/renderer/src/components/panel/command-popover-symbols.ts:69', 'nav-filter'],
  // 用途①：导航过滤（移动壳 NewTaskSheet 会话聚合：btw 旁路线不进项目 chip 主列表）
  ['packages/mobile-renderer/src/features/project-chips.ts:37', 'nav-filter'],
  // 用途①：工作区历史判据（读注册后记录 lifecycle.get(id).surface，不读 options）
  ['packages/runtime/src/services/session/session-lifecycle.ts:676', 'workspace-history'],
  // 用途④：寻址门拒绝（R5 裁决「btw 旁路线不能被操作」由实现强制：存在性判定与
  // status 双源查找对 surface==='btw' 判不存在；session-free-interconnect 修剪轮登记；
  // 640→768 / 944→1074 随 DR 定向复审修复波次漂移（handler 前段新增守卫 import、
  // KERNEL_NOT_FOUND_PATTERNS 收窄与尾行校验函数族）；768→780 / 1074→1086 随 DR2
  // 修复波次漂移（assertArchiveRootReadable ENOENT 二分、settle 读链注释扩写与死分支删除）；
  // 784→798 / 1090→1135 随 card-09-2 custom_message 投递改造漂移（handleSend payload 分流与
  // 送达回执改 details.deliveryId 复核，前段新增 import 与 custom 分支）
  // 798→799 / 1135→1149 随 v13.1 投递语义统一波 1 漂移（D3 注入锚改执行派发：injectInitialPrompt
  // 注释段 +1 行、handleSend persist 分型/comments +14 行；799→819 / 1149→1169 随 v13.1 E 档
  // manage 路由 + handleManage + 文档注释（+20 行）漂移；819→827 / 1169→1180 随修剪波 4
  // C02-3/C04-6 首败回执文案分型（SEND_REJECTED/QUEUED_HINT 常量块 +10、D9 catch 注释与
  // 回包单行化 +1）漂移；1180→1184 随批A E2 首败回执英文化（回执行拆单行 + 注释 +5）漂移；
  // 1184→1217 随 metrics 复杂度重构漂移（handleSend 拆 resolveSourceLabel/buildCrossSendDetails/
  // armNotifyClaim/sendDispatchFailureResult 提取，handleList 拆 listScanEntries/mergeArchiveEntries/
  // filterBySearch，提取体插入同一文件前段）；1217→672 / 827→356 随 max-lines 拆分漂移
  // （notify bridge 与 query helpers 提取至同目录独立文件）；356→365 / 672→686 随 2026-12
  // setModel 路由登记与 handleSetModel 编排（+9 / +14 行）漂移；365→366 / 686→687 随
  // fix-mobile-ask-user 并入（E 程序摘要 notify 钩子插入）漂移；366→338 / 687→659 随
  // message-domain L5 注释基线门禁剥离（头部 JSDoc 等开发期注释删除）漂移，同号收口；
  // 338→368 / 659→689 随 host-bridge invokeAction 插入（+30 行）漂移，同号收口；
  // 374→375 随 review batch 1 round 1 的 MF-1-7 sendIdempotent 接线（import 段 +1 行）漂移
  ['packages/runtime/src/transport/session-manager-handler.ts:375', 'btw-address-gate'],
  ['packages/runtime/src/transport/session-manager-handler.ts:680', 'btw-address-gate'],
  // 用途②：抑制类只读判别（W4b 收编后判别器 = session.list {surface:'btw'} 拉取缓存，
  // 入口 = btw-line-membership 模块；原 session.surfaces 派生表已按协议收缩删除）
  ['packages/renderer/src/composables/effects/useCompletionNotify.ts:59', 'suppression'],
  ['packages/renderer/src/components/panel/tray/useTrayCounts.ts:182', 'suppression'],
  ['packages/renderer/src/composables/effects/useForkNoticeEffect.ts:93', 'suppression'],
  ['packages/renderer/src/composables/effects/useForkNoticeEffect.ts:230', 'suppression'],
  ['packages/renderer/src/composables/panel/useBtwTabData.ts:193', 'suppression'],
  ['packages/renderer/src/composables/panel/useBtwTabData.ts:194', 'suppression'],
])

/**
 * surface 合法载体文件（非读取点，不进 usage 词表；文件级登记）：
 * - renderer 拉取缓存本体（btw-line-membership：session.list {surface:'btw'} → 成员
 *   判别四出口，W4b 收编后抑制类判别的唯一供数载体）；
 * - runtime 注册表写入侧（registerSession 形参/记录字段/透传、CreateOptions.surface
 *   管道、btw 直注册链、scannedToSummary 缺省、session.surfaces 广播组装）；
 * - 协议/mock/广播/查询/冷读分支的 surface 载体（§3.3.4 四处载体与 W4a/W4b 接线）。
 *
 * 取文件级而非行级：载体行随重构/并行单元编辑漂移（行级登记会把正常漂移误报成红），
 * 而「新增 surface 用法」的拦截由读取点行级清单 + 未登记文件红线两道承担——代价 =
 * 载体文件内新增的读取点不被本检查行级捕获（由登记纪律 + CR 覆盖，已在约束登记注明）。
 */
export const SURFACE_WRITE_SIDE_FILES = new Set([
  'packages/renderer/src/composables/panel/btw-line-membership.ts',
  'packages/core/src/transport/mock/index.ts',
  'packages/renderer/src/components/panel/BtwPanel.vue',
  'packages/renderer/src/composables/features/search/useSearchModalDeps.ts',
  'packages/renderer/src/composables/panel/useBtwTabData.ts',
  'packages/runtime/src/services/session/btw-service.ts',
  'packages/runtime/src/services/session/session-lifecycle.ts',
  'packages/runtime/src/services/session/session-list-query.ts',
  'packages/runtime/src/services/session/session-scanner.ts',
  // R2：active 路径 summary 投影写侧（surface / spawnSource 由 origin 单源派生）。
  'packages/runtime/src/services/session/session-summary.ts',
  'packages/runtime/src/services/session/session-state-projection.ts',
  'packages/runtime/src/transport/message-broker.ts',
  'packages/runtime/src/transport/session-message-handler.ts',
  'packages/shared/src/protocol.ts',
  // 以下 4 个文件 = 对象键 pattern 补可选声明形态（`surface\s*\??\s*:`，与 hidden 侧对称，
  // 设计 §3.3.8 末句）后实测新暴露的载体行（2026-10-24 同步修复登记；补齐前这些行使
  // 「surface 载体已被机器看住」的声称范围缺角，新增 `surface?: X` 形态可绕过登记）：
  // §3.3.4 四处载体之一：SessionSummary.surface 声明（shared/session.ts:79）
  'packages/shared/src/session.ts',
  // §3.3.4 四处载体之二：IManagedSessionView.surface 声明（types.ts:139）
  'packages/runtime/src/services/session/types.ts',
  // session.list facade 形参（session-service.ts:1022）+ initializeManagedSession 的
  // surface 形参（:1533，btw 直注册链签名透传——§3.3.4 点名三处签名之一）
  'packages/runtime/src/services/session/session-service.ts',
  // renderer 侧 session.list 端口形参（domains/session.ts:68，查询侧过滤参数载体）
  'packages/core/src/transport/api/domains/session.ts',
  // ISessionService.listSessions 查询形参声明（interfaces.ts:413）：session.list 通用
  // 查询（W4b，设计 §3.3.1）的接口侧 facade 签名——`surface?: SessionSurface` 是查询
  // 过滤参数的类型声明，与 session-service.ts:1022 listSessions facade 形参、core
  // domains/session.ts:68 端口形参同族载体；类型声明不是运行时读取点（不进 usage
  // 三值词表），按载体文件级登记
  'packages/runtime/src/interfaces.ts',
])

// ─────────────────────────────────────────────────────────────────────────────
// 扫描与判定
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 收集 scope 内全部源码行的模式命中：`{ file, line, text, pattern }[]`
 * （file 为相对 rootDir 的 POSIX 风格路径；注释行已剥、不计命中）。
 * roots 可注入（runCheck 先做 scope 非空校验，避免同一棵树扫两遍 scanRoots）。
 */
export function collectHits(rootDir = REPO_ROOT, roots = scanRoots(rootDir)) {
  const hits = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (!SOURCE_FILE.test(entry.name)) continue
      if (TEST_FILE.test(entry.name)) continue
      const rel = path.relative(rootDir, abs).split(path.sep).join('/')
      let text
      try {
        text = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      let inImport = false
      codeLines(text).forEach((line, idx) => {
        // import / export...from 行是声明不是用法（标识符形态的 isKnownBtwLine 等会命中
        // import 行）——跳过；多行 import 以 from 子句结束为界。
        // [HISTORICAL] 2026-11 分支审查 data-governance MF1：原 `/^\s*import\b/` 同时命中
        // 三类非 import 声明形态并置 inImport=true 且永不复位（复位条件只有 `from '`）：
        // (a) 对象键 `import: 'Import font'`（\b 在 t→: 处成立）；(b) 副作用 import `import './x.css'`；
        // (c) 动态 import `import(x)`。此后该文件剩余行全部被吞——实测 7 个文件自该点起
        // 整段漏扫仍报绿（含本检查自己登记的两条 locale 行）。现置位前排除三类形态：
        // 它们均无跨行块，按普通代码行继续走 pattern 匹配。
        if (inImport) {
          if (/\bfrom\s+['"]/.test(line)) inImport = false
          return
        }
        if (IMPORT_DECL.test(line) && !NOT_IMPORT_BLOCK.test(line)) {
          if (!/\bfrom\s+['"]/.test(line)) inImport = true
          return
        }
        if (/^\s*export\s+(\*|\{)[^]*\bfrom\s+['"]/.test(line)) return
        for (const [kind, patterns] of [['hidden', HIDDEN_PATTERNS], ['surface', SURFACE_PATTERNS]]) {
          if (patterns.some((p) => p.test(line))) {
            hits.push({ kind, file: rel, line: idx + 1, text: line.trim() })
          }
        }
      })
    }
  }
  for (const root of roots) walk(root)
  return hits
}

/**
 * 判定（纯函数）：返回违规清单 `{ kind, file, line, text, reason }[]`。
 * - hidden：命中 ⊆ HIDDEN_ALLOWLIST；
 * - surface：命中 ⊆ SAME_NAME_EXCLUDE（文件级）∪ PASSTHROUGH_EXCLUDE ∪
 *   READ_POINTS ∪ WRITE_SIDE。
 */
export function findViolations(hits, { stale = false } = {}) {
  const hitKeys = new Set(hits.map((h) => `${h.file}:${h.line}`))
  // 按命中序逐条判定（违规清单保持文件行序，报告与既有单测依赖该序）
  const judged = hits.map((h) => (h.kind === 'hidden' ? judgeHidden(h) : judgeSurface(h)))
  return [...judged.flat(), ...(stale ? staleAllowlistEntries(hitKeys) : [])]
}

/** hidden 命中判定：命中 ⊆ HIDDEN_ALLOWLIST。 */
function judgeHidden(hit) {
  return HIDDEN_ALLOWLIST.has(`${hit.file}:${hit.line}`)
    ? []
    : [{ ...hit, reason: '会话 hidden 同名名列未登记（ALLOWLIST 之外即红；非会话同名命中须附理由登记）' }]
}

/** surface 命中判定：命中 ⊆ SAME_NAME_EXCLUDE（文件级）∪ PASSTHROUGH_EXCLUDE ∪ READ_POINTS ∪ WRITE_SIDE。 */
function judgeSurface(hit) {
  const key = `${hit.file}:${hit.line}`
  const registered = SURFACE_SAME_NAME_EXCLUDE.has(hit.file)
    || SURFACE_PASSTHROUGH_EXCLUDE.has(key)
    || SURFACE_READ_POINTS.has(key)
    || SURFACE_WRITE_SIDE_FILES.has(hit.file)
  return registered
    ? []
    : [{ ...hit, reason: 'surface 命中未登记（读取点须带 usage 登记进 READ_POINTS，写入侧载体登记进 WRITE_SIDE，同名载体登记进 SAME_NAME_EXCLUDE）' }]
}

/**
 * [HISTORICAL] 2026-11 分支审查 data-governance MF1 修法③：登记条目「从未命中」即红。
 * ALLOWLIST 的行号登记只有在与实况对齐时才有意义；行号漂移后条目成为死登记，而原判定
 * 只查「命中是否登记」不查「登记是否命中」——两条 locale 登记行偏离实况 219/229 行仍长期
 * 报绿（叠加 import 跳过漏报，双重假绿）。死登记的红是行号漂移的唯一结构性消解手段。
 * 仅真实仓 CLI 跑启用（stale=true）：selftest 的样本树不含真实登记文件，启用则 20 条全红。
 */
function staleAllowlistEntries(hitKeys) {
  return [...HIDDEN_ALLOWLIST.keys()]
    .filter((key) => !hitKeys.has(key))
    .map((key) => ({
      kind: 'hidden',
      file: key.slice(0, key.lastIndexOf(':')),
      line: Number(key.slice(key.lastIndexOf(':') + 1)),
      text: '（无命中）',
      reason: 'ALLOWLIST 死登记：登记行号处无 hidden 命中（行号漂移或命中已删——改行号或删条目；登记文件不存在亦同）',
    }))
}

/** 全仓扫描 + 判定（CLI 主流程）。 */
export function runCheck(rootDir = REPO_ROOT, opts = {}) {
  const roots = scanRoots(rootDir)
  if (roots.length === 0) {
    throw new Error(`scope 为空：${path.join(rootDir, 'packages')} 下没有可扫的 src 目录——拒绝出绿（fail-closed，设计 §3.3.8）`)
  }
  const hits = collectHits(rootDir, roots)
  const violations = findViolations(hits, opts)
  const hiddenHits = hits.filter((h) => h.kind === 'hidden').length
  const surfaceHits = hits.filter((h) => h.kind === 'surface').length
  return { hits, violations, hiddenHits, surfaceHits, roots }
}

function report(rootDir) {
  const { violations, hiddenHits, surfaceHits } = runCheck(rootDir, { stale: true })
  console.log(`[hidden-surface] scope=packages/<任意包>/src：hidden 命中 ${hiddenHits} 处（ALLOWLIST ${HIDDEN_ALLOWLIST.size} 条）/ surface 命中 ${surfaceHits} 处（读取点 ${SURFACE_READ_POINTS.size} 条 + 载体文件 ${SURFACE_WRITE_SIDE_FILES.size} 个）`)
  if (violations.length === 0) {
    console.log('[hidden-surface] OK：全部命中均在登记清单内')
    return 0
  }
  console.error(`[FAIL] hidden/surface 清单外命中 ${violations.length} 处（先审阅语义，非会话同名附理由登记进 ALLOWLIST/SAME_NAME_EXCLUDE，会话读取点带 usage 登记进 READ_POINTS）：`)
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  [${v.kind}]  ${v.text}`)
    console.error(`      → ${v.reason}`)
  }
  return 3
}

// ─────────────────────────────────────────────────────────────────────────────
// 自测：样本树上跑出预期红/绿（fixture 树 = tmpdir 内最小 packages/<pkg>/src 形态）
// ─────────────────────────────────────────────────────────────────────────────

function makeSampleTree(root) {
  const write = (rel, content) => {
    const abs = path.join(root, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  write('packages/demo/src/clean.ts', [
    '// 绿样本：与 hidden / surface 各形态均不沾边的普通代码',
    'export const keep = (n: number) => n + 1',
    "export const label = 'sidebar'",
  ].join('\n'))
  write('packages/demo/src/commented.ts', [
    '/**',
    ' * hidden: true  （注释内，不计命中）',
    ' */',
    '// surface: btw  （行注释，不计命中）',
    '<!-- surface: btw （Vue 模板注释，不计命中）-->',
    'export const ok = 1',
  ].join('\n'))
  write('packages/demo/src/__tests__/ignored.ts', 'export const hidden: boolean = true\n')
  write('packages/demo/src/ignored.test.ts', 'export const hidden: boolean = true\n')
  // 红样本①：会话 hidden 未登记（对象键 + 属性访问 + 可选声明三形态各一）
  write('packages/demo/src/red-hidden.ts', [
    'export const a = { hidden: true }',
    'export const b = (s: { hidden?: boolean }) => s.hidden === true',
    'export const c = (o: { hidden?: boolean }) => o.hidden',
  ].join('\n'))
  // 红样本②：surface 未登记读取点（四形态各一：属性访问 / 对象键 / 对象键可选声明 / 标识符）
  write('packages/demo/src/red-surface.ts', [
    'export const d = (s: { surface?: string }) => s.surface === 1',
    "export const e = { surface: 'btw' }",
    'export const f = isKnownBtwLine',
    'export const g = (s: { surface?: string }) => 1',
  ].join('\n'))
  // 红样本③：ALLOWLIST 同行号漂移（登记行写错 → 命中落清单外）
  write('packages/demo/src/red-drift.ts', 'export const g = { hidden: true }\n')
  // 红样本④：字符串字面量内的注释起始形态不得截断该行（'https://' 的 // 与 '/*' 的块注释态）
  write('packages/demo/src/red-string.ts', [
    "export const u = link('https://x', { surface: 'btw' })",
    'export const v = f("/*", { hidden: true })',
  ].join('\n'))
  // 红样本⑤（2026-11 MF1）：三类非跨行 import 形态之后的行不得被吞——对象键 `import:` /
  // 副作用 import / 动态 import( 曾把 inImport 置 true 且永不复位，此后整文件漏扫仍报绿
  write('packages/demo/src/red-import-leak.ts', [
    "import './style.css'",
    'export const cfg = {',
    "  import: 'Import font',",
    '  hidden: true,', // 第 4 行：须命中
    '}',
    'const m = await import("./m.ts")',
    'export const w = { surface: "btw" }', // 第 7 行：须命中
    'export const z = (o) => o.hidden', // 第 8 行：须命中
  ].join('\n'))
  return root
}

function selftest() {
  const root = mkdtempSync(path.join(tmpdir(), 'hidden-surface-selftest-'))
  try {
    makeSampleTree(root)
    const { violations } = runCheck(root)
    const at = (file) => violations.filter((v) => v.file === file).map((v) => `${v.file}:${v.line}`)
    const expectRed = (file, lines, label) => {
      const got = at(file).sort()
      const want = lines.map((l) => `${file}:${l}`).sort()
      const ok = got.length === want.length && got.every((g, i) => g === want[i])
      console.log(`${ok ? '[selftest OK]' : '[selftest FAIL]'} ${label}：期望红 ${want.join(', ')}；实际红 ${got.join(', ') || '（无）'}`)
      return ok
    }
    const expectGreen = (file, label) => {
      const got = at(file)
      const ok = got.length === 0
      console.log(`${ok ? '[selftest OK]' : '[selftest FAIL]'} ${label}：期望绿；实际红 ${got.join(', ') || '（无）'}`)
      return ok
    }
    const results = [
      expectRed('packages/demo/src/red-hidden.ts', [1, 2, 3], 'hidden 三形态未登记命中即红'),
      expectRed('packages/demo/src/red-surface.ts', [1, 2, 3, 4], 'surface 四形态未登记命中即红'),
      expectRed('packages/demo/src/red-drift.ts', [1], 'ALLOWLIST 行号漂移命中即红'),
      expectRed('packages/demo/src/red-string.ts', [1, 2], '字符串字面量内注释形态（https:// 的 // 与 /* 块注释态）不截断该行、后续命中即红'),
      expectRed('packages/demo/src/red-import-leak.ts', [4, 7, 8], '非跨行 import 形态（对象键 import: / import \'./x\' / import(...) 不置 inImport，其后命中即红'),
      expectGreen('packages/demo/src/clean.ts', '合法用法不红'),
      expectGreen('packages/demo/src/commented.ts', '注释行（块/行/Vue 模板）不计命中'),
      expectGreen('packages/demo/src/__tests__/ignored.ts', '__tests__ 目录排除'),
      expectGreen('packages/demo/src/ignored.test.ts', '*.test.* 文件排除'),
    ]
    // 登记后转绿：把样本行登记进 ALLOWLIST 语义（改 fixture 行号到登记处不可行——
    // 以「清单命中即绿」验证判定函数本身）
    // 取真实清单的既有键（ALLOWLIST / READ_POINTS / WRITE_SIDE / SAME_NAME_EXCLUDE /
    // PASSTHROUGH_EXCLUDE 各一）验证「登记即绿」
    const hiddenKey = [...HIDDEN_ALLOWLIST.keys()][0]
    const readPointKey = [...SURFACE_READ_POINTS.keys()][0]
    const writeSideFile = [...SURFACE_WRITE_SIDE_FILES][0]
    const sameNameFile = [...SURFACE_SAME_NAME_EXCLUDE.keys()][0]
    const passthroughKey = [...SURFACE_PASSTHROUGH_EXCLUDE][0]
    const fakeHits = [
      { kind: 'hidden', file: hiddenKey.split(':').slice(0, -1).join(':'), line: Number(hiddenKey.split(':').at(-1)), text: 'hidden: true' },
      { kind: 'surface', file: readPointKey.split(':').slice(0, -1).join(':'), line: Number(readPointKey.split(':').at(-1)), text: '.surface === 1' },
      { kind: 'surface', file: writeSideFile, line: 1, text: "surface: 'btw'" },
      { kind: 'surface', file: sameNameFile, line: 1, text: "surface: 'x'" },
      { kind: 'surface', file: passthroughKey.split(':').slice(0, -1).join(':'), line: Number(passthroughKey.split(':').at(-1)), text: 'surface: s.surface' },
    ]
    const afterRegister = findViolations(fakeHits)
    const registerOk = afterRegister.length === 0
    console.log(`${registerOk ? '[selftest OK]' : '[selftest FAIL]'} 清单内命中（ALLOWLIST / SAME_NAME_EXCLUDE / PASSTHROUGH_EXCLUDE）不红：${registerOk ? '符合预期' : JSON.stringify(afterRegister)}`)
    results.push(registerOk)
    // 死登记即红（2026-11 MF1 修法③，仅 stale=true 启用）：只喂 1 条命中 → 其余 ALLOWLIST 条目
    // 全部「从未命中」应红；stale=false 时同样的命中集应绿（不改变 selftest 其余用例的语义）
    const oneHit = [fakeHits[0]]
    const staleOff = findViolations(oneHit)
    const staleOn = findViolations(oneHit, { stale: true })
    const staleWant = HIDDEN_ALLOWLIST.size - 1
    const staleOk = staleOff.length === 0 && staleOn.length === staleWant && staleOn.every((v) => v.reason.startsWith('ALLOWLIST 死登记'))
    console.log(`${staleOk ? '[selftest OK]' : '[selftest FAIL]'} ALLOWLIST 死登记即红（stale=true）：期望红 ${staleWant}（stale=false 同集绿）；实际 stale=true 红 ${staleOn.length} / stale=false 红 ${staleOff.length}`)
    results.push(staleOk)
    const pass = results.every(Boolean)
    console.log(pass ? '[selftest] 全部通过（样本树红/绿符合预期）' : '[selftest] 存在失败项')
    return pass ? 0 : 3
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function main() {
  if (process.argv.includes('--selftest')) {
    process.exit(selftest())
  }
  if (!statSync(REPO_ROOT).isDirectory()) {
    console.error(`[hidden-surface] 仓库根不存在: ${REPO_ROOT}`)
    process.exit(1)
  }
  try {
    process.exit(report(REPO_ROOT))
  } catch (e) {
    // scope 缺失 / scope 为空等 fail-closed 路径（scanRoots 上抛的结构化错误）：
    // 不得以「零命中零违规」形态出绿，转退出码 1 并打印原因
    console.error(`[hidden-surface] 脚本自身异常：${e.message}`)
    process.exit(1)
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main()
}
