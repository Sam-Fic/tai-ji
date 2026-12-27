# stale ctx 普查清单与「stale 静默语义」判定表（crash-resilience u1-ext-guard 交付物；设计文档已删，git 可追溯）

> 依据：docs/design/crash-resilience.md（已删除，git 可追溯；独有档案已并入 docs/architecture/crash-forensics-and-watchdog.md 附录 D）§3.3 D1（extension 异步回调检查）· §2.2 事件 E1 · §3.5 P-stale-throw / P-stale-wording / P-guard-holds。
> 检查：`@zhushanwen/pi-ext-kit/guards` 的 `guardStaleCtx(fn, opts)`——前置代际检查（isCtxStale，主判）+ fn 同步执行 + 错误文案 `stale after session replacement` 分诊（兜底）；stale 类静默降级（调 `opts.onStale`），非 stale 类原样上抛（检查不吞真实 bug）。
> 分诊词是 pi 语义断言：登记 docs/pi-semantics.json PS-30（探针 `extensions/shared/ext-kit/src/guards/__tests__/pi-semantics-stale-ctx-wording.test.ts`），随 C-proc-08 pi 版本门禁自动重验。

## 1. pi 实装锚点（0.84.4 实测，检查分诊的适用范围）

- `runner.js`：`invalidate()`（:396）默认 message 含 `stale after session replacement`（staleMessage 唯一写入点）；`assertActive()`（:402-406）`throw new Error(this.staleMessage)`；`createContext()`（:503 起）的 ctx 全部方法（`compact`/`abort`/`shutdown`/`getContextUsage`/`isIdle` 等）逐个 `assertActive()` 前置；session 替换时 `agent-session.js:595` 调 invalidate。
- `loader.js`（:291-321 起）：pi API 的 `sendMessage`/`sendUserMessage`/`appendEntry`/`setSessionName` 等每个方法 `assertActive()` 前置后转发共享 runtime——E1 崩溃堆栈帧 `assertActive → sendUserMessage` 的实装位置。
- **崩溃范围分层（本次普查新增实证）**：pi runner 的 `emit()`（runner.js :628-656）对每个事件 handler 有 try/catch（错误转 `emitError`，不崩进程）。因此「事件 handler 内的 pi/ctx 调用」**不是 E1 同款无人接崩溃范围**（E1 的崩溃点是 compact 的 onComplete/onError——由 AgentSession.compact 的内部 Promise 链调用，不在任何 pi 侧 catch 内）。事件 handler 接入检查的价值 = stale 降级的可观测 debug 日志 + D1 防线统一 + 对未来 pi 派发语义变化的防御纵深，而非即刻防崩。

## 2. 接入清单（本次改动）

| 包 | 文件 | 接入点 | 检查配置 |
|---|---|---|---|
| ext-kit | `src/guards/index.ts` | 新增 `guardStaleCtx` / `STALE_CTX_MARKER`（原 ext-guards，合并入 pi-ext-kit） | —（检查本体） |
| smart-context | `src/compact-handler.ts` | `persistBackgroundCompaction` 落盘段（`getSessionId`/`getEntries` 读取 + `appendCompaction` 直调，现 :337-:390 的 guardStaleCtx 回调体内）——生成完成后跨 await 持有的 ctx，session 替换窗口内裸调即命中 assertActive | isCtxStale 经 manager 注入位（`index.ts:237` 创建点，稳定间接层 `index.ts:235`）+ onStale=debugLog |
| smart-context | `src/index.ts` | 事件回调内 `notices.ts` 的三个发送入口（`sendSmartContextUserNotice` / `sendSmartContextAgentNotice` / `sendSmartContextUserText`；旧 `sendSmartContextNotice` 已按受众与通道拆分）+ `pi.appendEntry` 一处：compact-complete / compact-failed / fired marker / threshold-reminder / model-switch / model-downshift 六处（行号以 grep `sendSmartContext.*Notice\|sendSmartContextUserText\|appendEntry` 为准） | isCtxStale（模块级代数计数器，同 scheduler 范式）+ onStale=debugLog |
| plan（goal/src/plan） | `extensions/universal/goal/src/plan/execution-notice.ts`（原 compact.ts） | 已退役：原接入点 src/compact.ts :218-229 两处回调已随 D-B1-6 形态砍除（文件改名 execution-notice.ts，回调通道不存在，无接入范围；全包 `guardStaleCtx` 零调用） | — |
| scheduler（goal/src/scheduler） | `extensions/universal/goal/src/scheduler/runtime.ts` | `startScheduler` 的 tick 回调整体迁移到 `guardStaleCtx`（三件套语义等价，对照见 §5） | isCtxStale + onStale=retireStaleTimer |
| structured-output | `src/loop-gate.ts` | terminal teardown 的 `ctx.abort()`/`ctx.shutdown()` | onStale=stderr 直出（该包日志惯例） |
| subagent-workflow | `src/workflow-notify.ts` | `notifyDone` port 缺席降级的 `pi.sendMessage`（workflow-result 完成通知，经 onRunDone 异步触发；主路径已切 port.deliver——同步受理结果 + port 内部 try/catch，审计 §7 blockers#1 收尾形态随统一投递波 2 迁移） | label 分诊 + onStale=logger.warn（extension-logger `subagents` 通道） |
| subagent-workflow | `src/workflow/tray.ts` | `pushWorkflowNextTray` 的 `setWidgetDual` 推送（queueMicrotask 微任务边界异步触发，ctx 来自 session_start 捕获的模块级 `trayCtx`，跨 `await readViewsSafe(...)` 持有） | label 分诊 + isCtxStale（`trayCtx !== 捕获的 ctx` 代际比对）+ onStale=logger.warn（`workflow-next-tray` 通道） |
| subagent-workflow | `src/session-lifecycle.ts` | 已退役：ledgerHost `sendDelivery` 接入随通知账本退役删除（投递归 pi-delivery-port，本包零装配义务） | — |
| session-manager | `src/notify-delivery.ts` | 已退役：原 `src/notify-ledger.ts` sendDelivery 接入范围随通知账本退役删除；现行链 = `recordManagedNotify` → `port.deliver`（同步受理结果 + 自有 try/catch + warn 降级，无检查接入范围） | — |

配套依赖声明（workspace:*）：smart-context / goal（含 plan/scheduler/todo 子扩展）/ structured-output / session-manager 的 package.json 各加 `@zhushanwen/pi-ext-kit`——其中 plan 的 `guardStaleCtx` 接入已无调用（D-B1-6 退役），依赖保留（`toErrorMessage` 仍用于 state.ts / execution-notice.ts 的错误文案）。

## 3. 全仓普查清单（grep 模式 × 逐包判定）

普查模式（设计 §5 U1）：① `ctx.compact(`；② `setInterval`/`setTimeout` 回调内 `pi.`/`ctx.` 调用；③ `pi.on`/`pi.events.on` 回调内捕获旧 ctx/pi（含全部 `pi.sendUserMessage`/`pi.sendMessage`/`pi.appendEntry` 命中的上下文归因）。

| 包 | 命中点 | 判定 | 理由 |
|---|---|---|---|
| **smart-context** | compact-handler.ts 后台压缩落盘段（`runBackgroundTask` → `afterGeneration` → `persistBackgroundCompaction`，跨 await 持有 ctx）；index.ts 六处事件回调内 `pi.appendEntry` / `notices.ts` 的三个发送入口（`sendSmartContextUserNotice` / `sendSmartContextAgentNotice` / `sendSmartContextUserText`，旧 `sendSmartContextNotice` 已拆分；行号以 grep 为准） | **接入** | 落盘段是 fire-and-forget 后台任务内跨 await 的 ctx 触碰（同 E1 机制：`pi.on` handler 同步派发，但任务续段在微任务内、session 替换窗口无 pi 侧 try/catch 覆盖）；六处事件回调为 D1「所有 fire-and-forget 异步回调接入」判定对象（价值见 §1 崩溃侧分层）。原 tool.ts `compact_context` 的 `onComplete`/`onError` 两处（E1 实锤）已随 U4 工具纯触发化删除，接入点随之退役 |
| **plan（goal/src/plan）** | 原接入点 compact.ts :218-229 两处回调（已随 D-B1-6 形态砍除——文件改名 execution-notice.ts，回调通道不存在，无接入面，全包 `guardStaleCtx` 零调用）；现存 execution-notice.ts 完成投递（`pi.sendMessage`，经 tool.ts :1235 `handlePlanComplete` 同步调用）；command.ts /plan command handler | **退役**（原 compact 两处接入）；**排除**（完成投递、command handler） | 原接入与 E1 同构（无人接的 Promise 链），形态已删；现存投递在 plan 工具 execute 的同步链（用户批准 plan 的当次工具调用内执行），执行时 session 活跃，无跨 session 存活窗口；command handler 是用户主动触发的同步上下文，同理由 |
| **scheduler（goal/src/scheduler）** | runtime.ts tick（setInterval 回调内 `onAfterTick → ctx.ui` / dispatch → `pi.sendMessage`） | **迁移**（共享检查替换原地实现） | 既有已验证范式（代际前置检查 + catch 分诊 + retireStaleTimer 自停），迁移语义等价对照见 §5 |
| **structured-output** | loop-gate.ts terminal 的 `ctx.abort()`/`ctx.shutdown()`（无防御）；workflow-hook.ts :249 `pi.sendUserMessage`（try/catch 有痕降级）；loop-gate forceExit setTimeout（只 `process.stderr.write` + `process.exit`） | **接入**（loop-gate terminal）；**排除**（workflow-hook、forceExit timer） | abort/shutdown 在 assertActive 范围且无任何 try/catch（async handler 内 throw = 无人接 rejection）；workflow-hook 的 turn_end 已有 try/catch + writeSteerFailedLog（无崩溃范围；检查「非 stale 上抛」语义在此处会把有痕降级恶化为崩溃，不接入是行为保持）；forceExit timer 不触碰 pi/ctx |
| **notify** | events.on 回调内 `pi.appendEntry`（经 safeAppendEntry） | **排除** | 包内 `safeAppendEntry` 已 try/catch 静默兜底（注释明言 stale 场景）；events.on 订阅经 pi tracked subscription 在 session 替换时自动退订（W4 注释实锚 loader.js:338-341）——双防线已覆盖，无无人接抛错路径 |
| **goal** | src/adapters/command-adapter.ts :381（/goal command handler 内 followUp）；src/adapters/event-handlers/agent-end.ts :179 `pi.appendEntry`（agent_end handler 内） | **排除**（普查实证后无需接入） | command handler = 同步上下文（同 plan command 排除理由）；agent_end handler 在 pi `emit()` 的 try/catch 内（§1 实证）——stale throw 被 pi 捕获转 emitError，非崩溃范围 |
| **base-tool-enhance** | src/background/notify.ts :154 `pi.sendMessage`（任务完成通知）；exit-collector.ts 的 ChildProcess `child.on("exit")` 监听 | **排除** | sendTaskFinishedMessage 已有 try/catch（注释明言「旧 bus 已 dispose（session 替换毫秒窗口）——降级日志，不中断后续通知」）；exit 边沿链路经同一 handleTaskExit 入口，回调链全模块级（task-store / notify 均模块级单例，无实例级 ctx/pi 捕获——pi 引用经 D17 refreshPiReference 刷新，session 替换不产生 stale 捕获） |
| **cache-probe** | before_agent_start / before_provider_request handler 内多处 `pi.appendEntry` | **排除** | 全部调用点已有 try/catch（appendErr 兜底 + stderr 诊断），且在 pi emit() catch 之内——双覆盖 |
| **subagent-workflow** | src/injectors/engine-awareness.ts :181（before_agent_start handler 内 try 块）；workflow-notify.ts notifyDone port 缺席降级的 `pi.sendMessage`（主路径已切 port.deliver——同步受理结果 + port 内部 try/catch，原 interface/helpers.ts 接入范围随统一投递波 2 迁移）；src/workflow/tray.ts `pushWorkflowNextTray`（queueMicrotask 微任务边界异步推送 `setWidgetDual`，ctx 跨 `await readViewsSafe(...)` 持有、由 session_shutdown 的 detach 置 null）；jsonl-run-store.ts :477 setTimeout | **接入**（notifyDone 缺席降级直发——不在 pi emit() catch 内，port 缺席窗口 stale 即无人接 rejection，同 E1 机制；`pushWorkflowNextTray` 跨 await 持有的 trayCtx 可跨 session 生命周期存活，旧代 ctx 裸调即命中 assertActive——`guardStaleCtx` 包裹 + `isCtxStale` 代际比对 + onStale=logger.warn）；**排除**（engine-awareness / jsonl-run-store） | engine-awareness 有 handler 内 try + emit() catch 双覆盖；jsonl-run-store timer 是纯文件持久化 debounce（`.catch(() => {})`，不触碰 pi/ctx）；notifyDone 主路径经 port.deliver 同步返回受理结果无检查范围，仅缺席降级 sendMessage 保留检查接入；tray 推送的 stale 静默语义见 §4 subagent-workflow 行 |
| **unified-hooks** | pi.appendEntry（已废弃包） | **排除** | 包已 deprecated（被 base-tool-enhance 整包取代），残留安装场景不在维护面 |
| **system-prompt** | index.ts :255 `before_agent_start` handler（唯一 hook） | **排除** | handler 同步执行、只做文件读 + 字符串拼接（`buildSystemPrompt` 不触碰任何 pi/ctx 方法）；无 timer / 无 Promise 回调 / 无捕获旧 ctx；失败路径经 `logHookFailure` 双层 try/catch 兜底（logger 自身抛错也内吞），无无人接抛错路径 |
| **ask-user** | index.ts `execute`（await `ui.custom`/`askUserInteract` 后调 `disableAskUser(pi)`）；channel-handler.ts 捕获 session_start ctx 的 channel handler（subagent 请求到达时异步调用 `ctx.ui.select`/`ctx.ui.custom`） | **排除** | execute 全程在 pi 工具执行链的 await/catch 结构内（agent-loop 对 execute throw 置 isError——index.ts 头注释 SDK 契约自证），无无人接 rejection；channel handler 是包内唯一跨 session 存活的异步闭包，但其抛错由调用方 subagent-core dialog-queue 兜底为 `{cancelled:true}`（dialog-queue.ts「handler 抛错兜底」注释自证）——有痕降级非崩溃侧（同 base-tool-enhance sendTaskFinishedMessage 判例）；handler 无 timer / 无自注册延迟调用 |
| **todo（goal/src/todo）** | handlers.ts 5 个 `pi.on`（session_start/session_tree/agent_start/before_agent_start/agent_end，async 体内无 await）；commands.ts /todos handler `await ctx.ui.custom`；tool.ts execute | **排除** | 全部 ctx/pi 调用（`reconstructState` 读 sessionManager、`ctx.ui.setStatus`/`setWidget`、refreshDisplay）都在同步上下文或 pi 自有 await 链——ctx 是事件派发时入参，非注册时捕获的旧引用；无 timer、无跨 session 存活回调（同合并行 permission「setTimeout 是本地 Promise」类排除理由） |
| **ext-kit** | 检查宿主包（`guardStaleCtx`/`oncePerProcess` 定义处 src/guards/index.ts 唯一 `.then` 是检查自身 rejection 分诊实现；logger / file-lock / llm / config 子路径无 stale 窗口） | **排除** | 非 pi extension 的零依赖纯函数库（无 pi SDK peerDep，包注释自证），自身不捕获、不持有任何 pi/ctx——检查宿主 ≠ 自身豁免，按源码事实判定为零调用点 |
| **notify-ledger-host** | 包已删除（随通知账本退役，原 sendDelivery / sendDisplayMessage 检查接入范围不复存在；投递归 extensions/universal/notify/src/delivery-port，见 notify 行） | **已退役** | — |
| **session-manager** | src/notify-delivery.ts recordManagedNotify → `port.deliver`（原 src/notify-ledger.ts sendDelivery 随通知账本退役删除）；watch-coordinator.ts :146 openWatch fire-and-forget watch promise（`.then` 应答回调 + rejection 分诊）；watch-coordinator.ts :224-227 WATCH_FLUSH_DEBOUNCE_MS flush timer（setTimeout → flush 攒批投递） | **排除**（全命中点） | recordManagedNotify → port.deliver 同步返回受理结果、自有 try/catch（warn 留痕）；port 注入口按 delivery-port 行设计内不接检查（stale throw 由内核收尾 retain），本链无检查接入范围。watch promise / flush timer 均为自有 try/catch 有痕降级非崩溃范围（同 provider-live-sync 判例）：watch promise 的 `.then` 应答回调整体自有 try/catch（error 留痕）+ rejection 分诊 warn，回调内 pi 触碰点 unregisterPending 的 `pi.events.emit` 自有 try/catch（stale bus warn 留痕）；flush timer 链触碰面 recordManagedNotify 自有 try/catch（warn 留痕，unregister 照常）、unregisterPending 同上；stale 窗口残留语义 = 该条通知 register 不即时注销，由 session_start 收尾路径 recoverStaleRegisters 兜底重开 watch 清理 |
| **rename-session / host-internals / system-prompt-trace / exec-skills / session-path / session-reader / smart-context 其余模块 / permission** | 普查无「跨 session 存活异步回调触碰 pi/ctx」命中 | **排除** | permission 的 setTimeout 是 classifier 超时（resolve 本地 Promise）；session-path 是同步纯函数库（活跃路径裁剪，无 hook / timer / pi 捕获）；其余命中点（pi.appendEntry 等）均在同步上下文（session_start/工具 execute 直接链）或供依赖注入的闭包声明，无 stale 窗口 |
| **notify（delivery-port 子路径）** | delivery-port.ts 注入口（kernelPort.send 内 `pi.sendMessage`，经 compaction 边沿 / agent_settled 边沿 / session_start 差集重放 / collectRelease 直通异步触发——事件驱动无定时器；[subagent-observability §3.3.7③] 60s 攒批窗整机制已退役删除，armMergeTimer/flushMergeBuffer/merge timer 生产代码零残留，所有通知边沿即投）；pi-host.ts pi.on 五订阅回调（message_end 送达凭据 / agent_settled / session_before_compact / session_compact / session_compact_failed） | **排除**（全命中点，设计内显式不接 guardStaleCtx） | ① 注入口刻意不接检查（unified-delivery 设计 §3.7 失败行：注入类失败显式走 retain 不吞咽）——stale throw 上抛后被内核 attemptSend 的 catch 收尾为 retain warn（session-delivery delivery.ts onSendFail），条目留守 outbox 由 session_start 差集重放闭环，有痕降级非无人接 rejection；② 异步触发回调链无探测范围（compaction 挂起由 compaction 事件标记承载，标记读取无异常范围——原 isIdle 探测随预检移除）+ 注入 throw 由内核出站 catch 收尾 retain（session-delivery delivery.ts onSendFail）；③ pi 事件回调自有 try/catch warn 兜底（message_end handler / compaction 边沿）+ pi emit() catch 双覆盖 |
| **provider-live-sync** | index.ts :287 setTimeout 轮询链（tick 内 :271/:273 `ctx.modelRegistry.refresh`/`getError`）；:232 session_start handler | **排除** | tick 全链 try/catch + logError 有痕降级（:279-283「轮询绝不自杀：本拍失败下一拍继续」注释明言）——session 替换窗口 stale 抛错被内吞为日志，非无人接 rejection（同 base-tool-enhance sendTaskFinishedMessage 判例）；session_start handler 仅同步赋值捕获新 ctx（:232-234），无 pi/ctx API 调用 |
| **provider-aggregation** | index.ts :466 `session_start` handler（同步 `applyReadResult` + `state.failures.clear()`，try/catch 转 logger.error 有痕降级）；route 回调 ctx（:179 `route: (request, ctx) =>` 逐调用注入 → `evaluateAndRoute` 同步链内 :343 `passthroughFailedEndpoint` / :418 `ctx.modelRegistry.find`，`reconcileRegisteredOnly` :253 同） | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout、无注册时捕获旧 ctx/pi 的回调——session_start handler 虽声明 async 但体内全同步（`applyReadResult` 同步注册 + `failures.clear()`，不跨 await 持有 ctx，失败经 logger.error 留痕，同 system-prompt :255 判例）；route 回调的 ctx 是 pi 每次求值注入的当前代引用、回调体内全同步（`modelRegistry.find` 同步查询、无 await / fire-and-forget Promise 链，同 canvas 工具 execute 判例）；无跨 session 存活的异步闭包（quota-watch 的 detached 子进程退出边沿属跨 session 存活异步回调，登记见本表末 provider-aggregation 行） |
| **canvas** | index.ts 组合根（setPiHandle + 六工具 registerTool + before_agent_start 常驻段注入（index.ts:170 `pi.on`，handler 同步执行、只做字符串拼接）；无 timer）；六工具 execute（ctx 逐调用入参非注册时捕获；`ctx.ui.select` 经 callMarkerRpc await 于 pi 工具执行链内）；review.ts reviewer 派发（service 槽端口调用，await 于工具 execute 链内） | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout、无注册时捕获旧 ctx/pi 的回调（before_agent_start handler 的 event/ctx 是逐调用入参、同步执行只做字符串拼接，同 §3 system-prompt 行 :45 判例）——组合根只在 factory 时刻同步注册；工具 execute 的 ctx 是 pi 每次调用注入的当前代引用，await 链在 agent-loop 的 execute catch 结构内（throw 置 isError，session-manager 同款契约），无跨 session 存活的异步闭包 |
| **artifact** | index.ts 组合根（setPiHandle + 四工具 registerTool，factory 时刻同步注册）；四工具 execute（ctx 逐调用入参非注册时捕获；`ctx.ui.select` 经 callMarkerRpc await 于 pi 工具执行链内，不传 timeout）；无 timer、无注册时捕获旧 ctx/pi 的回调 | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout、无注册时捕获旧 ctx/pi 的异步回调——execute 的 ctx 是 pi 每次调用注入的当前代引用，await 链在 agent-loop execute catch 结构内（throw 置 isError） |
| **network-proxy** | index.ts 两个 `pi.on`（turn_start 重读配置 / turn_end flush stats，handler 同步执行、不触碰 pi/ctx API）；stats.ts `process.on("exit")` flush（纯文件追加，不触碰 pi/ctx）；installer.ts 全程依赖注入（get/setGlobalDispatcher / onError 均为 factory 时刻装配的闭包，非注册时捕获的 pi/ctx 引用） | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout（exit hook 是进程退出通道，handler 内只做同步文件追加）、pi.on 两 handler 均同步且不调用 pi/ctx 方法（配置热重载走 undici 全局槽与磁盘文件，与 pi 对象零耦合）；进程级安装状态模块级持有（不随 session 替换失效），无跨 session 存活的异步回调触碰 pi/ctx |
| **wool-shared / pi-wool-qoder / pi-wool-trae / pi-wool-workbuddy**（羊毛扩展族，已迁独立仓 tai-ji-plugin，ADR-0165） | wool-shared：scaffold 的 `session_start` handler（同步赋值捕获 ctx.modelRegistry，无 pi/ctx API 调用，同 provider-live-sync :232 判例）+ registerWoolManageCommand 的命令 handler（async 但全程同步链：parse → handlers 调用 → appendEntry，await 于 pi 命令分发链内）；三家族经 scaffold 同一装配形态（registerProvider/registerCommand factory 同步注册 + streamSimple，事件流在 pi 请求链内 await） | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout、无注册时捕获旧 ctx/pi 的异步回调（session_start handler 是同步赋值捕获新 ctx 引用，命令与流 handler 的 ctx/入参均逐调用注入）；事件流骨架的 drive 异步链由 createAssistantStream 内部 try/catch 收敛为 error/abort 终态事件（无无人接 rejection 形态）；管理命令 handler throw 已在包内 catch 转响应 envelope（无向外抛错路径） |
| **retry-rules** | index.ts 唯一 `pi.on("message_end")`（handler 同步执行：读 ext-config 磁盘缓存 + 判定管线纯函数 + 返回 replacement 或 undefined，不触碰任何 pi/ctx 方法） | **排除** | 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout、无注册时捕获旧 ctx/pi 的回调——message_end handler 逐调用入参、同步执行、返回值即结果（无 await / 无 fire-and-forget Promise 链）；配置消费走 llm-shared loadConfig 磁盘读（mtime 热重载，与 pi 对象零耦合，同 network-proxy 排除理由） |
| **provider-aggregation** | index.ts 唯一 `pi.on("session_start")`（handler 内：读 routes 配置对账重注册 + `ctx.modelRegistry` 解析 contextWindow，全同步链、await 于 session 生命周期内）；route 回调（`evaluateAndRoute`：配置 mtime 重读 + 额度缓存读 + `ctx.modelRegistry.find`）由 pi 在每次请求发起时同步求值，ctx 是 pi 逐请求注入的当前代引用；quota-watch arm.ts `recordRunningWatch` 的 detached CLI 子进程退出边沿（`child.on("exit")` → `handleChildExit` 读盘 + 状态机 + 投递 → `deliverWatchFinished` → `port.deliver`，delivery-port 内核 `pi.sendMessage`——spawn detached 运行时长小时级，session 替换/关闭后子进程退出仍会开跑；C-pi-17） | **排除**（session_start / route 两点零命中；quota-watch 边沿设计内显式不接 guardStaleCtx，同 delivery-port 行） | session_start / route 普查三模式零命中：无 `ctx.compact`、无 setInterval/setTimeout（配置生效三时点均为事件/请求驱动，ADR-0192）、无注册时捕获旧 ctx/pi 的异步回调——route 回调的 ctx 逐请求注入（同 canvas 工具 execute 判例），session_start handler 同步执行且不跨 await 持有 ctx；无无人接 rejection 形态（route 抛错是 pi 契约内失败路径，留在虚拟模型消息上）。quota-watch 退出边沿是跨 session 生命周期存活异步回调（C-pi-17 判定对象），链上无裸调捕获 pi/ctx：投递唯一出口 port.deliver，stale throw 由内核 attemptSend catch 收尾为 retain 留 outbox（同 delivery-port 注入口 ①），stale 静默语义见 §4 provider-aggregation 行；生产侧回指注释 = arm.ts recordRunningWatch 退出边沿挂接处（普查 grep 可归因） |

## 4. 「stale 静默语义」判定表（每接入包：stale 时静默意味着什么、用户出路）

| 包:场景 | stale 静默的具体含义 | 用户可见影响 | 恢复路径（用户出路） | 观测（stale 降级日志） |
|---|---|---|---|---|
| **smart-context**：后台压缩完成通知（compact-complete，index.ts 事件回调内经 notices.ts `sendSmartContextAgentNotice`；行号以 grep 为准） | 压缩完成的结果消息不投递——**压缩本身已完成并落盘**（compaction entry 已写入），丢的只是结果通报 | 压缩后无「后台压缩完成」消息；上下文实际已压缩，可继续工作 | 无需恢复；对压缩效果有疑虑可手动 `/compact` 或 `compact_context` | `~/.pi/agent/logs/`（TAIJI_AGENT_DEBUG=1）：`compact complete notice skipped (stale ctx)` |
| **smart-context**：后台压缩失败通知（compact-failed，`index.ts:222`） | 压缩失败的告警消息不投递——用户不知道该轮后台压缩失败了 | 上下文未变化（放弃落盘无副作用），只是没有失败提示；后台熔断计数照常推进，连续失败 3 次后自动触发暂停（工具路径不受影响） | 稍后重试 `/compact`；反复失败查 smart-context 配置 | 同上：`compact failure notice skipped (stale ctx)` |
| **smart-context**：后台压缩落盘段（compact-handler.ts `persistBackgroundCompaction`） | 放弃落盘——生成的摘要不写入 session（不产生 compaction entry），已花费的生成费用沉没；续段回报 dropped，熔断计数不动（会话态失效类放弃，非生成质量问题） | 上下文未压缩，也没有完成/失败通知（通知链路同一 stale 窗口内同样降级）；下轮 agent_settled 越线会在新 session 重新触发 | 无需恢复；用户在替换后的新 session 内继续对话即正常触发 | `background compaction persist skipped (stale ctx, sessionId=…)`（debugLog，TAIJI_AGENT_DEBUG=1 落盘） |
| **smart-context**：agent_settled 阈值提醒 | 一次性越档提醒不投递——fired 标记已置位（旧代闭包内），该提醒本次不重发 | 少收一条「上下文将满」提醒；下轮 settled 若仍在同一 session 会重新评估（标记随 session 重建） | 用户可主动 `/compact`；切回该 session 后提醒机制随新代重建正常工作 | 同上：`threshold reminder delivery skipped (stale ctx)` |
| **smart-context**：model_select 两处通知 | 模型可用性变化/downshift 提醒不投递（用户切了 session，通知对旧 session 无意义） | 无实际影响（通知对象是已离开的 session 上下文） | 无需恢复 | 同上：`switch/downshift notice delivery skipped (stale ctx)` |
| **plan**：compact 隔离 `onComplete`/`onError`（已退役） | 场景已随 D-B1-6 形态砍除（回调通道不存在，无检查接入）；现 complete 投递在 plan 工具 execute 的同步链内执行，session 活跃，无 stale 窗口 | — | — | — |
| **scheduler**：tick stale 自停（retireStaleTimer） | 泄漏 timer 自停退场，旧代 runtime 不再调度——任务持久化（append-only op）不受影响，新一代 runtime 的 session_start 已接管调度 | 无感知（调度由新代接管；旧代自停正是防「任务双投递」） | 无需恢复 | `tick stopped: stale extension ctx (session replaced); timer self-retired`（warn，行为同迁移前） |
| **structured-output**：terminal teardown | 跳过优雅 abort/shutdown——该 workflow 子进程的存在意义已随 session 替换消失 | 无感知（父进程按既有失败路径处理） | 无需恢复 | stderr（runtime 的 pi tee 可见）：`terminal teardown skipped (stale ctx, session replaced)` |
| **subagent-workflow**：notifyDone 完成通知（port 缺席降级直发） | 降级直发的完成通知（workflow-result 消息 + `__gui__` 渲染数据）不投递——**run 本体已终态写入**（jsonl-run-store 持久化 + session 历史的 workflow 工具调用 entry 不受影响） | workflow 结束时无完成通知消息；用户可从 session 历史 / 工具结果看到 workflow 结果（status/trace 持久化内容） | 重新打开该 session 查看 workflow 工具调用记录；或重跑 workflow | `~/.pi/agent/logs/`（`subagents` 通道）：`workflow completion notice delivery skipped (stale ctx)`（含 runId） |
| **subagent-workflow**：workflow next 托盘 widget 推送（`pushWorkflowNextTray` 的 `setWidgetDual`） | 当次 widget 推送跳过——**投影本体已落盘**（workflow run 状态经 WorkflowService 持久化，托盘只是投影视图）；session_shutdown 的 detach 已把 `trayCtx` 置 null，旧代 ctx 不触碰 | 托盘 widget 停在上一帧（或该 session 已关闭，无托盘可言）；重新打开该 session 时 session_start 会重新 attach 并首推当前投影 | 无需恢复；重新打开该 session 即刷新托盘（或等下次引擎边沿推送） | `~/.pi/agent/logs/`（`workflow-next-tray` 通道）：`widget push skipped (stale ctx)`（非 stale 推送失败仍是 `widget push failed; will retry on next engine edge`） |
| **provider-aggregation**：quota-watch 唤醒/失败消息投递（arm.ts detached 子进程 `child.on("exit")` 边沿 → `handleChildExit` 读盘 + 状态机 → `deliverWatchFinished` → `port.deliver`；C-pi-17） | 唤醒/失败消息当轮不投递——守望本体已终态落盘（watch.json 终态 + delivered=false 留对账），消息留投递端口 outbox（retain），session_start / agent_settled / input 三边沿对账补送按幂等键 `quota-watch:<sessionId>:<startedAtMs>` 判重，无消息丢失 | session 替换/关闭后子进程退出，当次收不到唤醒/失败消息 | 用户出路 = 下次会话边沿自动补送（无需操作）；守望终态可经 watch.json 与 /quota-wait 状态查询核对 | `~/.pi/agent/logs/`（provider-aggregation 通道）：投递失败/端口缺席 warn 留痕 + retain 收尾（delivery-port 内核 onSendFail）与对账补送留痕 |

**分诊词退化的统一语义**（D1 降级声明）：pi 升级改掉 stale 文案且 PS-30 门禁未及时更新时，检查退化为「非 stale 判定 → 全部上抛」——回到与 E1 相同的崩溃链路（有 pi-crash log 取证，不更危险），门禁报红提示同步 `STALE_CTX_MARKER`。

## 5. scheduler 迁移的三件套语义等价对照

| 三件套 | 迁移前（原地实现） | 迁移后（guardStaleCtx） | 等价性 |
|---|---|---|---|
| 代际前置检查 | interval 回调首行 `if (this.isCtxStale?.()) { this.retireStaleTimer(); return }` | 检查前置检查 `isCtxStale` 命中 → `onStale`（=retireStaleTimer）且 tickScheduler 不执行 | 等价：retire 调用点从前置分支移入检查 onStale；tick 不执行；`tick stopped` warn 口径不变（runtime.test.ts「U1: stale 错误 → warn "tick stopped" + timer 自停」「代际翻转后泄漏 timer 在下个 tick 前置检查自停」测试锚定，迁移后复跑通过） |
| catch 分诊 | `void this.tickScheduler().catch(err => this.isCtxStale?.() \|\| msg.includes(STALE_CTX_MARKER) ? retireStaleTimer() : warn('tick error'))` | 检查对 async fn 的 rejection 用同一谓词分诊：stale → onStale；非 stale → 原样 reject → 外层 `.catch` warn `'tick error'`（`toErrorMessage` 与原 `err instanceof Error ? .message : String()` 同实现） | 等价：分诊谓词字面一致（代际主判 \|\| 文案兜底）；非 stale 的 warn 调用点从检查内移至检查外 .catch，文案与「不终止调度」语义不变（runtime.test.ts「U2: 非 stale 错误 → warn "tick error" 且调度继续」「isCtxStale 注入但返回 false + 非 stale 错误 → warn "tick error" 且调度继续」「isCtxStale 返回 false 但错误文案含 stale 片段 → 文案兜底仍自停」锚定） |
| retireStaleTimer 自停 | 私有方法：warn `tick stopped: stale extension ctx (session replaced); timer self-retired` + 幂等 `stopScheduler()` | 未改动 | 完全一致 |
| STALE_CTX_MARKER 常量 | 本模块字符串常量 | 改为 import pi-ext-kit/guards 的共享常量（同一字面量） | 值不变；文案稳定性责任上移到 PS-30 门禁 |

## 6. P-guard-holds 探针执行记录（pi CLI RPC 实测，⛔ 交付门）

**执行环境**：2026-09-09，本机 pi CLI 0.84.0（RPC 模式；stale 文案与 workspace 实装 0.84.4 一致，已先行核对全局安装的 runner.js :352 invalidate 默认 message）；模型 `<本机可用模型>`（真实 LLM）；dev extension 直挂 `extensions/universal/smart-context`；`PI_CODING_AGENT_DIR` 指向 mkdtemp 临时目录（凭据文件复制 + 低阈值配置 `reminderThresholds: [100,200,300]`，对齐 A10 阈值校准法——压缩触发范围在测试配置内构造，链路全真实）+ `TAIJI_AGENT_DEBUG=1`；session-dir 为临时目录，实测后整体删除。

**场景 1（P-guard-holds 主场景，stale）**：stdin JSONL 发 `prompt` → 模型调用 `compact_context`（tool_execution_end isError=false，工具返回「压缩已启动」）→ 3 秒后发 `new_session`（session 替换，runner invalidate）→ 10 秒后发 `get_state`。

结果 **PASS**，四项断言：

```
pi_alive_get_state_replied=true          # RPC 连接存活，pi 进程未退出
guard_degradation_log_found=true         # 检查降级日志落盘（见下）
stale_assertActive_surfaced=false        # 无 assertActive 堆栈浮出（stdout/stderr 事件流均无）
pi_exited_before_assert=false
VERDICT=PASS
```

检查降级日志（`<agentDir>/logs/smart-context-2026-09-09.log`，两条）：

```
2026-09-09T16:48:09.641Z [debug] compact failure notice delivery skipped (stale ctx): This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload. ...
2026-09-09T16:48:37.243Z [debug] compact failure notice delivery skipped (stale ctx): This extension ctx is stale after session replacement or reload. ...
```

触发路径与 E1 实锤堆栈（`assertActive → sendUserMessage → onError`）完全同构：session 替换后 compact 的 `onError` 回调触发，回调内 `pi.sendUserMessage` 命中 stale ctx 同步 throw——未检查前即 9/3 的 pi exit 1；检查捕获后静默降级，pi 进程存活。同一场景连续两次触发（两次 compact 尝试）检查均拦截。

**场景 2（A2 负面验证，不切 session）**：同配置、大背景文本 prompt（推上下文过 pi 压缩门槛 20K tokens，filler ≈27K tokens）→ `compact_context` 执行 → 不切 session → 等待压缩完成。

结果 **PASS**：

```
compact_context executed=true
compact RESULT message observed (onComplete steer arrived)   # onComplete → pi.sendUserMessage('[smart-context] 压缩完成…') 正常注入对话流
pi_alive_get_state_replied=true
VERDICT=PASS
```

检查不改变正常路径：onComplete 回调在同一检查包裹下正常完成「结果消息投递」。

**与设计 A9① 的对齐**（crash-resilience §4 验收表，该设计文档已删除 git 可追溯）：场景 1 + 场景 2 合并覆盖 A9① 断言的实质两面——场景 1 以 pi CLI RPC 直跑（不经 taiji）验证错误路径（stale 静默降级、pi 进程存活、无 assertActive 堆栈浮出），场景 2 验证正常路径零行为变化（onComplete 结果消息正常投递）——即「pi 行为无任何变化（ext-guards 检查只在错误路径生效）」的正反两面均有实测。

**已知边界（如实记录）**：① 本机全局 pi 为 0.84.0（workspace 实装 0.84.4），文案已核对一致；0.84.4 侧由 PS-30 静态探针（CI 内检查，pi-ext-kit 包测试全绿）覆盖。② 一轮 stale 补充场景中模型未配合调用 compact_context（LLM 行为波动，非检查问题），未计入判定——判定以上述两场景为准。③ pi 原生 compact 有 `Nothing to compact (session too small)`（keepRecentTokens 默认 20000）门槛，实测用大 prompt 构造跨过；`settings.json` 的 `compaction.keepRecentTokens` 覆盖在 0.84.0 CLI 下未生效（键被忽略，原因未深查），如实登记。

## 7. Blockers（清单外疑似风险，待主 agent 裁决）

1. **subagent-workflow `notifyDone`**（`src/interface/helpers.ts` :150 `pi.sendMessage`，调用链 `src/index.ts` :248 `onRunDone`）：workflow 完成链路异步触发，不在 pi `emit()` catch 内、无自有 try/catch——session 替换窗口 stale 即同 E1 机制崩 pi。同链路家族的 `session-lifecycle.ts` sendDelivery 依赖注入封装同判。超出本单元授权包清单（structured-output / pending-notifications），未改动，建议作为后续单元接入 `guardStaleCtx`。
   **【已完成 2026-09-09】**两处均已接入 `guardStaleCtx`（`subagent-workflow:notifyDone` / `subagent-workflow:sendDelivery`，stale 静默语义判定见 §4），单测锁定 stale 静默 / 非 stale 上抛 / 正常路径透传三面——notifyDone 检查组现役载体 = `src/__tests__/workflow-notify.test.ts`；sendDelivery 检查组随波 2 账本退役删除（被测装配 seam 已删除，port 形态对位锁面迁移至 pi-delivery-port 套件，见 session-lifecycle.test.ts 文末退役注记）。
