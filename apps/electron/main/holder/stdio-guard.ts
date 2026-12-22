/**
 * 守卫 A：诊断流失败 ≠ 进程失败。
 *
 * holder 是全仓唯一被设计成比父进程活得久的子进程：升级渡口交接时旧 main 退出，
 * stderr 管道的读端随旧 main 被内核关闭，holder 首次写 stderr（自身诊断行 / pi stderr
 * 转发）得 EPIPE——无 error 监听时 Node 按未捕获异常 exit 1，不走 beginShutdown
 * （pid 文件与 socket 残留、渡口里全部 pi 失去宿主）。挂上空 error 监听后，流错误只
 * 影响诊断输出，进程生死仍只由 stdin EOF / 生命线 socket close / SIGTERM 裁决。
 *
 * 监听体必须为空、永不向流回写：handler 里再写同一死流会形成自激循环（runtime 同款
 * 先例 packages/runtime/src/index.ts「stdout/stderr 挂空 error 监听」，实测 52MB 日志
 * 风暴）。管道形态写失败的结构性根因由 spawn 期 stderr 直写自持日志文件消除（独立
 * 交付）；本守卫永久保留，覆盖文件型 stderr 的 ENOSPC / EIO / EBADF 失败面。
 */
interface ErrorEventStream { // oe-exempt:20261219:framework:守卫 A 的流参数化契约（E1 设计：流参数化 → 纯单测可测；真机探针直打生产函数），process.stdout/stderr 为当前唯一生产实现面
  on(event: 'error', listener: () => void): unknown
}

export function installStdioErrorGuard(stream: ErrorEventStream): void {
  stream.on('error', () => {})
}
