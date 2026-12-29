// coverage-file-gate-exempt: 组合根装配接线点——决策逻辑在注入工厂（btw-line-spawn-options.ts / infra/remote-access-wiring.ts 等，各有直测），本文件新增行是构造注入与回调接线，单测不可达（入口装配）；行为由 validate-runtime-bundle 与 runtime e2e 承载
import { randomUUID } from 'node:crypto'
import { RuntimeServer } from './transport/server.js'
import { hostname, platform, release } from 'node:os'
// remote-access 装配决策 helper（U0.1 三字段 / A22 连接串兜底输出；决策逻辑本体在
// infra/remote-access-wiring.ts 可测模块——组合根只调用于装配点）。
import { buildRemoteAccessListenOptions, printRemoteConnectionHints } from './infra/remote-access-wiring.js'
// 产物端点（remote-host-parity E2/E3）：ArtifactService（票据 store + 会话树归属校验）
// 与 HTTP handler 工厂——组合根构造 + setArtifactHttpHandler 回填（sessionService 依赖
// 在 server 构造期不可得，注入走 setter；server.start 前完成，无请求处理窗口）。
import { createArtifactHttpHandler } from './infra/artifact-http.js'
import { ArtifactService } from './services/artifact-service.js'
import { FileArtifactProvider } from './services/artifact/providers/file-artifact-provider.js'
import { ArtifactProviderRegistry } from './services/artifact/artifact-provider-registry.js'
import { ArtifactRepository } from './services/artifact/artifact-repository.js'
import { CommentService } from './services/comment/comment-service.js'
import { DesignCommentAdapter } from './services/comment/adapters/design/adapter.js'
import { createSubagentModelSwitchGateway } from './infra/subagent-model-gateway.js'
import { SessionService } from './services/session/session-service.js'
import { isWorkflowModelAvailable } from './services/session/session-model-guards.js'
// chat-log 文件即日志：尾读器快照装配（session.history / session.subscribe / 推送共用）。
import { buildFileLogSnapshotView } from './services/session/file-log-service.js'
import { buildSessionSnapshotReply } from './services/session/session-snapshot.js'
import { TailReaderRegistry } from './services/session/tail-reader-registry.js'
import { REVOKED_SIGNAL_CUSTOM_TYPE } from './services/session/revoke-orchestrator.js'
// BtwService 组合根接线（btw-question M2-b，B2 授权）：依赖六项按其 docstring 归位本文件。
import { BtwService } from './services/session/btw-service.js'
// 线 spawn options 工厂（buildLineSpawnOptions 决策侧的可测提取，见该文件 docstring）。
import { createBtwLineSpawnOptionsFactory } from './services/session/btw-line-spawn-options.js'
// D8-3 迁移门与 create/restore spawn 同约束（组合根后台序列 setMigrationGate 注入，读侧在
// btw-line-spawn-options 工厂——getMigrationGate 经下方 createBtwLineSpawnOptionsFactory 接线）。
// [M4-a] setBtwCascadeOps：deleteSession/deleteByCwd 的 btw 级联支线注入点（session-lifecycle）；
// subscribeSessionDeathDisposition：notify-once D5 死亡处置登记（delete/suppress 汇聚点）。
import { getMigrationGate, setBtwCascadeOps, subscribeSessionDeathDisposition, fireDeathDisposition } from './services/session/session-lifecycle.js'
// [M4-a] 线终结的插件 sessionData 真删清理（onLineTerminated 扇出，与主会话 delete B5 段同源）。
import { clearRemovedSessionData } from './services/plugin-service/session-data-store.js'
// 归档域（session-archive 设计 D5，u-rpc-wiring 组合根接线）：ArchiveService 构造 deps 逐项
// 对齐 delete 活跃分支原语（见下方装配注释）。
import { ArchiveService } from './services/archive/archive-service.js'
import { userStoppedGate } from './services/session/event-interpreter.js'
import { reapSessionBackgroundTasks, getSessionRegistryPath, readRegistryEntriesWithStatus } from './services/session/background-task-reaper.js'
import { unbindCanvasOnSessionDeleted } from './services/canvas/canvas-service.js'
import { findPiExecutable } from './infra/pi/find-pi-executable.js'
import { GenStatsService } from './services/session/gen-stats-service.js'
import { createSessionDeliveryRegistry, createDiskDeliveryStoreForSession } from './services/session/session-delivery-registry.js'
import { createHostDialogBundle } from './services/host-dialog-queue.js'
import { createOutboxStore } from './services/session/outbox-store.js'
import { createMessageManageService } from './services/session/message-manage-service.js'
// u4（delivery-ownership-kernel D4②）：compaction 掐断 turn 的续跑判定（新模块，无状态单例）。
// notify-once U3（组合根接线，实施计划偏差 D-1）：ClaimLedger 构造 + settle/死亡路径；
// 词形映射、respond 回执与死亡收尾序列助手自 session-manager-handler 模块复用（各自单点）。
// 债权账本（v13.1 D3：markInjected 锚 = registry onDispatchAccepted 桥接，组合根只透传 meta；
// 原 D2 受理回执裁决体 settleDeliveryReceipt 已随锚迁移退役）。
import { createClaimLedger, type DeathCause } from './services/session/notify-claims.js'
import {
  collectStderrTail,
  deliverRespondTargets,
  extractSettleOutcomeFor,
  settleClaimsOnDeath,
  type WatchRespondExtra,
} from './transport/session-manager-handler.js'
// notify-once D5：respawn 终态命运（熔断发声 / 恢复静默）——pi-respawn 模块级订阅。
import { onRespawnFate } from './services/session/pi-respawn.js'
import type { SessionManagerWatchRespondPayload } from '@zhushanwen/extension-protocol'
import { isActiveBackgroundTaskState, pendingBashTaskIdsOf } from '@zhushanwen/extension-protocol'
import { parseJsonl } from './utils/jsonl.js'
import { fanOutSettled } from './services/session/agent-settled-fanout.js'
// D4（rename-session-three-modes）：session-renamed 扇出处理体（label 回写 + 整表广播）。
import { createSessionRenamedHandler } from './services/session/session-rename-fanout.js'
import { ConfigService } from './services/config-service.js'
import { PiCodemodeSettings } from './infra/pi/pi-codemode-settings.js'
// pi-mcp-management（装配波 u2b）：IMcpServers port 的 infra 实现（组合 pi-mcp-store
// 唯一读写层 + pi-mcp-probe 连接测试通道）与 service 组合层，经 setServices 注入
// SettingsMessageHandler ctx（mcp.* 七命令路由）。
import { PiMcpServers } from './infra/pi/pi-mcp-servers.js'
import { McpServersService } from './services/mcp-servers-service.js'
import { AuthService } from './services/auth/auth-service.js'
import { AuthStorage } from './services/auth/auth-storage.js'
import { ProviderCredentialResolver } from './services/auth/provider-credential-resolver.js'
import type { IProviderCredentialResolver } from './services/ports/provider-credential-resolver.js'
import { PresetService } from './services/preset-service.js'
import { ModelService } from './services/model-service.js'

import { mandatoryExtensions, validateExtensionFeatureDeclarations } from '@taiji/shared'
import type { ImportSourceKind } from '@taiji/shared'
import { getDataDir, getDefaultSessionDir } from '@taiji/shared/paths'
import { initLogger, closeLogger, logger } from './infra/logger.js'
import { probeSingleInstance, registerRuntimeInstance } from './infra/single-instance-guard.js'
// u1b（crash-forensics-and-watchdog D1）runtime 运行日志单例。初始化是组合根职责（与
// initLogger 同形态：模块级单例 + 未初始化 no-op）——不初始化则 getCrashLog()
// 恒返回 no-op，pi-respawn / message-bus 检查 / session 生命周期的全部 runtime 侧
// 事件静默丢弃（crashes/runtime.jsonl 永不创建）。close 挂点属 shutdown 链（u7c）。
import { initCrashLog, closeCrashLog } from './infra/crash-log.js'
import { appendProcessEscapeLog, isContainedStreamError } from './infra/system/uncaught-policy.js'
// B5（memory-leak-remediation §3.2-B5）：sessionData 软删除实现——经 ITrash port
// （services/ports/trash.ts）由组合根注入 SessionDataStore（三层约束 C-comm-03：
// services 层不得 value import infra，装配归组合根）。结构匹配 ITrash.trashFile。
import { trash, trashDirectory } from './infra/system/trash.js'

import { ProcessManager } from './infra/pi/process-manager.js'
import type { RpcClient } from './infra/pi/rpc-client.js'
import { getProviderConfig, clearProviderApiKey, initProviderCredentialResolver, initAggregationRouteAvailabilityCheck, initProviderInstancesReader, cleanLeakedPackages, sanitizeInvalidProviders, isModelsStoreCorrupted, readModels } from './infra/pi/pi-provider-store.js'
// engine-provider-unification u2：pi→zcode provider 启动同步接线（路径拼装 + D7 降级
// 包装收敛在该模块——组合根 import 即执行 main()，降级分支抽独立模块才可单测，
// run-extras-migration 同族先例）。
import { createZcodeProviderMirrorSync, runZcodeProviderStartupSync, type ZcodeProviderStartupSyncDeps } from './services/zcode-provider-sync-wiring.js'
import { getExtensionsDir, getNpmDir, getTmpDir, getProviderExtrasPath, getConfigDir } from './infra/pi/pi-paths.js'
import { getPiGlobalAgentDir, syncBundledResources } from './infra/pi/pi-maintenance.js'
import { runCodemodeStartupMigration } from './infra/pi/pi-codemode-settings.js'
import { PiConfigStore } from './infra/pi/pi-config-store.js'
import { PiSessionStore } from './infra/pi/session-store.js'
import { ModelApiDiscoverer } from './infra/model-api-discoverer.js'
import { ModelConnectionTester } from './infra/model-connection-tester.js'
import { NpmGitInstaller } from './infra/installers/npm-git-installer.js'
import { NpmPluginInstaller } from './infra/installers/plugin-installer-adapter.js'
import { ExtensionResolver } from './infra/installers/extension-resolver.js'
import { PiExtensionSettings } from './infra/pi/pi-extension-settings.js'
import { PiRetrySettings, ensureLlmRetryDefaults } from './infra/pi/pi-retry-settings.js'
import { EventAdapter } from './infra/pi/event-adapter.js'
import { FileChangeDiffAdapter } from './infra/pi/file-change-diff-adapter.js'
import { EventInterpreter, applySessionOccupancyTransition } from './services/session/event-interpreter.js'
import { isGeneratingTurn } from './services/session/types.js'
import { join, resolve, isAbsolute } from 'node:path'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { ExtensionService } from './services/extension-service.js'
import { SkillRegistry } from './services/skill-registry.js'
// [A1 接线] skill 注入映射源（D7 切源）：delivery registry 的 SkillInjector 与
// dispatcher/子代理共用 sessionService 的晚绑定源（见下方 bindSkillMappingSource）。
import { SkillInjector } from './services/session/skill-injector.js'
import { PluginRegistry } from './services/plugin-service/plugin-registry.js'
import { PluginService } from './services/plugin-service/plugin-service.js'
import { WoolExtensionInstaller } from './services/wool-extension-installer.js'
import { GitService } from './services/git-service.js'
import { GitExecutor } from './infra/git-executor.js'
import { GitStateService } from './services/git/git-state-service.js'
import { initSharedRepoObserver, getSharedRepoObserver, bindSharedRepoObserverCallbacks } from './services/git/repo-observer.js'
import { GitChangeTrigger } from './services/git/git-change-trigger.js'
import { GitRepoResolver } from './infra/system/git-repo-resolver.js'
import { GitHeadWatcher } from './infra/system/git-head-watcher.js'
import { CwdWatcher } from './infra/system/cwd-watcher.js'
import { OutputFileWatcher } from './infra/system/output-file-watcher.js'
import { GitInfoReader } from './infra/system/git-info-reader.js'
// turn 边界索引扫描 port 的生产装配（C-comm-03：services 层 IO 须经 port——scan/verify 两
// 原语同名函数在组合根简写属性装配，经 SessionService 构造透传 historyReader/TurnIndexStore）。
import { scanTurnBoundariesForward, verifyTurnBoundaries } from './infra/pi/turn-index-scanner.js'
import type { ITurnIndexScanner } from './services/ports/turn-index-scanner.js'
import { ShellRunner } from './infra/shell-runner.js'
import { WorktreeService } from './services/worktree/worktree-service.js'
import { TerminalService } from './services/terminal/terminal-service.js'
import { disposeTerminalPtysStep } from './services/terminal/dispose-terminal-ptys-step.js'
import { QuotaService } from './services/quota-service.js'
// AggregationQuotaRefresher（provider-aggregation D3/U4，M2）：额度供给编排——事件驱动
// 按需刷新（routes 保存 / set_model 绑定路由 / 绑定路由会话回合收尾），QuotaService 既有
// 节流内去重，零定时器（ADR-0190）。
import { AggregationQuotaRefresher } from './services/aggregation-quota-refresher.js'
import { TtsService } from './services/tts-service.js'
// providers.write/delete/credential 三 RPC 受控代理（provider-plugin-access D4）：命名空间
// 前缀校验 + setProvider 写策略链 + credential resolver 唯一读通道，组合根装配。
import { registerProviderWriteProxy, createPluginManifestReader } from './services/provider-write-proxy.js'
// 三家 TTS driver 工厂与表单派生视图（ai-voice-tts u2，infra/tts 唯一装配出口）——组合根 import
// infra 装配是 C-comm-03 的合法例外（services 层禁 infra，组合根不在此列）。
import { createTtsDriver, getTtsFormModels } from './infra/tts/index.js'
import { FileService } from './services/file-service.js'
import { getSkillDirs } from './infra/pi/discovery-store.js'
import { expandHome } from './utils/path-utils.js'
import { HandoffService } from './services/handoff-service.js'
// MessageBus（wave:bus-core 产物）：per-session 消息广播核心。
// wave:runtime-wiring 在组合根创建单例并注入到 SessionService（session 级消息单通道走
// bus.publish——wave:perf-w09 D1-2 删双写后唯一通道）+
// RuntimeServer（subscribe/unsubscribe RPC handler + ConnectionManager.onClose → unsubscribeAll）。
import { MessageBus, DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS } from './services/message-bus/message-bus.js'
// workflow-next 域（B6 切流终态）：恒装配只读投影 + 推送 ingestion + 控制面薄转发。
import { WorkflowNextProjection } from './services/workflow-next/run-projection.js'
import { WorkflowNextQueries } from './services/workflow-next/run-queries.js'
import { WorkflowNextControl } from './services/workflow-next/control.js'
import { setWorkflowNextServices } from './services/workflow-next/event-ingestion.js'
// workflow-next 域的 IO 实装（C-comm-03：services 层零 node:fs，投影/控制面 IO 端口由
// 组合根装配 infra 实装；transport 的 RPC 端口类型取 handle 边界声明）。
import { createWorkflowNextProjectionIo } from './infra/workflow-next/projection-io.js'
import { createWorkflowNextActionReplyIo } from './infra/workflow-next/action-reply-io.js'
import type { WorkflowNextRpcPort } from './transport/session-message-handler.js'
import { getAppVersion } from './services/plugin-service/plugin-version-checker.js'
import { ReleaseChecker } from './services/update/check/release-checker.js'
import { createB1UpdateBridge, channelFromProcess } from './services/update/b1-bridge.js'
import { createUpdateOrchestrator } from './services/update/orchestrator.js'
import { createUpdateState } from './services/update/state/update-state.js'
import { createUpdateAutoCheck } from './services/update/state/autocheck.js'
import { resolveUpdateDir } from './services/update/download/update-paths.js'
import { setProxyHint } from './services/update/download/proxy-config.js'
import { FsExecutor } from './infra/fs-executor.js'
import { RecentWorkspacesStore } from './services/workspace/recent-workspaces-store.js'
import { ProjectStore } from './services/project/project-store.js'
import { ImportService } from './services/session/import-service.js'
import { ExternalFileImportSource } from './services/session/import-source-external-file.js'
import { ZcodeImportSource } from './services/session/import-source-zcode.js'
import type { SessionImportSource } from './services/session/import-source.js'
// zcode 源默认库 = 宿主 HOME 下 zcode 会话库动态推导（zcode-session-source 与引擎包
// db-path.ts 同源 SDK 常量，session-reader-shared-core U10 起唯一承载）
import { hostZcodeDbPath } from '@zhushanwen/zcode-session-source'
import { WorkspaceService } from './services/workspace/workspace-service.js'
// D8-1（perf W29）：后台初始化序列（listen 后执行）——独立模块承载使「migrateBuiltin →
// autoUpgrade 顺序」可 spy 断言（06 §5 门禁），组合根只负责构造与注入。
import { runStartupBackgroundInit } from './services/startup-background-init.js'
// u5（crash-forensics-and-watchdog D3）：reattach 编排 + 孤儿收殓完成 promise 交付回调。
import { runStartupReattach } from './services/startup-reattach.js'
import { setHolderFatalHandler } from './infra/pi/holder-socket.js'
import { findHolderInstance, holderMode, listHolderInstances } from './infra/pi/holder-process.js'
// connection-datasync-ssot §6.1：实例标识 env 名（TAIJI_RUNTIME_ID，supervisor spawn 时
// 与 token 同点注入；env 名 SSOT 在 shared，禁字面量）。
import { REMOTE_RESTART_EXIT_CODE, RUNTIME_ID_ENV } from '@taiji/shared'
// u17（设计 §6.12）：spawn 清单读侧在 infra SSOT（读写同模块）；组合根注入给 services 层
// （D6c port 纪律——reap/startup-background-init 不直接 import infra）。
import { readSpawnMarkerList, readSpawnMarkerEntries, sweepStaleSpawnMarkerTmpFiles } from './infra/pi/spawn-markers.js'
// E 程序（会话摘要投影 + 增量通道）：摘要投影与增量发布单点。
import { createSessionSummaryPublisher, type SessionSummaryPublisher } from './services/session/session-summary-publisher.js'
import { writeColdSessionStopped } from './services/session/cold-session-terminal.js'
// A1-2（provider-config-quota 架构）：models.json 寄生字段 → config/providers.json 迁移。
// 挂载薄包装在独立小模块 run-extras-migration.ts（失败语义 + 返回值契约可单测，
// 组合根 import 即执行 main() 不可直测）；此处 readExtrasWithFallback 供 QuotaService 双读。
import { readExtrasWithFallback } from './services/migration/provider-extras-migration.js'
import { runProviderExtrasMigration } from './services/migration/run-extras-migration.js'
import { migrateProviderEnabledToWhitelist } from './services/migration/legacy-provider-migration.js'
import { TaijiProviderStore } from './services/provider-extras-store.js'
import { ProviderInstancesStore, guardCredentialWriter } from './services/provider-instances-store.js'
import { getProviderInstancesPath } from '@taiji/shared/provider-store-paths'
import { getEngineRootsSpawnEnv } from './services/session/engine-roots.js'
// M3（relay-spawn-transport §3.4.3）：subagent control server——引擎进程 spawn 权收归
// runtime 的承接面（u-m3-control）。env 注入在 process-manager（getControlSpawnEnv，
// 与 server 激活状态联动）。
import { initControlServer, deinitControlServer, getActiveControlServer } from './infra/subagent-control/control-server.js'
import { createHostBridgeRuntime } from './infra/host-bridge/wiring.js'
import { setHostBridgeRuntime } from './infra/host-bridge/dispatch.js'
import { toErrorMessage } from './utils/errors.js'
import { spawnDataDirContractViolation } from './utils/runtime-env.js'
// W8 宿主接线：runtime 协议客户端的自持引擎实例 dispose 钩子（idle 5min 复用的
// 回收路径之外，进程退出的兜底回收——设计 §3.6 退出钩子落点）。
import { disposeRuntimeEngineClients } from './services/session/subagent-engine-history.js'

// 组合根 argv 解析（remote-access D9）：解析逻辑与单测在 utils/runtime-args.ts（本文件
// import 即执行 main() 不可直测，故提取；`=` 形态取值按首个 = 切分防路径含 = 截断）。
import { parseRuntimeArgs } from './utils/runtime-args.js'

function parseArgs(): ReturnType<typeof parseRuntimeArgs> {
  try {
    // eslint-disable-next-line no-magic-numbers -- argv[0] is node, argv[1] is script
    return parseRuntimeArgs(process.argv.slice(2))
  } catch (error) {
    console.error(toErrorMessage(error))
    process.exit(1)
  }
}

/**
 * 解析 WS auth token（S1-W1，spec §3.3 D4）：优先 env TAIJI_RUNTIME_TOKEN（Electron 主进程
 * spawn 时注入），缺失时 fallback 读 <dataDir>/runtime-token 文件（CLI / 脚本消费的通道）。
 * 两者都缺失 → 返回 null（fail-closed：ConnectionManager 拒绝全部 WS 连接）。
 *
 * 独立函数而非内联：解析链与 fail-closed 语义是传输安全的关键路径，后续 D4 校验期
 * 单测可直接 import 此函数探针（env 注入 / 文件注入 / 双缺失三态）。
 */
function resolveRuntimeToken(): string | null {
  const envToken = process.env.TAIJI_RUNTIME_TOKEN
  if (envToken && envToken.trim().length > 0) return envToken.trim()
  try {
    const fileToken = fs.readFileSync(join(getDataDir(), 'runtime-token'), 'utf-8').trim()
    if (fileToken.length > 0) return fileToken
  } catch (error) {
    // token 文件不存在/不可读 → 落到下方 fail-closed warning（正常 dev 直跑场景，
    // scripts/verify-*.sh 会显式注入 env 或写 token 文件）。
    // debug 级（prod info 过滤）：文件不存在是常态路径不刷屏，dev 排查权限类失败时可见
    console.debug('[runtime] read <dataDir>/runtime-token failed:', error)
  }
  console.warn('[runtime] WS auth token unavailable (TAIJI_RUNTIME_TOKEN env / <dataDir>/runtime-token both missing) — fail-closed: ALL WebSocket connections will be rejected')
  return null
}

/**
 * 解析实例标识（connection-datasync-ssot §6.1）：env TAIJI_RUNTIME_ID（supervisor
 * spawn 时与 token 同点签发注入，env 名 SSOT = RUNTIME_ID_ENV）。auth 成功应答经
 * ConnectionManager 回传给客户端（连接控制器与目标快照核对「连的是谁」）。
 *
 * 缺失容忍置 null——与 token 的 fail-closed 语义刻意相反：裸跑（脚本/测试直起
 * runtime，无 supervisor spawn 链）时 env 缺失是常态形态，实例核对失败不拒连接
 * （fail-fast 消费侧在 renderer 连接控制器）；token 缺失则拒绝全部连接。
 */
function resolveRuntimeId(): string | null {
  const raw = process.env[RUNTIME_ID_ENV]
  return raw && raw.trim().length > 0 ? raw.trim() : null
}

/**
 * sd-u5/u6 共用：组合根 agentSettledListeners 多播列表的订阅装配（add + 返回退订函数）。
 * sessionDelivery（send 排队）与 notify-claims settle 兑现路径同一列表、同一语义。
 */
function subscribeAgentSettledIn(
  listeners: Set<(sessionId: string) => void>,
): (cb: (sessionId: string) => void) => () => void {
  return (cb) => {
    listeners.add(cb)
    return () => { listeners.delete(cb) }
  }
}

/** spawn 数据目录契约校验（缺省反转护栏）：违规时打印全部违规项并 exit(1)。断言失败时连
 *  日志都不该写（日志目录本身就是要保护的对象），故本检查必须早于任何 getDataDir() 消费
 *  （含 main 内的 initLogger）。打包态必带显式数据目录（main 成对注入），裸跑/验证脚本走
 *  缺省落 dev 树不适用。 */
function exitIfDataDirContractViolated(): void {
  const contractViolation = spawnDataDirContractViolation(process.env)
  if (contractViolation) {
    console.error(contractViolation.join('\n'))
    process.exit(1)
  }
}

/**
 * mandatory 扩展清单 tier 值域校验（boot fail-fast）：resolveJsonModule 对 JSON 字符串值
 * 宽化推断，「as MandatoryExtension[]」断言只约束形状不约束值域（b33-F3 tsc 探针实证——
 * tier 拼写错误编译期恒过，会静默流入自动安装链）。组合根启动期值域校验堵住该缺口：
 * 非法值列出全部违规条目与合法值清单后 exit(1)。
 */
function exitIfMandatoryExtensionTierInvalid(): void {
  const VALID_TIERS = ['infrastructure', 'feature']
  const invalid = mandatoryExtensions.filter((ext) => !VALID_TIERS.includes(ext.tier))
  if (invalid.length > 0) {
    console.error(
      `[runtime] fatal: mandatory-extensions.json has invalid tier value(s): ${invalid.map((e) => `${e.name}=${String(e.tier)}`).join(', ')} — valid tiers: ${VALID_TIERS.join(', ')}; fix packages/shared/src/mandatory-extensions.json and retry`,
    )
    process.exit(1)
  }
}

/**
 * mandatory 扩展清单 features 声明结构校验（boot fail-fast，W0）：声明是发行版事实，
 * 结构非法（非 camelCase id / 重复 id / 缺 label / default 非布尔 / 未知字段）在启动期
 * 列出全部违规条目后 exit(1)（与 tier 值域校验同形态；脚本侧 = scripts/lib/extension-features.mjs）。
 */
function exitIfMandatoryExtensionFeaturesInvalid(): void {
  const problems: string[] = []
  for (const ext of mandatoryExtensions) {
    for (const problem of validateExtensionFeatureDeclarations(ext.features)) {
      problems.push(`${ext.name}: ${problem}`)
    }
  }
  if (problems.length > 0) {
    console.error(
      `[runtime] fatal: mandatory-extensions.json has invalid features declaration(s):\n  - ${problems.join('\n  - ')}\nfix packages/shared/src/mandatory-extensions.json and retry`,
    )
    process.exit(1)
  }
}

/** 单实例互斥检查判定：同数据目录已有活实例则打印定位信息并拒绝启动（exit(1)）——双 runtime
 *  会 reattach 并销毁对方 sessions/subagents。检查语义与判据见 single-instance-guard.ts 模块头注。 */
function exitIfInstanceConflict(guardProbe: Awaited<ReturnType<typeof probeSingleInstance>>): void {
  if (guardProbe.blocked && guardProbe.holder) {
    const holder = guardProbe.holder
    console.error('[runtime] fatal: data directory already served by a live runtime instance — refusing to start (dual runtime would reattach + destroy its sessions/subagents)')
    console.error(`  data dir : ${getDataDir()}`)
    console.error(`  live at  : 127.0.0.1:${holder.port} (source: ${holder.source}${holder.pid !== undefined ? `, pid ${holder.pid}` : ''})`)
    if (holder.reachable) {
      console.error(`  recovery : \`lsof -i :${holder.port}\` to identify the process; stop it (or wait for its exit on app restart) and retry.`)
    } else {
      // 预登记窗口拒绝：持有 pid 存活但端口尚未 listen——并发同启中，或 pid 复用误判（保守侧）。
      console.error(`  recovery : holder pid ${holder.pid} is alive but not listening yet (concurrent startup in progress) — wait for it to finish starting and retry, or \`ps -p ${holder.pid}\` to identify it; if it is NOT a runtime process (pid reuse) remove runtime-instance.json and retry.`)
    }
    console.error('             for a second concurrent instance use a separate TAIJI_AGENT_DATA_DIR — dev/e2e/acceptance must NOT inherit the prod data dir')
    process.exit(1)
  }
}

/** A1-2 迁移成功后的 models.json 清洗 + 写读错位自愈。仅迁移成功后执行（失败时寄生数据未出
 *  models.json，sanitize 会物理删除空壳条目致寄生数据永久丢失，round 1 review DG#3；门控
 *  返回值语义由 run-extras-migration.test.ts 检查）。 */
async function sanitizeProvidersAfterExtrasMigration(
  extrasMigration: Awaited<ReturnType<typeof runProviderExtrasMigration>>,
  providerExtrasStore: TaijiProviderStore,
): Promise<void> {
  if (!extrasMigration.ok) return
  // 清洗 models.json：① 空串键剥除（pi minLength:1 全集）+ ② catalog 条目的 provider 级键处置
  // （api 一律剥除 / baseUrl 按 extras 网关标记）→ 再做既有空壳判定/修复（设计 D2 顺序契约）。
  // 历史背景：空壳 provider（五字段全缺）导致 bundled pi 0.80.3 严格校验时整个 models.json
  // 加载失败（Model not found）。系统 pi 0.83 容错但 bundled 不容错，重装后必现；
  // sanitize 让 taiji 自愈这种脏数据（如外部脚本写入的测试 fixture）。
  // 标记读取经注入的同步原语（C-comm-03：infra/pi 层不 import services 实现，设计 D2 审查 R3-3）。
  const sanitizeOutcome = sanitizeInvalidProviders({
    getExtrasSync: (providerId) => providerExtrasStore.getExtrasSync(providerId),
  })
  // D2② 写读错位自愈（写序契约「先写 extras 标记、后写 models.json」的崩溃中间态 =
  // 标记在、models.json 无 baseUrl 键）：清多余标记。锁内写在本 async 阶段执行，
  // 不塞进同步清洗段。标记已被并发清除时短路不调 modify（modify 无内容 diff 检查，
  // 避免无谓写盘）。
  for (const providerId of sanitizeOutcome.staleGatewayMarkers) {
    if (providerExtrasStore.getExtrasSync(providerId)?.gatewayBaseUrl === undefined) continue
    await providerExtrasStore.modify(providerId, current => {
      const next = { ...current }
      delete next.gatewayBaseUrl
      return next
    })
  }
}

/** WS listen 失败的进程退出裁决：端口被占（EADDRINUSE）打可操作排查指引（指向恢复动作：
 *  查占用 → 关实例 → 重启），其余错误原样打印；均快速失败 exit(1)。与 ConnectionManager.start
 *  reject 的分工：传输层对 listen 失败（EADDRINUSE 等）只 reject（对齐 callback-server.ts 先例，
 *  可被测试捕获/换端口重试，不杀进程）；进程退出决策归组合根，而非静默退出。 */
function exitOnListenFailure(err: unknown, port: number): never {
  const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined
  if (code === 'EADDRINUSE') {
    console.error(`[runtime] fatal: 端口 ${port} 被占用（EADDRINUSE）——可能已有另一个 taiji 实例在运行。`)
    console.error(`  排查: lsof -i :${port} 查看占用进程；关闭其他实例后重启。原始错误: ${toErrorMessage(err)}`)
  } else {
    console.error('[runtime] fatal: WS listen failed:', err)
  }
  process.exit(1)
}

/** M3：subagent control server 初始化（server.start() 之前（先初始化再 listen）；listen 失败
 *  fatal——「以为 runtime 在管、实际 local spawn」的静默分裂比启动失败更危险，D9）。
 *  engineNodeEnv 由组合根注入（getEngineRootsSpawnEnv 产物；infra 不 import services）。
 *  publish = raw mirror 帧出口（§3.4.4：镜像字节 → SubagentTee → WS 帧）。 */
async function initControlServerOrExit(projectRoot: string, messageBus: MessageBus): Promise<void> {
  try {
    await initControlServer({
      projectRoot,
      engineNodeEnv: getEngineRootsSpawnEnv(projectRoot),
      publish: (sid, msg) => messageBus.publish(sid, msg),
    })
  } catch (err) {
    console.error('[runtime] fatal: subagent control server init failed:', err)
    process.exit(1)
  }
}


/** 默认会话目录启动即确保存在（landing「默认会话」固定入口，用户裁决 2026-10-22，与
 *  <dataDir> 配置目录同一保障时机）。失败不阻塞启动——后续经 workspace.defaultSessionDir
 *  RPC 幂等重试自愈，仍失败则前端隐藏入口。 */
function ensureDefaultSessionDir(): void {
  try {
    fs.mkdirSync(getDefaultSessionDir(), { recursive: true })
  } catch (err) {
    // 降级策略：不阻塞启动——后续经 workspace.defaultSessionDir RPC 幂等重试自愈，
    // 仍失败则前端隐藏入口（见上方 JSDoc），故此处只记录不传播。
    console.error('[runtime] ensure defaultSession dir failed (non-fatal, will retry on RPC):', err)
  }
}

function assertPluginServiceWiring(pluginService: PluginService): void {
  if (!pluginService.hasProviderEntries) {
    throw new Error('[runtime] PluginService.deps.providerEntries 未接线（卸载时 models.json 条目清理将静默跳过，apiKey 残留）。恢复：组合根构造 deps 注入 providerEntries port')
  }
  // U7 装配自检（与 hasProviderEntries 同构，启动 fail-fast）：piExtensionInstaller 漏接
  // 的降级分支（双产物条目只装插件侧）在生产对话链才可见——对话报「模型不存在」而非
  // 安装时失败。
  if (!pluginService.hasPiExtensionInstaller) {
    throw new Error('[runtime] PluginService.deps.piExtensionInstaller 未接线（双产物条目安装时 pi 扩展成员将被静默跳过，对话无 streamSimple 扩展）。恢复：组合根构造 deps 注入 WoolExtensionInstaller 实例')
  }
}

function logBtwStartupRebuild(lines: number): void {
  if (lines > 0) {
    console.log(`[btw] startup rebuild: lines rebuilt=${lines}`)
  }
}

/** wool-catalog.json 存量缓存一次性清理（目录权威已收敛进 models.json 条目，存量文件是
 *  无消费方的孤儿——启动时 best-effort 删除，失败只 warn 不阻塞）。 */
function cleanupLegacyWoolCatalog(): void {
  try {
    const legacyCatalogPath = join(getDataDir(), 'wool-catalog.json')
    if (fs.existsSync(legacyCatalogPath)) fs.unlinkSync(legacyCatalogPath)
  } catch (e) {
    // 降级策略：孤儿缓存清理是 best-effort，残留文件无消费方无害，失败不阻塞启动，
    // 故只记录不传播。
    console.warn(`[runtime] legacy wool-catalog.json cleanup failed (ignored): ${toErrorMessage(e)}`)
  }
}

function wireShutdownSignalHandlers(shutdown: (signal: string, exitCode?: number) => Promise<void>): void {
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  if (holderMode() === 'holder') {
    try {
      const stdinIsPipe = fs.fstatSync(0).isFIFO() || fs.fstatSync(0).isSocket()
      if (stdinIsPipe) {
        process.stdin.resume()
        process.stdin.on('end', () => { void shutdown('stdin-eof', 1) })
      }
    } catch (err) {
      // 无 fd 0（守护/嵌入式启动环境）：无法判定 stdin 形态，保守不启用 stdin-eof 关停；
      // 可选监听失败不影响其余信号路径，只记录不传播。
      console.warn(`[runtime] stdin fstat failed, stdin-eof shutdown disabled: ${toErrorMessage(err)}`)
    }
  }
  if (process.connected) process.on('disconnect', () => {
    void shutdown('disconnect', 1)
  })
}


async function main(): Promise<void> {
  const { port, projectRoot, builtinPluginsDir, remoteAccess, mobileDist } = parseArgs()
  const effectiveRoot = projectRoot ?? process.cwd()

  // spawn 数据目录契约校验（缺省反转护栏）：必须在任何 getDataDir() 消费（含下方
  // initLogger）之前——断言失败时连日志都不该写（日志目录本身就是要保护的对象）。
  exitIfDataDirContractViolated()
  // mandatory 扩展清单 tier 值域校验（boot fail-fast）：先于一切装配/自动安装链消费
  // mandatoryExtensions——坏清单在启动即拦截，不带病安装。
  exitIfMandatoryExtensionTierInvalid()
  exitIfMandatoryExtensionFeaturesInvalid()

  // perf W29（D8-1）启动耗时分解探针（06 §5 m-7）：listen 前各段打点，
  // 输出进日志文件供 D8 价值评估（基线实测：getPiVersion 1.1-1.3s 主导 listen 延迟）。
  const tStart = performance.now()

  // 日志持久化（架构约定 #4）：组合根最早期初始化 + monkey-patch console。
  // 必须在所有 service 创建前（runtime 内 ~140 处裸 console.log 经 patch 自动落盘）。
  // [HISTORICAL] handoff 2026-07-04 P1「pi 静默卡死」——之前日志只在终端，关掉即丢，
  // 无法事后诊断 pi 发了什么事件。initLogger 后所有 console.* 自动 tee 到
  // <dataDir>/logs/runtime-YYYY-MM-DD.log。
  initLogger(getDataDir())

  // 单实例互斥检查（2026-09-22 双 runtime 事故，从根源修复）：同数据目录已有活实例则拒绝启动。
  // 必须早于一切子进程 spawn / service 构造——此刻拒绝零清理负担；置于 initLogger 后
  // 使拒绝报错落盘可见。检查语义与判据见 single-instance-guard.ts 模块头注。
  const guardProbe = await probeSingleInstance(getDataDir())
  exitIfInstanceConflict(guardProbe)
  // 预登记本实例（probe 通过即写、早于 listen）：并发同启同目录时，后到实例的 probe
  // 读到本登记即因 pid 存活拒绝——漏防窗口从「probe→listen」（秒级）缩到单文件原子
  // 写内。listen 成功后无需重复登记（登记内容不含 listen 结果）；写失败不阻塞（文件
  // 非权威，supervisor runtime.port 通道并行）。
  registerRuntimeInstance(getDataDir(), port)

  // 旧 run 域按龄留存清扫已随 workflow 域重做退役（设计不做按龄留存：run 随会话
  // 整树删除回收）；子代理域事件文件留存维护由 extension 侧 session-lifecycle 的
  // runRetentionMaintenanceSweep 承接。

  // u1b（crash-forensics-and-watchdog D1）：runtime 运行日志单例初始化。位置与时序对齐上方
  // initLogger（同处于组合根最早期、数据目录 getDataDir() 可用性已由 initLogger 验证）；
  // 必须在任何 service 可能 append 之前——pi-respawn 的 auto-respawn 四态、message-bus
  // 检查的 frame-truncated/registry-miss、session 生命周期事件全部经 getCrashLog()
  // 单例落 `<dataDir>/logs/crashes/runtime.jsonl`。幂等；目录创建失败降级 no-op
  // （旁路设施故障不放大为调用链故障，见 crash-log.ts 契约）。第二参注入 logger
  // 单例作留痕出口（write 失败 / endAndAwait 超时 warn/error）——crash-log 不
  // import logger，logger → crash-log 单向（循环依赖零容忍，C-comm-01）。
  initCrashLog(getDataDir(), logger)

  // S1-W1：token 解析在 initLogger 之后（fail-closed warning 落盘）、server 构造之前。
  const runtimeToken = resolveRuntimeToken()

  // Infrastructure
  // Host Bridge（C1）：runtime 侧 IPC 服务端 + 主主体登记/撤销；进程钩子在 pm 构造时注入
  // （钩子闭包在 spawn 后才求值 hostBridge，声明顺序安全）
  const pm = new ProcessManager(effectiveRoot, {
    onClientStarted: (client) => {
      hostBridge.attachMain(client)
    },
    onClientDestroyed: (client) => {
      hostBridge.detachMain(client)
    },
  })
  const hostBridge = createHostBridgeRuntime({
    dataDir: getDataDir(),
    resolveSessionIdOf: (target) => pm.getSessionIdByClient(target as RpcClient),
    onLog: (msg, detail) => console.warn(`[host-bridge] ${msg}`, detail ?? ''),
  })
  setHostBridgeRuntime(hostBridge)
  // MF-5：桥接断连收尸——连接断开/撤销时取消该来源的对话框（current 经 onCurrentCancelled
  // 摘挂起表 + respond(null) + 失效帧；queued 直接 reject）。
  hostBridge.setConnectionClosedHandler((processInstanceId) => {
    server.cancelBridgeDialogsByOrigin(processInstanceId)
  })

  // Transport layer
  // remote-access U0.1 装配（D1/D2/D3/D9）：host / remoteTokenProvider / mobileStaticHandler
  // 三字段语义见 buildRemoteAccessListenOptions（装配决策收敛在该 helper）。
  const server = new RuntimeServer(port, projectRoot, runtimeToken, {
    ...buildRemoteAccessListenOptions(remoteAccess, mobileDist),
    // 实例标识（connection-datasync-ssot §6.1）：auth 成功应答回传；env 缺失（裸跑）
    // 容忍置 null，不 fail-closed——见 resolveRuntimeId。
    runtimeId: resolveRuntimeId(),
    // 应用版本（desktop-remote-connect M1，RuntimeHostInfo.appVersion 数据源）：复用
    // 既有 getAppVersion 解析链（构建期 tsup define env 优先 / dev 回退读 package.json），
    // 不另造入参通道；fs 回退读留组合根（transport 层零 fs）。
    appVersion: getAppVersion(),
    // server 主机环境（desktop-remote-connect M1，RuntimeHostInfo.hostname/platform/
    // osVersion 三字段数据源）：node:os 环境读留组合根（对齐 appVersion 的注入形态），
    // transport 层零 node:os 直用。
    hostEnvironment: { hostname: hostname(), platform: platform(), osVersion: release() },
    // 远程受控重启（desktop-remote-connect M1）：runtime.restart 受理后的退出走与 SIGTERM
    // 同一条 graceful shutdown 链，只是退出码换成 REMOTE_RESTART_EXIT_CODE（supervisor 按
    // 退出码分类「请求重启」）——此前传输层直接 process.exit，跳过 flush / 子进程收尾 /
    // 日志落盘。shutdown 声明在下方：闭包只在 server.start 之后的协议帧上被调用，恒就绪
    // （先声明后构造的同款形态，见 resolveSessionFilePath）。
    onRestartRequested: () => void shutdown('runtime.restart', REMOTE_RESTART_EXIT_CODE),
  })

  // MessageBus 单例（wave:runtime-wiring）：per-session 消息广播核心。
  // 在 server 构造后、setServices 前创建并注入——server 的 ConnectionManager.onDisconnect
  // 回调经 setMessageBus 拿到引用，setServices 装配 sessionHandler 时读 server.messageBus。
  // 默认 ring 容量 1000（bus-core DEFAULT_RING_CAPACITY，D4 决策）。
  //
  // u8 接线（实施计划偏差表 D1 移交项，u4a-outbound-guard 遗留）：push 通路（MessageBus
  // 第二参）与 reply 通路（下方 server.setServices 的 replyGuardResolver）共用同一
  // resolver 实例——出站帧超限的占位文案（formatTruncationNote / formatReplyOversizeMessage）
  // 从「（见 runtime 日志）」升级为携带 session 文件实路径（错误规格表「出站 reply/push 超
  // 32MB」两行的恢复指引）。闭包引用 sessionService 声明在下方（createAdapter/
  // notify-claims 接线同款「先声明后构造、调用时恒就绪」模式——publish/reply 仅发生在
  // server.start 后，构造期无调用窗口）。解析链：活跃 session 直读内存 sessionFilePath；
  // 否则扫盘（findScannedSession）兜底冷 session。实现抛错被检查吞掉退化为 null 占位
  // （resolvePathSafe，不打断消息流转）。
  const resolveSessionFilePath = (sessionId: string): string | null | undefined =>
    sessionService.getSession(sessionId)?.sessionFilePath ?? sessionService.findScannedSession(sessionId)?.filePath
  // 首参缺省 = DEFAULT_RING_CAPACITY（1000）。D1（u8）：resolver 见上方 const（两通路共用）；
  // resolver 抛错被 resolvePathSafe 吞掉退化为「（见 runtime 日志）」占位，不打断消息流转。
  //
  // chat-log 文件即日志（docs/chat-log-filelog/api.md）：尾读器注册表在 bus 之后构造——
  // send 走 bus.publish，推送快照经 buildFileLogSnapshotView 装配；同一实例随后经
  // sessionService.setChatLog 交给门面（transport 消费的窄端口）。
  const messageBus = new MessageBus(undefined, { ...DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS,
    resolveSessionFilePath })
  const tailReaders = new TailReaderRegistry({
    resolveFile: (sessionId) => resolveSessionFilePath(sessionId) ?? undefined,
    send: (sessionId, frame) => messageBus.publish(sessionId, frame),
    pushSnapshot: (sessionId, snapshot) => {
      const cut = buildFileLogSnapshotView(snapshot)
      messageBus.publish(sessionId, { type: 'session.snapshot', payload: buildSessionSnapshotReply(sessionId, cut) })
    },
    instance: randomUUID(),
    isActive: (sessionId) => sessionService.getSession(sessionId) !== undefined,
  })
  messageBus.setChatLogFrameObserver((sessionId, frame) => {
    // message_end 已在 beforeForward 配对；其余帧统一在 bus 出站口观察，覆盖直接 publish 的 notice/fileChanges。
    if (frame.type === 'message.message_end' || frame.type === 'message.entry_appended' || frame.type === 'session.snapshot') return
    tailReaders.ensure(sessionId).observeFrame(frame)
  })
  // [chat-log filelog R15] notice 的 afterOrdinal 序列化前注入：live 帧锚点与 runtime 提示
  // 记录（observeFrame 的 tailOrdinal 兜底）共用同一个尾读器水位——否则 core 按本地 W 挂载、
  // runtime 记录按尾序号记录，重同步后同一提示行位置移位。file_changes 不注入：尾读器构造
  // 记录用自持 tailOrdinal（文件顺序），core 不读该字段；changeSetInvalidated 是 live-only
  // 非记录（尾读器跳过），两处注入均无消费者。
  messageBus.setChatLogFrameEnricher((sessionId, frame) => {
    if (frame.type !== 'message.notice') return
    const payload: unknown = frame.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return
    if ((payload as Record<string, unknown>)['afterOrdinal'] !== undefined) return
    ;(payload as Record<string, unknown>)['afterOrdinal'] = tailReaders.ensure(sessionId).watermark
  })
  server.setMessageBus(messageBus)

  // ── Phase 1: create all service instances (no cross-service deps at construction time) ──

  // 打包模式 bundled 资源同步（skills/extensions，全仓唯一 bundled skills 同步点，
  // 打包版全新安装依赖）。
  // D8-1（perf W29）：同步段保持 listen 前——「首次配置读取前」硬约束（06 §3.3 证据）。
  const tSyncMigrations = performance.now()
  syncBundledResources()
  // 清理 settings.json.packages 中泄漏到 pi 全局目录的相对路径项（架构约定 #1 隔离保障）
  cleanLeakedPackages()
  // 启动迁移（codemode 设计 D1/D2/A1 + tool-declaration-slimming D4），两迁移组合语义：
  // codemode = defaultTools 字段缺失 → 幂等写 ["+codemode"]，字段存在（任何内容）→ 不碰；
  // tool_search = 幂等追加——字段缺失 → 写 ["+tool_search"]，字段存在且不含任何 tool_search
  // 条目（+/-/纯名任一形态都不在场）→ 尾部追加 "+tool_search"，`-tool_search` 视为已含
  // 不追加（用户关闭不被打回）。两迁移顺序由 runCodemodeStartupMigration 结构性固定
  // （codemode 在先）。置于 cleanLeakedPackages 之后同窗口
  // （listen 前同步段、先于一切 pi 进程 spawn）。settings.json 损坏时两个启动写点
  // （cleanLeakedPackages 与本迁移）均被 updateSettingsFields 锁内损坏预检统一拒入：
  // 结构化告警含路径与恢复指引，坏文件原样保留（不隔离改名、不空基线写回），修复后
  // 重启自动补跑；写点失败均不阻塞启动（ES1 风格）。
  runCodemodeStartupMigration()
  // PiConfigStore 提前构造（纯委托无副作用）：下方 A1-2 迁移经 port 读写 models.json。
  const configStore = new PiConfigStore()
  // TaijiProviderStore：config/providers.json 唯一读写者（组合根单例，下方注入迁移/ConfigService/QuotaService）。
  const providerExtrasStore = new TaijiProviderStore(getProviderExtrasPath())
  // ProviderInstancesStore：provider-instances.json 唯一读写者（provider-instances 设计，
  // 组合根单例；路径公式 SSOT = getProviderInstancesPath，含明文凭据 → store 内部 0600）。
  const providerInstancesStore = new ProviderInstancesStore(getProviderInstancesPath(getConfigDir()))
  // step2（provider 级 enabled → enabledModels 白名单）先于 A1-2：A1-2 会剥除 enabled
  // 字段，先跑保住启停语义。后台序列的 migrateProviderConfig 会再调 step2，幂等 no-op。
  await migrateProviderEnabledToWhitelist(configStore)
  // A1-2：models.json 寄生字段（quota/authMethod/models[].enabled）剥离迁入 providers.json。
  // 顺序约束：必须在 sanitizeInvalidProviders 之前——sanitize 对非 catalog 空壳条目（八字段
  // 全缺，如 setProvider 仅传 quota/name 的历史形态）直接删除，先迁移才能把其寄生数据保入
  // providers.json。迁移失败不阻塞启动（warn + 下次重试，幂等），失败语义收在
  // run-extras-migration.ts 薄包装（返回值契约由其单测检查）。
  const extrasMigration = await runProviderExtrasMigration(configStore, providerExtrasStore)
  // 清洗 models.json：仅迁移成功后执行（失败时寄生数据未出 models.json，sanitize 会物理
  // 删除空壳条目致寄生数据永久丢失，round 1 review DG#3；门控返回值语义由
  // run-extras-migration.test.ts 检查），清洗与写读错位自愈见 helper。
  await sanitizeProvidersAfterExtrasMigration(extrasMigration, providerExtrasStore)

  const sessionStore = new PiSessionStore()
  const modelSource = new ModelApiDiscoverer()
  // IModelConnectionTester port 的 infra 实现（D-21 端口化）：组合根构造 + 经
  // server.setServices 注入 settingsHandler ctx（transport 不再 value import infra）。
  const connectionTester = new ModelConnectionTester()
  const extensionInstaller = new NpmGitInstaller()
  const extensionResolver = new ExtensionResolver({
    settingsDir: configStore.getPiAgentDir(),
    thirdPartyDir: getExtensionsDir(),
    npmDir: getNpmDir(),
  })
  // IExtensionSettings port 的 infra 实现：经 pi-settings-store 统一读写 settings.json（D17）。
  // RT-3#12：构造不再对齐全局 settings 路径（生产实参与 getSettingsPath() 同值，属 no-op
  // 副作用）；settings.json 路径 = pi-settings-store 模块级单一所有者的默认值。
  const extensionSettings = new PiExtensionSettings(configStore.getPiAgentDir())
  // ILlmRetrySettings port 的 infra 实现：settings.json retry 域读写（无参构造，同上）。
  const llmRetrySettings = new PiRetrySettings()
  // 首装/未配置 provisioning（幂等 ensure，事件驱动非定时）：retry 域无显式键 → 写入 taiji
  // 产品默认（10 次 / 5s 初始间隔）；已有显式配置不碰。失败仅告警不阻断启动。
  ensureLlmRetryDefaults()
  // ICodemodeSettings port 的实现：settings.json defaultTools 域开关读写（codemode 设计
  // D1/A1——损坏检查经 getSettingsCorruption 单点，字段域写入经 pi-codemode-settings）。
  const codemodeSettings = new PiCodemodeSettings()
  // IMcpServers port 的实现 + service 组合层（pi-mcp-management 装配波 u2b）：mcp.json
  // 唯一写入口 = PiMcpServers 内部的 pi-mcp-store（D2 结构保证——本装配后 taiji 内
  // 不存在第二写入口）；projectRoot 同 ProcessManager 锚点（probe 二进制定位 findPiExecutable
  // 入参，dev 模式 = apps/electron 目录）。onTestResult = probe 终态回填通道（u5b 打回
  // 接线）：`mcp.test` 异步句柄的完成侧经 mcp:testResult 广播帧送达 renderer（server 于
  // 本装配点之前构造，broadcastServerMessage 委托 broker 纯全局通道；回调在 WS 请求后才
  // 会触发，broker 未装配窗口不可达）。
  const mcpServers = new PiMcpServers({
    projectRoot: effectiveRoot,
    onTestResult: (event) =>
      server.broadcastServerMessage({ id: server.nextPushId(), type: 'mcp:testResult', payload: event }),
  })
  const mcpServersService = new McpServersService(mcpServers)
  const extensionService = new ExtensionService({
    settingsDir: configStore.getPiAgentDir(),
    projectRoot: effectiveRoot,
    installer: extensionInstaller,
    resolver: extensionResolver,
    extensionSettings,
    configStore,
    extensionsDir: getExtensionsDir(),
    npmDir: getNpmDir(),
    tmpDir: getTmpDir(),
  })
  // AuthStorage（OAuth 路径 B）：auth.json 在 pi agent 目录（与 models.json 同路径，与 pi 读取侧一致）。
  // ConfigService 用它做 I9 清理①（setProvider 保存 apiKey 时清 auth.json oauth）+ I8（deleteProvider 清 auth.json）。
  const authStorage = new AuthStorage(join(configStore.getPiAgentDir(), 'auth.json'))
  // auth.json 凭据写通道（provider-instances 开关表 R8「占用是双向的」）：实例占用守卫包装的单
  // 对象，全部 auth.json 写消费方拿到的都是它——setProvider 的 apiKey 保存 / provider 导入
  //（经 ConfigService.setCredentialWriter 注入的 AuthService.saveCredential）、legacy 迁移
  //（runStartupBackgroundInit）、OAuth 登录（AuthService 构造注入）各只有这一条写路径。
  // 落盘前在实例文件写锁内裁决 id 是否已被实例占用，占用或实例文件降级即拒绝、零落盘。
  const authCredentialWriter = guardCredentialWriter(providerInstancesStore, {
    saveCredential: (providerId, credential) => authStorage.set(providerId, credential),
  })
  // D3 链 3 接线（M2c）：凭据解析唯一通道实例 + 模块级 init 注入（检查点 5 首选形态——
  // pi-provider-store 的消费点是模块级函数，构造参数到不了）。
  // 装配序契约：本行位于上方全部迁移/清洗之后、**全部 service 装配与 server.start 之前**，
  // 因此严格早于任何 findValidDefaultModel 调用（默认模型裁定只发生在 server.start 之后的
  // pi spawn / session 激活 / RPC 处理与启动后台初始化里）。resolver 构造无 IO、读取懒发生。
  // authService 在下方才构造（它依赖 configService 与 clearApiKey），此处经闭包延迟引用：
  // resolver 的 sync 路径只碰 authStorage，async 路径（resolveProviderCredential）只在
  // server.start 之后消费，届时 authService 已就绪。
  const providerCredentialResolver: IProviderCredentialResolver = new ProviderCredentialResolver({
    authService: { getCredential: (providerId: string) => authService.getCredential(providerId) },
    authStorage,
    configStore,
    // 实例凭据第三源（provider-instances 设计；位次 2，理由见 resolver sources 声明段）
    instances: providerInstancesStore,
  })
  initProviderCredentialResolver(providerCredentialResolver)
  // provider-instances 设计：findValidDefaultModel 的实例副路径判定源（模块级 init，同上
  // 先例；装配序早于任何 findValidDefaultModel 调用）。
  initProviderInstancesReader(providerInstancesStore)
  // U3/D4 ④ 路由默认可用性判定注入（模块级 init，同上先例）：default 承载路由条目时
  // findValidDefaultModel 的聚合分支经本判定 pass-through / fallback 重选。判定 =
  // 路由条目存在且 enabled（routes 段，extras store 磁盘权威）且路由扩展未禁用（D9 ③——
  // 扩展禁用时路由条目不可用，默认 auto-fix 落首个可用物理模型）。装配序同上：早于任何
  // findValidDefaultModel 调用（extrasStore 与 extensionService 均已在上方构造）。
  initAggregationRouteAvailabilityCheck((routeId) => {
    const route = providerExtrasStore.getAggregationRoutesSync().find(r => r.id === routeId)
    if (!route || !route.enabled) return false
    return !extensionService.isRouteExtensionDisabled()
  })
  // providerExtrasStore 注入：setProvider 的 authMethod 改写 providers.json（A1-5 写侧切换）。
  // providerCredentialResolver（D3 链 5 接线）：listProviders 的凭据判定经唯一通道批量 sync 版。
  // providerInstancesStore（provider-instances 设计）：实例 CRUD + listProviders 实例源。
  // 第 7 参 undefined = quotaStateCleaner 占位（QuotaService 构造后经 setQuotaStateCleaner
  // 后置回填，同 setCredentialWriter 模式）；第 8 参 codemodeSettings（codemode 设计 D1）。
  const configService = new ConfigService(effectiveRoot, configStore, authStorage, providerExtrasStore, llmRetrySettings, providerCredentialResolver, undefined, codemodeSettings, providerInstancesStore)
  // ADR-0021 §1 一次性迁移：旧版本 skill 路径存在 settings.json.skills，
  // 首启用时提升为 discovery.json SSOT。幂等：discovery 已有数据则 no-op。
  // D8-1 位置判断（perf W29，06 §5 m-7 结论）：保持 listen 前同步执行——
  // fileService 构造时 allowedReadDirs 读 getSkillDirs()（discovery.json），
  // 迁移后置会让首次升级启动的 skill 容器漏出 file.read 白名单（认知回归）。
  // 成本：幂等 no-op 仅两次 JSON 读，实测 <1ms，非 listen 延迟主导项。
  configService.migrateSettingsSkillsToDiscovery()
  // PresetService（pi-launch-presets 设计 §8.1）：独立 service，与 ConfigService 对称。
  // 依赖 configStore（pi-presets.json 路径推导）+ extensionService（resolve 用 builtin/scanExtensions）。
  // 组合根构造，经 setPresetService 注入 SessionService（与 setConfigService 同模式）。
  const presetService = new PresetService(configStore, extensionService)
  const modelService = new ModelService(modelSource)

  // ── Phase 2: create services that reference other services via closures / deps ──
  // PluginService.deps are all optional and only used at runtime (initialize / event handling),
  // so sessionService can be wired in after construction.
  const configDir = configService.getConfigDir()
  // RecentWorkspacesStore：最近工作区持久化（WriteBackCache 固定 partition 'global'）。
  // configDir 由 configService 动态推导，无硬编码路径（INV-5）。
  const recentWorkspacesStore = new RecentWorkspacesStore(configDir)
  // 默认会话目录（<dataDir>/defaultSession/，landing「默认会话」固定入口）：启动即确保存在
  // （用户裁决 2026-10-22，与 <dataDir> 配置目录同一保障时机）。
  ensureDefaultSessionDir()
  const workspaceService = new WorkspaceService(recentWorkspacesStore, () => getDefaultSessionDir())
  // ProjectStore：project 列表持久化（D14，2026-08-04 迁 runtime projects.json，
  // 与 recent-workspaces 同模式；前端 localStorage 仅首启迁移源）。
  const projectStore = new ProjectStore(configDir)
  // ImportService：导入编排层（session-import-unified 设计 §3.3）。projects 仅用于
  // importSession 的 projectId 存在性校验（D5 import_project_invalid），结构化最小依赖范围。
  // source 注册表（G2 可扩展）：pi 项的 rootDir 缺省 = pi 全局 sessions 经
  // getPiGlobalAgentDir 动态推导（组合根合法 import infra 装配——services 层禁止 value
  // import pi-maintenance，C-comm-03）；zcode 项的默认库 = 宿主库路径动态推导（注入模式
  // 同 pi）；第三源接入 = 表加一项，编排层与 RPC 契约零改动。
  const importSources = new Map<ImportSourceKind, SessionImportSource>([
    ['pi', new ExternalFileImportSource({ getRootDir: () => join(getPiGlobalAgentDir(), 'sessions') })],
    ['zcode', new ZcodeImportSource({ getHostDbPath: hostZcodeDbPath })],
  ])
  const importService = new ImportService({
    projects: projectStore,
    sources: importSources,
    // [U1 检查点·同 id 复活布防] 导入落地按会话 id 失效派生缓存与游标（闭包晚绑定：
    // sessionService 后构造，首次导入 RPC 时已就绪——与 exitCallbacks 引用先例同款）。
    onSessionLanded: (sessionId) => sessionService.invalidateProjectionAfterImport(sessionId),
  })
  // S1-W4（D3）：built-in 插件目录显式注入（主进程 spawn 时传 --builtin-plugins-dir）。
  // 提供时 registry 只扫该目录、不做 cwd 探测（防用户 repo 预置目录冒充 built-in）；
  // 缺失（dev 直跑/测试）时 registry 回退探测链并落 warning。
  const pluginRegistry = new PluginRegistry(effectiveRoot, configDir, builtinPluginsDir)
  const pluginInstaller = new NpmPluginInstaller(join(configDir, 'plugins'))
  // U4 卸载清理编排的组合根接线（provider-plugin-access U7 修复）：providerEntries port
  // 缺省时 uninstallPlugin 静默跳过 models.json 条目清理（apiKey 残留，S14 孤儿条目
  // 不变量落空）。listIds 读 models.json providers 键集（readModels 与 setProvider 写链
  // 同源同 store）；delete 走 configService.deleteProvider（与下方 registerProviderWriteProxy
  // 的 providers.delete 落点同点同源——C-proc-15 不建第二写入点）。
  const providerEntriesPort = {
    listIds: async () => Object.keys(readModels().providers),
    delete: async (providerId: string) => { await configService.deleteProvider(providerId) },
  }
  const pluginService = new PluginService(pluginRegistry, server, {
    configService,
    modelService,
    configDir,
    pluginInstaller,
    providerEntries: providerEntriesPort,
    // U7/D6 双产物安装编排接线：羊毛 pi 扩展成员（registerProvider / streamSimple）的
    // 钉版安装走 WoolExtensionInstaller（wool-manifest 资产解析 + 版本配对校验）。插件
    // 沙箱 fs 只读装不了（D3），必须由宿主在 confirmPluginInstall 成功后编排安装——
    // 缺省 = 装完插件无对话扩展（S23 扩展侧断链）。
    piExtensionInstaller: new WoolExtensionInstaller({ extensionService }),
    // B5：软删除 port 装配（trash = mac 废纸篓 / 非 mac unlink，失败保留原地报错——
    // trash.ts G4 语义；结构匹配 ITrash.trashFile）。
    trashFile: trash,
    broadcastFn: (type, payload) => server.broadcast({ type: type as 'config.sessions', id: `push_${Date.now()}`, payload } as import('@taiji/shared').ServerMessage),
  })
  // U4/U7 装配自检（启动 fail-fast）：port 漏接的降级分支（卸载跳过 provider 清理 /
  // 双产物条目只装插件侧）只有生产装配路径会踩——测试轨显式注入 port 所以绿。
  // 断言在 assertPluginServiceWiring（上方 helper），让「删掉注入行」类回归在启动即失败，
  // 而非静默留凭据残留 / 生产对话链才报「模型不存在」。
  assertPluginServiceWiring(pluginService)
  // wave:perf-w09（接口收敛 wire 归位）：plugin 的 session 级广播点（plugin:viewUpdate /
  // plugin:uiRequest）接 bus 定向发布。原在 server.setServices 内 wire（wave:perf-w08 的
  // 过渡位置），services 间依赖注入统一归组合根——与下方 sessionService.setMessageBus 同模式。
  pluginService.setMessageBus(messageBus)

  // ── R1 重构：EventAdapter（infra 纯翻译）+ EventInterpreter（service 编排）──
  // adapterFactory closure captures pluginService / sessionService / server by reference.
  // All are already assigned above — no temporal coupling.
  // Note: onContextUpdate also references `sessionService` (assigned below) as a self-reference —
  // the interpreter queries its owning session's data. createAdapter is only called at session
  // creation time, so sessionService is always set by then.
  //

  // GitExecutor + GitStateService：git 状态统一读取基础设施（perf W16，03 D4-1）。
  // 在 fileChangeDiff 之前创建——W18 起 FileChangeDiffAdapter 的采集（snapshotStatus/numstat）
  // 委托 GitStateService；GitService（下方，依赖 sessionService）与 GitMessageHandler 的
  // 写操作失效共享同一实例（in-flight 单飞 + sessionId+cwd TTL 缓存 + 非仓库负缓存）。
  // 缓存治理批 4 U10：先装配共享观测器单例（resolver 含 infra IO，services 层不得实例化——
  // 组合根是唯一合法装配点），再注入 GitStateService。本服务实现 IGitRepoObserver 作为观测器
  // service 面——下方 GitInfoReader 门面注入本服务，与 detectBareWorkspaceCached 模块门面共享
  // 同一份缓存（不得注入其他实例，否则产生第二份镜像）。
  // 缓存治理批 4 U11：观测器单例追加 HEAD watcher 联动回调——挂载集合跟随观测器缓存写入
  // （onObservationSet → observe，任何读方把 cwd 带进缓存 watch 即自动跟上）、收缩跟随
  // pruneCache（onPrune → forget，防死 cwd watcher 泄漏与重试循环）。触发器（最后一公里：
  // 值变化判定 + leading 节流 + config.sessions 广播）与 watcher 的 watch/L2 兜底两路回调
  // 都在上方依赖就绪后装配（server 在前、gitStateService 即下方一行，无延迟槽）。
  const gitExecutor = new GitExecutor()
  // 先装配单例（无回调），再依次构造依赖它的 gitStateService → trigger → watcher，
  // 最后后置绑定 watcher 联动回调——破「init ← watcher ← trigger ← gitStateService ← init」
  // 的装配环；同步序列内无 readObservation 发生，回调绑定前的窗口不丢通知。
  initSharedRepoObserver(new GitRepoResolver())
  const gitStateService = new GitStateService({ executor: gitExecutor, repoObserver: getSharedRepoObserver() })
  const gitChangeTrigger = new GitChangeTrigger({
    observations: gitStateService,
    // [E 程序触发点 #10/F12] git 边沿摘要全表 diff（无变化零帧）。publisher 构造序晚于
    // 本行（sessionService 之后）——经 ref 晚绑定闭包动态读。
    flushSessionSummaries: () => summaryPublisherRef.current?.flushAll(),
  })
  const gitHeadWatcher = new GitHeadWatcher({
    onGitEvent: (cwds) => gitChangeTrigger.refresh(cwds, 'watch'),
  })
  bindSharedRepoObserverCallbacks({
    onObservationSet: (cwd, obs) => gitHeadWatcher.observe(cwd, obs),
    // onPrune 收缩联动两面：watcher 挂载集合 + trigger 锚记忆（被驱逐 cwd 的
    // lastPushedBranch 锚一并删除，防无界增长；重新进入观测走建锚路径）
    onPrune: (removedCwds) => {
      gitHeadWatcher.forget(removedCwds)
      gitChangeTrigger.forget(removedCwds)
    },
  })

  // realtime-file-refresh（设计实体 E2 / E4，用户裁决 A 放行 2026-12-15）：session cwd 内容
  // 观测——infra CwdWatcher 递归 fs.watch + IO 轮次合帧（零 timer），帧语义在本组合根装配：
  // ① 先打 git 状态缓存失效（GitStateService.invalidateByCwd，与 GitChangeTrigger 的 watch
  // 路径同入口），使随后的 git.status 重拉不命中陈旧 TTL 缓存；② 对共享该 cwd 的每个 session
  // 发一帧 `file:changed`（只带 type / path 不带内容，ADR-0097 推 = 性能提示，允许丢失）。
  // observe 由 file / git 域读 RPC 的成功路径驱动（server.setServices observeCwd 挂点），forget
  // 由 session 销毁汇聚点驱动（下方 sessionService.setOnSessionDestroyed）。error 处置在
  // watcher 内收窄拆除（只拆该 cwd，无自动补挂，ADR-0190）。
  const cwdWatcher = new CwdWatcher({
    onCwdChanged: (frame, sessionIds) => {
      gitStateService.invalidateByCwd(frame.cwd)
      for (const sid of sessionIds) {
        messageBus.publish(sid, {
          type: 'file:changed',
          payload: { sessionId: sid, changes: frame.changes, all: frame.all, reason: frame.reason },
        })
      }
    },
  })

  // realtime-file-refresh（设计实体 E14 / E12 / E13）：后台命令输出文件观测——infra
  // OutputFileWatcher 对订阅中的任务 outputFile 挂单文件 fs.watch（IO 轮次合帧，零 timer）；
  // 订阅表与 refCount 归 BackgroundTaskService（需求驱动：打开 bashTask tab 才订阅，无订阅者
  // 零观测零帧）。回调在本组合根装配为 session 级提示帧 backgroundTask:outputChanged
  // （只带 sessionId + taskId，不带内容；ADR-0097）。exit 边沿仍以 backgroundTask:updated 为准。
  const outputFileWatcher = new OutputFileWatcher({
    onOutputChanged: (sessionId, taskId) => {
      messageBus.publish(sessionId, {
        type: 'backgroundTask:outputChanged',
        payload: { sessionId, taskId },
      })
    },
  })

  const fileChangeDiff = new FileChangeDiffAdapter(gitStateService)

  // sd-u5（session-delivery）：agent_settled 多播订阅列表。原 onAgentSettled 注入点是
  // flushPendingBashResults 单播（下方 createAdapter 闭包内）；扩展为多播形态——interpreter
  // 注入点仍保持单回调，回调体内先执行原单播路径再分发到本列表（delivery 内核的 settled
  // 边沿唤醒经 sessionDelivery 装配订阅；notify-once settle 兑现路径同挂本列表）。
  // 声明须在 createAdapter 之前（闭包捕获；订阅发生在 sessionService 构造之后，无时序耦合）。
  const agentSettledListeners = new Set<(sessionId: string) => void>()

  // ── artifacts + preview + comment 基建（组合根装配）────────────────────
  // FileArtifactProvider（artifacts 树）+ provider 注册表 + invalidation → artifact.updated 广播；
  // CommentService（adapter 路由 + per-session mutation 队列）+ DesignCommentAdapter。
  const artifactFileProvider = new FileArtifactProvider({ dataDir: getDataDir() })
  const artifactRepository = new ArtifactRepository(artifactFileProvider)
  const artifactProviderRegistry = new ArtifactProviderRegistry()
  artifactProviderRegistry.registerProvider(artifactFileProvider)
  artifactProviderRegistry.onInvalidation((inv) => {
    server.broadcast({ type: 'artifact.updated', id: server.nextPushId(), payload: inv })
  })
  const commentService = new CommentService()
  const designCommentAdapter = new DesignCommentAdapter({ dataDir: getDataDir() })
  commentService.registerAdapter(designCommentAdapter)
  designCommentAdapter.setRevisionResolver((key) => artifactProviderRegistry.revisionOf(key))
  commentService.setOnChanged((sid) => {
    server.broadcast({ type: 'comment.updated', id: server.nextPushId(), payload: { sessionId: sid } })
  })
  subscribeAgentSettledIn(agentSettledListeners)((sessionId) => {
    void commentService.onTurnEnded(sessionId)
  })

  // ── notify-once（设计 U3 + 偏差 D-1：ClaimLedger 组合根接线）─────────────
  // 职责范围：respond 写回通道 / settle 兑现路径（agentSettledListeners）/ 终局死亡发声
  //（五汇聚点：delete·forceQuit·非 respawn 链 exit·熔断四点经本组合根 speakSessionDeath，
  // 第五点 archive 由归档 teardown 的 'archive' 死亡处置登记经下方订阅到达本组合根发声
  //——GUI 侧栏归档与 agent 工具 archive_session 两入口同判，五点共用 settleClaimsOnDeath
  // 同一收尾实装）/ 父死亡批量 orphan（触发器②）/ shutdown 非零 warn（D7b）。（TTL 清扫
  // 已随 ADR-0122 防御机制清查退役——claimLedger 消费点全集仅：组合根直调 settle/
  // orphanByParent/markInjected/disarmDeliveryFailed/count/dispose 六方法 + 经
  // settleClaimsOnDeath 的 onSessionDeath/clearSession + 经 deliverRespondTargets 的
  // onRespond，无定时回收路径。）
  // 订阅顺序硬约束：pm.onSessionExit 订阅须先于下方
  // `new SessionService` 的 exit 清理路径（按订阅序分发，本路径排前才能读到 session 内存态）。
  // 前向引用（sessionService/sessionStore）为 createAdapter 同款「声明在后、调用在运行期」模式。
  //
  // watch 应答写回（D7① boolean 传导）：按发起方 parentSid 直发，true = 已写入发起方 pi 进程 stdin
  //（非 pi 侧消费确认；语义锚见 session-manager-handler WatchRespondFn JSDoc）；
  // client 缺失/写入失败 → false（计 respond 失败 → orphaned + undelivered 计数）。
  const respondWatch = (parentSid: string, watchId: string, payload: SessionManagerWatchRespondPayload): boolean =>
    sessionService.getRpcClient(parentSid)?.sendExtensionUiResponse(watchId, JSON.stringify(payload), 'select') ?? false

  /** session 文件路径（respond payload optional sessionFilePath；查不到不填） */
  const resolveSessionFile = (sid: string): string | undefined =>
    sessionService.getSummary(sid)?.sessionFile ?? sessionService.getSession(sid)?.sessionFilePath ?? undefined

  /** crash exit → respawn 终态期间的退出现场 stash（熔断发声时携回 exitCode/stderrTail/transcript）。
   *  技术簿记 W24-EX-C（data-source-registry.md §4⑧），非 GUI 数据；消费点清理路径 =
   *  speakSessionDeath 死亡发声消费 delete + onRespawnFate 'recovered' 复活分支丢弃 delete。 */
  const pendingExitDeaths = new Map<string, { exitCode: number | null; stderrTail?: string; sessionFilePath?: string }>()
  /** 同步 exit 链的销毁路径标记（本回调与 removeSessionEntry 同 tick；forceQuit 等异步到达的销毁不带标 → 发声）。
   *  消费点核销（审查 unreasonable#3 同步核）：pm.onSessionExit 仅组合根本路径 + SessionService
   *  清理路径两个订阅者（RT-4#1 逐回调隔离必达）、两侧同图同判（getSession ≡ lifecycle.get）——
   *  view 在册 ⇒ 同 tick 的 removeSessionEntry 销毁回调必经销毁扇出消费，无 suppressedDeaths
   *  同型滞留面；forceQuit/delete 等不经 exit 链的销毁本就不带标。
   *  技术簿记 W24-EX-C（data-source-registry.md §4⑧），非 GUI 数据；消费点清理路径 =
   *  setOnSessionDestroyed 销毁回调 exitChainLegs.delete 查过即消。 */
  const exitChainLegs = new Set<string>()
  /** 非终局杀静默标记（session-lifecycle 'delete'/'suppress' 处置 → 销毁回调查过即消）。
   *  技术簿记 W24-EX-C（data-source-registry.md §4⑧），非 GUI 数据；消费点清理路径 =
   *  setOnSessionDestroyed 销毁回调查过即消（suppressedDeaths.delete）。 */
  const suppressedDeaths = new Set<string>()

  // @data-owner #45（data-source-registry.md）：session-manager 通知债权账本（notify-once
  // U2）——内部 Map 族（子代理主账 + bySession/byParent 索引 + settle/death/undelivered
  // 计数器）为 runtime 内存态，唯一写入口 = ClaimLedger 方法族，空值语义与已知代价见主表 #45。
  const claimLedger = createClaimLedger()

  /**
   * 终局死亡发声（D5 汇聚点共用）：收尾序列整体委托 settleClaimsOnDeath（onSessionDeath 同
   * deathSeq 批终结 → 逐 target respond（携 sessionFilePath/exitCode/stderrTail）→ clearSession
   * 立 latch；幂等语义见该助手 JSDoc），再消费本组合根私有的 pendingExitDeaths 退出现场 stash。
   */
  const speakSessionDeath = (sessionId: string, cause: DeathCause, extra: WatchRespondExtra = {}): void => {
    settleClaimsOnDeath(claimLedger, sessionId, cause, respondWatch, resolveSessionFile, extra)
    pendingExitDeaths.delete(sessionId)
  }

  // settle 兑现路径（D4 锚）：injected 的 kind=claim 兑现并 respond（armed/lifetime 不动）。
  // outcome 提取 = handler 导出的 settle 提取裁决助手（extractSettleOutcomeFor，单点）：
  // 有在册债权（hasClaimsOf）且 sessionFile 在位才读文件——判据从 spawnSource 改为在册
  // 债权（session-free-interconnect G12：任意会话互操作后用户会话也是通知目标，其
  // error/stopped 回合不得经「非 managed 一律不读」短路谎报 completed）；无债权短路
  // 文件 I/O，outcome null → completed（与原回流口径一致）。
  const extractSettleOutcome = (summary: ReturnType<typeof sessionService.getSummary>) =>
    extractSettleOutcomeFor(
      claimLedger,
      summary?.id ?? '',
      summary,
      (sessionFile) => sessionStore.extractSessionOutcome(sessionFile),
    )
  subscribeAgentSettledIn(agentSettledListeners)((sid) => {
    const summary = sessionService.getSummary(sid)
    const batch = claimLedger.settle(sid, extractSettleOutcome(summary))
    if (batch.targets.length > 0) {
      deliverRespondTargets(claimLedger, batch.targets, respondWatch, {
        sessionFilePath: summary?.sessionFile ?? resolveSessionFile(sid),
      })
    }
  })

  // exit 两路径（订阅先于 SessionService 清理路径）：
  // ① D7 触发器②：父 pi 死亡 → 其名下未终结债权批量 orphaned + warn（只 warn 不 respond——父进程已死）；
  // ② 终局死亡分流：session 不在内存 = respawn 链不会接管（exit 清理路径同判空早退）→ 立即发声；
  //    否则留退出现场 stash + 同步 exit 链标记，挂 respawn 终态事件裁决（见下 onRespawnFate）。
  pm.onSessionExit((sessionId, code, stderr) => {
    const orphaned = claimLedger.orphanByParent(sessionId)
    for (const r of orphaned.orphaned) {
      console.warn(
        `[notify-claims] claim orphaned on parent session exit — notifyId=${r.notifyId} sessionId=${r.sessionId} state=${r.state} reason=parent-exit`,
      )
    }
    const view = sessionService.getSession(sessionId)
    if (!view) {
      speakSessionDeath(sessionId, 'exit', {
        exitCode: code,
        stderrTail: collectStderrTail(stderr),
        sessionFilePath: resolveSessionFile(sessionId),
      })
      return
    }
    exitChainLegs.add(sessionId)
    pendingExitDeaths.set(sessionId, {
      exitCode: code,
      stderrTail: collectStderrTail(stderr),
      sessionFilePath: view.sessionFilePath,
    })
  })

  // 崩溃上报终态裁决（D5）：recovered = 复活（静默，丢弃退出现场）；terminal = 崩溃发声
  // （携 stash；ADR-0122——原自动恢复 retry-pending 静默期已退役，崩溃即上报）。
  onRespawnFate((e) => {
    if (e.fate === 'terminal') {
      speakSessionDeath(e.sessionId, 'exit', pendingExitDeaths.get(e.sessionId) ?? {})
      return
    }
    pendingExitDeaths.delete(e.sessionId)
  })

  // 死亡处置汇聚点（session-lifecycle：delete 在 pm.destroySession 之前立 latch，检查点①；
  // restore 清场 'suppress' 静默）。'delete' 即时发声关闭条目 + clearSession（检查点①语义不动，
  // 发声覆盖 active/scanned 两分支）；'archive'（归档 teardown，archive-service
  // teardownForArchive——GUI 侧栏归档与 agent 工具 archive_session 两入口共用执行体）以
  // 'exit' 发声收尾 completion-watch 债权（会话退场的事实陈述，挂起 watch 统一收 'exited'），
  // 收尾回到本单一汇聚点、不再依赖各入口自觉调用；suppressedDeaths 抑制标（供随后的
  // removeSessionEntry 销毁回调查过即消）**仅在 detail.hasDestroySink = 必有销毁回调时立**——
  // scanned/未找到 throw 等不在册路径无销毁回调消费点（btw 活线在册，onLineTerminated →
  // removeSessionEntry 同样消费标），无差别立标 = stale id 无界滞留（审查 unreasonable#3）；
  // 'delete'/'archive' 已发声关闭条目，销毁回调即便迟到对空账本也是幂等空转（标记原收益仅省
  // 一次空批查询）。
  subscribeSessionDeathDisposition((sessionId, disposition, detail) => {
    if (disposition === 'delete') {
      speakSessionDeath(sessionId, 'delete')
    }
    if (disposition === 'archive') {
      speakSessionDeath(sessionId, 'exit')
    }
    if (detail.hasDestroySink) {
      suppressedDeaths.add(sessionId)
    }
  })

  const createAdapter = (sessionId: string, send: (msg: import('@taiji/shared').ServerMessage) => void, cwd?: string) => {
    const reader = (): ReturnType<typeof tailReaders.ensure> => tailReaders.ensure(sessionId)
    // EventInterpreter 持有业务态（currentMessageId/writeContents/diffChain 帧序三件套）+ 业务回调，
    // 消费 EventAdapter 翻译出的 PiTranslatedEvent[]，执行 hook / diff / 回写 / 路由副作用。
    const interpreter = new EventInterpreter(sessionId, {
      // #8 G1 cwd：注入 session cwd（write 工具 added/modified 判定 + agent_end git 对账用）。
      // SessionService.initializeManagedSession 调用时传入（该处已有 cwd 参数）。
      cwd,
      send,
      beforeForward: (msg) => {
        if (msg.type === 'message.message_end') return reader().prepareMessageEnd(msg)
        if (msg.type === 'message.notice') {
          const payload = msg.payload as Record<string, unknown>
          if (typeof payload['afterOrdinal'] !== 'number') payload['afterOrdinal'] = reader().watermark
        }
        return msg
      },
      afterChatTick: () => reader().tick(),
      fileChangeDiff,
      onExtensionUIRequest: (requestId, sid, method, payload) => {
        const deferred = server.registerExtensionTimeout(sid, requestId, method, payload)
        // [BU2 / D1 闲置豁免生产通道·置位推送] btw 线的挂起交互请求 →
        // setPendingInteraction(true)（豁免不计闲置）；解除 = 终态派生（respond/expired/失效
        // 清空中转 pending 表 → hasPendingUiRequests 见空即解除）。
        // W4a 判别器 = registry 成员查询（getLine，键 = 线 session id = piSessionId；旧
        // isBtwVirtualId 前缀判别对 piId 形态恒 false，随键切换同批替换，§3.3.6 迁移表）。
        if (btwService.getLine(sid) !== undefined) btwService.setPendingInteraction(sid, true)
        // MF-10：挂起回执透传给 interpreter（跳过 adapter 帧，帧由 server 补投）。
        return deferred
      },
      // session-manager 请求路由：fire-and-forget 调 server.handleSessionManagerRequest
      //（由 SessionManagerHandler 异步处理并回写 pi response）。
      onSessionManagerRequest: (requestId, sessionId, action, params) => {
        server.handleSessionManagerRequest(requestId, sessionId, action, params)
      },
      // canvas 请求路由（problem-solve-canvas U3）：fire-and-forget 调 server.handleCanvasRequest
      //（由 CanvasMessageHandler 异步处理并回写 select value 应答；session-manager 同款形态）。
      onCanvasRequest: (requestId, sessionId, action, params) => {
        server.handleCanvasRequest(requestId, sessionId, action, params)
      },
      onContextUpdate: (sid, ctxData) => {
        // session 级状态单一 owner：context 事件（turn-usage / turn-end / compaction）经
        // SessionService.applyContextUpdate 只做 usage 实例失效（W10 五写点收编；W12 起
        // context.update 广播也退役为快照挂钩发布——payload 全字段来自 usage 实例快照，
        // 事件参数不再进任何 payload）。竞态保护由单一数据源结构保证（见该方法注释）。
        sessionService.applyContextUpdate(sid, ctxData.inputTokens, ctxData.totalTokens)
      },
      // 压缩事实点的上下文估算登记（compaction_end 的 estimatedTokensAfter / smart-context
      // 落盘信号的 tokensAfter 两路汇聚）：压缩后无新 turn 窗口内 context.update 服务估算值
      // 而非无值占位帧（否则前端 composer 上下文用量「已用」显示 0）。markDirty 在登记内完成。
      onCompactionContextEstimate: (sid, estimatedTokens) => {
        sessionService.applyCompactionContextEstimate(sid, estimatedTokens)
      },
      // W3：turn_end 单 turn 副作用（原 attachUsageListener turn_end 分支迁移至此，经中间事件链路触发；
      // W1 后 label 持久化移交 pi set_session_name RPC，此处承载 project sidecar 兜底）。
      onTurnUsage: (sid) => sessionService.handleTurnUsageSideEffects(sid),
      // composer-gen-stats（D1/D2）：turn-usage 组装 GenStatsSample 后采样（recordSample 内部
      // 完成落盘 + 映射写 1 + 扩展广播；同步 fire-and-forget 不阻塞事件流）。genStatsService
      // 声明在下方（先于 sessionService 构造后）——createAdapter 仅在 session 创建后调用，
      // 引用恒就绪（与上方 sessionService 自引用闭包同模式）。
      onGenStats: (sid, sample) => genStatsService.recordSample(sid, sample),
      // 归因降噪（2026-09-19）：成功 compaction → 标记上下文重写，紧随其后的命中率样本
      // 若显示 0% 归因为 context-rewrite（预期内重建）；failed/aborted 不标记（见
      // EventInterpreterOptions.onCompactionContextRewritten）。与 onGenStats 同模式：
      // 闭包引用下方声明的 genStatsService，createAdapter 仅在 session 创建后调用，引用恒就绪。
      onCompactionContextRewritten: (sid) => genStatsService.markContextRewritten(sid),
      // W3：agent_end 副作用——occupancy 'settling' 转移（W1 后 label 直写兜底已随机制删除）。
      // 原 attachUsageListener agent_end 分支迁移至此。
      // W4：转发 stopReason 用于 session_end 终态判定（'error'→error，其余→done）。
      // [chat-flow-consistency willRetry 分层] willRetry=true（pi 自动重试中间失败）跳过终态
      // sidecar 写入（settling 转移保留——attempt 间隙真实阶段就是 settling）。
      onTurnFinalize: (sid, stopReason, willRetry) => {
        sessionService.handleTurnEndSideEffects(sid, stopReason, willRetry)
      },
      // D4（rename-session-three-modes 显示侧扇出修复）：session_info_changed 事件到达时
      // ① label 回写（session_info_changed 事件路径唯一写方，toSummary/config.sessions 读
      // 它；label 的 ReplicatedState 实例已撤销，PR #185 MF1）——清名事件（name undefined）
      // 回落 basename(cwd) 派生，对齐 scanner 兜底；② 追加整表广播，行为契约对齐手动
      // rename 先例（session-message-handler 的 handleSessionRename），修复「写盘成功但
      // 侧边栏不动」。处理体提取在 session-rename-fanout（本文件 import 即执行 main()
      // 不可直测，agent-settled-fanout 同款先例）。
      onSessionRenamed: createSessionRenamedHandler({
        setLabelCache: (sid, label) => sessionService.setLabelCache(sid, label),
        getSessionCwd: (sid) => sessionService.getSessionCwd(sid),
        // [E 程序触发点 #6] rename 事件路径的单会话 upsert（publisher ref 晚绑定——
        // createAdapter 工厂体执行时 publisher 已就绪）。
        notifySummaryUpsert: (sid) => summaryPublisherRef.current?.notifySessionChanged(sid, 'structural'),
      }),
      // W7：标量实例失效接线（延迟解析——interpreter 构造时实例尚未注册，见 opts 类型注释）。
      // message-domain 单快照改造：thinking_level_changed 事件失效 scalars 单快照实例。
      thinkingLevelState: () => sessionService.getScalarReplicatedStates(sessionId)?.scalars,
      executeHooks: (hookType, context) => pluginService.executeHooks(hookType, {
        pluginId: '',
        hookType: hookType as import('./services/plugin-service/plugin-types.js').HookType,
        data: { ...context, sessionId },
        timestamp: Date.now(),
      }),
      // M4 compaction 事件驱动：interpreter 从 compaction_start/end 唯一编排广播（session.compacting /
      // message.compactionSummary / session.compacted）。[session-dead-structural-fixes D2 挂点迁移，
      // u3b] 原此处对三布尔的直写（布尔赋值）改调原语对应行（'compacting-start' /
      // 'compacting-end'）：occupancy.compacting 置位/复位 + 合并写 + state 帧广播原子完成——结构上
      // 消灭「只写布尔不写派生视图」的残留直写（interpreter #5/#6 的 onOccupancyTransition 通道
      // 调同一原语行，幂等去重）。
      onCompactingStateChange: (sid, v) => {
        const s = sessionService.getSession(sid)
        if (s) applySessionOccupancyTransition(s, messageBus, v ? 'compacting-start' : 'compacting-end')
      },
      // occupancy 挂点接线（session-dead-structural-fixes D2 挂点迁移，u3b）：interpreter 侧
      // 挂点（#2-#6 + turn-end 异常兜底）传封闭转移枚举值，经本闭包写 session 记录——原语
      // 原子完成「合并四维 + 幂等去重 + state 帧广播」（interpreter 不持有全量
      // occupancy，经 session 记录权威聚合，与上方 onCompactingStateChange 同构）。
      onOccupancyTransition: (transition) => {
        const s = sessionService.getSession(sessionId)
        if (s) applySessionOccupancyTransition(s, messageBus, transition)
      },
      // session-trace（A33）：增量路径触发回调——interpreter 的四类触发事件到达后做
      // 追赶式 since 补充拉取（syncTraceEntries 内部自查 leaf 基线，无基线 no-op；串行链
      // 吸 burst）。自引用闭包与上方 onContextUpdate 同模式（sessionService 构造前仅存引用）。
      onTraceSync: (sid, trigger) => {
        sessionService.syncTraceEntries(sid, trigger)
      },
      // W18（data-source-governance P3.1）：自描述 record entry（subagent-record /
      // workflow-record）到达 → 派生缓存失效。sessionService 同
      // thinkingLevelState 的延迟解析模式（createAdapter 闭包先于 sessionService 构造，
      // 调用发生在 session 创建后，引用恒就绪）。
      onRecordEntriesInvalidated: (sid, customType) => {
        sessionService.invalidateRecordEntries(sid, customType)
        // AP-4（U2）：plugin 订阅路径——custom entry 失效信号按 (sessionId, customType)
        // 双匹配订阅注册表，命中者定向 notify 对应 Worker；无订阅者零开销。
        // 子代理三族早退门在 invalidateRecordEntries 内部保留，本路径不受扰。
        pluginService.notifyEntryInvalidation(sid, customType)
      },
      // [reload-closeout D2] 送达水位对账路径（agent_settled，fire-and-forget）：重跑子代理
      // 派生管线，发布门 = 已发布快照水位——检查/发布门处丢的帧下轮触发必补发（回调
      // 内部自带扫描域门与 inflight 合并，不阻塞 interpret 批次；agent_settled 边沿单路径，
      // 15s 定时兜底已随 ADR-0122 退役，见 session-records.ts 退役登记）。
      onRecordReconcile: (sid) => {
        sessionService.reconcileRecordEntries(sid)
      },
      // W1（fix-chat-flow-order 探针 ②）：agent_settled（run 级联结束，晚于 pi finally 的
      // bash 落盘 flush）→ dispatcher 按序发布 per-session bash 待落列（D2 双分支延迟）。
      // sd-u5 起多播化：bash flush 是第一条路径（原单播语义不变），其后分发 agentSettledListeners
      // （delivery 内核 settled 边沿唤醒 + notify-once settle 兑现）；逐订阅者隔离 try/catch 收敛在
      // fanOutSettled（agent-settled-fanout.ts，可单测——本文件 import 即执行 main() 不可直测）。
      onAgentSettled: (sid) => {
        sessionService.flushPendingBashResults(sid)
        // [session-dead 2026-09-10] run 级联结束（pi _runAgentPrompt 的 finally 确定性 emit）→
        // occupancy turn 复位（isGeneratingTurn 派生自然翻 false）。agent_end 在 retry / auto-compaction 续跑时会重发、post-run 尾段
        // 直接 settle 的收尾路径更不含 agent_end——只靠 agent_end 复位会让 processing 分支置的
        // true 残留（幽灵忙碌）。语义与竞态自愈论证见 handleAgentSettledSideEffects 注释。
        sessionService.handleAgentSettledSideEffects(sid)
        fanOutSettled(agentSettledListeners, sid)
      },
    })
    // EventAdapter：纯翻译器，把翻译结果喂给 interpreter 编排。
    // 第三参（background-task-sidebar D2 触发点①，u-runtime-rpc）：后台任务事件旁路——
    // customType background-bash（exit 边沿）与 bash 工具结束（spawn 路径）到达时对
    // watched 集合跑一次变更检测（与自写自检共享同一 last-seen，单广播源非第二源）。
    // sessionService 为闭包引用（createAdapter 先于其构造声明，工厂体仅在 session 建立时执行，
    // 引用恒就绪——同下方 onRecordEntriesInvalidated 延迟解析模式）；backgroundTasks 端口由
    // SessionService 构造器恒创建，`?.` 为端口缺省（防御）形态的静默 no-op。
    return new EventAdapter(
      sessionId,
      (events) => {
        // interpret 保持裸抛：失败走 adapter 侧既有 logInterpretFailure 隔离边界侧
        // （[EventAdapter] interpret error 日志）。
        // [C2 /compact 后台化] u4 续跑判定（resume-decision observe/settle/beginRuntimeCompact）
        // 随同步 compact 链退役：该机制防的是「manual 同步压缩掐断进行中 turn」——GUI 手动
        // 压缩改走后台管理器（不掐 turn、不发 pi compaction 事件）后，taiji runtime 进程内
        // 无 manual 压缩来源，判定三条件结构性不可达，机制整体退役。
        interpreter.interpret(events)
      },
      (_sid) => sessionService.backgroundTasks?.checkForChanges(),
      // [定向复审缺陷 2] detach 转调 interpreter.dispose：销毁路径（forceQuit/exit/delete/
      // restore 清场）经 adapter.detach 收尾时，清 interpreter 在途 settling 延迟 timer +
      // 置 disposed 短路，防迟到副作用打在同 id restore 重注册的新 session 记录上。
      () => interpreter.dispose(),
      // artifact 对账边沿（工具结束且 pi 扩展后置钩子完成 / 后台 bash 完成 message_start）
      (sid) => {
        void artifactFileProvider.reconcile(sid)
      },
      // ARTIFACT_MARKER select 通道旁路 → transport handler
      (requestId, sid, action, params) => {
        server.handleArtifactMarkerRequest(requestId, sid, action, params)
      },
    )
  }

  const sessionService = new SessionService(
    pm,
    server,
    createAdapter,
    effectiveRoot,
    extensionService,
    configStore,
    sessionStore,
    // IGitInfoReader：infra 门面（同步读上方 gitStateService 内建的 repo 观测器缓存），注入 session 摘要链。
    // 与 GitExecutor 同为 git 域 infra，但语义不同（窄查询 vs 通用 exec）——故独立 port（services/ports/git-info.ts）。
    new GitInfoReader(gitStateService),
    workspaceService,
    // messageBus：注入 dispatcher 的 session 级事件通道（wave:perf-w09 D1-2 后单通道——
    // dispatcher 只依赖 publish 抽象，bus.publish 是唯一出口，broker 依赖已随接口收敛删除）。
    messageBus,
    // ITurnIndexScanner 生产装配（C-comm-03）：turn 边界扫描 infra 原语同名函数组合根装配，
    // 供 history 索引构建（TurnIndexStore）与窗口校验（history-reader verify）消费。
    {
      scanTurnBoundariesForward,
      verifyTurnBoundaries,
    } satisfies ITurnIndexScanner,
  )

  // ── E 程序：摘要投影与增量发布单点（SessionSummaryPublisher，方案 B）─────
  // 构造位置：sessionService 之后（读口闭包全动态）、archiveService / handoff /
  // setServices 之前（后三者的触发点闭包直读实例）。早于本行的触发点闭包
  // （gitChangeTrigger / createAdapter 内 rename-fanout）经 summaryPublisherRef 晚绑定。
  const summaryPublisherRef: { current?: SessionSummaryPublisher } = { current: undefined }
  const summaryPublisher = createSessionSummaryPublisher({
    getSessionView: (sessionId) => sessionService.getSession(sessionId),
    buildActiveSummary: (sessionId) => {
      const view = sessionService.getSession(sessionId)
      return view !== undefined ? sessionService.toSummary(view) : undefined
    },
    buildScannedSummary: (sessionId) => sessionService.findScannedSummary(sessionId),
    listAllSidebarSummaries: () => sessionService.listAllSidebarSummaries(),
    getArchiveCount: () => archiveServiceRef.current?.listArchiveEntries().length,
    broadcast: (msg) => server.broadcast(msg),
    nextPushId: () => server.nextPushId(),
    // 整表广播已退役（过渡注入成员已删）：publisher 出站唯一形态 = broker.broadcast 增量帧，
    // config.sessions 帧面收敛为拉取快照职责（sendInitialState 连接首推 + config.sessions/session.list reply）。
  })
  summaryPublisherRef.current = summaryPublisher
  sessionService.setSummaryPublisher(summaryPublisher)
  sessionService.setPendingUiCountSource((sessionId) => server.getPendingUiRequests(sessionId).length)

  // 归档服务晚绑定引用（delivery registry isSessionArchived 消费——构造序在 registry 之后）
  const archiveServiceRef: { current?: ArchiveService } = { current: undefined }
  // sd-u5（session-delivery）：delivery 内核的 runtime 装配（design.md §3.1 调用方 B）。
  // sessionId 单例注册表——session-manager 的 send 排队/create 直投与 landing 首发共用；
  // subscribeSettled 经上方 agentSettledListeners 多播（interpreter onAgentSettled 注入点的
  // 分发路径）；onSettledMessage = notify-once D2 受理回执锚（delivered → markInjected /
  // rejected → 投递失败路径 disarm，claimLedger 消费）；port.send 的 ensureActive →
  // prompt(streamingBehavior) → D7 置位副作用见 session-delivery-registry.ts。
  const sessionDelivery = createSessionDeliveryRegistry({
    getSession: (sid) => sessionService.getSession(sid),
    ensureActive: (sid) => sessionService.ensureActive(sid),
    // Host Bridge 直发（C1 命令式控制）：pm.callPiBridge 缺席（端口未实装）→ {ok:false} 走旧链。
    callPiBridge: (sid, method, params) => pm.callPiBridge?.(sid, method, params) ?? Promise.resolve({ ok: false as const }),
    subscribeAgentSettled: subscribeAgentSettledIn(agentSettledListeners),
    recordWorkspace: (cwd) => workspaceService.record(cwd),
    // 磁盘投递记录装配（统一投递波 4，§3.8 文本行）：每 session 一个磁盘 DeliveryStore
    //（受理前 persist / 终局 ack / reattach 重放），路径经 getDataDir() 动态推导。
    // [消息域 L3] 保留：旧磁盘记录只读兼容层（close 回执 countUnsettledOf 计数与子代理
    // chat promise 域读侧），与 outbox 两态持久层并存，不承载未送达语义。
    createDeliveryStore: (sid) => createDiskDeliveryStoreForSession(sid),
    // [消息域 L3] outbox 存储装配：未送达消息的唯一持久形态（每 session 一个 outbox.json，
    // pending 数组 + lastDelivered 单槽）。单实例注入（load/save 自带 sessionId 参数）；
    // registry 侧 verifyOutboxOnStartup 内部消费（takeStartupPlan 单槽校验 +
    // createOutboxPresenceProbe pi entries 存在性探测），restore 完成边沿触发（session-service
    // respawn restore 内核尾部）。
    outboxStore: createOutboxStore(),
    // artifact 评论投递回执桥：delivered/非 checked rejected 按评论块裸标记回查 deliveryId；
    // checked 路径 rejected 经 registry onDeliveryRejected 直接带 id 桥入。
    onSettledMessage: (sid, msg, outcome) => {
      if (msg.payload.kind === 'text') {
        void commentService.onSettledText(sid, msg.payload.content, outcome)
      }
    },
    onDeliveryRejected: (sid, deliveryId, reason) => {
      void commentService.onDeliveryRejected(sid, deliveryId, reason)
    },
    // [A2 D-A2-2] skillNotice 广播通道（deliverText 注入的 notice 发布用）；组合根
    // messageBus 恒就绪，getter 形态与 SessionRecordsDeps 装配同款。
    getMessageBus: () => messageBus,
    getWatermark: (sid) => tailReaders.get(sid)?.watermark,
    // [E 程序 T3 #17/#18] prompt 受理写点改走摘要增量通道（单会话 upsert；未读「新投递」
    // 触发源）：与 handoffService 装配同款注入（publisher 实例直读——构造序在本行之前）。
    notifySummaryUpsert: (sid) => summaryPublisher.notifySessionChanged(sid, 'delivery-accepted'),
    // v13.1 D3 注入锚：执行派发事实（prompt / sendCustomMessage 被 pi 受理）→ 债权
    // markInjected（meta.notifyId/parentSid 透传；受理不注入——受理与派发之间 settle
    // 不兑现 armed，U5 误兑现根因消除）。create 路径经 sendDirect meta 同锚合一。
    onDispatchAccepted: (_sid, msg) => {
      const notifyId = typeof msg.meta?.notifyId === 'string' ? msg.meta.notifyId : undefined
      const parentSid = typeof msg.meta?.parentSid === 'string' ? msg.meta.parentSid : undefined
      if (notifyId === undefined || parentSid === undefined) return
      claimLedger.markInjected(parentSid, notifyId)
    },
    // v13.1 重放「目标已归档」跳过判定（开关表 D1a 行；晚绑定——archiveService 在下方
    // 构造，经 ref 持有；缺席/查询失败 = 视为未归档）。
    isSessionArchived: (sid) => {
      try {
        return archiveServiceRef.current?.listArchiveEntries().some((e) => e.sessionId === sid) ?? false
      } catch {
        return false
      }
    },
    // [v13.1 D1a] close 的归档执行体（closeTarget → abort → 本闭包；与 GUI RPC /
    // agent 工具两入口同链）。晚绑定同上：archiveService 构造在 registry 之后。
    archiveTarget: async (sid) => {
      const service = archiveServiceRef.current
      if (!service) throw new Error('archive service is not available in this runtime (close archival wiring)')
      await service.archive(sid)
    },
  },
  // [A1 接线] skill 注入映射源与 dispatcher/子代理共源（sessionService.skillSource
  // 晚绑定占位——下方 SkillRegistry 构造后 bind，三个注入挂点一份映射源，D7 单权威）。
  new SkillInjector(sessionService.skillMappingSource))
  // [MF-1-7 装配收编] 投递注册表后置注入 SessionService（转发给 dispatcher 受理路径 + revoke
  // 编排 getter）——原 getActiveDeliveryRegistry 进程内活动槽已删除，装配经本调用显式流转
  // （server 启动前完成注入，RPC 到达时注册表必已就绪）。
  designCommentAdapter.setSendDelivery(async (sid, content, deliveryId) => {
    const res = await sessionService.sendMessage(sid, content, undefined, deliveryId)
    if (res.blocked || res.rejected === true || res.receipt === undefined) {
      return { ok: false as const, reason: res.reason ?? (res.blocked ? 'blocked' : 'no_receipt') }
    }
    return { ok: true as const }
  })
  // 下游发送失败（拒投）回执走 CommentService 同一入队入口（两阶段：accepted 后 rejected）
  designCommentAdapter.setReceiptSink((receipt) => commentService.onDeliveryReceipt(receipt))
  // dispatched 标记回写同通道走 per-session mutation 队列（存储写同序：发送回调不在队列内，
  // 裸 load+save 会插入并发 execute 的 load/save 间隙丢标记）
  designCommentAdapter.setMarkDispatchedSink((sessionId, threadId, deliveryId) =>
    commentService.markDispatched(designCommentAdapter.providerId, sessionId, threadId, deliveryId),
  )
  sessionService.setDeliveryRegistry(sessionDelivery)
  // chat-log 文件即日志：尾读器门面装配（注册表与上方 bus 出站观察共用同一实例）。
  // 活跃路径核对（dmg-r4-1 收口）归 services 层：门面经本调用拿到 pi 叶子读 / 广播出口 /
  // 活跃判定，领域判定实现见 services/session/session-leaf-verify.ts，transport 只调端口。
  sessionService.setChatLog({
    tailReaders,
    getPiEntries: (sessionId, since) => sessionService.getPiEntries(sessionId, since),
    publish: (sessionId, frame) => messageBus.publish(sessionId, frame),
    isActiveSession: (sessionId) => sessionService.hasActiveSession(sessionId),
  })

  // [v13.1 E 档接线] message_manage 能力层（design §6 / api §2；agent 工具面唯一对外
  // 入口的 runtime 执行体）：组合根装配单点——registry getter 晚绑定（上方 sessionId
  // 单例注册表）、既有撤回/编辑重发编排委托 sessionService 同名方法（V-12 单向：
  // 编排不反向调用本服务）。消费链 = SessionManagerHandler manage action（marker 通道，
  // subagent-workflow 扩展 message_manage 工具转发），装配经 server optional
  // messageManage 注入（下方 new RuntimeServer opts）。
  const messageManageService = createMessageManageService({
    registry: () => sessionDelivery,
    revokeMessage: (sessionId, targetId) => sessionService.revokeMessage(sessionId, targetId),
    editAndResend: (sessionId, targetId, content, clientUuid) =>
      sessionService.editAndResend(sessionId, targetId, content, clientUuid),
  })

  // [合并裁决] feature 线 u4（delivery-ownership-kernel D4②）的 resumeDecision 续跑判定装配
  // 与 sessionService.compact 实例装饰不并入：dev 线 [C2 /compact 后台化]（155e7cde9）已删除
  // resume-decision 模块与同步 compact 编排（dispatcher.compact / rejectCompactIfBusy），
  // GUI 手动压缩改走 session.compactBackground fire-and-forget（session-service 直投内部命令），
  // 压缩续跑生命周期由该通道承载——两条实现属同一机制（manual 压缩收尾续投）的不同方案，
  // 取归属方 dev 线。
  // session 销毁（主动删 / 进程退出 / restore 清场全部路径）→ 丢弃该 session 的 delivery
  // 队列与订阅（setOnSessionDestroyed 追加式注册，与 server 的 extension timeout 清理路径并存）。
  sessionService.setOnSessionDestroyed((summary) => {
    sessionDelivery.dispose(summary.id)
  })
  // notify-once D5 销毁汇聚点（追加式列表的第二订阅者）：
  // - 同步 exit 链路径（exitChainLegs 同步标）→ 跳过——respawn 终态事件随后裁决（stash 在挂）；
  // - suppressedDeaths 已标（在册 'delete'/'archive' 已发声 / restore 清场 'suppress' 非终局）→ 跳过；
  //   非在册 'delete'（scanned / 冷线）无销毁回调、本分支结构性不可达——「delete 漏标
  //   误发声」无可达面（unreasonable#3 判据修复：hasDestroySink = 在册）；唯一残留标
  //  （adapter.detach 抛错致删除整体失败）被后续销毁消费时，对 'delete' 已清空的账本幂等空转无害；
  // - 其余 = forceQuit / abort 阶梯强杀等不经 pm.onSessionExit 的收敛链（exit 事件被双层
  //   检查拦截）→ 汇聚点补发声 'exited'（exitCode null = 被杀无退出码，与 session.exited 协议同语义）。
  sessionService.setOnSessionDestroyed((summary) => {
    const sid = summary.id
    if (exitChainLegs.delete(sid)) return
    if (suppressedDeaths.delete(sid)) return
    speakSessionDeath(sid, 'exit', { exitCode: null, sessionFilePath: summary.sessionFile ?? undefined })
  })

  // HandoffService：fast-handoff 编排层。依赖 sessionService（create/sendMessage/abort/getHistory/getSession）
  // + server（IMessageBroker 广播）+ pm（getClient 取源 session pi 句柄）。与 GitService/FileService 同模式
  // （经 server.setServices 注入到 handler），但额外经 onTurnFinalize opt 接到 EventInterpreter（见上方闭包）。
  //
  // BLOCKER 2 / WARNING nextPushId：注入 nextPushId（来自 broker；列表更新面已走
  // 上方 notifySessionChanged 增量通道——旧 broadcastSessionList 注入随整表广播退役删除）。
  // handoffService 经 server.setServices 注入到 handler（session-message-handler.ts）。
  const handoffService = new HandoffService({
    sessionService,
    broker: server,
    // [chat-flow-consistency R1] handingOff 维 state-topic 广播通道（session.occupancy 帧）
    messageBus,
    // [E 程序触发点 #11] handoff 双 upsert（src 的 handedOffTo + new 入列表）。
    notifySessionChanged: (sid) => summaryPublisher.notifySessionChanged(sid, 'structural'),
    nextPushId: () => server.nextPushId(),
  })

  // ── Phase 3: wire cross-service runtime deps ──
  pluginService.setSessionService(sessionService)
  // [U7 插件镜像重建 + MF-1-7 装配收编] 撤回信号广播路径后置注入（原
  // setActiveRevocationSignalNotifier 活动槽已删除，经 SessionService setter 显式流转给
  // revoke 编排）：RevokeOrchestrator 派生态失效时点（树回退确认后，与子代理失效路径恒配对）
  // 按 (sessionId, 'taiji:revoked') 双匹配命中插件订阅注册表定向 notify（scheduler-manager
  // 据此丢弃累计镜像全量重建）。
  sessionService.setRevocationSignalNotifier((sessionId) => {
    pluginService.notifyEntryInvalidation(sessionId, REVOKED_SIGNAL_CUSTOM_TYPE)
  })
  // GitService：composition root 注入 infra executor（数组参数防注入）+ sessionService（取 cwd）。
  // 经 server.setServices 注入到 GitMessageHandler（git.* 路由）。
  // perf W17（03 D4-4 U2）：gitService.getStatus 收编走 GitStateService（上方已创建，
  // 与 FileChangeDiffAdapter 共享同一实例——file_changes 采集与面板状态读取共享单飞/负缓存）。
  const gitService = new GitService({ sessionService, executor: gitExecutor, stateService: gitStateService })
  // FileService：对称注入 infra FsExecutor（node:fs/promises adapter）+ sessionService（取 cwd 做越界守门）。
  // 经 server.setServices 注入到 FileMessageHandler（file.tree/expand/write.* 路由）。
  // allowedReadDirs：file.read 的 BC-3 白名单（~/.agents/skills、piAgentDir/skills、piAgentDir/npm），
  //   从 configService 算出传入（FileService 不直接依赖 configService，保持单一职责）。
  const piAgentDir = configService.getPiAgentDir()
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? ''

  // AuthService（OAuth 路径 B）：编排 device/callback flow 拿 token 写 auth.json。
  // 依赖 authStorage + builtin oauthConfig（configService.listBuiltinProviders）+ broadcast/nextPushId
  // （server/broker）+ clearApiKey（I9 清理②：OAuth 成功清 models.json apiKey，防 both provider 凭据冲突）。
  // 经 server.setServices 注入到 handler（settings-message-handler 的 config.oauthLogin/oauthCancel）。
  const authService = new AuthService({
    authStorage,
    credentialWriter: authCredentialWriter,
    getOAuthConfig: (providerId) => configService.listBuiltinProviders().find(p => p.id === providerId)?.oauthConfig,
    broadcast: (msg) => server.broadcast(msg),
    nextPushId: () => server.nextPushId(),
    // I9 清理②：OAuth 授权成功后清除 models.json apiKey（both provider 切换凭据源，防冲突）。
    // 语义 = 纯删键 RMW（不写空串）——实现提取到 pi-provider-store.clearProviderApiKey
    // 以便落盘断言（本文件不可 import：import 即执行 main()）。
    clearApiKey: clearProviderApiKey,
  })
  // A1-4 收尾：auth.json 写入唯一入口 = AuthService.saveCredential（内部经上方带实例占用守卫
  // 的 authCredentialWriter）。AuthService 依赖 configService（getOAuthConfig），构造在
  // configService 之后——setter 回填（回填前无 RPC 处理，server.start 在全部装配后，无窗口期）。
  configService.setCredentialWriter(authService)
  // engine-provider-unification §3.3 D1：pi→zcode provider 启动同步。时序下界 =
  // sanitizeInvalidProviders 之后（同为「启动时一次性配置自愈」先例位）；实际落点在
  // authService 构造后——同步消费 resolver 的 async 路径（resolveProviderCredential），
  // 其 auth.json 源经上方 providerCredentialResolver 构造的闭包延迟引用 authService，
  // 早于此点会 TDZ（wiring 的 catch 降级能兜住但同步功能整体失效，不可接受）。
  // D7 降级语义在 wiring 模块收敛：任何异常 warn 不阻断启动（副本是可用性增强不是启动
  // 前置）。路径缺省拼装与 catalog 单点直传均收在 runZcodeProviderStartupSync。
  // S-12（dev-0.11.7 review residue）：三依赖在此单点组装——本处启动同步与下方
  // createZcodeProviderMirrorSync（server setServices）两个消费点共用同一份，杜绝
  // 字面量手抄两份漂移。
  const zcodeProviderSyncDeps: ZcodeProviderStartupSyncDeps = {
    configStore,
    credentialResolver: providerCredentialResolver,
    isModelsCorrupted: isModelsStoreCorrupted,
    // zcode 镜像纳入实例（provider-instances 设计 G10）：同一个 providerInstancesStore 单例
    //（与 resolver 第三源 / listProviders 实例源同源）——实例变更的 write-through 重跑
    //（provider-message-handler.mirrorAfterMutation）与本启动同步读同一份实例清单。
    instances: providerInstancesStore,
  }
  await runZcodeProviderStartupSync(zcodeProviderSyncDeps)
  const fileService = new FileService({
    sessionService,
    executor: new FsExecutor(),
    // allowedReadDirs：file.read 白名单。除三个固定目录外，动态合并用户在 discovery.json
    // 配置的 skill 目录（globalPaths，如 ~/.claude/skills）——否则这些 skill 的 SKILL.md
    // 既不在 cwd 内（cwd 守门拒）也不在固定白名单内（白名单拒），两路 file.read 都失败，
    // drawer 误显示「该 skill 无文档正文」。projectPaths（相对 cwd）走 cwd 守门，不需进白名单。
    // expandHome 处理 globalPaths 里 ~/ 开头路径；filter(isAbsolute) 丢弃相对路径（白名单需绝对路径）。
    allowedReadDirs: [
      resolve(homeDir, '.agents/skills'),
      resolve(piAgentDir, 'skills'),
      resolve(piAgentDir, 'npm'),
      ...getSkillDirs()
        .map((d) => expandHome(d))
        .filter((d) => isAbsolute(d))
        .map((d) => resolve(d)),
    ],
  })

  // ── 产物端点装配（remote-host-parity E2/E3/E5）──────────────────
  // ArtifactService 单实例三消费面：artifact.ticket RPC（setServices optional.artifact）、
  // WS 断开撤销（server onDisconnect 回调内）、HTTP 端点鉴权/归属校验（下方 handler 注入）。
  // sessionExists 直接透传 ISessionService 的在场判定（lifecycle 在册 ∨ 磁盘扫描可发现）。
  const artifactService = new ArtifactService({
    sessionExists: (sessionId) => sessionService.sessionExists?.(sessionId) ?? false,
  })
  server.setArtifactHttpHandler(createArtifactHttpHandler(artifactService))

  modelService.setServices(sessionService, configService, server)

  // U6（D2② 在线对账接线）：①session 附着触发对账（fire-and-forget，内部降级不阻断附着）；
  // ②drift 上报出口——'model:capabilityDrift' WS 帧已退役（renderer 零消费方），sink 改为
  // runtime 日志留痕（drift 项内部已逐项记日志，此处汇总一行便于归因）。
  sessionService.setModelCapabilityReconciler((sid) => modelService.reconcileModelCapabilities(sid))
  modelService.setCapabilityDriftSink((drifts) => {
    if (drifts.length > 0) {
      console.warn(`[runtime] model capability drift: ${drifts.length} item(s) detected — details in preceding per-item log lines`)
    }
  })

  // 注入 ConfigService 供 getReplaceSystemPrompt 委托（spawn pi 时透传替换系统提示词）。
  sessionService.setConfigService(configService)
  // 注入 PresetService 供 getLaunchPresetOptions 委托（spawn pi 时按 launch preset 构建 args）。
  // 与 setConfigService 同模式（pi-launch-presets 设计 §8.1 + §4.3）。
  sessionService.setPresetService(presetService)
  // 注入 MessageBus（wave:runtime-wiring）：session 级消息（带 sessionId payload）单通道走
  // bus.publish（wave:perf-w09 D1-2 删双写后唯一通道；bus 负责 per-session seq 分配 + ring
  // buffer + 订阅者广播），session 销毁时 removeSessionEntry 调 bus.clearSession。
  // 与 setConfigService 同模式（setter 注入，避免破坏 SessionService 测试调用点）。
  // bus 两条注入通道（构造参数 + 本 setter）组合根都走：构造参数经 SessionService 构造器
  // 传导给 dispatcher；setter 内部同步回填 dispatcher（仅走 setter 路径时保证 dispatcher
  // 不持 undefined bus，见 session-service.setMessageBus）。
  sessionService.setMessageBus(messageBus)
  // realtime-file-refresh E14：注入输出文件观测器（BackgroundTaskService 持订阅表并驱动
  // OutputFileWatcher；session 删除经 removeSessionEntry → backgroundTasks.unwatch 释放）。
  sessionService.setOutputFileWatcher(outputFileWatcher)

  // ── composer-gen-stats（u3）：GenStatsService 装配（依赖 bus publish 通道 + pm + sessionService；
  // 存储算法 SSOT 在 gen-stats-store.ts，本处只接线）。三件事：
  // ① 映射「清」路径：销毁回调挂 onSessionDestroyedHandlers（removeSessionEntry 汇聚点）；
  // ② 映射「写 2」路径：state_changed 发布后置 tap（session-service 派生视图专用 bus 视图触发，
  //    固定帧序 MF9：state_changed 同步送达后才重登记+推快照帧）；
  // ③「写 1 + 降级链 + 扩展广播」经 interpreter onGenStats 与 session.getGenStats RPC case
  //    触达（后者经 server.setServices 注入，见下方 optional 对象）。
  const genStatsService = new GenStatsService({
    publish: (sid, msg) => messageBus.publish(sid, msg),
    pm,
    sessionService,
    // 模型路由配置快照（provider-aggregation 适配：虚拟 key → 成员物理 key 集展开源）。
    // store 构造在本组合根早前位（providerExtrasStore 创建处先于本装配），闭包引用成立；
    // 读路径不缓存——GenStatsService 每操作读一次快照（见 routeSnapshot 契约注释）。
    readRoutes: () => providerExtrasStore.getAggregationRoutesSync(),
  })
  genStatsService.registerSessionCleanup()
  sessionService.setGenStatsModelSwitchTap((sid, modelKey) => genStatsService.onModelSwitched(sid, modelKey))

  // realtime-file-refresh E4：session 销毁 → 释放该 session 在 CwdWatcher 的登记（cwd 无剩余
  // session 即关 watcher；removeSessionEntry / forceQuit / restore 清场等全部销毁路径共此汇聚点）
  // [A13 artifact 基建性能优化第二批] 同点回收 artifact/comment 域 per-session 记账
  // （provider baselines/reconcileErrors/scanCache + adapter memo/store 实例/knownSessions）：
  // 长跑 runtime 的会话级 Map 不再只增不减。与 CM7「删后同 id 重建」兼容——清理后首次
  // 访问重新建 store/读盘推导，无残留态。
  sessionService.setOnSessionDestroyed((summary) => {
    cwdWatcher.forgetSessions([summary.id])
    artifactFileProvider.releaseSession(summary.id)
    designCommentAdapter.forgetSession(summary.id)
  })

  // ── workflow-next 域装配（B6 切流终态 + P0-2/P1-8/P1-10 接线）：恒注册只读投影、推送
  // ingestion 与控制面。全部显式传 getDataDir()（裸跑无 TAIJI_AGENT_DATA_DIR 也不回落宿主
  // core_host_not_configured）；ops 非活跃门控 = pm.getClient(sessionId) !== undefined。
  // RPC 端口（workflowNextRpc）经 setServices 注入 transport ctx（runtime-layering §2：
  // transport 不以值导入碰 services 模块槽）。
  let workflowNextRpc: WorkflowNextRpcPort | undefined
  {
    const dataDir = getDataDir()
    const workflowNextProjection = new WorkflowNextProjection({
      dataDir,
      io: createWorkflowNextProjectionIo(dataDir),
      isSessionActive: (sessionId) => {
        const client = pm.getClient(sessionId)
        return client !== undefined && !client.exited
      },
      getSessionPid: (sessionId) => {
        const client = pm.getClient(sessionId)
        return client !== undefined && !client.exited ? (client.pid ?? undefined) : undefined
      },
      hasRunningSubagentIds: (sessionId, subagentIds) => sessionService.hasRunningSubagentIds(sessionId, subagentIds),
      hasRunningWorkflowSlugs: (sessionId, runId, slugs) => sessionService.hasRunningWorkflowSlugs(sessionId, runId, slugs),
      loadModelAvailabilitySnapshot: () => ({
        providers: configService.listProviders(),
        scopedModels: configService.getScopedModels(),
        credentialIds: providerCredentialResolver.listCredentialBackedProviderIds(),
      }),
      isModelAvailable: (model, snapshot) =>
        isWorkflowModelAvailable(
          model,
          snapshot ?? {
            providers: configService.listProviders(),
            scopedModels: configService.getScopedModels(),
            credentialIds: providerCredentialResolver.listCredentialBackedProviderIds(),
          },
        ),
    })
    const workflowNextQueries = new WorkflowNextQueries({ projection: workflowNextProjection })
    const workflowNextControl = new WorkflowNextControl({
      getClient: (sessionId) => pm.getClient(sessionId),
      replyIo: createWorkflowNextActionReplyIo(),
      dataDir,
      // Host Bridge 直发路径（C1 机器 RPC）：通道 READY → workflow.control 反向方法
      // （pi 侧 handler 直调同一 WorkflowService，无回执文件）；未 READY → 旧 prompt+回执链。
      callPiBridge: (sessionId, method, params) => pm.callPiBridge(sessionId, method, params),
    })
    setWorkflowNextServices({
      projection: workflowNextProjection,
      queries: workflowNextQueries,
      control: workflowNextControl,
      publish: (sessionId, message) => messageBus.publish(sessionId, message),
    })
    workflowNextRpc = {
      action: workflowNextControl.action.bind(workflowNextControl),
      list: workflowNextQueries.list.bind(workflowNextQueries),
    }
    sessionService.setOnSessionDestroyed((summary) => {
      workflowNextProjection.dropSession(summary.id)
    })
  }

  // ── SkillRegistry（W1）：全局 + 项目级 skill 缓存 + chokidar 文件监听 ──
  // 构造在 sessionService 之后（依赖其 getActiveSessionIds/getSessionCwd 窄接口）。
  // initGlobal() 在 server.start 后调（下文），启动期扫描全局 skill 目录挂 watcher。
  const skillRegistry = new SkillRegistry({
    configStore: {
      getSkillPathScopes: () => configService.getSkillPathScopes(),
      getPiAgentDir: () => configService.getPiAgentDir(),
    },
    configDir,
    sessionService,
  })
  // [A1 接线] skill 注入映射源绑真源（D7 切源收尾）：dispatcher/records/delivery 三个
  // SkillInjector 共享的 LateBoundSkillSource 在此绑定（构造顺序环的收尾点，bind 先于
  // server.start——生产不可达未绑定态；此处先于下方 reloadOrchestrator 的 onChange 绑定）。
  sessionService.bindSkillMappingSource(skillRegistry)

  // TerminalService：drawer 集成终端的 PTY 生命周期管理（node-pty spawn + per-session 映射）。
  // 声明在生命周期挂钩之前（session 销毁回调引用它，TDZ 要求先声明）。
  // wave:perf-w07（D1-1 / R-05）：发布通道从 broker.broadcast 改为 MessageBus——terminal 三类
  // 消息按 topicOf 分类（data=transient 直传、alive/exit=stream 入 ring）定向推给订阅该 sid 的 ws。
  // publish-only 不叠加 broadcast：terminal.data 无 seq，叠加盲广播会被已订阅 renderer 双 dispatch
  // （终端输出重复渲染），见 TerminalServiceDeps.publish 注释。W09（D1-2）删双写已落地——
  // bus.publish 是 session 级消息唯一通道，publish-only 即终态语义（非过渡态）。
  // Phase 6 接入 configService 读 shell 配置（当前用 $SHELL fallback）。
  const terminalService = new TerminalService({
    publish: (sid, msg) => messageBus.publish(sid, msg),
    configService,
  })

  // skill rescan（原 W5 reload 编排退役）：SkillRegistry watcher → 重扫缓存 → onChange。
  // 变更只广播 config.skillCacheInvalidated 让 renderer 菜单失效重新拉取——slash 菜单与
  // composer 注入的权威源都是 taiji SkillRegistry（D7 切源），pi 侧不再 reload
  // （pi 全量 reload 会 invalidate 扩展 ctx + clearExtensionCache 重建全部扩展，曾致
  // 后台任务完成通知在旧模块世界投递失败，ADR-0050 降级声明覆盖 pi 侧列表滞后）。
  skillRegistry.onChange((event) => {
    server.broadcastSkillCacheInvalidated(event.scope, event.cwd)
  })
  // Terminal：同步销毁该 session 绑定的**全部** PTY 实例（多实例语义：kill 进程 +
  // 清该会话前缀的全部 ptyMap 键；无法回溯到 u4 之前的「单实例」态——
  // terminal-multi-instance u4，设计 §2.3 不变量③）。
  sessionService.setOnSessionDelete((sid) => {
    terminalService.destroySessionPties(sid)
  })

  // D8-2（perf W29）：appInfo 惰性——piVersion 先 'unknown'（同步 getAppVersion），
  // getPiVersion 探测完成后 mutate 同对象 + 补发 app.info（下方后台初始化块）。
  // setServices 注入同一对象引用，broker 的 buildAppInfoMsg spread 读到 mutate 后的新值。
  const appInfo: { appVersion: string; piVersion: string } = { appVersion: getAppVersion(), piVersion: 'unknown' }

  // WorktreeService：编排 worktree 创建（bare-workspace / plain-repo 两种模式）。
  // 依赖全注入：GitExecutor（git 子命令）/ ShellRunner（setup 脚本，用 child_process.spawn）/
  // GitInfoReader（当前分支查询，读共享观测器缓存）/ ConfigService（worktreeRootDir 配置）/ fs（existsSync，检测 .bare 与目录冲突）。
  // 经 server.setServices 注入到 WorktreeMessageHandler（worktree.create 路由）。
  const worktreeService = new WorktreeService({
    gitExecutor: new GitExecutor(),
    shellRunner: new ShellRunner({ spawn }),
    gitInfoReader: new GitInfoReader(gitStateService),
    configService,
    fs,
  })

  // QuotaService：Coding Plan 额度查询（hover 触发 + 缓存 + log）。
  // 经 server.setServices 注入到 QuotaMessageHandler（quota.fetch/getCached/refresh/configure 路由）。
  // getProviderInfo：从 providerId 解析 ProviderInfo（baseUrl/name/quota.fetcher），
  // quota.fetcher 优先于 matchQuotaPreset（设计文档 §8.2 + 手动选择 fetcher 需求）。
  // A1-5 写侧切换：quota 配置改落 config/providers.json（providerExtrasStore），
  // providerExists 聚合层判定（catalog 或 custom 均可配置，不再要求 models.json 有条目）。
  // A1-3 读源切换：quota 经 readExtrasWithFallback 双读（providers.json 优先 + models.json
  // 旧寄生字段兜底）；baseUrl/name 仍是 pi 原生语义字段，继续读 models.json。
  // A2-2 凭证源：auth.json 通道注入 AuthService.getCredential（api_key.key / oauth.access，
  // 直读不缓存——pi 侧 refresh 写回后立即读到新值，D6）。
  // models.json 单条目读通道注入 configStore.getProviderConfig（arch-boundary S2：
  // providerExists 默认回退与 readQuotaFallback 兜底经 port 读，消除 services → infra
  // 新增直连；未注入回退仅在单测场景生效）。
  const quotaService = new QuotaService({
    getProviderInfo: (providerId) => {
      const cfg = getProviderConfig(providerId)
      const extras = readExtrasWithFallback(providerExtrasStore, configStore, providerId)
      if (!cfg && !extras?.quota) return undefined
      // pi 的 baseUrl 语义挂 model 级（catalog provider 顶层无 baseUrl）；preset 匹配
      // 需要 baseUrl——顶层缺失时取首个 model 的 baseUrl 作代表（单 baseUrl provider 全覆盖）
      return { baseUrl: cfg?.baseUrl ?? cfg?.models?.[0]?.baseUrl, name: cfg?.name, quota: extras?.quota }
    },
    providerExtrasStore,
    providerExists: (providerId) => configService.listProviders().some(p => p.id === providerId),
    getAuthCredential: (providerId) => authService.getCredential(providerId),
    getProviderConfig: (providerId) => configStore.getProviderConfig(providerId),
    // D3 链 1 接线（M2c）：api-key 形态的 provider 凭据经唯一通道（secrets 专属 key 段保留在前）。
    providerCredentialResolver,
  })

  // D12（改动 5）：删除链 quota 副产物清理回填——QuotaService 依赖 ConfigService（providerExists /
  // readExtrasWithFallback），构造在 configService 之后，构造期拿不到，故 setter 后置回填
  // （先例 setCredentialWriter）。漏回填不报错但 D12 静默失效（可选注入 = 未注入 no-op），
  // 只有 S14 场景能发现。删除链侧保证只在 extras 条目确认清除后调用（防幽灵标记）。
  configService.setQuotaStateCleaner((providerId) => quotaService.clearProviderState(providerId))

  // 额度供给编排（provider-aggregation D3/U4，M2）：事件驱动按需刷新——触发点① routes
  // 保存/删除（经 setServices aggregationQuotaRefresher → settingsHandler ctx 两钩子）、
  // 触发点② set_model 绑定路由（同 ctx routeModelBound 钩子）、触发点③ 绑定路由会话
  // 回合收尾（下方 agentSettledListeners 多播订阅）。QuotaService 既有节流内去重
  // （fetchMany 全走非 force fetch），零定时器（ADR-0190：触发全部事件驱动，上游查询为
  // 外部网络调用属保留白名单①）。deps 闭包运行期才解引用（sessionService 声明在后的
  // 前向引用同 respondWatch/extractSettleOutcome 先例）。
  const aggregationQuotaRefresher = new AggregationQuotaRefresher({
    fetchMany: (providerIds) => quotaService.fetchMany(providerIds),
    readRoutes: () => configService.readAggregationRoutes().routes,
    getFreshnessProbe: (providerId) => {
      const cached = quotaService.getCached(providerId)
      return cached.data && cached.lastFetchAt !== null
        ? { lastFetchAt: cached.lastFetchAt, resetSecs: cached.data.wins.map(w => w.resetSec) }
        : null
    },
    getSessionModelRef: (sessionId) => sessionService.getSession(sessionId)?.modelId,
  })
  // 触发点③（D3/U4）：绑定路由会话的回合收尾——agent_settled 多播订阅（fanOutSettled
  // 逐订阅者异常隔离；编排内部另有 catch 收口，双防线各自独立）。订阅在编排构造之后
  // （多播 Set 无时序耦合，与既有订阅同语义）。
  subscribeAgentSettledIn(agentSettledListeners)((sessionId) => {
    void aggregationQuotaRefresher.notifyAgentSettled(sessionId)
  })

  // TtsService：语音合成朗读编排（ai-voice-tts 设计 §7.4）。
  // 经 server.setServices 注入到 TtsMessageHandler（tts.getConfig/configure/speak/getCapabilities 路由）。
  // createDriver：infra/tts 工厂直传——speak 合成前按 tts.json 现读 baseUrl 现建 driver，
  // 请求端点跟随用户配置（构造期固化出厂默认会使非默认集群配置如 token plan 失效）。
  // formModels：三家表单派生视图（skeleton 默认值/configure 校验/getCapabilities 数据源）。
  // credentialResolver：凭据解析唯一通道（Key 联动 D4：providerKeyAvailable
  // 检测 + from-provider 带入 + MiMo baseUrl 预填两级数据源）。dataDir 显式 getDataDir()（与
  // TtsServiceOptions 缺省同值，quota 等服务同源推导）。
  const ttsService = new TtsService({
    dataDir: getDataDir(),
    createDriver: createTtsDriver,
    formModels: getTtsFormModels(),
    credentialResolver: providerCredentialResolver,
  })

  // ── BtwService（btw-question D1/D2/D3 + B2 授权接线，M2-b）──
  // 六项依赖按 BtwServiceDeps docstring 归位组合根：线进程复用同一 pm（出站 env 经
  // rpc-client start → buildOutboundChildEnv 统一武装，C-proc-09，无新增进程创建点）；
  // registerSession 走 SessionService 的 lifecycle 兼容委托（W3 起 surface:'btw' 同链
  // 透传；hidden 形参已随 W5 字段退场删除，此处传 undefined）；源文件解析 = 活跃 ?? 扫盘（与 resolveSessionFilePath 同源）；pi 二进制与
  // pm 同 effectiveRoot 锚点。
  // W4b：原「线状态变化广播」（onThreadStateChanged → 线列表 state 帧 typeKey 'btw'）随
  // btw.list 双通道退役整体删除——btw 线进通用列表（session.list {surface:'btw',
  // mainSessionId}，设计 §3.3.1/§5-W4b），renderer drawer 线列表与 badge 通道均走拉取，
  // create/remove 后不再 publish 零订阅方的线列表帧（该 dep 挂点本就零调用方，广播实际
  // 只经 handler 侧发生，随协议收缩一并回收）。
  const btwService = new BtwService({
    processes: pm,
    // 线 launch 快照组装（preset 回落链 / skillPaths 回落 / 模型终态语义的决策侧
    // 在 btw-line-spawn-options.ts，直测见其同名单测；此处仅窄接口接线）。
    buildLineSpawnOptions: createBtwLineSpawnOptionsFactory({
      migrationGate: getMigrationGate,
      findScannedSession: (sid) => sessionService.findScannedSession(sid),
      getLaunchPresetOptions: (presetId, cwd) => sessionService.getLaunchPresetOptions(presetId, cwd),
      getSkillPaths: (cwd) => sessionService.getSkillPaths(cwd),
      getExtensionPaths: (cwd) => sessionService.getExtensionPaths(cwd),
      getReplaceSystemPrompt: () => sessionService.getReplaceSystemPrompt(),
    }),
    // W3 surface 落地：btw 直注册链第二处签名（dep 类型 → 本 adapter →
    // initializeManagedSession 三处同批扩参）。线不经 create 链路，surface 必须
    // 经本链显式传到 registerSession 尾部——只改 registerSession 尾部传不到线，
    // 线会以缺省 'sidebar' 注册。
    // W5：dep 类型、registerSession 与兼容委托的 hidden 形参已随字段退场全部删除，
    // 本 adapter 不再传 hidden 占位（协议字段 session.create.hidden 同批收缩）。
    registerSession: (id, client, cwd, label, sessionFilePath, surface) =>
      sessionService.initializeManagedSession(id, client, cwd, label, sessionFilePath, undefined, undefined, undefined, undefined, undefined, surface),
    resolveMainSessionFile: (mainSid) =>
      sessionService.getSession(mainSid)?.sessionFilePath ?? sessionService.findScannedSession(mainSid)?.filePath,
    resolvePiCommand: () => findPiExecutable(effectiveRoot),
    // D5 对称挂树软删（C-comm-03：services 层经 deps 注入消费，装配归组合根）。
    trashDirectory,
    // [M4-a / D9④ 单入口终结扇出] 线终结（级联 / 批内直删 / btw.remove 三路同经 closeLine）的
    // lifecycle 收尾：planned kill 抑制 exit 回调，Map 条目/总线分区/插件数据不自清——
    // 在此镜像主会话 delete 的收尾序（detach → removeSessionEntry → 插件 sessionData 真删
    // → seq 高水位回收）。冷线（从未注册）getSession 空 → 各步全幂等零动作；失效路径
    // （闲置回收）不经过本回调。
    onLineTerminated: (sessionId) => {
      if (!sessionService.getSession(sessionId)) return
      sessionService.detachSession(sessionId)
      sessionService.removeSessionEntry(sessionId)
      clearRemovedSessionData(sessionId)
      // seq 高水位回收（dmg-r1-6，镜像主会话 delete 收尾点）：线终结即该线 session id
      // 永久退场，removeSessionEntry 内 clearSession 登记的高水位随之回收（幂等）。
      messageBus.forgetSession(sessionId)
    },
    // [turn-boundary-index D5] 真删除专属挂点：closeLine 在线树 trashDirectory 之前经本
    // 闭包转发 SessionService 的 historyReader（取消在途索引构建 + 清内存索引 LRU）。
    onSessionDeleted: (sessionId) => sessionService.onSessionDeleted(sessionId),
    // [BU2] 交互中转 pending 快照（respond/expired/失效三终态共同落点，server 薄委托）。
    hasPendingUiRequests: (sessionId) => server.getPendingUiRequests(sessionId).length > 0,
    // [BU6 / V6·⑤a] D9⑤ 行为契约注入生产 trace（运行期可达；最终裁决角色 对账单测层见
    // btw-contract-inject.test.ts，system-prompt-trace 对账/豁免结论见本轮 deviations）。
    traceContractInjection: (t) => {
      logger.info(`[btw] contract injection: sessionId=${t.sessionId} round=${t.round} carrier=${t.carrier} contract=${t.contract}`)
    },
  })
  // B3 ensure 链分支（D1⑥/V5 回收后续问）：ensureActive 对 btw 线转 ensureProcess。
  sessionService.setBtwService(btwService)
  // [M4-a / btw-question D4 消费方① + D9④] 级联接线 + 启动重建：
  // ① delete/deleteByCwd 的级联支线经模块槽注入（BtwService 两原语结构性满足窄接口）；
  // ② [session-store-layout-inversion] 启动孤儿补账已退役（模块本体随布局反转删除：
  //    线 jsonl 挂主树内域随主树回收，补账失去服务对象），启动序
  //    只剩 rebuildFromDisk。同步执行：纯存储树目录扫描，须在 WS listen 前完成——
  //    首个 session.delete 到达时注册表已对账。
  setBtwCascadeOps(btwService)
  logBtwStartupRebuild(btwService.rebuildFromDisk().length)

  // ── ArchiveService（session-archive 设计 D5，u-rpc-wiring 组合根接线）──────────
  // deps 逐项对齐 delete 活跃分支原语（session-lifecycle.ts delete 方法体）：归档的杀 pi
  // 编排与删除同链（userStopped 清理 → 'archive' 处置登记先于杀进程——组合根对该值
  // speakSessionDeath('exit') 收尾 completion-watch 债权（GUI 与 agent 工具两入口同判）→
  // btw 级联 → detach/destroy/摘除 → 收殓在途后台任务）；purge 的残树处置 / 插件 KV
  // tombstone / 画布解绑
  // 复用 delete 同名原语；trash 经 sessionStore（与 cascade 生产装配同源，G4 语义——失败
  // 原样上抛保持可恢复形态）。getActiveSession 映射 getSession（IManagedSessionView 含
  // cwd/sessionFilePath/occupancy，ArchiveService 消费的最小字段集）。
  // [chat-flow-consistency D1] isGenerating 供给端迁移：isGeneratingTurn(occupancy.turn)。
  // [domain-model r5 判据 11] held 判定（held 会话不得当空闲归档）：两个既有事实源取或——
  // ① 后台任务 registry（主源）：只有 running/killing 算活（死会话残留可被收殓归终态，
  //    不会永久堵住归档）；② session 条目 pending 差集（辅源）：bash 域未清空同样视为 held。
  // 同步事实读、零缓存零定时；读失败按无 held 处理 + warn（不伪造 held）。
  const isSessionHeld = (sessionId: string): boolean => {
    try {
      const registryPath = getSessionRegistryPath(configService.getPiAgentDir(), sessionId)
      const { entries } = readRegistryEntriesWithStatus(registryPath)
      if (entries.some((e) => isActiveBackgroundTaskState(e.state))) return true
    } catch (e) {
      console.warn('[archive] held probe: background task registry read failed', sessionId, e)
    }
    const sessionFile =
      sessionService.getSession(sessionId)?.sessionFilePath ??
      sessionService.findScannedSession(sessionId)?.filePath
    if (sessionFile === undefined) return false
    try {
      if (!fs.existsSync(sessionFile)) return false
      const entries = parseJsonl(fs.readFileSync(sessionFile, 'utf8'))
      return pendingBashTaskIdsOf(entries).length > 0
    } catch (e) {
      console.warn('[archive] held probe: session entries read failed', sessionId, e)
      return false
    }
  }
  const archiveService = new ArchiveService({
    isGenerating: (sid) => isGeneratingTurn(sessionService.getSession(sid)?.occupancy?.turn),
    isHeld: isSessionHeld,
    getActiveSession: (sid) => sessionService.getSession(sid),
    findScannedSession: (sid) => sessionService.findScannedSession(sid),
    disposeUserStopped: (sid) => userStoppedGate.disposeForDelete(sid),
    fireArchiveDisposition: (sid, hasDestroySink) => fireDeathDisposition(sid, 'archive', { hasDestroySink }),
    closeAllBtwLines: (mainSid, cwd) => btwService.closeAllForMain(mainSid, cwd),
    detachSession: (sid) => sessionService.detachSession(sid),
    destroyPiSession: (sid) => pm.destroySession(sid),
    removeSessionEntry: (sid) => sessionService.removeSessionEntry(sid),
    reapBackgroundTasks: (agentDir, sid) => reapSessionBackgroundTasks(agentDir, sid),
    clearRemovedSessionData,
    // [turn-boundary-index D5] 真删除专属挂点：runPurge 步骤 2.5（tombstone 之后、cascade
    // 删树之前）经本闭包转发 SessionService 的 historyReader——purgeArchive 不经
    // removeSessionEntry，内存索引 LRU 只能由本挂点清理。
    onSessionDeleted: (sessionId) => sessionService.onSessionDeleted(sessionId),
    unbindCanvas: unbindCanvasOnSessionDeleted,
    trash: (path) => sessionStore.trash(path),
    trashDirectory: (dirPath) => sessionStore.trashDirectory(dirPath),
    invalidateScanCache: () => sessionStore.invalidateScanCache(),
    // [E 程序触发点 #12-#15] 归档域摘要增量边沿（removed 携角标 / upsert 携角标 /
    // 压缩边沿 archivesMeta 小帧，OQ-2）。
    notifySessionRemoved: (sessionId, reason, archiveCount) => summaryPublisher.notifySessionRemoved(sessionId, reason, archiveCount),
    // [purge-archive-batch] 批量尾帧：成功集合单组 removed 广播（publisher 原生批量形态，
    // deleteByCwd 同通道）——批量 RPC 的角标一次收敛依赖本接线。
    notifySessionsRemoved: (sessionIds, reason, archiveCount) => summaryPublisher.notifySessionsRemoved(sessionIds, reason, archiveCount),
    notifySessionChanged: (sessionId, meta) => summaryPublisher.notifySessionChanged(sessionId, 'archive', meta),
    notifyArchivesMeta: () => summaryPublisher.notifyArchivesMeta('archive'),
    // unarchive reply 的 SessionSummary 读回：活跃 Map（getSummary）优先；恢复态
    // （非活跃）session 走持久化扫描侧构造——unarchive 不 spawn pi、不进 lifecycle
    // Map（Map 装载唯一入口 = create/restore/fork），只接 getSummary 时恢复后必然
    // 读不到，unarchive 恒以「恢复完成但读回失败」失败。扫描腿复用
    // listPersistedSessions 的合并链（活跃优先 + 磁盘扫描），runUnarchive 步骤 7
    // invalidateScanCache 后扫描即含刚回场的恢复文件。
    getSessionSummary: (sid) =>
      sessionService.getSummary(sid) ??
      sessionService.listPersistedSessions().flatMap((g) => g.sessions).find((s) => s.id === sid),
    warn: (message) => console.warn(message),
  })
  // 启动自愈（D5 七行表）：listen 前完成——归位先于任何归档域 RPC 到达（.restoring 回滚 /
  // 孤儿补簿记等同步段无 RPC 竞态窗口）；重做压缩经 service 在途任务表串行化，即便慢也
  // 不影响后续同 session RPC 的正确性。staging 重压缩在大文件上可达秒级，仅崩溃残留场景
  // 出现，正常启动为纯归档根扫描。
  await archiveService.healOnStartup()
  archiveServiceRef.current = archiveService // 晚绑定回填（delivery registry isSessionArchived 消费）

  /**
   * btw.create 主会话解析（handler ctx，BtwRoutingDeps.resolveMain）：活跃路径携带主 turn
   * 活跃信号（分支③ pill 增强）；扫盘路径（冷主会话）无可读占用态恒 false。
   */
  const resolveBtwMain = (mainSid: string): { cwd: string; mainTurnActive: boolean } | undefined => {
    const active = sessionService.getSession(mainSid)
    // [chat-flow-consistency D1] 读口迁移：mainTurnActive ≡ isGeneratingTurn(occupancy.turn)。
    if (active) return { cwd: active.cwd, mainTurnActive: isGeneratingTurn(active.occupancy?.turn) }
    const scanned = sessionService.findScannedSession(mainSid)
    return scanned ? { cwd: scanned.cwd, mainTurnActive: false } : undefined
  }

  // ── wool 插件化退役收尾（provider-plugin-access D6/U7）──────────────────
  // WoolManager 已随羊毛管理域插件化整体删除（管理动作在插件进程内执行，providers.*
  // 受控通道见下方 provider-write-proxy 装配）。宿主保留两件：
  // ① providers.write/delete/credential 三 RPC 注册（D4 受控读写代理：命名空间前缀
  //    校验 + setProvider 写策略链 + credential resolver 唯一读通道）；
  // ② wool-catalog.json 存量缓存一次性清理（目录权威已收敛进 models.json 条目，
  //    存量文件是无消费方的孤儿——启动时 best-effort 删除，失败只 warn 不阻塞）。
  registerProviderWriteProxy(pluginService.rpcServer, {
    setProvider: (providerId, data) => configService.setProvider(providerId, data),
    deleteProvider: (providerId) => configService.deleteProvider(providerId),
    resolveProviderCredential: (providerId) => providerCredentialResolver.resolveProviderCredential(providerId),
    readPluginManifest: createPluginManifestReader(pluginService.registry),
    // ISSUES-2 ⑧ 写落点广播：插件 providers.write/delete 写回 models.json 后经去抖调度
    // 广播 provider 列表（与 12 处 config.* 写 handler 的 broadcastProviderList 收尾同构；
    // 直连 broadcastProviderList，去抖在 proxy 模块内）。缺它则插件写回后 renderer
    // Provider 页条目行卡不出现（变化感知 watch 只盯 models-store.json），重开设置窗才可见。
    notifyProvidersMutated: () => server.broadcastProviderList(),
  })
  cleanupLegacyWoolCatalog()

  const tServicesReady = performance.now()
  // [subagent-model-switch U6] 模型切换网关生产适配器（§7.1.1 通道）：出站点 prompt +
  // 结果文件回收 + wire 应答映射。依赖同源派生——getClient 照 subagentAction 的
  // deps.pm.getClient 形态（sessionService.getRpcClient 同一 pm）；agentDir 缺省走
  // 适配器内 getPiAgentDir()（与 model-override-query 缺省锚一致）。覆盖状态查询不经
  // 本网关（M1-3 收敛：model-override-query 是唯一查询入口，详情载荷组装路径直接装配）。
  // 注入后 handler 不再走 subagent_model_switch_unwired 兜底。
  const subagentModelSwitchGateway = createSubagentModelSwitchGateway({
    getClient: (sessionId) => sessionService.getRpcClient(sessionId),
    scanSessions: (opts) => sessionStore.scanSessions(opts),
    // Host Bridge 直发（C2 命令式控制）：callPiBridge 缺席（端口未实装）→ {ok:false}
    // 走旧 prompt + 结果文件链（同 session-service 模式）。
    callPiBridge: (sessionId, method, params) => pm.callPiBridge(sessionId, method, params),
  })
  // zcode 镜像同步 write-through 触发面实例（ADR-0142 镜像架构）：唯一实例、三触发面共用
  // 同一串行化队列（latest-wins，顺序契约见 createZcodeProviderMirrorSync 头注释）——
  // ① settings 域 provider 变更（server.setServices 注入，write-through）；② 凭据域 OAuth
  // 事件（handler 侧同实例消费）；③ 启动后台 legacy provider 迁移完成后（下方
  // runStartupBackgroundInit 注入，S-9：迁移写入的 provider 配置不在启动同步快照内，须
  // 触发镜像重跑）。三依赖 = 上方 zcodeProviderSyncDeps 单点（S-12）。
  const zcodeProviderMirrorSync = createZcodeProviderMirrorSync(zcodeProviderSyncDeps)
  // C1 对话框域装配（hostDialog）：挂起 UI 单表 + bridge dialog 串行队列成对构造注入
  // （队列跨队列互斥数据源 = 同一挂起单表；runtime-layering §2：transport 不构造状态ful
  // services 实例）。
  const hostDialog = createHostDialogBundle()
  server.setServices(sessionService, configService, modelService, {
    hostDialog,
    extension: extensionService,
    plugin: pluginService,
    git: gitService,
    file: fileService,
    // realtime-file-refresh E4：file.tree / file.tree.expand / file.read / git.status 的 service 解析
    // cwd 成功后经回调把 cwd 回传 handler → 本挂点直接 observe（幂等）。不再在挂点内自行定位
    // session→cwd：同一次读 RPC 只解析一次（冷读态单次 scanPiSessions 全扫，零二次全扫）。
    observeCwd: (sid, cwd) => cwdWatcher.observe(sid, cwd),
    // 产物域（remote-host-parity E5）：artifact.ticket RPC 路由（ArtifactMessageHandler
    // 装配）+ server onDisconnect 撤销回调共享同一实例（上方构造）。
    artifact: artifactService,
    artifactRegistry: artifactProviderRegistry,
    fileArtifactProvider: artifactFileProvider,
    artifactRepository,
    commentService,
    workspace: workspaceService,
    appInfo,
    skillRegistry,
    worktree: worktreeService,
    terminal: terminalService,
    quota: quotaService,
    // 额度供给编排（provider-aggregation D3/U4，M2）：settingsHandler ctx 的两触发点钩子
    // （aggregationRoutesMutated / routeModelBound）依赖——触发点③回合收尾由组合根
    // agentSettledListeners 订阅（上方构造处），不经 server。
    aggregationQuotaRefresher,
    // zcode 镜像同步 write-through（ADR-0142 镜像架构）：settings 域 provider 变更成功后
    // 与启动同步同源同实现地重跑镜像（同一判定链，副本天然对账；失败只 warn 不阻断配置写入）。
    // 实例与三依赖均为上方单点（zcodeProviderMirrorSync / zcodeProviderSyncDeps，S-12）；
    // trigger='mutation' 使日志措辞按来源分流（不冒用启动同步文案）。
    zcodeProviderMirrorSync,
    // ai-voice-tts：tts 四 RPC 路由（TtsMessageHandler 装配 + buildRoutes 展开 handles）。
    tts: ttsService,
    handoff: handoffService,
    preset: presetService,
    auth: authService,
    project: projectStore,
    // D3 链 2 接线（M2c）：settingsHandler ctx 的 discover 凭据回查经唯一通道。
    providerCredentialResolver,
    // D-21 端口化接线：settingsHandler ctx 的测试连接 HTTP 适配器（mode=test 路由）。
    connectionTester,
    // pi-mcp-management 接线：settingsHandler ctx 的 mcp.* 七命令路由（mcp.list/add/
    // update/setEnabled/remove/test/testCancel，经 McpServersService → PiMcpServers 组合 store/probe）。
    mcpServersService,
    // sd-u5：sessionId 单例注册表（上方 createSessionDeliveryRegistry 装配）。
    // 缺席时 server 构造退化实例并 warn（违反单例约束，仅测试装配遗漏场景）。
    delivery: sessionDelivery,
    // v13.1 E 档：message_manage 能力层透传（上方 createMessageManageService 装配；
    // SessionManagerHandler manage action 执行体）。
    messageManage: messageManageService,
    // notify-once U3（偏差 D-1）：通知债权状态机透传 server → SessionManagerHandler
    //（settle/死亡路径在上方组合根直接消费同一实例）。
    claims: claimLedger,
    // 导入会话（import-session D5/U2 + 多源 §3.7）：session.importCandidates / session.import
    // 路由，payload.source（缺省 'pi'）在 ImportService 内按注册表分发。
    importService,
    // E 程序 G2：摘要投影与增量发布单点（session.message-handler 触发点 + pendingUi 四口
    // + session-manager create 边沿的 upsert/removed 出口；组合根构造于上方）。
    summaryPublisher,
    // composer-gen-stats（D4）：session.getGenStats 恢复路径 RPC（降级链 + 写 3 回填在 service 内部）。
    genStats: genStatsService,
    // 归档域（session-archive D5）：三 RPC + config.archives + config.sessions 帧 archiveCount
    // 角标（上方组合根构造，deps 对齐 delete 活跃分支原语）。
    archive: archiveService,
    // u8（reply 通路对称接线）：reply 超限错误 envelope 的恢复指引携带 session 文件实路径，
    // 与上方 MessageBus（push 通路）共用同一 resolveSessionFilePath resolver 实例。
    replyGuardResolver: resolveSessionFilePath,
    // btw 线两帧路由（btw-question M2-b，B1/B2 授权接线；W4b 线枚举帧退役后 create/remove
    // 两帧）：BtwService 窄接口 + 主会话解析注入 BtwMessageHandler（assembleOptionalHandlers
    // 装配 → buildRoutes 展开 handles）。
    btw: { service: btwService, resolveMain: resolveBtwMain },
    // [subagent-model-switch U6] subagent.setModel 路由依赖（§7.1.1 通道生产适配器，
    // 上方构造；缺席时 handler 恒回 unwired 可操作错误的兜底自此不可达）。
    subagentModelSwitchGateway,
    // workflow-next 域 RPC 端口（上方 workflow-next 块装配的 control.action / queries.list；
    // transport 只做参数提取→调接口→组装响应）。
    workflowNext: workflowNextRpc,
  })

  // Host Bridge 方法登记（C1 分域迁移）：transport handler 接入 runtime MethodRouter。
  server.registerHostBridgeMethods((method, registration) => hostBridge.router.register(method, registration))

  // Graceful shutdown on signals
  let shuttingDown = false
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    // u8（crash-resilience D7-②）收尾沿用：核销崩溃登记（原 pending 自动恢复 timer
    // 已随 ADR-0122 退役）。
    sessionService.cancelAllPendingRespawns()
    // [M4-a / M2-b 备忘清偿] btw 闲置扫描定时器收尾（timer 已 unref 不阻塞退出，此处显式
    // dispose 是收尾双保险；shutdown 后不再有回收拍）。线会话文件
    // **不删**（退出不删，D5 裁决⑧）；线进程由下方 server.stop → destroyAll 统一杀（同一 pm）。
    btwService.dispose()
    console.log(`\n[runtime] received ${signal}, shutting down...`)
    try {
      recentWorkspacesStore.flushAll()
      projectStore.flushAll()
      // R1：关闭 SkillRegistry 的 chokidar watcher（global + project），防句柄泄漏阻塞退出。
      skillRegistry.dispose()
      // 缓存治理批 4 U11：关 git HEAD watcher（fs.watch 句柄 + debounce/L1 重试/L2 兜底定时器），
      // 同为「watch 资源收尾防阻塞退出」语义；触发器的窗口收尾 timer 随之撤销。
      gitHeadWatcher.dispose()
      gitChangeTrigger?.dispose()
      await hostBridge.stop().catch(() => {})
      // realtime-file-refresh：关 cwd watcher（递归 fs.watch 句柄，挂载集合随 runtime 进程消失）
      cwdWatcher.dispose()
      // realtime-file-refresh：关输出文件 watcher（订阅句柄；订阅表随 runtime 进程消失）
      outputFileWatcher.dispose()
      // sd-u5：ClaimLedger 收尾——先读 count（D7b 非零 warn：内存账本随重启物理消失，
      // 持久化二期根治）再 dispose（顺序约束：warn 在 dispose 前读 count）。
      const unsettledClaims = claimLedger.count()
      if (unsettledClaims > 0) {
        console.warn(
          `[notify-claims] runtime shutdown with ${unsettledClaims} claim record(s) still on the in-memory ledger — pending notifications lost this boot (D7b; persistent claim run log is phase 2)`,
        )
      }
      claimLedger.dispose()
      // 孤儿 shell 加固③：显式销毁全部终端 PTY（kill → 5s → SIGKILL 升级链），不再
      // 仅靠「进程死亡 → master 关闭 → 内核 SIGHUP」的隐式孝底——显式链可观测（日志
      // 留痕）且不依赖内核行为。挂点在 server.stop（传输层关停）之前：先收自己受托的
      // 资源再关门。空表 no-op，双信号重入安全。步骤本体提取在
      // dispose-terminal-ptys-step（本文件 import 即执行 main() 不可直测，单步语义经其单测锁定）。
      disposeTerminalPtysStep(terminalService)
      // E-2 + W8：引擎受托资源优雅关停与引擎协议客户端 dispose **并行**——
      // 串行会把引擎进程消失时间拖后；并行发起后 dispose 单侧上界 3s（EngineClient
      // dispose 帧超时即杀）+ 聚合上界 3s。先收割自己受托的子进程与引擎再关传输层
      // （原「先于 server.stop」语义不变）。
      // 落点约束（设计 §3.6）：钩子在 shutdown() 内、与 deinitControlServer() **并行发起**
      // （dispose 不等通道收敛，上两条注释的时序契约）；不用 process.on('exit')
      // （回调不能 await，异步 dispose 会被 process.exit 截断）。
      const engineClientsDisposed = disposeRuntimeEngineClients()
      await deinitControlServer()
      await engineClientsDisposed
      await server.stop()
      // terminal-multi-instance u4（设计 §0.5 P5 正常退出清理）：全量杀终端 PTY——与上方
      // server.stop→destroyAll 同语义（先关入口再杀子进程），挂点紧随 server-stop：此刻
      // 不再有 terminal.spawn 请求进入，注册表冻结，清理后不会被新建实例回填。
      // destroyAllPties 幂等（无实例时直接返回，重复调用不报错）；kill 的 SIGKILL 升级
      // timer 不参与退出等待（与 server.stop 内 destroyAll 同款）。
      terminalService.destroyAllPties()
      // u7c（D5 退出链新增步骤）：引擎池 dispose——zcode appserver 杀链，挂点固定为在
      // server.stop 之后、closeLogger 之前（杀链期间的日志与 stderr tee 要经 logger
      // 落盘，closeLogger 先行则现场丢失）。引擎池的物理宿主在 pi 进程内（registry
      // 是进程级 globalThis 状态）：server.stop 的 destroyAll 向全部 pi 发 SIGTERM →
      // pi 优雅关闭（session_shutdown 派发给 extension 做真实清理：terminateRunningRuns
      // + SubagentService.dispose），zcode appserver 常驻进程的回收 = 引擎侧 stdin-EOF
      // 自灭链（宿主死 → 引擎 stdin 断源自灭）+ 本文件上方 disposeRuntimeEngineClients
      // 的协议客户端 dispose。runtime 进程注册表当前恒空（无引擎注册），本步骤保留
      // 序列位置（server.stop 之后、closeLogger 之前）；未来引擎宿主迁移 runtime 侧时
      // 此处是杀链接线点。
    // eslint-disable-next-line taste/no-silent-catch -- shutdown: best-effort stop, process exits regardless
    } catch (e) {
      console.error('[runtime] error during shutdown:', e)
    }
    // D1 运行日志 flush（crash-forensics §3.3 D1）：closeCrashLog 等 runtime.jsonl 的
    // 在途轮转与 WriteStream 缓冲落盘——server.stop→destroyAll 触发的 pi 层 shutdown/
    // deleted 行（#16 计划内排除归因依赖的行）经异步缓冲写入，process.exit 不等待即丢
    // 尾部。挂点在 closeLogger 之前：运行日志 close 自身的降级日志（轮转失败 warn 等）仍能
    // 经 logger 落盘。幂等（重复 close no-op），未初始化时直接 resolve。
    await closeCrashLog()
    // D10-1（perf W30）：退出 flush——closeLogger 现在需要 await（end 主日志 + 全部 pi
    // session 写流并等待落盘）。process.exit 立即终止进程不等待异步 IO，必须在 flush
    // 完成后才退出，否则缓冲窗口内尾部日志丢失（pi 卡死诊断证据，见 logger.ts 头部）。
    await closeLogger()
    process.exit(exitCode)
  }

  // 信号 / 父进程死亡生命线接入（SIGINT/SIGTERM、holder stdin EOF、IPC disconnect）
  // 收敛在 wireShutdownSignalHandlers（上方 helper 注释逐条对应）。
  wireShutdownSignalHandlers(shutdown)
  // EPIPE 不应变成 uncaughtException 风暴：stdout/stderr 对端（main）死亡后所有
  // console 写都会失败，没有 error listener 时 Node 抛异常，handler 里的 console.warn
  // 又写同一死流，形成自激循环（实测 52MB 日志）。流错误只影响日志，不影响运行时。
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  setHolderFatalHandler(error => {
    console.error('[runtime] holder socket fatal:', error.message)
    void shutdown('holder-socket-closed', 1)
  })

  // [HISTORICAL] unhandledRejection 兜底：防止 async 异常逃逸导致 Node.js 进程崩溃。
  // 之前 server.ts 的 ws.on('message') 回调中没有 await handleMessage()，
  // 导致 async 错误变成 unhandled rejection，Node.js 16+ 默认行为是终止进程。
  // 虽然 server.ts 已修复（加了 .catch），这里作为最后防线保留。
  process.on('unhandledRejection', (reason) => {
    // 逃逸取证：先于 console.error 落盘一行零格式化证据（console 通道在风暴形态下
    // 走不完，reason 内容会整体丢失）；写入细节与铁律见 appendProcessEscapeLog。
    appendProcessEscapeLog(join(getDataDir(), 'logs'), 'unhandled-rejection', reason)
    console.error('[runtime] *** UNHANDLED REJECTION *** (should not happen):', reason)
  })

  // [HISTORICAL] uncaughtException 兜底（D6 入口防御）：进程级最后防线。
  // 与上方 unhandledRejection handler 的分工：unhandledRejection 捕获「未被 await
  // 的 async 异常」（Promise 断头链），记录后进程继续运行（有明确的后续处理边界，
  // 单条 rejection 不破坏运行时一致性）；uncaughtException 捕获「同步回调链的异常
  // 逃逸」（WS/Worker/IPC 消息回调 throw 等），Node 默认行为是进程立即退出——
  // runtime 一崩全部 session 的 pi 子进程失去管理。宿主层（plugin-host* 的
  // safeDispatchHostMessage）已挡第一道；这里兜住所有其他来源：记日志 + 走优雅
  // shutdown（flush 日志与 session 数据），退出码 1 让 supervisor 感知异常退出。
  // 不尝试带伤继续服务：uncaught 后运行时一致性无法保证，可观测 + 有序退出是
  // 本防线的目标。
  //
  // 分级护栏（2026-09-04 整机崩溃事故）：已识别的连接/流级错误码（EPIPE 等，见
  // uncaught-policy）只可能产自流操作且影响限于单连接，log-continue 不升级为整机
  // shutdown——即便未来出现源头修复遗漏的写点，也不再拿全部 session 陪葬。其余
  // 错误维持原语义（shutdown + exit 1）。
  process.on('uncaughtException', (err) => {
    if (isContainedStreamError(err)) {
      console.warn('[runtime] stream-level exception contained (no shutdown):', err)
      return
    }
    // 逃逸取证（风暴排障前置）：先于 console.error 用 appendFileSync 直写一行零格式化
    // 证据——console.error 经 inspector 同步格式化深栈，正是风暴死循环的热点，风暴形态下
    // shutdown 走不完、异常内容零落盘；取证行必须在它之前落盘。流级噪声
    // （isContainedStreamError 分支）已有 console.warn → logger 落盘通道，不进本文件。
    appendProcessEscapeLog(join(getDataDir(), 'logs'), 'uncaught-exception', err)
    console.error('[runtime] *** UNCAUGHT EXCEPTION *** (attempting graceful shutdown):', err)
    void shutdown('uncaughtException', 1)
  })

  // ── M3：subagent control server（listen 前初始化）──────────
  // [D4 启动顺序 / D9 / m-rt-6] 必须先于 WS listen：init 内部的跨代 socket 探活最多
  // 每个残留 1s，窗口内到达的 session.create/restore 会直接走进主 pi spawn——若
  // control server 尚未激活，getControlSpawnEnv 返回 {}，该会话整个生命周期静默
  // 回落 local transport（D9 禁止的「以为 runtime 在管、实际 local spawn」分裂）。
  // 代价 = listen 就绪最多延后残留探活时长（远小于「托管态静默分裂」的代价）。
  await initControlServerOrExit(effectiveRoot, messageBus)

  // D8-1（perf W29）：先 listen（端口即就绪）——迁移/探测等无 listen 前依赖的后置项
  // 全部移入下方后台初始化块（06 §3.3 D8-1）。listen 前仅剩：同步迁移 + 服务构造 +
  // setServices + control server 初始化（后者顺序约束见上方 m-rt-6 注释）。
  const tListen = performance.now()
  try {
    await hostBridge.start()
  } catch (err) {
    // 监听失败不阻断 runtime（legacy 兼容模式仍可运行），诊断显式留痕
    console.warn('[host-bridge] listen failed, continuing in legacy mode:', toErrorMessage(err))
  }
  try {
    await server.start()
  } catch (err) {
    // 与 ConnectionManager.start reject 的分工：传输层对 listen 失败只 reject（可被测试
    // 捕获/换端口重试，不杀进程）；进程退出决策归组合根（见 exitOnListenFailure）。
    exitOnListenFailure(err, port)
  }
  console.log('[runtime] ready')
  // desktop-remote-connect A22（裁决 2026-12-02）：M1 兜底连接串输出，仅开态——
  // 输出契约与凭据日志规避见 printRemoteConnectionHints。
  if (remoteAccess) printRemoteConnectionHints(port)
  // listen 就绪信令（启动竞争修复）：经 spawn 时开设的 IPC 通道通知主进程
  // supervisor——supervisor 收到才向 renderer 广播连接目标快照，保证 renderer
  // 发起连接时端口必然已 listen。修复的形态：旧时序「spawn 成功即广播快照」下
  // renderer 比 listen 就绪早 ~1.3s 连接被拒，而 0.12.4 删除退避重连后首败即
  // 进 failed 终态无恢复。事件驱动、零时间阈值，正常路径首连必中。
  // 独立运行（无 IPC 通道，如 CLI/测试直跑组合根）时 process.send 为 undefined，
  // 判空跳过。
  process.send?.({ type: 'runtime-ready' })

  // ── update 域装配（升级编排 + B1 收发，process.send({type:'runtime-ready'}) 同位）──
  // B1 发送端与受理端同位接线：受理 main 的 check/download 委托转发内核并回推结果/进度；
  // install 请求经 B1 交 main 执行，收终三态（回执 / 断连信号 / 磁盘 update-result.json）。
  // 独立运行（无 IPC 通道，如 CLI/测试直跑组合根）时 channel 为 null：bridge 收发降级
  // no-op，install 走 fail-visible 拒绝（UPDATE_B1_CHANNEL_UNAVAILABLE）。
  const updateAppVersion = getAppVersion()
  const updateDir = resolveUpdateDir(getDataDir())
  const updateBridge = createB1UpdateBridge({ channel: process.connected ? channelFromProcess(process) : null })
  const updateState = createUpdateState({ currentVersion: updateAppVersion, updateDir })
  const updateOrchestrator = createUpdateOrchestrator({
    currentVersion: updateAppVersion,
    state: updateState,
    bridge: updateBridge,
    checker: new ReleaseChecker(),
    updateDir,
  })
  const updateAutoCheck = createUpdateAutoCheck({
    state: updateState,
    check: () => updateOrchestrator.checkOutcome(),
    silentDownload: (release) => updateOrchestrator.silentDownload(release),
  })
  updateBridge.onProxyHint((hint) => setProxyHint({ proxyUrl: hint.proxyUrl }))
  updateBridge.start()
  updateAutoCheck.start()
  server.attachUpdateOrchestrator({ orchestrator: updateOrchestrator, state: updateState })
  // B2 subagent-stream-chunk §4.1：session.getSubagentStreamState 数据源组合根接线。
  // [M3 relay-spawn-transport] 数据源 = control 镜像 tee（runtime transport 的实际
  //  供数面，degraded 标注随 tee 状态）。句柄归 index.ts（services 层不 value import
  //  有状态 IO infra）；闭包按调用时刻解析——未启用/测试形态为 undefined，service 侧
  //  归一 found:false 缺省形态。
  sessionService.setSubagentStreamStateSource((sessionId, subagentId) =>
    getActiveControlServer()?.getStreamStateByRecord(sessionId, subagentId))

  // 启动耗时分解探针（06 §5 m-7）：listen-ready 各段耗时（baseline 对比见汇报——
  // 改造前 getPiVersion 占 listen 延迟 1.1-1.3s，重排后该段归零）。
  console.log(`[runtime] startup breakdown: syncMigrations=${(tSyncMigrations - tStart).toFixed(1)}ms construction=${(tServicesReady - tSyncMigrations).toFixed(1)}ms listen=${(performance.now() - tListen).toFixed(1)}ms total=${(performance.now() - tStart).toFixed(1)}ms`)

  // ── 后台初始化块（D8-1）：listen 后执行，不阻塞端口就绪 ──────────────
  // 序列与顺序约束见 startup-background-init.ts 文件头注释（migrateProviderConfig →
  // migrateBuiltinExtensions → checkAndAutoUpgrade → getPiVersion → skill → plugins）。
  // fire-and-forget：每步自带 catch，无 rejection 逃逸；失败不阻塞其余步骤。
  //
  // u5（crash-forensics D3）：孤儿收殓完成 promise 经交付回调同步捕获（调度即交付——
  // 回调在本调用同步段内触发，早于 reattach 编排的首个 await），供下方编排等待收割。
  let orphanReapChain: Promise<void> = Promise.resolve()
  // ── E 程序 N3/N4（G5）：收割 / reattach-skip 的终态 stopped 落盘 + 摘要 upsert ──
  // 编排体提取在 cold-session-terminal.ts（本文件 import 即执行 main() 不可直测）。
  const writeColdStopped = (sessionId: string, filePath: string | undefined, reason: string): void => {
    writeColdSessionStopped({
      findScannedSession: (sid) => sessionService.findScannedSession(sid),
      extractSessionOutcome: (fp) => sessionStore.extractSessionOutcome(fp),
      persistSessionEnd: (fp, outcome, r) => sessionStore.persistSessionEnd(fp, outcome, r),
      notifySessionChanged: (sid) => summaryPublisher.notifySessionChanged(sid, 'terminal'),
      warn: (message) => console.warn(message),
    }, sessionId, filePath, reason)
  }
  void runStartupBackgroundInit({
    configStore,
    authStorage,
    // A1-4 收尾：legacy step1 迁移的 apiKey 写 auth.json 经带实例占用守卫的凭据写通道
    //（与 AuthService.saveCredential 背后同一个对象）
    credentialWriter: authCredentialWriter,
    extensionService,
    pm,
    appInfo,
    broadcastAppInfo: () => server.broadcastAppInfo(),
    skillRegistry,
    pluginService,

    // u5（crash-forensics D3）：收割完成 promise 交付（reattach 编排的唯一消费方）。
    onOrphanReapChainScheduled: (completion) => {
      orphanReapChain = completion
    },
    // u17 判据 v2：spawn 清单读取（infra 读侧经 port 注入；闭包绑定组合根同源 getDataDir()）
    readSpawnMarkers: () => readSpawnMarkerList(getDataDir()),
    // E 程序 N3/E10：清单条目视图（path→sessionId 反查源）+ 收割成功批终态编排。
    readSpawnMarkerEntries: () => readSpawnMarkerEntries(getDataDir()),
    onReapedSessions: (sessionIds) => {
      for (const sid of sessionIds) writeColdStopped(sid, undefined, 'orphan-reaped')
    },
    // 加固轮：spawn 清单 tmp 残片清扫（infra 实现经 port 注入，同上闭包形态）
    sweepSpawnMarkerTmpResidue: () => sweepStaleSpawnMarkerTmpFiles(getDataDir()),
    // S-9：legacy provider 迁移完成后触发镜像重跑——迁移写入的配置不在启动同步快照内，
    // 不触发则副本陈旧至下次 mutation/重启。与 settings 域共用上方同一实例（串行化队列）。
    zcodeProviderMirrorSync,
    // provider-instances 设计「删除中断」：上一进程里中断的实例删除按恢复记录续删（序列位置与
    // 镜像重跑见 startup-background-init 步骤 ①b）。续删清掉了 auth.json 残留条目等 provider
    // 状态：listen 后已拉过 provider 列表的 renderer 视图里还带残留行，补一次列表广播
    // （删除链步骤 ⑧ 在 RPC handler 层，启动期没有 handler 可依托）。
    resumeInterruptedInstanceDeletes: async () => {
      const report = await configService.resumeInterruptedInstanceDeletes()
      if (report.resumed.length > 0) server.broadcastProviderList()
      return report
    },
  })

  // ── remote-config 启动拉取（延迟 30s 单次）────────────────────────
  // taiji 远程配置三域（provider 清单域 + quota-fetchers 域 + retry-rules 域，同一触发点
  // refreshRemoteProviders；checkedAt 节流在 fetch 层内建）。延迟避开启动网络竞争；有
  // provider 模型合并写盘时广播新列表（无变化/失败 = 零动作，fail-safe 链内建在 fetch/sync
  // 层）。unref：不阻塞进程退出。
  const REMOTE_CONFIG_STARTUP_DELAY_MS = 30_000
  const remoteConfigStartupTimer = setTimeout(() => {
    void configService
      .refreshRemoteProviders()
      .then((r) => {
        if (r.updatedProviders.length > 0) server.broadcastProviderList()
      })
      .catch((e: unknown) => {
        console.warn('[remote-config] startup refresh failed:', e instanceof Error ? e.message : String(e))
      })
  }, REMOTE_CONFIG_STARTUP_DELAY_MS)
  remoteConfigStartupTimer.unref?.()

  // ── u5（crash-forensics-and-watchdog D3）：reattach 编排 ─────────────────────
  // WS listen 后独立并行任务（D3 编排挂点：与 startup-background-init 串行链解耦，不违背
  // 「端口先就绪」原则，也不阻塞链尾 reaper 启动——收割等待经 promise 消费）。
  // 冷启动无 checkpoint（clean exit 已删 / 首次启动）→ read() 返回 undefined → 编排零动作
  // （A3b 冷启动维持 lazy）。restore 走 lifecycle registerSession 汇聚点（onSessionRegistered
  // 挂点随附触发）。内部全容错不抛；外层 .catch 是防御兜底（对齐上方 fire-and-forget 形态）。
  void runStartupReattach({
    // [chat-log filelog] runtime 重启后 reattach：无纪元信令——新进程 instance 必变，
    // 消费方按快照规则 1（instance ≠ 本地）整体替换，路径信息由 pathVersion 承载。
    restore: (sessionId) => sessionService.restoreSession(sessionId),
    waitForOrphanReap: () => orphanReapChain,
    // E 程序 N4：reattach-skip 边沿终态编排（两个 skip 点 + 收割链 reject 防御分支）。
    onSessionSkipped: (sessionId, filePath, _reason) => {
      writeColdStopped(sessionId, filePath, 'reattach-skipped')
    },
    prepareHolderResume: holderMode() === 'holder' ? async sessionId => {
      const instances = await listHolderInstances(process.env.TAIJI_RUNTIME_ID ?? `runtime-${process.pid}`)
      const instance = findHolderInstance(instances, sessionId)
      if (!instance) return false
      pm.primeHolderResume(sessionId, instance)
      return true
    } : undefined,
  }).catch((e) => {
    console.error('[runtime] reattach orchestration failed unexpectedly:', e)
  })
}

main().catch((e) => {
  console.error('[runtime] fatal:', e)
  process.exit(1)
})
