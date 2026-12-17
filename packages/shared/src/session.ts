/**
 * session 状态。
 *
 * 三态（进程级，runtime 维护）：
 * - 'active'：pi 进程存活且正在生成
 * - 'idle'：session 存在但 pi 未在生成（内存 session 默认态 / 磁盘历史 session 扫描态）
 * - 'dead'：pi 进程异常退出（前端收到 session.exited 后标记）。dead session 在侧栏置灰，
 *   panel 显示「进程已退出」占位，点击「重新打开」触发 restore 重新 spawn pi。
 *
 * 终态（W5，ADR 0042，来自 session_end entry）：
 * - 'done'：正常完成
 * - 'error'：LLM 出错
 * - 'stopped'：用户 abort / 进程崩溃
 *
 * 新增态加在末尾以避免破坏现有 active/idle/dead 序列消费方。
 * 历史 session（方案上线前产生，无 session_end entry）一律 idle（渐进迁移）。
 */
export type SessionStatus = 'active' | 'idle' | 'dead' | 'done' | 'error' | 'stopped'

/**
 * 条目数据来源标记（W15 起源标记；D1b 按来源分流的占位值检查对象已随
 * SessionSummary 三状态字段删除一并退役，见 core mergeViewSnapshot）。
 *
 * - `'scan'`：磁盘扫描来源（SessionScanner.scannedToSummary 产出）。
 * - 缺省（undefined）：owner 来源——runtime 活跃实例 / 广播 / 乐观更新。
 */
export type SessionDataSource = 'scan'

/**
 * 会话的展示归属（surface，会话架构四层分离之 presentation 维）。
 *
 * 取值 = 存储位置的函数、终身不可变，由注册表单一持有（registerSession 写入）：
 * - `'sidebar'`：主会话，进左侧边栏（缺省值）。
 * - `'btw'`：旁路提问线，进右侧抽屉（不进出侧栏）。
 *
 * 不是用户可改属性；冷会话的 surface 由目录位置派生（磁盘扫描路径缺省
 * `'sidebar'`，见 SessionScanner.scannedToSummary）。
 */
export type SessionSurface = 'sidebar' | 'btw'

export interface SessionSummary {
  id: string
  label: string
  cwd: string
  gitBranch?: string
  gitIsWorktree?: boolean
  /**
   * 是否处于 bare repo + worktree 结构（cwd 位于 .bare 目录下某级）。
   * 由 runtime WorkspaceDetector 检测填充（SessionService.toSummary / SessionScanner.scannedToSummary）。
   * 前端 Landing.vue 据此派生 DirSelectPopover「新建 worktree…」动作项显隐
   * （useNewTaskFlow.gitInfo.isBare）。未检测（undefined）→ 前端按 false 兜底。
   */
  isBareWorkspace?: boolean
  status: SessionStatus
  lastActiveAt: number
  /**
   * session JSONL 文件绝对路径。活跃 session 来自 pi get_state 的 sessionFile
   * （create 时写入 IManagedSessionView.sessionFilePath）；持久化 session 来自磁盘扫描
   * ScannedSessionMeta.filePath。可能为空——pi 延迟写入窗口（首条 assistant 消息前文件
   * 未落盘，规则 #6），此时 header 不展示文件名。前端 PanelHeader 据此渲染短文件名 +
   * 点击复制完整路径。
   */
  sessionFile?: string
  /**
   * 归属 project id（D14 语义修正，2026-08-04）：session 创建时归属当前 activeProject，
   * 与 cwd 无关（project 可跨目录）。无值 = 未归类，展示层归入默认项目（proj-default 兜底）。
   * 持久化在独立 sidecar `<sessionFile>.project.json`（与 preset sidecar 同模式），
   * runtime 扫描时读取填充。fork 继承父归属。
   */
  projectId?: string
  /**
   * 展示归属（surface）：'sidebar' = 进左侧边栏的主会话（缺省）；'btw' = 进右侧
   * 抽屉的旁路提问线。注册表单一持有（registerSession 尾部可选参数，缺省
   * 'sidebar'）；磁盘扫描条目显式缺省 'sidebar'（scannedToSummary）。
   *
   * 侧栏 / slash 候选两处过滤点与工作区历史判据均以 `surface === 'sidebar'`
   * 正向谓词读取（W5 起，读取点登记于 docs/constraints.json C-data-28 清单）。
   */
  surface?: SessionSurface
  /**
   * 条目数据来源（W15）：'scan' = 磁盘扫描条目；缺省 = 活跃实例真值（SessionService.toSummary 产出，不标）。
   */
  source?: SessionDataSource
  /**
   * 父 session 文件路径（fork 血缘键）。fork 出的 session 在 header 记录此字段指回源文件，
   * 形成 fork 父子链。源 session 尚未落盘（pi 延迟写入窗口）时用源 sessionId 作 fallback 键
   * （FR-20，避免血缘断裂）。非 fork 产出的顶层 session 无此字段。
   */
  parentSession?: string
  /** fork 锚点 entry id：fork 截断点的 pi entryId，供后续 merge 定位 fork 点。 */
  forkEntryId?: string
  /** handoff 后指向新 session（痛点3 基础层）：源 session 交接给新 session 后记录其 id。 */
  handedOffTo?: string
  /** 上次 merge 时间（占位，痛点2 基础层）。 */
  lastMergedAt?: number
  /**
   * session 创建时锁定的预设 ID。
   *
   * 持久化在独立 sidecar `<sessionFile>.preset.json`（不是 .meta.json——.meta.json 是
   * session 终态 sidecar，session 结束时才写）。见设计文档 §4.1。
   *
   * session 活跃期间通过 IManagedSessionView 内存态保存，create() 成功后立即写 preset sidecar。
   * restoreSession 时从此 sidecar 读取，用此 preset 重新构建 pi args。
   */
  launchPresetId?: string
  /**
   * 模式回落事实（F1 披露，设计 `mode-system-composer-density` §7.5 E4）：
   * 该会话本次 restore 时锁定的模式定义已不可得，pi 实际以本 id（恒 `builtin:full`）启动
   * ——即「模式已删除，本次以全工具模式启动」。
   *
   * **语义边界（避免假陈述）**：这是「本进程本次运行」的内存态事实，只在 session 真正被
   * restore（pi 以 builtin:full 启动）后置位；`launchPresetId` 悬空但会话尚未重启的窗口内
   * 不置位（此时 chip/声明行只能预告「重启后将回落」，不得声称「本次已回落」）。
   * renderer reload / 会话状态重读经 runtime 内存态（buildSessionSummary）复现。
   * undefined = 无回落事实（模式仍可得 / 从未 restore / 已随进程重开回落态归零）。
   */
  launchPresetFallbackTo?: string
  /**
   * 发起来源：'user' = 用户手动创建（默认），'agent' = agent 通过 session-manager 创建。
   * 运行期为内存态（handler 注入），重启后从 .agent.json sidecar 恢复。
   * 用于 session-manager list 过滤和前端展示区分。
   */
  spawnSource?: 'user' | 'agent'
  /**
   * 父 agent session id。spawnSource='agent' 时由 handler 服务端注入（interpreter 路由的
   * sessionId），持久化于 .agent.json sidecar，重启后从 sidecar 恢复。
   * 用于 session-manager list 按 parentAgentSessionId 过滤子 session。
   */
  parentAgentSessionId?: string
  /**
   * 后台运行中 subagent 计数（E 程序摘要投影 G1，session.subagents 帧同源派生视图：
   * isSubagentRecordRunning 判据命中数）。optional 兼容旧消费方；磁盘扫描条目缺省
   * （注册表不在册 = 无后台工作），读侧按 0 处理（isSessionListRunning 谓词单源）。
   */
  runningSubagents?: number
  /**
   * 后台运行中 workflow 计数（同上，session.workflowUpdate 帧同源派生视图：
   * isWorkflowRecordRunning 判据命中数，interrupted 暂停态不计）。
   */
  runningWorkflows?: number
  /**
   * 挂起待答 UI 请求数（G4：修后台会话权限待答不亮；事实源 = runtime 挂起单表
   * ExtensionTimeoutManager，extension dialog 族帧同源；plugin 审批两张独立表不并入——
   * 信任审批 ≠ 交互表单，语义异类）。读侧按 0 处理（hasPendingUiAsk 谓词单源）。
   */
  pendingUiRequests?: number
}

export interface SessionGroup {
  cwd: string
  sessions: SessionSummary[]
}
