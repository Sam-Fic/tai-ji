/**
 * 进程判活单点入口（runtime 侧）。
 *
 * 权威实现 = @zhushanwen/extension-protocol background-task-process 的 isPidAlive
 * （`process.kill(pid, 0)` 空信号探测：ESRCH = 不存在；EPERM = 存在但无权限发信号，
 * 同样算存活），经 utils/protocol-background-task 子出口 re-export。runtime 消费方经
 * 本文件统一引用，不再各自手写 process.kill(pid, 0)。
 */
export { isPidAlive } from './protocol-background-task.js'
