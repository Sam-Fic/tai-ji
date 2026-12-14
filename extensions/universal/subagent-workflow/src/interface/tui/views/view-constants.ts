// src/interface/tui/views/view-constants.ts
//
// workflow 全屏面板（WorkflowsView 重建族）专属布局常量。
// 旧 WorkflowsView 时代的同款布局口径沿用有效者（SIDEBAR_WIDTH / BOX_BORDER_CHARS 等）；
// 旧预算/轮询族常量（BUDGET_TOKENS_DIVISOR / TICK_MS）不迁移——预算已删（ADR-0190），
// 面板数据通道 = E30 提交事件（零定时器）。

/** 左侧 sidebar 宽度（L0/L1/L2 布局）。 */
export const SIDEBAR_WIDTH = 30;
/** box 左右边框字符宽度（│ x 2），用于内容行截断预算。 */
export const BOX_BORDER_CHARS = 2;
/** L2 详情滚动时内容行截断预算（detail-content L2）。 */
export const OUTPUT_TRUNCATE_BYTES = 100_000;
/** L2 result 摘要折叠态显示行数（Enter 展开）。 */
export const RESULT_FOLD_LINES = 8;
/** L2 诊断/路径类单行截断上限（字符）。 */
export const DETAIL_LINE_MAX = 2000;
/** 固定 body 高度推导的 header/footer 行预算（与旧实现同口径）。 */
export const HEADER_FOOTER_LINES = 6;
/** body 最小高度（终端过矮时兜底）。 */
export const MIN_BODY_LINES = 3;
