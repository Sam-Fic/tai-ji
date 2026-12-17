# holder 孤儿 error 帧触发 runtime 整体关机

状态：已修（2026-12-14，随 frontend-incremental 收尾附带修复——finish 串行终裁两次触发后阻塞验收）。修法落在**主进程 holder**（`apps/electron/main/holder/`），runtime 适配层不动。

现象：删除一个刚创建、pi 子进程尚未 resume 完成的会话（GUI「新建任务」后立刻删除，或探针的 create+delete 刷新脉冲），
runtime 日志出现 `[rpc] holder socket fatal: HOLDER_INSTANCE_NOT_FOUND: <instanceId>`，随即 `destroyAll` 杀掉**全部**会话的 pi 子进程并
`shutdown('holder-socket-closed', 1)`——其它会话全部断流，renderer 广播 runtime-failed，需用户手动重试。

根因（代码位置）：
- runtime 侧 `HolderChildProcess` 对 `kill`/`stdin`/`relabel`/`resume` 以及收到 `frames` 后回的 `ack`/`checkpoint` 一律 **fire-and-forget**
  （`send`，不等回执），而 `packages/runtime/src/infra/pi/holder-socket.ts` 的 `consume()` 把「无 waiter 可配对的 `error` 帧」升级为
  连接级 fatal（`fail()` → `onFatal` → `index.ts` 的 `setHolderFatalHandler` → `void shutdown(...)`）。
- 主进程 holder 的 `handle()` 对所有帧统一「实例不存在 → 回 `HOLDER_INSTANCE_NOT_FOUND`」，包括上面这类单向帧：
  `session.delete` → pi 退出 → `onPiExit` 从实例表删除 → 会话收尾的 `ack`/`checkpoint`/`stdin` 仍在路上 → 收到 error 帧而 runtime 侧
  无 waiter → 被当连接级故障。
- 复现形态：`session.create` → 立即 `session.delete`（pi 尚未 resume 完成）一次即触发；实测于 T19（每循环增删 5 会话）与侧栏刷新脉冲。

修复（已落地）：`apps/electron/main/holder/controller.ts` 的 `handle()` 前置拦截——单向帧（`ONE_WAY_FRAME_TYPES`：`kill`/`stdin`/
`relabel`/`resume`/`ack`/`checkpoint`）的目标实例已不在实例表时记 `[holder] drop <type> for instance <id>: already reclaimed (pi exited)`
并丢弃，不回 error 帧。语义依据：已退出子进程的输入是 no-op，不是协议错误。请求-应答帧（`spawn`/`attach`）仍回 error——它们有 waiter 配对。
runtime 适配层（`packages/runtime/src/infra/pi/`）保持原样。

验证：
- `apps/electron/main/holder/__tests__/holder.test.ts`「holder orphan frame policy」两条用例：单向帧零回帧、`attach` 仍回 `attach-rejected`
  （`TAIJI_TEST_INTEGRATION=1` 池，22/22 绿）。
- 真机：对运行中的 holder socket 直发 6 种单向帧（instanceId 不存在）→ 0 回帧、主进程日志 6 条 drop；`attach` 仍应答；
  `session.create` + 立即 `delete` ×60 轮 → runtime 存活、零 `holder socket fatal`。

构建链注意：holder 是独立 bundle `apps/electron/dist/pi-holder/index.cjs`。生产 `build:pre` 含 `build:holder`，但 dev 链
`dev:electron` 原先只构建 main/preload——**改 `apps/electron/main/holder/` 源码后重启 dev 仍跑旧 holder**。已补 `build:holder`
进 `dev:electron`（2026-12-14，85ms 开销）。

影响面：用户可触发（新建任务后立即删除）；taiji prod 退出排查（原会话 01a26ac4）里「多会话同时断流」的候选成因之一。
