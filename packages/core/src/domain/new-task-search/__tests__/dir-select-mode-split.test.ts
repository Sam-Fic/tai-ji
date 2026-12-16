/**
 * dir-select / flow 模式分流单测（remote-host-parity F1/F5/F6，DB4/DB5 的进程内驱动面）。
 *
 * 覆盖：
 * - F5/F1 模式分流：远程代理态 openDirDialog → dir-browser overlay（不触 pick-directory）；
 *   本地态 → pickDirectory 原样（不挂 dir-browser）。
 * - F1 confirmDirBrowser：确认写 pendingCwd + 回 landing + 登记 remoteKnownCwd + record。
 * - F6 record 分流（core 单一入口）：远程态只记录「主机侧确认」路径——
 *   浏览器确认 / 远程 worktree 回执（adoptWorktreeCwd）记录，最近列表选择（客户端 store
 *   可能残留本地记录）不回写；本地态三源全记录（行为不变）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick } from 'vue'
import { useNewTaskFlow } from '../flow'
import { useNewTaskDirSelect } from '../dir-select'
import { resetNewTaskFlow, transition, useNewTaskFlowState } from '../flow-state'
import type { ConnectionModePort, DirectoryPickerPort, NewTaskFlowDeps, WorkspaceApiPort, WorkspaceStatePort } from '../ports'

function makeRemoteFlag(initial = false): ConnectionModePort & { set: (v: boolean) => void } {
  let remote = initial
  return {
    isRemoteProxy: () => remote,
    set(v: boolean) {
      remote = v
    },
  }
}

function makeDirSelectDeps(remote: ReturnType<typeof makeRemoteFlag>) {
  return {
    directoryPicker: { pickDirectory: vi.fn() } as unknown as DirectoryPickerPort,
    workspaceApi: {
      detect: vi.fn().mockResolvedValue({ mode: 'not-repo' }),
      listWorktrees: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as WorkspaceApiPort,
    workspaceState: { record: vi.fn().mockResolvedValue([]) } as unknown as WorkspaceStatePort,
    connectionMode: remote,
    markRemoteKnownCwd: vi.fn(),
  }
}

describe('openDirDialog 模式分流（F5/F1）', () => {
  beforeEach(() => {
    resetNewTaskFlow()
  })

  it('远程代理态：openDirDialog → dir-browser overlay，不调用 pickDirectory', async () => {
    const remote = makeRemoteFlag(true)
    const deps = makeDirSelectDeps(remote)
    const dirSelect = useNewTaskDirSelect(deps, () => null)
    transition('landing')
    dirSelect.openDirPopover()
    await dirSelect.openDirDialog()
    expect(useNewTaskFlowState().state.value).toBe('dir-browser')
    expect(deps.directoryPicker.pickDirectory).not.toHaveBeenCalled()
  })

  it('本地模式：openDirDialog → pickDirectory 原样，不进 dir-browser', async () => {
    const remote = makeRemoteFlag(false)
    const deps = makeDirSelectDeps(remote)
    const dirSelect = useNewTaskDirSelect(deps, () => null)
    ;(deps.directoryPicker.pickDirectory as ReturnType<typeof vi.fn>).mockResolvedValue({
      canceled: false,
      path: '/local/picked',
    })
    transition('landing')
    dirSelect.openDirPopover()
    await dirSelect.openDirDialog()
    expect(useNewTaskFlowState().state.value).not.toBe('dir-browser')
    expect(deps.directoryPicker.pickDirectory).toHaveBeenCalledTimes(1)
  })
})

describe('confirmDirBrowser（F1 选中 = 当前所在目录）', () => {
  beforeEach(() => {
    resetNewTaskFlow()
  })

  it('确认 → 登记 remoteKnownCwd + 写 pendingCwd + 回 landing + record', () => {
    const remote = makeRemoteFlag(true)
    const deps = makeDirSelectDeps(remote)
    const dirSelect = useNewTaskDirSelect(deps, () => null)
    transition('landing')
    dirSelect.openDirPopover()
    transition('dir-browser')
    dirSelect.confirmDirBrowser('/remote/projects')
    expect(useNewTaskFlowState().state.value).toBe('landing')
    expect(useNewTaskFlowState().pendingCwd.value).toBe('/remote/projects')
    expect(deps.markRemoteKnownCwd).toHaveBeenCalledWith('/remote/projects')
    expect(deps.workspaceState.record).toHaveBeenCalledWith('/remote/projects')
  })

  it('非 dir-browser 态确认 → noop（防御）', () => {
    const remote = makeRemoteFlag(true)
    const deps = makeDirSelectDeps(remote)
    const dirSelect = useNewTaskDirSelect(deps, () => null)
    dirSelect.confirmDirBrowser('/remote/x')
    expect(useNewTaskFlowState().state.value).toBe('idle')
    expect(deps.workspaceState.record).not.toHaveBeenCalled()
  })
})

describe('workspace.record 单一入口模式分流（F6，经 flow 装配）', () => {
  beforeEach(() => {
    resetNewTaskFlow()
  })

  function makeFlowDeps(remote: ReturnType<typeof makeRemoteFlag>): {
    deps: NewTaskFlowDeps
    record: ReturnType<typeof vi.fn>
  } {
    const record = vi.fn().mockResolvedValue([])
    const deps: NewTaskFlowDeps = {
      ports: {
        createSessionFlow: { createSession: vi.fn() },
        chat: { send: vi.fn(), sendBash: vi.fn() },
        navigation: {
          activePanelId: () => null,
          loadPanel: vi.fn(),
          clearActiveSession: vi.fn(),
          setActiveSession: vi.fn(),
          pushChat: vi.fn(),
        },
        toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn() },
        fileTree: { loadTree: vi.fn(), selectFile: vi.fn() },
        t: (key: string) => key,
        migrateImage: { migrateImage: vi.fn() },
      },
      gitApi: {
        checkout: vi.fn(),
        checkoutByCwd: vi.fn(),
        createBranch: vi.fn(),
      },
      directoryPicker: { pickDirectory: vi.fn() },
      workspaceApi: {
        detect: vi.fn().mockResolvedValue({ mode: 'not-repo' }),
        listWorktrees: vi.fn().mockResolvedValue({ items: [] }),
      },
      workspaceState: { record },
      connectionMode: remote,
    }
    return { deps, record }
  }

  it('远程态：confirmDirBrowser（浏览器确认）→ record；selectWorkspace（最近列表）→ 不 record', async () => {
    const remote = makeRemoteFlag(true)
    const { deps, record } = makeFlowDeps(remote)
    const flow = useNewTaskFlow(deps)
    flow.startFlow()
    // 浏览器确认：dir-popover → dir-browser → confirm
    flow.openDirPopover()
    await flow.openDirDialog()
    flow.confirmDirBrowser('/remote/confirmed')
    await nextTick()
    expect(record).toHaveBeenCalledWith('/remote/confirmed')
    record.mockClear()
    // 最近列表选择（客户端 store 可能残留连接前本地记录）：远程态不回写
    flow.openDirPopover()
    await flow.selectWorkspace('/client/stale-path')
    await nextTick()
    expect(record).not.toHaveBeenCalled()
    // 但 pendingCwd 已回灌（选目录本身生效，session.create 侧由 cwd_not_found 承接不存在目录）
    expect(useNewTaskFlowState().pendingCwd.value).toBe('/client/stale-path')
  })

  it('远程态：adoptWorktreeCwd（远程 worktree 回执）→ record', async () => {
    const remote = makeRemoteFlag(true)
    const { deps, record } = makeFlowDeps(remote)
    const flow = useNewTaskFlow(deps)
    flow.startFlow()
    transition('worktree-modal')
    flow.adoptWorktreeCwd('/remote/ws/new-worktree')
    await nextTick()
    expect(record).toHaveBeenCalledWith('/remote/ws/new-worktree')
  })

  it('本地模式：selectWorkspace → record（行为不变，解除侧）', async () => {
    const remote = makeRemoteFlag(false)
    const { deps, record } = makeFlowDeps(remote)
    const flow = useNewTaskFlow(deps)
    flow.startFlow()
    flow.openDirPopover()
    await flow.selectWorkspace('/local/ws')
    await nextTick()
    expect(record).toHaveBeenCalledWith('/local/ws')
  })
})
