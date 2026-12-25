/**
 * overlay workspace（会话工作区）状态机单测 —— overlay 重构（两层 tab 信息架构）core 单一权威。
 *
 * 用例口径 = 文件头注契约：L1 三段切换、L2 固定列表 tab + 可关闭实例/详情 tab、关闭回退
 * （左邻→右邻→固定列表）、固定 tab 逻辑拒绝、同名消歧标题、run 过期清理（tab + per-run
 * 状态）、跨会话重建（旧 tab 集丢弃）、画布 tab 幂等 + 标题占位后补名、per-run 右栏
 * tab 集 / 单飞锁、reset 清空。
 *
 * 运行：cd packages/core && npx vitest run src/domain/overlay/__tests__/workspace.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  getWorkspaceState,
  resetWorkspace,
  switchL1,
  switchL2,
  openRunTab,
  closeTab,
  removeRunTab,
  openCanvasTab,
  closeCanvasTab,
  syncCanvasTabTitles,
  setDetailMode,
  setDetailTab,
  openAgentTab,
  closeAgentTab,
  toggleAgentPanel,
  beginModelSwitch,
  endModelSwitch,
  beginThinkingSwitch,
  endThinkingSwitch,
  activeRunIdOf,
  activeCanvasIdOf,
  runTabKey,
  canvasTabKey,
  openArtifactTab,
  activeArtifactKeyOf,
  ARTIFACT_TAB_KEY,
  isCanvasDetailTab,
  WORKFLOW_LIST_TAB_KEY,
  SCHEDULER_LIST_TAB_KEY,
  CANVAS_LIST_TAB_KEY,
  resolveRunTabTitle,
  type OverlayWorkspaceState,
} from '../workspace'

beforeEach(() => {
  resetWorkspace('')
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 断言便捷：取当前 workflow L2 段的 tab key 序 */
function workflowKeys(): string[] {
  return getWorkspaceState().l2.workflow.tabs.map((t) => t.key)
}

describe('workspace 初始态与 reset（关浮层卸载清空语义）', () => {
  it('初始态：sessionId 空、l1=workflow、三段 L2 各持固定列表 tab 且激活固定 tab、detailMode=dag、detailTab=trace、per-run 状态空', () => {
    const ws = getWorkspaceState()
    expect(ws.sessionId).toBe('')
    expect(ws.l1).toBe('workflow')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    expect(getWorkspaceState().l2.scheduler.tabs.map((t) => t.key)).toEqual([SCHEDULER_LIST_TAB_KEY])
    expect(getWorkspaceState().l2.scheduler.activeKey).toBe(SCHEDULER_LIST_TAB_KEY)
    expect(getWorkspaceState().l2.canvas.tabs.map((t) => t.key)).toEqual([CANVAS_LIST_TAB_KEY])
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(CANVAS_LIST_TAB_KEY)
    expect(ws.detailMode).toBe('dag')
    expect(ws.detailTab).toBe('trace')
    expect(ws.agentByRun).toEqual({})
    expect(ws.modelSwitchingByRun).toEqual({})
    expect(ws.thinkingSwitchingByRun).toEqual({})
  })

  it('resetWorkspace(newSid)：按新会话重建（tab 集/per-run 状态/detail 态全部回到初始，sessionId 换新）', () => {
    openRunTab('r1')
    openRunTab('r2')
    openAgentTab('r1', 'a1')
    beginModelSwitch('r1')
    setDetailMode('detail')
    setDetailTab('timeline')
    resetWorkspace('sess-b')
    const ws = getWorkspaceState()
    expect(ws.sessionId).toBe('sess-b')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY])
    expect(ws.l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    expect(ws.agentByRun).toEqual({})
    expect(ws.modelSwitchingByRun).toEqual({})
    expect(ws.detailMode).toBe('dag')
    expect(ws.detailTab).toBe('trace')
  })

  it('reset 保持单例对象身份稳定（消费方持引用不失效）', () => {
    const ref: OverlayWorkspaceState = getWorkspaceState()
    openRunTab('r1')
    resetWorkspace('sess-c')
    expect(getWorkspaceState()).toBe(ref)
    expect(ref.sessionId).toBe('sess-c')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY])
  })
})

describe('switchL1 / switchL2（L1 三段与 L2 二级 tab）', () => {
  it('switchL1 三段可互切，各段 L2 独立记忆（切走再切回保留 activeKey）', () => {
    openRunTab('r1')
    switchL1('scheduler')
    expect(getWorkspaceState().l1).toBe('scheduler')
    switchL1('canvas')
    expect(getWorkspaceState().l1).toBe('canvas')
    switchL1('workflow')
    expect(getWorkspaceState().l1).toBe('workflow')
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
  })

  it('switchL2：激活当前 L1 段内已知 tab；未知 tab 位 no-op（不产生幽灵激活）', () => {
    openRunTab('r1')
    switchL2(WORKFLOW_LIST_TAB_KEY)
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    switchL2('run:ghost')
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    switchL2(runTabKey('r1'))
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
  })
})

describe('openRunTab / closeTab（workflow 实例 tab 与关闭回退）', () => {
  it('openRunTab：新建 run tab 并激活；同 runId 幂等（已存在仅激活，不产生重复 tab）', () => {
    openRunTab('r1')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
    expect(getWorkspaceState().l1).toBe('workflow')
    openRunTab('r1')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1')])
    openRunTab('r2')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1'), runTabKey('r2')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r2'))
  })

  it('openRunTab 空 runId：no-op（防御，不产生空 tab、不切 L1）', () => {
    openRunTab('r1')
    switchL1('scheduler')
    openRunTab('   ')
    expect(getWorkspaceState().l1).toBe('scheduler')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1')])
  })

  it('关闭激活 tab 落左邻（回退规则第一优先）；关闭非激活 tab 激活不变', () => {
    openRunTab('r1')
    openRunTab('r2')
    openRunTab('r3')
    // 关非激活（r1）——激活仍是 r3
    closeTab(runTabKey('r1'))
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r2'), runTabKey('r3')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r3'))
    // 关激活（r3）→ 左邻 r2
    closeTab(runTabKey('r3'))
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r2'))
    // 关激活（r2）→ 左邻是固定列表 tab
    closeTab(runTabKey('r2'))
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
  })

  it('固定列表 tab 逻辑拒绝关闭（warn + no-op，用户可见：固定 tab 无关闭钮，程序误调不破段）', () => {
    const warn = viSpyWarn()
    openRunTab('r1')
    closeTab(WORKFLOW_LIST_TAB_KEY)
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('关闭不存在的 tab：no-op（无 warn——过期竞态下重复清理合法）', () => {
    const warn = viSpyWarn()
    closeTab('run:ghost')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('removeRunTab（run 过期清理：tab + per-run 状态一并清）', () => {
  it('移除激活 run tab → tab 删除 + 回退左邻；agentByRun/单飞锁同步清除', () => {
    openRunTab('r1')
    openRunTab('r2')
    openAgentTab('r2', 'a1')
    beginModelSwitch('r2')
    beginThinkingSwitch('r2')
    removeRunTab('r2')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r1')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
    expect(getWorkspaceState().agentByRun['r2']).toBeUndefined()
    expect(getWorkspaceState().modelSwitchingByRun['r2']).toBeUndefined()
    expect(getWorkspaceState().thinkingSwitchingByRun['r2']).toBeUndefined()
    // 其它 run 的 per-run 状态不受牵连
    openAgentTab('r1', 'a0')
    beginModelSwitch('r1')
    removeRunTab('ghost')
    expect(getWorkspaceState().agentByRun['r1']).toBeDefined()
    expect(getWorkspaceState().modelSwitchingByRun['r1']).toBe(true)
  })

  it('移除非激活 run tab：激活不变；run 不在 tab 集：整体 no-op', () => {
    openRunTab('r1')
    openRunTab('r2')
    removeRunTab('r1')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r2')])
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r2'))
    removeRunTab('ghost')
    expect(workflowKeys()).toEqual([WORKFLOW_LIST_TAB_KEY, runTabKey('r2')])
  })
})

describe('openCanvasTab / closeCanvasTab（画布详情 tab：幂等 + 标题占位后补名）', () => {
  it('openCanvasTab：新建激活；无 title 用短 id 占位；同 canvasId 幂等（已存在仅激活）', () => {
    openCanvasTab('c1abcdef-remainder')
    expect(getWorkspaceState().l1).toBe('canvas')
    expect(getWorkspaceState().l2.canvas.tabs).toEqual([
      { key: CANVAS_LIST_TAB_KEY },
      { key: canvasTabKey('c1abcdef-remainder'), canvasId: 'c1abcdef-remainder', title: 'c1abcdef' },
    ])
    openCanvasTab('c1abcdef-remainder')
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('c1abcdef-remainder'))
  })

  it('openCanvasTab 带 title：新 tab 用实名；已有占位 tab 补名（幂等调用的回补通道）；无 title 不覆盖已有名', () => {
    openCanvasTab('c1')
    openCanvasTab('c1', '需求论证')
    const tabs = getWorkspaceState().l2.canvas.tabs
    expect(tabs).toEqual([
      { key: CANVAS_LIST_TAB_KEY },
      { key: canvasTabKey('c1'), canvasId: 'c1', title: '需求论证' },
    ])
    openCanvasTab('c1')
    const reopened = getWorkspaceState().l2.canvas.tabs[1]
    expect(isCanvasDetailTab(reopened) ? reopened.title : '').toBe('需求论证')
  })

  it('closeCanvasTab：激活画布 tab 关闭 → 回退左邻（可为固定列表 tab）；非激活关闭激活不变；固定列表 tab 键经命名空间化结构性不可达（按不存在 canvasId no-op）', () => {
    const warn = viSpyWarn()
    openCanvasTab('c1')
    openCanvasTab('c2')
    closeCanvasTab('c2')
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('c1'))
    closeCanvasTab('c1')
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(CANVAS_LIST_TAB_KEY)
    // 'cv:list' 不是合法 canvasId（经 canvasTabKey 变为 canvas:cv:list，段内无此 tab）→ no-op 无 warn
    closeCanvasTab(CANVAS_LIST_TAB_KEY)
    expect(warn).not.toHaveBeenCalled()
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(1)
  })

  it('closeTab 对固定列表 tab（原始键通道）：warn + no-op（固定 tab 逻辑拒绝的统一拦截点）', () => {
    const warn = viSpyWarn()
    switchL1('canvas')
    openCanvasTab('c1')
    closeTab(CANVAS_LIST_TAB_KEY)
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('c1'))
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('空 canvasId：no-op（不切 L1 不产 tab）', () => {
    openCanvasTab('c1')
    switchL1('workflow')
    openCanvasTab('  ')
    expect(getWorkspaceState().l1).toBe('workflow')
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
  })
})

describe('syncCanvasTabTitles（画布 tab 批量补名：列表到达通道，不动 L1/activeKey）', () => {
  it('打开带 title 落标题；列表到达回补占位 tab 实名；同名不重写；空 title 不覆盖已有名', () => {
    openCanvasTab('c1', '画布一')
    openCanvasTab('c2') // 无 title → 短 id 占位
    syncCanvasTabTitles([
      { canvasId: 'c1', title: '画布一' }, // 与现值同 → 不重写（引用内值不变）
      { canvasId: 'c2', title: '需求论证' }, // 占位 → 补实名
      { canvasId: 'c3', title: '不在集内' }, // tab 不在集 → no-op（不新建）
    ])
    const titles = getWorkspaceState().l2.canvas.tabs.map((t) => (isCanvasDetailTab(t) ? t.title : t.key))
    expect(titles).toEqual([CANVAS_LIST_TAB_KEY, '画布一', '需求论证'])
  })

  it('补名不改 L1 与 activeKey（openCanvasTab 会切 L1/激活抢焦点，补名通道不得）', () => {
    openCanvasTab('c1')
    openCanvasTab('c2')
    switchL1('workflow')
    openRunTab('r1')
    syncCanvasTabTitles([{ canvasId: 'c1', title: '画布一' }])
    expect(getWorkspaceState().l1).toBe('workflow')
    expect(getWorkspaceState().l2.workflow.activeKey).toBe(runTabKey('r1'))
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('c2')) // canvas 段激活也不动
    const patched = getWorkspaceState().l2.canvas.tabs[1]
    expect(isCanvasDetailTab(patched) ? patched.title : '').toBe('画布一')
  })

  it('空清单 / 跨会话清单（tab 不在集）/ 清空态：结构性 no-op', () => {
    openCanvasTab('c1')
    syncCanvasTabTitles([])
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
    // 跨会话重建（旧 tab 集丢弃）后收到旧会话清单 → 无命中 tab，不新建不报错
    resetWorkspace('sess-b')
    syncCanvasTabTitles([{ canvasId: 'c1', title: '旧会话画布' }])
    expect(getWorkspaceState().l2.canvas.tabs).toEqual([{ key: CANVAS_LIST_TAB_KEY }])
  })
})

describe('派生读取（activeRunIdOf / activeCanvasIdOf：消费者单源取激活 id）', () => {
  it('activeRunIdOf：l1=workflow 且激活 L2 为 run 实例 tab 时返回 runId；激活固定列表 tab 返回 null；其它 L1 返回 null', () => {
    openRunTab('r1')
    expect(activeRunIdOf(getWorkspaceState())).toBe('r1')
    switchL2(WORKFLOW_LIST_TAB_KEY)
    expect(activeRunIdOf(getWorkspaceState())).toBeNull()
    switchL1('canvas')
    expect(activeRunIdOf(getWorkspaceState())).toBeNull()
  })

  it('activeCanvasIdOf：l1=canvas 且激活画布详情 tab 时返回 canvasId；激活列表 tab / 其它 L1 返回 null', () => {
    openCanvasTab('c1')
    expect(activeCanvasIdOf(getWorkspaceState())).toBe('c1')
    switchL2(CANVAS_LIST_TAB_KEY)
    expect(activeCanvasIdOf(getWorkspaceState())).toBeNull()
    switchL1('scheduler')
    expect(activeCanvasIdOf(getWorkspaceState())).toBeNull()
  })
})

describe('setDetailMode / setDetailTab（运行明细按需视图）', () => {
  it('明细模式与子 tab 独立设置（页头开关 + 明细子 tab）', () => {
    setDetailMode('detail')
    setDetailTab('events')
    expect(getWorkspaceState().detailMode).toBe('detail')
    expect(getWorkspaceState().detailTab).toBe('events')
    setDetailMode('dag')
    expect(getWorkspaceState().detailMode).toBe('dag')
    expect(getWorkspaceState().detailTab).toBe('events')
  })
})

describe('per-run 右栏（agentByRun）：tab 集 / 激活 / 开合 per-run 隔离', () => {
  it('openAgentTab：新建激活并展开；重复打开仅激活；两 run 状态互不串', () => {
    openAgentTab('r1', 'a1')
    openAgentTab('r1', 'a2')
    openAgentTab('r2', 'b1')
    expect(getWorkspaceState().agentByRun['r1']).toEqual({ tabs: ['a1', 'a2'], activeId: 'a2', open: true })
    expect(getWorkspaceState().agentByRun['r2']).toEqual({ tabs: ['b1'], activeId: 'b1', open: true })
    openAgentTab('r1', 'a1')
    expect(getWorkspaceState().agentByRun['r1']).toEqual({ tabs: ['a1', 'a2'], activeId: 'a1', open: true })
  })

  it('closeAgentTab 关激活：左邻→右邻→收起（收起不清 tab 集）；关非激活激活不变；关最后一张收起且清激活', () => {
    openAgentTab('r1', 'a1')
    openAgentTab('r1', 'a2')
    openAgentTab('r1', 'a3')
    // 关非激活
    closeAgentTab('r1', 'a1')
    expect(getWorkspaceState().agentByRun['r1']).toEqual({ tabs: ['a2', 'a3'], activeId: 'a3', open: true })
    // 关激活 a3 → 左邻 a2
    closeAgentTab('r1', 'a3')
    expect(getWorkspaceState().agentByRun['r1'].activeId).toBe('a2')
    // 关激活 a2（左邻空）→ 右邻 a3 已不存在 → 收起，tab 集已空、activeId 清空
    closeAgentTab('r1', 'a2')
    expect(getWorkspaceState().agentByRun['r1']).toEqual({ tabs: [], activeId: null, open: false })
  })

  it('收起不清 tab 集：toggle 收起后再展开，tab 集与激活保留（B8 再点恢复语义）', () => {
    openAgentTab('r1', 'a1')
    toggleAgentPanel('r1')
    expect(getWorkspaceState().agentByRun['r1'].open).toBe(false)
    expect(getWorkspaceState().agentByRun['r1'].tabs).toEqual(['a1'])
    expect(getWorkspaceState().agentByRun['r1'].activeId).toBe('a1')
    toggleAgentPanel('r1')
    expect(getWorkspaceState().agentByRun['r1'].open).toBe(true)
    expect(getWorkspaceState().agentByRun['r1'].activeId).toBe('a1')
  })

  it('closeAgentTab 对无右栏状态 run：no-op（防御）；toggleAgentPanel 对无右栏状态 run：展开空右栏（用户可直接展开右栏看占位）', () => {
    closeAgentTab('ghost', 'a1')
    expect(getWorkspaceState().agentByRun['ghost']).toBeUndefined()
    toggleAgentPanel('ghost')
    expect(getWorkspaceState().agentByRun['ghost']).toEqual({ tabs: [], activeId: null, open: true })
  })
})

describe('per-run 单飞锁（modelSwitchingByRun / thinkingSwitchingByRun）', () => {
  it('begin 幂等置位；end 解除；两锁按 run 隔离', () => {
    beginModelSwitch('r1')
    beginModelSwitch('r1')
    expect(getWorkspaceState().modelSwitchingByRun['r1']).toBe(true)
    beginThinkingSwitch('r1')
    expect(getWorkspaceState().thinkingSwitchingByRun['r1']).toBe(true)
    expect(getWorkspaceState().modelSwitchingByRun['r2']).toBeUndefined()
    endModelSwitch('r1')
    endThinkingSwitch('r1')
    expect(getWorkspaceState().modelSwitchingByRun['r1']).toBe(false)
    expect(getWorkspaceState().thinkingSwitchingByRun['r1']).toBe(false)
  })

  it('空 runId：no-op（防御）', () => {
    beginModelSwitch('  ')
    beginThinkingSwitch('  ')
    expect(getWorkspaceState().modelSwitchingByRun['']).toBeUndefined()
    expect(getWorkspaceState().thinkingSwitchingByRun['']).toBeUndefined()
  })
})

describe('resolveRunTabTitle（同名消歧：scriptName · slug，slug 同追加短 runId）', () => {
  it('无 slug = scriptName；有 slug = scriptName · slug', () => {
    expect(resolveRunTabTitle({ scriptName: '构建', slug: 'prod', runId: 'r1' })).toBe('构建 · prod')
    expect(resolveRunTabTitle({ scriptName: '构建', runId: 'r1' })).toBe('构建')
  })

  it('同名同 slug（极端重名）追加短 runId；不同名同 slug 不消歧', () => {
    const siblings = [
      { scriptName: '构建', slug: 'prod', runId: '11111111-aaaa' },
      { scriptName: '测试', slug: 'prod', runId: '22222222-bbbb' },
    ]
    expect(resolveRunTabTitle({ scriptName: '构建', slug: 'prod', runId: '33333333-cccc' }, siblings)).toBe(
      '构建 · prod · 33333333',
    )
    expect(resolveRunTabTitle({ scriptName: '部署', slug: 'prod', runId: '44444444-dddd' }, siblings)).toBe('部署 · prod')
    // 自身不出现在 siblings 判定（同 runId 的兄弟记录不算重名）
    expect(resolveRunTabTitle({ scriptName: '构建', slug: 'prod', runId: '11111111-aaaa' }, siblings)).toBe('构建 · prod')
  })

  it('scriptName 空白兜底短 runId（防空白标题）；slug 空白按无 slug 处理', () => {
    expect(resolveRunTabTitle({ scriptName: '  ', slug: 'prod', runId: '99999999-zzzz' })).toBe('99999999')
    expect(resolveRunTabTitle({ scriptName: '构建', slug: '  ', runId: 'r1' })).toBe('构建')
  })
})

// ── 测试内工具（避免每用例重复 vi.spyOn 模板）──
function viSpyWarn() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {})
}

describe('artifact 评审台 L1（openArtifactTab / activeArtifactKeyOf）', () => {
  it('有效 key：切 L1=artifact + 固定 tab 激活 + 记录 artifactKey', () => {
    openArtifactTab({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
    const ws = getWorkspaceState()
    expect(ws.l1).toBe('artifact')
    expect(ws.l2.artifact.activeKey).toBe(ARTIFACT_TAB_KEY)
    expect(activeArtifactKeyOf(ws)).toEqual({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
  })

  it('空白字段 no-op；l1 非 artifact 时 activeArtifactKeyOf 返回 null', () => {
    openArtifactTab({ sessionId: ' ', providerId: 'file', artifactId: 'art-1' })
    openArtifactTab({ sessionId: 'sess-a', providerId: 'file', artifactId: '' })
    expect(getWorkspaceState().l1).toBe('workflow')
    openArtifactTab({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
    const ws = getWorkspaceState()
    expect(activeArtifactKeyOf({ ...ws, l1: 'workflow' })).toBeNull()
  })

  it('reset 清空 artifact 段与 artifactKey（保留固定 tab）', () => {
    openArtifactTab({ sessionId: 'sess-a', providerId: 'file', artifactId: 'art-1' })
    resetWorkspace('')
    const ws = getWorkspaceState()
    expect(ws.l1).toBe('workflow')
    expect(ws.artifactKey).toBeNull()
    expect(ws.l2.artifact.tabs.map((t) => t.key)).toEqual([ARTIFACT_TAB_KEY])
  })
})
