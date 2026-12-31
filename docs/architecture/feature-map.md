# taiji 功能开发地图

> 滚动快照，只留最新一份（启动新 Phase 前更新；历史版本直接删除，git 可追溯）。2026-09-13 由 `docs/feature-map/`（按日期命名）并入本目录并去掉日期后缀。

**快照日期**: 2026-09-13（初版 2026-09-11，基线 fix-crash-runtime @ af812599a） | **状态**: 长跑稳定性专项三大子项——crash-resilience（13 单元，设计文档已删除 git 可追溯）+ idle-pi-reclamation（6 单元，已按 ADR-0122 整体退役）+ crash-forensics-and-watchdog（21 单元），crash-resilience 与 crash-forensics 双 Gate 绿（crash-forensics Gate B 终判通过，`a266e42f1`）；当前进行中：subagent 永久会话模型（见「〇、进行中」）。

---

## 〇、进行中：subagent 永久会话模型（两态 + 万物可续聊，P0）

### 功能概述

把 subagent 从「任务」（有终态、形态枚举决定复活资格）重构为「会话」（无终态、只有占用与意愿两个正交维度）——状态机收敛为 `running | idle` 两态，任何 record 任何时候都能同 id 续聊（含被取消/被关闭/宿主重启后/zcode 引擎）；主 agent 与 subagent 在 pi 进程 RPC 上的 7 处同型实现收敛为公共包 `@zhushanwen/pi-rpc`。设计 [subagent-permanent-session-model.md](subagent-permanent-session-model.md)（风险 10/10，P0，2026-09-12 用户裁决）。

### 当前状态（截至本快照）

- 设计已实施全单元落毕（U1-U9 + u-foundation + U6b/U8a/U8b，dev-flow），偏差 40+ 条登记于 impl-plan §5（`.taiji-harness/`，不入库）；约束已回写 C-data-20 / C-proc-13（C-data-22 zcode 会话库 TTL 已随 2026-12-29 多引擎抽象退役删除，constraints.json 不再登记）。
- 验收（phase 5）已收官：三个真实缺陷 P1（cancel settle-window 重校准 + stale round-arrival 检查）/ P2（resurrectColdRecord 补 engine/engineHandle 水合）/ P3（worktree 重建闭环）已修复（`d01f0f225` / `5dcb99453` / `8ea19681e`），scripts PASS（`a2a1f0df4`）。
- 工作分支 `feat-subagent-continuout-chat-refactor`（已合流 dev-0.9.19 基线）。

---

## 派发模型档位（model-tiers，2026-12 交付）

### 功能概述

派发模型档位：用户把「模型 + 思考等级」组合起具名档位（fast / deep），subagent / workflow / managed session 派发按名引用、spawn 边界展开为 `provider/id:level`；全局默认表 + 会话覆盖两级档位表，run 级快照保证一个 run 内解析不随文件变化。分级 P1（FEATURE-PRIORITIES §3）；四象限解析规则表与模型解析共用单一语义源（ADR-0218）。能力登记 = verify-taiji capabilities/model-tiers.md（tiers.table / tiers.composer / tiers.settings）+ P0-P1-COVERAGE 矩阵 P1 第 6 行。

### 关键落点

| 面 | 载体 |
|------|------|
| 展开 / 解析 | `packages/subagent-core/src/execution/assembly/model-tiers.ts` + `model-config-service.ts`（读侧三态、展开、run 级快照、tier_not_found / no_tiers / tier_table_invalid） |
| 协议 | `packages/shared/src/protocol.ts` 档位域五 RPC（config.getModelTiers/setModelTiers + session 三 RPC，view `ModelTiersView`；broadcast `config.modelTiers` / `session.modelTiers`） |
| 存储 | 全局表 `<agentDir>/config/model-tiers.json`；会话覆盖表 ext-sessions 树域 13（`packages/shared/src/paths.ts` 具名推导，删会话随整树回收） |
| UI | composer 档位 popover（来源徽标 / 行内模型思考联动 / 恢复继承 / 窄宽图标 only）+ 设置页「模型档位」分区（renderer model-tiers 面板） |
| 验收 | 真机探针族 `scripts/model-tiers-probe/`（T1-T4 + B1-B23，harness 自带 mock LLM）+ UI 薄壳 `e2e/model-tiers/` 七件（剧本实体在 verify-taiji scenarios/model-tiers-b1x-*.mjs）；登记对账 = e2e-map `E2E-TIERS-01`（assets 全集 28 项，B23 探针机器检查） |

---

## 一、崩溃韧性中短期防治（crash-resilience D1-D7，13 单元；设计文档已删除，git 可追溯）

### 功能概述

按崩溃场景设五道防线，目标「单个组件出错不再杀死 session、崩溃后用户能自动恢复、每次崩溃都有日志可查」：extension 异步回调检查（消灭 9/3 实锤的最大崩溃源）、renderer 错误边界与崩溃自动恢复（熔断防循环）、出站帧传输预算、历史读取/传输双层内存预算（游标分页）、pi 崩溃自动 respawn（join 语义 + 用户可见）。设计与实施计划已删除（git 历史可追溯）——crash-resilience.md（v9，独有档案已并入 crash-forensics-and-watchdog.md 附录 D）/ crash-resilience.impl-plan.md（13 单元 5 Wave + 偏差 D1-D19）。

### 关键落点

| 防线 | 载体 |
|------|------|
| D1 extension 检查 | `extensions/shared/ext-kit/src/guards/index.ts`（guardStaleCtx：代际检查主判 + stale 文案兜底分诊）；6 包接入（smart-context / plan / scheduler / structured-output / subagent-workflow）；21 包普查判定表 [stale-ctx-audit.md](../../../extensions/shared/ext-kit/src/guards/docs/stale-ctx-audit.md)；PS-30 文案门禁探针（pi-semantics.json + check-pi-semantics.mjs）；约束 C-pi-17（2026-09-13 改号）|
| D2 renderer 恢复 | `apps/electron/main/window/recovery-policy.ts`（60s 滑窗 ≤3 次熔断）+ `window-factory.ts`（render-process-gone 自动 reload / 静态错误页）；错误捕获三件套 + renderer-log IPC 落盘（`apps/electron/main/logs/`，限流合并）；恢复提示条 `useCrashRecoveryNotice.ts` + CrashRecoveredBar；约束 C-proc-16 |
| D3 出站帧检查 | `packages/runtime/src/services/message-bus/outbound-frame-registry.ts`（8 条大字段穷举）+ `message-bus.ts` push 截断（seq 语义内，drop 时 rollbackSeq）+ `transport/message-broker.ts` reply 超限 envelope；8MB 告警 / 32MB 截断双档；约束 C-comm-14 |
| D4/D5 历史预算 | 读侧：`services/session-history.ts` + `services/session/history-reverse-read.ts` + `infra/pi/session-file-streaming.ts`（32MB 预检五档 + 逆序分块尾读）；传输侧：20 turns / 640KB 双预算 + 游标分页（`session.history` RPC cursor 参数，core `useChat.ts` 翻页 + `truncated-window.ts` 窗口态 SSOT）；「加载更早」prepend + **触顶自动续载**（renderer `useLoadMoreHistory.onScrollOffset`，2026-09-19）+ 顶部条 **pill 化**（`TruncatedHistoryBar` 悬浮胶囊，条高 52→44 与预留常量恒等、条下净空 22→30px，2026-10-15） |
| D5 entryStates 截断 | `packages/core/src/domain/chat/apply-entry-utils.ts`（64KB 条目截断，live/reload 共用同一截断层） |
| D6 取证与水位 | `packages/runtime/src/infra/logger.ts`（主日志 date+size 双策略轮转 + pi-crash 崩溃上下文落盘 + 5min 内存水位行）+ `apps/electron/main/logs/main-logger.ts` / `log-retention.ts`（main 侧 stderr rotation + 每日保留期复扫） |
| D7 pi 自动 respawn | `packages/runtime/src/services/session/pi-respawn.ts`（5s 延迟 + 连续 2 次熔断 + join 语义 + shutdown/删除 cancelAll）；`session.restored/restoreFailed` 入 ring 回放可见 + respawnPending 过渡态 + 对话流恢复提示；裁决修订见 pi-exit-notification-and-respawn.md §6.2（v6：lazy → bounded proactive；已删除，git 可追溯） |
| 图片落盘 | `packages/core/src/domain/chat/image-cache.ts`（hash→路径记账，单 session 64MB 帽）+ `apps/electron/main/images/`（三通道清理） |

---

## 二、空闲 pi 回收（idle-pi-reclamation，6 单元）——已整体退役（ADR-0122）

### 功能概述

原方案（空闲 2h 且 30min 内未被查看的 session 由 reaper 最小摘除，下次使用惰性 restore）已按 ADR-0122 防御机制清查整体退役：`idle-pi-reaper` 模块、`reclaimManagedSession` 摘除编排、`TAIJI_RUNTIME_PI_RECLAIM_*` 阈值/env 旋钮与 real-pi 端到端回收测试均不在当前仓库，现行不再有基于空闲时钟的自动回收动作。设计与实施计划已删除（git 历史可追溯）——idle-pi-reclamation.md / idle-pi-reclamation.impl-plan.md。

当前只保留查看时间戳这一确定性事实：`session.switch` 记录 `lastViewedAt`，由 crash-forensics 的 checkpoint 持久化，并作为 `startup-reattach` 真补集过滤的输入（活跃窗口 = `lastActivityAt` 2h / `lastViewedAt` 30min）；该事实不驱动任何回收动作。

### 关键落点

| 层 | 载体 |
|------|------|
| 查看时间戳 | `packages/runtime/src/services/session/session-service.ts`（`lastViewedAtBySession` per-session map + `markSessionViewed` / 查询 / 删除）；写入触发 = `session.switch` 处理器入口（`getSummary` 之前；summary 命中与 `ensureActive` 自动恢复两条分支均记录，不依赖恢复成败；`packages/runtime/src/transport/session-message-handler.ts`） |
| 清理挂点 | `packages/runtime/src/services/session/session-entry-removal.ts`（真删除汇聚点清理 `lastViewedAt` 条目） |
| checkpoint 持久化 | `packages/runtime/src/services/session/runtime-checkpoint.ts`（`lastViewedAt` 条目字段，随 checkpoint 快照写入/读取） |
| 过滤消费 | `packages/runtime/src/services/startup-reattach.ts` `shouldReattachEntry`（`lastViewedAt` 30min 窗口；活跃窗口常量 = 同文件 `REATTACH_ACTIVE_IDLE_MS` / `REATTACH_ACTIVE_VIEWED_MS`） |
| 已退役项 | reaper 模块 / `reclaimManagedSession` / `TAIJI_RUNTIME_PI_RECLAIM_*` 阈值与环境旋钮 / real-pi 回收集成测试均不存在（ADR-0122 保留白名单段；清查登记原 defense-mechanism-cleanup.md 已删除，git 历史可追溯） |
| 历史字段 | `packages/shared/src/crash-log-schema.ts` 的 `reclaimed` 事件与 `idleMs` / `lastViewedAt` 字段保留，仅供旧 运行日志 解析，无新写入方 |

---

## 三、崩溃取证闭环与看门狗（crash-forensics-and-watchdog D1-D9，21 单元）

### 功能概述

补齐专项最后断链「取证与兜底」：统一崩溃登记（双文件 append-only JSONL + 条件信号事件化，评估器唯一输入）+ 触发条件评估器（附录 A 20 条暗债的纯函数消费端）+ 诊断一键导出（E7 用户出口）+ checkpoint 自动恢复（E5a 无条件档，runtime 死后活跃 session 自动 reattach）+ 看门狗与滚动重启（E5b/c 代码完整交付、武装挂 Gate W 数据门默认 off）。批次补课 4 小项随附（tee size 轮转 / 入站 parse 检查 / 截断反转 supersession / 审计覆盖检查）。设计 [crash-forensics-and-watchdog.md](crash-forensics-and-watchdog.md)（v9），实施 crash-forensics-and-watchdog.impl-plan.md（21 单元 8 Wave + 偏差 #1-#32；已删除，git 可追溯）。

### 关键落点

| 块 | 载体 |
|------|------|
| E1 崩溃登记 | `packages/shared/src/crash-log-schema.ts`（event 20 值枚举 SSOT，v7 删 oom）+ runtime writer `packages/runtime/src/infra/crash-log.ts`（10MB×3 段级联）+ main 双胞胎 `apps/electron/main/logs/crash-log.ts`；写入点矩阵接线（session 生命周期 / 收割回收 / 条件信号 / supervisor 判别式四挂点 / marker 补记）；约束 C-data-21（2026-09-13 改号）|
| 触发条件评估器 | `apps/electron/main/diagnostics/trigger-evaluator.ts`（附录 A 20 条全状态表纯函数）+ main 每日巡检（越线 WARN + trigger-review 登记事件） |
| 诊断导出（E7） | `apps/electron/main/diagnostics/export-diagnostic-bundle.ts` + IPC（零新依赖 zip，缺文件降级）+ 设置页 SystemDiagnosticsSection + Panel.vue 死态块入口 + 知情文案三方共用 |
| E5a checkpoint 恢复 | `packages/runtime/src/services/session/runtime-checkpoint.ts`（五契约：删除属主双轨 / staleness / tmp+rename / 失败现场保留 3 份 / 风暴防护）+ `startup-reattach.ts`（真补集过滤 + 收割 promise 等待 + 高水位即时查询延迟 + 并发 2）+ `infra/mem-pressure.ts` + main 侧冷启动可信度（resolveColdStartTrust / isolateStaleCheckpoint）；约束 C-proc-17 |
| E5b 看门狗 | `packages/runtime/src/infra/watchdog.ts`（60s 采样环 + 70%/85% 两级阈值 + relief 持续性条件 + armed 门）；renderer `useMemoryPressure`（refCount 单订阅 + core `setLruMaxSessions` 可变窗压窗）；约束 C-proc-19（`TAIJI_RUNTIME_WATCHDOG_ARMED` 默认 off = Gate W 纯观测） |
| E5c 滚动重启 | `packages/runtime/src/services/session/rolling-restart.ts`（在途谓词推迟【extension 聚合上报镜像 ∪ control 在途引擎通道（`engineChannelsInFlight` = control server channelCount，组合根 `index.ts:1733` 接线）】+ 30min defer 上限 + 双维硬升级 92%/memPressure + SHUTDOWN_STEP_SEQUENCE 15 步打点 + 退出码 86）+ supervisor recordPlanned 零退避零计数 + RollingRestartBanner 四态横幅 + 只读 status RPC；约束 C-proc-18 |
| 在途上报通道 | `packages/extension-protocol/src/extensions/subagent-inflight/`（marker + 绝对计数 schema + ack）+ subagent-workflow 聚合上报 + runtime `inflight-mirror.ts`（五 spawn 形态预置 0 + 生命周期对账 + absent-report errs 判别） |
| 批次补课 | tee size 轮转：`infra/logger.ts`（gzip `.1.gz` 单代 + `TAIJI_LOG_MAX_BYTES` 单旋钮，C-build-09，2026-09-13 改号）；入站 parse 检查：core `ws-client.ts` 80MB + 单 session 终止阀（C-comm-15）；O3-C superseded-by 注记 + `scripts/check-stale-ctx-audit-coverage.mjs` 审计覆盖检查；reap 判据 v2 marker 化（C-proc-20） |
| Gate 状态 | Gate A 通过（六包 typecheck 0 + 七组测试全绿 + 全量 lint 0，1 真回归已修）；Gate B **终判通过**（8 PASS / 1 BLOCKED / 3 SCALED，`a266e42f1`）——A4 滚动重启退出链挂死已从根源修复（stop 时关存续 WS 连接，`3220a351c`）并真机复验（61 次 planned_rolling_restart 退出码 86、零 liveness 误杀）/ A6 BLOCKED（无生产注入钩子，单元级覆盖；u7a push 链生产悬挂已修 `90cdbefe6`，复验挂 swap 水位回落窗口）/ A5·A8 SCALED·替代口径；u8 Gate W 挂数据（V6 soak 约 2026-09-18） |

---

## 四、边界与登记残留（下一 Phase 启动前须知）

- **V6 七天长跑 soak**（约 2026-09-18 到期）：足迹平台期 / 重启一致性 / PTY 存活 + P4 control 通道（subagent control socket）真机路径 + 阈值校准——登记于 idle-pi-reclamation 实施计划 §6（已删除，git 可追溯），无自动提醒；到期后同为 crash-forensics u8 Gate W 武装复审的输入。
- **未交付面**：架构阶段二 E1/E7 与阶段三 E5 已由 crash-forensics-and-watchdog 交付（见第三节；E5b/c 武装挂 Gate W 未裁决）；仍 out-of-scope：E3/E4 架构级增量（崩溃分类差异化 respawn、在途 turn 一键重发、草稿持久化、面板级错误边界、getAppMetrics 联动）与 base64 剥离——各带书面重审触发条件，等登记数据驱动立项。
- **crash-forensics Gate B 遗留**（终判通过后的残留，详见 impl-plan §7 v7，git 可追溯）：A6 BLOCKED 三条子断言——u7a push 链生产悬挂（已从根源修复 `90cdbefe6`，复验挂 swap 水位回落到 mem-pressure 阈值以下的窗口）与真实系统 swap 压力（97.7% ≥ 95% 阈值且无 env 旋钮，mock 违反 A4 no-mock 判据，双根因已登记）；A1 导出 zip 环节受 dev 窗口焦点自动化限制（打包逻辑有 15 用例）；A3 excluded 过滤路径不写 reattach-skipped 登记行（待裁决补行或改措辞）。
- **待用户裁决**：A3 打包版复验（挂 prerelease）；CI real-pi 凭据注入。

## 五、继承条目

- 后台命令侧边栏视图：见 2026-09-06.md（已删除，git 可追溯）
- pi 边界可靠性（语义吸收层四支柱）：见 2026-08-28.md（已删除，git 可追溯）
- 用量统计页（Settings → 用量）W1-W5：见 2026-08-25.md（已删除，git 可追溯）
- v3 视觉重建 / 双 Panel：见 2026-06-20.md（已删除，git 可追溯）

---

## 六、关键文档索引

| 类别 | 文档 |
|------|------|
| 顶层架构 | `docs/architecture/long-run-stability-architecture.md`（E1-E7 三阶段，阶段二/三已交付、武装挂 Gate W） |
| 根治调研 | `docs/design/long-run-stability-prevention-deep-dive.md`（O1-O4 批次总表，已删除，git 可追溯；未实施遗留项已并入 long-run-stability-architecture.md D6 迁入注记） |
| 设计 | `docs/design/crash-resilience.md`（v9，已删除，git 可追溯；独有档案已并入 crash-forensics-and-watchdog.md 附录 D）· `docs/design/idle-pi-reclamation.md`（已删除，git 可追溯）· `docs/architecture/crash-forensics-and-watchdog.md`（v9） |
| 实施计划 | `crash-resilience.impl-plan.md`（13 单元 + Gate A/B 记录，已删除，git 可追溯）· `idle-pi-reclamation.impl-plan.md`（6 单元 + Gate A/B 记录，已删除，git 可追溯）· `crash-forensics-and-watchdog.impl-plan.md`（21 单元 + Gate A/B 记录 + Gate B verdict 表；已删除，git 可追溯） |
| 架构裁决修订 | `pi-exit-notification-and-respawn.md`（v6：§6.2 lazy → bounded proactive；已删除，git 可追溯） |
| 约束登记 | C-pi-17（stale 检查，2026-09-13 改号）· C-state-12（pollTimer 全关）· C-comm-14（出站帧检查）· C-proc-16（renderer 熔断）· C-data-21 / C-proc-17~20 / C-comm-15 / C-build-09（crash-forensics 批，2026-09-13 改号）——[constraints.json](../constraints.json) SSOT |
| 旧版地图 | 2026-09-06.md · 2026-08-28.md · 2026-08-25.md · 2026-06-20.md（均已删除，git 可追溯） |
