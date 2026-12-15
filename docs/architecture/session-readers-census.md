# Session 文件读者普查清单（census SSOT）

> 约束登记：[C-proc-28](../constraints.json)——session 文件读者必须登记于本清单并按二分准则归类；新增派生读者时同 commit 更新本清单。

## 1. 普查对象与归类准则

普查对象 = 读取 taiji pi session `.jsonl` 内容（entries）的全部代码点。两个通道：

- **extension 侧**：pi 进程内经 `ctx.sessionManager.getEntries()`（ReadonlySessionManager）
- **runtime 侧**：fs 直读 `.jsonl` / jsonl 解析原语（`packages/runtime/src/utils/jsonl.ts`）/ 提取扫描函数族——含 runtime 依赖的 core 库 `packages/subagent-core`（fs 直读形态；该包不在 C-proc-28 scope 的 `extensions/**` 与 `packages/runtime/src/**` 两段内，2026-11-02 分支审查按照实准则同册登记，检索锚 = §2 C1）

不在普查对象内（另行登记理由）：

- zcode 会话库（sqlite）与多 coding-agent 导入源的源格式读取域——见 [session-import-sources.md](session-import-sources.md)
- subagent 引擎自身 spawn 的 session 文件——独立文件、独立进程写（C-sw-01），主 session 树回退不触碰；runtime 侧对它们的读取点在本清单登记归类，判定理由注明文件独立性
- pi stdout tee 日志（`infra/logger.ts`）——写流非读者（R3 锚点命中的排除项）
- extension 侧旁路数据文件（非 session .jsonl）：plan 的 `.plan/` markdown 与模板（`plan/src/compact.ts` / `command.ts` / `templates.ts` / `exec-skills.ts`）、system-prompt / system-prompt-trace baseline、llm-shared config、smart-context 的 compact sidecar 重注入（`compact-handler.ts` `readFileForReinject`）——均为配置/自产物文件读取；其中 smart-context compact sidecar 与撤回语义的交互（重启重注入是否需按活跃路径判定）属 message-revoke 设计域裁决事项，不在本普查清单判定

**归类准则（G2 二分）**：

| 归类 | 定义 | 判据 |
|------|------|------|
| **未来状态随树** | 读取物是可由活跃路径确定性重建的当前状态；撤回后按活跃路径重算，被撤子树内容不进派生态 | 语义是「现在是什么」（todo 列表 / plan 状态 / goal / 模型绑定），不是「发生过什么」 |
| **已发生事实照实** | 读取物是发生过的事实记录；重建即伪造事实（run 真实执行过、token 真实消耗、通知真实发过、名字与结局真实发生过） | 撤回不回滚世界与审计面（G2 口径：不从文件/日志中抹除） |

补充登记形态（非二分成员）：

- **非派生视图读者**：格式归一化 / 导入复制类——逐行透传或文件复制，不派生展示视图、不丢行
- **非文件读者**：`session_tree` 事件消费者——不读 session 文件，仅消费事件；知悉登记
- **消费方委托**：锚点命中但自身不读文件（port 聚合 / 类型声明 / 一行委托）——登记防漏，不判归类

## 2. 机器锚点（清单补全的复现命令）

```bash
# E1 · extension 侧 getEntries 全量读者（含 extensions/shared 两库：delivery-port 投递端口（session_start 差集重放读点）/ session-path 活跃路径裁剪单一实现；2026-12-13 dev-merge-gates branch-review 第 1 轮 dmg-r1-1 增补锚：可选链形态 `getEntries?.(`（bash-tool.ts:820 entries 读者喂 hasWaitableActiveWork——sleep 盲等拦截 Source ②，当次 diff 引入）不被原字面 `getEntries(` 锚覆盖、可选链逃逸机器检查；两 pattern 取并集，第二 pattern 同时覆盖 `getEntries.` 与 `getEntries?.`（含 §3 host-internals msg-id-mapper 的 `getEntries.call(` 实际语句命中，其登记行既有）；命中侧 bash-tool.ts 已登记于 §3）
grep -rlnE 'getEntries\(|getEntries\??\.' extensions/ --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# E2 · extension 侧 fs 直读 .jsonl（审计工具 session-reader + 对账判据磁盘读三域；三个 pattern 取并集——2026-11-02 dev-merge branch-review dmg-r1-6 补第三 pattern：`readSessionFileEntries` 标识符锚承载 session-manager / subagent-workflow / base-tool-enhance 三域「判据事实源磁盘化」的 readFileSync 直读形态，该形态不被 session-core import 与 createReadStream 两 pattern 覆盖；命中侧五文件均已登记于 §3——三域调用侧 + delivery-port 共享读原语定义本体 `session-journal-read.ts` + barrel re-export `index.ts`，后两文件 2026-11-02 dev-merge branch-review 第 2 轮 dmg-r2-3 补登）
grep -rln "from '@zhushanwen/session-core'" extensions --include='*.ts' | grep -v '\.test\.' | grep -v __tests__
grep -rln 'createReadStream' extensions/ --include='*.ts' | grep -v '\.test\.' | grep -v __tests__
grep -rln 'readSessionFileEntries' extensions/ --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# E3 · extensions e2e 探针读者（2026-12-09 dev-merge branch-review 第 3 轮 dmg-r3-1 补锚：E1/E2 限 *.ts 生产码、S1 限 scripts/，extensions 各包 e2e/ 下 .mjs 探针裸 readFileSync 读 session .jsonl 拼断言面的形态在全部既有锚点射程外；`.jsonl` 字面量锚保持该读者族可检索，命中侧四探针已登记于 §4.4 末行——provider-aggregation quota-watch e2e 探针 run-reconcile / run-arm / run-detect / run-gui，当前无其他命中）
grep -rln --include='*.mjs' '\.jsonl' extensions | grep '/e2e/'

# R1 · runtime 侧 jsonl 解析原语消费（6 文件）
grep -rln "utils/jsonl" packages/runtime/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__ | grep -v 'src/utils/jsonl.ts'

# R2 · runtime 侧提取器/扫描器/header 函数族 + 删主会话级联入口 + turn 边界索引扫描函数族（54 文件，含消费方委托；`cascadeDeleteSessionContent` 为 2026-10-12 增补锚——session-content-cascade 的 readFileSync 直读形态不被函数族 pattern 覆盖，增补入口标识符保持该读者可检索；`scanTurnBoundariesForward|verifyTurnBoundaries` 为 2026-11-04 dev-merge branch-review 第 2 轮 dmg-r2-1 增补锚——turn-index-scanner 的 node:fs/promises open 分块读形态不被既有函数族 pattern 覆盖，增补两函数名保持该读者可检索：命中侧 scanner 本体补登于 §4.1、port 声明与 turn-index-store 编排两委托成员补登于 §4.5，history-reader 与组合根 index.ts 为既有登记命中；`findModelChangeBaselineBefore` 为 2026-11-28 dev-merge branch-review 第 1 轮 dmg-r1-1 增补锚——session-model-tail-read 的窗口模型基线读者此前仅由同模块首函数 `extractLatestModelChangeFromJsonl` 的文件级命中承载，函数级可检索性缺位（当次审查发现新读者零检出），增补函数名保持该读者可检索：命中侧本体补登于 §4.2、消费方 session-history.ts 为既有登记命中）；`verifyLabelAnchorPersisted` 为 2026-12-02 wave-3 复审 R1-09 补登锚——edit-resend 盘面验证读者的裸 openSync/readSync 尾读形态不被既有函数族 pattern 覆盖（复审机器锚点实跑 0 命中），增补函数名保持该读者可检索，命中侧本体补登于 §6 N22
grep -rln 'FromSessionFile\|scanPiSessions\|scanExternalSessions\|getHistoryFromFilePath\|extractLatestModelFromJsonl\|extractLatestModelChangeFromJsonl\|extractSessionName\|extractSessionOutcome\|scanSessionMeta\|scanSubagentEntries\|scanWorkflowEntries\|scanPlanStateEntries\|readSessionHeader\|parseSessionHeader\|cascadeDeleteSessionContent\|scanTurnBoundariesForward\|verifyTurnBoundaries\|findModelChangeBaselineBefore\|verifyLabelAnchorPersisted' packages/runtime/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# R3 · runtime 侧流式逐行扫描（3 文件：usage-stats-service / session-message-count 读者 + logger 写流排除项）
grep -rln 'createReadStream' packages/runtime/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__
# P3 · plugin 族读者（经 runtime session-api readEntries 通道，不经 extensions/ 的 getEntries 锚——2026-09-25 A14 验收补锚）
grep -rln 'readEntries' resources/plugins --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# R4 · runtime 侧 getEntries RPC 通道读者（2026-10-01 分支审查补锚：N13/N14 补登暴露的通道盲区——E1 只扫 extensions/、R1/R2/R3 只扫 runtime fs 通道，runtime 侧经 RpcClient.getEntries 读 session 的读者此前不可检索；此前五文件均已登记（session-api / session-records / trace-sync / revoke-orchestrator / session-delivery-registry，原第六个命中文件的全量重建缓存读点已随 turn-boundary-index 退役删除——2026-11-04 终态同步复核）；现跑命中 6 文件 = 上述五文件 + `services/session/session-pi-entries.ts`（2026-12-08 dev-merge-gates branch-review 第 4 轮 dmg-r4-3 补登，见 §4.1 行）；组合根 `index.ts` 的 `getPiEntries` deps 装配闭包不命中本锚（闭包体内经 `sessionService.getPiEntries` 转发），读取语义落在 §4.1 session-pi-entries 行）
grep -rn 'client\.getEntries(' packages/runtime/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# R5 · runtime 侧 session 域 openSync/readSync 同步直读形态（2026-12-08 dev-merge-gates branch-review 第 1 轮 dmg-r1-11 补锚：filelog tail-reader 族对 pi session `.jsonl` 的 statSync/openSync/readSync 逐拍尾读不被 R1-R4 任一锚覆盖——R1 只扫 utils/jsonl import、R2 函数族清单无 tail-reader 读取函数、R3 只扫 createReadStream、R4 只扫 client.getEntries RPC 通道。两 pattern 取并集：① 尾读共享原语的消费/定义：命中 tail-reader-file（原语定义本体）/ tail-reader.ts（尾读编排消费）/ tail-reader-snapshot.ts（快照装配消费）与 attachment-store（读对象 = segments.json 附件 sidecar，§1 旁路数据文件口径，非 session `.jsonl` 内容读者）；② session 域同步 fs 直用形态（命中 14 文件）：本次补登的 tail-reader.ts / tail-reader-file.ts / tail-reader-snapshot.ts 登记于 §4.1，其余既有命中 history-reader / session-records / session-file-extraction / subagent-extractor / restore-seeding / btw-service / events-projection / turn-index-store / session-lifecycle 均已登记于 §4.1-§4.5；model-override-query（§6 N16 明确口径：读 record 事件文件 / run journal）与 workflow-run-events-reader（同口径：workflow record JSONL 只读）均为 record 域独立文件读者，不属 session `.jsonl` 内容读者）
grep -rlnE 'readTailFileEntries|readTailFileIdentityInfo|readRegularFileSync|readSegmentsSidecarSync|buildTailReaderSnapshot' packages/runtime/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__
grep -rlnE '(openSync|readSync|statSync)\(' packages/runtime/src/services/session --include='*.ts' | grep -v '\.test\.' | grep -v __tests__

# S1 · scripts/ 侧 session 读者（header 读者 + 会话条目 diff 工具；2026-10-25 dev-merge branch-review dmg-r1-2 补锚：scripts/ 无构建链 ESM 同语义镜像读者不被 E1/E2/R1/R2/R3/P3/R4 覆盖——既有锚点族 grep 范围只扫 packages/runtime/src、extensions/、resources/plugins，命中侧 sweep-orphan-session-dirs.mjs 已登记于 §4.4 末行；2026-10-31 dev-merge branch-review dmg-r1-1 增补 parseSessionFile/diffSessionLines 函数名锚——s2-session-entry-diff.mjs 裸 readFileSync + 逐行解析形态不被 header 词覆盖，函数名锚保持 scripts/ 侧同形态读者可检索，命中侧 s2-session-entry-diff.mjs 已登记于 §4.4 末行）
grep -rln 'readSessionHeaderId\|SESSION_HEADER_TYPE\|parseSessionFile\|diffSessionLines' scripts/ --include='*.mjs'

# C1 · packages/subagent-core 侧 session JSONL 读者（2026-11-02 dev-merge branch-review dmg-r1-6 补锚：core 库被 runtime 依赖、fs 直读主/成员 session .jsonl，此前不在任一锚点 grep 范围内——E1/E2/R1-R4/P3/S1 只扫 extensions/、packages/runtime/src、resources/plugins、scripts/；命中侧 notify-reconcile / session-pending / record-store / session-reconstructor / reconcile-sweep 五文件均已登记于 §6 N17-N21。`.alive` / `.record-binding` sidecar 读点为 §1 旁路数据文件（非 .jsonl 内容读者），管道末 grep -v 排除；按文件级对账，同 R2/R4 口径）
grep -rnE '(readFileSync|openSync)\([^)]*[sS]essionFile' packages/subagent-core/src --include='*.ts' | grep -v '\.test\.' | grep -v __tests__ | grep -vE '\.alive|SIDECAR'
```

补全规则：任一锚点出现本清单未登记的新命中 → 按 C-proc-28 同 commit 归类登记后再合入。「接入单元」列 = message-revoke 流水线内承接裁剪/重建接线的单元（U6a-U6d）；「—」= 照实/非派生视图/豁免，无代码改动。

## 3. Extension 侧读者清单（E1 + E2）

| 包 | 读取点 | 归类 | 判定理由 | 接入单元 |
|----|--------|------|----------|----------|
| todo | `handlers.ts` `reconstructState`（全文件正序回放取最后一条 todo toolResult；已有 `session_tree` handler 即时重建） | 随树 | todo 列表 = 当前状态；回放改「活跃路径内最后一条」；被撤子树 todo 快照不得经 `<todo_context>` 注入模型上下文 | U6b |
| plan | `state.ts` `reconstructPlanState`（逆序取最后一条 plan-state entry） | 随树 | plan 状态 = 当前状态；逆序扫描接活跃路径裁剪 + 新增 `session_tree` handler 即时重建（纯重建两行体，无 steer 副作用） | U6b |
| plan | `session_before_compact` / `session_before_tree` 摘要注入范围（摘要从 plan state 派生） | 随树 | 随 state 重建生效；撤回走 `summarize:false` 不触发 tree summary（注入范围安全前提） | U6b |
| goal | `session.ts` `reconstructGoalState`（全文件倒序重建；`before_agent_start` 注入读内存态不重算） | 随树 | goal 状态 = 当前状态；同款裁剪 + 新增 `session_tree` handler 即时重建（否则被撤 goal 逐轮注入模型上下文） | U6c |
| goal | `ports.ts` SessionPort 接口声明 + `adapters/ports.ts` 一行委托（`getEntries: () => ctx.sessionManager.getEntries()`） | 消费方委托（随树） | 锚点命中但自身不读文件（类型声明 / 一行委托）；读取语义落在 `session.ts` `reconstructGoalState`，随树判定由 U6c 覆盖 | U6c |
| goal | `adapters/event-handlers/agent-end.ts` + `command-adapter.ts` `countActiveFromEntries` 活跃性检查 / `goal-history` 展示 | 照实 | 活跃 run 是已发生事实（与撤回互斥由编排 workflow-running 检查承载）；history 命令展示历史记录 | — |
| goal | `adapters/no-ask-command.ts` `lastUserMessageText(ports.session.getEntries())`（/no-ask on 分支 3 objective 派生——无 goal 或终态时新建 goal 取最近一条 user 消息；原 `ctx.sessionManager.getEntries()` 直读点（review-data-governance R1 MF-1 补登当次收编）改经 `ports.session` 单通道，读取语义归集本表 `ports.ts` SessionPort 一行委托行） | 照实 | 最近一条 user 消息 = 已发生事实（用户确实说过）；objective 是派生副本且派生点 maskSecrets 后回灌，原 user 消息 entry 不动（ADR-0141 事实源）；畸形防御读取（D13① 同款），不注入历史全量、不派生展示视图 | /no-ask on 分支 3 |
| subagent-workflow | `jsonl-run-store.ts` `loadAll()`（workflow-record entry 重建 run 记录） | 照实 | run 真实执行过，与 runtime 侧 workflow-extractor 同业务含义同口径 | — |
| subagent-workflow | `workflow-events.ts` 三入口 `ctx.sessionManager.getEntries()`（:568 session_start / :604 agent_settled / :635 切回 resume——均喂 `runNotifyReconcileMaintenance`；2026-11-02 dev-merge branch-review dmg-r1-6 补登，当次 diff 引入） | 照实 | wf-done 收尾通知的投递事实对账——run 真实执行过、通知真实发过/被拒过，照实判据才幂等（同本表 session-manager 对账行与 §6 N17 口径） | — |
| subagent-workflow | `workflow-notify-reconcile.ts` `readSessionFileEntries`（fs 直读 session JSONL 落盘条目——`resolveFactEntries` 判据事实源磁盘化落点，manifest 判据与痕迹/日志两抵消事实读落盘条目；2026-11-02 dmg-r1-6 补登，当次 diff 引入） | 照实 | 同上——投递事实对账读落盘条目（已发生事实），同本表 session-manager `notify-reconcile.ts` 行口径 | — |
| pending-notifications | `index.ts` 每 turn 全量扫描（pending register/unregister 对账） | 照实 | 后台任务活跃性是已发生事实；run 在跑则照实（撤回遇活跃 run 由编排前置检查阻止，两口径互斥不冲突） | — |
| session-manager | `watch-coordinator.ts` `recoverStaleRegisters`（session_start 重启收尾路径：`scanPendingEntries` 差集对账后逐条重开活跃 type 'session' 的 watch，D7③） | 照实 | pending 注册活跃性是已发生事实——与 §3 pending-notifications 行同口径（同一 protocol 差集单点对账，撤回遇活跃 run 由编排前置检查阻止） | — |
| session-manager | `index.ts` `runNotifyReconcileSafely` `ctx.sessionManager.getEntries()`（:219——session_start / agent_settled / 切回三入口经本包装喂 `runNotifyReconcileMaintenance`；2026-11-02 dev-merge branch-review dmg-r1-6 补登，当次 diff 引入） | 照实 | 通知对账判据的投递事实输入——送达痕迹 / 投递日志 / 候选判据按 entries 照实对账，通知真实发过（或被拒过）是已发生事实、重建即伪造（同 §3 delivery-port 差集重放与 §6 N14 判 delivered 口径）；判据源磁盘化后内存 entries 仅 no-persist 形态退化路径 | — |
| session-manager | `notify-reconcile.ts` `readSessionFileEntries`（fs 直读 session JSONL 落盘条目——`resolveFactEntries` 判据事实源磁盘化落点；pi `_persist` 失败无回滚的幽灵内存 entry 曾使 delivered/journaled 误真、补投静默失效，磁盘事实 = 「JSONL 实际含该键条目」；2026-11-02 dmg-r1-6 补登，当次 diff 引入） | 照实 | 同上——投递事实对账读落盘条目（已发生事实）；ENOENT → [] / 其他读错 warn + [] / 脏行跳过的容错口径不影响照实判定 | — |
| delivery-port（extensions/shared） | `src/pi-host.ts` 装配接线 `readSessionEntries: () => ctx.sessionManager.getEntries()`（投递端口的 pi 扩展侧装配点） | 消费方委托（照实） | 锚点命中但读取语义落在投递端口——session_start 差集扫描（outbox − (delivered ∪ ack)）经此读点，照实对账才幂等 | — |
| delivery-port（extensions/shared） | `reconcile-edge.ts` `ResumeReconcileContext` 接口声明（切回槽派发上下文的最小 ctx 子集——`getEntries` / `getSessionFile` / `getSessionId` 三成员即两域对账 deps 的全部 ctx 侧输入；2026-11-02 dev-merge branch-review dmg-r1-6 补登，当次 diff 引入） | 消费方委托（照实） | 锚点命中但自身不读文件（类型声明）；读取语义落在本表 session-manager `index.ts` 行与 subagent-workflow `workflow-events.ts` 行，照实判定由该两行覆盖 | — |
| delivery-port（extensions/shared） | `src/session-journal-read.ts` `readSessionFileEntries` 定义本体（session JSONL 落盘条目磁盘读侧的共享读原语——三域调用侧 `pending-reconcile.ts` / `notify-reconcile.ts` / `workflow-notify-reconcile.ts` 的近逐字同构副本随判据链收编进本包单源；2026-11-02 dev-merge branch-review 第 2 轮 dmg-r2-3 补登，当次 diff 引入） | 照实（随消费方） | 读取语义 = fs 直读落盘条目（已发生事实；容错口径 ENOENT → [] / 其他读错 warn + [] / 脏行跳过，与三域调用侧行及 §6 N17 core 同构读原语一致）；本行是三域已登记行的共享实现载体，随树/照实判定由各消费域调用侧行覆盖，零追加单元 | — |
| delivery-port（extensions/shared） | `src/index.ts` barrel re-export（:71 一行 `export { readSessionFileEntries } from "./session-journal-read.ts"`，零读取语义；2026-11-02 dev-merge branch-review 第 2 轮 dmg-r2-3 补登，当次 diff 引入） | 消费方委托（照实） | 锚点命中但自身不读文件（一行 re-export，§1 消费方委托登记形态）；读取语义落在本表 `session-journal-read.ts` 行 | — |
| session-path（extensions/shared） | `src/index.ts` `filterActivePath`（活跃路径裁剪单一实现：todo/plan/goal 三包状态重建输入的共用读点——三包原同构副本收敛于此，回退取值口径随之统一） | 随树（随消费方） | 防御语义与 pi `buildSessionPath` 同构（leafId 缺失/失效回退文件尾，详见 §4.1 异源登记）；读取语义落在三消费包（§3 各行随树判定不变）；runtime/plugin 两侧不经本包（有意异源） | U6b / U6c（三包各自承接） |
| base-tool-enhance | `index.ts` / `background/pending-reconcile.ts` `reconcilePendingEntries`（内存 entries 喂入）+ `background/pending-reconcile.ts` `readSessionFileEntries`（fs 直读 session JSONL——判据事实源磁盘化：送达痕迹 / 投递日志读落盘条目，A1 幽灵内存 entry 修复的域侧落点；2026-11-02 dev-merge branch-review dmg-r1-6 补登） | 照实 | bash 后台 pending 对账 = 已发生事实；磁盘读与内存读同判据（no-persist 形态退化内存账 + warn），幽灵内存 entry 曾使 journaled 误真、补投静默失效——判据取磁盘事实口径 | — |
| base-tool-enhance | `bash-tool.ts:820` `ctx.sessionManager.getEntries?.()`（内存 entries 喂入 `hasWaitableActiveWork`——sleep 盲等轮询拦截判定 Source ②，经 extension-protocol `scanPendingEntries`/`applyPendingDiff` 现算 pending 差集判「当前会话是否存在可等待的活跃异步工作」；定义模块 `background/sleep-poll-guard.ts` 同命中：E1 锚由其 `WaitableWorkInput` 的 Source ② 字段注释字面量承载；2026-12-13 dev-merge-gates branch-review 第 1 轮 dmg-r1-1 补登，当次 diff 引入——可选链形态初版逃逸 E1 字面锚，§2 锚同批增补） | 照实 | 可等待工作 = pending 债权与 bash 任务当下在跑的已发生事实（同本表 pending-notifications 行与 session-manager `watch-coordinator.ts` 行口径）；读取只服务 bash execute 入口的当下参数判定（命中即零等待拒收 sleep 命令——工具入参反模式拦截，非时间判死），不派生展示视图、不注入模型上下文；**内存源可接受口径**：误拦代价有界（agent 多空等一轮，完成通知仍唤醒；判定方向刻意宁放行），与判据事实源磁盘化各域（本表 pending-reconcile 行）的失效面不同级——对账误真会静默漏补投、此处最多误拒一条 sleep；内存账在同进程恒为磁盘账超集（appendEntry 同步入账先于 persist）断言的 pi 侧实锚登记 = docs/pi-semantics.json PS-17（_appendEntry push 后同步 _persist、无 debounce/异步 flush）+ PS-97（先内存入账后 persist、persist 失败无回滚的幽灵内存形态）+ PS-14（首写门前条目只留内存），pi 升级重验项见 PS-17 guard 注记；若该判定面未来升级为不可逆动作的输入，须切换 `readSessionFileEntries` 磁盘口径（同 pending-reconcile 行） | — |
| rename-session | `index.ts` / `llm.ts` / `landing.ts`（`countUserMessages` / `extractUserPromptText` 起名输入） | 照实 | 会话起名是历史事实分析（用户确实说过）；输出为展示性标签，被撤消息进入起名视野属可接受残影（见 §7 边界 ①） | — |
| smart-context | `index.ts` / `tool.ts` `countCompactions`（压缩计数 + 分档提醒） | 照实 | 压缩已发生、provider 已消耗（与 usage 统计同口径）；分档提醒按真实历史校准 | — |
| session-reader | `@zhushanwen/session-core` 读取原语（`readTailIdentity` / `createReadStream`，fs 直读 `.jsonl`） | 豁免登记 | 审计工具范围，G2「不从文件/日志中抹除」口径——撤回后旧分支经 session_read 仍可查（A1 验收锚「session 文件仍含 M」的消费方） | — |
| host-internals（extensions/taiji） | `msg-id-mapper.ts` `resolveUserEntryId`（`sessionManager.getEntries().find(entry => entry.message === userMessage)` 对象身份反查：从宿主 entries 找回本次落盘 user message 自身的 entry id，供写入 `taiji.client-msg-id` 映射 custom entry；E1 锚点由注释 `getEntries()` 命中，实际反查语句在本函数体内；2026-12-08 dev-merge-gates branch-review 第 1 轮 dmg-r1-11 补登，当次新增读者） | 照实 | 反查对象 = 「本次提交确实落盘为哪个 user entry」的已发生事实，读取只服务落盘时刻的身份绑定；不派生展示视图、不注入模型上下文。映射记录的消费在 §4.1 `entry-tree-builder` 重建链（映射回填随活跃路径裁剪构造性覆盖：被撤消息的映射目标不在活跃路径即失效）；宿主不带 getEntries（测试桩 / 非 pi 宿主）返回 undefined 退回 leaf 代理，读取失败不伪造映射 | — |

> **§3 收敛注记**：todo / plan / goal 三行的活跃路径裁剪读点 = `extensions/shared/session-path`（E1 锚点命中该库 `src/index.ts`）。收敛后 `plan/src/state.ts` 不再直接命中 E1（读取语义不变，经共享库流转）；`todo/src/handlers.ts` 的命中为既有 H1 注释提及（`getEntries()` filter-copy 语义说明，非读取点）。

## 4. Runtime 侧读者清单（R1 + R2 + R3）

### 4.1 重建链族（随树）

| 模块 | 读取点 | 归类 | 判定理由 | 接入单元 |
|------|--------|------|----------|----------|
| `infra/pi/entry-tree-builder.ts` | `rebuildHistoryFromEntries`（get_entries RPC 全量 → 重建 Message[]，含 host-internals msg-id-mapper 模块 `taiji.client-msg-id` custom entry 映射回填） | 随树 | 对话流历史 = 模型视角派生视图（G2 主张「该消息从未发生」）；leafId 沿 parentId 回溯裁剪。映射回填随裁剪构造性覆盖：被撤消息的映射目标不在活跃路径，映射失效即正确语义 | U6a |
| `infra/pi/session-entry-mapper.ts` | `mapSessionEntries`（RPC / 文件两条历史链共用映射单点） | 随树 | 喂入裁剪后 entries；无分支 session leafId 缺省 = 文件尾 = 现行为 | U6a |
| `services/session-history.ts` | `getHistoryFromFilePath` + 离线尾读（`tailReadOffline`） | 随树 | 同一历史派生视图的文件源路径；离线尾读等价裁剪 | U6a |
| `services/session/tail-reader.ts` + `tail-reader-file.ts` + `tail-reader-snapshot.ts`（filelog tail-reader 族） | 活会话 JSONL 逐拍尾读与聊天快照装配：`tail-reader.ts` 编排游标 / 文件身份探测（statSync）、`tail-reader-file.ts` 尾读原语（statSync 预检 + openSync 只读非阻塞打开（O_RDONLY / O_NONBLOCK）+ fstatSync 复核 + 按游标 readSync 增量读）、`tail-reader-snapshot.ts` 快照装配（`selectActiveEntriesFromLeaf(entries, leafEntryId)` 按 leafId 沿 parentId 裁剪 → 消息 / notice / fileChanges 三段；segments sidecar 同步读回填气泡；`readTailReaderEntriesSince` 缺省 activeOnly 同款裁剪）；2026-12-08 dev-merge-gates branch-review 第 1 轮 dmg-r1-11 补登，当次新增读者（§2 R5 锚点同批增补；node:fs 直用登记 = runtime-layering §3④） | 随树 | 对话流实时视图与 §4.1 `session-history.ts` 离线尾读是同一历史派生视图的两条路径（在线逐拍 / 离线窗口）——按 leafId 活跃路径裁剪，被撤子树不进快照；快照整体替换消费方现有视图（重连即覆盖被撤前形态）；notice / fileChanges 段为旁路记录展示叠加，不进模型上下文。逐拍同步只读、写侧零触碰；读失败走显式错误形态 / 跳过推送，不折叠为空快照 | U6a（同 `session-history.ts` 行，派生视图裁剪接线） |
| `services/session/history-reader.ts` | 索引窗口读取（`SessionHistoryReader` 编排 + 自持 `TurnIndexStore`：turn 边界索引 sidecar、续扫、实际 entryId 校验；R1 锚点命中——import `utils/jsonl` 的 `parseJsonl` 做窗口行解析；2026-11-04 终态同步补登，承接 turn-boundary-index 退役删除的全量重建缓存读点，为历史查询唯一正常路径） | 随树 | 每次窗口实读 + entryId 校验产生历史内容（AX2 同源语义），非缓存回放；被撤分支经转换链活跃路径裁剪 | turn-boundary-index U1 |
| `infra/pi/turn-index-scanner.ts` | `scanTurnBoundariesForward`（正序分块读 pi session JSONL，按 user message 边界建 turn 字节区间索引记录）+ `verifyTurnBoundaries`（按记录 byteOffset 只读边界行做实际 entryId 反证）（2026-11-04 dev-merge branch-review 第 2 轮 dmg-r2-1 补登存量缺口——node:fs/promises `open` 分块读形态不被既有函数族锚覆盖，R2 已增补两函数名，登记随落点） | 随树 | 读取物 = turn 边界索引 sidecar 的建索引输入，可由活跃路径确定性重建（data-source-registry #91：删 history-index/ 目录即触发下次完整重建，stat 快照只是加速线索）；索引窗口读出的原始行进既有转换链 `convertWindowEntries` 活跃路径裁剪（history-reader 行同链，AX5），被撤分支不进派生消息；`totalTurnsEstimate = S.turns.length` 含被撤分支属展示计数口径（reader 编排注明「索引就绪后的精确值」），非注入内容 | turn-boundary-index U1 |
| `services/session/session-pi-entries.ts` | `readActivePiEntries`（`client.getEntries(since)` 单点——只读当前活跃 pi 的 entries 段与 leafId，不激活会话；经 `SessionService.getPiEntries` 与 `chat-log-binding.ts` re-export 注入 `verifySessionLeafAfterReply` 核对段，供祖先链核对 / 导航 vs 良性竞争判定 / Entry not found 回退重试；2026-12-08 dev-merge-gates branch-review 第 4 轮 dmg-r4-3 补登，当次 diff 引入） | 随树 | 读取物 = pi 当前 leafId 与活跃路径核对用的 entries（「现在是什么」的导航状态，非「发生过什么」）：entries 仅作祖先链结构查找与回退锚点，核对结果只决定 pathVersion 递增与快照重算——快照按新 leaf 经 tail-reader-snapshot 活跃路径裁剪重算，被撤子树不进派生视图；不派生展示视图、不注入模型上下文，读取失败显式返回 undefined → 核对段保留同步快照、不伪造状态 | U6a（随 `verifySessionLeafAfterReply` 消费方——判导航后经 tail-reader-snapshot 按新 leaf 重算快照） |
| `services/plugin-service/api/session-api.ts` | `readEntries` handler（plugin 族读侧的 runtime 派生视图生成点：pi get_entries → `filterEntriesToActivePath` 活跃路径过滤 → 五字段派生视图，parentId 不出 runtime） | 随树 | 插件镜像的折叠输入 = 本派生视图回包——过滤在派生视图生成前使被撤子树 op 构造性不达任何插件（U7）；防御语义与 extensions 裁剪同构但有意异源：leafId 缺失/悬空 → **不过滤**（增量批不丢数据优先，extensions 侧按文件尾回退是全量语义），环状 parentId `!activeIds.has` 防环 | U7（撤回信号广播同批） |

> **§4.1 防御语义异源登记（R2 审查采纳，防后续审查误报）**：extensions 侧的活跃路径防御已收敛为单一共享实现 `extensions/shared/session-path`（todo/plan/goal 三包原同构副本收敛——收敛前回退取值口径已分叉：plan/todo 取数组尾条目 vs goal 取最后一条带 string id 条目，统一为后者；真实 pi SessionEntry 恒有 id，生产行为不变），与 pi `buildSessionPath` 同构——leafId 缺失/失效**回退文件尾**（全量语义，宁全勿漏）；runtime 重建链（entry-tree-builder 族）同构同源、不经共享库（extension 不能 import runtime 包，跨包异源为有意设计）。与两者有意异源的是 §4.1 末行 plugin 派生视图生成点（leafId 悬空**不过滤**——增量批部分数据，不丢数据优先）与 runtime 侧「降级 warn + 原样返回」的 SSOT 形态（对话流宁多显 vs 注入范围宁裁勿漏——G2 二分准则在各面的落地形态差异，均为有意设计非漂移）。

### 4.2 派生提取器族（随树）

| 模块 | 读取点 | 归类 | 判定理由 | 接入单元 |
|------|--------|------|----------|----------|
| `services/session/plan-state-extractor.ts` | `scanPlanStateEntries` / `extractPlanStateFromSessionFile`（SessionRecords 增量 + `getPlanState` 冷启，三处同批） | 随树 | plan 状态 = 当前状态（面板派生；「唯一派生函数」注释的作用域即此双路径，extension 侧 U6b 并行同构） | U6d |
| `services/session/session-records.ts` | 增量拉取编排 + 失效契约 | 随树（plan 路径）/ 照实（subagent/workflow 路径） | 撤回失效 = 丢 cursor 强制全量重建；全量重建时 plan 扫描接 leafId 裁剪、subagent/workflow 扫描不裁（照实构造性保持）、三水位字段同批处置 | U6d |
| `infra/pi/session-file-utils.ts` | `extractLatestModelFromJsonl`（model binding） | 随树 | 模型绑定 = 当前生效值（未来状态）；取数改活跃路径逆读——分支下命中被撤子树 `model_change` 即与 pi 真实生效值漂移 | U6d |
| `services/session/session-state-query.ts` | `extractLatestModelFromJsonl`（`session.getState` 冷读的模型/档位取数——import :37、调用 :252；filePath 经 `SessionStateQueryDeps` 定位注入缝取得，本模块不自行寻路）（2026-10-25 dev-merge branch-review 第 2 轮补登，当次 diff 引入） | 随树 | 模型绑定 = 当前生效值（未来状态），与 §4.2 `infra/pi/session-file-utils.ts` 行同族同函数同判定（活跃路径逆读的读取语义落在 file-utils，本模块是冷读查询链调用方、零追加裁剪逻辑） | U6d（随 file-utils 行） |
| `infra/pi/session-model-tail-read.ts` | `findModelChangeBaselineBefore`（历史按窗口读取时的模型基线：读 [0, endOffset) 前缀建 id → 父节点映射，从窗口首条 entry 的真实父亲沿 parentId 链回溯，取链上最近一条 `model_change`；同模块第二读取函数——首函数 `extractLatestModelChangeFromJsonl` 见 §6 N16；2026-11-28 dev-merge branch-review 第 1 轮 dmg-r1-1 补登，当次 diff 引入；R2 锚点已补该函数名，后续读者可检索。消费方 = `services/session-history.ts` `windowModelBaseline`——窗口含 `model_change` 且不含文件头时前插基线伪消息，派生视图产物进 §4.1 重建链同一转换链） | 随树 | 模型基线 = 窗口起点处的当前生效值（未来状态，非「发生过什么」）：回溯链 = 活跃路径 parentId 链，被撤子树天然不在链上、其 `model_change` 不进基线派生（与 §4.2 `extractLatestModelFromJsonl` 活跃路径逆读同族语义）；带进程内读缓存（baselineCache，数据归属登记见 data-source-registry 主表 #97）；非 U6 撤回管线接线，撤回后下次窗口读取按新活跃路径重算即正确语义，零追加单元 | U6a（随 session-history.ts 行） |

### 4.3 照实豁免族（U6 领地内判定）

| 模块 | 读取点 | 归类 | 判定理由 | 接入单元 |
|------|--------|------|----------|----------|
| `services/session/subagent-extractor.ts`（经 `session-file-extraction.ts` 共享骨架） | `scanSubagentEntries` / `extractSubagentsFromSessionFile` | 照实 | run 真实执行过，与工具副作用残留同口径 | — |
| `services/session/workflow-extractor.ts`（同上骨架） | `scanWorkflowEntries` / `extractWorkflowsFromSessionFile` | 照实 | 同上 | — |
| `services/session/journal-projection.ts` | journal 派生视图的 session entry 冷启动路径（`scanSubagentEntries` / `scanWorkflowEntries` 喂入 v1 源——import :59-60、消费 :742-743） | 照实（随消费方） | 与 subagent/workflow-extractor 同业务含义同口径——run 真实执行过，v1 源按文件事实恢复进派生视图（与 journal tail 增量合并为同一派生视图源表） | — |
| `services/session/session-file-extraction.ts` | `extractRecordsFromSessionFile` 读取骨架 | 随消费方 | subagent/workflow 照实；plan（U6d）随树——骨架自身不判语义 | — |
| `services/usage/usage-stats-service.ts` | `createReadStream` + readline 逐行扫描 sessions 目录（R3 读者） | 照实 | token 真实消耗过；usage 页照计被撤子树消耗（A14 验收锚） | — |
| `infra/pi/session-file-utils.ts` | `extractSessionName`（侧栏名 fallback） | 照实 + 已知边界 | 名字是已发生事实，残影可接受（见 §7 边界 ②） | U6d（注释登记） |
| `infra/pi/session-file-utils.ts` | `extractSessionOutcome`（JSONL fallback） | 照实 + 已知边界 | 结局为已发生事实（同上） | U6d（注释登记） |
| `infra/pi/session-file-utils.ts` | `scanSessionMeta` / `scanPiSessions`（侧栏扫描汇总） | 照实 + 已知边界 | 侧栏元信息汇总按文件事实（同上） | U6d（注释登记） |

### 4.4 领地外照实/非派生视图族（§6 新发现）

| 模块 | 读取点 | 归类建议 | 判定理由 |
|------|--------|----------|----------|
| `services/session/trace-sync.ts` | trace 条目清单读取（RPC 权威 + `parseSessionHeader`/文件补读，`parseSessionTraceJsonl` 解析） | 照实 | trace / system-prompt 留痕 = 审计条目清单 |
| `services/session/session-fork.ts` | 读源 JSONL 按 entryId 树回溯截断（`parseJsonl`） | 照实 + 已知边界 | fork = 用户显式选历史点复制（见 §7 边界 ③） |
| `services/session/subagent-engine-history.ts` + `session-records.ts` `getSubagentHistory` | `record.sessionFile` 直读（非 pi 引擎历史三级降级链） | 照实 | subagent 会话历史已发生；subagent session 文件独立于主 session 树 |
| `services/session/btw-service.ts` + `btw-fork-exec.ts` | btw 线目录扫描（`readdirSync` + `readSessionHeader`） | 照实 | btw 旁路对话记录 = 独立文件、已发生事实 |
| `services/session/restore-seeding.ts` + `infra/pi/session-file-streaming.ts` | 归一化管线（session_end 识别 / cwd 修复，分块正序逐行变换原子替换） | 非派生视图读者 | 逐行透传格式修复，不生成派生视图、不丢行 |
| `services/session/import-source-external-file.ts` / `import-source-zcode.ts` / `import-service.ts` + `infra/pi/session-file-external-scan.ts` | 外部 session 导入扫描（`scanPiSessions` 去重双检 / `scanExternalSessions` 轻量提取） | 照实（非派生视图） | 读外部目录非活跃 session；导入 = 复制事实，撤回机制不触及 |
| `services/session/session-message-count.ts` | `countSessionMessagesInFile`（createReadStream + readline 流式逐行计数 user/assistant 消息，R3 读者——2026-10-12 分支审查补登，当次 diff 引入） | 照实 | 消息条数 = 已发生事实面（与 usage 统计同口径——对话确实发生过这些条数；悬停详情卡展示用途，不注入模型上下文）；损坏行跳过、ENOENT 归 0 的口径不影响照实判定 | — |
| `services/session/session-content-cascade.ts` | `cascadeDeleteSessionContent` 删除前的读取点：被删主文件 `readFileSync` 直读枚举 subagent-record 锚（:225 一带）+ 全池 `.jsonl` 引用并集流式扫描（:310 一带）——**readFileSync 直读形态不被 R1-R4 任一函数族锚点覆盖，可检索性由 R2 增补的 `cascadeDeleteSessionContent` 标识符锚承载**（2026-10-12 分支审查补登，当次 diff 引入） | 照实 | 扫描对象 = subagent-record 注册/终态条目（run 真实执行过的事实记录，与 subagent/workflow-extractor 同族同口径）；用途 = 删主会话的 fork 共享防护（引用并集命中即整族保留，宁保留不误删）；与撤回互斥——真删除路径专用（restore 清场 / forceQuit 等存活路径不经本模块），撤回管线不触及该读者 | — |
| `services/session/events-projection.ts` | record 族派生视图 entry 源（冷启动路径：`session-records.ts:513` `scanRecordFamilyEntriesFromSessionFile` 流式扫描 → :514 `applyEntryBatch`；活跃路径：get_entries 游标 → :758 `applyEntryBatch`——本文件仅头部注释自述该消费致 R2 锚点命中，自身不调扫描） | 照实 | v2 subagent/workflow 注册/终态条目 = run 真实执行过的事实记录，与 subagent/workflow-extractor、journal-projection 冷启动路径同业务含义同口径（扫描不裁剪，照实构造性保持；plan 家族不进派生视图，无随树路径）；事件源（record 事件文件 / run journal）为 record 域独立文件，不在 pi session `.jsonl` 普查对象内；读取语义落在 session-file-extraction 骨架 + session-records 编排（均已登记），撤回重建经 session-records U6d 全量重喂——零追加单元 |
| `services/archive/archive-service.ts` | 归档域读取点两处（2026-10-20 dev-merge branch-review dmg-r1-3 补登，当次 diff 引入；R1 锚点命中 `utils/jsonl` import、R2 锚点命中 `extractSessionName`，可检索性由既有锚点承载无需增补）：①`parseJsonl` 全量解析喂 summary-extractor（后台压缩任务的 D4 摘要提取）②`extractSessionName` 簿记名称尾读（staging 簿记骨架与自愈补写的 name 字段数据源） | 照实 | 归档摘要与会话名称 = 已发生事实（对话确实发生过、名称确实提取过），与 §4.3 `extractSessionName`（侧栏名 fallback）/ §3 rename-session 起名输入同口径；读取对象 = 已离场（pi 已终止、sessions/ 原路径已 rename 走）的归档明文主文件，撤回机制不触及 archive/ 树（互斥不变量 4 物理隔离），无注入模型上下文通道 | — |
| `services/archive/archive-self-heal.ts` | 行 4 孤儿明文首行 header 读取（`parseSessionHeader` 取 sessionId/cwd 归属判定——R2 锚点命中；2026-10-20 dev-merge branch-review dmg-r1-3 补登，当次 diff 引入） | 非派生视图读者 | 启动自愈 = 崩溃残留的文件维护管线（归位 / 补簿记 / 搬回原位），逐文件事实驱动、不派生展示视图、不丢行——同 restore-seeding 归一化管线口径（N11 同族）；读取对象 = 归档目录内孤儿文件（非活跃树），header 读取只承载归属判定非内容重建 | — |
| `scripts/sweep-orphan-session-dirs.mjs` | `readSessionHeaderId` 活跃会话 id 取数源（pi 会话文件 `<dataDir>/agent/sessions/**/*.jsonl` 与 btw 线文件 `<storeRoot>/<mainSid>/btw/*.jsonl` 首行 header 取 `entry.id`，`collectPiSessionIds` / `collectBtwLineIds` 逐个调用；2026-10-25 dev-merge branch-review dmg-r1-2 补登，当次 diff 引入——scripts/ 无构建链 ESM 同语义镜像读者，§2 既有锚点族 grep 范围只覆盖 packages/runtime/src、extensions/、resources/plugins，可检索性由 S1 锚承载） | 非派生视图读者 | header id = 会话身份事实，只读首行、不消费消息内容；删除目标构造性不含带 session 文件的目录（id 命中即保留）——同 archive-self-heal header-only 口径（身份判定，非内容重建）；脚本写点登记见 data-source-registry §4 ㉑ | — |
| `scripts/s2-session-entry-diff.mjs` | S2 判据的会话条目增量白名单工具（`parseSessionFile` 整文件 `readFileSync` 读 + 逐行解析，before/after 两时点各一遍；`diffSessionLines` 以 entry.id 为指纹做多重集差集取增量；`classifyEntry` 对增量条目按条目类型对照基线清单判 allow/forbid/unknown——裸 `readFileSync` 形态不被 §2 既有锚点族 E1/E2/R1-R4/S1 任一覆盖，可检索性由 S1 增补的 `parseSessionFile\|diffSessionLines` 函数名锚承载；2026-10-31 dev-merge branch-review dmg-r1-1 补登，当次 diff 引入） | 非派生视图读者（审计工具） | 只读两时点快照做增量判定，不派生展示视图、不注入模型上下文；按「主 session JSONL 条目类型基线清单」判白名单，基线单源 = `packages/shared/src/execution/main-session-entry-baseline.json`（工具运行时直读、零内嵌副本）；审计口径 = 不从文件/日志中抹除——增量条目是否违规按文件事实判定，被撤子树条目照实参与判定，同 §3 session-reader 豁免登记形态（撤回后审计工具仍可查全量文件事实）；工具本体随 u-m0 交付，A2 / M3-5 判据直接消费 |
| `extensions/universal/provider-aggregation/e2e/{run-reconcile,run-arm,run-detect,run-gui}.mjs` | quota-watch 真机 e2e 探针族的 session 断言面四读点（run-reconcile `sessionFilesText` / `countInSessionFiles` / `countWakeMessages`，run-arm `collectSessionEvidence`，run-detect `sessionTextOf` / `hintMessagesOf`，run-gui `collectSessionText` 递归 agent 目录树——其余三探针扫 `--session-dir` 隔离目录；readdirSync + readFileSync 裸读会话 `.jsonl` 拼文，断言唤醒消息 `quota-watch:finished` custom_message 条目 / 失败消息 / hint 消息的在场与计数；裸读形态不被 E1/E2/S1 任一覆盖，可检索性由 E3 锚承载；2026-12-09 dev-merge branch-review 第 3 轮 dmg-r3-1 补登，当次 diff 引入） | 照实（e2e 断言面） | 唤醒 / 失败 / hint 消息是否落盘 = 投递已发生事实（断言面按文件事实判，重建即伪造，与 §3 通知对账读者同口径）；接入单元 = `docs/testing/e2e-map.json` E2E-QWATCH-01 e2e 清单（探针资产随 quota-watch 交付、pi bump 门禁跑面）；会话目录 mkdtemp 隔离 + teardown rmSync 自起自清，断言面不回灌模型上下文、不派生生产视图，撤回管线不触及 |

### 4.5 消费方委托（锚点命中、自身不读文件）

`infra/pi/session-store.ts`（session-file-utils 聚合 port）、`services/session/session-internal.ts` / `session-service.ts` / `session-lifecycle.ts` / `session-scanner.ts` / `session-model-control.ts` / `event-interpreter.ts` / `import-*` 编排、`services/session-history.ts` 之外的 `session-entry-mapper` re-export 链、`transport/session-message-handler.ts`、`services/preset-service.ts`、`services/ports/session.ts`、`interfaces.ts` / `types.ts` / `index.ts`、`utils/history-reverse-read.ts`（共享工具，随消费方归类）、`session-binding-fields.ts` / `session-binding-sidecar-io.ts`（sidecar 读写，非 jsonl 读者）、`session-residue-cleanup.ts` / `session-scan-degraded.ts`（扫描辅助）、`services/session/workflow-step-merge.ts`（纯函数合并模块——头部注释提及 `extractWorkflowsFromSessionFile` 致 R2 锚点命中，自身不读文件，输入为内存派生视图数组）、`infra/pi/session-file-locator.ts`（主会话两段定位实现——段 1 `sessionMetaCache` 全表遍历 / 段 2 `scanPiSessions({ force: true })` 全扫按 id 匹配（import :36、调用 :72），自身不解析 JSONL：解析语义落在 §4.2 / §4.3 已登记的 `session-file-utils.ts` 扫描器族；2026-10-25 dev-merge branch-review 第 2 轮补登，当次 diff 引入）、`services/session/session-state-projection.ts`（组合根 deps 装配点——R2 命中为 :51 / :53 注释提及 `scanPiSessions`，实际经 :202-203 把 `findCachedSessionFileById` / `findScannedSessionFileById` 注入 `SessionStateQueryDeps` 的四定位缝，一行委托；2026-10-25 dev-merge branch-review 第 2 轮补登，当次 diff 引入）、`utils/jsonl.ts`（jsonl 解析原语，§1 普查通道本体——R2 命中为注释提及 `extractSessionName`）、`services/file-service.ts`（纯读会话上下文两级解析 `resolveSessionContext` 的磁盘段 + btw 布局段——磁盘段 `scanPiSessions({ force: true })` 实读会话 header meta 按 id 匹配（import :37、调用 :93），消费 cwd/id；btw 布局段 `findBtwLineFileByLayout` 仅判线文件存在性（调用 :97）；自身不解析 JSONL：读取语义落在已登记的 `session-file-utils.ts` 扫描器族；归类「未来状态随树」——消费的 cwd 是当前生效值（session.create 确立的受信工作目录的落盘形态），非已发生消息事实；2026-10-31 dev-merge branch-review dmg-r1-2 补登，当次 diff 引入）、`services/git-service.ts`（cwd 解析经 file-service `resolveSessionContext` 间接消费同源 header meta（import :32、调用 :77）——R2 命中为 :124 注释提及 `scanSessionMeta`（getStatus 空 cwd 论证的 fail-fast 依据），自身不调扫描、不解析 JSONL：读取语义落在 file-service `resolveSessionContext` 与 `session-file-utils.ts` 扫描器族，归类随 file-service 行「未来状态随树」；2026-10-31 dev-merge branch-review dmg-r1-2 补登，当次 diff 引入）、`infra/pi/session-header-version.ts`（pi 会话 header 格式版本告警计数模块——R2 命中为 :5 / :43 注释提及 `parseSessionHeader`，自身不读文件、不解析 JSONL：仅接收 `session-file-utils` 已解析的 version 数值做计数告警（`countUnknownSessionHeaderVersion`，消费链 session-file-utils.ts:68/:92），fs 读取语义落在已登记的 `session-file-utils.ts` 扫描器族，归类「未来状态随树」——告警计数无持久语义，随消费链归类；2026-10-31 dev-merge branch-review dmg-r2-1 补登，当次 diff 引入）、`services/ports/turn-index-scanner.ts`（ITurnIndexScanner port 类型声明——type-only import 自 infra 实装，自身不读文件）、`services/session/turn-index-store.ts`（turn 边界索引构建编排——JSONL 边界扫描与 entryId 校验经构造注入的 scanner port 调用，自身 fs 读写仅 history-index/ 索引 sidecar；两者 2026-11-04 dev-merge branch-review 第 2 轮 dmg-r2-1 补登，随 R2 锚增补 `scanTurnBoundariesForward|verifyTurnBoundaries` 新命中——读取语义分别落在 §4.1 `infra/pi/turn-index-scanner.ts` 行与 `services/session/history-reader.ts` 行；同批增补锚另命中的组合根 `index.ts` 为本段既有泛名登记）`services/session/cold-session-terminal.ts`（冷会话终态写编排——R2 命中为 deps 接口方法名 `extractSessionOutcome` 字样（:24 deps 接口声明、:47 调用），自身不读文件：读取语义落在组合根注入闭包 `sessionStore.extractSessionOutcome`（sessionStore port → session-file-utils sidecar 尾读，§1 旁路 sidecar 口径），归类随消费链「未来状态随树」——N3/N4 终态写以现有 outcome 判 first-terminal-wins，无已发生事实照实语义（形态参照 session-state-projection.ts 委托登记条目）；2026-12 fix-mobile-ask-user 分支 dev-merge branch-review data-governance MF-2 补登，当次 diff 引入）、——读取语义全部落在上表已登记的实现模块。

## 5. 非文件读者（session_tree 事件消费者，知悉登记）

| 包 | 消费点 | 说明 |
|----|--------|------|
| permission | `index.ts` `pi.on("session_tree")` → statusline/footer 重绘 | 重绘时读新分支 config，不读 session 文件 |
| subagent-workflow | `session_tree` → `terminateRunningRuns` | 撤回编排以 workflow-running 前置检查阻止该副作用触发（撤回遇活跃 run 不放行） |

**runtime 侧插件读者（readEntries 通道，非 session_tree）**：当前无插件经该通道消费 session 条目——`scheduler-manager` 面板已改为直接读取任务库快照文件（`readSchedulerStore`），任务数据独立于会话流，撤回不产生任务侧重建动作。

`session_tree` / `session_before_tree` 不经 RPC 事件流（extension 进程内专属）；runtime 侧完成确认走 reply + get_entries 校验（该读者归类登记见 §6 N13）。

## 6. 设计判定清单之外的新发现读者（已裁决）

以下读者由机器锚点命中、不在 message-revoke 设计 §5 U6 的逐项判定清单内。裁决（2026-09-24 流水线主 agent，依据 = G2 二分准则「未来状态随树 / 已发生事实照实」+ 注入范围判定）：**N1-N12 全部维持照实 / 非派生视图归类，零追加单元**——run / 通知 / bash 执行 / 压缩计数 / trace / fork / btw / 导入均为已发生事实（重建即伪造事实），无一注入模型上下文。附核实项：smart-context 压缩组装的文件重注入（compact-handler `readFileForReinject`）读的是项目源码文件而非 session 数据、且输入 branchEntries 来自活跃路径——撤回后新压缩输入天然不含被撤内容，与撤回零冲突。N13/N14 为分支审查补登（2026-10-01，理由见行内）：两者读取走 getEntries RPC 通道，不在 runtime 侧锚点命令族（E1/R1/R2/R3 重跑均不命中）——登记缺口不被机器锚点拦截，按 C-proc-28 登记义务归类；§2 已补 R4 检索锚（runtime 侧 client.getEntries 通道），该通道后续读者可被检索、不再漏网。N15 为分支审查补登（2026-10-04，理由见行内）：R2 锚点命中侧内的存量漏登（非当次 diff 引入），按 C-proc-28 登记义务归类。N16 为分支审查补登（2026-10-07，理由见行内）：当次 diff 引入的新读者（subagent 成员详情的 model_change 尾条目派生），按 C-proc-28 登记义务归类。2026-10-12 分支审查另补登两读者（当次 diff 引入，不占 N 编号、登记落 §4.4 表）：`session-message-count`（R3 锚命中）与 `session-content-cascade`（readFileSync 直读不被既有锚点覆盖，R2 已增补 `cascadeDeleteSessionContent` 检索锚），均归类照实，判定理由见 §4.4 行内——依据同 N1-N12 口径（已发生事实，无模型注入通道）。2026-11-02 dev-merge branch-review dmg-r1-6 补登五条（N17-N21）：当次 diff 在 extensions 三域与 core 库引入通知对账补投的判据读点（extension 侧四读点同批补登于 §3，subagent-core 新读者 = N17）；§2 补锚 C1 把 `packages/subagent-core` 纳入检索范围后，命中侧同时暴露四条存量读者（N18-N21，非当次 diff 引入——该包此前不在任一锚点 grep 范围、亦不在 C-proc-28 的 scope 两段内，按 §2 补全规则同批归类登记）。N17-N21 全部维持照实，零追加单元。

| # | 读者 | 归类（已裁决） | 判定理由 |
|---|------|----------|------|
| N1 | subagent-workflow `jsonl-run-store.loadAll` | 照实 | 与 runtime workflow-extractor 同业务含义，直接归入既有豁免口径 |
| N2 | subagent-workflow notify ledger 恢复 | 照实 | 通知账本对账幂等依赖全量事实 |
| N3 | pending-notifications 每 turn 全量扫描 | 照实 | 后台任务活跃性事实；与撤回编排 workflow-running 检查互斥不冲突 |
| N4 | base-tool-enhance `reconcilePendingEntries` | 照实 | bash 后台 pending 对账事实 |
| N5 | rename-session 起名输入（`countUserMessages` / `extractUserPromptText`） | 照实 | 历史事实分析；残影可接受（见 §7 边界 1） |
| N6 | smart-context `countCompactions` | 照实 | 压缩已发生、消耗已产生（usage 同口径） |
| N7 | runtime `trace-sync` | 照实 | 审计条目清单 |
| N8 | runtime `session-fork` 截断复制 | 照实 + 边界 ③ | 用户显式选点复制 |
| N9 | runtime `subagent-engine-history` / `getSubagentHistory` | 照实 | subagent 独立文件不随主树 |
| N10 | runtime `btw-service` / `btw-fork-exec` | 照实 | 独立旁路文件 |
| N11 | runtime `restore-seeding` + `session-file-streaming` | 非派生视图 | 逐行透传无派生视图可裁（文件维护管线，裁剪反而丢数据） |
| N12 | runtime 导入族（import-source / external-scan） | 照实（非派生视图） | 外部目录，撤回机制不触及 |
| N13 | runtime `session-tree-snapshot` `readTreeSnapshot`（get_entries 快照——定位 / 信令前校验共用一次拉取，回退后校验复用同款读点；非派生视图构建）。读点原在 `revoke-orchestrator` 内联，随纯函数搬家迁入共享模块（edit-resend 设计表 1 A-rt-class），消费方两编排：撤回（`revoke-orchestrator`）+ 编辑重发（`edit-resend-orchestrator`） | 照实 | 树回退定位与活跃路径校验读者，非派生视图构建：校验对象是树回退定位所需的活跃路径状态（与 §4.1 U6a 重建链同语义域），但读 get_entries 全文件快照、不派生展示视图、不注入模型上下文——幂等判定「目标不在活跃路径但全文件存在」正需全文件事实（撤回 = 幂等已撤；编辑重发 = 拒绝 no-mapping），按活跃路径裁剪反而使读者失效。归类照实（已发生文件事实），零追加单元；机制裁决见 ADR-0076（decisions.md:295「完成确认 = reply 后 get_entries 校验」） |
| N14 | runtime `session-delivery-registry` `readTranscriptUserTexts`（getEntries 全文读，`resync/rebuild/在途宽限扫描` 三调用点共用读点——判 delivered / 判重；非派生视图构建） | 照实 | 投递对账读者，判据 = 「投递已发生」事实：user 文本集合按裸标记扫描，命中 transcript → 判 delivered 抑制重建/重投（被撤条目已进文件恒判 delivered，不重建重投、无复活破坏）；未命中才重投（必达优先于去重，读取失败保守判未送达）。读 getEntries 全文件 user 文本、不派生展示视图、不注入模型上下文。与 N13 同走 getEntries RPC 通道（E1/R1-R3 锚点族外，2026-10-01 分支审查补登，按 C-proc-28 登记义务归类；通道检索锚 = §2 R4） | — |
| N15 | runtime `events-projection` record 族派生视图 entry 源（冷启动 `scanRecordFamilyEntriesFromSessionFile` 流式扫描喂入、活跃 get_entries 游标喂入——编排与喂入点均在 `session-records.ts:513-514` / :758，本文件头部注释自述消费致 R2 锚点命中；2026-10-04 分支审查补登，按 C-proc-28 登记义务归类） | 照实 | 与 subagent/workflow-extractor、journal-projection 冷启动路径同业务含义同口径——v2 注册/终态条目 = run 真实执行过的事实记录，扫描不裁剪（照实构造性保持）；plan 家族不进派生视图，无随树路径；事件源（record 事件文件 / run journal）为 record 域独立文件，不在 pi session `.jsonl` 普查对象内；读取语义落在 session-file-extraction 骨架 + session-records 编排（均已登记），撤回重建经 session-records U6d 全量重喂。归类照实，零追加单元 | — |
| N16 | runtime `subagent-engine-history` `readPiSessionLatestModelChange`（薄委托 `infra/pi/session-model-tail-read.ts` `extractLatestModelChangeFromJsonl`——2026-10-07 分支审查补登：实现随 dmg-r1-5 下沉 infra/pi 单点（落点模块自 session-file-utils 按其 max-lines 预算拆出，扫描骨架仍复用该模块 scanJsonlFromTail），JSONL 尾读骨架 + `{ activePath: true }` 活跃路径裁剪与 §4.2 `extractLatestModelFromJsonl` 同款，登记条目跟随新落点；R2 锚点已补该函数名，后续读者可检索。`model-override-query.ts` 因头部注释提及该函数名致 R2 命中——其读取对象为 record 事件文件 / run journal（record 域独立文件，§1 不在普查对象，同 N15 口径），node:fs 直用登记见 runtime-layering §3④） | 照实 | N9 同口径：读取对象 = subagent 成员的 session 文件（record.sessionFile，成员引擎独立 spawn 的文件，C-sw-01 独立进程写），不随主树撤回；`model_change` 尾条目 = 已发生的显式切换执行事实（subagent-model-switch §7.2 审计口径「实际执行事实权威」），重建即伪造事实。实现带活跃路径裁剪是读取语义对成员文件自身分支形态的正确性（物理尾逆读会命中被撤子树 model_change 与真实生效值漂移），非 U6 撤回管线接线。归类照实，零追加单元 | — |
| N17 | packages/subagent-core `execution/notify/notify-reconcile.ts` `readSessionEntriesFromFile`（:436 `fs.readFileSync(sessionFile, "utf-8")`——主 session entries 全量读，通知对账补投的送达痕迹 / 投递日志判据源；生产装配 = `subagent-service.ts:233` 经 notify-host 注入 `readSessionEntries` 闭包，`notify-host.ts:68` 同源闭包注释；2026-11-02 dev-merge branch-review dmg-r1-6 补登，当次 diff 引入） | 照实 | 与 §3 三域对账读点同业务含义同口径——投递事实（`delivery-port-outbox` / `delivery-port-ack` 条目扫描判 delivered / journaled）是已发生事实，重建即伪造；宽容读侧纪律（文件不可读 → []、坏行跳过）不影响照实判定。core 包不在 C-proc-28 的 scope 两段（`extensions/**` / `packages/runtime/src/**`）内，按当次审查要求同册登记；检索锚 = §2 C1 | — |
| N18 | packages/subagent-core `execution/persistence/record-store.ts` 主 session 全文读三处（`recoverOrphanRecords` :1397 / `recoverEntryOnlyOrphans` :1449 / `scanLastRecordEntries` :1499——v2 注册 / 终态条目对重建 record，initSession 恢复段收编 + record 列表懒加载源；2026-11-02 dmg-r1-6 C1 锚补登，存量读者非当次 diff 引入） | 照实 | v2 subagent/workflow 注册 / 终态条目 = run 真实执行过的事实记录，与 §4.3 `subagent-extractor` / `workflow-extractor`、§6 N15/N17 同业务含义同口径（扫描不裁剪，照实构造性保持） | — |
| N19 | packages/subagent-core `execution/registry-reconcile/reconcile-sweep.ts` `collectActiveRegisterEntries`（:237——主 session `pending:register − pending:unregister` 差集，落盘收尾对账；2026-11-02 C1 锚补登，存量；候选集判据 = protocol 差集单点 scanPendingEntries + applyPendingDiff，本地无独立差集规则） | 照实 | 活跃 register 事实 = 已发生事实，与 §3 session-manager `watch-coordinator.ts` `recoverStaleRegisters`（同一 protocol 差集单点对账）、§3 pending-notifications 每 turn 全量扫描同口径（三读者同一判据单点）；不可读 → 空集（sweep 空跑、下轮重试）、坏行跳过 | — |
| N20 | packages/subagent-core `execution/assembly/session-pending.ts` `readActivePendingFromSessionFile` / `readPendingChunk` / `readPendingChunkFrom`（:219 readFileSync 全量 + :231/:235 openSync/readSync 增量 chunk——子进程 session 文件 pending 差集计数，agent_end 后代活性判定；2026-11-02 C1 锚补登，存量） | 照实 | 后代活跃性是已发生事实（register / unregister 落盘差集）；读取对象 = subagent 成员 session 文件（独立进程写，C-sw-01，§1 文件独立性口径），读侧以「被读文件所属 session id」为基准过滤 fork 继承残留。生产消费方已随 inproc session-runner 删除清零（D5 消亡登记），读点与机制本体留存、单测锁守——照实判定不变 | — |
| N21 | packages/subagent-core `execution/persistence/session-reconstructor.ts` `readJsonlEntries` / `reconstructFromFile`（:287 / :642）+ `readIdentityHeader` / `readIdentityTail` / `readIdentityAnywhere`（:613 / :669 openSync 定长 + :642 全文——成员 session.jsonl 重建 SubagentRecord 富数据与身份；调用侧 = `record-store.ts:2095` `getFullRecord`、`finalize-record.ts:102`、`record-store-rebuild.ts:482`；2026-11-02 C1 锚补登，存量） | 照实 | 成员 session 文件独立于主 session 树（C-sw-01，§1 文件独立性口径——同 §4.4 `subagent-engine-history.ts` 与 §6 N9/N16）；turns / eventLog / result = run 真实执行过的事实记录，重建即伪造；identity 条目（`subagent-identity` custom entry）读侧只承载身份恢复，文件缺失 / 损坏 / 格式漂移一律返回 undefined 不抛 | — |
| N22 | runtime `edit-resend-orchestrator` `verifyLabelAnchorPersisted`（openSync/readSync 文件尾 64KB 窗读——编辑重发复核通过后的盘面验证：label 持久化锚是否落盘；R1-09 wave-3 补登，wave-1 P-05-01 引入的读者漏登；2026-12-02 R2 锚点补 `verifyLabelAnchorPersisted` 函数名） | 照实 | 树回退落盘事实 = 已发生事实（锚是否 append 落盘的核验，重建/裁剪即伪造核验对象）；只读（openSync 'r'）、有界尾窗、坏行跳过——非常规文件前置（lstat isFile，R1-03 wave-3）防 FIFO open 挂起，读侧故障 fail-open 按内存复核放行（见 N13 同会话编排读者口径）；消费时机 = 复核通过后、派生态失效前，不派生展示视图、不注入模型上下文 | — |
| N23 | runtime `services/usage/usage-session-extractor.ts` `extractSessionFile`（createReadStream + readline 流式扫描——用量账本提取器，`usage-stats-service.ts` `scanFile` 的五分类单源重构宿主；2026-12-02 usage-ledger 分支引入）+ 其调用方 `usage-ingest-service.ts`（主会话两层目录 / 旧布局 subagent 会话 / 存储树 `ext-sessions/<rootSessionId>/subagents/sessions/` 新布局三路清单） | 照实 | token 消耗是已发生事实（与 R3 `usage-stats-service` 同业务同口径，A14 锚——usage 页照计被撤子树消耗）；撤回管线不触达：读侧零裁剪（照实构造性保持），扫描对象含已停写的旧布局存量与存储树现役两布局；读取失败返回部分结果 + failed 标志（调用方不推进游标，下次重解） | — |

## 7. 已知边界登记

1. **rename-session 起名视野**：撤回后被撤消息仍进入起名输入（照实口径）；起名为低频后台任务，输出是展示性标签，残影可接受。
2. **侧栏元信息残影**：session 名 / outcome / scanMeta 汇总按文件事实提取，撤回不回滚（被撤子树若含 rename / session_end 侧影，侧栏照实显示）。
3. **fork 源指向被撤分支**：fork 入口从活跃路径（对话流 UI）选择时被撤消息不可见、不可选；按 entryId 直接调 fork 指向被撤分支 entry 时照实复制（append-only 审计面同口径）。
4. **32MB oversize 降级**（撤回密集 session）：字段提取器族走 oversize 空态或逆序分块尾窗；对话流历史链 = 双预算窗口 + truncated 标记——撤回的可见代价 = 对话流可翻阅深度更早触顶（G2 已接受代价，恢复通道 = 删除会话或手动挪出 sessions 目录）。
