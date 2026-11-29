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
 *           （主体一句话 + mono meta），细则进 HoverCard 详情。禁止把会过期的判断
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
 *  第四条 `entry`（channel = 'entry'）不是消息而是状态留痕（appendEntry 纯 custom entry，
 *  不进 LLM 上下文、不进对话流），列在此表是为了让「这个名字属于谁」唯一。
 *
 * ── 长度纪律（user 可见行）─────────────────────────────────────────────
 *
 *  主体 ≤ 40 字符（ui `SystemNotice` 的悬停详情阈值同值）；无界载荷（命令原文、摘要全文、
 *  报告正文、prompt 原文）一律进 `details` 供悬停详情消费，不进 content。历史事故：长命令
 *  把行内两侧渐隐横线挤成 0，形态塌缩（DESIGN §6.1 方案 A）。
 *
 * ── 新增一条系统消息的步骤 ──────────────────────────────────────────────
 *
 *  1. 在下方 SYSTEM_NOTICES 加一项，填完七字段（customType（必要时带 source）/ audience /
 *     channel / display / body / dedupe / owner / trigger）；channel 按上面 agent 段的
 *     判据选（会随时间失真的内容不要填 nextTurn，改在 before_agent_start 里复核后投）；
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
 * 投递形态（三种，判据 = 内容会不会随时间失真）：
 * - `immediate`：空闲同帧 append（触发即达）。用户行与一次性结果回执的标准形态。
 * - `nextTurn`：挂到下一条用户消息，不触发 turn。**只允许承载已发生、不会因后续状态
 *   变化而失真的一次性事实**（例：压缩完成回执）。
 * - `beforeAgentStart`：触发时只记 pending，投递点 = 下一次 `before_agent_start`，投递那
 *   一刻用实时事实（用量 / 当前模型）复核，不成立即丢弃。常驻状态类内容必须用这个——
 *   它的句子在两次投递之间可能变假（2026-11-29 实测一次压缩后仍投「已越阈值」）。
 */
export type SystemNoticeChannel = 'immediate' | 'nextTurn' | 'beforeAgentStart'

/** 主体形态：phrase = 有界短语（user 可见行唯一合法值）；payload = 原文/长文。 */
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
 *   不一致（如 audience=agent 却 display=true）即把内部判断漏给用户；
 * - `body`：user 可见行必须 phrase（机器检查拦 payload）；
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
  /** 投递形态（entry 类型恒 'immediate'——appendEntry 不等待 turn）。 */
  readonly channel: SystemNoticeChannel
  /** 对话流可见性（user 行恒 true；agent 上下文恒 false）。 */
  readonly display: boolean
  /**
   * **用户看到的形态**（不是 content 的长度）：
   * - `phrase`：用户看到一句有界短语（user 行由 content/details 组装；result 行的短语由
   *   core 从 details 折叠派生，其 content 本体可以很长——那是给模型的报告正文，
   *   `display:false` 之后用户看不到它）。
   * - `payload`：用户会看到原文（当前无此形态的登记项，保留给「用户确实要读全文」的场合）。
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
    customType: 'subagent-engine-changed',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: 'before_agent_start（defaultEngine 变化）',
  },
  {
    customType: 'subagent-directive',
    audience: 'agent',
    channel: 'nextTurn',
    // 写侧落 display:false（pi TUI 语义）；taiji 消费侧按表覆写为可见——定向气泡「重开后
    // 仍在」是关键规则 9 的要求，因此这条是「模型可见 + 用户可见」的双读者例外，
    // 覆写点单点在 shared `resolveNoticeDisplay`（解析成功才可见，畸形降级保持隐藏）。
    display: true,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-subagent-workflow',
    trigger: '/subagents message（定向消息留痕）',
  },
  {
    customType: 'goal-context',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: '目标状态变化 / 续跑预算',
  },
  {
    customType: 'goal-context-exceeded',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-goal',
    trigger: '目标预算触顶',
  },
  {
    customType: 'todo-context',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-todo',
    trigger: 'before_agent_start（待办摘要）',
  },
  {
    customType: 'plan-context',
    audience: 'agent',
    channel: 'nextTurn',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-plan',
    trigger: '计划模式动作 / 恢复',
  },
  {
    customType: 'plan-context-exceeded',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-plan',
    trigger: '计划修订轮次超限',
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
  {
    customType: 'taiji:model-select',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'none',
    owner: '@zhushanwen/pi-host-internals',
    trigger: 'model_select（转发给 runtime 合成行）',
  },
  {
    customType: 'pi-scheduler:dispatched',
    audience: 'agent',
    channel: 'immediate',
    display: false,
    body: 'payload',
    dedupe: 'entry-marker',
    owner: '@zhushanwen/pi-scheduler',
    trigger: '定时任务到期 tick',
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
