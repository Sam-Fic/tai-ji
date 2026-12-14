# holder 孤儿 error 帧触发 runtime 整体关机

状态：已修（2026-12-14，随 frontend-incremental 收尾附带修复——finish 串行终裁两次触发后阻塞验收；根因与修法见下，锁定用例 holder-channel.test.ts「实例级 error 帧无 waiter → 不 fatal」）

现象：删除一个刚创建、pi 子进程尚未 resume 完成的会话（GUI「新建任务」后立刻删除，或探针的 create+delete 刷新脉冲），
runtime 日志出现 `[rpc] holder socket fatal: HOLDER_INSTANCE_NOT_FOUND: <instanceId>`，随即 `destroyAll` 杀掉**全部**会话的 pi 子进程并
`shutdown('holder-socket-closed', 1)`——其它会话全部断流，renderer 广播 runtime-failed，需用户手动重试。

根因（代码位置）：
- `packages/runtime/src/infra/pi/holder-socket.ts` `consume()`：holder 回 `error` 帧时，若 `pending` 队列里没有等待该帧的 waiter
  （实例已被回收，resume 的 waiter 已被取消或从未注册），走 `this.fail(error)` → `onFatal` → `index.ts` 的
  `setHolderFatalHandler` → `void shutdown(...)`。协议把「单个实例的 error」与「holder 连接级致命错误」混用同一条 fatal 通道。
- 复现链：`session.delete` → 该会话 pi holder 实例被 main 侧回收 → 异步 `HOLDER_INSTANCE_NOT_FOUND` error 帧到达 → 无 waiter → runtime 自杀。

修复（已落地）：
1. `holder-socket.ts` `consume()`：`error` 帧带 `instanceId`（controller 对单个子进程实例的应答：HOLDER_INSTANCE_NOT_FOUND 等）且无 waiter →
   经 `onFrame` 交给 `HolderChildProcess` 按 instanceId 路由（无人持有则 `holder-process.ts` 记 warn 丢弃）；只有**无 instanceId** 的协议级 error
   （HOLDER_INVALID_FRAME / HOLDER_UNKNOWN_FRAME）才升级为 fatal。socket 级错误（`HOLDER_SOCKET_UNAVAILABLE` / malformed frame / EOF）不变仍 fatal。
2. 回归用例：runtime 单测——伪造 holder 回一帧无 waiter 的 `{type:'error', code:'HOLDER_INSTANCE_NOT_FOUND'}`，断言 runtime 不调 shutdown
   且该 error 被记日志；e2e：新建会话立即删除，其它会话流式不中断。

影响面：用户可触发（新建任务后立即删除）；taiji prod 退出排查（原会话 01a26ac4）里「多会话同时断流」的候选成因之一，待核对 crash journal。
