/**
 * 路由对账测试（plugin.listVersions 漏登记 handles 事故后立的门禁，2026-11-10）。
 *
 * 事故形态：fd3d42084 新增 plugin.listVersions 时改了协议类型、分发表、case handler
 * 三处，漏了第四处——server 路由表构建源（各 handler 的 handles 清单）。消息在路由层
 * 落 unknown_type，渲染端安装流程卡死。三道既有防线全部漏放：handles 类型是宽泛的
 * ClientMessageType[]（无完备性校验）、测试 mock 在 service 层（不经路由注册）、
 * RT-1#6 运行守卫只覆盖「认领有分发无」方向。
 *
 * 本测试补第四道防线：协议全集（shared CLIENT_MESSAGE_TYPES，与 ClientMessageType
 * 类型双向锁死）vs runtime 全部认领面（16 显式 handler handles + settings 兜底
 * claimedTypes + server 内联 2 项），差集必须 === 豁免清单（每条带理由）。
 * 新增 RPC 漏登记任何一处 → 差集多出一项 → 本测试红，错误信息列出漏登记名。
 */
import { CLIENT_MESSAGE_TYPES, type ClientMessage, type ClientMessageType } from '@taiji/shared'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import { assembleRoutableHandlers, buildServerRoutes, type AssembleRoutableHandlersDeps } from '../src/transport/server-routes.js'
import { BtwMessageHandler } from '../src/transport/btw-message-handler.js'
import { CanvasMessageHandler } from '../src/transport/canvas-message-handler.js'
import { ExtensionMessageHandler } from '../src/transport/extension-message-handler.js'
import { FileMessageHandler } from '../src/transport/file-message-handler.js'
import { ArtifactMessageHandler } from '../src/transport/artifact-message-handler.js'
import { ArtifactFeatureMessageHandler } from '../src/transport/artifact-feature-message-handler.js'
import { GitMessageHandler } from '../src/transport/git-message-handler.js'
import { PluginMessageHandler } from '../src/transport/plugin-message-handler.js'
import { PresetMessageHandler } from '../src/transport/preset-message-handler.js'
import { ProjectMessageHandler } from '../src/transport/project-message-handler.js'
import { QuotaMessageHandler } from '../src/transport/quota-message-handler.js'
import { SessionMessageHandler } from '../src/transport/session-message-handler.js'
import { SettingsMessageHandler } from '../src/transport/settings-message-handler.js'
import { SubagentMessageHandler } from '../src/transport/subagent-message-handler.js'
import { TerminalMessageHandler } from '../src/transport/terminal-message-handler.js'
import { TtsMessageHandler } from '../src/transport/tts-message-handler.js'
import { UsageMessageHandler } from '../src/transport/usage-message-handler.js'
import { WorkspaceMessageHandler } from '../src/transport/workspace-message-handler.js'
import { WorktreeMessageHandler } from '../src/transport/worktree-message-handler.js'

/**
 * 豁免清单：不在任何 handler 认领面、但有明确归属的协议成员。登记纪律：
 * 每条必须带理由（值 = 归属说明）；失去豁免理由（如预留实装、孤儿清理）时必须移除。
 */
const ROUTE_COVERAGE_EXEMPT: ReadonlyMap<ClientMessageType, string> = new Map([
  ['auth', '连接层鉴权握手首帧：connection-manager 在路由分发之前拦截处理（非 buildRoutes 认领形态）'],
  ['runtime.restart', '远程受控重启 RPC（desktop-remote-connect M1）：connection-manager 在路由分发之前拦截处理——受理后按约定退出码受控退出是传输层职责（进程生死语义，非业务 handler），与 auth 同位'],
  ['runtime.remoteAccess', '远程访问开关免重启示换绑 RPC（desktop-remote-connect M2）：connection-manager 在路由分发之前拦截处理——监听 socket 换绑（close→listen）与关态踢非回环是传输层职责（监听拓扑语义，非业务 handler），与 runtime.restart 同位'],
  ['runtime.readiness', 'startup-readiness-and-current-state 设计 M0 契约期预留，实装随 M2/U6（见 protocol.ts 条目注释）'],
  ['update.status', 'WS update 域 RPC（统一升级域 l0 契约期预留）：实装随 L2 l2-update-rpc（transport/update-message-handler.ts 分发表认领，届时移除豁免）'],
  ['update.check', 'WS update 域 RPC（统一升级域 l0 契约期预留）：实装随 L2 l2-update-rpc（transport/update-message-handler.ts 分发表认领，届时移除豁免）'],
  ['update.download', 'WS update 域 RPC（统一升级域 l0 契约期预留）：实装随 L2 l2-update-rpc（transport/update-message-handler.ts 分发表认领，届时移除豁免）'],
  ['update.install', 'WS update 域 RPC（统一升级域 l0 契约期预留）：实装随 L2 l2-update-rpc（transport/update-message-handler.ts 分发表认领，届时移除豁免）'],
  ['tool.approve', '已删除的 no-op 占位：工具审批走 extension_ui_request 通道，renderer 从不发送（settings-message-handler 注释在案）'],
  ['tool.deny', '同 tool.approve：已删除的 no-op 占位'],
  ['tool.always_allow', '同 tool.approve：已删除的 no-op 占位（「总是允许」由 config.setToolPermissions 声明式配置覆盖）'],
  ['config.getTimeout', '协议孤儿：core transport 有 command 发送点但 renderer 无调用、runtime 无处理（半残遗留，清理待裁）'],
  ['config.setTimeout', '同 config.getTimeout：协议孤儿（半残遗留，清理待裁）'],
])

/** messaging 最小 mock：各 handler 构造器只存 ctx，构造期不解引用 service。 */
const messaging = {
  sendError: () => {},
  reply: () => {},
} as const

/** as unknown 中转的 ctx 构造（红线禁 any；unknown 中转满足类型形状即可实例化）。 */
function minimalCtx<T>(): T {
  return { ...messaging } as unknown as T
}

/** 全部认领面聚合（与 server.ts buildRoutes + handleMessage 的认领结构一一对应）。 */
function collectClaimedTypes(): Set<ClientMessageType> {
  const claimed = new Set<ClientMessageType>()
  const addAll = (types: readonly ClientMessageType[]): void => {
    for (const t of types) claimed.add(t)
  }
  // server.ts buildRoutes 内联两项（ping 直回 pong；session.compactBackground 直连 handler）
  addAll(['ping', 'session.compactBackground'])
  // 17 个显式 handler（handles 已全部从内部分发表派生或字面量登记）
  addAll(new SessionMessageHandler(minimalCtx()).handles)
  addAll(new ExtensionMessageHandler(minimalCtx()).handles)
  addAll(new CanvasMessageHandler(minimalCtx()).handles)
  addAll(new PluginMessageHandler(minimalCtx()).handles)
  addAll(new SubagentMessageHandler(minimalCtx()).handles)
  addAll(new GitMessageHandler(minimalCtx()).handles)
  addAll(new FileMessageHandler(minimalCtx()).handles)
  addAll(new ArtifactMessageHandler(minimalCtx()).handles)
  addAll(new ArtifactFeatureMessageHandler(minimalCtx()).handles)
  addAll(new WorkspaceMessageHandler(minimalCtx()).handles)
  addAll(new ProjectMessageHandler(minimalCtx()).handles)
  addAll(new WorktreeMessageHandler(minimalCtx()).handles)
  addAll(new TerminalMessageHandler(minimalCtx()).handles)
  addAll(new QuotaMessageHandler(minimalCtx()).handles)
  addAll(new TtsMessageHandler(minimalCtx()).handles)
  addAll(new UsageMessageHandler(minimalCtx()).handles)
  addAll(new PresetMessageHandler(minimalCtx()).handles)
  addAll(new BtwMessageHandler(minimalCtx()).handles)
  // settings 兜底（偏好组 + 域路由表，claimedTypes 从既有结构派生）
  addAll(new SettingsMessageHandler(minimalCtx()).claimedTypes)
  return claimed
}

describe('路由对账：协议全集 vs runtime 认领面', () => {
  it('协议每个成员都被认领或登记豁免（漏登记即红，错误信息列出漏登记名）', () => {
    const claimed = collectClaimedTypes()
    const unclaimed = CLIENT_MESSAGE_TYPES.filter(
      (type) => !claimed.has(type) && !ROUTE_COVERAGE_EXEMPT.has(type),
    )
    expect(
      unclaimed,
      `以下协议成员无任何 handler 认领也未登记豁免——若为新增 RPC，在对应 handler 的分发表加 case（handles 由表派生自动跟上）；若为预留/孤儿，在本测试 ROUTE_COVERAGE_EXEMPT 登记并写理由：\n${unclaimed.join('\n')}`,
    ).toEqual([])
  })

  it('豁免清单不腐化：每条豁免仍是有效协议成员', () => {
    const stale = [...ROUTE_COVERAGE_EXEMPT.keys()].filter(
      (type) => !CLIENT_MESSAGE_TYPES.includes(type),
    )
    expect(
      stale,
      `豁免清单登记了协议已不存在的成员（类型已删除？豁免应随之移除）：\n${stale.join('\n')}`,
    ).toEqual([])
  })

  it('认领面不越界：每个认领项都是有效协议成员（拼写错/协议漏登记即红）', () => {
    const claimed = collectClaimedTypes()
    const protocol = new Set<string>(CLIENT_MESSAGE_TYPES)
    const foreign = [...claimed].filter((type) => !protocol.has(type))
    expect(
      foreign,
      `handler 认领了协议之外的成员（handles 拼写错，或 ClientMessageType 漏登记该类型）：\n${foreign.join('\n')}`,
    ).toEqual([])
  })
})

describe('server-routes：可选 handler 装配与中央路由表构建', () => {
  it('assembleRoutableHandlers 在全部可选服务存在时完成装配并按需构建路由分发', () => {
    const publish = vi.fn()
    const broadcast = vi.fn()
    const nextPushId = vi.fn(() => 'push-1')
    const deps = {
      messaging: minimalCtx(),
      optional: {
        workspace: minimalCtx(),
        project: minimalCtx(),
        worktree: minimalCtx(),
        terminal: minimalCtx(),
        quota: minimalCtx(),
        preset: minimalCtx(),
        btw: { service: minimalCtx(), resolveMain: () => null },
        tts: minimalCtx(),
      },
      sessionService: minimalCtx(),
      extensionService: minimalCtx(),
      pluginService: minimalCtx(),
      gitService: minimalCtx(),
      fileService: minimalCtx(),
      messageBus: { publish },
      extensionTimeoutMgr: minimalCtx(),
      nextPushId,
      broadcast,
      broadcastProviderList: vi.fn(),
    } as unknown as AssembleRoutableHandlersDeps

    const routable = assembleRoutableHandlers(deps)
    expect(routable.gitMessageHandler).toBeDefined()
    expect(routable.fileMessageHandler).toBeDefined()
    expect(routable.workspaceMessageHandler).toBeDefined()
    expect(routable.projectMessageHandler).toBeDefined()
    expect(routable.worktreeMessageHandler).toBeDefined()
    expect(routable.terminalMessageHandler).toBeDefined()
    expect(routable.quotaMessageHandler).toBeDefined()
    expect(routable.ttsMessageHandler).toBeDefined()
    expect(routable.presetMessageHandler).toBeDefined()
    expect(routable.btwMessageHandler).toBeDefined()

    const sessionHandler = new SessionMessageHandler(minimalCtx())
    const canvasHandler = new CanvasMessageHandler(minimalCtx())
    const replyPong = vi.fn()
    const compactSpy = vi.spyOn(sessionHandler, 'handleSessionCompactBackground').mockResolvedValue(undefined)
    const sessionSpy = vi.spyOn(sessionHandler, 'handleSessionMessage').mockResolvedValue(undefined)
    const extSpy = vi.spyOn(routable.extensionHandler, 'handleExtensionMessage').mockResolvedValue(undefined)
    const canvasSpy = vi.spyOn(canvasHandler, 'handleCanvasMessage').mockResolvedValue(undefined)
    const pluginSpy = vi.spyOn(routable.pluginMessageHandler, 'handlePluginMessage').mockResolvedValue(undefined)
    const subagentSpy = vi.spyOn(routable.subagentMessageHandler, 'handleSubagentMessage').mockResolvedValue(undefined)
    const gitSpy = vi.spyOn(routable.gitMessageHandler!, 'handleGitMessage').mockResolvedValue(undefined)
    const fileSpy = vi.spyOn(routable.fileMessageHandler!, 'handleFileMessage').mockResolvedValue(undefined)
    const wsSpy = vi.spyOn(routable.workspaceMessageHandler!, 'handleWorkspaceMessage').mockResolvedValue(undefined)
    const projSpy = vi.spyOn(routable.projectMessageHandler!, 'handleProjectMessage').mockResolvedValue(undefined)
    const wtSpy = vi.spyOn(routable.worktreeMessageHandler!, 'handleWorktreeMessage').mockResolvedValue(undefined)
    const termSpy = vi.spyOn(routable.terminalMessageHandler!, 'handleTerminalMessage').mockResolvedValue(undefined)
    const quotaSpy = vi.spyOn(routable.quotaMessageHandler!, 'handleQuotaMessage').mockResolvedValue(undefined)
    const ttsSpy = vi.spyOn(routable.ttsMessageHandler!, 'handleTtsMessage').mockResolvedValue(undefined)
    const usageSpy = vi.spyOn(routable.usageMessageHandler, 'handleUsageMessage').mockResolvedValue(undefined)
    const presetSpy = vi.spyOn(routable.presetMessageHandler!, 'handlePresetMessage').mockResolvedValue(true)
    const btwSpy = vi.spyOn(routable.btwMessageHandler!, 'handleBtwMessage').mockResolvedValue(undefined)

    const routes = buildServerRoutes({ replyPong, sessionHandler, canvasHandler, routable })
    const fakeWs = {} as unknown as WsType
    const fakeMsg = (type: ClientMessageType) => ({ type, id: '1', payload: {} }) as unknown as ClientMessage

    routes.get('ping')?.(fakeMsg('ping'), fakeWs)
    routes.get('session.compactBackground')?.(fakeMsg('session.compactBackground'), fakeWs)
    routes.get(sessionHandler.handles[0])?.(fakeMsg(sessionHandler.handles[0]), fakeWs)
    routes.get(routable.extensionHandler.handles[0])?.(fakeMsg(routable.extensionHandler.handles[0]), fakeWs)
    routes.get(canvasHandler.handles[0])?.(fakeMsg(canvasHandler.handles[0]), fakeWs)
    routes.get(routable.pluginMessageHandler.handles[0])?.(fakeMsg(routable.pluginMessageHandler.handles[0]), fakeWs)
    routes.get(routable.subagentMessageHandler.handles[0])?.(fakeMsg(routable.subagentMessageHandler.handles[0]), fakeWs)
    routes.get(routable.gitMessageHandler!.handles[0])?.(fakeMsg(routable.gitMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.fileMessageHandler!.handles[0])?.(fakeMsg(routable.fileMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.workspaceMessageHandler!.handles[0])?.(fakeMsg(routable.workspaceMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.projectMessageHandler!.handles[0])?.(fakeMsg(routable.projectMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.worktreeMessageHandler!.handles[0])?.(fakeMsg(routable.worktreeMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.terminalMessageHandler!.handles[0])?.(fakeMsg(routable.terminalMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.quotaMessageHandler!.handles[0])?.(fakeMsg(routable.quotaMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.ttsMessageHandler!.handles[0])?.(fakeMsg(routable.ttsMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.usageMessageHandler.handles[0])?.(fakeMsg(routable.usageMessageHandler.handles[0]), fakeWs)
    routes.get(routable.presetMessageHandler!.handles[0])?.(fakeMsg(routable.presetMessageHandler!.handles[0]), fakeWs)
    routes.get(routable.btwMessageHandler!.handles[0])?.(fakeMsg(routable.btwMessageHandler!.handles[0]), fakeWs)

    expect(replyPong).toHaveBeenCalledTimes(1)
    expect(compactSpy).toHaveBeenCalledTimes(1)
    expect(sessionSpy).toHaveBeenCalledTimes(1)
    expect(extSpy).toHaveBeenCalledTimes(1)
    expect(canvasSpy).toHaveBeenCalledTimes(1)
    expect(pluginSpy).toHaveBeenCalledTimes(1)
    expect(subagentSpy).toHaveBeenCalledTimes(1)
    expect(gitSpy).toHaveBeenCalledTimes(1)
    expect(fileSpy).toHaveBeenCalledTimes(1)
    expect(wsSpy).toHaveBeenCalledTimes(1)
    expect(projSpy).toHaveBeenCalledTimes(1)
    expect(wtSpy).toHaveBeenCalledTimes(1)
    expect(termSpy).toHaveBeenCalledTimes(1)
    expect(quotaSpy).toHaveBeenCalledTimes(1)
    expect(ttsSpy).toHaveBeenCalledTimes(1)
    expect(usageSpy).toHaveBeenCalledTimes(1)
    expect(presetSpy).toHaveBeenCalledTimes(1)
    expect(btwSpy).toHaveBeenCalledTimes(1)
  })

  it('buildServerRoutes 遇到重复路由键时装配期 fail-fast 抛错', () => {
    const routable = assembleRoutableHandlers({
      messaging: minimalCtx(),
      optional: {},
      sessionService: minimalCtx(),
      extensionTimeoutMgr: minimalCtx(),
      nextPushId: () => 'push-1',
      broadcast: () => {},
      broadcastProviderList: () => {},
    } as unknown as AssembleRoutableHandlersDeps)
    const duplicateCanvasHandler = {
      handles: ['ping'] as readonly ClientMessageType[],
      handleCanvasMessage: vi.fn(),
    } as unknown as CanvasMessageHandler

    expect(() =>
      buildServerRoutes({
        replyPong: () => {},
        sessionHandler: new SessionMessageHandler(minimalCtx()),
        canvasHandler: duplicateCanvasHandler,
        routable,
      }),
    ).toThrow(/duplicate route registration: ping/)
  })
})
