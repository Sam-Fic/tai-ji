/**
 * transport 合并目标 part 1/7（gated 真实进程层 / 真实 IO；源：src/__tests__/wiring-bundle.test.ts 的
 * mutation-reply-contract 节 + test/domains-bundle.test.ts 的 server-error-envelope 节）。
 *
 * 机械合并产物（P5 落盘，bucket B58 part 1）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（src/__tests__/ 与 test/ → src/transport/__tests__/）。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import type { ClientMessage, ReplyPayloadMap, ServerMessageMap } from '@taiji/shared'
import type { IConfigService, IModelService, ISessionService } from '../../interfaces.js'
import type { IModelConnectionTester } from '../../services/ports/model-connection-tester.js'
import type { IProviderCredentialResolver } from '../../services/ports/provider-credential-resolver.js'
import type { SkillRegistry } from '../../services/skill-registry.js'
import { ConnectionManager } from '../connection-manager.js'
import { RuntimeServer } from '../server.js'

// ======================================================================
// ← src/__tests__/mutation-reply-contract.test.ts（helper）
// ======================================================================

/**
 * 本测试文件位于 <runtime>/src/transport/__tests__/。fileURLToPath 返回文件路径（首个 '..' 消掉
 * 文件名一段），五个 '..' 到 packages/，protocol.ts = <workspace>/packages/shared/src/protocol.ts。
 */
const PROTOCOL_TS = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..', 'shared', 'src', 'protocol.ts')


// codemode 域形状 SSOT（protocol.ts 头部登记约定：payload/reply 形状在 ./codemode）
const CODEMODE_DOMAIN_SOURCE = readFileSync(resolve(PROTOCOL_TS, '..', 'codemode.ts'), 'utf8')


// mcp 域形状 SSOT（protocol.ts 头部登记约定：mcp 域 payload/reply 形状在 ./mcp——清单变更
// 无 server→client 广播帧（reply 经 :result 帧承载、payload 直引 ./mcp 具名类型）；唯一广播 =
// 连接测试终态 mcp:testResult，probe 完成侧推送帧，不在 mutation 登记范围）
const MCP_DOMAIN_SOURCE = readFileSync(resolve(PROTOCOL_TS, '..', 'mcp.ts'), 'utf8')


// aggregation 域形状 SSOT（模型路由域 payload/reply 形状 SSOT 在 extension-protocol 包的
// aggregation 契约根——saveRoute/deleteRoute 的 reply 直引 AggregationRouteSaved/Deleted 具名
// 类型，本文件仅登记命令对；具名查找链须覆盖该域文件，否则 extractReplyShape 取不到声明体。
// 契约根在 packages/extension-protocol/src/，与 PROTOCOL_TS 所在的 shared/src 不同包不同目录，
// 路径从测试文件位独立解析，不走 PROTOCOL_TS 同级拼接）
const AGGREGATION_DOMAIN_SOURCE = readFileSync(
  resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..', 'extension-protocol', 'src', 'aggregation.ts'),
  'utf8',
)


// ── 登记清单（SSOT：新增 mutation 必须在此登记，漏登记测试即红）──────────────

type MutationBranch = 'transformable' | 'verbatim' | 'non-mutation'


type MutationContract = 'effective-value' | 'echo-value' | 'ack-exempt' | 'excluded'


interface MutationRegistryEntry {  // oe-exempt:20261027:test:
  /** ClientMessageType 中的 RPC type */
  type: string
  /** ADR-0065 归类：transformable = 分支一（后端可变换）/ verbatim = 分支二（原样存储）/ non-mutation = 非配置状态 mutation */
  branch: MutationBranch
  /** reply 契约形态（effective-value/echo-value/ack-exempt/excluded 的组合约束见「条目字段完整性」用例） */
  contract: MutationContract
  /** effective-value/echo-value 必填：ReplyPayloadMap 引用的 ServerMessageMap reply key */
  replyKey?: string
  /** effective-value/echo-value 必填：reply 形状中的生效值/回显字段名（断言必需不 optional） */
  effectiveFields?: readonly string[]
  /** ack-exempt/excluded 必填：豁免/排除理由（与 ADR-0065 豁免清单条目对应） */
  rationale?: string
}


/**
 * mutation RPC 登记清单（ADR-0065「三、mutation 清单与豁免登记」的机器镜像）。
 * 归类依据的 runtime handler 行为均已实读核实，锚点见 ADR 表格。
 */
const MUTATION_RPC_REGISTRY: readonly MutationRegistryEntry[] = [
  // ── 分支一：后端可变换请求值（pi 钳制/pattern 换模），reply 生效值必需 ──
  {
    type: 'model.switch',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'model.switched',
    effectiveFields: ['provider', 'modelId'],
  },
  {
    type: 'session.setThinkingLevel',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'session.thinkingLevelSet',
    effectiveFields: ['level'],
  },
  {
    // session.removeAttachment（mobile 债务 W2）：壳层移除附件 → runtime 删 attachments 文件。
    // 裁决语义非状态 mutation：removed:false 是裁决不是错误（sidecar 引用/不存在/unverifiable
    // 三种拒删原因照常 reply 'session.removeAttachment:result'；抛错仅校验/trash 失败走
    // sendError）。无 store 写入模式（删除是文件系统事实），排除于 mutation 生效值契约族。
    type: 'session.removeAttachment',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '文件删除裁决（removed:false 为合法答复），无前端 store 生效值写入模式',
  },
  {
    // 后端变换点 = 去重保序（Set 插入序，model-message-handler handleConfigSetScopedModels），
    // 请求数组 ≠ 生效数组；reply 携带去重后生效值。wire reply 'config.scopedModels' 无具名
    // ServerMessageMap 条目，ReplyPayloadMap 登记为内联形状（extractReplyShape 内联回退分支）。
    type: 'config.setScopedModels',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'config.scopedModels',
    effectiveFields: ['scopedModels'],
  },
  {
    // subagent.setModel：chat 域按 kind 分两型（reply 'subagent.modelSet' →
    // SubagentSetModelReply 判别联合）。后端可变换请求值：引擎命令成功且回读到手的
    // effective 型才携带生效模型 ref + 生效 thinking 档位；recorded 记账型（无活进程）
    // 不回读、生效值由下次执行推导，消费侧禁乐观写请求值。生效值断言锚 effective 分支
    //（extractReplyShape 穿透具名引用联合展开后命中字段层）。
    type: 'subagent.setModel',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'subagent.modelSet',
    effectiveFields: ['effectiveModel', 'effectiveThinkingLevel'],
  },
  // ── 分支二：后端原样存储，reply 携带回显字段（echo-value）──
  {
    type: 'preset.create',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'preset.create',
    effectiveFields: ['preset'],
  },
  {
    type: 'preset.update',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'preset.update',
    effectiveFields: ['preset'],
  },
  {
    type: 'session.setSubagentDefaultEngine',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'session.subagentDefaultEngineSet',
    effectiveFields: ['engineId'],
  },
  {
    // per-engine 默认模型偏好写入（config.json
    // engineDefaults 键）。原样存储（写入校验只拒绝非法 ref，不变换合法值）；
    // reply 回显 engineId/modelRef——setSubagentDefaultEngine 同款先例。
    type: 'session.setSubagentEngineDefaultModel',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'session.subagentEngineDefaultModelSet',
    effectiveFields: ['engineId', 'modelRef'],
  },
  // ── 分支二（config 域）：偏好组 setter——set 原值落盘 + reply 读回生效值，全部亲读核实：
  // config-preferences / smart-context-config / rename-config / system-prompt-terminal /
  // retry-config 各 message handler；renameMode/retry 等的非法值归一在 helper 层拒绝或归一，
  // reply 读回的即生效值（echo 权威覆盖语义承载）。──
  {
    type: 'config.setTerminalConfig',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.terminalConfig',
    effectiveFields: ['config'],
  },
  {
    // quota-call-refresh §G4：调用计数刷新阈值 set——threshold 越界在 helper 层拒写
    // 不落盘（非法值不产生持久状态），合法值原样落 quota-call-refresh.json；reply /
    // 广播读回落盘终态，config 即生效值（renderer monitor 每次计数事件现读）。
    type: 'config.setQuotaCallRefresh',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.quotaCallRefresh',
    effectiveFields: ['config'],
  },
  {
    // llm-network-proxy：set 校验失败走错误信封不落盘；成功写入 RMW——写侧 dedupeHostList
    // 归一化去重是确定性变换（请求值 ≠ 落盘终态），归分支一；reply/broadcast 读回落盘终态
    // （getNetworkProxyConfig()），config 即生效值（消费侧禁乐观写请求值）。
    type: 'config.setNetworkProxy',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'config.networkProxy',
    effectiveFields: ['config'],
  },
  {
    // llm-network-proxy：reset 追加重置水位行后 reply 清零后统计（读聚合 all 档），
    // 消费侧直接刷新视图——stats 非配置副本而是读侧投影，echo 即清零生效值。
    type: 'config.resetNetworkProxyStats',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.networkProxyStats',
    effectiveFields: ['stats'],
  },
  {
    type: 'config.setRetryConfig',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.retryConfig',
    effectiveFields: ['config'],
  },
  {
    // 重试规则域（subagent-observability §3.3.12）：set 校验失败走错误信封不落盘；成功写
    // ext-config（写侧 source 归一 custom + effectiveRules 合并持久段重算，确定性变换）——
    // 归分支一；reply/broadcast 读回服务端组装视图（getBuiltinRetryRules + customRules 读回），
    // customRules 即生效值（消费侧以服务端终态校准，network-proxy 同款）。
    type: 'config.setRetryRules',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'config.retryRules',
    effectiveFields: ['customRules'],
  },
  {
    // codemode 开关写（codemode 设计 D1/A1/D2）：后端按 D2 语义表规范化落盘（幂等不动 /
    // 负条目占位），reply ok 分支 enabled = 写后落盘终态（生效值）；ok:false 为损坏拒入
    // 信封（error+corruption，A1 写点拒入），错误态不走 effectiveFields
    type: 'config.setCodemodeEnabled',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'config.codemodeSetEnabled',
    effectiveFields: ['enabled'],
  },
  // ── 分支二 + 一（mcp 域）：mcp.json 条目 mutation（pi-mcp-management 设计 D4/D7/S6）。
  // 三条共用 McpMutationResult 判别联合 reply（:result 帧承载）：ok 分支 entry = 服务端
  // 落盘终态条目（renderer 以服务端终态校准清单）；ok:false 为拒入信封（error 含
  // 「错误 → 原因 → 修复动作」结构文案 + corruption 仅损坏拒入携带），错误态不走
  // effectiveFields（config.setCodemodeEnabled 同款信封语义）。清单变更无广播帧——§3.1
  // 打开时拉取一次 + D8 快照语义（ADR-0097 拉为主），变更可见性由 reply 终态校准承担
  //（唯一广播 = 连接测试终态 mcp:testResult，非 mutation）。──
  {
    // mcp.add（D4）：校验通过原样写入（fail-fast 拒入不走变换，分支二），reply entry =
    // 写后落盘终态条目（echo 回显）。
    type: 'mcp.add',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'mcp.add:result',
    effectiveFields: ['entry'],
  },
  {
    // mcp.update（D7 编辑写回契约）：请求 entry 经合并变换后落盘——表单外键原样保留 +
    // 清空即删键 + type 键剥离 + 切换传输类型键级清理，请求值 ≠ 落盘终态（分支一），
    // reply entry = 合并后落盘终态（生效值）。
    type: 'mcp.update',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'mcp.update:result',
    effectiveFields: ['entry'],
  },
  {
    // mcp.setEnabled（§3.1 启停最小语义）：store 锁内仅翻转 enabled 键——请求布尔值映射
    // 为落盘形态（false 落 enabled:false 键 / true 删键，缺省启用），请求值 ≠ 落盘终态
    //（分支一）；reply entry = 写后落盘终态条目（生效值）。专用操作不带清单派生视图回写，
    // D2 丢失窗口保持锁内亚秒级（pi-mcp-store setMcpServerEnabled）。
    type: 'mcp.setEnabled',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'mcp.setEnabled:result',
    effectiveFields: ['entry'],
  },
  {
    // mcp.remove：删除语义（分支二），reply entry = 被删条目的删除前落盘值（回显
    // 「删掉的是这个」；renderer 按 ok 分支从清单移除该 name，不渲染 entry 本体）。
    type: 'mcp.remove',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'mcp.remove:result',
    effectiveFields: ['entry'],
  },
  {
    type: 'config.setSystemPrompt',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.systemPrompt',
    effectiveFields: ['config'],
  },
  {
    type: 'config.setWorktreeRootDir',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.worktreeRootDir',
    effectiveFields: ['dir'],
  },
  {
    type: 'config.setSetupScript',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.setupScript',
    effectiveFields: ['script'],
  },
  {
    type: 'config.setBareSetupScript',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.bareSetupScript',
    effectiveFields: ['script'],
  },
  {
    type: 'config.setTimeout',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.worktreeTimeout',
    effectiveFields: ['timeout'],
  },
  {
    type: 'config.setDefaultBaseBranch',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.defaultBaseBranch',
    effectiveFields: ['baseBranch'],
  },
  {
    type: 'config.setAutoRenameEnabled',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.autoRenameEnabled',
    effectiveFields: ['enabled'],
  },
  {
    type: 'config.setRenameModel',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.renameModel',
    effectiveFields: ['model'],
  },
  {
    type: 'config.setRenameMode',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.renameMode',
    effectiveFields: ['mode'],
  },
  {
    // rename-prompt-config：style 非法归一 slug / instruction 超长截断（helper 层），reply 读回归一生效值
    type: 'config.setRenamePrompt',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.renamePrompt',
    effectiveFields: ['style', 'instruction'],
  },
  {
    // rename-prompt-config：正整数归一（非法回默认 50），reply 读回生效值
    type: 'config.setRenameMaxLength',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.renameMaxLength',
    effectiveFields: ['maxLength'],
  },
  {
    type: 'config.setSmartContextEnabled',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.smartContextEnabled',
    effectiveFields: ['enabled'],
  },
  {
    type: 'config.setSmartContextCompactModel',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.smartContextCompactModel',
    effectiveFields: ['model'],
  },
  {
    type: 'config.setSmartContextThresholds',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.smartContextThresholds',
    effectiveFields: ['thresholds'],
  },
  {
    type: 'config.setSmartContextExcludedModels',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.smartContextExcludedModels',
    effectiveFields: ['models'],
  },
  {
    // C3 独立压缩设置页：触发线 setter——原样落盘（非有限数归默认 / 越界钳制在 helper 层，
    // 与 renameMaxLength 同款归一位置），reply 读回钳制后生效值
    type: 'config.setSmartContextAutoCompactThresholdRatio',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.smartContextAutoCompactThresholdRatio',
    effectiveFields: ['ratio'],
  },
  {
    // provider CRUD 的 set 通道：set 原值落盘 + reply 回显 providerId + broadcastProviderList
    // 全量广播（provider-message-handler handleSetProvider）。quotaAutoEnabled（optional，仅新建
    // 分支携带）供 renderer toast（provider-edit-form save 消费 → ProviderPage
    // notifyQuotaAutoEnabled），非回显字段不登记；不做乐观写回退（权威覆盖由广播承担）。
    type: 'config.setProvider',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'config.providerUpdated',
    effectiveFields: ['providerId'],
  },
  // ── 分支二（workspace 域）：最近工作区列表 mutation——两条共用 reply
  // 'workspace.recentList' { records , degraded? }，写入 recent-workspaces.json 后回读
  // list() 终态列表，前端据 reply 直接更新 store（workspace-message-handler 一次往返
  // 热更新，无 reload 时序竞争）。degraded 是降级信封标记（入参非法 / 超 pin 上限拒绝），
  // optional 不入 effectiveFields（同 mcp ok:false 错误信封先例）。──
  {
    // record：使用记账写（lastUsedAt/label 刷新 + LRU 淘汰），请求 cwd 原样存储（分支二），
    // reply records = 写入 + 淘汰后的落盘终态列表。
    type: 'workspace.record',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'workspace.recentList',
    effectiveFields: ['records'],
  },
  {
    // setPinned：pin/unpin 原样写 pinned 键（INV-6）；超 MAX_PINNED 拒绝（service 层
    // 返回 false）→ 列表不变 + degraded 标记，拒绝可见性由 reply 终态列表承担（无变换面）。
    type: 'workspace.setPinned',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'workspace.recentList',
    effectiveFields: ['records'],
  },
  // ── 分支一（project 域）：project 列表写通道命令四件套（connection-datasync-ssot §6.6）。
  // 四命令共用 ProjectCommandReply（protocol.ts 具名形状：state 完整新状态整表 + revision
  // 新值，均必需），reply type 与 request 同名、ReplyPayloadMap 引用 ServerMessageMap 同名
  // 条目（preset.create 同款 payload 消费型同名模式）。后端可变换请求值：id 由 runtime
  // 生成 / name trim 落盘 / activeProjectId 锚定回落 / INV-4 归一化修复随命令落盘
  //（project-store createProject/renameProject/removeProject/setActiveProject →
  // ensureInvariants + commitCommand），请求值 ≠ 生效状态——renderer 缓存视图禁乐观写，
  // 回执整表提交；拒绝（revision 失配/语义校验失败）走统一 error envelope，renderer 保持
  // 命令前状态，错误态不走 effectiveFields（信封语义同 mcp ok:false）。──
  {
    // create：id 运行时生成（proj-<ts>-<seq>）+ trim 后名称 + 新建即设活跃——生效 id
    // 与名称仅回执可知。
    type: 'project.createProject',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'project.createProject',
    effectiveFields: ['state', 'revision'],
  },
  {
    // rename：trim 后名称生效；nameless 默认项目拒绝（error envelope，不落盘）。
    type: 'project.renameProject',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'project.renameProject',
    effectiveFields: ['state', 'revision'],
  },
  {
    // remove：删除的是活跃项时 activeProjectId 锚定回落默认项目（INV-4 回退链），
    // 生效 active 仅回执可知。
    type: 'project.removeProject',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'project.removeProject',
    effectiveFields: ['state', 'revision'],
  },
  {
    // setActive：锚定切换不更新 lastUsedAt（R6.2 顺序稳定不置顶），回执整表 + revision
    // 新值校准缓存视图。
    type: 'project.setActiveProject',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'project.setActiveProject',
    effectiveFields: ['state', 'revision'],
  },
  // ── 分支二（aggregation 域）：模型路由页 routes 写通道（provider-aggregation U9）。
  // 两条 reply 形状 SSOT 在 extension-protocol 的 aggregation 契约根（AggregationRouteSaved/
  // Deleted 具名类型，经 AGGREGATION_DOMAIN_SOURCE 进具名查找链）。saveRoute 校验失败走错误信封不落盘
  //（AggregationErrorCode 词表 code），成功 upsert 原样存储（校验纯拒绝不变换，路由值无
  // 变换点），reply route = 保存的路由回显；memberIssues 是悬空端点标记（读取侧派生提示，
  // workspace degraded 同款不入契约）。deleteRoute 删除语义 + scopedModels 精确清理（跨
  // 权威编排），reply scopedModels = 清理后服务端终态全量（清理失败回退删除前原值，残留
  // 孤儿由读取侧「失效引用」标记兜住），renderer join 视图副本以回执校准、禁乐观写。
  // 变更可见性由成功后的 aggregation.routeView 全量广播承担（多窗口同步，getRouteView
  // 拉取收敛）。──
  {
    // saveRoute：路由值原样落盘（分支二），reply route = 保存的路由回显（echo）。
    type: 'aggregation.saveRoute',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'aggregation.routeSaved',
    effectiveFields: ['route'],
  },
  {
    // deleteRoute：删除语义（分支二），reply scopedModels = 清理 <聚合providerId>/<routeId>
    // 引用后的服务端终态全量（U9 双写回执，前端整表替换；routeId 是请求键回显，renderer
    // 已知，不入契约）。
    type: 'aggregation.deleteRoute',
    branch: 'verbatim',
    contract: 'echo-value',
    replyKey: 'aggregation.routeDeleted',
    effectiveFields: ['scopedModels'],
  },
  // ── 派发模型档位域（model-tiers）：两写一清共三条，reply 均为写/删后读回的服务端终态
  // view（session.modelTiers / config.modelTiers，payload 带 sessionId 区分 config 域），
  // 消费侧以服务端终态校准（useModelTiers 分区 store，禁乐观写）。校验失败错误信封
  // set_model_tiers_failed 不落盘不广播（B7 零写入语义）。──
  {
    // session.setModelTiers：校验规范化落盘（transformable），reply view = 写后会话生效表终态
    //（继承态首次写入即会话覆盖生效，快照脱钩）。
    type: 'session.setModelTiers',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'session.modelTiers',
    effectiveFields: ['view'],
  },
  {
    // session.clearModelTiers：删覆盖文件恢复继承 + 读回回落表（transformable——后端删文件后
    // 回读，reply view = 回落后的生效表终态，幂等）。
    type: 'session.clearModelTiers',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'session.modelTiers',
    effectiveFields: ['view'],
  },
  {
    // config.setModelTiers：校验规范化落盘（transformable），reply view = 写后全局默认表终态
    //（已覆盖会话不受影响，同 config.setRetryRules 读回终态范式）。
    type: 'config.setModelTiers',
    branch: 'transformable',
    contract: 'effective-value',
    replyKey: 'config.modelTiers',
    effectiveFields: ['view'],
  },
  // ── 分支二：ack 豁免清单（reply 无回显字段，豁免理由逐条登记）──
  {
    type: 'preset.setDefault',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'ack 占位 reply；原样存储 + 乐观写 + 失败回滚已闭环，无变换面（usePiPresets.setDefault）',
  },
  {
    type: 'preset.delete',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '删除语义无生效值可回显（成功 ack 即终态：值 = 不存在，幂等）',
  },
  {
    type: 'preset.recordUsage',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '记账类 fire-and-forget，无显示副本语义',
  },
  {
    type: 'session.rename',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply 实际回显 { sessionId, name } + broadcastSessionList 全量广播；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'session.setProject',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '同 session.rename：wire 回显 + broadcastSessionList 全量刷新',
  },
  // ── 分支二（config 域）：ack 豁免——wire reply 多数实际携带回显 payload，但类型层登记
  // void（domain register<void> 不读 reply payload），权威覆盖由广播通道承担（session.rename
  // 同模式）；广播通道依据 ReplyPayloadMap 行注 + 各 message handler 实读。──
  {
    // u-locale-channel：renderer 是语言权威（乐观写 i18n 即生效，无 store 读回依赖），
    // 无读回 RPC；成功只回 config.uiLocaleSet 空 ack，写盘失败走 D10 错误信封——
    // reply 生效值无消费方（config-preferences-message-handler）。
    type: 'config.setUiLocale',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'renderer 是语言权威（乐观写 i18n 即生效），无读回 RPC；成功只回 config.uiLocaleSet 空 ack，reply 生效值无消费方',
  },
  {
    type: 'config.deleteProvider',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '删除语义：wire reply config.providerUpdated { providerId, deleted } + broadcastProviderList；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.toggleProviderEnabled',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.providerUpdated { providerId } + broadcastProviderList（payload 显式携带目标 enabled，非翻转语义）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.removeProviderByKind',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '删除语义：wire reply config.providerUpdated { providerId, deleted } + broadcastProviderList（provider-message-handler）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setToolPermissions',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.toolPermissionsSaved { saved }（tool-permissions-message-handler，app 级配置与 provider 无关）；类型层登记 void，无生效值字段可回显',
  },
  {
    type: 'config.setDefaultModel',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply 实际携带 config.defaults { defaultModel }（provider/modelId 拼复合串）+ 全 panel 广播带 source（model-message-handler）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setSkill',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.skillUpdated { skill, success }（resources-message-handler）+ 广播；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.deleteSkill',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '删除语义：wire reply config.skillDeleted { skillId, success }（resources-message-handler）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setAgent',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.agentUpdated { agent, success }（resources-message-handler）+ 广播；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.deleteAgent',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: '删除语义：wire reply config.agentDeleted { agentId, success }（resources-message-handler）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setSkillDirs',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.skillDirs { dirs }（resources-message-handler，目录列表整组刷新）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setAgentDirs',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.agentDirs { dirs }（resources-message-handler，同 setSkillDirs 模式）；类型层登记 void，权威覆盖由广播通道承担',
  },
  {
    type: 'config.setExtensionDirs',
    branch: 'verbatim',
    contract: 'ack-exempt',
    rationale: 'wire reply config.extensionDirs { dirs }（resources-message-handler，同 setSkillDirs 模式）；类型层登记 void，权威覆盖由广播通道承担',
  },
  // ── 非配置状态 mutation（excluded，排除理由登记）──
  {
    type: 'session.switch',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '视图路由（切换活跃 session 面板），非改状态值',
  },
  {
    type: 'session.create',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期，终态走 session.created 广播，无生效值概念',
  },
  {
    type: 'session.delete',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期，终态走 session.deleted 广播',
  },
  {
    type: 'session.deleteByCwd',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期（批量删除），reply 为 deleted/failed 聚合结果',
  },
  {
    type: 'session.import',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期（导入创建），reply 是导入结果而非状态回显',
  },
  {
    type: 'session.importCandidates',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '读类（列导入候选，不写任何状态），谓词宽松命中后显式排除',
  },
  {
    type: 'preset.import',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '批量导入（生命周期族），reply { count } 是导入计数而非状态回显',
  },
  {
    type: 'session.fork',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期（分叉创建新 session，与 session.create 同族）：reply session.created 复用实体创建形态 + forkNotice/broadcastSessionList 广播；新 session 生效配置经 D6 继承链（staging override > 源生效值 > …）+ 读回播种承接，非 mutation 回执语义',
  },
  {
    type: 'session.handoff',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '实体生命周期（交接创建新 session，与 session.create 同族）：reply message.status ack，完成经 session.handoffComplete 独立广播；新 session 生效配置经 D6 继承链承接，非 mutation 回执语义',
  },
  {
    type: 'session.abortPlan',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '动作类（终止运行中的 plan 审批流，非配置状态改值）：reply void ack，plan 状态经 session.planState 广播推回（派生视图链唯一承载，abort 前后无 mutation 生效值概念）',
  },
  {
    type: 'session.forceQuit',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '动作类（强制退出 session 进程，与 session.abortPlan 同族）：reply void ack，状态经独立广播通道推回，无 mutation 生效值概念',
  },
  {
    type: 'session.abortHandoff',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '动作类（取消进行中的 handoff：runtime client.abort + 清 listener/timer/inflight）：reply message.status ack（与 message.abort 同模式），无配置状态生效值概念',
  },
  {
    type: 'session.revokeMessage',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '会话树内回退撤回编排（消息撤回设计 D2）：reply SessionRevokeMessageReply 终态联合（revoked:true 携带消息原文供回填草稿；revoked:false 失败码闭集），权威状态由树快照与 delivery 投影通道承载，无配置状态生效值回显概念',
  },
  {
    type: 'session.editAndResend',
    branch: 'non-mutation',
    contract: 'excluded',
    rationale: '会话树回退 + 重发编排（edit-resend 设计）：reply SessionEditAndResendReply 终态联合（成功 submit 与 delivery.submit 同构，权威收敛由 delivery 投影通道承担；失败 error 闭集 + reason 供失败 toast），无配置状态生效值回显概念',
  },
]


// ── protocol.ts 静态扫描（提取三个区段 + 候选 mutation 谓词）────────────────

const PROTOCOL_SOURCE = readFileSync(PROTOCOL_TS, 'utf8')


/** 提取顶层声明区段文本：自锚点行起，到首个行首 `}`（interface）或下一行首 `export`（type 联合）止 */
function extractBlock(anchor: string): string {
  const anchorIdx = PROTOCOL_SOURCE.indexOf(anchor)
  if (anchorIdx === -1) {
    throw new Error(`protocol.ts 中未找到锚点 "${anchor}"——声明位置变动，请同步更新本测试的区段提取锚点`)
  }
  const isInterface = anchor.startsWith('export interface')
  // type 联合（ClientMessageType）无 { }，区段到下一个行首 export；interface 到首个行首 }
  const endMarker = isInterface ? '\n}' : '\nexport '
  const endIdx = PROTOCOL_SOURCE.indexOf(endMarker, anchorIdx)
  if (endIdx === -1) {
    throw new Error(`protocol.ts 区段 "${anchor}" 未找到结束标记——文件格式变动，请检查`)
  }
  return PROTOCOL_SOURCE.slice(anchorIdx, endIdx)
}


const CLIENT_MESSAGE_TYPES_BLOCK = extractBlock('export type ClientMessageType =')


const REPLY_PAYLOAD_MAP_BLOCK = extractBlock('export interface ReplyPayloadMap {')  // oe-exempt:20261027:test:


const SERVER_MESSAGE_MAP_BASE_BLOCK = extractBlock('export interface ServerMessageMapBase {')  // oe-exempt:20261027:test:


/** 谓词覆盖域（ADR-0065 范围边界）：session 配置状态 / model / preset / config / mcp /
 * subagent / workspace / project / aggregation 九域（mcp 为 pi-mcp-management 设计纳入——add/update/remove 是 mcp.json 配置
 * 状态 mutation；subagent 为 subagent-model-switch 设计纳入——setModel 是执行模型配置
 * mutation，renderer 持显示副本、回执含生效值字段；workspace 为最近工作区列表纳入——
 * record/setPinned 改 recent-workspaces.json 持久化状态，renderer 持列表副本、reply
 * 回写后终态列表；project 为 connection-datasync-ssot 写通道命令化纳入——四命令是
 * projects.json 持久化状态的 runtime 唯一写入口，renderer 持缓存视图副本、回执整表提交；
 * aggregation 为 provider-aggregation 设计纳入——saveRoute/deleteRoute 是 aggregation
 * routes 持久化状态的 runtime 唯一写入口，renderer 持 join 视图副本、回执携带保存/删除后
 * 服务端终态（route/scopedModels）） */
const MUTATION_DOMAINS = ['session', 'model', 'preset', 'config', 'mcp', 'subagent', 'workspace', 'project', 'aggregation'] as const


/**
 * 改值动词形态（宽松 startsWith——宁可误红逼人显式归类，见文件头检查取向声明）。
 *
 * 表覆盖两批动词：① 现存清单内出现过的改值动词（set 特殊处理见 isMutationCandidate）；
 * ② 常见改值动词前瞻补齐（clear/reset/toggle/enable/disable/add）——保证「新动词 mutation
 * 出现即被逼入清单」的检查声明对常见动词命名成立，而非只对历史动词成立。新增动词前
 * 先 grep 本表避免漏配；误命中读类/动作类时以 excluded 显式登记排除理由（特性非缺陷）。
 */
const MUTATION_VERB_PREFIXES = [
  'set', 'rename', 'switch', 'create', 'update', 'delete', 'remove', 'edit', 'revoke', 'record', 'save', 'import',
  'fork', 'handoff', 'clear', 'reset', 'toggle', 'enable', 'disable', 'add', 'abort', 'force',
] as const


/** 判断 ClientMessageType 字面量是否为候选 mutation（域内 + 改值动词形态开头） */
function isMutationCandidate(type: string): boolean {
  const dot = type.indexOf('.')
  if (dot === -1) return false
  const domain = type.slice(0, dot)
  const verb = type.slice(dot + 1)
  if (!(MUTATION_DOMAINS as readonly string[]).includes(domain)) return false
  // set 限定 setXxx 形态（'settings' 类名词不误命中）；其余动词宽松前缀
  if (verb.startsWith('set')) return /^set[A-Z]/.test(verb)
  return MUTATION_VERB_PREFIXES.some((p) => verb.startsWith(p))
}


/** ClientMessageType 联合区段内全部 '...' 字面量（去重保序） */
function listClientMessageTypes(): string[] {
  const out: string[] = []
  for (const m of CLIENT_MESSAGE_TYPES_BLOCK.matchAll(/'([a-zA-Z.]+)'/g)) {
    if (!out.includes(m[1])) out.push(m[1])
  }
  return out
}


/** 提取 map 区段内 `'key': value` 行的 value 文本（首个命中；未命中返回 undefined）。
 *  类型表达式不含字符串字面量，剥行尾 `//` 注释后 trim——ReplyPayloadMap 行普遍带注释。 */
function extractMapValue(block: string, key: string): string | undefined {
  const m = block.match(new RegExp(`^  '${key.replace(/\./g, '\\.')}':\\s*(.+)$`, 'm'))
  const raw = m?.[1]
  return raw === undefined ? undefined : raw.split('//')[0].trim()
}


/** 提取 reply 形状文本：内联 `{ ... }` 直接返回；具名引用则取该声明的 body。
 *  具名查找次序：protocol.ts → ./codemode 域文件 → ./mcp 域文件 → extension-protocol 的
 *  aggregation 契约根（AGGREGATION_DOMAIN_SOURCE）
 *  （protocol.ts 头部登记约定：codemode / mcp 域形状 SSOT 在 shared 同级域文件、aggregation
 *  域形状 SSOT 在 extension-protocol 包，本文件仅登记命令对）；interface
 *  与 type 联合两种声明形态均支持。
 *  ServerMessageMapBase 无该 replyKey 时回退取 ReplyPayloadMap 映射行的内联形状——适用
 *  wire reply 无具名广播条目的 RPC（如 config.setScopedModels 的 'config.scopedModels'）。 */
function extractNamedDeclarationBody(source: string, base: string): string | null {
  const iface = source.indexOf(`export interface ${base} {`)
  if (iface !== -1) {
    const end = source.indexOf('\n}', iface)
    return source.slice(iface, end)
  }
  const typeAnchor = `export type ${base} =`
  const t = source.indexOf(typeAnchor)
  if (t !== -1) {
    let end = source.indexOf('\nexport ', t)
    if (end === -1) end = source.length
    return source.slice(t, end)
  }
  return null
}


/** type alias 右侧为纯具名引用（`A` 或 `A | B | ...`，无内联形状）时返回成员名清单，否则 null。
 *  声明体尾随的下一条声明的注释块（extractNamedDeclarationBody type 分支的提取边界）先剥除再解析。 */
function typeAliasRefMembers(body: string): string[] | null {
  const eq = body.indexOf('=')
  if (eq === -1) return null
  const rhs = body
    .slice(eq + 1)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .trim()
  if (rhs === '' || rhs.includes('{')) return null
  const members = rhs.split('|').map((m) => m.trim()).filter((m) => m !== '')
  if (members.length === 0 || !members.every((m) => /^[A-Z][A-Za-z0-9]*$/.test(m))) return null
  return members
}


/** 具名引用穿透展开：type alias 右侧为纯具名引用联合时（如 SubagentSetModelReply =
 *  SubagentChatSetModelReply，chat 两型再指向各自 interface），
 *  字段声明在成员类型内，单层 body 提取取不到——递归展开各成员声明体拼接进 shape，
 *  使 effective-value 断言能锚到真实字段层。右侧含内联形状（mcp 两态信封 /
 *  CodemodeSetEnabledResult）或 interface body 的不再展开（字段已在本层，既有条目提取  // oe-exempt:20261027:test:
 *  语义不变）；seen 防循环引用，深度上限防御异常嵌套。 */
function expandAliasUnionMembers(body: string, seen: Set<string>, depth = 0): string {
  const MAX_EXPAND_DEPTH = 5
  const members = depth < MAX_EXPAND_DEPTH ? typeAliasRefMembers(body) : null
  if (members === null) return body
  const parts = [body]
  for (const member of members) {
    if (seen.has(member)) continue
    seen.add(member)
    const memberBody = extractNamedDeclarationBody(PROTOCOL_SOURCE, member)
      ?? extractNamedDeclarationBody(CODEMODE_DOMAIN_SOURCE, member)
      ?? extractNamedDeclarationBody(MCP_DOMAIN_SOURCE, member)
      ?? extractNamedDeclarationBody(AGGREGATION_DOMAIN_SOURCE, member)
    if (memberBody === null) continue
    parts.push(expandAliasUnionMembers(memberBody, seen, depth + 1))
  }
  return parts.join('\n')
}


function extractReplyShape(replyKey: string, requestType: string): string {
  const base = extractMapValue(SERVER_MESSAGE_MAP_BASE_BLOCK, replyKey)
  if (base !== undefined) {
    if (base.startsWith('{')) return base
    const body = extractNamedDeclarationBody(PROTOCOL_SOURCE, base)
      ?? extractNamedDeclarationBody(CODEMODE_DOMAIN_SOURCE, base)
      ?? extractNamedDeclarationBody(MCP_DOMAIN_SOURCE, base)
      ?? extractNamedDeclarationBody(AGGREGATION_DOMAIN_SOURCE, base)
    if (body === null) {
      throw new Error(`reply '${replyKey}' 引用了具名类型 ${base}，但 protocol.ts / codemode / mcp / aggregation（extension-protocol）域文件中均未找到其声明`)
    }
    return expandAliasUnionMembers(body, new Set([base]))
  }
  const inline = extractMapValue(REPLY_PAYLOAD_MAP_BLOCK, requestType)
  if (inline !== undefined && inline.startsWith('{')) return inline
  throw new Error(`ServerMessageMapBase 中未找到 reply key '${replyKey}'——协议类型登记缺失`)
}

// ======================================================================
// ← test/server-error-envelope.test.ts（helper）
// ======================================================================

/** 最小 mock services：setServices 装配只存引用，具体方法按需补。 */
function makeMockServices(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const sessionService = {
    listPersistedSessions: vi.fn().mockReturnValue([]),
    getRpcClient: vi.fn().mockReturnValue(undefined),
    setOnSessionDestroyed: vi.fn(),
    setOnPlanAborted: vi.fn(),
    restoreSession: vi.fn(),
    create: vi.fn(),
    ...overrides,
  } as unknown as ISessionService
  const configService = {
    listProviders: vi.fn().mockReturnValue([]),
  } as unknown as IConfigService
  const modelService = {} as IModelConnectionTester & IModelService
  return { sessionService, configService, modelService }
}


/** 构造已完成 setServices 装配的 server（ConnectionManager 不 listen，无端口占用）。 */
function makeServer(sessionOverrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const { sessionService, configService, modelService } = makeMockServices(sessionOverrides)
  const server = new RuntimeServer(0, '/mock-project-root', 'token')
  server.setServices(sessionService, configService, modelService, {
    skillRegistry: {} as SkillRegistry,
    providerCredentialResolver: {} as IProviderCredentialResolver,
    connectionTester: {} as IModelConnectionTester,
  })
  const handleMessage = (server as unknown as {
    handleMessage(msg: ClientMessage, ws: WebSocket): Promise<void>
  }).handleMessage.bind(server)
  return { handleMessage, sessionService }
}


function makeWs(opts: { sendThrows?: boolean } = {}): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: opts.sendThrows
      ? vi.fn(() => { throw new Error('ws closed (TOCTOU)') })
      : vi.fn(),
    // ConnectionManager.stop 的优雅关闭路径会调 close（mock no-op）
    close: vi.fn(),
  } as unknown as WebSocket
}


/** 畸形帧：payload 字段缺省（JSON.parse 层不校验形状，路由层此前假设必有 payload 对象）。
 * type 选 session.create：其 case handler 的 catch 对非 MODEL_NOT_CONFIGURED 异常原样
 * rethrow（区别于 session.restore 的内部 sendError 消费），异常直达 handleMessage 主漏斗。 */
function payloadlessMsg(): ClientMessage {
  return { type: 'session.create', id: 'req-1' } as unknown as ClientMessage
}

// ======================================================================
// ← src/__tests__/mutation-reply-contract.test.ts（用例）
// ======================================================================

describe('wiring-bundle', () => {
describe('mutation-reply-contract', () => {
describe('MUTATION_RPC_REGISTRY 清单检查（ADR-0065 / C-pi-14，D8 机器强制）', () => {
  it('谓词扫描 ClientMessageType 的候选 mutation 与登记清单完全相等（双向：漏登记红 / 登记失效红）', () => {
    const candidates = listClientMessageTypes().filter(isMutationCandidate)
    const registered = MUTATION_RPC_REGISTRY.map((e) => e.type)

    const unregistered = candidates.filter((t) => !registered.includes(t)).sort()
    const stale = registered.filter((t) => !candidates.includes(t)).sort()

    expect(unregistered, [
      '发现未登记的 mutation 类 RPC：',
      ...unregistered.map((t) => `  - ${t}`),
      '全部 mutation RPC 必须登记契约归类（ADR-0065 两分支裁决标准）——',
      '请到 packages/runtime/src/transport/__tests__/transport.real.test.ts 的 MUTATION_RPC_REGISTRY',
      '登记该条目（type / branch / contract / replyKey+effectiveFields 或 rationale），',
      '并按 ADR-0065「五、接入检查单」核对 reply 契约与消费侧写 store 模式。',
    ].join('\n')).toEqual([])

    expect(stale, [
      '以下登记项对应的 RPC 已从 ClientMessageType 消失（登记失效）：',
      ...stale.map((t) => `  - ${t}`),
      '请从 MUTATION_RPC_REGISTRY 移除失效条目，保持清单即事实。',
    ].join('\n')).toEqual([])
  })

  it('条目字段完整性：contract 与 branch / replyKey / effectiveFields / rationale 组合约束', () => {
    for (const entry of MUTATION_RPC_REGISTRY) {
      if (entry.contract === 'effective-value') {
        expect(entry.branch, `${entry.type}（effective-value）branch 必须是 transformable（分支一）`).toBe('transformable')
      } else if (entry.contract === 'echo-value' || entry.contract === 'ack-exempt') {
        expect(entry.branch, `${entry.type}（${entry.contract}）branch 必须是 verbatim（分支二）`).toBe('verbatim')
      } else {
        expect(entry.branch, `${entry.type}（excluded）branch 必须是 non-mutation`).toBe('non-mutation')
      }
      if (entry.contract === 'effective-value' || entry.contract === 'echo-value') {
        expect(entry.replyKey, `${entry.type} 的 ${entry.contract} 契约必须登记 replyKey`).toBeTruthy()
        expect(entry.effectiveFields?.length, `${entry.type} 的 ${entry.contract} 契约必须登记 effectiveFields（至少一个生效/回显字段）`).toBeTruthy()
      } else {
        expect(entry.rationale, `${entry.type} 的 ${entry.contract} 登记必须携带 rationale（豁免/排除理由，对应 ADR-0065 清单条目）`).toBeTruthy()
      }
    }
  })

  it('effective-value/echo-value 项：ReplyPayloadMap 登记 payload 消费型（禁 void）且引用登记的 replyKey', () => {
    for (const entry of MUTATION_RPC_REGISTRY) {
      if (entry.contract !== 'effective-value' && entry.contract !== 'echo-value') continue
      const value = extractMapValue(REPLY_PAYLOAD_MAP_BLOCK, entry.type)
      expect(value, [
        `ReplyPayloadMap 中未找到 '${entry.type}' 的映射行——mutation RPC 必须登记 reply 映射。`,
        `按 ADR-0065 分支${entry.contract === 'effective-value' ? '一（禁 void，引用携带生效值的 XxxMutationReply）' : '二（携带回显字段）'}补齐。`,
      ].join('')).toBeTruthy()
      expect(value, [
        `'${entry.type}' 的 ReplyPayloadMap 登记为 void（ack 型）——违反其登记契约 ${entry.contract}。`,
        entry.contract === 'effective-value'
          ? '分支一（后端可变换）禁 void：reply 生效值是显示态唯一合法来源（C-pi-13 事故 B 形态）。'
          : '分支二 echo-value 应携带回显字段；确需 ack 型须把 contract 改为 ack-exempt 并登记豁免理由（同步 ADR-0065 豁免清单）。',
      ].join('')).not.toBe('void')
      // payload 消费型两种合法形态：引用具名 ServerMessageMap 条目，或内联 payload 形状
      //（wire reply 无具名广播条目的 RPC，如 config.setScopedModels 的 { scopedModels }）
      const refForm = `ServerMessageMap['${entry.replyKey}']`
      expect(
        value === refForm || (value !== undefined && value.startsWith('{')),
        `'${entry.type}' 的 ReplyPayloadMap 须引用 ${refForm} 或内联 payload 形状（当前：${value ?? '(未登记)'}）`,
      ).toBe(true)
    }
  })

  it('effective-value/echo-value 项：reply 形状含全部登记字段且必需（非 optional）', () => {
    for (const entry of MUTATION_RPC_REGISTRY) {
      if (entry.contract !== 'effective-value' && entry.contract !== 'echo-value') continue
      const shape = extractReplyShape(entry.replyKey as string, entry.type)
      for (const field of entry.effectiveFields ?? []) {
        expect(
          // `(^|[{]|\n)`：任意行首（具名 interface body 字段）或 `{` 后（单行内联形状 `{ field: ... }`）
          new RegExp(`(^|[{]|\\n)\\s*${field}:`).test(shape),
          [
            `reply '${entry.replyKey}' 的形状中未找到必需字段 "${field}"（'${entry.type}' 的 ${entry.contract} 契约）。`,
            '生效值/回显字段缺失 = 消费侧无从取真值（C-pi-13）。请在 protocol.ts 的具名 reply 类型或内联形状中补齐（必需，不 optional）。',
          ].join(''),
        ).toBe(true)
        expect(
          shape.includes(`${field}?:`),
          `reply '${entry.replyKey}' 的字段 "${field}" 是 optional——生效值/回显字段必须必需（C-pi-14 编译期强制）。`,
        ).toBe(false)
      }
    }
  })

  it('ack-exempt 项：ReplyPayloadMap 现状锁定为 void（升级为 payload 型须重新归类并更新 ADR 豁免清单）', () => {
    for (const entry of MUTATION_RPC_REGISTRY) {
      if (entry.contract !== 'ack-exempt') continue
      const value = extractMapValue(REPLY_PAYLOAD_MAP_BLOCK, entry.type)
      expect(value, [
        `'${entry.type}' 登记为 ack-exempt，但 ReplyPayloadMap 现值为 ${value ?? '(未登记)'}（非 void）。`,
        'reply 契约已变化：若改为携带回显字段，请把 contract 升级为 echo-value 并登记 replyKey/effectiveFields',
        '（同步更新 ADR-0065 豁免清单与消费侧「reply 权威覆盖」接线）。',
      ].join('')).toBe('void')
    }
  })

  it('类型层：生效值/回显字段必需且非 optional（编译期断言，由 packages/runtime `pnpm typecheck` 执行）', () => {
    /**
     * HasRequiredField<T, K> 解析为 true 当且仅当 K 是 T 的必需字段（存在且不含 undefined）。
     * 字段缺失或 optional 时解析为 false，`const x: ... = true` 赋值在 tsc --noEmit 下报错。
     * vitest 运行时本用例只验证断言清单非空（编译期断言不依赖运行时执行）。
     */
    type HasRequiredField<T, K extends string> =
      K extends keyof T ? (undefined extends T[K] ? false : true) : false

    // 分支一（生效值）
    const modelSwitchProvider: HasRequiredField<ServerMessageMap['model.switched'], 'provider'> = true
    const modelSwitchModelId: HasRequiredField<ServerMessageMap['model.switched'], 'modelId'> = true
    const thinkingLevel: HasRequiredField<ServerMessageMap['session.thinkingLevelSet'], 'level'> = true
    // 分支二（回显值）
    const presetCreateEcho: HasRequiredField<ServerMessageMap['preset.create'], 'preset'> = true
    const presetUpdateEcho: HasRequiredField<ServerMessageMap['preset.update'], 'preset'> = true
    const engineIdEcho: HasRequiredField<ServerMessageMap['session.subagentDefaultEngineSet'], 'engineId'> = true
    // config 域代表：具名形状（smartContextEnabled）与内联形状（setScopedModels 的 ReplyPayloadMap 行）
    const smartContextEnabledEcho: HasRequiredField<ServerMessageMap['config.smartContextEnabled'], 'enabled'> = true
    const terminalConfigEcho: HasRequiredField<ServerMessageMap['config.terminalConfig'], 'config'> = true
    const scopedModelsEffective: HasRequiredField<ReplyPayloadMap['config.setScopedModels'], 'scopedModels'> = true
    // setProvider echo-value：providerId 必需回显（quotaAutoEnabled optional 供 toast，不入契约）
    const providerUpdatedEcho: HasRequiredField<ServerMessageMap['config.providerUpdated'], 'providerId'> = true
    // mcp 域（pi-mcp-management）：McpMutationResult 判别联合的 ok 分支 entry 必需——
    // Extract 收窄到成功分支再断言（'entry' 非全联合公共键，keyof 交集只含判别字段）
    const mcpMutationEntry: HasRequiredField<Extract<ServerMessageMap['mcp.add:result'], { ok: true }>, 'entry'> = true
    // subagent.setModel（subagent-model-switch）：判别联合按 kind 收窄到 effective 分支——
    // 生效模型 ref 与生效 thinking 档位必需（recorded / 聚合非 switched 成员无生效值属
    // 设计内合法产出，同 mcp ok:false 错误信封不在断言范围）
    const subagentSetModelEffectiveModel: HasRequiredField<Extract<ServerMessageMap['subagent.modelSet'], { kind: 'effective' }>, 'effectiveModel'> = true
    const subagentSetModelEffectiveThinking: HasRequiredField<Extract<ServerMessageMap['subagent.modelSet'], { kind: 'effective' }>, 'effectiveThinkingLevel'> = true
    // workspace 域（最近工作区列表）：echo-value 的子代理必需回显（degraded optional
    // 是降级信封标记，不入契约）
    const workspaceRecentListRecords: HasRequiredField<ServerMessageMap['workspace.recentList'], 'records'> = true
    // project 域（connection-datasync-ssot 写通道命令化）：ProjectCommandReply 的完整新
    // 状态整表与 revision 新值必需（四命令共用形态，以 createProject 一处为代表断言）
    const projectCommandState: HasRequiredField<ServerMessageMap['project.createProject'], 'state'> = true
    const projectCommandRevision: HasRequiredField<ServerMessageMap['project.createProject'], 'revision'> = true
    // aggregation 域（provider-aggregation）：echo-value 回显字段必需——saveRoute 保存的
    // 路由回显与 deleteRoute 清理后的 scopedModels 全量（U9 双写回执，前端整表替换）
    const aggregationRouteSavedEcho: HasRequiredField<ServerMessageMap['aggregation.routeSaved'], 'route'> = true
    const aggregationRouteDeletedScopedModels: HasRequiredField<ServerMessageMap['aggregation.routeDeleted'], 'scopedModels'> = true

    const assertions = [
      modelSwitchProvider, modelSwitchModelId, thinkingLevel,
      presetCreateEcho, presetUpdateEcho, engineIdEcho,
      smartContextEnabledEcho, terminalConfigEcho, scopedModelsEffective,
      providerUpdatedEcho, mcpMutationEntry,
      subagentSetModelEffectiveModel, subagentSetModelEffectiveThinking,
      workspaceRecentListRecords,
      projectCommandState, projectCommandRevision,
      aggregationRouteSavedEcho, aggregationRouteDeletedScopedModels,
    ]
    expect(assertions, '类型断言清单意外为空——本用例失效，请检查').not.toHaveLength(0)
    expect(assertions.every(Boolean)).toBe(true)
  })
})
});
})

// ======================================================================
// ← test/server-error-envelope.test.ts（用例）
// ======================================================================

describe('server-envelope-bundle', () => {
describe('server-error-envelope', () => {
describe('RuntimeServer.handleMessage 异常漏斗（RT-1#3）', () => {
  it('T1: payload 缺省 + handler 抛错 → 不再二次抛 TypeError，error envelope 携带原异常信息', async () => {
    const { handleMessage, sessionService } = makeServer()
    const ws = makeWs()

    // 求值序：payload 缺省时 `msg.payload.cwd`（service 调用参数）先抛 TypeError(reading 'cwd')
    // → handler catch 原样 rethrow → 主漏斗。
    // 修复前：主漏斗 catch 里 `'sessionId' in msg.payload` 再抛 TypeError(reading 'payload')
    // 替换原异常 → handleMessage reject、信封丢失。修复后可选链消除二次抛。
    await expect(handleMessage(payloadlessMsg(), ws)).resolves.toBeUndefined()

    const sent = JSON.parse(vi.mocked(ws.send).mock.calls[0][0] as string) as {
      type: string
      id: string
      payload: { code: string; message: string }
    }
    expect(sent).toMatchObject({ type: 'error', id: 'req-1', payload: { code: 'handler_error' } })
    // 信封 message 是 handler 层的原 TypeError（reading 'cwd'），不是 catch 块的二次
    // TypeError（reading 'payload'）——原异常未被替换。
    expect(sent.payload.message).toContain("(reading 'cwd')")
    expect(sent.payload.message).not.toContain("(reading 'payload')")
    expect(sessionService.create).not.toHaveBeenCalled()
  })

  it('T2: error envelope 发送自身失败 → 上抛 Error 以 cause 保留原 handler 异常', async () => {
    const { handleMessage } = makeServer()
    const ws = makeWs({ sendThrows: true })

    // handler 抛 TypeError(reading 'cwd') → 主漏斗 → sendError → broker.send → ws.send
    // 抛（TOCTOU）→ 主漏斗以 cause 包装上抛
    const thrown = await handleMessage(payloadlessMsg(), ws).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('envelope send failed')
    expect((thrown as Error).message).toContain('ws closed (TOCTOU)')
    // cause 保留的是原 handler 异常（TypeError reading 'cwd'），而非 envelope 发送错误——归因链不断裂
    const cause = (thrown as Error & { cause?: unknown }).cause
    expect(cause).toBeInstanceOf(Error)
    expect((cause as Error).message).toContain("(reading 'cwd')")
    expect((cause as Error).message).not.toContain('ws closed')
  })

  it('T3: ConnectionManager 兜底信封透传 payload.sessionId（裁决 7 可归属）', async () => {
    const sendError = vi.fn()
    const conn = new ConnectionManager(0, {
      onConnect: () => {},
      onMessage: () => Promise.reject(new Error('funnel second throw')),
      sendError,
      onDisconnect: () => {},
    }, 'token')
    const ws = makeWs()
    // 窄化注入 authed 状态（绕过 auth 握手，直测 handleRawMessage 的兜底 catch）
    const connInternal = conn as unknown as {
      handleRawMessage(ws: WebSocket, data: unknown): void
      authedConnections: Set<WebSocket>
    }
    connInternal.authedConnections.add(ws)

    connInternal.handleRawMessage(ws, JSON.stringify({ type: 'session.restore', id: 'req-9', payload: { sessionId: 's9' } }))

    // catch 是异步链：等微任务flush后断言
    await vi.waitFor(() => {
      expect(sendError).toHaveBeenCalledTimes(1)
    }, { interval: 1 })
    expect(sendError).toHaveBeenCalledWith(
      ws,
      'handler_error',
      'funnel second throw',
      'req-9',
      { sessionId: 's9' },
    )
    // 清理：stop 清 heartbeat/auth 计时器并关 httpServer（防 45s 心跳 timer 挂住测试进程）
    await conn.stop()
  })
})
});
})
