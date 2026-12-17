/**
 * 冷会话终态 stopped 落盘与摘要 upsert 编排（E 程序 N3/N4，G5；从组合根 index.ts
 * 提取为可测模块——index.ts import 即执行 main() 闭包不可直测）。
 *
 * 两个消费边沿：
 * - N3 孤儿收割（reap-orphan-pi killOrphan 成功批，按 E10 定位链得 sessionId）→
 *   persistSessionEnd(stopped, 'orphan-reaped') + upsert（scanned 形态构造）；
 * - N4 reattach-skip（startup-reattach 两 skip 点 + 收割链 reject 防御分支）→
 *   persistSessionEnd(stopped, 'reattach-skipped') + upsert。
 *
 * 纪律：
 * - 第一终态优先（对齐 exit 链 W2-5/W8）：已有 done/error/stopped 则不覆盖——收割命中的
 *   idle 孤儿（上回合已完成 done）不误写 stopped；
 * - persistSessionEnd 规则 #6：session 文件不存在绝不创建 sidecar（收割场景安全）；
 * - 写后 notify：publisher scanned 路径读 sidecar 终态（stopped）投影 upsert；查无条目
 *   （延迟落盘窗口 / 磁盘竞态）时 notify 内部静默跳过（重连拉取收敛）；
 * - 全路径 try/catch：终态编排失败只 warn 不上抛（收割/reattach 是 best-effort 链，
 *   不允许副作用异常击穿启动序列）。
 */
export interface ColdSessionTerminalDeps { // oe-exempt:20261215:framework:终态编排依赖注入范围（组合根闭包装配，单实现常态——N3/N4 两边沿共用同一编排）
  /** 冷会话定位（磁盘扫描：filePath + cwd 等 meta；查无 = undefined）。 */
  findScannedSession(sessionId: string): { filePath?: string } | undefined
  /** sidecar 终态尾读（第一终态优先检查的读源）。 */
  extractSessionOutcome(filePath: string): 'done' | 'error' | 'stopped' | null
  /** sidecar 终态写入（规则 #6 内建：文件缺失不创建）。 */
  persistSessionEnd(filePath: string, outcome: 'done' | 'error' | 'stopped', reason?: string): void
  /** 摘要增量 upsert（SessionSummaryPublisher.notifySessionChanged 薄委托）。 */
  notifySessionChanged(sessionId: string): void
  /** 汇总出声通道（生产 console.warn；测试收集断言）。 */
  warn(message: string): void
}

/**
 * 冷会话终态 stopped 写入 + 摘要 upsert（全路径容错不抛）。filePath 显式传入
 * （reattach checkpoint 条目）优先；缺省按磁盘扫描定位（收割链）。first-terminal
 * 命中 / 文件不可得时只 notify（扫描条目在场时仍投影现状，不误写终态）。
 */
export function writeColdSessionStopped(
  deps: ColdSessionTerminalDeps,
  sessionId: string,
  filePathHint: string | undefined,
  reason: string,
): void {
  try {
    const resolvedPath = filePathHint ?? deps.findScannedSession(sessionId)?.filePath
    if (resolvedPath) {
      const existing = deps.extractSessionOutcome(resolvedPath)
      if (existing !== 'done' && existing !== 'error' && existing !== 'stopped') {
        deps.persistSessionEnd(resolvedPath, 'stopped', reason)
      }
    }
    deps.notifySessionChanged(sessionId)
  } catch (e) {
    deps.warn(`[cold-session-terminal] stopped write failed (sessionId=${sessionId}, reason=${reason}, non-blocking): ${e instanceof Error ? e.message : String(e)}`)
  }
}
