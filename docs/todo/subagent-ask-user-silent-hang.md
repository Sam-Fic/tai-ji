# subagent ask_user 静默挂起（ack 两阶段同形碰撞致 L1 队首阻塞，已修复）

状态：已关闭（2026-12-29）——缺陷已于 2026-12 根因修复（ADR-0222 host/askUser ack 分岔，e2e A4 回归通过；宿主侧判据 `isDialogMethod` 现存于 `packages/subagent-core/src/execution/ui/ui-interaction-model.ts`）；本登记描述的引擎薄壳载体（`packages/pi-subagent-cli` L1 FIFO 队列 / `settleReverse` / `@zhushanwen/subagent-engine-sdk` 判据单源及 engine-client 系回归测试）已随多引擎抽象退役删除（subagent-engine-collapse），缺陷通道不复存在，现行 host/askUser 分岔机制权威 = ADR-0222 与 pi runner `execution/pi/runner/ui-request-queue.ts`。本文件保留作根因与修复过程登记。生产 0.13.15 三次真实 subagent ask_user 全部静默挂起的根因 = `host/askUser` 的 ack 两阶段协议对 fire-and-forget 请求同样发了第一段 `{ack:true}`，而 fire-and-forget 的终局 UiResponse 本身就是 `{ack:true}`——引擎侧 `settleReverse` 无法区分两帧，pending 永挂，引擎 L1 FIFO 队列队首永久阻塞，后续 dialog 请求（含 ask_user select）永不转发。

pi 侧判据的实装锚点（pi 1.8.0：`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js`）：dialog 类（select/confirm/input `:89-91`、editor `:179-198`）走 `createDialogPromise`（`:52-84`，注册 `pendingExtensionRequests` `:75-81` + `output` `:82`）等回包；fire-and-forget 类（notify `:92-101`、setStatus `:106-115`、setWidget `:128-141`、setTitle `:148-156`、set_editor_text `:165-173`）只 `output()` 完即返回、不注册 pending；未知 id 的 `extension_ui_response` 直接 return 忽略（`:624-636`）。

## 根因链

1. 孙进程 pi 会话启动时，同一批扩展（todo 等）发出 fire-and-forget UI 请求（`setStatus` / `setWidget`——pi 1.8.0 实装 `rpc-mode.js:106-115` / `:128-141` 只 `output()`、不注册 pending），随后 ask_user 才发 `select`（dialog 类——`createDialogPromise` `:52-84` / `:89-91`，注册 pending 等回包）。
2. 引擎（`packages/pi-subagent-cli`）L1 FIFO 队列：`createUiRequestQueue` 原先把所有 method 都串行排队——位于队首的 fire-and-forget 请求 await 其 `host/askUser` 往返。
3. 宿主 `reverse-router.ts` 的 `handleInteractionRequest` 原无条件先回 `{ack:true}`（视为 dialog 两阶段第一段），handler 返回后再发终局结果。对 fire-and-forget 请求，终局结果也是 `{ack:true}`——两帧形状完全同形。
4. 引擎 `settleReverse` 原对 `{ack:true}` 一律当第一段不落位（只按「是否 ack」判断，不区分请求类型）——于是 fire-and-forget 的 pending 永挂 → L1 队列队首永不释放 → 后面的 `select` 永不派发。
5. 表象：孙进程 stdout 最后一行是 select 的 `extension_ui_request`（从未收到回包）；主 session pi tee 从未出现 `TAIJI_UI_FORM` select；runtime 无 `extension.dialog` 帧；全程无 warn/error（无超时机制，符合 ADR-0190）。

## 生产实例（三次事故都符合：subagent tee 中 select 之前均有 setStatus/setWidget 行）

| 日期 | subagent 记录 | tee 中 UI 请求 |
|------|---------------|----------------|
| 12-19 | `sa-eca7fdae` | setStatus×29 / setWidget×28 / select×1（均未回笔） |
| 12-22 | `sa-bb43708f` | setStatus×1 / setWidget×1 / select×1 |
| 12-23 | `sa-5d0d007b` | setStatus×3 / setWidget×3 / select×1 |

## 修复（终态）

> **[2026-12-29 注记]** 下述修复载体中的引擎薄壳部分（pi-subagent-cli / subagent-engine-sdk / engine-client 系）已随多引擎抽象退役删除；宿主侧机制（isDialogMethod 分岔）存活于 core `execution/ui/ui-interaction-model.ts` 与 pi runner `execution/pi/runner/ui-request-queue.ts`，缺陷不复存在，回归面以 ADR-0222 为准。

- **判据单源**：`isDialogMethod` / `DIALOG_METHODS` 收归 `@zhushanwen/subagent-engine-sdk` `ui-types.ts`；core `ui-interaction-model.ts` 与 pi-subagent-cli 改 re-export / 复用（不再各持副本）。
- **宿主 reverse-router**：仅 dialog 类请求先发第一段 `{ack:true}`；fire-and-forget 只发一帧终局结果。
- **引擎 settleReverse**：`ReversePending.twoPhaseAck` 在发送时按 `isDialogMethod(request.method)` 记下；仅 twoPhaseAck 请求把 `{ack:true}` 当第一段，其余直接落位。
- **引擎 L1 队列（安全网）**：`createUiRequestQueue` 仅 dialog 类串行排队，fire-and-forget 直接派发不占队首（即便其往返挂住也不阻塞后续 dialog）。
- **抗队头阻塞（安全网）**：`DialogGlobalQueue` 入队对 current、取队首对队首项按 core 镜像 `coreSpawnedChildrenMirror` 的置死事实直接 settle `{cancelled:true}`（镜像无记录不动，fail-open；推进仍归 `settleItem` 单一推进点）。
- **可观测**：`DialogGlobalQueue` 生命周期事件（enqueue / head start / settle / reject）提 info 档（TAIJI_AGENT_EXT_LOG=1 托管落盘）；`handleInteractionRequest` handler 缺口 warn；`control-server` 丢帧点 warn-once；`pi-subagent-cli` L1 队列 dialog 到达/回写 info（不打印问题与答案内容）；`CoreLogger`/`LogLevel` 增 info，引擎 `host/log` info 桥到宿主 extension-logger 文件日志。
- **回归覆盖**：`engine-client.test.ts`（dialog 两阶段 + fire-and-forget 单帧 ack）、`pi-engine-bundle.test.ts`（settleReverse 两分岔）、`ui-request-queue.test.ts`（fire-and-forget 不占队首 / dialog 仍串行）、`dialog-queue.test.ts`（镜像对账）、`ui-types.test.ts`（isDialogMethod）；`e2e/ask-user-real.spec.ts` A4（主 agent `subagent_start` → 孙进程 `ask_user` → 主 session 广播 `extension.dialog` form 帧）。
