/**
 * 连接成功的存档记账（best-effort，desktop-remote-connect 修剪轮乙2-1 / 丙1-4 / 丙1-5）。
 *
 * lastConnectedAt 回写与直连 save=true 落存档是已建立连接的附带记账：写盘失败（只读目录 /
 * 磁盘满）降级为响亮告警，不改变连接语义——把记账失败当连接失败会得到「连接活着但界面
 * failed」的状态分叉，且此时相位与迁移已推进、回滚不可行。恢复路径 = 修好数据目录权限 /
 * 磁盘空间后重新连接一次即重写（api.md §1 RL_CONNECT；攻击探针对此有双向断言）。
 *
 * 从 RemoteLinkController 抽出成自由函数：调用点是单行（机器变异门禁摘行即转红——记账
 * 降级 ≠ 不记账，探针断言「权限恢复后重新连接一次必须落盘」）；同时让 controller 保持在
 * 行数预算内。name 缺省取远端 hostname：远端字符串无界且可为空（乙1-3 / R-复审-2），
 * trim + 空值回退 host、再截到 REMOTE_LABEL_MAX_LENGTH 落盘——超长或空 name 都会让下次
 * 启动的读侧复检（同一判据）按 all-or-nothing 降级整表。
 *
 * 依赖方向：archive-connected → @taiji/shared（常量）+ host-store / validators（类型）。
 * 无 electron 依赖。
 */
import { REMOTE_LABEL_MAX_LENGTH } from '@taiji/shared'
import type { RemoteHostStore } from './host-store.js'
import type { RlConnectInput } from './validators.js'

/**
 * 连接成功的存档记账。
 * @returns 直连 save=true 新建记录的 id（调用方回写为会话的 activeRecordId，使
 * 「当前会话所连记录」的清单装饰覆盖直连保存的记录）；按存档连（只回写
 * lastConnectedAt，无新建）、直连 save=false、以及任何落档失败（best-effort，
 * 无记录可标）返回 null。
 */
export function archiveConnectedState(
  hosts: RemoteHostStore,
  now: () => number,
  recordId: string | null,
  input: RlConnectInput,
  host: string,
  port: number,
  token: string,
  hostname: string,
): string | null {
  try {
    if (recordId !== null) hosts.recordConnected(recordId, now())
    if (input.kind === 'direct' && input.save) {
      // 空值兜底（定向复审 R-复审-2）：远端 hostname 可为 ''（extractHostInfo 只判类型），
      // 空 name 落盘会让下次启动的读侧复检按 all-or-nothing 降级整表——trim 后为空回退
      // 用 host（已过校验，非空且有上界）
      return hosts.save({ name: ((input.name ?? hostname).trim() || host).slice(0, REMOTE_LABEL_MAX_LENGTH), host, port, token }).id
    }
  } catch (error) {
    // best-effort 降级：记账失败显形为响亮告警并保留恢复指引，不向调用方传播——调用方
    // 在此之后还要推进相位 / 迁移广播，异常只会造成「连接活着但界面 failed」的状态分叉
    console.warn(`[remote-link] 存档回写失败（${error instanceof Error ? error.message : String(error)}）——连接保持，本次连接时间 / 主机记录未落盘。恢复：检查数据目录权限或磁盘空间后重新连接一次`)
  }
  return null
}

/**
 * 重连成功后的 lastConnectedAt 回写（best-effort，丙1-4 / 乙2-1）：写盘失败降级为响亮
 * 告警，不终结刚恢复的会话——回写若抛出会走 failCurrent 把握手成功的重连打成 failed。
 * 恢复路径 = 权限恢复后再次重连。
 */
export function recordConnectedBestEffort(hosts: RemoteHostStore, now: () => number, recordId: string): void {
  try {
    hosts.recordConnected(recordId, now())
  } catch (error) {
    // best-effort 降级：同 archiveConnectedState，告警显形 + 恢复指引，不传播
    console.warn(`[remote-link] 存档回写失败（${error instanceof Error ? error.message : String(error)}）——连接保持，lastConnectedAt 未更新。恢复：检查数据目录权限或磁盘空间后重连一次`)
  }
}
