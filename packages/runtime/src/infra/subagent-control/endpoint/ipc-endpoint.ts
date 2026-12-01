export interface IpcEndpoint { // oe-exempt:20261201:framework:跨平台端口契约，Unix socket 与 named pipe 两实现由唯一工厂选择
  /** family 隔离通道族；instanceKey 为空时地址跨重启稳定。 */
  addressFor(dataDir: string, family: string, instanceKey?: string): string
  /** 连接成功表示有活跃监听者。Unix socket 以 connect/error 事件为完成信号。 */
  probe(addr: string): Promise<boolean>
  /** 监听结束后是否留下需要清扫的文件系统对象。 */
  readonly leavesFileResidue: boolean
  /** Unix domain socket 104 字节上限；named pipe 是内核对象名，不受此限。 */
  assertAddressLength(addr: string): void
}
