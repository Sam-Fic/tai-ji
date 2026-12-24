/**
 * workflow-viz overlay workspace 壳 / 定时任务 / 画布列表的用户文案（overlay 重构）。
 *
 * 命名空间形态：本模块 default export 只含 workflowViz 子树，由 aggregator
 * （locales/zh-CN.ts）展开并入 panel 命名空间（`panel: { ...panel, ...tray,
 * ...workflowViz }`）——运行时 key 前缀 = `panel.workflowViz.*`。en-US/workflow-viz.ts
 * 必须键集合完全一致（检查 = .githooks/check_i18n_locale_sync.py +
 * __tests__/i18n/locale-sync-check.test.ts）。
 *
 * [B6 G6-2b 删旧] 旧 workflow-viz 专属文案（DAG 画布 / Gantt / 实况面板 / 实例页 /
 * 事件流 / 模型思考入口 / 旧工作流列表页）随旧组件删除；workflow 域新 UI 文案在
 * workflow-next.ts（panel.workflowNext.*）。本文件仅保留 workspace 壳与 scheduler/canvas
 * 列表 pane 仍在消费的键。
 */
export default {
  workflowViz: {
    // overlay 壳
    overlayTitle: '工作流实况',
    overlayClose: '关闭',
    // 插件内容浮层 aria-label（§6.8 插件载体——声明 title 待注册表接线后透传，现行通用词）
    overlayPluginTitle: '插件面板',
    overlayTabScheduler: '定时任务',
    overlayTabCanvas: '画布',
    overlayTabArtifact: '产物',
    overlayTabArtifactList: '评审台',
    workflowNotFound: '未找到工作流运行「{name}」（可能已被清理）',
    retry: '重试',
    // ── overlay 两层 tab 壳 chrome（overlay 重构 L1/L2）──
    overlayL1Workflow: '工作流',
    overlayTabWorkflowList: '工作流列表',
    overlayTabSchedulerList: '任务列表',
    overlayTabCanvasList: '画布列表',
    l1TablistAriaLabel: '浮层视图',
    l2TablistAriaLabel: '二级标签页',
    tabClose: '关闭 {title}',
    // 定时任务列表页（ViewHost 承载插件树，容器仅标题与描述）
    schedulerListTitle: '定时任务列表',
    schedulerListDesc: '与当前会话关联的定时任务（插件推树渲染：与 composer 快捷面板同一份数据、同一组动作）。',
    // 画布列表页（阶段标签与待修复计数；阶段文案单源 panel.canvas.phase*）
    canvasListTitle: '画布列表',
    canvasListDesc: '当前会话的问题解决画布（新建沿用 composer 托盘表单；零画布会话由 agent 用 canvas_enter 创建）。',
    canvasListEmpty: '当前会话还没有画布',
    canvasListLoadFailed: '画布列表加载失败',
    canvasMustFixTag: '待修复 {n}',
  },
}
