/**
 * workflow-viz overlay / DAG 画布 / Gantt 的用户文案（workflow-visualization U4）。
 *
 * 命名空间形态：本模块 default export 只含 workflowViz 子树，由 aggregator
 * （locales/zh-CN.ts）展开并入 panel 命名空间（`panel: { ...panel, ...tray,
 * ...workflowViz }`）——运行时 key 前缀 = `panel.workflowViz.*`。en-US/workflow-viz.ts
 * 必须键集合完全一致（检查 = .githooks/check_i18n_locale_sync.py +
 * __tests__/i18n/locale-sync-check.test.ts）。
 *
 * 文案单源注记：interrupted 态「已中断（可续跑）」复用 `panel.tray.workflowInterrupted`
 * （state-tone-lock 登记词源，不另立副本）；终态四值文案 = shared
 * WORKFLOW_RUN_OUTCOME_LABELS 单源（成功/失败/已取消/已超时），本模块只补 running
 * 与 done+outcome 缺省两个派生视图词。
 */
export default {
  workflowViz: {
    // overlay 壳
    overlayTitle: '工作流实况',
    overlayClose: '关闭',
    // 插件内容浮层 aria-label（§6.8 插件载体——声明 title 待注册表接线后透传，现行通用词）
    overlayPluginTitle: '插件面板',
    overlayTabRuns: '运行',
    overlayTabScheduler: '定时任务',
    overlayTabCanvas: '画布',
    runStatusRunning: '运行中',
    runStatusDone: '已完成',
    // agent 抽屉（[2026-10-19] demo 形态：trace 行 → 右侧多 tab 抽屉）
    agentDrawerCollapse: '收起抽屉',
    /** 抽屉头部脚本名悬停浮层标题（短 scriptName → 脚本绝对路径 + 复制） */
    agentDrawerScriptPath: '脚本路径',
    /** 抽屉 tab agent 名悬停浮层标题（短名 → 完整 agent 引用 + 复制） */
    agentDrawerAgentRef: 'agent 引用',
    workflowNotFound: '未找到工作流运行「{name}」（可能已被清理）',
    // 成员行不可打开的点击反馈（原静默 no-op——点击链归因缺口修复配套）
    agentCallPendingHint: '该步骤尚未开始，暂无对话可看',
    agentCallNoSessionHint: '该成员暂无可查看的对话记录',
    // DAG 画布
    dagCanvasLabel: '工作流结构图（DAG）',
    dagZoomHint: '滚轮缩放 · 拖拽平移',
    dagBackToFit: '回到全景',
    dagLoading: '解析 workflow 结构…',
    dagRetryParse: '重试解析',
    dagErrorParseFailed: 'DAG 解析失败，已切换为列表视图',
    dagErrorUnsupported: '脚本不满足 workflow 封闭方言，无法解析结构图',
    unsupportedFindingsTitle: '方言检查结果（按规则修改脚本后可解析）',
    dagErrorNoScriptSource: '该 run 由旧格式创建，无脚本蓝图可解析',
    dagErrorRecordNotFound: '该 run 无运行记录（可能已被清理）',
    dagErrorPathRejected: '运行记录路径不可访问',
    dagErrorChannel: '获取 workflow 结构失败',
    noAgentCalls: '本脚本无 agent 调用点',
    noAgentCallsHint: '脚本仅包含脚本步骤，没有可展示的调用点',
    nodeRenderFailed: '节点渲染失败',
    legendStopTitle: '停止叠加：run 停止后在途实例行不再呈运行色——已中断/已取消呈中性灰，失败/超时呈失败红',
    // 调用点卡片（方案 C 三层结构：调用点卡片中性，状态归实例行）
    callPointKind: '调用点',
    callPointUntriggered: '未触发',
    callPointInstances: '{n} 实例',
    callPointFailed: '{n} 失败',
    callPointPlaceholder: '未触发 · 0 实例',
    callPointAgentRef: '模板',
    // 双层画布（branch-host-projection B12）
    skeletonUnavailable: '骨架不可用',
    cycleLane: 'Cycle {n}',
    tokensUnit: 'tokens {n}',
    tokensTotal: '整 Run tokens',
    instanceCount: '{n} 实例',
    fanoutConcurrency: '并行 ×{n}',
    unattributedGroupTitle: '未归属实例（{n}）',
    unattributedReason: '静态骨架无法唯一对应',
    canvasEmpty: '本脚本无静态阶段与运行实例',
    // 未匹配实例分组（D2⑥：零命中/歧义实例不静默丢弃，画布下方指定分组展示）
    unmatchedGroupTitle: '未匹配实例',
    unmatchedPhaseUnknown: '未归属 phase',
    unmatchedAmbiguous: '歧义（命中 {n} 个调用点）',
    unmatchedZeroHit: '未命中任何调用点',
    // Gantt
    ganttEmpty: '暂无时间线数据',
    ganttBackoffTitle: '退避重试等待 {ms}ms',
    ganttAttempt: '第 {n} 次尝试',
    ganttStateRunning: '进行中',
    ganttStateDone: '完成',
    ganttStateFailed: '失败',
    ganttStateCancelled: '已取消',
    // ── 实况面板（workflow-visualization U5：多级 tab / trace 表 / 事件流 / Gantt 子页）──
    subpage_trace: '实例',
    subpage_events: '事件流',
    subpage_gantt: '时间线',
    traceColAgent: 'Agent',
    traceColPhase: 'Phase',
    traceColAttempt: '尝试',
    traceColStatus: '状态',
    traceColStarted: '开始',
    traceColDuration: '耗时',
    traceColTokens: 'Token',
    traceColResult: '结果',
    traceEmpty: '本 run 暂无 agent 调用',
    statusRetrying: '重试中',
    statusSkipped: '已跳过',
    chipRunning: '进行中',
    chipSettled: '已收束',
    statusDone: '完成',
    statusFailed: '失败',
    statusCancelled: '已取消',
    attemptLabel: '尝试',
    eventsEmpty: '暂无事件记录',
    eventsNotFound: '该 run 无事件流记录',
    eventsNotFoundHint: '旧格式 run 或记录已被清理，无法查看事件流',
    eventsLoadFailed: '事件流加载失败',
    eventsOversize: '事件流过大，暂不可用',
    eventsOversizeHint: '该 run 的记录文件超出读取上限（32MB），事件流无法展示；run 本身不受影响',
    retry: '重试',
    agentTabWaiting: '等待执行数据（成员记录尚未建立）…',
    truncatedHint: '字段已截断（单字段 2KB 上限）：{fields}。截断内容仅供展示，全文查看经 run 关联持久化文件',
    ganttUnavailable: '时间线视图暂不可用，以下为分段统计',
    ganttAttemptSegments: '执行分段数',
    ganttPhaseBands: 'Phase 色带段数',
    ganttPhaseTurns: 'Phase 轮次',
    scriptOnly: '纯脚本',
    scriptOnlyHint: '该 phase 全程无 agent 调用（脚本执行段）',
    clusterStageSub: '执行段 {order} · {count} 调用点',
    clusterStageScript: '执行段 {order} · 纯脚本',
    phaseSettled: '已收束',
    turnCount: '{count} 轮',
    phaseEventsTitle: '本 phase 事件',
    phaseEventsUnavailable: '事件流不可用（可在「事件流」子页重试加载）',
    phaseEventsEmpty: '本 phase 暂无归属事件',
  },
}
