# Subagents 架构（现状 SSOT）

> **本文件定位**：subagent 体系的**结构导航页**——回答「这套能力现在由哪些包组成、各包边界在哪、关键机制落在哪个模块」，并指向各主题的权威文档。机制细节不在本文件展开（避免与设计文档双源漂移）。
>
> **最后校准**：2026-12（workflow 域重做 next 落地 B1–B6）：core 增 `src/workflow/`（`domain/` 纯函数 + `application/` + `engine/` + `persistence/` + `sandbox/`，barrel 子出口 `./workflow`），shell 增 `src/workflow/`（装配 / 工具 workflow_run·workflow_control / 命令 / 托盘 / 生命周期 / effect 注册表），旧 workflow 实现与旧 runtime 投影 / renderer 接线已删除、恒走 next，见 §2 两表与 §4 workflow run 状态机 / 介质归位 / 失联清点；2026-12（subagent-domain-redesign M3：`subagent_batch` 批量 tool 与内置 `batch.js` 模板整体退役——工具与执行体一起退（设计裁决①：只退工具会留下 `workflow_run` 指向已删模板的同款失效路径）；并行派发 + 结果聚合的唯一通道 = `subagent_start` 的 `group` 组追加机制，见 §4 组追加聚合行；历史会话 toolCall 渲染的 `WORKFLOW_TOOL_NAMES` 收录不变）；2026-11-24（批量执行体专用化落地后复核——`subagent_batch` 的执行体从通用 fan-out 模板切到专用 `batch` 模板（无 aggregate 归约节点，结果原样全量带回），收集语义收敛为 `workflows/_shared/batch-collect.cjs` 单实现（两模板共用，防谓词/截断阶梯漂移）；固定执行体改按 core 内置绝对路径解析（project 级同名 workflow 遮蔽不到，MF-1），见 §2 包拓扑行与 §4 批量编排行）；2026-10-24（subagent-observability 落地后复核——轮回执事实化（停因存引擎原值 + FailureCause，[ADR-0158](../../adr/decisions.md)）+ run 终局吸收成员交付 partially_succeeded（[ADR-0159](../../adr/decisions.md)）+ 轮应答契约与攒批窗退役（[ADR-0160](../../adr/decisions.md)）+ 失联清点合并进 run 级清点（[ADR-0161](../../adr/decisions.md)），见 §4 状态单一真源 / 轮回执 / 失联清点 / 批量编排 / 结果通知各行）；2026-10-18（relay-spawn-transport M3 落地后复核——托管态引擎由 runtime spawn、extension 只做 control 客户端；§1 拆 managed/standalone 两形态）；2026-09-29（workflow-run-resume-revision 落地后复核——run record 单源收敛 + 生命周期四态/中断暂停态 + phase 状态机 + 事件词对齐 pi + 终局编排单一入口 + resume 断点续跑，见 §4 状态机两行 / 介质归位行与 [ADR-0082](../../adr/decisions.md)）；2026-09-27（W2 状态机收敛登记后复核——run 五态机唯一权威 + outcome 四值 + record 意图原语即状态机 + manifest 三态派生视图口径 + abandon 注销差集已接受代价，见 §4 状态机两行与 [ADR-0080](../../adr/decisions.md)）；2026-09-26（W1 介质归位落地后复核——run/record 运行态移出主 session JSONL：运行日志 唯一事实源 + 注册/终态两条 v2 条目 + state/manifest 落盘汇总（不用重放事件流就能直接读） + 收编统一恢复 + 保留窗口清理，见 §4 介质归位行与 [ADR-0094](../../adr/decisions.md)）；2026-09-16（collect / sync 批机制整体退役后复核——`service/` 收敛为六聚合、persistence 去 `sync-rebuild`、assembly 去 `collect-coordinator`；新增 `subagent_batch` 批量 tool 与 fan-out 模板现状条目，见 §2 与 §4 批量编排行）；2026-09-13（永久会话模型落地后复核——状态机两态化 / `.state` 回执化 / in-flight 推送链重挂 / worktree-reconcile 拆分；同日 execution/ 顶层 51 文件按变化原因落入子目录——persistence / notify / worktree / ui / lifecycle / assembly，目录镜像本表分组，顶层仅留 subagent-service.ts 装配壳（exports 语义子入口物理位置 = execution/engine/paths.ts 与 execution/engine/engine-discovery-scan.ts）；2026-09-11 校准的包拓扑仍有效，见 §7 历史沿革）。
> **历史**：本文件此前描述的是 M0 拆分前的**单包三层实现**（TUI / Runtime / Core 全在 extension 内，`session-runner.ts` / `session-factory.ts` / `executor` 等文件）。那些结构已随 core 抽包、引擎协议化、双轨收敛退役，对应实现迁至 `packages/subagent-core` 与两个引擎包（见 §7 历史沿革）。

---

## 1. 包拓扑

subagent 能力现由 5 类包协作；宿主到引擎的连接按 transport 分两种形态（契约 = core `execution/engine/client/transport/types.ts` 的 `EngineTransport`）：

- **managed（托管态，`TAIJI_SUBAGENT_CONTROL_SOCKET` 非空）**：宿主 pi → runtime control socket（control 消息，`engine_frame` 为引擎协议信封）→ engine（stdio NDJSON）。引擎由 runtime spawn，extension 只持有控制客户端，不持有引擎子进程句柄。
- **standalone（无 control env）**：宿主 pi → engine（stdio NDJSON + engine-protocol v1）。extension 直接 spawn 引擎，pidfile / reaper 仅该形态注册。

```
┌───────────────────────────────────────────────────────────────────────┐
│ shell（宿主进程内）                                                     │
│  extensions/universal/subagent-workflow   @zhushanwen/pi-subagent-workflow │
- 工具范围 / 命令 / TUI 渲染 / injectors / 宿主端口实现                 │
└──────────────────────────────┬────────────────────────────────────────┘
                               │ 经 core barrel（semver 契约范围）消费
┌──────────────────────────────▼────────────────────────────────────────┐
│ host core（宿主进程内）                                                 │
│  packages/subagent-core                @zhushanwen/subagent-core        │
│   - execution/（执行·记录·通知域 + 引擎子域）                            │
│   - workflow/（workflow 域：domain 纯函数 + application + engine + persistence + sandbox）│
│   - orchestration/（workflow 脚本资产面：发现/加载/registry）             │
│   - core/（宿主端口）+ shared/（零依赖原语）                             │
│   - transport/（LocalEngineTransport / RuntimeEngineTransport）         │
│   - 通过 HostServices 端口反向依赖宿主（禁 pi SDK：闭包红线）             │
└──────────┬───────────────────────────────────────────┬────────────────┘
           │ standalone：直接 spawn（stdio）           │ managed：control socket
           │                                           │ hello / engine_open / engine_frame 信封
           │                         ┌─────────────────▼──────────────────┐
           │                         │ runtime（独立进程，引擎 spawn 权）  │
           │                         │  packages/runtime/src/infra/        │
           │                         │  subagent-control/                  │
           │                         │  control-server / mirror / tee      │
           │                         └─────────────────┬──────────────────┘
           │                                           │ spawn（stdio + fd3 raw mirror）
┌──────────▼───────────────────────────────────────────▼──────────────────┐
│ engine（独立子进程）                                                    │
│  packages/pi-subagent-cli      @zhushanwen/pi-subagent-cli              │
│  packages/zcode-subagent-cli   @zhushanwen/zcode-subagent-cli           │
│   - 协议 server + 引擎适配（pi：spawn pi 子进程；zcode：app-server RPC） │
└──────────────────────────────┬────────────────────────────────────────┘
                               │ 协议 + 契约类型闭包
┌──────────────────────────────▼────────────────────────────────────────┐
│ contract                                                               │
│  packages/subagent-engine-sdk  @zhushanwen/subagent-engine-sdk          │
│   - protocol/（方法/载荷/反向通道）+ port-contract + env/spawn/control-env │
│     agent-event-reducer（事件 reducer）/ kill-chain / nesting-guard / ui-* + node-executor + paths │
└────────────────────────────────────────────────────────────────────────┘
```

managed 形态的 runtime 侧落点 = `packages/runtime/src/infra/subagent-control/`（control-server / mirror / subagent-tee / engine-launch-env / frames / paths）。

## 2. 各包职责与关键模块

### 2.1 shell — `extensions/universal/subagent-workflow`

宿主进程内的薄壳。**不含执行运行时**（已迁 core），职责 = 注册 + 宿主适配 + 渲染。

| 路径 | 职责 |
|---|---|
| `src/index.ts` | 组合根（装配点）：注册 subagent / message_manage 工具 + /subagents 命令 + messageRenderer + 级联事件；接线 core 宿主端口（`configureCore` / `configureNotifyDomain`）与 injectors；workflow 域经 `mountWorkflowNextDomain` 一次性挂载（见下）。被派发子代理进程在 `isDispatchedChildProcess()` 早返回（早于 `setupWorkflowListInjector` 与 `mountWorkflowNextDomain`），只装配 identity 生命周期，不注册 `workflow_run` / `workflow_control`，也不注入 `<available_workflows>` |
| `src/session-lifecycle.ts` | 会话生命周期装配 seam（bootstrap seam）：让测试注入 fake 依赖验证装配行为，不必挂载整个组合根 |
| `src/workflow/` | workflow 域装配（`mountWorkflowNextDomain` 在 `src/index.ts` 定义并一次性挂载，恒挂 next；`index.ts` 为本目录装配面 barrel）：`assembly-slot.ts`（进程级装配槽 `GLOBAL_SLOT_KEYS.workflowNextAssembly`——同进程 factory 重跑〔含 pi reload 重求值〕复用同一 `WorkflowEngine` 单例，引擎与 run log 单写者一一对应；C-ext-23）、`assembly.ts`（装配入口：引擎 + 端口 + 生命周期）、`ports.ts`（九必需端口兑现：resolveModel / dispatchAgent / hasEffect / runEffect / registerPending / unregisterPending / deliverSettlement / areFrontierStepsReleased / workspace，另可选 log）、`tools.ts`（workflow_run / workflow_control）、`commands.ts`（`/workflows` 与 `/subagent-model`）、`lifecycle.ts`（session_start 探活只读 / session_shutdown 按 reason 分支 / session_tree → interruptRunningRuns / 终局通知幂等补投）、`tray.ts`（托盘按 `ops` 投影）、`effect-registry.ts`（内置 effect handler + createEffectPort）、`event-publisher.ts`（run 事件推送 marker 通道，domain=workflow-next）、`engine-baseline-state.ts` / `untrusted-text.ts`（injector 共享态）、`model-params.ts` |
| `src/host/pi-host.ts` | pi 宿主端口实现（`HostServices` 的 pi 侧兑现），核心抽包时的宿主契约落点 |
| `src/injectors/` | 提示注入器：engine-awareness / model-list / resource-list / subagent-list / workflow-list |
| `src/interface/` | 注册胶水与展示，按职责分五子目录：`command/`（slash 命令壳与命令参数解析：subagents / command-actions / subagent-model）、`format/`（纯格式化与展示口径：format / id-preview）、`gui/`（GUI 协议映射与宿主消息/组件适配：gui-mappers / bg-notify-render / group-notify-render / subagent-actions / tray-widget / tray-widget-dual-segment）、`tool/`（pi tool 定义与执行期共享构件：subagent-tool / message-manage-tool / tool-render / tool-result / tool-shared / subagent-tool-schema / reentry-guard；workflow 域两工具在 `src/workflow/tools.ts`）、`tui/`（终端视图与零件：tui-kit / list-view / list-component / list-shared） |

### 2.2 host core — `packages/subagent-core`

宿主侧执行/记录/通知/编排的全部运行时。消费契约 = `src/index.ts` 的 barrel（D5 定稿：exports 面即 semver 契约，收窄不放宽）。

| 子域 | 内容 |
|---|---|
| `src/execution/`（顶层） | 装配壳 `subagent-service.ts`（唯一直接留顶层的执行域文件——装配点入口）+ `service/`（六聚合：`session-baselines` / `subagent-lifecycle` / `subagent-access` / `workflow-dispatch` / `run-orchestration` / `chat-rounds`（Continuation 协作范围聚合，自 run-orchestration 拆出）+ `service-bootstrap` / `service-constants`） |
| `src/execution/persistence/` | record 持久化轴：`subagent-store.ts`（内存 + 磁盘重建容器，意图原语唯一写入口 C-data-20；H4 三轴拆分后 = 容器 + 原语对外接口 + D7 写侧收敛本体，三轴实现拆至 `subagent-store-terminal.ts`（终态原语轴）/ `subagent-store-turns.ts`（轮次簿记轴 + SubagentEventsWriteFace 事件写侧接线层——record 事件文件追加与 v2 两条登记条目写侧的共享基础设施）/ `subagent-store-rebuild.ts`（重建与派生视图轴，v2 条目对读入 + 磁盘重建单规则）——轴文件经 ctx 注入写侧，检查白名单覆盖 store 家族）、`subagent-execution.ts`（唯一状态对象与 CAS）、`subagent-finalize.ts`、`subagent-entry.ts`（subagent-record 族条目契约单源：v2 注册/终态两条目，v2-only 判别）、`subagent-events.ts`（record 事件文件 `<sa-id>.events`——六类事件词表（[bound 事件退役] 锚字段并入 created / 落定类事件，旧 bound 行第四代兼容读折算）+ seq 分配 + fold/tail 原语，唯一事实源）、`event-tail.ts`（事件流 tail 增量读取原语：watch/offset 续读/坏行宽容——run 与 record 两域共用）、`state-marker.ts` / `alive-store.ts`（轮终回执与写权声明 sidecar）、`manifest-store.ts` / `sessions-index.ts` / `session-reconstructor.ts`（持久化——manifest/state 均为 运行日志 fold 的落盘汇总（不用重放事件流就能直接读），`*.events` 清理走统一保留维护轮）、`engine-artifact-gc.ts`（引擎产物 TTL 回收定时器：worktree `.patch` 孤儿清扫；子代理会话文件族的回收归 runtime 删主会话级联 session-content-cascade，ADR-0133）、`run-state-evidence.ts`（run 终局证据判定核 `findRunSettlementEvidence`——新域 run log `<stateDir>/<runId>.jsonl` 的 `run.settled` 三态判定（runId 先过 `isWorkflowRunId`，非 `wf-` 格式 → missing；文件缺失/读错保守按 running），枚举与对账 sweep 共用；统一保留维护轮 `runRetentionMaintenanceSweep`——子代理 `.events` 事件文件 fold 终态资格判据 + 30 天保留窗口，manifest 永不随裁） |
| `src/execution/notify/` | 通知轴：`notifier.ts` / `notify-host.ts`（投递经 `extensions/universal/notify/src/delivery-port` 确认式送达） |
| `src/execution/worktree/` | worktree 隔离轴：`worktree-manager.ts` / `worktree-git-ops.ts` / `worktree-reconcile.ts` / `worktree-registry.ts`（worktree 隔离与归档重建对账） |
| `src/execution/ui/` | 反向 UI 通道轴：`dialog-queue.ts` / `ui-channels.ts` / `ui-interaction-model.ts` / `ui-request-handler-factory.ts` / `ui-request-observability.ts` |
| `src/execution/lifecycle/` | 生命周期轴：`lifecycle-predicates.ts` |
| `src/execution/assembly/` | 装配与动作编排轴：`conversation-continuation.ts`（chat→run 统一，H1 唯一新增组件）、`subprocess-agent-runner.ts`（workflow 域 run 入口）、`subagent-actions-core.ts`、`agents-assembly.ts`、`agent-registry.ts`、`agent-result-mapper.ts`、`concurrency-pool.ts`（background 并发与优先级排队）、`cold-lookup.ts`、`host-mode.ts`、`config.ts`、`model-resolver.ts`、`model-config-service.ts`、`stream-sink.ts`、`best-effort.ts`、`channel-registry-access.ts`、`path-encoding.ts`、`session-context-resolver.ts`、`session-pending.ts`、`workflow-state-root.ts`、`types.ts` |
| `src/execution/engine/` | 引擎接入面：发现（`engine-discovery-roots` / `engine-discovery-scan` / `engine-inspect-package` / `engine-manifest`）、注册与路由（`registry` / `routing` / `types` / `port`）、`client/`（`client-options` / `engine-client` / `mirror` / `pid-file` / `reaper` / `remote-engine` 协议客户端 / `reverse-router`）、`common/`（`capability-gate` / `kill-chain` / `nesting-guard` / `persona-router` / `session-view-*` / `data-dir`）、`host/`（`host-ui-endpoint` / `pi-host-binding` / `spawned-children`） |
| `src/execution/registry-reconcile/` | 注册表对账清扫：pending 注册差集补发注销（`reconcile-sweep` / `sweep-binding`） |
| `src/workflow/` | workflow 域（重做 next；barrel `workflow/index.ts` + 子出口 `./workflow`）：`domain/`（类型 `types.ts` / 8 类事件 `events.ts` / 状态机 `WORKFLOW_RUN_MACHINE` + `transitionRunStatus`（machine.ts）/ 纯事件应用 `applyEvent` + `replayRun`（apply.ts）/ ops + resumability / model-resolve / input-hash / replay-order / derive / ids）、`application/`（`workflow-service.ts`、`run-view.ts` 视图派生、`errors.ts` `WorkflowOpError` 10 码闭集、`effect-registry.ts`）、`engine/`（`WorkflowEngine`、`RunActor`、`ports.ts`、`ownership.ts` 三态 owner 判活、`run-lock.ts` 跨进程锁）、`persistence/`（`paths.ts` 路径推导、`run-log-store.ts` 单写者 + 严格读 + 持锁尾修复、`spill.ts` 大结果外置、`run-repository.ts` 唯一写事务 `mutateRun`）、`sandbox/`（`static-check.ts` `checkScriptStatic` 规则集、`worker-script-builder.ts`、`worker-host.ts`、`worker-protocol.ts`） |
| `src/orchestration/` | workflow 脚本资产面（执行/存储/沙箱归 `src/workflow/`，不经本域）：`config-loader`（workflow 发现/加载/mtime 缓存）、`workflow-script-registry-impl`（registry 契约实现 + `WorkflowScript` 实体 + 按路径加载）、`script-syntax`、`agent-opts-resolver`、`models/` |
| `src/core/` | 宿主端口与日志（`host-services` / `notify-ports` / `logger` / `error-message`） |
| `src/shared/` | 零依赖原语（`agent-event` / `atomic-write` / `injection-render` / `timer-delay` / `schema-jsonify` / `resource-discovery` 等） |

外部消费者形态：workspace 走 TS 源码，npm 走 dist（ESM + CJS 双形态）——细节见 `package.json` 的 `exports` 与 D5 说明。

### 2.3 engine — `packages/pi-subagent-cli` / `packages/zcode-subagent-cli`

两个独立引擎进程，各自实现同一份 engine-protocol v1 契约：

- **pi 引擎**：spawn `pi` 子进程（RPC 模式），stdout pump 解析事件、握手取 session 身份、子代理身份 env 写回（`applyIdentityEnvToChildEnv`）；`base-tool-enhance` 等扩展负责子进程侧行为。
- **zcode 引擎**：只走 app-server RPC（禁 CLI spawn 链，约束 C-ext-20），共享宿主 HOME，会话库隔离到独立 sqlite（不进 GUI 侧边栏）。

两包均只依赖 SDK（不依赖 core），保证引擎侧无宿主耦合。

### 2.4 contract — `packages/subagent-engine-sdk`

跨进程契约与两侧共用的零依赖原语。协议范围按「可序列化」收窄（`protocol/` 子入口），进程内类型与端口契约走主 barrel。

## 3. 协议范围（engine-protocol v1）

正向方法恰好 9 个（`packages/subagent-engine-sdk/src/protocol/methods.ts`）：

`initialize` · `probe` · `run` · `cancel` · `read` · `listModels` · `validateModel` · `dispose` · `ping`

反向通道（引擎 → 宿主）覆盖进度与交互：`host/streamDelta`（增量文本）、`host/askUser`（UI 请求）、`host/childSpawned`（子进程注册）、`host/childStateChanged`（任务子进程生命周期上报，C-pi-16）等。chat 域独立协议范围（原第 9 通道 `host/roundLifecycle` 与 `interact` 方法）已随 H1（[subagent-chat-run-unification.md](../../architecture/subagent-chat-run-unification.md)）退役：续聊轮 = 新 run + resume 锚点（`RunParams.resume`），轮活性经 run 事件通道既有事件（含 `activity` 变体）与 run 终态应答承载（约束 C-proc-13，authority 已改挂该设计）。manifest conversation 位语义随永久会话模型增 `cold` 值（zcode 冷恢复：resume 读 + 新 session 注入，无热 steering）；capability gate 判据仍 `=== 'unsupported'` 拒绝（`true`/`cold` 均放行，[subagent-permanent-session-model.md](../../architecture/subagent-permanent-session-model.md) §3.2.6）。

`run` 的上下文（`RunContextParams`）承载每次运行的定位信息：`mainSessionId`（子代理身份 env 的根会话权威源）/ `sessionDir` / `sessionFile`（宿主派发即生成的 pi session 绝对路径，fresh run 经 `--session <path>` 新建并保留显式路径）等，`run.params.resume.subagentId` 承载 record 关联键——引擎据它写回子进程身份 env（`applyIdentityEnvToChildEnv`），不靠 env 继承。[池抽象降级 2026-09-13] 原 `ctx.poolKey` 字段与 `host/poolResolved` 反向通道（第 8 通道）已删；[permission 通道退役 2026-09-13] `host/permission` 骨架已删（两引擎 `permissionMode=native` 零 emit、core 零注入），反向通道现为 7 条（含孙 pi Host Bridge bootstrap 通道 `host/openHostBridge` / `host/bridgeReady`；host/handleReady 已随 handleReady 退役删除——pi 派发即知 sessionFile / zcode 锚走 run 应答 handle）。zcode 锚回填时机 = 回合末（run 应答到达）：首回合运行中 engineHandle 未回填（`parseEngineHandle` 返回 undefined），drawer 历史落 outcome-only（task + 终态文本）；续聊回合运行中 engineHandle 停留上一回合锚。[引擎事件流水退役] 原「首回合运行中走 core ②级 运行日志 派生」表述已按代码事实更正（②级重放链已删）。

## 4. 关键机制（落点索引）

| 机制 | 落点 | 说明 |
|---|---|---|
| 状态单一真源 | `persistence/subagent-execution.ts` + `persistence/subagent-store.ts` | 内存 record 与磁盘重建两条通路共用同一 reducer；状态词表三维正交（[ADR-0080](../../adr/decisions.md)）：lifecycle 维 `SubagentStatus` 两态（`running` / `idle`，[永久会话模型](../../architecture/subagent-permanent-session-model.md)——closed 终态概念删除，cancel/close 转为意愿动作：中断当前轮 / 收起归档；`ClosedReason` 存读写兼容位（写侧遗留终态原语 `trySettleLegacyClosed`/`completeLegacyClosed` 两生产者——D7 例外族——继续写本字段）随 W4 sunset）× 停因维 `StopReason`（轮回执上一轮停因——[ADR-0158](../../adr/decisions.md) 事实化后只存引擎原值 stop/error/aborted 与宿主中断族事实词，推断值 completed/failed 降为派生展示词，见 §4 轮回执行）× 结果维 outcome（`TurnOutcome` 独立实体字面量 `completed/failed/cancelled`——原 `Exclude<RunOutcome,"interrupted">` 派生别名随 [ADR-0082] interrupted 移出 RunOutcome 取消，写入值不变）。翻边判定收进 `permanentSessionStatusMachine` 机器声明（`execution/domain/subagent-status-machine.ts`，@zhushanwen/state-machine，[ADR-0152](../../adr/decisions.md)）——意图原语族仍是唯一写入口（C-data-20），表外拒绝经原语转 return false（两态 CAS 语义保形）；说谎签名 `tryTransition`/`completeRecord` 以诚实重命名收编为 `trySettleLegacyClosed`/`completeLegacyClosed`（函数体与 CAS 拒绝语义保留，void 丢弃参数删除），legacy 原语随 W4 sunset 退役，对外映射两态（`active` / `idle`，对外映射两态 `SubagentStatus`（running|idle）——函数式 aggregate root，取代旧实现 11 种状态形状 / 6 处 turns 累加器散落（rationale 见 git 历史 subagents/data-model.md，已删） |
| workflow run 状态机 | core `workflow/domain/machine.ts` + `workflow/domain/apply.ts`（事件词表与 seq 单源 `workflow/domain/events.ts`） | 单一状态字段 `status` 五值 `running / interrupted / completed / failed / cancelled`（终态吸收；`outcome` 不是独立字段，只是 `run.settled` 载荷选择器）；`WORKFLOW_RUN_MACHINE` 机器声明 + `transitionRunStatus` 表外 fail-fast（@zhushanwen/state-machine，[ADR-0152](../../adr/decisions.md)）；纯事件应用 `applyEvent` / `replayRun`（不变量 I1–I9，违反抛 `RunInvariantError`），应用边界统一映射 `WorkflowOpError`（10 码闭集）；唯一写事务 = `RunRepository.mutateRun`（live actor 串行队列或跨进程锁内读盘重放后追加）；run log（`<sid>/workflow/runs/<runId>.jsonl`，seq 从 1 严格 +1）是 run 态唯一事实源——中段损坏 / seq 断档 / 首帧缺失 `corrupt_run_log` 硬拒 |
| run/record 介质归位 | run 侧 = core `workflow/persistence/`：run log `run-log-store.ts`（`<sid>/workflow/runs/<runId>.jsonl`，`RunLogWriter` 单写者 + seq 链 + 严格读 `readRunLogEvents` + 持锁尾修复 `repairRunLogTail`）、spill `spill.ts`（完整 StepOutcomeEnvelope 落 `<sid>/artifacts/wf-<runId>-<part>.json`，相对 ref + 内联 sha256）、跨进程锁 `<runLogPath>.lock`（shared/file-lock.ts 目录锁协议，C-data-09）；record 侧 = `execution/persistence/subagent-events.ts` + `subagent-store*.ts` + runtime `services/session/events-projection.ts` | run 态唯一事实源 = append-only run log（8 类事件，无快照不双写）；旧 `.record.jsonl` record 流已退役（ADR-0221），旧 `wf2-*.jsonl` 留盘不读不删、不入新投影（`isWorkflowRunId` 前置拒）；record 侧仍为 `.events` 事件流 + v2 注册/终态两条登记条目（[ADR-0094](../../adr/decisions.md) / [ADR-0082](../../adr/decisions.md)）；写侧检查 = `scripts/check-record-write-surface.mjs` |
| 轮回执 | `persistence/subagent-store-rounds.ts`（markRoundIdle 写点）+ `persistence/state-marker.ts`（内存回执词汇折叠派生） | 轮回执 = 上一轮执行事实快照，由 `subagent-turn-ended` / `subagent-settled` 事件承载（`.state` sidecar 已退场）——`engineStopReason`（引擎停因原值，`ROUND_TERMINAL_STOP_REASONS` = stop/error/aborted，写入判据「没报错 = completed」废除，[ADR-0158](../../adr/decisions.md)）+ 失败分类 `failure`（FailureCause，收尾边沿一次产出，成功轮/被接管轮不写）+ 结果正文（空串 = 无文本输出非异常）+ `promptDisposition`（被接管标注）+ observations；失联清点补写复用停因 `interrupted-by-restart` + `swept` 附注（见 §4 失联清点行）。消费面：查询入口 `lastTurn` 字段（`assembly/subagent-actions-core.ts` recordToListItem）、轮应答通知文案（五分支事实化）、renderer 失败红点判据（红 = `lastTurn.failure` 非空且非 user.cancelled，SSOT = renderer `lib/subagent-bucket.ts`）；占用判据 = `running && stopReason === undefined`（轮回执已写 = 本轮不在途）。`.binding` 身份/统计/世代 sidecar（id→file、mainSessionId、reopenGeneration/lastAbandonedTurn/turns——统计单基准；旧名 `.record-binding` 读侧回落兼容读，写侧只写新名）+ zcode 锚键文件族 `<dbPath>.<sessionId>` 同挂本载体族 |
| 失联清点 | record 半边 = core `service/subagent-lifecycle.ts`（父 shutdown 收起 `interrupted-by-restart`，不终态化）；run 半边 = shell `workflow/lifecycle.ts`（session_start 只读探活：磁盘 running + owner 活性三态显式上报；崩溃残留查询只读，首个变更 op 事务内写 `run.interrupted{owner_process_exited}` 收编；非 reload shutdown / session_tree → `interruptRunningRuns`） | 宿主重启后的清点锚事实不锚时间窗（[ADR-0161](../../adr/decisions.md) / [ADR-0122]）：record 侧判定 = manifest 快照内存态「running 且轮回执未写」+ 宿主代际 pid 探活（孤儿引擎即使存活也已失去事件落盘通道，判失联），命中补写轮回执 + pending 债结清 `lost` + 占用计数摘除，record 会话本体保留（续聊即重建）；run 侧 = run log 折叠（owner 三态 `alive | dead | unknown`，`isOwnerAlive` fail-closed）；无定时器无时间窗（[ADR-0122]） |
| 子代理身份 env 贯穿（递归可见性） | SDK `src/identity-env.ts`（键单源）+ 引擎 `spawn-runner.ts`（写回）+ core `service/session-baselines.ts` / `service/subagent-access.ts`（读者） | 子代理进程判定自身身份与归属：[子代理身份 env 与递归可见性](../../architecture/subagent-identity-and-recursive-visibility.md)。键随 run 参数走协议、由引擎在 spawn 时按 per-run 值写回子 env（不是宿主级 `identityEnv`——引擎宿主长驻、身份每 run 不同）；core 三个读者据此跳过子进程孤儿恢复、建立 ROOT session / root cwd / 嵌套深度 / fork 深度基线，壳据此写 `subagent-identity` 条目 |
| 进程探活 | `persistence/alive-store.ts` | `.alive`（pid marker）= 跨进程写权声明——写侧已全量归 SubagentStore（`writeAliveMarker` 唯一包装 = `acquireWriteLease`，acquire 三时机：sessionFile 锚点确立 / resume 回边 / running 接管；cold-lookup 直写存量已消亡）；release 单出口 = close 收起（`settleOut`）；判活 pid 单判据（[subagent-record-persistence-consolidation.md](../../architecture/subagent-record-persistence-consolidation.md) D3 v7） |
| chat→run 统一 | `assembly/conversation-continuation.ts` | ConversationContinuation = H1 chat→run 统一唯一新增组件（每 chatMode record 一个实例）：`onMessage` 状态迁移（idle → `resumeOrThrow` 万物可续 / 在途轮 D2 打断入队 / 轮间直派）、`dispatchTurnGuarded` 每轮派发（载荷组装 + 轮活性守护挂载 + 经泛化主干发起 run）、`settleTurnSuccess`/`settleTurnFailed` 轮末收尾（settle 簿记 + 通知门三元组路由）；[subagent-chat-run-unification.md](../../architecture/subagent-chat-run-unification.md) §3.4 + [永久会话模型](../../architecture/subagent-permanent-session-model.md) §3.2.7 |
| 嵌套生命周期 | `service/subagent-lifecycle.ts` `disposeAllRecords` + runtime `infra/subagent-control/`（kill-on-disconnect） | **结构性限制：嵌套派发不能活过父的当前轮**。嵌套子（depth>0）record 挂在派生它的父 pi 进程内存：父轮末回收（U6 每轮=新进程）经 `disposeAllRecords("parent-shutdown")` 连带收起；runtime 侧父 control 连接断开触发 kill-on-disconnect 连带杀链（crash-resilience §4.2 设计内防孤儿）。活跃嵌套子被连带关闭时 warn 留痕（恢复指引：嵌套结果只能轮内同步等待；已被连带关闭的查 `subagent_manage` action:'list' 确认终态后重派——conversation 派发参数已随 modeless 波5 删除）。2026-09-14 嵌套载体实测登记（sa-6619371b/sa-d0885b60：嵌套子 workflow 未及运行即被关闭，父方对失败无感）；「宿主接管嵌套子生命周期」为架构级演进方向，未排期 |
| 引擎装载 | `engine/engine-discovery*.ts` → `registry.ts` → `routing.ts` | 三级发现装载 cli descriptor；core 壳侧零内建引擎（`pi` 亦经发现装载） |
| 协议客户端 | `engine/client/remote-engine.ts` + `engine-client.ts` | 宿主侧唯一协议适配点：帧编解码、能力门、反向路由、句柄镜像 |
| 引擎运行日志（已退役） | 写链 / 读链②级已删（引擎事件流水写侧模块与接线、SDK 与 zcode 的读侧重放模块、pi `read-fallback` 随引擎事件流水退役整文件删除） | 唯一权威源原则：引擎会话内容权威在引擎自有存储（zcode 隔离库 / pi session JSONL），宿主侧 event 运行日志属冗余双写；读链收敛为 ①协议 read → outcome-only。存量 `engines/<id>/shared/` 残余文件由 Batch 3a 一次性 purge 清理（清扫段已退役，无周期清扫）；`.patch` 孤儿清扫不变 |
| control 通道 | runtime `infra/subagent-control/` + core `engine/client/transport/runtime.ts` | 托管态下引擎 spawn 权归 runtime（extension 只做控制客户端）；control socket 帧搬运 engine-protocol，kill-on-disconnect；fd3 raw mirror → `SubagentTee` 供 GUI live 流（seq 空洞 → degraded） |
| 组追加聚合（group） | core `execution/domain/group-types.ts` + `notify/group-delivery.ts` + shell `interface/tool/subagent-tool-schema.ts`（`subagent_start` 的 `group` 参数） | `subagent_start` 的 `group` 参数（≤35 字符，`[A-Za-z0-9._-]`）是 2+ 独立任务并行派发 + 结果聚合的唯一通道：同 `group` 值的多次 start 追加到同一组（首次使用即建组，`GROUP_MAX_MEMBERS` 20 超限派发前 throw），全部成员落定即合并为一份产物文件并送达单条组通知（文件路径 + 每成员索引行，`collectKey = group:<groupId>`，collect_results 可按组 id 批量收取）；再追加成员或续聊成员产生下一次交付（交付序号与幂等键由事实派生）。组成员完成零成员级通知（组交付一条承载全部成员结果）；任一成员失败或被取消组仍交付（该成员以 error 节呈现）；`session_start` 对账一次（崩溃恢复不重不漏）。组只含 tool 来源（G3：workflow 域调用方不传 groupId，originFields × groupId 双收 fail-fast）。成员清单查询 = `subagent_manage {"action":"list","listParam":{"groupId":"<组名>"}}`。`subagent_batch` 批量 tool 与内置 `batch.js` 模板已随 M3 整体退役（tool 名保留在 `WORKFLOW_TOOL_NAMES` 供历史会话 toolCall 渲染；旧 `.record.jsonl` 已不在新格式目录枚举内）。单数无组 `subagent_start` = 完成通知逐条送达。 |
| 结果通知 | `notify/notifier.ts`（投递经 `extensions/universal/notify/src/delivery-port`） | 结果语义通知必须走确认式送达（投递日志 + 幂等键 + details-id 凭据），约束 C-ext-19；轮应答正文五分支事实化（被接管/中止/失败+恢复指引/空正文/正常结果，[ADR-0160](../../adr/decisions.md)），攒批窗整机制已退役删除——全部通知边沿即投（批形态保留边界：recover 重放 / collectRelease 直通 / compaction 唤醒仍产合法批形态，消费方批兼容读分支保留） |
| 反向 UI | `ui/dialog-queue.ts` + `ui/ui-request-handler-factory.ts` + `host/host-ui-endpoint.ts` | 引擎 `host/askUser` → 宿主 UI 请求队列 → 应答回传 |
| worktree 隔离 | `worktree/worktree-manager.ts` / `worktree/worktree-git-ops.ts` | 子 agent 在 worktree 内改动，收尾回传 patch |

## 5. 测试与验证

- 单元/集成测试按包分布：`packages/subagent-core/src/**/__tests__/`、两个引擎包的 `src/__tests__/`、shell 的 `src/**/__tests__/`。
- 协议一致性由 conformance 套件锁定（引擎 manifest、run 帧映射）；control 协议 kind/version/engine_closed reason 词表由 `packages/subagent-engine-sdk/src/__tests__/control-protocol.test.ts` 锁定，runtime 帧解析行为（形状检查/别名合并/超长帧归因）由 `packages/runtime/src/__tests__/infra/subagent-control/control-frames.test.ts` 锁定，runtime 裁决 code → transport 错误码映射（D10）由 `packages/subagent-core/src/__tests__/transport-runtime.test.ts` 的同名映射用例锁定（客户端连接语义同文件；runtime `CONTROL_FRAME_ERROR_CODES` 词表本身暂无独立测试锚点）。
- 分层与测试策略见仓库根 [TEST-STRATEGY.md](../../../docs/TEST-STRATEGY.md) 与 [docs/testing/](../../testing/)。

## 6. 约束与权威文档

**约束登记**（机器权威 [docs/constraints.json](../../constraints.json)）：

| id | 内容 |
|---|---|
| C-ext-19 | 结果语义通知必须走确认式送达（持久账本 + 幂等键） |
| C-ext-20 | zcode 引擎单一 app-server 形态（禁 CLI spawn 链回归） |
| C-proc-13 | 引擎协议 v1.x chat 域语义与轮次活性权威 |
| C-pi-12 / C-pi-13 | pi 能力事实单点 / 改状态 RPC 回生效值 |
| C-proc-09 | 子进程 env 出站契约（`buildOutboundChildEnv` + deny 清单） |
| C-data-20 | record 持久化写侧唯一入口（SubagentStore 意图原语；写侧 = 意图原语 + record 事件文件追加（SubagentEventsWriteFace）+ v2 两条登记条目——v1 全量快照写点已删（回潮即红），检查 `check-record-write-surface.mjs` R1-R7，[ADR-0094](../../adr/decisions.md)） |
| C-data-22 | zcode 隔离会话库条目 TTL 引擎侧 sweep（30 天 / 活跃豁免 / 24h 节流；pi 侧 transcript 回收归删主会话级联，无同窗绑定——ADR-0133） |

**主题文档**：

| 主题 | 文档 |
|---|---|
| 永久会话模型（两态状态机 + 万物可续聊 + 意图原语，2026-09-13 落毕） |
| 子代理身份 env 与递归可见性（跨进程身份贯穿 / 键表 / 读者与失效后果 / 已知边界） | [docs/architecture/subagent-identity-and-recursive-visibility.md](../../architecture/subagent-identity-and-recursive-visibility.md) | [docs/architecture/subagent-permanent-session-model.md](../../architecture/subagent-permanent-session-model.md) |
| 引擎中立抽象（已被引擎协议化取代） | subagent-engine-abstraction.md（已删除，git 可追溯；现行权威 = [docs/architecture/subagent-engine-protocolization.md](../../architecture/subagent-engine-protocolization.md)） |
| GUI 可见性链（协议帧 → 前端） | subagent-engine-gui-visibility.md（已删除，git 可追溯；机制权威 = subagent-core engine/routing.ts 头注释） |
| 实时通道 | subagent-realtime-channel.md（已删除，git 可追溯；机制权威 = runtime `infra/subagent-control/{mirror,subagent-tee}.ts` 与 `packages/pi-subagent-cli/src/raw-mirror.ts` 注释） |
| 体系深化设计（方案层，含体系图与术语） | subagent-post-convergence-architecture.md（已删，git 可追溯；谱系见 subagent-core-package-extraction.md 头部） |
| core 抽包与 barrel/semver 契约（D5） | [docs/architecture/subagent-core-package-extraction.md](../../architecture/subagent-core-package-extraction.md) |
| 双轨收敛（双份实现归一） | subagent-dual-track-convergence.md（已删，git 可追溯） |
| 引擎协议化（引擎外移独立 CLI 进程） | [docs/architecture/subagent-engine-protocolization.md](../../architecture/subagent-engine-protocolization.md) |
| SubagentService 六聚合拆分（壳 + 聚合） | [docs/architecture/subagent-service-decomposition.md](../../architecture/subagent-service-decomposition.md) |
| 不通知根因与恢复链（F 系列） | subagent-agent-end-recovery-replay.md（已删，git 可追溯；现行口径 = troubleshooting §12） |
| 无界等待与回收层上界审计 | [docs/architecture/crash-forensics-and-watchdog.md 附录 E](../../architecture/crash-forensics-and-watchdog.md) |
| zcode 引擎形态与会话库隔离 | [docs/architecture/zcode-engine-appserver-resident.md](../../architecture/zcode-engine-appserver-resident.md) · [docs/architecture/zcode-session-db-isolation.md](../../architecture/zcode-session-db-isolation.md) |

## 7. 历史沿革（本节为归档说明，不描述现状）

早期实现是**单包三层**：`extensions/universal/subagent-workflow` 内部同时容纳 TUI 层（`tool-render` / `list-view` / `bg-notify-render` / `format`）、Runtime 层（双 Service + `executor` + `subagent-store` + `notifier` + `tombstone-store` + `session-file-gc`）、Core 层（`session-runner`（含内联 session-factory / EventBridge）+ `output-collector` + 叶子原语），依赖方向自下而上严格单向，Pi SDK 只在 `session-runner` 与外壳注册两处出现。

该结构随后被三步重构取代：

1. **core 抽包**（[subagent-core-package-extraction.md](../../architecture/subagent-core-package-extraction.md)）：Runtime/Core 两层整体迁入 `packages/subagent-core`，壳只留注册、宿主适配与渲染。
2. **引擎协议化**（W 系列）：进程内引擎退役，pi / zcode 各自成为独立引擎进程，宿主经 engine-protocol v1 通信；`session-runner` 及其内联件随之删除，其职责拆入 core 的引擎子域与引擎包。
3. **双轨收敛**（subagent-dual-track-convergence.md，已删 git 可追溯；谱系见 subagent-core-package-extraction.md 头部演进注记）：chat 域与 workflow 域的双份实现归一到单份。

已删除的旧文件（本节仅作索引，勿按名查找）：`session-runner.ts`、`session-factory.ts`、`event-bridge.ts`、`executor.ts`、`tombstone-store.ts`、`finalized-marker.ts`、`progress-widget.ts`、`config-wizard.ts`。

旧版三层架构图与分层铁律表见 git 历史（本文件 2026-09-11 之前的版本）。
