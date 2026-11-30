/**
 * 套餐额度调用计数刷新阈值域（quota-call-refresh 设计 §G4）。
 *
 * 背景：对话流额度浮层原有四条刷新触发（挂载首查 / 配置变更清缓存 / 10 分钟定时 /
 * hover），高频调用时两次刷新之间最多隔 10 分钟；本域把「每 N 次 provider 调用刷一次」
 * 的阈值变成用户可配项。计数与触发 100% 在 renderer（monitor），runtime 只持阈值
 * 配置文件，故本文件只登记配置形状与边界常量，不含任何计数状态。
 *
 * 持久形态 = `<configDir>/quota-call-refresh.json`（独立文件，不复用 config.json，
 * 照 terminal.json 范式）；协议帧 = `config.quotaCallRefresh`（reply + broadcast +
 * sendInitialState 三用）。renderer store 未加载（null）时回落 DEFAULT。
 */

/** 阈值配置（v1 仅 threshold 单字段；格式演进的不迁移代价见设计「非功能设计」节）。 */
export interface QuotaCallRefreshConfig { // oe-exempt:20261129:framework:shared 协议契约类型（config.quotaCallRefresh 帧 payload + 四层共用的配置形状），跨 shared/runtime/core/renderer 单契约先行
  /** 距上次刷新以来，同一 provider 累计多少次调用触发一次额度查询。 */
  threshold: number
}

/** 缺省阈值（settings 未配置 / 文件缺失 / 文件损坏回落值）。 */
export const QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT = 50

/** 阈值下界（正整数）。 */
export const QUOTA_CALL_REFRESH_THRESHOLD_MIN = 1

/** 阈值上界（防误写天量值令计数实际永不触发——方向与「每次都触发」相反但同样不可用）。 */
export const QUOTA_CALL_REFRESH_THRESHOLD_MAX = 10000
