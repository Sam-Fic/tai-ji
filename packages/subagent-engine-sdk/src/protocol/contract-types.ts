// src/protocol/contract-types.ts
//
// 引擎侧契约类型 SSOT（协议两侧不许各写一份；core 反向 re-export 保上层消费方）。
// 设计权威源：docs/architecture/subagent-engine-protocolization.md §3.5.1 D7 类型闭包表 +
// impl-plan §2.1「类型闭包处置」。
//
// 搬运口径（逐字对照，结构等价、零 core import）：
//   - AgentEvent / AgentUsage / AgentUsageTotal / ToolCallResult / ToolCall /
//     InternalToolCall / Turn ← core execution/assembly/types.ts（2026-09-09 实测 :164-:313）
//   - ReplayedTurn / SessionView / EngineHandleData / EngineCapabilities / ProbeReport /
//     AgentOutcome ← core execution/engine/types.ts
//   - AgentFailureKind / AgentOutcomeUsage（core 名 AgentUsage，orchestration 版）/
//     ToolCallEntry / AgentCallOpts 子集 ← core orchestration/models/types.ts
//   - WorktreeHandle ← core execution/assembly/types.ts:349（SDK 结构等价副本——设计 §3.5.1
//     点名「AgentCallOpts.worktree 的 WorktreeHandle 即这类副本」）
//
// ==================== 字段归属判据 1-7（协议宪法·字段侧；新增 wire 字段依序裁决，
// 先到先定。条文全文 = engine-protocol.ts 头注；删改史与判据 why =
// docs/adr/decisions.md ADR-0071） ====================
// 1. 引擎不消费它，任务能否正确完成？能 → 宿主自持不上协议。
// 2. 「任务是什么」（what→task）还是「在什么环境跑/怎么跑」（where/how→ctx）？
// 3. 引擎能否自行推导该环境值且与宿主恒等？能 → 不上协议；不能（推导分叉）→ ctx。
// 4. （绝对条款）同一语义不得 task/ctx 双写——wire 层同名键交集恒空（编译断言锁）。
// 5. （能力绑定）字段有效性依赖能力位时双向回指（先例 streamMode↔eventGranularity）。
// 6. （键三分类）advisory（忽略无语义影响，直接 additive）/ degradable（设计内静默
//    降级：缺省最弱档 + 判据 5 回指 + 预检豁免）/ behavior（忽略会静默改变任务语义：
//    必须绑定能力位 + 宿主派发前预检；先例 resume↔conversation gate、forkSource）。
//    判别式：「旧引擎静默忽略此键，宿主会发现吗？该降级是设计内吗？」
// 7. （能力位消费点登记）每个能力位登记消费点与 wire 载体，执行通道缺失如实登记；
//    未登记位 = 违宪（首个登记条目 = steer）。
//
// 演进政策（字段侧）：新增字段/事件变体/方法/通道过新增门槛（消费方 + 降级路径 +
// 能力位绑定三件齐）才进协议，无消费方不进协议；A 型同形改名默认 additive 双读 +
// major 清除，B 型机制替换同批合法（对端同仓 + ADR 登记）——三条全文见
// engine-protocol.ts 头注，minor 协商触发条件见 ADR-0071。
//
// 新轴五触点清单（新增能力位；触发需求前不落代码，C 型纪律）：①本文件
// EngineCapabilities 加可选键 + 缺省最弱档注释；②core↔SDK 双向断言与存量必填保持绿；
// ③core 两表各登各的（CONSERVATIVE_CAPABILITIES 保守缺省值 / CAPABILITY_ENUMS 值域，
// 缺一即 undefined 透传 + gate 放行；boolean 轴例外走 maxTurns 先例：ENUMS 不登 +
// 键集锁 B Exclude 扩位 + boolean 专用解析分支，详见 engine-protocol.ts 头注）；④gate 判据比较最弱档字面值（键集锁兜底）；
// ⑤pi-host-binding 能力位快照同步登记。
//
// ==================== 未知成员宽容语义四行（运行时半边，与编译期词表锁互补；
// 条文权威 = ADR-0071；本文件承载①④，②落 methods.ts 头注，③落 reverse-channels.ts
// 头注）====================
// ① 未知 event.type → 旧宿主 reducer default no-op 安全落空——逐变体 noop-safe:
//    论证标记登在下方 AGENT_EVENT_TYPE_NAMES 词表成员行（U2 已实装，标记检查 =
//    contract-closure.test.ts「noop-safe 标记检查」），此处只引用不复述论证内容。
// ④ 未知可选键 → advisory 忽略（判据 6 第一档：忽略无语义影响，直接 additive）；
//    behavior 键必有门（宿主派发前预检），不存在「无门依赖」的 behavior 键——与
//    判据 6 呼应：宽容只覆盖 advisory/degradable，behavior 靠预检不靠容忍。
// 引擎义务传导 = docs/extensions/subagents/engine-development-guide.md（②的应答义务
// 条目）+ docs/constraints.json C-proc-24（scope/触发描述双登记）。
//
// core 域类型（ExecutionRecord / Turn 的宿主内部态消费）留 core；SDK 侧一切类型为
// 结构等价形态，漂移由双向可赋值断言（AssertMutuallyAssignable）在 typecheck 期抓出
// ——core 侧断言挂靠归 W2（本文件导出该类型助手供其复用），SDK 侧样板见
// src/__tests__/contract-closure.test.ts。

// ============================================================
// 断言助手（W2 core 侧双向可赋值断言复用）
// ============================================================

/**
 * 双向可赋值断言：`type _A = AssertMutuallyAssignable<CoreX, SdkX>` 结果必须为 true。
 * 任一方向不可赋值（字段缺失 / 可选性漂移 / 联合分支不齐）结果为 never → 编译失败。
 * 用法（core 侧 W2 挂靠）：
 *   import type { AssertMutuallyAssignable } from "@zhushanwen/subagent-engine-sdk";
 *   type _CoreSdkAgentEvent = AssertMutuallyAssignable<CoreAgentEvent, SdkAgentEvent>;
 *   const _assert: _CoreSdkAgentEvent = true;
 */
export type AssertMutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;

// ============================================================
// 事件范围（AgentEvent 及其字段型）
// ============================================================

/** token 用量（message_end 单条消息增量）。← core execution/assembly/types.ts AgentUsage。 */
export interface AgentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 本 message 的成本（USD）。无成本数据时缺省。 */
  cost?: number;
}

export interface AgentUsageTotal extends AgentUsage {
  /** 四项之和。派生时不再手工求和。 */
  total: number;
  /** 累计成本（USD）。无成本数据时为 0。 */
  cost: number;
}

/** tool 调用结果（tool_end 携带，含 structured-output 的 details）。 */
export interface ToolCallResult {
  content?: unknown[];
  details?: unknown;
}

/** tool 调用（导出的纯净数据形状，不含内部状态机）。 */
export interface ToolCall {
  toolName: string;
  args?: unknown;
  result?: ToolCallResult;
  isError?: boolean;
}

/** 内部 ToolCall：追加 _status 进行中标记与 startedTs（reducer 内部态，跨边界导出前 strip）。 */
export interface InternalToolCall extends ToolCall {
  _status: "running" | "done" | "failed";
  /** tool_start 到达时的墙钟时间戳（Date.now()，ms）。 */
  startedTs: number;
}

/** 一个 turn 的完整内容（reducer turns[] 的元素）。 */
export interface Turn {
  /** 本 turn assistant 正文（text_delta 流式累积，完整）。 */
  text: string;
  /** 本 turn 推理（thinking_delta 流式累积，完整）。 */
  thinking: string;
  /** 本 turn 工具调用（InternalToolCall：含完整 result + _status 进行中标记）。 */
  toolCalls: InternalToolCall[];
  /** 本 turn message_end 的 token 增量（聚合得 usage 总量）。 */
  usageDelta?: AgentUsage;
  /** turn_end 是否已到达。false=正在进行；true=已结束。 */
  closed: boolean;
  /** turn_end 到达时的墙钟时间戳（Date.now()，ms）。 */
  closedTs?: number;
}

/**
 * 引擎事件（10 种，协议 event.params.event 逐字序列化——「事件与 handle 序列化逐字
 * 兼容」不变量 3 的类型范围）。语义锚点 = pi（ACP 词汇对照见 core execution/assembly/types.ts 注释）。
 *
 * activity = 纯活性信号：双侧 reducer no-op、不开 turn、不写状态、不落 journal
 * （core event-journal-wiring 对其豁免 append），只承诺「引擎活跃时周期性出现」——供宿主
 * 无进展守护刷新判活（长工具执行期）。节流属生产者实现细节，不进协议承诺。
 *
 * armed = [D3 协议版 P6] schema 强制武装确认回执：引擎在启动期武装断言通过 +
 * 孙进程 spawn 成功后上报一次（仅 native 引擎、仅 schema 任务；emulated 引擎无
 * 孙进程 env/扩展依赖，「武装」概念不适用，恒不上报）。宿主是独立信号源（引擎
 * 自查断言之外的第二道防线——监控信号不与施控同源）：native schema 任务的 run
 * 在等待窗（宿主侧常量）内未收到本事件即 fail-fast。载荷 = 已核验的武装事实
 * （env 变量名 + 必备扩展包名），经宿主落 run 事件 journal（RunArmedEvent.frame）。
 *
 * 每个成员的 type 经 `EventName<"…">` 受词表约束（编译锁①，见下方词表节）。
 */
export type AgentEvent =
  | { type: EventName<"tool_start">; toolName: string; args?: unknown }
  | { type: EventName<"tool_end">; toolName: string; args?: unknown; result?: ToolCallResult; isError?: boolean }
  | { type: EventName<"text_delta">; delta: string }
  | { type: EventName<"thinking_delta">; delta: string }
  | { type: EventName<"turn_end">; summary?: string }
  | { type: EventName<"message_end">; usage?: AgentUsage; error?: string }
  | { type: EventName<"compaction"> }
  | { type: EventName<"activity"> }
  | { type: EventName<"error">; message: string }
  | { type: EventName<"armed">; schemaEnvVar: string; extensionPkg: string }
  | {
      type: EventName<"auto_retry">;
      /** start = 失败尝试结束即将重跑；end = 重试波次收束（成功或最终失败）。 */
      phase: "start" | "end";
      /** 重试波次序号（pi 原生 _retryAttempt，1 起）。 */
      attempt: number;
      /** start 独有：重试上限与退避等待（pi _prepareRetry 发射事实）。 */
      maxAttempts?: number;
      delayMs?: number;
      /** start 携带被重试的错误文本；end 失败波携带最终错误（成功波缺省）。 */
      errorMessage?: string;
      /** end 独有：该波重试最终是否恢复（true = 后续尝试成功，false = 重试耗尽）。 */
      success?: boolean;
      finalError?: string;
    };

// ============================================================
// 事件词表锁（AgentEvent ⟷ AGENT_EVENT_TYPE_NAMES 同源互证）
// ============================================================

/**
 * 事件类型词表（协议事件全集 10 种，运行时 SSOT）：schema 事件 `type.enum` 从本表
 * 派生（schema.ts），测试取值遍历本表（protocol-schema.test.ts / contract-closure.test.ts）
 * ——新增事件变体不再手写第三处。
 *
 * 每个成员必须带一行 `// noop-safe: <论证>`：未知成员宽容语义四行①（ADR-0071）的
 * 逐变体登记——旧宿主 reducer 遇未知 event.type 走 default 分支零写入，标记后写
 * 「本变体被丢弃时状态无损」的一行论证（no-op 安全性属运行时消费语义，不可静态
 * 判定——检查只查标记存在不查内容，落点 contract-closure.test.ts「noop-safe 标记检查」）。
 *
 * 编译锁（漏改任一侧 typecheck 红，且错误指向漏点）：
 *   ① union 侧——成员 type 必须经 `EventName<"x">` 取名（约束 = 本词表）：union 加
 *      成员不登词表 → TS2344 直接落在漏改的成员行；
 *   ② 词表侧——`satisfies readonly AgentEvent["type"][]`：词表加成员不加 union
 *      → 错误直接落在词表漏改的成员行；
 *   ③ 兜底——成员绕过 EventName 约束裸加字面量 → _EventVocabSyncLock 爆红。
 * 新增事件变体的同步点分两层，漏改任一处 typecheck 均红且精确指路（验收 A1 演练
 * 实证）：协议范围两笔（词表 + union）即协议范围全同步——schema enum 与遍历型测试断言
 * 自动跟随；同仓消费方另有两处编译期同步点——journal-replay reducer case（穷尽
 * switch never 检查）与 contract-closure 构造冒烟（Record<AgentEventTypeName,…>
 * 漏键爆红）。不 bump 版本、不改任何引擎（演进政策 additive 面，判据全文见头注）。
 */
export const AGENT_EVENT_TYPE_NAMES = [
  "tool_start", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺 tool 起始占位（显示降级），turn 结构不受损
  "tool_end", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺 result，turn 收尾由 turn_end/message_end 承担
  "text_delta", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺正文增量，不产生半解析状态
  "thinking_delta", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺推理增量，不产生半解析状态
  "turn_end", // noop-safe: 旧宿主 default 分支零写入——丢弃则该 turn 滞留进行态，journal 重放仍按序重建
  "message_end", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺 usage 聚合与结束计量，已累积内容不回滚
  "compaction", // noop-safe: 事件无载荷且现行 reducer 即直接 return——丢弃与处理零差异
  "activity", // noop-safe: 纯活性信号，双侧 reducer 恒 no-op（协议语义见 AgentEvent 头注），丢弃零差异
  "error", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺 lastError 诊断留痕，已写状态不回滚
  "armed", // noop-safe: 旧宿主无武装等待窗消费点（fail-fast 属宿主新增逻辑），丢弃仅缺武装留痕，schema 强制第一道防线（引擎自查断言）不受损
  "auto_retry", // noop-safe: 旧宿主 default 分支零写入——丢弃仅缺重试边界留痕（journal 不可查失败尝试轨迹），轮成败判定与 turns/usage 计账不受损（P5 计账锚在引擎侧收尾快照，不依赖宿主消费本帧）
] as const satisfies readonly AgentEvent["type"][];

/** 词表派生的事件名联合（编译锁②/③的词表侧源；schema enum 与测试取值同源）。 */
export type AgentEventTypeName = (typeof AGENT_EVENT_TYPE_NAMES)[number];

/**
 * 词表约束的事件 type 字面量（编译锁①）：union 成员经 `EventName<"x">` 取名，
 * 词表漏登时 typecheck 错误落在该成员行。类型恒等（解析为同一字面量），
 * 结构与运行时语义零变化。
 */
type EventName<T extends AgentEventTypeName> = T;

// 编译锁③（兜底）：union 成员绕过 EventName 约束裸加字面量 → 本断言赋值处爆红
// （union ⊆ 词表 的精确落点由锁①承担，此处兜住绕过约束的裸写形态）。
// 导出 = noUnusedLocals 跨配置安全（shared 依赖本包后，renderer/runtime 等更严
// tsconfig 的源码闭包会编译到本文件——shared WORKFLOW_RUN_OUTCOME_COVERAGE_LOCK
// 同款先例：「编译锁消费点导出以通过 noUnusedLocals」）。
export const _EventVocabSyncLock: AssertMutuallyAssignable<AgentEvent["type"], AgentEventTypeName> = true;

// ============================================================
// handle / read 视图
// ============================================================

/**
 * EngineHandle 的持久化形态（JSON v1）。协议 run 终态应答 / read 的
 * handle 载荷（引擎不持有宿主运行时引用，data 即全部）。
 */
export interface EngineHandleData {
  v: 1;
  /** 引擎 id（'pi' | 'zcode' | ...）。 */
  engineId: string;
  /** 引擎自定义定位键值。pi = { subagentId?, sessionFile? }；zcode = { sessionId, dbPath }。 */
  sessionRef: Record<string, string>;
  /**
   * journal 绝对路径（read 第②级数据源；宿主读前校验前缀白名单）。缺省 = 无 journal。
   * [池抽象降级 2026-09-13] 原 poolKey 字段已删除——两引擎 poolKey 恒 'shared'
   * （SDK SHARED_POOL_KEY），journal 固定落 engines/<engineId>/shared/，字段零信息量。
   */
  eventsPath?: string;
  /** probe 实测版本（漂移排查锚点）。 */
  engineVersion?: string;
  /** 适配器版本（golden 样本对齐排查）。 */
  adapterVersion: string;
}

/**
 * [v1.x] 冷续 resume 锚点——EngineHandleData 定位键的派生子集（诊断字段
 * v/engineVersion/adapterVersion 不属锚点语义，不随锚点走）。消费点：
 *   - run.params.resume（宿主 → 引擎：冷续重开已 idle 的 session，pi 消费
 *     sessionRef.sessionFile —— 对照 core SpawnResumeOpts.sessionFile 的锚点面）。
 * [H1 U6 已切换] 键切换单批完成（读写端同批），锚点仅经 resume 键携带。
 * 类型层与 EngineHandleData 定位形态的对照由测试断言（Pick 可赋值闭包）锁定。
 */
export interface ResumeAnchor {
  /** 引擎定位键（pi = { subagentId?, sessionFile? }；zcode = { sessionId, dbPath }）。 */
  sessionRef: Record<string, string>;
  /** journal 绝对路径（read 降级链第②级数据源；无 journal 缺省）。 */
  eventsPath?: string;
}

/** Turn → ReplayedTurn：剥离内部态（closed 恒 true——重放物无进行时语义）。 */
export interface ReplayedTurn {
  text: string;
  thinking: string;
  /** 导出的纯净形状（ToolCall，无 _status/startedTs）。 */
  toolCalls: ToolCall[];
  closed: true;
}

/**
 * session 历史的引擎中立视图（协议 read 应答）。降级链三级：①引擎原生读取 →
 * ②宿主 event journal 重放 → ③outcome-only。source 字段是 GUI 降级标记数据源。
 */
export interface SessionView {
  engineId: string;
  sessionId?: string;
  /** turns[] 派生数据（重放/重建产物）。 */
  turns: ReplayedTurn[];
  /** 各 turn usageDelta 聚合。 */
  usage?: AgentUsageTotal;
  source: "native" | "journal" | "outcome-only";
}

// ============================================================
// 能力 / 探针 / 交互
// ============================================================

/**
 * 模型 ref（provider + modelId 二元组）——setModel 正向方法请求/应答与宿主侧
 * 用户覆盖记账共用的模型指向形状（设计 subagent-model-switch §6.2/§7.3）。
 *
 * 刻意用结构化对象而非现役 wire 的字符串 canonical ref（`ctx.model` = "provider/id"）：
 * 切换操作的原生输入范围就是「provider 选了哪个模型」两个独立选择（前端模型选择器 /
 * runtime `model.switch` 均平铺 provider/modelId），字符串拼接形态会在协议两侧各做一次
 * 拆/拼（拆分规则 = provider 含 '/' 时无法无歧义反转），结构化形状让拆装只发生在宿主
 * 编排层单点（U2 组帧时拼 canonical ref、读回执时拆 ref）。
 *
 * 消费方：u-foundation 定形 → U2（宿主编排组帧）/ U3（引擎实现读帧）/ U5（聚合应答
 * effectiveModel）/ U1（前端 wire 应答）按本形状传递，禁止各写一份等价形状。
 */
export interface ModelRef {
  /** 模型 provider id（前端 ProviderId 词表，如 "zai-coding-cn"）。 */
  provider: string;
  /** provider 内的模型 id（如 "glm-5.3-flash"）。 */
  modelId: string;
}

/**
 * 引擎进程形态（manifest `taiji.subagentEngine.processModel` 声明字面量；设计
 * pi-workflow-run-resource-model §3.3 决策 3）。语义：
 *   - 'per-window'：窗口作用域实例——引擎薄壳进程随派发窗口（workflow run /
 *     chat record 轮次）生灭，窗口内复用、窗口收尾 dispose；
 *   - 'shared-service'：进程级懒加载单例——薄壳（及所辖重服务）随宿主（taiji）
 *     存活，跨一切窗口共享。
 * **不是任务能力字段**——能力字段服务 run 前资格判定，本字段服务宿主的实例
 * 管理（实例挂窗口还是挂注册表单例），刻意不进 EngineCapabilities（混放会让
 * 能力协商面——握手应答对照、gate 位——误消费）。缺省 = 'per-window'
 * （轻壳是引擎适配包的常态，重服务是显式特例），解析侧 engine-manifest.ts 落实。
 */
export type EngineProcessModel = "per-window" | "shared-service";

/**
 * 引擎能力声明（11 必填位 + 1 可选位 setModel）。三级：native / emulated / unsupported。
 * 声明的是本仓 subagent 链路实际接通的能力，不是引擎 RPC 层的理论能力。
 * 同步权威 = manifest（注册期直读）；握手应答仅诊断（§3.3「同步成员清单」）。
 * 进程形态声明是独立字段（上方 EngineProcessModel——manifest 契约范围，不在本
 * 接口内），两套字段服务不同裁决（任务能力 vs 宿主实例管理）。
 */
export interface EngineCapabilities {
  /** native: --json-schema/--output-schema/env 注入。 */
  schemaEnforcement: "native" | "emulated";
  /** 注意区分「引擎 RPC 层有此能力」与「subagent 链路已接通」。 */
  steer: "native" | "emulated" | "unsupported";
  /**
   * [H1 D5 语义收窄 + modeless] 「怎么续」形态轴兼 message 资格轴：
   * 位非 'unsupported' = 引擎可续聊（core capability-gate 的 message 资格门消费），
   * 值区分续聊形态——native（原地续写）/ cold（冷恢复重建 + 新 run + resume 锚点）。
   * 原名字沿用——conversation 位保留、语义从「interact 长驻控制范围」收窄为
   * 「resume 续聊能力」。[modeless 波2] 会话形态键只剩 run.params.resume（协议
   * task.conversation 已删），本轴不再是 per-run 模式开关——描述各引擎的真实
   * 续聊差异（gate 判据仍是 `=== "unsupported"` 拒绝，"cold" 与 "native" 等价
   * 放行）。
   */
  conversation: "native" | "cold" | "unsupported";
  /** 决定 persona 路由策略（file/flag/prompt 通道）。 */
  personaInjection: "file" | "flag" | "prompt";
  /** 粗粒度引擎：GUI 显示降级为阶段态。判据 5 回指：被 streamMode 键消费（degradable 先例）。 */
  eventGranularity: "stream" | "coarse";
  /** emulated = worktree 隔离（无 OS sandbox 的引擎用文件写维度隔离补齐）。 */
  sandbox: "native" | "emulated" | "none";
  /** 重建历史的能力（read 降级链第①级保真度上限）。 */
  sessionRead: "full" | "partial" | "outcome-only";
  resume: "native" | "cold" | "unsupported";
  /** 优雅中断 or 只能杀进程（公共杀链兜底）。 */
  interrupt: "native" | "kill-only";
  /** kimi headless 固定 auto = ignored；GUI 据此隐藏/提示。 */
  permissionMode: "native" | "fixed" | "ignored";
  /** maxTurns 轮数上限执行能力位（pi=true / zcode=false）。 */
  maxTurns: boolean;
  /**
   * [ADR-0071 判据 7 消费点/载体登记——能力位演进先例 steer 之后的第二登记条目]
   * 执行中模型热切换位（设计 subagent-model-switch §7.3）。
   *
   * - **wire 载体**：capabilities manifest 位声明；配套执行通道 = setModel 正向方法
   *   （methods.ts，与 steer「声明 unsupported、无独立执行通道」的缺失登记不同——
   *   本位声明与执行通道同批进协议，宿主不发 unsupported 引擎的调用）。
   * - **消费点**：宿主编排的发送前预检（设计 §7.2 步骤②）——位非 'native' 时宿主
   *   不发 setModel 方法调用，转覆盖记账路径 + 提示性应答（避免把
   *   engine_protocol_unknown_method 原样抛给用户）。
   * - **缺省最弱档**：可选键，undefined 与 'unsupported' 同义（旧 manifest 未声明 =
   *   不可热切；additive 演进——旧引擎忽略未知键，宿主预检不放行即零行为差）。
   * - **值域无 emulated**：热切换无宿主侧仿真形态（覆盖记账本身引擎无关、不属本位
   *   语义），只有「引擎内即时生效（native）/ 不支持（unsupported）」两态。
   */
  setModel?: "native" | "unsupported";
}

/** 引擎探针报告（probe 应答）。ok=false 时 error 必填（恢复指引）。 */
export interface ProbeReport {
  ok: boolean;
  /** 实测版本（探测不到时为空串）。 */
  engineVersion: string;
  /** 二进制存在/版本解析/干跑回归逐项。 */
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  /** engine_probe_failed 的恢复指引（ok=false 时必填）。 */
  error?: { code: string; recovery: string };
}

// ============================================================
// 终态 / 任务声明
// ============================================================

/**
 * [subagent-observability §3.3.2] 失败分类权威契约（五维正交，原位替换
 * AgentFailureKind 三值词表——本文件是引擎协议词表家址）。
 *
 * 由收尾边沿（判定链）一次产出并写入轮收条，下游只读不可替换（三硬规则①②——
 * 只有知道事实的层能填 class；写入后观察性事实降级 observations，不改写 cause）。
 * 跨进程 wire 载体 = shared `Subagent.lastRound.failure`（type-only re-export，
 * 判别联合逐字序列化）。消费锚：轮应答恢复指引（§3.3.7）、run 终局 failedMembers[].cause
 * （§3.3.8——序列化为 `"<class>.<kind>"` 点拼字符串，retryable/retryAfterMs 不进终局
 * 事件、由成员轮收条承载）。
 *
 * cause 优先级（分类边沿裁决序，严格递减）：provider 事实 > harness 预算/契约 >
 * agent 行为 > engine 崩溃 > unknown（未分类形态不产 FailureCause，落引擎停因原值）。
 */
export type FailureCauseClass = "provider" | "harness" | "agent" | "engine" | "user";

/**
 * retryable 三态（§3.3.2 硬规则③，与重试规则 extension 的 verdict 同词表）：
 *   true         = 等待后重发可恢复；
 *   false        = 重发必然同样失败；
 *   "conditional" = 条件恢复——等限额重置窗口或人/账户先动作（执行层对 conditional
 *                   不自动重试，呈现层如实展示）。
 */
export type FailureRetryability = true | false | "conditional";

/**
 * FailureCause 公共字段面（class×kind 判别联合各成员共享）。
 *   retryable    — 三态（{@link FailureRetryability}）；429 不全可重试，禁止仅按
 *                  HTTP 状态码判可重试（provider 业务码层裁决，§3.3.2 码表硬约束）；
 *   retryAfterMs — 恢复等待毫秒（错误文本内重置时间字样提取——pi 消息模型不暴露
 *                  HTTP 头，头通道结构性不可得，设计 §3.3.2 单文本通道），
 *                  皆无 → 缺省 unknown（undefined，不产假 0）；
 *   raw          — 分类输入的原始错误文本（取证链：分类不丢原文）。
 */
interface FailureCauseFields {
  retryable: FailureRetryability;
  retryAfterMs?: number;
  raw: string;
}

/**
 * class×kind 合法组合矩阵（判别联合构造性成立——非法组合写不出来）：
 *   provider.rate_limited / provider.protocol_unsupported / harness.turn_budget_exhausted /
 *   harness.timeout / agent.no_deliverable / user.cancelled / engine.*（`engine_${string}`
 *   引擎自报透传族，开放前缀面——对齐 RunErrorCode 的 engine_ 透传契约，core 不解释文案）。
 *
 * kind 是封闭登记词表：新增成员同 commit 登记下方 {@link FAILURE_CAUSE_CLOSED_KINDS}
 * （解析词表纪律），漏登记由 {@link FAILURE_CAUSE_KIND_VOCAB_LOCK} 编译锁拦截。
 */
export type FailureCause =
  | (FailureCauseFields & { class: "provider"; kind: "rate_limited" | "protocol_unsupported" })
  | (FailureCauseFields & {
      class: "harness";
      kind: "turn_budget_exhausted" | "timeout";
      /**
       * [subagent-observability §3.3.9/UC-10] turn 预算耗尽事实（limiter abort 边沿
       * 一次产出）：used = abort 时轮数、limit = 显式 maxTurns 上界。undefined =
       * 极端竞窗下收尾边沿只有 aborted 停因而 limiter 快照缺席（防御性同判形态，
       * 事实不足不产结构——轮失败事实不受影响）。与 §3.3.6 查询侧 budget 分轴
       * 结构（{maxTurns, ...}）同构的 {used, limit} 形态。仅 turn_budget_exhausted
       * 承载；timeout（§3.3.6 超时轮失败分类——宿主 timeoutMs 墙钟预算已随时间
       * 机制删除，此失败类别不再产出）不落本字段。
       */
      budget?: { used: number; limit: number };
    })
  | (FailureCauseFields & { class: "agent"; kind: "no_deliverable" })
  | (FailureCauseFields & { class: "user"; kind: "cancelled" })
  | (FailureCauseFields & { class: "engine"; kind: `engine_${string}` });

/**
 * FailureCause.kind 闭合成员词表（运行时枚举完整性测试锚；engine 透传族
 * `engine_${string}` 开放前缀面不进闭合表——逐成员断言见 failure-cause-vocabulary.test.ts）。
 * 新增 kind 成员 = 联合与本元组同 commit 同批（编译锁双向拦截漏改）。
 */
export const FAILURE_CAUSE_CLOSED_KINDS = [
  "rate_limited",
  "protocol_unsupported",
  "turn_budget_exhausted",
  "timeout",
  "no_deliverable",
  "cancelled",
] as const satisfies readonly Exclude<FailureCause["kind"], `engine_${string}`>[];

/**
 * 词表编译锁（双向）：kind 联合闭合面 ⊆ 且 ⊇ FAILURE_CAUSE_CLOSED_KINDS。
 * 联合扩值漏登元组（或元组多配联合外值）→ 本赋值 tsc 红，错误指向漏改侧。
 */
export const FAILURE_CAUSE_KIND_VOCAB_LOCK: AssertMutuallyAssignable<
  Exclude<FailureCause["kind"], `engine_${string}`>,
  (typeof FAILURE_CAUSE_CLOSED_KINDS)[number]
> = true;

/**
 * per-class kind 合法值域（运行时可用——重试规则条目的 kind 字段按 class 校验的
 * 唯一依据；消费方 = shared validateRetryRuleFields / retry-rules extension 侧镜像）。
 * engine 透传族是 `engine_${string}` 开放前缀面（无闭合枚举），不进本表——engine 规则
 * 的 kind 校验走前缀形态判定，由各消费方按 {@link FailureCause} 的 `engine_${string}`
 * 契约自行落地。
 *
 * 词表编译锁：每个 class 的成员元组与 {@link FailureCause} 判别联合的对应 kind 联合
 * 双向可赋值——判别联合扩值漏登本表（或本表多配联合外值）→ 对应行 tsc 红。
 */
export const FAILURE_CAUSE_KINDS_BY_CLASS = {
  provider: ["rate_limited", "protocol_unsupported"],
  harness: ["turn_budget_exhausted", "timeout"],
  agent: ["no_deliverable"],
  user: ["cancelled"],
} as const;

/**
 * per-class 词表编译锁（双向）：本表各 class 成员元组 ↔ 判别联合对应 kind 联合。
 * 任一 class 漏登/多配 → 本赋值 tsc 红，错误指向漏改侧。
 */
export const FAILURE_CAUSE_KINDS_BY_CLASS_LOCK: AssertMutuallyAssignable<
  {
    provider: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["provider"][number];
    harness: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["harness"][number];
    agent: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["agent"][number];
    user: (typeof FAILURE_CAUSE_KINDS_BY_CLASS)["user"][number];
  },
  {
    provider: Extract<FailureCause, { class: "provider" }>["kind"];
    harness: Extract<FailureCause, { class: "harness" }>["kind"];
    agent: Extract<FailureCause, { class: "agent" }>["kind"];
    user: Extract<FailureCause, { class: "user" }>["kind"];
  }
> = true;

/**
 * @deprecated [subagent-observability §3.3.2，ADR-0158 终态] 三值分诊词表已由
 * {@link FailureCause} 取代（class×kind 封闭矩阵 + retryable 三态）。本类型保留为
 * 历史解析兼容、不删——旧 record 帧与历史 journal 的 failureKind 解析仍依赖该
 * 通道（设计 §3.4「历史解析兼容保留项」）；新写入方失败分类一律产 FailureCause，
 * 产出侧分类器 classifyFailureKind 已退役。
 */
export type AgentFailureKind = "stale_context" | "schema_deterministic" | "unknown";

/**
 * AgentOutcome.usage 字段型（← core orchestration/models/types.ts AgentUsage 结构等价；
 * SDK 改名消歧——core 的两个同名 AgentUsage 分属 execution 与 orchestration 域）。
 */
export interface AgentOutcomeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

/** 单次 tool 调用记录（workflow trace 形态）。 */
export interface ToolCallEntry {
  /** Tool name. */
  name: string;
  /** Args preview string. */
  input: string;
}

/** worktree 句柄（结构等价副本；core 权威定义在 execution/assembly/types.ts:349）。 */
export interface WorktreeHandle {
  /** checkout 目录（子 agent 工作目录）。 */
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
  /** 主仓库根目录（cleanup/scan 需要）。 */
  readonly mainCwd: string;
}

/**
 * 一次引擎执行的终态（协议 run 终态应答的 outcome 载荷）。锚定 core
 * orchestration AgentResult 并追加引擎层字段（engineId / exitCode）。
 */
/** [subagent-observability §3.3.3] 轮终停因引擎原值三态（引擎收尾边沿事实；宿主
 *  ROUND_TERMINAL_STOP_REASONS 词表的协议侧同源镜像）。 */
export type EngineStopReason = "stop" | "error" | "aborted";

export interface AgentOutcome {
  content: string;
  /**
   * 失败分诊标签（历史解析兼容残留）。
   * @deprecated [subagent-observability §3.4，ADR-0158] 新写入方失败分类一律产
   * {@link FailureCause}（下方 failure 字段）；本字段随 {@link AgentFailureKind} 保留为
   * 旧 record 帧与历史 journal 的解析兼容。产出侧残留仅引擎送达错误码前缀确定性分诊
   * （pi 引擎 output-collector，[D5-③ 改轨]）；缺省 = undefined（字段缺位），
   * 不承载重试判定（重试判定在 FailureCause.retryable 三态）。
   */
  failureKind?: AgentFailureKind;
  /**
   * [subagent-observability §3.3.8] 失败分类（收尾边沿一次产出——CollectedOutcome.failure
   * 经引擎适配层 toOutcome 透传上协议）。run 终局成员交付结算消费本字段点拼
   * `"<class>.<kind>"` 进 failedMembers[].cause；缺省 = 未分类（cause 回落
   * error 前缀协议码 / "unknown"）。可选 = 读取面对旧格式应答放行（字段落地前
   * 的引擎缺省，写侧契约由引擎适配层承担）。
   */
  failure?: FailureCause;
  /** native 引擎直传 / 仿真层 ajv 产出（D4 硬分流：native 路径宿主不做二次校验）。 */
  parsedOutput?: unknown;
  usage?: AgentOutcomeUsage;
  durationMs?: number;
  /** 错误码前缀格式（`<code>: <detail>`，错误规格见协议 error-codes）。 */
  error?: string;
  /** 引擎语义 session id。 */
  sessionId?: string;
  sessionFile?: string;
  /** 仅诊断——目录可能已被 finalize 清理，不得作为 cwd 复用。 */
  worktreePath?: string;
  toolCalls?: ToolCallEntry[];
  /** 实际执行引擎。 */
  engineId: string;
  /** null = 被信号杀死（杀链/abort 合成终态的判据）。 */
  exitCode?: number | null;
  /**
   * [D5 诊断引用写入记录] 失败时子进程 stderr tee 文件绝对路径（引擎侧 W11 已有落盘）。
   *
   * 通道裁决（协议演进宪法 ADR-0071 判据链，2026-09-22 一致性审查 P1 修复登记）：stderr
   * tee 路径是引擎产生的诊断事实，宿主不可靠推导（文件名格式/dataDir 解析/轮转
   * rename 后的真实名只有引擎知道，两引擎前缀不同——判据③「推导会分叉」）→ 上协议。
   * 承载形态选 run 终态应答（本类型）的字段扩展而非 AgentEvent 词表变体，判据：
   * ① 失败伴随路径的语义本就是终态诊断引用，与终态应答同帧（引擎应答 failed /
   *    进程异常退出路径才上报；成功不报）；
   * ② 一 run 一应答，宿主按构造与 ask 一一对应——事件通道虽经 runId 路由具备
   *    run 级归属面（2026-09-22 定向复审更正：event 通知帧 params required
   *    ["runId","seq","event"]，runId=subagentId 即 ask 粒度），但终态诊断引用与终态
   *    应答同帧单源直达（outcome → outcomeToWorkflowResult → call.result →
   *    agent-settled 载荷），经事件通道中转反而多一跳；
   * ③ additive 可选字段向后兼容（不支持的引擎不设值 = 零行为差；旧宿主未知字段
   *    容忍），不触发事件词表 C3 四步义务（词表/schema enum 零改动）。
   * 仅诊断引用——文件受引擎侧尺寸轮转与过期清理管辖，读侧不得假设其永存。
   */
  stderrTeePath?: string;
  /**
   * [subagent-observability §3.3.3] 轮终停因引擎原值（收尾边沿事实一次产出，值域
   * 三态与宿主 ROUND_TERMINAL_STOP_REASONS 同源）。宿主 one-shot 轮收条
   * rec.lastRound.engineStopReason 的数据源——「正常收尾」派生判据（stop 且无失败
   * 分类 = completed）依赖本事实。additive 可选（宪法判据③同 stderrTeePath 先例）：
   * 旧引擎缺省 = 宿主回落派生展示词，零行为差。
   */
  engineStopReason?: EngineStopReason;
  /**
   * [subagent-observability §3.3.3 P5] 本 run 内 pi 原生重试的失败尝试计数
   * （auto_retry_start 帧数；引擎 >0 时上报）。宿主轮收条 lastRound.retryAttempts
   * 的数据源——重试轨迹可观测（失败尝试不静默计入 turns/usage）。additive 可选：
   * 旧引擎/无重试缺省不落键。
   */
  retryAttempts?: number;
  /**
   * [subagent-observability §3.3.1/§3.3.3] 本轮被人类接管收尾的标注（引擎判定链
   * prompt-ack 命中 handled 时产出，值恒 "handled"）。宿主轮收条
   * lastRound.promptDisposition 的数据源——被接管轮不产失败分类、结清走 no_result、
   * 通知走接管分支、run 聚合按未交付非失败计。additive 可选（宪法判据③同
   * engineStopReason 先例）：旧引擎缺省 = 无接管标注，零行为差。
   */
  promptDisposition?: "handled";
  /**
   * [subagent-observability §3.3.2/§3.3.10] 观察性事实数组（引擎产出侧摘要，如
   * 「结构化输出未调用」）。宿主轮收条 lastRound.observations 的
   * 数据源——查询出口 list lastRound.observations 直读。additive 可选：旧引擎
   * 缺省不落键。注意承载分源：交付谓词缺项（deliverables 未满足）在 worker 脚本
   * 侧执行，不经本字段——落脚本结果 observations / run 终局帧 partialMembers /
   * workflow_control 成员行 missingDeliverables 三面（§3.3.10 分源表述）。
   */
  observations?: string[];
}

// ============================================================
// AgentCallOpts 引擎侧子集（协议 run.params.task）
// ============================================================

/**
 * 引擎模型目录条目（manifest `modelCatalog.models` 条目形态，设计 §3.4 示例）。
 * 协议范围 = initialize 应答 models? 与 listModels 应答 models 的元素型；
 * manifest 解析与生成（gen:model-catalog）归 W4/W5 实装。
 */
export interface ModelCatalogEntry { // oe-exempt:20260929:framework:workflow/record 协议契约类型——ports 类型契约先行、单实现常态（dev-0.10.5 已验收代码 merge 带入）
  id: string;
  aliases?: string[];
  canonicalRef?: string;
}

/**
 * 单次 agent 调用的任务声明——引擎侧子集（协议 run.params.task；core 全量
 * AgentCallOpts 22 字段留 core，core 侧反向 re-export 保消费方）。
 *
 * 字段归属判据（协议演进宪法 ADR-0071 成文，权威源
 * docs/architecture/subagent-engine-protocolization.md §3.3「协议演进宪法」与
 * docs/adr/decisions.md ADR-0071；
 * 本注释是判据与存量结论的派生整理，新增字段按决策树依序裁决后在此登记）：
 *   ① 引擎不消费它任务能否正确完成？能 → 宿主自持不上协议（「正确」含满足字段
 *      声明携带的约束侧——轮次预算/超时等约束被引擎忽略即任务语义受损，视为消费）；
 *   ② 描述「任务是什么」(what) 还是「在什么环境跑/怎么跑」(where/how)？
 *      what → task（预算/验收类约束 = 任务自带语义归 task，宿主偏好参数走③）；
 *   ③ 引擎能否自行推导该环境值且与宿主恒等？能 → 不上协议（推导权归引擎，设计期
 *      以两引擎实装逐一对照验证恒等）；不能（推导会分叉）→ run.params.ctx
 *      （存疑即视为会分叉，取 ctx 保守侧）；
 *   ④ 【绝对条款】双写禁令——同一语义不得在 task 与 ctx 各挂一份，取值源必须唯一
 *      （机器锁见 contract-closure.test.ts 的 keyof 交集 = never 断言；禁令钉 wire
 *      类型，port-contract.ts 的进程内合回形态不在此列）；
 *   ⑤ 能力绑定——字段有效性依赖能力位时双向注释互指（先例 streamMode ↔
 *      eventGranularity），宿主据此派发前预检。存量不搬家不重判：判据只约束新增。
 *
 * 存量字段结论表（判据 1-3 回判与现状一致）：
 *   - 判据② task（任务语义）：prompt / schema / thinkingLevel / scene /
 *     maxTurns / graceTurns / skill / skillPath / agent /
 *     appendSystemPrompt；（idleTimeoutMs 已随宿主 idle timer 机制删除）
 *   - 判据② task（隔离与权限随任务声明）：worktree / fork / forkSource /
 *     denyTools / permissionMode；
 *   - 判据② task（诊断元数据）：description；
 *   - 判据③ ctx（环境值，引擎自推导与宿主不恒等）：model / cwd
 *     （对照 core orchestration/models/types.ts AgentCallOpts，协议层单列）；
 *   - 判据① 宿主自持不上协议：engine（路由决策已完成，收到的引擎即选中值）、
 *     returnMeta（core 注释明确「dropped at the pi boundary」，非引擎消费）。
 *    （timeoutMs 宿主墙钟参数已随时间机制删除。）
 *
 * W2 实装 EngineClient run 帧时以本类型为 params.task；core 侧全量 → 子集的方向性
 * 收窄（多余字段宿主自持不透传）不构成类型漂移（断言方向见 contract-closure 测试样板）。
 */
export interface AgentCallOpts {
  /** The task prompt to send to the agent. */
  prompt: string;
  /** Optional JSON schema for structured output（引擎按 capabilities.schemaEnforcement 分流）。 */
  schema?: Record<string, unknown>;
  /** Thinking level override（"high" | "medium" | "low" 等引擎自解释词表）。 */
  thinkingLevel?: string;
  /** Scene name passed through for model-selection hints. */
  scene?: string;
  /** Turn 上限（turn limiter）。未传或 <=0 = 不限。 */
  maxTurns?: number;
  /** Turn limiter 宽限轮数：超 maxTurns 后允许继续的轮数。 */
  graceTurns?: number;
  /** Skill name to load（引擎解析为 SKILL.md 注入）。 */
  skill?: string;
  /** Resolved absolute path to the skill directory or SKILL.md file. */
  skillPath?: string;
  /** Human-readable description for logging and debugging（slug 源字段）。 */
  description?: string;
  /** Agent ref (absolute .md path)——身份解析锚点。 */
  agent?: string;
  /** System prompt injection CONTENT（非文件路径）。 */
  appendSystemPrompt?: string[];
  /** Inherit parent session context (fork mode)。与 worktree（文件隔离）独立。 */
  fork?: boolean;
  /**
   * [v1.x 增量] fork-from 显式分叉源 session 文件绝对路径（断联 subagent 接续场景，
   * 宿主点名任意已有 session 文件；fork=true 则由引擎用主 session 作源，两者互斥——
   * 本字段存在时优先）。字段名对齐引擎侧既有 SpawnRunParams.forkSource（pi 引擎经
   * `--fork <path>` 消费）。可选增量、负向兼容：无此概念的引擎（zcode）按未知可选
   * 字段忽略，行为与不传一致；宿主能力门（capability-gate）仍按 steer/conversation
   * 通道族预检，不依赖引擎对本字段的支持声明。
   */
  forkSource?: string;
  /** Filesystem isolation: 新建 worktree | 复用外部已创建 worktree | 不隔离。 */
  worktree?: boolean | WorktreeHandle;
  /** 工具 denylist（各引擎做语法映射）。 */
  denyTools?: string[];
  /** 中立权限模式（映射按各引擎 capabilities.permissionMode）。 */
  permissionMode?: string;
}
