/**
 * Workflow DAG 跨侧运行时常量单源（workflow-visualization u2 协议冻结段的运行时
 * 常量集）：未标注 phase 的调用点归入的缺省分区名 WORKFLOW_DAG_DEFAULT_PHASE。
 *
 * 为什么独立成纯常量模块：消费方在 runtime workflow2 骨架→兼容 DAG 派生视图
 * （workflow2-events-entry，经包根 barrel 消费）；常量字面量散布多处时任何一侧
 * 单独改动都是静默漂移，单源冻结消除手抄副本。本模块零 import、零 env 读写。
 *
 * （WORKFLOW_DAG_VAR_MARKER 模板名变量段合成标记已随 core 解析器方言族拆除
 * E28 删除——其唯一生产/消费方是已拆除的 workflow-dag-parser。）
 */
export const WORKFLOW_DAG_DEFAULT_PHASE = 'default'
