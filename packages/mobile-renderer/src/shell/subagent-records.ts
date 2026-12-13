// subagent-records —— 移动壳 subagent 记录分区宿主（remote-use A9 / U15；D5 去留表
// onSubagents 行）。v1 SubagentStatusLine.vue 清退（§7.3 M-10：状态行呈现升级为
// RunBand + SubagentSheet 两级）时分区与读口整体迁位至此——纯数据模块，无呈现面。
//
// 写分区语义 = 桌面 stores/subagent.ts applyRecords 的最小子集（D5 去留表口径）：per-session
// Map 分区（ADR-0049 派）+ 单键隔离写（frontend-incremental M5：createKeyedShallowMap——
// 同 key set 只推进该 key 内层槽位，任一会话的 onSubagents 帧不再让其他会话读口 computed
// 失效重算，桌面 W2 同族治理的移动壳半边）。接线位在壳扩展层非 factory 内：onSubagents 由
// bootstrap effects 直挂本模块导出的 applySubagentRecords（factory 不含 subagent 语义，D5 去留表）。
import { createKeyedShallowMap } from '@taiji/core/foundation/keyed-shallow-map'
import type { SubagentRecord } from '@taiji/shared'

/**
 * per-session subagent 记录分区（createKeyedShallowMap 单键隔离：值浅持有不被深代理，
 * 更新走 set 整值替换；缺席 key 首次 set 仍能唤醒先读缺席 key 的读者——惰性分区范式保留）。
 * @data-owner #8 —— #8 subagent 列表/状态的移动壳消费副本（权威源 / 写读口 / 清理语义见登记表 #8 行）
 */
const recordsBySession = createKeyedShallowMap<SubagentRecord[]>()

/**
 * onSubagents 直挂写入口（bootstrap effects.onSubagents）。
 * 推送是权威数据：整体替换该 sid 分区（空数组照写——对齐桌面推送路径不经 strike 检查）。
 */
export function applySubagentRecords(sessionId: string, subagents: SubagentRecord[]): void {
  recordsBySession.set(sessionId, subagents)
}

/**
 * 该 session 是否有真在跑的 subagent（remote-use U20/A14：移动列表状态点 working 态的
 * hasBackgroundWork 输入源）。占用判据与 runningSubagentRecordsOf 同式（running 且无
 * stopReason，镜像桌面 isRunningProjection SSOT 口径——core deriveSessionStatus 下沉后
 * 本读口只负责收集该布尔输入，判据本体归状态派生谓词的输入契约，不在此重复成第二判定）。
 * 读口在调用方 computed 体内调用即建立对 recordsBySession 的响应式依赖（分区变化自动重算）。
 */
export function hasRunningSubagents(sessionId: string): boolean {
  return (recordsBySession.get(sessionId) ?? []).some(
    (r) => r.status === 'running' && r.stopReason === undefined,
  )
}

/**
 * 该 session 运行中 subagent 记录读口（remote-use-mobile-v2 §7.3 M-10 升级：RunBand 计数
 * = running 过滤消费）。与 hasRunningSubagents 同一判据同一分区（单数据源，禁第二副本）。
 */
export function runningSubagentRecordsOf(sessionId: string): SubagentRecord[] {
  return (recordsBySession.get(sessionId) ?? []).filter(
    (r) => r.status === 'running' && r.stopReason === undefined,
  )
}

/** 测试重置（模块级分区单例跨用例残留清零；生产代码禁止消费，对齐 __testing 先例） */
function resetSubagentPartitionsForTest(): void {
  recordsBySession.clear()
}

/** 测试后门命名空间（生产代码禁止消费，对齐 __testing 先例；MF-1-10 裸导出收编） */
export const __testing = { resetSubagentPartitionsForTest }
