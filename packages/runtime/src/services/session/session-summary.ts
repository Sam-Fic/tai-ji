/**
 * SessionSummary 派生组装（自 session-service.ts toSummary 行为保持抽取）。
 *
 * 为什么独立函数：toSummary 是「IManagedSessionView → SessionSummary」的纯派生
 * （git 信息读 + bare workspace 检测 + binding 内存态透传），不依赖
 * Facade 其余状态——gitInfoReader 读点参数化后即可模块级化。
 * Facade 保留同名方法一行委托（ISessionService/窄接口契约范围不变）。
 *
 * W3（会话架构四层分离）：modelId / thinkingLevel / tokenCount 三状态字段已从
 * SessionSummary 删除（状态归状态层 live-state，列表只承载导航），原 tokenCount 的
 * usage 实例快照派生读点（getReplicatedStates 形参）随之退役。
 */
import type { SessionSummary } from '@taiji/shared'
import { deriveSessionListStatus, type SessionListOutcome } from '@taiji/shared'
import { deriveLegacyOrigin, sessionBelongsToSidebar, type SessionOrigin } from '@zhushanwen/session-core'
import type { IGitInfoReader } from '../ports/git-info.js'
import type { IManagedSessionView } from './types.js'
import type { ManagedSession } from './session-internal.js'
import { detectBareWorkspaceCached } from '../worktree/workspace-detector.js'

/**
 * 摘要投影扩展输入（E 程序 G1/G4/M2）：注册表路径 build 的补充事实源，全部 optional
 * ——缺省字段不进 wire（磁盘扫描条目 / 未注入消费方行为不变）。status 合成统一下沉
 * shared deriveSessionListStatus（投影层与扫描层同式，消除 session-summary.ts 与
 * session-scanner.ts 的同式双写）。
 */
export interface SessionSummaryProjectionExtras {
  /** sidecar 终态尾读（注册表路径补齐回合终态投影；缺省不读 = 旧投影行为）。 */
  outcome?: SessionListOutcome
  /** M2 dead 簿记：pi 进程退出且未 restore（SessionService 退出簿记为事实源）。 */
  exited?: boolean
  /** 后台 subagent 运行计数（session.subagents 帧同源派生视图）。 */
  runningSubagents?: number
  /** 后台 workflow 运行计数（新域 run log 磁盘事实源：status==='running' 的 run 数）。 */
  runningWorkflows?: number
  /** 挂起待答 UI 请求计数（ExtensionTimeoutManager 挂起单表只读快照）。 */
  pendingUiRequests?: number
}

export function buildSessionSummary(
  s: IManagedSessionView,
  gitInfoReader: IGitInfoReader,
  extras?: SessionSummaryProjectionExtras,
): SessionSummary {
  const git = gitInfoReader.readGitInfo(s.cwd)
  // R2：origin 单源（缺省时按内存绑定事实走 legacy 推导，兼容旧构造点）；
  // surface / spawnSource 由 origin 派生（旧字段不再单独参与判型）。
  const origin: SessionOrigin =
    s.origin ??
    deriveLegacyOrigin({
      isSubagentSession: false,
      spawnSource: (s as ManagedSession).spawnSource,
      surface: s.surface,
    })
  const belongsToSidebar = sessionBelongsToSidebar({ kind: 'managed', origin })
  return {
    id: s.id, label: s.label, cwd: s.cwd,
    gitBranch: git?.branch, gitIsWorktree: git?.isWorktree,
    // R1：复用 WorkspaceDetector 检测 .bare workspace（带缓存），填 isBareWorkspace
    // 供前端 Landing.vue 派生「新建 worktree」动作项显隐。
    isBareWorkspace: detectBareWorkspaceCached(s.cwd),
    // [chat-flow-consistency D1] active 判定读口迁移：isGenerating ≡ isGeneratingTurn(turn)
    //（dispatching+generating 两段；settling 不算 active——收尾中的回合侧栏已可视为结束前夜）。
    // E 程序 G1/M2：合成单源下沉 shared deriveSessionListStatus——occupancy 非生成中时
    // 如实报 sidecar 终态（done/error/stopped）；pi 退出未 restore 报 dead（M2）；
    // 终态缺席囘 idle（旧投影行为不变，extras 缺省即不传 outcome/exited）。
    status: deriveSessionListStatus(s.occupancy?.turn, extras?.outcome, extras?.exited),
    lastActiveAt: s.lastActiveAt,
    // R2：surface 由 origin 单源派生（btw → 'btw'，其余 'sidebar'）。磁盘扫描路径
    // 同式派生在 scannedToSummary（本文件不覆盖该路径）。
    surface: belongsToSidebar ? 'sidebar' : 'btw',
    parentSession: s.parentSession,
    forkEntryId: s.forkEntryId,
    handedOffTo: s.handedOffTo,
    sessionFile: s.sessionFilePath,
    // W-RT-4/§4.2：active session 的 launchPresetId 透传到 summary（内存态与 sidecar 并列）。
    // 字段已收编进 IManagedSessionView（照 handedOffTo 先例）；sidecar 缺失的异常时序下为 undefined（安全）。
    launchPresetId: s.launchPresetId,
    // F1 披露（设计 `mode-system-composer-density` §7.5 E4）：restore 回落
    // 到 builtin:full 的事实随内存态透传（scanner 磁盘路径无此字段——回落态是「本进程本次
    // 运行」的内存态事实，进程重开即归零，不持久化，避免「未重启也声称已回落」的假陈述）。
    launchPresetFallbackTo: (s as ManagedSession).launchPresetFallbackTo,
    // D14 语义修正：归属 project 透传到 summary（内存态兜底，sidecar 扫描路径在 scanner）。
    projectId: s.projectId,
    // R2：spawnSource 由 origin 单源派生——仅 origin.kind==='agent' 时为 'agent'
    //（其余 undefined，wire 兼容；agent-managed 标记不再读第二事实源）。
    spawnSource: origin.kind === 'agent' ? 'agent' : undefined,
    parentAgentSessionId: (s as ManagedSession).parentAgentSessionId,
    // E 程序 G1/G4：后台工作计数 + 待答计数（可选字段——extras 未携的维度不进 wire，
    // 读侧谓词按 0 处理；publisher/快照路径恒携全三维，列表行信号在重连快照后即正确）。
    ...(extras?.runningSubagents !== undefined ? { runningSubagents: extras.runningSubagents } : {}),
    ...(extras?.runningWorkflows !== undefined ? { runningWorkflows: extras.runningWorkflows } : {}),
    ...(extras?.pendingUiRequests !== undefined ? { pendingUiRequests: extras.pendingUiRequests } : {}),
  }
}
