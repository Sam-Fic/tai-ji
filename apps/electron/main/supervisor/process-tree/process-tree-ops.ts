export interface ProcessTreeOps { // oe-exempt:20261201:framework:跨平台端口契约，POSIX 与 Windows 两实现由唯一工厂选择
  /** 后代 PID，按子→孙的广度优先顺序；不含根。 */
  enumerateDescendants(rootPid: number): number[]
  /** 后代先于根终止；posix 使用 SIGKILL，Windows 使用 taskkill /T /F。 */
  killTree(rootPid: number, precomputedDescendants?: number[]): void
  /** POSIX 信号可被目标捕获并执行清理；Windows 无等价物。 */
  readonly gracefulSignalAvailable: boolean
  /** 自身 PID、非法 PID，以及进程名不在白名单内的 PID 一律拒绝。 */
  isSafeToKill(pid: number, ownPid: number): boolean
}
