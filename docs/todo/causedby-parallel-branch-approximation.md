# causedBy worker 侧 ALS 在并发分支夹 macrotask 时可能串写假因果边

状态：未解决（已知局限，2026-12-30 登记；2026-12-30 更新影响面）——并行分支夹 macrotask 边界的场景可能虚报兄弟分支为前驱；顺序链与纯 Promise.all 扇出不触发。

影响面（2026-12-30 收窄）：**workflow-next 的 DAG 布局已不再消费 causedBy**——DAG 边 = scriptSource 静态蓝图（`WorkflowRunView.dag`，`parseStaticDag` 产物）+ 运行实例经 `dispatchChain` 帧坐标精确挂接（见 `packages/subagent-core/src/workflow/dag/` 与 renderer `workflow-next/dag/instance-model.ts`）。causedBy 的单槽假边不再进入图。该字段仍保留在 `step.started` 事件与 run 日志中（旧日志兼容、不做破坏性契约变更），worker 侧仍按「派发成功才推进 cause」更新（失败回包不覆写，见 worker-script-builder `__settleCall` 门控）；当前唯一残余影响 = 潜在的 resume frontier 保守性（下述）。

现象：workflow worker 沙箱的因果 store 是单槽（`{ cause: callId }`），并行分支 P/Q 共享同一可变引用。若某分支在 `await agent(...)` 之后又 `await` 一个夹 macrotask 边界的调用（如 `fs.promises`），兄弟分支的 settle（`__causalSettleCall` 写 `store.cause = callId`）可落在其间，使后续 `C` 帧的 `causedByCallIds` 误指兄弟调用 → run 记录出现假因果边。实测触发形态：fan-out 两分支、其中一分支夹 macrotask 边界时，`C.causedByCallIds` 收到兄弟 callId。

根因证据（修复者探针实证，本文件只留结论）：worker 单槽 store 被并发续体共享可变引用；Node async 续体的 ALS 上下文在 async 函数启动时固定，外层 `als.run` 无法穿透到已启动续体；`await thenable` 恒经中间 promise 隔一条 microtask，arm 与续体不可能落在同一 microtask；`async_hooks.executionAsyncResource` 对分支无区分性。即在「帧契约不变、run-driver / worker-protocol / worker-host 不改」约束下结构性无解。

当前语义（保留不虚报风险）：顺序链、纯 `Promise.all` 扇出（同 tick 内 arm/续体不被 macrotask 打断）、resume 均正确；仅并发分支夹 macrotask 边界的场景可能产生错边。错边不影响步骤执行与结果交付，也不再影响 DAG 展示。

候选修法（需立项裁决，帧契约会动）：① 删 worker 侧 ALS，改 host 侧基于 call-result 发送序 / ack 帧的 happens-before 推导（动 `run-driver` / `worker-protocol`）；② 引入 `async_hooks.executionAsyncId` 按续体记录分支身份。

守门测试场景（随修法一起落）：fan-out 两分支、一分支夹 macrotask 边界（`fs.promises` 隔断），断言两分支 `causedByCallIds` 均不含兄弟 callId。测试落点建议 `packages/subagent-core/src/workflow/__tests__/causal-worker-driver.test.ts`。
