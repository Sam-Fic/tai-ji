// coordination.test.ts —— core C19 簇合并产物（round5-G）。
// 共同被测业务模块：`src/domain/overlay/coordination.ts`、`src/domain/overlay/state.ts`。mock 相容：全簇零 vi.mock。
// 顶层正文按来源包 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - src/domain/overlay/__tests__/coordination.test.ts（15 用例，skip 0）
//   - src/domain/overlay/__tests__/state.test.ts（10 用例，skip 0）
//   - 容器扩展点统一追加：openOverlayContent（§6.4 浮层落点）/ closeOverlayForSession（§6.8/§11.1-2 级联判据）两段（用例数以各 describe 分段为准，此处不记数防追加漂移）

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  openBrowser,
  openCanvasOverlay,
  openSchedulerOverlay,
  openArtifactOverlay,
  openOverlay,
  openOverlayWorkspace,
  openOverlayContent,
  closeOverlayForSession,
  closeBrowserOverlayForSession,
  closeOverlay,
  _resetOverlayForTest,
} from '../coordination'
import { getOverlayControlState, useOverlayControl } from '../state'
import { type OverlayContent } from '../types'
import {
  getWorkspaceState,
  canvasTabKey,
  runTabKey,
  WORKFLOW_LIST_TAB_KEY,
  SCHEDULER_LIST_TAB_KEY,
  CANVAS_LIST_TAB_KEY,
  ARTIFACT_TAB_KEY,
} from '../workspace'

beforeEach(() => {
  _resetOverlayForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ======== 来源：coordination.test.ts ========
describe("coordination", () => {
  describe('openBrowser URL 注入链（§7.4：localhost 链接点击 → 浮层 BrowserPane）', () => {
    it('openBrowser 开浮层：isOpen=true + current=browser 载荷（url + 发起会话）', () => {
      openBrowser('http://localhost:1420/', 'sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'browser', payload: { url: 'http://localhost:1420/', sessionId: 'sess-a' } })
    })

    it('已开态再点另一链接 = 单例换内容（isOpen 保持开、载荷替换）', () => {
      openBrowser('http://localhost:1420/', 'sess-a')
      openBrowser('http://127.0.0.1:5173/', 'sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'browser', payload: { url: 'http://127.0.0.1:5173/', sessionId: 'sess-a' } })
    })

    it('url / sessionId 空白 → no-op（原态保持；无效内容不进浮层）', () => {
      openBrowser('http://localhost:1420/', 'sess-a')
      openBrowser('   ', 'sess-a')
      openBrowser('http://localhost:1420/', ' ')
      expect(getOverlayControlState().current).toEqual({ kind: 'browser', payload: { url: 'http://localhost:1420/', sessionId: 'sess-a' } })
    })
  })

  describe('openSchedulerOverlay（[兼容入口] 委托 openOverlayWorkspace：L1=scheduler，固定任务列表 tab）', () => {
    it('开浮层：isOpen=true + current=workspace 载荷（所属会话）+ L1=scheduler', () => {
      openSchedulerOverlay('sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
      expect(getWorkspaceState().l1).toBe('scheduler')
      expect(getWorkspaceState().l2.scheduler.activeKey).toBe(SCHEDULER_LIST_TAB_KEY)
    })

    it('已开态（legacy workflow 载荷）再开 = 单例换内容（isOpen 保持开、载荷替换为 workspace）', () => {
      openOverlay({ kind: 'workflow', payload: { sessionId: 'sess-a', runId: 'wf-1' } })
      openSchedulerOverlay('sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
    })

    it('sessionId 空白 → no-op（原态保持；无效内容不进浮层）', () => {
      openSchedulerOverlay('sess-a')
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      openSchedulerOverlay('   ')
      expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
    })

    it('关浮层复位不变量对 workspace 内容同构：closeOverlay 后 isOpen=false + current=null（S5 反向锚：browser 级联不关 workspace 内容）', () => {
      openSchedulerOverlay('sess-a')
      closeBrowserOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen).toBe(true)
      expect(getOverlayControlState().current?.kind).toBe('workspace')
      closeOverlay()
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })
  })

  describe('openCanvasOverlay（[兼容入口] 委托 openOverlayWorkspace：画布详情 tab 写 workspace；D4 归属会话隔离）', () => {
    it('kind 直达打开：isOpen=true + current=workspace 载荷 + 画布详情 tab 激活', () => {
      openCanvasOverlay('cvs-1', 'sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
      expect(getWorkspaceState().l1).toBe('canvas')
      expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('cvs-1'))
    })

    it('已开态（scheduler 内容）再开 = 单例换内容（isOpen 保持开、载荷同为 workspace 同会话）', () => {
      openSchedulerOverlay('sess-a')
      openCanvasOverlay('cvs-1', 'sess-a')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
      expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('cvs-1'))
    })

    it('canvasId / sessionId 空白 → no-op（原态保持；无效内容不进浮层）', () => {
      openCanvasOverlay('cvs-1', 'sess-a')
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      openCanvasOverlay('   ', 'sess-a')
      openCanvasOverlay('cvs-1', '')
      expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
      expect(getWorkspaceState().l2.canvas.tabs.map((t) => t.key)).toEqual([CANVAS_LIST_TAB_KEY, canvasTabKey('cvs-1')])
    })

    it('会话删除级联（D4）：删归属会话 → 关 workspace 浮层（统一判据 workspace.sessionId）；删其他会话不关；关浮层同步清空 workspace', () => {
      openCanvasOverlay('cvs-1', 'sess-a')
      closeOverlayForSession('sess-b')
      expect(getOverlayControlState().isOpen).toBe(true)
      expect(getOverlayControlState().current?.kind).toBe('workspace')
      closeOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
      expect(getWorkspaceState().sessionId).toBe('')
    })
  })

  describe('closeBrowserOverlayForSession（§7.4 会话删除级联，仅发起会话触发）', () => {
    it('删发起会话 → 关浮层 + 复位（用户可见：浮层立即关闭、无残留内容）', () => {
      openBrowser('http://localhost:1420/', 'sess-a')
      closeBrowserOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })

    it('S5 反向断言：删非发起会话 → 浮层不动（仍开、内容不变）', () => {
      openBrowser('http://localhost:1420/', 'sess-a')
      closeBrowserOverlayForSession('sess-b')
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual({ kind: 'browser', payload: { url: 'http://localhost:1420/', sessionId: 'sess-a' } })
    })

    it('浮层内容是 workflow 时删任何会话都不经本级联关（workflow 走 closeWorkflowOverlay 先例）', () => {
      openOverlay({ kind: 'workflow', payload: { sessionId: 'sess-a', runId: 'wf-1' } })
      closeBrowserOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen).toBe(true)
      expect(getOverlayControlState().current?.kind).toBe('workflow')
    })

    it('浮层已关时调用 = no-op（幂等，不抛错）', () => {
      closeBrowserOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })
  })
});

// ======== 来源：state.test.ts ========
describe("state", () => {
  const WORKFLOW_A: OverlayContent = { kind: 'workflow', payload: { sessionId: 's-1', runId: 'wf-1' } }

  const WORKFLOW_B: OverlayContent = { kind: 'workflow', payload: { sessionId: 's-1', runId: 'wf-2' } }

  const BROWSER: OverlayContent = { kind: 'browser', payload: { url: 'http://127.0.0.1:5173/', sessionId: 's-1' } }

  beforeEach(() => {
    _resetOverlayForTest()
  })

  describe('单例换内容（§6.5/§7.1）', () => {
    it('openOverlay 开浮层：isOpen=true + current=载荷（用户可见：workflow 图浮层打开）', () => {
      openOverlay(WORKFLOW_A)
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual(WORKFLOW_A)
    })

    it('开新内容 = 换内容：不先关后开、isOpen 保持开、current 替换（用户可见：再点另一个 run 直接换图）', () => {
      openOverlay(WORKFLOW_A)
      openOverlay(WORKFLOW_B)
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual(WORKFLOW_B)
    })

    it('跨 kind 换内容（workflow → browser）同为单例换内容语义', () => {
      openOverlay(WORKFLOW_A)
      openOverlay(BROWSER)
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(true)
      expect(state.current).toEqual(BROWSER)
    })
  })

  describe('关浮层复位不变量（isOpen=false ⇔ current=null）', () => {
    it('closeOverlay 后 current 复位 null（用户可见：关闭浮层无残留内容，重开是新内容）', () => {
      openOverlay(WORKFLOW_A)
      closeOverlay()
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(false)
      expect(state.current).toBeNull()
    })

    it('初始态即复位形态（未开过：关态 + 无内容）', () => {
      const state = getOverlayControlState()
      expect(state.isOpen).toBe(false)
      expect(state.current).toBeNull()
    })
  })

  describe('载荷校验边界（无效载荷 no-op，不改开合态）', () => {
    it('workflow 载荷 sessionId/runId 空串 → no-op（原态保持）', () => {
      openOverlay(WORKFLOW_A)
      openOverlay({ kind: 'workflow', payload: { sessionId: '', runId: 'wf-9' } })
      expect(getOverlayControlState().current).toEqual(WORKFLOW_A)
      expect(getOverlayControlState().isOpen).toBe(true)

      closeOverlay()
      openOverlay({ kind: 'workflow', payload: { sessionId: 's-1', runId: '  ' } })
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })

    it('browser 载荷 url 空白串 → no-op（W2 URL 注入链的前置边界）', () => {
      openOverlay({ kind: 'browser', payload: { url: '   ', sessionId: 's-1' } })
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })

    it('browser 载荷 sessionId 空串 → no-op（发起会话是级联/谓词锚，缺则不进浮层）', () => {
      openOverlay({ kind: 'browser', payload: { url: 'http://127.0.0.1:5173/', sessionId: '' } })
      expect(getOverlayControlState().isOpen).toBe(false)
      expect(getOverlayControlState().current).toBeNull()
    })
  })

  describe('单一权威形态（消费方读同一 reactive 单例）', () => {
    it('getOverlayControlState 与 useOverlayControl 读同一对象同一值（无第二权威）', () => {
      openOverlay(WORKFLOW_A)
      const { isOpen, current } = useOverlayControl()
      expect(isOpen.value).toBe(true)
      expect(current.value).toEqual(WORKFLOW_A)
      // 同一权威：视图值与状态对象逐字段同源
      expect(current.value).toBe(getOverlayControlState().current)
    })

    it('useOverlayControl 响应式跟随开合（Host 容器 :open 绑定语义）', () => {
      const { isOpen, current } = useOverlayControl()
      expect(isOpen.value).toBe(false)

      openOverlay(BROWSER)
      expect(isOpen.value).toBe(true)
      expect(current.value).toEqual(BROWSER)

      closeOverlay()
      expect(isOpen.value).toBe(false)
      expect(current.value).toBeNull()
    })
  })
});

// ======== 容器扩展点统一：openOverlayContent / closeOverlayForSession / openOverlayWorkspace 协调函数 ========
describe('openOverlayWorkspace（overlay 重构统一入口：先写 workspace 目标 tab 再开层）', () => {
  it('首次调用：写 workspace（sessionId + 目标 tab）→ openOverlay workspace 载荷（顺序契约：开合置位时 workspace 已就位）', () => {
    openOverlayWorkspace('sess-a', { kind: 'workflow', runId: 'run-1' })
    expect(getOverlayControlState().isOpen).toBe(true)
    expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
    const ws = getWorkspaceState()
    expect(ws.sessionId).toBe('sess-a')
    expect(ws.l1).toBe('workflow')
    expect(ws.l2.workflow.activeKey).toBe(runTabKey('run-1'))
  })

  it('scheduler target：切 L1=scheduler（固定任务列表 tab，无新建 tab）', () => {
    openOverlayWorkspace('sess-a', { kind: 'scheduler' })
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(getWorkspaceState().l2.scheduler.activeKey).toBe(SCHEDULER_LIST_TAB_KEY)
  })

  it('canvas target 带 title：新建画布详情 tab 并激活；缺 title 短 id 占位', () => {
    openOverlayWorkspace('sess-a', { kind: 'canvas', canvasId: 'cvs-1', title: '画布甲' })
    expect(getWorkspaceState().l1).toBe('canvas')
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('cvs-1'))
    openOverlayWorkspace('sess-a', { kind: 'canvas', canvasId: 'cvs-2' })
    const placed = getWorkspaceState().l2.canvas.tabs.find((t) => 'canvasId' in t && t.canvasId === 'cvs-2')
    expect(placed !== undefined && 'title' in placed ? placed.title : '').toBe('cvs-2')
  })

  it('已开态同会话调用：写目标 tab + isOpen 保持开（单例换内容不闪断；L2 各段独立记忆）', () => {
    openOverlayWorkspace('sess-a', { kind: 'scheduler' })
    openOverlayWorkspace('sess-a', { kind: 'workflow', runId: 'run-2' })
    expect(getOverlayControlState().isOpen).toBe(true)
    expect(getWorkspaceState().sessionId).toBe('sess-a')
    expect(getWorkspaceState().l1).toBe('workflow')
    // 切走 scheduler 再切回保留：L2 段 activeKey 独立记忆由 switchL1/switchL2 承载，
    // 此处只锚同会话重建不发生（旧段未被 reset）
    expect(getWorkspaceState().l2.scheduler.activeKey).toBe(SCHEDULER_LIST_TAB_KEY)
  })

  it('跨会话入口：sessionId 变化 → 重建 workspace（旧 tab 集丢弃；closedByUser 打标归 renderer，core 不打标）', () => {
    openOverlayWorkspace('sess-a', { kind: 'workflow', runId: 'run-1' })
    openOverlayWorkspace('sess-b', { kind: 'scheduler' })
    const ws = getWorkspaceState()
    expect(ws.sessionId).toBe('sess-b')
    expect(ws.l2.workflow.tabs.map((t) => t.key)).toEqual([WORKFLOW_LIST_TAB_KEY])
    expect(ws.l1).toBe('scheduler')
    expect(getOverlayControlState().current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-b' } })
  })

  it('sessionId 空白 / workflow 缺 runId / canvas 缺 canvasId → warn + no-op（浮层与 workspace 均不变）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openOverlayWorkspace('sess-a', { kind: 'scheduler' })
    const before = getOverlayControlState().current
    openOverlayWorkspace('   ', { kind: 'scheduler' })
    openOverlayWorkspace('sess-a', { kind: 'workflow', runId: '  ' })
    openOverlayWorkspace('sess-a', { kind: 'canvas', canvasId: '' })
    expect(getOverlayControlState().current).toBe(before)
    expect(warn).toHaveBeenCalledTimes(3)
  })
})

describe('openOverlayContent（容器扩展点统一 §6.4 浮层落点：contentId 全局寻址）', () => {
  it('内置 kind scheduler：走 openOverlayWorkspace（workspace 载荷 + L1=scheduler）', () => {
    openOverlayContent('scheduler', 'sess-a')
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
    expect(getWorkspaceState().l1).toBe('scheduler')
  })

  it('内置 kind 需专属参数（browser/canvas）：warn + no-op（载荷需 url/canvasId，各有专属入口；workflow 凭 runId 出表见下条）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openOverlayContent('browser', 'sess-a')
    openOverlayContent('canvas', 'sess-a')
    // 两次调用全部 no-op（零状态写入）且各出一行带恢复指引的 warning
    expect(getOverlayControlState().isOpen).toBe(false)
    expect(getOverlayControlState().current).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('内置 kind workflow 无 runId：warn + no-op（载荷不完整不进浮层——排除表语义收窄为「无参数不可开」）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openOverlayContent('workflow', 'sess-a')
    expect(getOverlayControlState().isOpen).toBe(false)
    expect(getOverlayControlState().current).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('内置 kind workflow 带 runId（参数化通道）：直写 workspace 实例 tab（骨架由实例页挂载加载，不经注入桥）', () => {
    openOverlayContent('workflow', 'sess-a', { runId: 'run-1' })
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'workspace', payload: { sessionId: 'sess-a' } })
    expect(getWorkspaceState().l1).toBe('workflow')
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('run-1'))
  })

  it('插件声明 id：走 §6.8 插件载体 {kind:"plugin", payload:{contentId, sessionId}}（sessionId 宿主注入）', () => {
    openOverlayContent('my-plugin.panel', 'sess-a')
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-a' } })
  })

  it('已开态（scheduler 内容）再开插件内容 = 单例换内容（isOpen 保持开、载荷替换为 plugin）', () => {
    openOverlayContent('scheduler', 'sess-a')
    openOverlayContent('my-plugin.panel', 'sess-a')
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-a' } })
  })

  it('contentId / sessionId 空白 → no-op（原态保持；openOverlay 载荷校验兜底）', () => {
    openOverlayContent('my-plugin.panel', 'sess-a')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    openOverlayContent('   ', 'sess-a')
    openOverlayContent('my-plugin.panel', ' ')
    expect(getOverlayControlState().current).toEqual({ kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-a' } })
  })
})

describe('closeOverlayForSession（容器扩展点统一 §6.8/§11.1-2：级联判据统一 payload.sessionId，kind 不参与）', () => {
  it('§11.1-2 插件内容：删除归属会话 → 浮层关闭（PB-2 正向断言——级联对插件内容同样生效）', () => {
    openOverlayContent('my-plugin.panel', 'sess-a')
    closeOverlayForSession('sess-a')
    expect(getOverlayControlState().isOpen).toBe(false)
    expect(getOverlayControlState().current).toBeNull()
  })

  it('§11.1-2 插件内容：删除其他会话 → 浮层不关闭（内容原样保留——防过宽清场反向断言）', () => {
    openOverlayContent('my-plugin.panel', 'sess-a')
    closeOverlayForSession('sess-b')
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-a' } })
  })

  it('判据 kind 无关：legacy 载荷（browser/workflow/scheduler/canvas/plugin）按 payload.sessionId、workspace 按 workspace.sessionId，归属会话被删一律关', () => {
    const cases = [
      { kind: 'browser', payload: { url: 'http://localhost:1420/', sessionId: 'sess-a' } },
      { kind: 'workflow', payload: { sessionId: 'sess-a', runId: 'wf-1' } },
      { kind: 'scheduler', payload: { sessionId: 'sess-a' } },
      { kind: 'canvas', payload: { canvasId: 'cvs-1', sessionId: 'sess-a' } },
      { kind: 'plugin', payload: { contentId: 'my-plugin.panel', sessionId: 'sess-a' } },
    ] as const
    for (const content of cases) {
      _resetOverlayForTest()
      openOverlay(content)
      closeOverlayForSession('sess-a')
      expect(getOverlayControlState().isOpen, `kind=${content.kind} 归属会话删除应关浮层`).toBe(false)
      expect(getOverlayControlState().current, `kind=${content.kind} 关浮层应复位载荷`).toBeNull()
    }
    // workspace 载荷：判据 = workspace.sessionId（openOverlayWorkspace 同参写入，payload 仅镜像）
    _resetOverlayForTest()
    openOverlayWorkspace('sess-a', { kind: 'scheduler' })
    closeOverlayForSession('sess-a')
    expect(getOverlayControlState().isOpen, 'workspace 归属会话删除应关浮层').toBe(false)
    expect(getOverlayControlState().current).toBeNull()
  })

  it('per-kind 级联函数保留（专属 hook 入口）：行为 = 统一判据的 kind 收窄子集（canvas 级联随 closeCanvasOverlayForSession 删除并入统一函数）', () => {
    openOverlayContent('my-plugin.panel', 'sess-a')
    // browser 专属 hook 对 plugin 内容不动作（kind 收窄——plugin 内容的级联走统一函数）
    closeBrowserOverlayForSession('sess-a')
    expect(getOverlayControlState().isOpen).toBe(true)
    closeOverlayForSession('sess-a')
    expect(getOverlayControlState().isOpen).toBe(false)
  })
})

describe('openArtifactOverlay（评审台浮层唯一入口）', () => {
  it('有效 ArtifactKey：切 L1=artifact + 固定 tab 激活 + 浮层载荷 mirror', () => {
    openArtifactOverlay({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
    const state = getOverlayControlState()
    expect(state.isOpen).toBe(true)
    expect(state.current).toEqual({ kind: 'artifact', payload: { sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' } })
    const ws = getWorkspaceState()
    expect(ws.l1).toBe('artifact')
    expect(ws.l2.artifact.activeKey).toBe(ARTIFACT_TAB_KEY)
    expect(ws.artifactKey).toEqual({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
  })

  it('显式 sessionId 覆盖 owner：跨会话调用重置 workspace 归属', () => {
    openOverlayWorkspace('sess-a', { kind: 'scheduler' })
    openArtifactOverlay({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' }, 'sess-b')
    const ws = getWorkspaceState()
    expect(ws.sessionId).toBe('sess-b')
    expect(ws.artifactKey).toEqual({ sessionId: 'sess-b', providerId: 'file', artifactId: 'art-1' })
    expect(getWorkspaceState().l1).toBe('artifact')
  })

  it('无效载荷（空 sessionId / 空 artifactId）no-op 并 warn', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openArtifactOverlay({ sessionId: '  ', providerId: 'file', artifactId: 'art-1' })
    openArtifactOverlay({ sessionId: 'sess-a', providerId: 'file', artifactId: ' ' })
    expect(getOverlayControlState().isOpen).toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
  })
})
