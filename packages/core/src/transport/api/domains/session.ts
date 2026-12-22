/**
 * Session 域 —— list/create/switchSession。
 *
 * 依赖方向：transport + pending（经 request helper 统一发送 ClientMessage 并关联 Promise）
 *   + ws-client.send（client.ack / ack 型 fire-and-forget，与 extension.ui_response 同范式）。
 *
 * 注：方法名用 switchSession 而非 switch（switch 是 TS 保留字）。
 * 注：ServerMessage(id) → pending.resolve 的回灌由 features 层 dispatcher 串联（Wave 3）。
 *      mock 模式下不走本域（api/index 切到 mock 门面）。
 */
import type { ModelSelection } from '@taiji/shared/workflow-next'
import type { SessionSummary, SessionGroup, SessionSurface, Subagent, WorkflowRunRecord, Message, BatchDeleteResult, ServerMessageMap, ThinkingLevel, ImportCandidatesRequest, ImportCandidatesReply, ImportRequest, ImportReply, SessionRevokeMessageReply, WorkflowRunEventsReply, WorkflowDagReply, SubagentEngineDefaultModelMutationReply, ArchiveSummary, SessionArchiveReply, SessionPurgeArchiveBatchReply, ResyncReason, ModelTierInput, WorkflowActionVerb } from '@taiji/shared'
import { PI_THINKING_LEVELS } from '@taiji/shared'
import { command } from '../request'
import { send } from '../../ws-client'

/** PI_THINKING_LEVELS 成员判定（shared 权威词表，string → ThinkingLevel 类型收窄） */
function isPiThinkingLevel(value: string): value is ThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(value)
}

/**
 * Staging thinkingOverride 边界收窄：composer 暂存链路是自由 string（model-thinking
 * stagingThinking），shared 协议已把 session.fork/handoff 的 thinkingOverride 收窄为
 * ThinkingLevel（PI_THINKING_LEVELS 权威词表）。transport 边界按词表校验：合法值原样
 * 放行，非法值 fail-fast（UI 候选集已过 isThinkingLevel 过滤，非法值只可能来自协议
 * 漂移/代码 bug——静默丢弃会复现 A-03「override 不生效」silent bug）。
 */
function narrowThinkingOverride(value: string | undefined): ThinkingLevel | undefined {
  if (value === undefined) return undefined
  if (!isPiThinkingLevel(value)) {
    throw new Error(
      `thinkingOverride "${value}" 不在 PI_THINKING_LEVELS 值域（${PI_THINKING_LEVELS.join('/')}），session RPC 拒发`,
    )
  }
  return value
}

/**
 * 列出所有 session，按 cwd 分组（对齐后端 SessionGroup[]，D7）。
 * reply payload 是 { groups: SessionGroup[] }，解包 .groups。
 * type=config.sessions（原 session.list，W2 重命名）。
 *
 * 口径 = 侧栏全量（无参查询 + 全量广播双用消息的查询侧）。W4b 起带过滤维度的查询走
 * listSessions（session.list 纯查询消息）——本函数保留给侧栏导航的广播/查询同源消费。
 */
export async function list(): Promise<SessionGroup[]> {
  const reply = await command('config.sessions', {})
  return reply.groups
}

/**
 * 通用列表查询（会话架构四层分离 W4b，设计 §3.3.1/§5-W4b）：按 surface / mainSessionId
 * 过滤拉取分组列表——btw 线进通用列表的读取入口（renderer 抽屉取代 btw.list），全局 /
 * 新任务搜索同批改吃本函数（显式传 { surface:'sidebar' }，不依赖无参默认语义）。
 *
 * 与 list()（config.sessions）的分工：后者是「无参全量查询 + 全量广播」双用消息，广播侧
 * 28 处零参调用点无处传参，过滤参数只存在于本纯查询消息；reply 与 config.sessions 同形
 * （{ groups: SessionGroup[] }，无 archiveCount——角标是广播侧归档视图语义）。
 * 无参 = 全量（侧栏条目 + 全部 btw 线），供抽屉/调试用。
 */
export async function listSessions(query: { surface?: SessionSurface; mainSessionId?: string }): Promise<SessionGroup[]> {
  const reply = await command('session.list', query)
  return reply.groups
}

/**
 * 创建新 session（#1 cwd 透传，位置参数 create(cwd?, label?)，issues #1 方案 A）。
 * cwd=undefined → payload 不含 cwd 键（runtime 回退 process.cwd()，AC-1.2 回归）。
 * presetId：session 创建时锁定的 pi 启动预设 id（设计文档 §4.1），透传给 runtime。
 * clientUuid（发现 B，create 幂等化）：客户端幂等 id，同一次「新建任务」的网络重试复用
 * 同一 uuid，runtime 按其去重返回已建 session；缺省省略（旧行为，逐次独立创建）。
 * reply envelope 是 { session }，解包 .session。
 */
export async function create(
  cwd?: string,
  label?: string,
  presetId?: string,
  projectId?: string,
  modelOverride?: string,
  thinkingOverride?: ThinkingLevel,
  clientUuid?: string,
): Promise<SessionSummary> {
  const payload: { cwd?: string; label?: string; presetId?: string; projectId?: string; modelOverride?: string; thinkingOverride?: ThinkingLevel; clientUuid?: string } = {}
  if (cwd !== undefined) payload.cwd = cwd
  if (label !== undefined) payload.label = label
  if (presetId !== undefined) payload.presetId = presetId
  // D14 语义修正（2026-08-04）：创建时归属当前 activeProject（空 = 默认项目兜底）。
  if (projectId !== undefined) payload.projectId = projectId
  // B3：透传 modelOverride / thinkingOverride（Landing Chip 覆盖值）。
  // 优先级：Landing Chip override > preset.modelOverride/thinkingLevel > 全局默认。
  // session 创建即带正确模型，消除 config.sessions 广播覆盖的竞态。
  if (modelOverride !== undefined) payload.modelOverride = modelOverride
  if (thinkingOverride !== undefined) payload.thinkingOverride = thinkingOverride
  // 发现 B（create 幂等化）：clientUuid 幂等键透传 runtime（缺省省略，向后兼容）。
  if (clientUuid !== undefined) payload.clientUuid = clientUuid
  const reply = await command('session.create', payload)
  return reply.session
}

/** 切换到指定 session（id 无效时由 runtime/pending reject） */
export async function switchSession(sessionId: string): Promise<void> {
  // wave:perf-w20（R-11）：switch reply 拆分为 session.switched（无 messages），调用方
  // 本就丢弃 reply——await 显式丢弃（Promise<session.switched> 不能直接 return 给 Promise<void>）。
  await command('session.switch', { sessionId })
}

/**
 * 恢复（重开）指定 session：runtime 重新 spawn pi 进程并载入历史对话（session-lifecycle.restoreSession）。
 *
 * 与 switchSession 的区别：switchSession 切换到内存中已存在的 session（若不存在则隐式 restore）；
 * restoreSession 显式触发 restore（重新 spawn pi），语义独立、不依赖 getSummary 副作用判断。
 *
 * reply 复用 session.created（{ session: SessionSummary }），解包 .session。
 * 错误码：MODEL_NOT_CONFIGURED / SESSION_NOT_FOUND / RESTORE_FAILED（runtime 侧 sendError）。
 */
export async function restoreSession(sessionId: string): Promise<SessionSummary> {
  const reply = await command('session.restore', { sessionId })
  return reply.session
}

/**
 * 强制退出指定 session（sidebar 右键入口）：runtime 直接杀 pi 子进程并走 stopped 收敛，
 * 终态经 session.exited 广播推回（前端标记 dead + 错误气泡）；之后点击 dead session 走
 * restore 重开。区别于 chat.abort 的协作式中止：不依赖 pi 响应，适用于 pi 卡死场景。
 */
export function forceQuit(sessionId: string): Promise<void> {
  return command('session.forceQuit', { sessionId })
}

/**
 * Fork session：从 srcSessionId 截断到 fromPiEntryId，创建新 session（独立 pi 进程）。
 * reply 复用 session.created，解包 .session。
 *
 * Staging Mode（ADR-0056）：modelOverride/thinkingOverride 来自 composer 暂存态，
 * 优先于源 session preset 的对应字段。
 */
export async function fork(
  srcSessionId: string,
  opts: {
    piEntryId?: string
    messageTimestamp?: number
    messageRole?: string
    includeFrom?: boolean
    label?: string
    modelOverride?: string
    thinkingOverride?: string
  },
): Promise<SessionSummary> {
  const reply = await command('session.fork', {
    srcSessionId,
    fromPiEntryId: opts.piEntryId,
    fromMessageTimestamp: opts.messageTimestamp,
    fromMessageRole: opts.messageRole,
    includeFrom: opts.includeFrom,
    label: opts.label,
    modelOverride: opts.modelOverride,
    thinkingOverride: narrowThinkingOverride(opts.thinkingOverride),
  })
  return reply.session
}

/**
 * 拉取 session 的扩展命令（pi getCommands）。
 * 修复 broadcast 与订阅时序竞争：session.switch 的 ensureActive 内部 broadcast commands
 * 发生在 renderer 订阅建立之前会被丢弃；renderer 切 session 后主动调本方法拉取。
 */
export function getCommands(
  sessionId: string,
): Promise<{ sessionId: string; commands: Array<{ name: string; description?: string; source: string }> }> {
  return command('session.getCommands', { sessionId })
}

// ── 派发模型档位域（model-tiers，session 覆盖表三 RPC）──
// reply 复用 session.modelTiers 载荷（{ sessionId, view }，view 三态：ok/empty/invalid）。
// 广播消费在 composable 层（events.on(sid) 捕获订阅 + updateFor(capturedSid)，ADR-0049）；
// 广播丢失由下次打开 popover 主动拉 get 收敛（ADR-0097 拉为主）。

/** 读会话生效档位表（三态 view；损坏态带 path + error，不回落）。 */
export function getModelTiers(
  sessionId: string,
): Promise<ServerMessageMap['session.modelTiers']> {
  return command('session.getModelTiers', { sessionId })
}

/** 整表覆盖写会话档位表（校验失败 runtime 返回 error envelope reject；成功 reply 读回终态）。 */
export function setModelTiers(
  sessionId: string,
  tiers: ModelTierInput[],
): Promise<ServerMessageMap['session.modelTiers']> {
  return command('session.setModelTiers', { sessionId, tiers })
}

/** 恢复继承全局默认（删会话覆盖文件；无覆盖时幂等返回当前 view）。 */
export function clearModelTiers(
  sessionId: string,
): Promise<ServerMessageMap['session.modelTiers']> {
  return command('session.clearModelTiers', { sessionId })
}

/**
 * 拉取 session 的当前上下文用量（pi get_session_stats.contextUsage）。
 * 修复 broadcast 与订阅时序竞争：restoreSession 内部兜底 broadcast 早于前端订阅，renderer 主动拉取。
 * usage 三字段 optional：字段缺失 = 无值（pi tokens=null，compact 后无新 turn；D1 协议收敛）。
 */
export function getContext(
  sessionId: string,
): Promise<{ sessionId: string; inputTokens?: number; contextLimit?: number; usagePercent?: number }> {
  return command('session.getContext', { sessionId })
}

/** 重命名 session（label 更新） */
export function rename(sessionId: string, label: string): Promise<void> {
  return command('session.rename', { sessionId, name: label })
}

/**
 * 手动归类（D14 语义修正）：写 session 归属 project 到 sidecar（SessionItem「归入项目」菜单）。
 * projectId 空串 = 归回默认项目（runtime 删除绑定）。
 */
export function setProject(sessionId: string, projectId: string): Promise<void> {
  return command('session.setProject', { sessionId, projectId })
}

/** 删除 session（从列表移除） */
export function remove(sessionId: string): Promise<void> {
  return command('session.delete', { sessionId })
}

/** 删除指定 cwd（folder）下所有 session（folder 维度批量删除，reply 含 deleted/failed 列表） */
export function removeByCwd(cwd: string): Promise<BatchDeleteResult> {
  return command('session.deleteByCwd', { cwd })
}

// ── session 归档域（session-archive 设计 D5 三 RPC + config.archives 列表拉取；
//    payload/reply 形状 SSOT = @taiji/shared archive.ts，runtime 分发表属 u-rpc-wiring）──

/** 归档 session：同步段完成搬移 + 簿记骨架（reply ack 型 { sessionId }；压缩在后台异步进行，文案不宣称已压缩） */
export function archive(sessionId: string): Promise<SessionArchiveReply> {
  return command('session.archive', { sessionId })
}

/**
 * 恢复归档 session：解压回原路径、原 project 分组随旁挂自动还原。reply 解包 .session
 * （恢复后的 SessionSummary，前端原项目组顶部高亮置顶，D5 步骤 7）。
 */
export async function unarchive(sessionId: string): Promise<SessionSummary> {
  const reply = await command('session.unarchive', { sessionId })
  return reply.session
}

/**
 * 彻底删除归档 session（= delete 的归档态版本；全部步骤幂等）。reply 的 keptSubagentsDir
 * 在 keep-all 保守分支触发时携带（referenceScan='failed' 判据）——消费方 toast 保守保留
 * 说明 + 残留目录指引（D5 步骤 7 失败显式上报）。
 */
export function purgeArchive(sessionId: string): Promise<{ sessionId: string; keptSubagentsDir?: string }> {
  return command('session.purgeArchive', { sessionId })
}

/**
 * 批量彻底删除归档 session（runtime 侧单次扫描定位 + 有限并发 + 广播合并，替代前端
 * 逐条串行循环）。reply.results 与入参等长等序（重复 id 经 transport 入口去重）：'purged' 含 archive_not_found 幂等达成；
 * 'failed' 逐条承载 errorCode/errorMessage 不中断整批；archiveCount = 整批收尾后的单次
 * 扫描计数（角标一次收敛）。
 */
export function purgeArchiveBatch(sessionIds: string[]): Promise<SessionPurgeArchiveBatchReply> {
  return command('session.purgeArchiveBatch', { sessionIds })
}

/** 拉取归档列表（config.archives；拉为主——打开归档视图时调用，列表 = 归档目录扫描派生） */
export async function listArchives(): Promise<ArchiveSummary[]> {
  const reply = await command('config.archives', {})
  return reply.archives
}

/**
 * 设置 session 的思考等级，返回 pi 实际生效值（回执修型 U6）。
 * level 是前端 7 级枚举字符串（off/minimal/low/medium/high/xhigh/max，
 * 集合来源 @taiji/shared PI_THINKING_LEVELS，见 thinking-levels.ts）。
 * reply { sessionId, level }：level 是 runtime set→get_state 读回的生效档（pi 钳制时 ≠ 请求值）。
 */
export function setThinkingLevel(sessionId: string, level: string): Promise<{ sessionId: string; level: string }> {
  return command('session.setThinkingLevel', { sessionId, level })
}

/**
 * 获取 session 派生的 subagent 列表（runtime 从主 session JSONL 提取）。
 * reply payload 是 { sessionId, subagents, oversize?, found? }——结构化返回：oversize=true
 * （session 文件 >32MB 预检阈值）时 subagents 恒空且列表不可用，消费方（store）据此
 * 显示降级提示而非空列表；缺省 false（mock / 旧 runtime）。
 * found=false = 会话不在册（pi 延迟落盘窗口 / 扫描竞态）——「读不到会话」与「会话存在
 * 但列表为空」显式分形，store 拿 false 保留既有分区不覆盖；缺省 true。
 */
export async function getSubagents(
  sessionId: string,
): Promise<{ subagents: Subagent[]; oversize?: boolean; found?: boolean }> {
  return command('session.getSubagents', { sessionId })
}

/**
 * 获取 subagent 的对话流历史（runtime 直读 subagent JSONL）。
 * reply payload 是 { sessionId, subagentId, messages }，解包 .messages。
 */
export async function getSubagentHistory(sessionId: string, subagentId: string): Promise<Message[]> {
  const reply = await command('session.getSubagentHistory', { sessionId, subagentId })
  return reply.messages
}

/**
 * 拉取 subagent 进行中流状态（B2 subagent-stream-chunk §4.1，与 getSubagentHistory 同域同模式）：
 * SubagentTee 既有内存状态的只读快照，增量 chunk 消息的失步恢复与接入首次拉取通道。
 * reply payload（同名 reply，payload 消费型）：{ found, msgSeq, lastDeltaSeq, lines }——
 * found=false = 该子代理当前无进行中流（未开始或已定稿，设计内合法回执非错误）；
 * found=true 时 lines = 当前消息累积全文（textAccumulated split 形态，消费端复用现有
 * 全量替换入口），lastDeltaSeq = 这份全文包含到第几条 delta（水位去重判据）。
 * 消费端接线 = chat store requestSubagentStreamState（经 ChatStoreOptions.subagentStreamPull
 * 注入，§4.3 按序判定四分支在 core 状态机）。
 */
export function getSubagentStreamState(
  sessionId: string,
  subagentId: string,
): Promise<ServerMessageMap['session.getSubagentStreamState']> {
  return command('session.getSubagentStreamState', { sessionId, subagentId })
}

/**
 * [U7] 子代理引擎配置视图（engines = engines.json 动态清单 + config.json defaultEngine）。
 * Settings「子代理」页引擎选择器数据源；无 session 依赖（全局配置，冷启动可用）。
 * engine-provider-unification D5 扩展：reply 增 engineModels（per-engine 可选模型清单）与
 * engineDefaults（per-engine 默认模型偏好）两 optional 键，缺省语义 = 空表/无偏好。
 */
export async function getSubagentEngineConfig(): Promise<ServerMessageMap['session.subagentEngineConfig']> {
  return command('session.getSubagentEngineConfig', {})
}

/**
 * [U7] 设置全局默认子代理引擎（runtime 读改写 config.json，新 session 生效）。
 */
export function setSubagentDefaultEngine(engineId: string): Promise<{ engineId: string }> {
  return command('session.setSubagentDefaultEngine', { engineId })
}

/**
 * engine-provider-unification D5：设置 per-engine 默认模型偏好（runtime 同锁读改写
 * config.json engineDefaults 键，写入前校验 modelRef ∈ 该引擎模型清单）。
 * reply = SubagentEngineDefaultModelMutationReply（engineId/modelRef 回显，mutation 分支二）。
 */
export function setSubagentEngineDefaultModel(
  engineId: string,
  modelRef: string,
): Promise<SubagentEngineDefaultModelMutationReply> {
  return command('session.setSubagentEngineDefaultModel', { engineId, modelRef })
}

/**
 * 获取 session 派生的 workflow 列表（runtime 侧数据源 = events-projection 派生视图，
 * 由 v2 workflow 注册/终态条目 + 子代理流 fold 得出，见 runtime workflow-extractor）。
 * reply payload 是 { sessionId, workflows, oversize?, found? }——结构化返回（oversize 语义同
 * getSubagents：true = 文件过大列表不可用，恒空数组；found 语义同 getSubagents：false =
 * 会话不在册，store 保留既有分区）。
 */
export async function getWorkflows(
  sessionId: string,
): Promise<{ workflows: WorkflowRunRecord[]; oversize?: boolean; found?: boolean }> {
  return command('session.getWorkflows', { sessionId })
}

/**
 * 拉取单 run 的子代理事件流原文（workflow-visualization §3.1-4 D4 事件流拉模式通道；
 * 大字段 2KB 截断 + truncatedFields 标注见 WorkflowRunEventEntry）。
 * reply = WorkflowRunEventsReply：成功 { sessionId, runId, events } / 结构化领域回执
 * { sessionId, runId, code, message }（两臂恒带 sessionId——C-comm-05；错误臂不走统一
 * error envelope——code 闭集
 * WorkflowRunEventsErrorCode，renderer 按码分流降级形态）；RPC 通道错误（service 抛错）
 * 另走 error envelope reject，两通道在 renderer 侧归一。
 */
export async function getWorkflowRunEvents(sessionId: string, runId: string): Promise<WorkflowRunEventsReply> {
  return command('session.getWorkflowRunEvents', { sessionId, runId })
}

/**
 * 拉取单 run 的 DAG 蓝图（workflow-visualization §3.1-5；runtime 调 subagent-core 解析器，
 * 按 runId 内存缓存、仅缓存成功结果——失败不缓存故 parse_failed 可重试）。
 * reply = WorkflowDagReply：成功 { sessionId, runId, dag } / 结构化领域回执
 * { sessionId, runId, code, message }（两臂恒带 sessionId——C-comm-05；错误臂不走统一
 * error envelope——code 闭集 WorkflowDagErrorCode 四枚举，renderer 按
 * 码分流降级形态：parse_failed 给重试解析入口、其余静态指引）；RPC 通道错误（service 抛错）
 * 另走 error envelope reject，两通道在 renderer 侧归一。
 */
export async function getWorkflowDag(sessionId: string, runId: string): Promise<WorkflowDagReply> {
  return command('session.getWorkflowDag', { sessionId, runId })
}

/**
 * 触发 workflow 生命周期操作（abort / resume；pause 已随扩展 D-2 一次性生命周期移除）。
 * runtime 经 client.prompt("/workflows <action> <runId>") 调扩展 slash command（不经 LLM）。
 * resume 仅对 interrupted 形态（既有 lifecycle 语义不扩——terminal run 由扩展侧资格校验拒绝）。
 *
 * B5/G5-3 动词扩展（flag=next 下 runtime control 薄转发）：stop / discard / setModel 三动词
 * （词表 WorkflowActionVerb）。model 仅 setModel 必填：ModelSelection（G5-4 冻结契约窄口形状；
 * runtime control 序列化为 canonical ref 'provider/modelId[:thinkingLevel]' 注入 /workflows model
 * 命令），词形展开 / canonical / 目录凭据校验归扩展侧 resolveModel 单源，不可解析由扩展 notify
 * 显式上报。
 */
export function workflowAction(
  sessionId: string,
  action: WorkflowActionVerb,
  runId: string,
  model?: ModelSelection,
): Promise<void> {
  return command('session.workflowAction', { sessionId, action, runId, ...(model !== undefined ? { model } : {}) })
}

/**
 * workflow 域重做（next）run 列表拉取（B5/G5-3 定义、G5-4 消费）：读该会话全部 next 域 run
 * 的派生视图（含 resumable / ops，渲染按钮集的数据源）。request/reply 同名 payload 消费型；
 * reply WorkflowNextListReply 恒成功单臂（空会话 = 空列表）。
 */
export function workflowNextList(sessionId: string): Promise<ServerMessageMap['session.workflowNextList']> {
  return command('session.workflowNextList', { sessionId })
}

/**
 * workflow 域重做（next）单 run 事件流拉取（B5/G5-3）：冷读 run log 原样回（无截断——D10/I9），
 * 消费端按 seq 单调去重后重放；也是推送帧丢帧（seq 缺口）时的全量补齐通道。
 * 错误双臂：结构化领域回执（invalid_params / not_found / corrupt_run_log）与 RPC 通道
 * error envelope（暂时性 fs 失败，renderer 给重试），renderer 侧归一（同族先例
 * getWorkflowRunEvents）。
 */
export function workflowNextEvents(sessionId: string, runId: string): Promise<ServerMessageMap['session.workflowNextEvents']> {
  return command('session.workflowNextEvents', { sessionId, runId })
}

/**
 * subagent 生命周期/定向消息操作（经扩展 /subagents 命令，不经 LLM）。
 * 对称 workflowAction，reply session.subagentActionDone。
 * 字段按 action 取用：cancel 用 subagentId，message 用 subagentId+text，start 用 slug+task。
 * text/task 的换行由 runtime 编码为字面 \n（命令保持单行，extension 侧互逆还原）。
 */
export function subagentAction(
  sessionId: string,
  action: 'cancel' | 'message' | 'start',
  params: { subagentId?: string; text?: string; slug?: string; task?: string },
): Promise<void> {
  // undefined 键经 JSON 序列化自然丢弃（与 send 的 images 空数组归一模式对称）
  return command('session.subagentAction', { sessionId, action, ...params })
}

/**
 * 触发 fast-handoff（痛点3，FR-fast-handoff）。
 * runtime HandoffService 让源 session 跑 handoff turn 生成文档 → 新建 session 由 runtime 注入 doc。
 * 与 fork 的区别：fork 从某点分叉继承历史；handoff 不继承历史，只注入文档（"打包交接到新线程"）。
 * reply sanitize 后拼到 handoff prompt 末尾告知 agent 下一 session 关注点。完成经独立通道 session.handoffComplete 广播（effect 层订阅跳转），
 * reply 是 message.status ack（前端不读 payload，等广播）。
 *
 * Staging Mode（ADR-0056）：modelOverride/thinkingOverride 来自 composer 暂存态的模型选择，
 * 用于新 session 创建（源 session turn 仍用源 session 自身模型，不受 override 影响）。
 *
 * RPC 无超时（ADR-0190）：handoff turn 等待挂到
 * 终态帧 / abort / pi 退出（runtime 侧事件驱动收尾）；断连时 pending 由 use-connection
 * rejectAll 收尾。
 */
export function handoff(
  sessionId: string,
  reply?: string,
  options?: { modelOverride?: string; thinkingOverride?: string },
): Promise<void> {
  return command('session.handoff', {
    sessionId,
    reply,
    modelOverride: options?.modelOverride,
    thinkingOverride: narrowThinkingOverride(options?.thinkingOverride),
  })
}

/**
 * 取消进行中的 handoff（委托 HandoffService.abortHandoff 中断 handoff inflight：client.abort + 清 listener）。
 * 无进行中 handoff 时 no-op。reply message.status ack。
 */
export function abortHandoff(sessionId: string): Promise<void> {
  return command('session.abortHandoff', { sessionId })
}

/**
 * 撤回已送达消息（消息撤回设计 §3.3 D2/D8）：runtime 七步编排（树内回退）的 renderer 入口。
 * targetId = 消息 id 原样（live 态 runtime messageId / 基线与重开态 pi entryId 空间，
 * 形态分派在 runtime）。reply 判别字段 revoked：成功臂 content = transcript entry 原文（含
 * 投递裸标记，剥标记与整批切条在消费侧 revoke-restore.ts）；错误臂 error 六码闭集按 D8 呈现。
 */
export function revokeMessage(sessionId: string, targetId: string): Promise<SessionRevokeMessageReply> {
  return command('session.revokeMessage', { sessionId, targetId })
}

/**
 * 订阅指定 session 的 live 事件流（runtime-message-bus slice，wave:protocol-seq + wave:runtime-wiring）。
 *
 * runtime 在订阅时刻返回：
 * - snapshot：bus ring 内当前事件序列（含已发生但 renderer 未消费的带 seq 消息），renderer 用其
 *   回放流式历史到 events 通道。
 * - stateSnapshot（wave:remove-bandaids）：4 个 state topic（commands/context/subagents/workflows）
 *   的 last-value 数组，renderer 一次性把当前状态灌入对应 store（替代 selectSession/submitFirstMessage
 *   内的主动拉取 RPC 兜底）。与 snapshot 独立——stateSnapshot 不受 fromSeq 增量过滤影响。
 * - lastSeq：当前 per-session seq 计数器，renderer 记为 lastSeenSeq 做 gap 检测基线。
 * - gap：fromSeq 早于 ring 最旧 seq（旧消息已被 FIFO 淘汰）时 true，renderer 需全量重新拉取而非增量 backfill。
 *
 * fromSeq：可选，指定起始 seq 回拉（gap 检测触发 reconcile 时传当前缺失的 seq）。
 * 首次订阅不传（runtime 从 ring 末尾开始）。
 *
 * [chat-log T-c] reason：本次订阅的重同步触发路径（可选，透传请求体；runtime 写进
 * 「重同步诊断记录」日志，缺省 'unspecified'）——重连 / runtime 重启由 resubscribeAll
 * 标注，首次订阅与 seq 回拉不标注（无触发路径信息的内部回拉）。
 *
 * 返回类型由 ReplyPayloadMap['session.subscribe'] 自动推导（payload 消费型）。
 */
export async function subscribe(
  sessionId: string,
  fromSeq?: number,
  reason?: ResyncReason,
  opts?: { includeSnapshot?: boolean },
): Promise<ServerMessageMap['session.subscribe']> {
  return command('session.subscribe', {
    sessionId,
    fromSeq,
    reason,
    ...(opts?.includeSnapshot !== undefined ? { includeSnapshot: opts.includeSnapshot } : {}),
  })
}

/** 以文件序号水位订阅；对话事实按 ordinal 回放。 */
export async function subscribeByOrdinal(
  sessionId: string,
  fromOrdinal?: number,
  reason?: ResyncReason,
  opts?: { includeSnapshot?: boolean },
): Promise<ServerMessageMap['session.subscribe']> {
  return command('session.subscribe', {
    sessionId,
    fromOrdinal,
    reason,
    ...(opts?.includeSnapshot !== undefined ? { includeSnapshot: opts.includeSnapshot } : {}),
  })
}

/**
 * 取消订阅指定 session 的 live 事件流（runtime-message-bus slice）。
 *
 * ack 型（reply message.status，ReplyPayloadMap['session.unsubscribe']=void）。
 * 取消订阅的副作用由后续 live 事件停发体现——renderer 不读 reply payload。
 */
export function unsubscribe(sessionId: string): Promise<void> {
  return command('session.unsubscribe', { sessionId })
}

/**
 * 回水位（`client.ack`，chat-log conflation-ack 枝 K1 / api.md「命令」节）。
 *
 * 无 reply 的 fire-and-forget：不经 `command`（不占 pending id、不等回执）。runtime 出站层据此
 * 判定消费方滞后并合并同块 delta——合并只依据这个 ack 事实，不依据任何时间量（ADR-0190）。
 *
 * 返回 false = WS 非 OPEN 未送出（调用方无需处理：下一次水位前进时会再报一次）。
 */
export function ackWatermark(sessionId: string, watermark: number): boolean {
  return send({ type: 'client.ack', payload: { sessionId, watermark } })
}

// ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写（从 main IPC 迁 WS）──
/** 写入粘贴截图（base64→attachments/tmpdir）。安全校验在 runtime sessionService.writeImage */
export function writeImage(payload: {
  sessionId: string
  base64: string
  mimeType: string
  name: string
}): Promise<{ path: string; fileName: string; displayName: string; id: string; persisted: boolean }> {
  return command('session.writeImage', payload)
}
/** 迁移 landing tmpdir 图片到 attachments。安全校验在 runtime sessionService.migrateImage */
export function migrateImage(payload: {
  fromPath: string
  sessionId: string
  fileName: string
}): Promise<{ path: string }> {
  return command('session.migrateImage', payload)
}
// [消息域重构] writeSegments 已删除：segments.json sidecar 由 runtime 受理时直写
// （segments 快照随 delivery.submit 载荷上网），前端不再有 sidecar 写入口。

/** 删除 attachments 附件文件（mobile 债务 W2：壳层移除附件后同步清理 runtime 落盘）。
 *  只收 fileName 不收 path（防路径穿越）；removed=false + reason 是 runtime 裁决不是错误。 */
export function removeAttachment(payload: {
  sessionId: string
  fileName: string
}): Promise<ServerMessageMap['session.removeAttachment:result']> {
  return command('session.removeAttachment', payload)
}

// ── session-trace（design D4，trace-ui 单元）──
/**
 * 拉取 session trace 条目清单全量快照（session.getTraceEntries 端口，A1 混合路由：
 * 活跃 session 走 RPC get_entries + 文件首行补 header；非活跃/降级走 JSONL 直读）。
 * reply payload = ServerMessageMap['session.traceEntries']（source/header/entries/
 * malformed/sessionEnd/leafId，结构镜像 runtime SessionTraceSnapshot）。增量路径不走本函数
 * （server-push session.traceEntryAppended，由 useSessionTrace 订阅 events 合并）。
 */
export function getTraceEntries(
  sessionId: string,
): Promise<import('@taiji/shared').ServerMessageMap['session.traceEntries']> {
  return command('session.getTraceEntries', { sessionId })
}

/**
 * 现取当前 system prompt（session-trace §3.1 失败路径 / D2，C2 前端接线）：仅活跃 session
 * 可用（非活跃无 pi 进程）。reject 时 Error 带 code：session_not_active / session_busy /
 * fetch_current_prompt_timeout（pending.ts 从 error envelope 透传 code，文案映射在组件层）。
 */
export function fetchCurrentSystemPrompt(
  sessionId: string,
): Promise<import('@taiji/shared').ServerMessageMap['session.currentSystemPrompt']> {
  return command('session.fetchCurrentSystemPrompt', { sessionId })
}

// ── 导入 pi 会话（import-session u4，来源设计 docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）──
/**
 * 拉取外部 pi 会话候选列表（打开对话框 / 搜索 / 切目录时调用，renderer 侧 debounce 250ms）。
 *
 * query 匹配字段集（runtime 与 renderer 共同遵守，防止两端裁量漂移）：name ∪ 完整
 * sessionId ∪ uuid 前 6 位短 ID ∪ sourcePath ∪ dirLabel，全部 case-insensitive
 * includes；query.trim() 以 '/' 或 '~' 开头时 UI 切「路径模式」（runtime 无特殊分支，
 * sourcePath 的 includes 匹配天然覆盖）。
 *
 * 「已导入」（alreadyImported）去重由 runtime 保证（D4，默认 TTL 读打标，允许秒级
 * stale）；renderer 只展示标记并禁用导入按钮，不做本地二次判断。
 */
export function importCandidates(request: ImportCandidatesRequest): Promise<ImportCandidatesReply> {
  return command('session.importCandidates', request)
}

/**
 * 执行导入：复制外部 pi 会话文件到太极 sessions 并写 project sidecar（点「导入」）。
 *
 * 去重/幂等由 runtime 在全局导入互斥区内 force 读双检保证（D4）；失败走 error
 * envelope（码见 shared ImportErrorCode，renderer 在对话框内联展示恢复指引）。
 * 成功 reply 的 warning='sidecar_failed' 表示文件已落地但 project 归属未写入，
 * renderer 降级 toast 引导手动归类（不回滚）。
 */
export function importSession(request: ImportRequest): Promise<ImportReply> {
  return command('session.import', request)
}
