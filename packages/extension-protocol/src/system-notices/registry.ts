/**
 * 对话流系统消息登记表（单一权威登记处：规则即代码）。
 *
 * 为什么不是文档：这条通道的连接点分散在 20+ 扩展包与 runtime 三层（写侧 sendMessage /
 * delivery-port，读侧 shared 覆写 + core 分诊 + ui SystemNotice 渲染），任何一份人读文档
 * 都会在下一个扩展里腐化。登记表放在代码里，新增一条系统消息 = 加一行登记；没有登记的
 * customType 进不了对话流（`scripts/check-system-notice-contract.mjs` 在 pre-commit 拦）。
 *
 * ── 通道三分（判据是「受众」，不是「重不重要」）────────────────────────────
 *
 *  `user`   给人看的状态播报。必须 **立即送达**（`{triggerTurn:false}` 无 deliverAs：
 *           pi 空闲时同帧 append + emit，消息立刻出现在对话流），文案必须 **有界短语**
 *           （主体一句话 + mono meta），细则进 HoverCard 详情。
 *           合法例外 = `channel:'steer'` + `body:'payload'` 的**原文派发行**：到期定时任务
 *           （载荷 = 用户自己写的 task prompt）与跨会话 send_to_session（载荷 = 另一会话
 *           agent 的文本），两者都必须唤醒目标 agent，读者要的是原文而非状态摘要；
 *           `{deliverAs:'steer', triggerTurn:true}` 是唯一正确形态。除该形外 user 行恒为
 *           immediate + phrase。
 *           禁止把会过期的判断
 *           （「到阈值了」「建议压缩」）挂进 `nextTurn` 队列——队列要等用户下一条消息才
 *           drain，届时事实已变，读者看到的是过去的判断。禁止把操作指引（给 agent 的
 *           自查清单、命令原文）写进 user 主体——那不是用户要读的东西。
 *
 *  `agent`  给模型看的上下文注入，`display:false`：作为 custom role 上下文注入本轮上下文，
 *           不进对话流。两条投递路径，判据是「内容会不会随时间失真」：
 *           - **常驻类型**（阈值自查 / 模型可用性 / 窗口触线）→ 投递点 = `before_agent_start`，
 *             触发时只记 pending，**投递那一刻用实时事实复核**，不成立即丢弃。禁止走
 *             `nextTurn` 队列：队列要等下一次 prompt 才 drain，中间发生的压缩 / 再切模型
 *             会让句子变成假话（2026-11-29 实测一次压缩后仍投「已越阈值」）。
 *           - **一次性事实**（压缩完成回执这类终局记录）→ 可走 `nextTurn`，因为它的内容
 *             是已发生的事实，不随后续状态变化而失真。
 *           文案里的用量数字一律**不写**（留配置常量与对投递时刻仍成立的关系陈述）。
 *
 *  `result` 结果语义（完成 / 失败 / 终局）。走即时送达 + `display` 按读者定：用户可见的
 *           结果行保留；同一事实已有结构化呈现（压缩分界行）时不再重复可见。去重靠
 *           delivery-port 账本或 entry marker，不靠时间窗。
 *
 *  第四条 `entry`（audience = 'entry'）不是消息而是状态留痕（appendEntry 纯 custom entry，
 *  不进 LLM 上下文、不进对话流），列在此表是为了让「这个名字属于谁」唯一。
 *
 *  第五条 `liveOnly`（runtime 推送 → renderer 直插对话流的提示条，pi-respawn-notice）
 *  **不在本表管辖**：它不经 pi custom_message、无 session entry，`resolveNoticeDisplay`
 *  结构性看不到它，可见性由 core chat store 的 liveOnly 标记直接决定。把它登记进来等于把
 *  「渲染层直插」误当「通道写点」——表只收经过 pi sendMessage / appendEntry 的消息。
 *
 * ── 长度纪律（user 可见行）─────────────────────────────────────────────
 *
 *  主体 ≤ 40 字符（ui `SystemNotice` 的悬停详情阈值同值）；无界载荷（命令原文、摘要全文、
 *  报告正文）一律进 `details` 供悬停详情消费，不进 content。例外 = `channel:'steer'` 的到期
 *  派发行（载荷 = 用户自己写的 task prompt，读原文就是目的，见 user 段）。历史事故：长命令
 *  把行内两侧渐隐横线挤成 0，形态塌缩（DESIGN §6.1 方案 A）。
 *
 * ── 新增一条系统消息的步骤 ──────────────────────────────────────────────
 *
 *  1. 在下方 SYSTEM_NOTICES 加一项，填完七字段（customType（必要时带 source）/ audience /
 *     channel / display / body / dedupe / owner / trigger）；channel 按上面 agent 段的
 *     判据选（会随时间失真的内容不要填 nextTurn，改在 before_agent_start 里复核后投）；
 *     agent 行若确需对用户可见，另填 `dualReader:true`（唯一合法形，见字段注释）；
 *  2. 写侧（扩展或 subagent-core）只 import 本表的 customType 常量，不写裸字面量；
 *  3. 读侧需要的判别（display 覆写、ui 分诊）用 `systemNoticeOf()` 查表，不各自维护集合；
 *  4. 跑 `node scripts/check-system-notice-contract.mjs` 与
 *     `pnpm exec vitest run scripts/__tests__/check-system-notice-contract.test.mjs`。
 *
 * 代码即规范：字段名与注释就是约束本体，字段之外没有第二条规则。
 */

/** 受众/通道三分（语义见文件头；`entry` = 状态留痕，不产生用户可见消息）。 */
export type SystemNoticeAudience = 'user' | 'agent' | 'result' | 'entry'

/**
 * 投递形态（四种，判据 = 内容会不会随时间失真 + 读者要不要本 turn 就看到）：
 * - `immediate`：空闲同帧 append（触发即达）。用户行与一次性结果回执的标准形态。
 * - `nextTurn`：挂到下一条用户消息，不触发 turn。**只允许承载已发生、不会因后续状态
 *   变化而失真的一次性事实**（例：压缩完成回执）。
 * - `beforeAgentStart`：触发时只记 pending，投递点 = 下一次 `before_agent_start`，投递那
 *   一刻用实时事实（用量 / 当前模型）复核，不成立即丢弃。常驻状态类内容必须用这个——
 *   它的句子在两次投递之间可能变假（2026-11-29 实测一次压缩后仍投「已越阈值」）。
 * - `steer`：`{deliverAs:'steer', triggerTurn:true}` 直投——busy 时插入当前 turn、idle 时
 *   开新 turn，**必然成 turn**（与 nextTurn 的分界：nextTurn 要等用户下一条消息才 drain，
 *   可能无限期不送达）。用于「载荷必须被模型本 turn 就看到」的场合：到期任务执行、审批
 *   中断后的恢复指引。user 行的 steer 形必须配 `body:'payload'`（载荷即消息本体）。
 */
export type SystemNoticeChannel = 'immediate' | 'nextTurn' | 'beforeAgentStart' | 'steer'

/**
 * 主体形态：
 * - `phrase`：有界短语。user 行的标准值（机器检查拦其余形态）。
 * - `payload`：原文/长文。agent 行恒此值；user 行仅限 `channel:'steer'` 的原文派发行
 *   （到期 task prompt / 跨会话 send_to_session 文本，读原文就是目的）。
 */
export type SystemNoticeBody = 'phrase' | 'payload'

/**
 * 去重机制（枚举即清单，没有第四种）：
 * - `port-ledger`：delivery-port 投递账本（幂等键 + 对账补投），结果语义标准形态；
 * - `entry-marker`：session 内 custom entry 标记（跨 reload / 进程重启有效）；
 * - `render-signature`：渲染层签名去重（无 entry 载体的广播行）；
 * - `none`：事件本身一次性（每事件至多一条）或由 pi 的队列语义天然保证。
 */
export type SystemNoticeDedupe = 'port-ledger' | 'entry-marker' | 'render-signature' | 'none'

/**
 * 单条登记。
 *
 * 字段的每一项都对应一处会被机器检查或消费侧读取的事实，不是为了写说明：
 * - `customType`：跨进程词表（写侧 / runtime / core / ui 共用）；
 * - `audience` / `channel` / `display`：三元组共同决定「谁看得见、什么时候看得见」，三者
 *   不一致（如 audience=agent 却 display=true）即把内部判断漏给用户——agent 行可见的唯一
 *   合法形态是 `dualReader:true`（覆写单点在 shared `resolveNoticeDisplay`）；
 * - `body`：user 行默认 phrase；`payload` 仅限 channel='steer' 的到期派发行（机器检查拦）；
 * - `dedupe`：同一事实重复呈现的唯一防线（禁止用时间窗补偿）；
 * - `owner`：写侧所在包，改文案时先看它；`trigger`：投放时机（事件名或命令入口）。
 */
export interface SystemNoticeRegistration { // oe-exempt:20261231:framework:跨侧词表契约（写侧扩展 / runtime / core / ui 共同消费），契约层单实现合法
  /** 跨进程 customType 词表（写侧 sendMessage / appendEntry 的 customType 值）。 */
  readonly customType: string
  /**
   * 同一 customType 下按 `details.source` 再分用途（可选）。
   *
   * 为什么保留这个判别而不是拆成多个 customType：`smart-context` 同时承载用户可见提醒、
   * 模型上下文注入、压缩结果回执与 runtime 分诊用的落盘信号四类，拆值会同时改动 runtime
   * 分诊读侧与历史 session 的重放语义；`details.source` 判别的代价只是「登记键是二元组」，
   * 消费侧查表用 `systemNoticeOf(customType, source)`，规则仍然唯一。
   */
  readonly source?: string
  /** 谁读这条：user 可见行 / agent 上下文 / 结果回执 / 纯状态留痕。 */
  readonly audience: SystemNoticeAudience
  /**
   * 双读者例外（可选，缺省 false）：`audience:'agent'`（内容是给模型的上下文注入）却
   * **同时对用户可见**。`display:true` 的 agent 条目只有这一种合法形态，可见性覆写单点在
   * shared `resolveNoticeDisplay`（解析成功才放行，畸形降级保持隐藏）。
   * 为什么是表内字段而不是检查脚本/测试里的例外清单：清单放消费侧 = 同一事实两份记录
   * 各自演化；放表里则「谁双读者」由写侧登记时显式声明，门与测试都按本字段判，新增越权
   * `display:true` 的 agent 条目两边同时红。当前唯一登记项 = subagent-directive（定向气泡
   * 「重开后仍在」，关键规则 9）。
   */
  readonly dualReader?: boolean
  /** 投递形态（entry 类型恒 'immediate'——appendEntry 不等待 turn）。 */
  readonly channel: SystemNoticeChannel
  /** 对话流可见性（user 行恒 true；agent 上下文恒 false，双读者例外见 dualReader）。 */
  readonly display: boolean
  /**
   * **用户看到的形态**（不是 content 的长度）：
   * - `phrase`：用户看到一句有界短语（user 行由 content/details 组装；result 行的短语由
   *   core 从 details 折叠派生，其 content 本体可以很长——那是给模型的报告正文，
   *   `display:false` 之后用户看不到它）。
   * - `payload`：用户会看到原文。agent 行恒此值；user 行仅 `channel:'steer'` 的原文派
   *   发行列（到期 task prompt 见 pi-scheduler:dispatched；跨会话 agent 文本见
   *   session-manager:cross-session-send）。
   *
   * 所以 result 类登记项填 `phrase` 是准确的：长 content 不违背它，因为可见形态不是它。
   */
  readonly body: SystemNoticeBody
  /** 去重机制。 */
  readonly dedupe: SystemNoticeDedupe
  /** 写侧包名（改文案时定位用）。 */
  readonly owner: string
  /** 投放时机（pi 事件名 / 用户命令 / 终局回调）。 */
  readonly trigger: string
}

/**
 * 全部系统消息登记（顺序 = 读者认知序：用户可见 → 结果 → agent 上下文 → 状态留痕）。
 *
 * 每项的 `customType` 都是 `as const` 字面量，常量由本表导出后再由各包 import——
 * 写侧永不持有裸字面量，值漂移结构性不可能。
 */
export const SYSTEM_NOTICES = [
  // ── user：对话流可见的状态播报（立即送达 + 有界短语）────────────────────
  {
    customType: 'smart-context',
    source: 'threshold-reminder',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-smart-context',
    trigger: 'agent_settled（越过提醒档位；同一事实另有 agent 行）',
  },
  {
    customType: 'smart-context',
    source: 'compact-failed',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-smart-context',
    trigger: '后台压缩终局（inflated / dropped / empty / error）',
  },
  {
    customType: 'smart-context',
    source: 'compact-start-failed',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: '/compact 命令（启动失败回执）',
  },
  {
    customType: 'smart-context',
    source: 'compact-busy',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: '/compact 命令（后台任务进行中的幂等回执）',
  },
  {
    customType: 'background-bash',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/pi-base-tool-enhance',
    trigger: '后台 bash 终态边沿',
  },
  // MF-1 回归锁：写侧 engine-awareness.ts 的 sendMessage 落 `display:true`（改造前透传
  // 可见），误登记成 agent/false 会让这条从对话流消失。正文收敛为有界短语（from → to），
  // 事实（source/from/to）进 details；原三行正文里的模型清单指路不是用户要读的东西，且同一
  // handler 已把 <current_subagent_engine> / <available_<engine>_models> 段渲染进 system
  // prompt——删掉不丢信息。无 entry marker、无端口账本，去重靠「事件本身一次性」。
  {
    customType: 'subagent-engine-changed',
    source: 'engine-change',
    audience: 'user',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'none',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: 'before_agent_start（defaultEngine 变化；sendMessage 无 triggerTurn 同帧 append）',
  },
  // MF-2 回归锁：写侧 scheduler runtime.ts 落 `display:true` 且 SKILL.md 逐字记载该契约
  // （content = task.prompt 原文）。载荷是用户自己写的定时任务 prompt——读者要原文，故
  // body:'payload'；steer + triggerTurn 是「到期必须唤醒 agent 执行」的唯一正确形态；
  // 去重靠 delivery-port 幂等键 ${taskId}:${epoch}（失败 forget，下 tick 取新键重试）。
  {
    customType: 'pi-scheduler:dispatched',
    audience: 'user',
    channel: 'steer',
    display: true,
    body: 'payload',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/pi-scheduler',
    trigger: '定时任务到期 tick（port.deliver，幂等键 ${taskId}:${epoch}；SKILL.md 成文契约）',
  },
  // 跨会话 agent 文本：send_to_session 的载荷就是要被目标 agent 处理的原文，与到期派
  // 行同属 user+payload+steer 合法形；display:true 让 pi TUI 与 taiji 两链路同显。
  // 来源标注只进 details（不进 content/LLM），去重由 claim 的 notifyId 承担，故 dedupe:none。
  {
    customType: 'session-manager:cross-session-send',
    audience: 'user',
    channel: 'steer',
    display: true,
    body: 'payload',
    dedupe: 'none',
    owner: 'pi-session-manager',
    trigger: 'rpc-command:__taiji_cross_session_send__',
  },
  // ── result：结果语义（用户可见 + 模型可见）──────────────────────────────
  {
    customType: 'subagent-bg-notify',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/subagent-core',
    trigger: '子代理轮终 / 关闭边沿',
  },
  // subagent 组交付通知（subagent-domain-redesign §6.2 M2）：组内全部成员落定后的有界合并
  // 通知（content ≤4KB 索引行 + 文件绝对路径，正文全文进交付文件）。结果语义走投递端口
  // 确认式送达（幂等键 group-done:<groupId>:<事实指纹>——全体成员事实键 id:epoch:round
  // 排序 canonical JSON sha256，宿主中断/重开族停因加第 4 维；事实派生不由序号派生），
  // steer 档唤醒会话（组结果要触发回合
  // 让模型继续消费）。同族 result 行（subagent-bg-notify）同款形态。
  {
    customType: 'subagent-group-notify',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/subagent-core',
    trigger: 'subagent 组全体成员落定（事实指纹幂等交付）',
  },
  {
    customType: 'workflow-result',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: 'workflow run 收敛',
  },
  {
    customType: 'managed-session-notify',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/pi-session-manager',
    trigger: 'watch 应答 settle / 死亡',
  },
  // quota-watch 完成通知（provider-aggregation 守望）：结果语义走投递端口确认式送达
  // （幂等键 quota-watch:<sessionId>:<startedAtMs>——startedAtMs 防 pid 复用判重吞消息），
  // steer 档唤醒会话（结果要触发一个回合让模型继续原任务）。失败收尾（first-query-failed
  // / poll-failed / no-result）同 customType 同通道。契约面 = contracts/quota-watch__finished.ts
  // （isCompleteNotify: true，完成通知对拍两向登记）。
  {
    customType: 'quota-watch:finished',
    audience: 'result',
    channel: 'immediate',
    display: true,
    body: 'phrase',
    dedupe: 'port-ledger',
    owner: '@zhushanwen/pi-provider-aggregation',
    trigger: '守望子进程 exit 边沿 / 重启对账补送（port.deliver，steer 档）',
  },
  // 压缩完成回执：分界行（compactionSummary entry → ui 的行）已经是用户侧的唯一呈现，
  // 本条只留模型侧事实回执（display:false）。同一事实两份可见文案同屏 = 2026-11-29 用户
  // 报的重复问题之一，在此结构性消除。
  {
    customType: 'smart-context',
    source: 'compact-complete',
    audience: 'agent',
    channel: 'nextTurn',
    display: false,
    body: 'payload',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-smart-context',
    trigger: '后台压缩落盘成功',
  },
  // 落盘信号（runtime 分诊用）：不是消息，只是「entry 已 append」的事实帧。
  {
    customType: 'smart-context',
    source: 'compaction-entry-appended',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: 'appendCompaction 成功回调',
  },
  // ── agent：仅模型可见的上下文注入（nextTurn + display:false）────────────
  {
    customType: 'smart-context',
    source: 'agent-threshold-reminder',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-smart-context',
    trigger: 'agent_settled（越过提醒档位，与用户行同点投放）',
  },
  {
    customType: 'smart-context',
    source: 'model-switch',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: 'model_select（跨排除边界）',
  },
  {
    customType: 'smart-context',
    source: 'model-downshift',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: 'model_select（切小窗口且已触线）',
  },
  {
    customType: 'subagent-directive',
    audience: 'agent',
    channel: 'immediate',
    // 写侧落 display:false（pi TUI 语义）；taiji 消费侧按表覆写为可见——定向气泡「重开后
    // 仍在」是关键规则 9 的要求，因此这条是「模型可见 + 用户可见」的双读者例外，
    // 覆写点单点在 shared `resolveNoticeDisplay`（解析成功才可见，畸形降级保持隐藏）。
    // 合法性由本字段 dualReader 显式声明（检查脚本与登记表测试同判据，无第二份例外清单）。
    dualReader: true,
    display: true,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: '/subagents message（空闲路径无 deliverAs 同帧 append 留痕；streaming 路径入 pi 内存 nextTurn 队列、不落 entry）',
  },
  // fork 会话一次性提示（subagent-domain-redesign §6.6 U1）：taiji fork 是两个 pi 进程，
  // 主会话在跑的 record 归主进程所有，fork 侧永远收不到它们的完成通知——在 fork 的首个
  // run 起手注入一条 display:false 上下文提示（你是 fork；任务在主会话；收不到结果；不用
  // 关心），让模型不按「通知还在路上」的错误前提行动。before_agent_start 返回 message
  // 落盘为 custom_message entry，禁止 systemPrompt（整段替换语义，C-pi-09）。
  // 「只注入一次」的标记 = 这条 entry 本身（消息即标记，无第二份 marker 写点——双写在
  // 崩溃窗会分叉成永久静默）；fork 链继承源 session 的 entries，判重靠切片内
  // details.sessionId === 当前 sessionId 作用域过滤（写点常量经 SSOT import，值
  // 不可静态求值 → R2 跳过，人工复核：display:false 与 agent 行一致）。
  {
    customType: 'subagent-fork-notice',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: 'before_agent_start 返回值（fork 会话首 run；消息即标记，details.sessionId 去重）',
  },
  {
    customType: 'goal-context',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: 'before_agent_start 返回值（目标状态摘要；/goal 命令与 agent_end 另走 sendMessage deliverAs:steer|followUp，同 customType）',
  },
  // quota-watch 可守望提醒（provider-aggregation 守望）：一次性事实（正文只陈述已发生的
  // 路由判定，不写用量数字——agent 受众既有要求），走 immediate + triggerTurn:false 静默
  // 注入（进模型上下文、不触发回合、不进对话流）。去重 = 写侧按（会话 × 路由 × provider）
  // 边沿触发（端点从「未被额度挡下」变「被挡下」只提醒一次），非通道机制，故 dedupe:none。
  // 契约面 = contracts/quota-watch__hint.ts。
  {
    customType: 'quota-watch:hint',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-provider-aggregation',
    trigger: 'route 求值（部分回落的额度边沿；sendMessage display:false + triggerTurn:false）',
  },
  {
    customType: 'goal-context-exceeded',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: 'before_agent_start 返回值（上下文用量触顶，投递时实时复核）',
  },
  {
    customType: 'todo-context',
    audience: 'agent',
    channel: 'beforeAgentStart',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-todo',
    trigger: 'before_agent_start 返回值（待办摘要 / agent_end 延迟 steer 同通道）',
  },
  {
    customType: 'plan-context',
    audience: 'agent',
    channel: 'steer',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-plan',
    trigger: '计划模式动作 / 恢复（sendMessage {deliverAs:"steer", triggerTurn:true}，无 nextTurn 队列形）',
  },
  {
    customType: 'structured-output:retry-reminder',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-structured-output',
    trigger: 'turn_end（校验失败）',
  },
  // ── entry：纯状态留痕（appendEntry，不进 LLM 上下文也不进对话流）────────
  {
    customType: 'smart-context:fired',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-smart-context',
    trigger: '提醒档位已投放（跨 reload 恢复用）',
  },
  {
    customType: 'cache-probe',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-cache-probe',
    trigger: '前缀指纹采集',
  },
  {
    customType: 'taiji:system-prompt',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-system-prompt-trace',
    trigger: 'system prompt 变更留痕',
  },
  {
    customType: 'taiji.client-msg-id',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-host-internals',
    trigger: 'clientUuid ↔ userEntryId 映射',
  },
  {
    customType: 'subagent-identity',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/subagent-core',
    trigger: '子代理 session 头 identity 落盘（session-reader 磁盘重建读取）',
  },
  {
    customType: 'subagent-record',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/subagent-core',
    trigger: '子代理记录落盘',
  },
  {
    customType: 'workflow-record',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/subagent-core',
    trigger: 'workflow 运行记录落盘',
  },
  {
    customType: 'goal-state',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: '目标状态迁移',
  },
  {
    customType: 'goal-history',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: '目标历史归档',
  },
  {
    customType: 'plan-state',
    audience: 'entry',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-plan',
    trigger: '计划状态迁移',
  },
] as const satisfies ReadonlyArray<SystemNoticeRegistration>

/** 表项类型（字面量收窄：消费方按 customType 得到精确联合，防拼写漂移）。 */
export type SystemNoticeEntry = (typeof SYSTEM_NOTICES)[number]

/** 表内 customType 字面量联合。 */
export type SystemNoticeCustomType = SystemNoticeEntry['customType']

/** 登记键 = (customType, source)。 */
function sameKey(entry: SystemNoticeRegistration, customType: string, source?: string): boolean {
  if (entry.customType !== customType) return false
  // source 判别：表项声明了 source 时必须逐字相等；未声明 source 的表项只匹配「无 source」
  // 查询（不允许一条未分类消息借用已分类用途的登记）。
  return (entry.source ?? undefined) === (source ?? undefined)
}

/**
 * 按 (customType, source) 查表 → 登记项；未登记返回 undefined。
 *
 * 消费侧唯一查表入口：禁止在别处维护 customType 集合（集合与表双轨正是本表要消灭的
 * 漂移源）。`source` 取自消息 details.source（pi custom_message 的 details 原样透传）。
 */
export function systemNoticeOf(customType: string, source?: string): SystemNoticeEntry | undefined {
  return (SYSTEM_NOTICES as ReadonlyArray<SystemNoticeRegistration>).find((entry) =>
    sameKey(entry, customType, source),
  ) as SystemNoticeEntry | undefined
}

/** 特定受众的子集（运行时校验与机器检查共用，避免各消费侧再写过滤条件）。 */
export function systemNoticesOf(audience: SystemNoticeAudience): ReadonlyArray<SystemNoticeEntry> {
  return SYSTEM_NOTICES.filter((entry) => entry.audience === audience)
}

/**
 * 双读者例外判定（唯一判据，消费侧不各自维护例外清单）。
 *
 * 合法形态只有一种：audience='agent' + display:true + 表内显式 `dualReader:true`。
 * 机器检查（scripts/check-system-notice-contract.mjs R3）与登记表测试按本函数同判据，
 * 「谁对用户可见」从此只有表里一处声明。
 */
export function isDualReaderNotice(entry: SystemNoticeRegistration): boolean {
  return entry.audience === 'agent' && entry.display && entry.dualReader === true
}
