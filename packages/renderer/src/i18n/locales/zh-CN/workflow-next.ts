/**
 * workflow-next overlay 自有文案（B5 G5-4）。
 *
 * 命名空间形态：本模块 default export 只含 workflowNext 子树，由 aggregator
 * （locales/zh-CN.ts）展开并入 panel 命名空间——运行时 key = panel.workflowNext.*。
 * 落本壳而非 @taiji/ui locale：消费方是 renderer 组件（workflow-next overlay 组件族），
 * 无 ui 组件消费。en-US/workflow-next.ts 必须键集合完全一致（守卫 =
 * .githooks/check_i18n_locale_sync.py + __tests__/i18n/locale-sync-check.test.ts）。
 */
export default {
  workflowNext: {
    /** 列表空态 */
    listEmpty: '暂无工作流运行',
    /** 列表加载失败 */
    listError: '工作流列表加载失败',
    /** 失败重试按钮 */
    retry: '重试',
    /** 行内步骤计数 */
    stepsCount: '{n} 步',
    /** run 状态词（StatusPill 文案；词表 = RUN_STATUSES 五值） */
    status: {
      running: '运行中',
      interrupted: '已中断',
      completed: '已完成',
      failed: '已失败',
      cancelled: '已取消',
    },
    /** 详情返回列表按钮 aria-label */
    backToList: '返回列表',
    /** owner 活性事实行标签 */
    ownerAliveLabel: 'owner 活性',
    /** owner 活性三态（true / false / 'unknown'；unknown = 无法证明已退出，fail-closed） */
    ownerAlive: {
      true: '存活',
      false: '已退出',
      unknown: '未知',
    },
    /** ownerAlive unknown 显式标注（操作将被 owner_unknown 拒绝的原因说明） */
    ownerAliveUnknownHint: 'owner 活性未知（无法证明已退出），变更操作将被拒绝',
    /** 中断原因事实行标签 */
    interruptedReasonLabel: '中断原因',
    /** 中断原因稳定 token 文案（词表 = INTERRUPT_REASONS 四值） */
    reason: {
      user_stop: '用户停止',
      shutdown: '宿主关闭',
      tree: '会话树收拢',
      owner_process_exited: 'owner 进程已退出',
    },
    /** 详情视图切换 aria-label（蓝图拓扑默认 dag，无拓扑回 list） */
    viewModeAria: '步骤视图切换',

    /** 视图分段选项 */
    viewDag: 'DAG',
    viewList: '列表',

    /** DAG 画布缩放（fit-width 基线 + 滚轮/按钮） */
    dagZoomIn: '放大',
    dagZoomOut: '缩小',
    dagFit: '适应窗口',
    dagBackToFit: '回到全景',
    dagZoomHint: '滚轮缩放 · 拖拽平移',

    /** DAG 调用点卡与执行段文案 */
    dagCallPointPlaceholder: '未触发 · 0 实例',
    dagCallPointUntriggered: '未触发',
    dagCallPointInstances: '{n} 实例',
    dagCallPointFailed: '{n} 失败',
    dagClusterStageSub: '执行段 {order} · {count} 调用点',
    dagClusterStageScript: '执行段 {order} · 纯脚本',
    dagDefaultPhase: '默认阶段',
    dagNoCallPoints: '本 run 的脚本没有静态调用点',
    dagNoCallPointsHint: '纯门禁脚本无 agent/effect 调用，无可绘制拓扑',
    /** 操作按钮文案（词表 = WORKFLOW_RUN_ACTIONS 四值） */
    op: {
      stop: '停止',
      discard: '废弃',
      resume: '续跑',
      setModel: '改模型',
    },
    /** 操作失败 inline 留痕 */
    opFailed: '操作失败：{error}',
    /** run 级模型控件 aria-label */
    modelControlAria: '切换运行模型与思考等级',
    /** 用户覆盖模型 badge */
    overrideBadge: '用户覆盖中',
    /** 思考等级缺省且模型目录未知时的显示文案 */
    thinkingDefault: '默认',
    /** step kind 徽标（词表 = STEP_KINDS 两值） */
    kind: {
      agent: '子代理',
      effect: '副作用',
    },
    /** 运行详情 DAG 容器 aria-label */
    detailDagAria: '工作流运行 DAG 图',
    /** 半屏对话流等待 subagent 绑定文案 */
    conversationWaiting: '等待子代理会话绑定',
    /** 半屏对话流加载失败文案 */
    conversationLoadFailed: '对话流加载失败',
    /** 半屏对话流关闭钮 aria-label */
    conversationClose: '关闭对话流',
    /** 步骤状态词（词表 = STEP_STATUSES 五值） */
    stepStatus: {
      running: '运行中',
      interrupted: '已中断',
      done: '已完成',
      failed: '已失败',
      cancelled: '已取消',
    },
    /** 步骤空态 */
    emptySteps: '暂无步骤',
    /** run 结果区标签 */
    resultLabel: '运行结果',
    /** 结果溢出指针文案 */
    resultSpillNote: '结果已无损外置，结果文件位于 {ref}',
    /** 「改模型」双下拉浮卡 */
    setModelDialog: {
      title: '切换模型与思考等级',
      currentModel: '当前生效模型',
      noModel: '未指定',
      modelLabel: '模型',
      levelLabel: '思考等级',
      modelPlaceholder: '选择模型',
      searchPlaceholder: '搜索 provider/modelId',
      levelDefault: '默认',
      levelDefaultOption: '默认（跟随模型最高可用档）',
      levelUnsupported: '该模型不支持',
      levelResetWarn: '新模型不支持「{level}」思考等级，已自动切回默认',
      modelEmpty: '无匹配模型',
      hintUnchanged: '尚未改动选择',
      hintChanged: '确认后立即生效',
      cancel: '取消',
      confirm: '确认修改',
      confirming: '正在修改...',
    },
  },
}
