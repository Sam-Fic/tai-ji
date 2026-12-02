# 实机验收 case（tree-plant 运行 `edit-resend`）

> 验收唯一仲裁。设计依据 = docs/edit-resend/design.md（目标编号 G01–G14、状态转移行、论据编号 E-xx 均指向该文件）。
> 探针命令以任务仓根为 cwd。探针脚本随交付物入库，落点 `scripts/probes/edit-resend/`，并按 docs/testing/e2e-map.json 强制登记（Q4 已裁决：新 rule `E2E-EDITRESEND-01`；`scripts/` 是看护根，探针文件与登记同 commit，否则 pre-commit 拦截）。

## 执行口径

- **真机 case**（T1、T2、B1、B2、R1）：真实 Electron 进程树 + 真实 runtime 子进程 + 真实 pi 子进程 + 真实扩展装载 经 verify-taiji 的隔离实例装配（ verify-taiji 技能说明（ AGENTS.md 真机验收行登记） §1.1b mock-http 通道：`createInstance({ llm: { responses } })`）。选 mock-http 而非 faux 的原因：本任务的核心判据是「模型请求体不含旧消息」，只有 mock-http 通道把每次请求的 messages 记录在 `instance.mockLlm.requests`。每个探针自建实例名与数据目录，结束后 `dispose`（关 mock server + 删自建数据目录）。
- **轻量 case**（B3–B12、S1）：进程内驱动真实实现 + 只读外部事实。B3–B9 以脚本化的 `IPiEngine` 替身替代 pi 子进程，其余依赖（`SessionDeliveryRegistry`、`MessageDispatcher` 的 hook 与内核提交、`EditResendOrchestrator`）全部真实；判定读 reply 对象、替身收到的 `prompt()` 调用序、内核条目状态、hold 释放后的出站事实。B10 以脚本化 `chatApi` 端口替身驱动真实 `createUseChat` 与真实 chat store。B12 与 B10 同形态（chat store + 端口替身），另以预置内核条目三态（queued / in-flight / 失败）驱动双态路由两分支。B11 以记录调用的 `pi` 对象驱动真实 `registerHostCommands`。单测层（vitest）属 `testCommand`，不在本表。
- **哨兵约定**：探针每通过一条断言输出一行 `PASS <哨兵>`；任一断言失败输出 `FAIL <哨兵>` 并以非 0 退出。
- **可重跑**：每个探针自建实例、自建会话、自清理；不写仓库工作区、不占固定端口。共享资源键 `taiji-dev-instance` 使真机 case 在同一次并发运行内串行。
- **测试数据**：旧消息哨兵 `OLD-MSG-7c1e`，编辑后哨兵 `EDITED-MSG-9d2f`。

## case 表

| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |
|---|---|---|---|---|---|---|---|---|
| T1 | 真机端到端：UI 编辑最后一条 user 消息并重发，判定模型请求体、会话树活跃链、UI、session 文件四面。替代的真机路径即本路径 | node scripts/probes/edit-resend/real-edit-resend-context.mjs | exit:0;contains:CONTEXT_EXCLUDES_OLD;contains:EDITED_PROMPT_ON_REWOUND_CHAIN;contains:OLD_OFF_ACTIVE_CHAIN;contains:UI_EXCLUDES_OLD;contains:NO_NEW_SESSION_FILE;contains:FILE_APPEND_ONLY | trunk | | 真机 | 420000 | taiji-dev-instance |
| T2 | 真机持久性：编辑重发后切走再切回 session，再重启实例重开 session，判定 history、UI 与文件重放。替代的真机路径即本路径 | node scripts/probes/edit-resend/real-reopen-after-edit.mjs | exit:0;contains:REOPEN_EXCLUDES_OLD;contains:RESTART_EXCLUDES_OLD;contains:HISTORY_EXCLUDES_OLD;contains:REWIND_SURVIVES_RESTART | trunk | | 真机 | 600000 | taiji-dev-instance |
| B11 | host-internals 命令 handler 的 label 闭集：缺省 label = taiji:revoked；taiji:edited 透传；非闭集值抛错且不调 navigateTree；navigateTree 的 promise 在 handler 返回链上。轻量形态替代的真机路径 = 真实 pi 上手敲内部命令传非法 label（无法在自动探针内稳定注入） | pnpm --filter @zhushanwen/pi-host-internals exec tsx ../../../scripts/probes/edit-resend/host-command-label.mjs | exit:0;contains:LABEL_CLOSED_SET_ENFORCED;contains:DEFAULT_LABEL_REVOKED;contains:EDIT_LABEL_PASSTHROUGH;contains:NAV_PROMISE_CHAINED | edit-label | | 轻量 | | |
| R1 | 既有撤回剧本回归：本任务改动后撤回行为不变（label taiji:revoked 仍写入、history 回退、UI 气泡移除）。调用项目既有验证入口 verify-taiji scenario runner，证据落 runner 缺省证据根 | node .agents/skills/verify-taiji/scripts/run.mjs .agents/skills/verify-taiji/scenarios/p1-chat-revoke.mjs | exit:0;contains:"verdict":"pass" | edit-label | | 真机 | 300000 | taiji-dev-instance |
| B3 | 回退信令前 get_entries 读失败：回 nav-failed、不发回退信令、不投递、hold 释放。轻量形态替代的真机路径 = 真实 pi 的 get_entries RPC 失败（无法稳定注入） | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario read-failure | exit:0;contains:NAV_FAILED_NO_SIGNAL;contains:NO_SUBMIT;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B4 | 目标不在活跃链（已被前序回退带走）：回 no-mapping、不发信令、不投递、hold 释放。轻量形态替代的真机路径 = 真实 pi 上对旧分支 entry 发编辑请求 | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario target-off-chain | exit:0;contains:NO_MAPPING_NO_SIGNAL;contains:NO_SUBMIT;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B5 | 回退复核不过（信令已 resolve 但目标仍在活跃链）：回 nav-failed、已受理条目撤销成功 = 零出站（c2：受理先于信令，失败分支撤销；撤销未兑现时 reply 升级 nav-failed 不确定族 + 防御性失效，R1-02 wave-3）、防御性派生态失效、hold 释放。轻量形态替代的真机路径 = 真实 pi 上 navigateTree 静默无效 | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario verify-failed | exit:0;contains:NAV_FAILED_ACCEPTED_CANCELLED;contains:DERIVED_INVALIDATED_DEFENSIVELY;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B6 | session 有 running workflow run：回 workflow-running、不发信令、不投递、hold 释放。轻量形态替代的真机路径 = 真实 pi 上启动 workflow 后发编辑请求 | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario workflow-running | exit:0;contains:WORKFLOW_RUNNING_NO_SIGNAL;contains:NO_SUBMIT;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B7 | BeforeSend hook 否决（c2：受理阶段短路，发生在回退信令之前）：零信令、树未动、内核零条目、无派生态失效面、错误气泡已广播、hold 释放。轻量形态替代的真机路径 = 装有 BeforeSend 插件的真实实例上编辑 | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario hook-veto | exit:0;contains:HOOK_VETO_BEFORE_NAV_TREE_UNTOUCHED;contains:HOOK_VETO_NO_KERNEL_ENTRY;contains:HOOK_VETO_NO_DERIVED_INVALIDATION;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B8 | 并发第二次编辑重发（第一次在途）：第二次回 busy、第一次完整走完、hold 释放。轻量形态替代的真机路径 = 真实实例双窗口同时编辑 | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario concurrent-second | exit:0;contains:SECOND_REFUSED_BUSY;contains:FIRST_COMPLETED;contains:HOLD_RELEASED | failure-paths | | 轻量 | | |
| B9 | 快乐路径调用序与契约（c2 时序）：定位 → 受理 → 信令 → 复核顺序；出站在 hold 释放前不出站；派生态失效在复核之后；信令串携带 taiji:edited；reply 成功臂携带内核受理回执。轻量形态替代的真机路径 = T1（调用序在真机上不可直接观测，由 T1 的结果态与本探针的序断言互补） | pnpm --filter @taiji/runtime exec tsx ../../scripts/probes/edit-resend/orchestrator-paths.mjs --scenario happy-order | exit:0;contains:ORDER_LOCATE_SUBMIT_NAV_VERIFY;contains:SUBMIT_HELD_UNTIL_HOLD_RELEASE;contains:DERIVED_INVALIDATED_AFTER_VERIFY;contains:LABEL_EDIT_SENT;contains:REPLY_CARRIES_SUBMIT_RECEIPT | failure-paths | | 轻量 | | |
| B10 | core 失败收敛：六码闭集与传输级失败 → 重拉 history 并合并；hook 否决 / 内核未接线（c2：受理阶段、树未动族）→ 重拉 + sendFailed toast 承载原因；全部失败 → 编辑稿回填；成功路径 = 乐观截断后受理记账。轻量形态替代的真机路径 = 真实实例上制造失败后观察界面 | pnpm --filter @taiji/core exec tsx ../../scripts/probes/edit-resend/core-failure-converge.mjs | exit:0;contains:SUCCESS_PATH_TRUNCATE_THEN_ACCEPT;contains:TREE_UNCHANGED_REFETCHED;contains:BLOCKED_REFETCHED_REASON_TOASTED;contains:UNSUPPORTED_REFETCHED;contains:DRAFT_RESTORED_ON_EVERY_FAILURE | failure-paths | | 轻量 | | |
| B12 | core 双态路由：目标为未送达内核条目（排队 / 在途 / 失败）时走 `delivery.cancel` + 普通发送（保持现状语义），不调树回退 RPC；已送达目标走树回退 RPC（设计难点 8）。轻量形态替代的真机路径 = 真实实例上对在途 / 失败气泡编辑（时序不稳定） | pnpm --filter @taiji/core exec tsx ../../scripts/probes/edit-resend/core-dual-route.mjs | exit:0;contains:NONDELIVERED_TARGET_CANCEL_RESEND;contains:DELIVERED_TARGET_TREE_REWIND | failure-paths | | 轻量 | | |
| B1 | 真机忙碌拒绝与解除：turn 进行中经 WS 直达 session.editAndResend → busy 且不回退不投递；turn 结束后重试 → 受理并完成。替代的真机路径即本路径 | node scripts/probes/edit-resend/real-busy-refusal.mjs | exit:0;contains:BUSY_REFUSED_NO_NAV;contains:RETRY_AFTER_IDLE_ACCEPTED | busy-guard | | 真机 | 360000 | taiji-dev-instance |
| B2 | 真机入口约束与二次编辑：两轮对话中只有最后一条 user 气泡有编辑按钮；生成中无编辑按钮；编辑后的消息可再次编辑并生效。替代的真机路径即本路径 | node scripts/probes/edit-resend/real-edit-entry-guard.mjs | exit:0;contains:ONLY_LAST_TURN_EDITABLE;contains:NO_EDIT_ENTRY_WHILE_GENERATING;contains:SECOND_EDIT_ACCEPTED | busy-guard | | 真机 | 360000 | taiji-dev-instance |
| S1 | 静态不变量扫描（相对 main 的改动集）：pi 包与补丁零改动；runtime 源码无 session_tree 订阅、无 navigate_tree RPC 调用；新增代码路径无定时器与墙钟判定 extensions/taiji/host-internals/src/host-commands.ts 中 navigateTree 被 await。轻量形态替代的真机路径 = 不适用（否定性结论只能静态证明） | node scripts/probes/edit-resend/static-invariants.mjs --base main | exit:0;contains:PI_UNTOUCHED;contains:NO_SESSION_TREE_SUBSCRIPTION;contains:NO_NAVIGATE_TREE_RPC;contains:NO_TIMER_IN_NEW_PATHS;contains:NAV_PROMISE_CHAINED | invariants | | 轻量 | | |
| B13 | 编辑稿命令形态守卫（wave-1 / P-04-01）：content trim 后 `/` 开头 → content-blocked 零 hold 零信令零投递。依赖 `.agents/` verify-taiji lib 与 pi 二进制（worktree 初始化即备，非 git 跟踪） | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/c04-real-pi-signal.mjs | exit:0;not-contains:VULN | failure-paths | | 轻量 | | |
| B14 | 目标角色校验（wave-1 / P-07-2 / P-04-03 / A-01-06）：非 user entry → no-mapping 零信令零清扫零树操作。依赖 `.agents/` verify-taiji lib 与 pi 二进制（worktree 初始化即备，非 git 跟踪） | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/c08-real-pi-identity.mjs | exit:0 | failure-paths | | 轻量 | | |
| B15 | 信令前链完整性预检（wave-1 / P-05-02 / P-05-03）：活跃链断裂 → nav-failed 零信令零清扫零投递。依赖 `.agents/` verify-taiji lib 与 pi 二进制（worktree 初始化即备，非 git 跟踪） | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/c05-session-file-forms.mjs | exit:0 | failure-paths | | 轻量 | | |
| B16 | 入口空闲但信令前转忙（wave-1 / A-01-01；R1-01 wave-3 受理后补一次）：受理前与受理后各一次空闲复查拒绝 busy，不发信令不投递（受理后拒绝经 finally 撤销已受理条目；残余窗 = 一次 getCommands RPC 往返，R2-05 wave-4 登记） | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/a1-boundary-d.mjs | exit:0;contains:PASS | failure-paths | | 轻量 | | |
| B17 | 复核通过但 session 文件尾无 label 锚或文件非常规（wave-1 / P-05-01；R1-03 wave-3 非常规前置；R2-02 wave-4 statSync 跟随符号链接按真实文件形态判定）：盘面验证拒绝 nav-failed + 防御性失效，不投递（sessionFilePath 缺席与读侧故障 fail-open 按内存复核放行）。依赖 `.agents/` verify-taiji lib 与 pi 二进制（worktree 初始化即备，非 git 跟踪） | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/c05-session-file-forms.mjs | exit:0 | failure-paths | | 轻量 | | |
| B18 | 未送达目标 cancel reply `cancelled:false`（wave-1 / P-07-1 / P-08-1）：不截断不重发 + toast，零静默 | cd packages/core && pnpm exec tsx ../../scripts/probes/edit-resend/c07-core-pending-cancel.mjs | exit:0 | failure-paths | | 轻量 | | |
| B19 | 清扫集合冻结在编排入口快照（wave-1 / P-04-04）：hold 后新受理条目不被清扫；前置拒绝零清扫副作用 | cd packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/c04-cancel-sweep-window.mjs | exit:0 | failure-paths | | 轻量 | | |

**T1 场景注记（E-06 边界 B，D2 收窄）**：编辑稿出站顺序相对「编辑提交之后受理的并发消息」不保证——并发条目与编辑稿在同一 hold 释放边沿按受理序出站（并发条目先于编辑稿）。T1 只断言上下文不含旧消息（G01），不断言全局出站顺序；顺序事实由 B9 的内核层序断言覆盖，UI 层竞态登记为设计取舍（设计难点 1）。

## 探针断言清单（哨兵 → 判定 → 可观测事实来源）

| case | 哨兵 | 判定 | 可观测事实来源 |
|---|---|---|---|
| T1 | CONTEXT_EXCLUDES_OLD | 前置断言 `instance.mockLlm.requests.length > 0`（确认主会话确实走 mock-http 通道，簇 A 风险 R3）；通过后断言：编辑重发后 mock LLM 收到的第二次请求的 messages 序列化后不含 `OLD-MSG-7c1e`，含 `EDITED-MSG-9d2f` | `instance.mockLlm.requests` |
| T1 | EDITED_PROMPT_ON_REWOUND_CHAIN | session JSONL 文件尾回放（leaf = 文件尾，沿 parentId 到根）链上含编辑后 user entry，其 parentId 指向回退时追加的 label entry，label entry 的 parentId = 旧 user entry 的 parentId | 实例数据目录下 pi session JSONL（只读打开） |
| T1 | OLD_OFF_ACTIVE_CHAIN | 同一回放链不含旧 user entry 与旧 assistant entry | 同上 |
| T1 | UI_EXCLUDES_OLD | 编辑提交并等 turn 结束后，页面 HTML 不含 `OLD-MSG-7c1e`，含 `EDITED-MSG-9d2f` | CDP page 内容 |
| T1 | NO_NEW_SESSION_FILE | 编辑前后实例数据目录下 session JSONL 文件数相等 | 文件系统 |
| T1 | FILE_APPEND_ONLY | 编辑前读到的文件字节是编辑后文件字节的前缀（长度只增、前缀哈希不变） | 文件系统 |
| T2 | REOPEN_EXCLUDES_OLD | 切到另一 session 再切回后，UI 与 `session.history` 均不含旧哨兵 | CDP page、`protocol.call('session.history')` |
| T2 | RESTART_EXCLUDES_OLD | `instance` 重启后重开该 session，UI 不含旧哨兵 | CDP page |
| T2 | HISTORY_EXCLUDES_OLD | 重启后 `session.history` 不含旧哨兵 | `protocol.call('session.history')` |
| T2 | REWIND_SURVIVES_RESTART | 重启后文件尾回放链仍不含旧 user entry（label 锚在链上） | session JSONL |
| B1 | BUSY_REFUSED_NO_NAV | turn 进行中（mock 响应脚本用逐 token 慢放拉长窗口）调用 `session.editAndResend`，reply `edited:false, error:'busy'`；随后实例数据目录 session JSONL 回放的活跃链仍含目标（`findSessionFile(dataDir, sessionId)` 先例，根 `<dataDir>/agent/sessions`）；mock 请求记录中无新增请求 | WS reply、session JSONL 活跃链回放（`get_tree` RPC 不存在于 runtime WS 协议，D2 订正）、`instance.mockLlm.requests` |
| B1 | RETRY_AFTER_IDLE_ACCEPTED | `waitTurnEnd` 后重试同一请求，reply `edited:true`，新一轮请求的 messages 不含旧哨兵 | WS reply、mock 请求记录 |
| B2 | ONLY_LAST_TURN_EDITABLE | 两轮对话完成后，user 气泡动作区内编辑按钮总数 = 1，且位于最后一个 turn | CDP DOM（按钮以 title 或新增 `data-testid` 定位） |
| B2 | NO_EDIT_ENTRY_WHILE_GENERATING | 慢放 turn 进行中编辑按钮数 = 0 | CDP DOM |
| B2 | SECOND_EDIT_ACCEPTED | 对编辑后的消息再次编辑重发，第三次请求的 messages 不含第二次的旧文本 | mock 请求记录 |
| B3–B9 | 见 case 表 | 见各场景列 | 替身 `IPiEngine` 的调用记录、真实注册表条目状态、reply 对象、注入回调的调用记录 |
| B10 | SUCCESS_PATH_TRUNCATE_THEN_ACCEPT | `editAndResend` 调用后分区先被截断（端口替身被调用时目标及其后消息已不在分区），reply 后新 user 气泡在分区尾部、inflight = 1 | chat store `getMessages` / `getInflight` |
| B10 | TREE_UNCHANGED_REFETCHED | 端口替身回 `edited:false`（六码逐一）与传输级 reject 时，`getHistory` 各被调用一次且分区经 `reconcileHistory` 恢复 | 端口替身调用记录、分区内容 |
| B10 | BLOCKED_REFETCHED_REASON_TOASTED | 端口替身以 `message_blocked` 拒绝且 runtime 已注入错误气泡时（c2 受理阶段、树未动族），`getHistory` 恰一次、旧消息由基线恢复、`sendFailed` toast 原因段承载 hook 拒绝原因 | 端口替身调用记录、分区内容 |
| B10 | UNSUPPORTED_REFETCHED | 端口替身以 `delivery_unsupported` 拒绝时（同树未动族），`getHistory` 恰一次 + `sendFailed` toast + 编辑稿回填 | 端口替身调用记录、分区内容 |
| B10 | DRAFT_RESTORED_ON_EVERY_FAILURE | 每种失败下 `restoreDraft` 被调用一次且 text = 编辑稿全文 | 注入的 `restoreDraft` 回调 |
| B11 | LABEL_CLOSED_SET_ENFORCED | handler 收到 `<entryId> not-a-label` 时抛错且 `navigateTree` 未被调用 | 记录调用的 `pi` 对象 |
| B11 | DEFAULT_LABEL_REVOKED | handler 只收到 `<entryId>` 时 `navigateTree` 收到 label `taiji:revoked` | 同上 |
| B11 | EDIT_LABEL_PASSTHROUGH | handler 收到 `<entryId> taiji:edited` 时 label 透传且 `summarize:false` | 同上 |
| B11 | NAV_PROMISE_CHAINED | handler 返回的 promise 在 `navigateTree` 的 promise resolve 之前不 settle | 手控 deferred |
| B12 | NONDELIVERED_TARGET_CANCEL_RESEND | store 预置未送达内核条目（queued / in-flight / 失败三态逐一）为编辑目标时，`delivery.cancel` 被调用且 `chatApi.editAndResend`（树回退 RPC）未被调用，普通发送受理记账路径完成 | chat store / 端口替身调用记录 |
| B12 | DELIVERED_TARGET_TREE_REWIND | 目标条目 `state === 'delivered'`（或无内核条目）时，`chatApi.editAndResend` 被调用且 `delivery.cancel` 未被调用 | 端口替身调用记录 |
| S1 | PI_UNTOUCHED | `git diff --name-only main...HEAD` 不含 `pnpm-lock.yaml` 任何 package.json、`patches/`、`node_modules/` | git |
| S1 | NO_SESSION_TREE_SUBSCRIPTION | `packages/runtime/src/**` 非注释代码无 `session_tree` 字面量 | 源码扫描 |
| S1 | NO_NAVIGATE_TREE_RPC | `packages/runtime/src/**` 无 `navigate_tree` 字面量 | 源码扫描 |
| S1 | NO_TIMER_IN_NEW_PATHS | packages/runtime/src/services/session/edit-resend-orchestrator.ts packages/runtime/src/services/session/session-tree-snapshot.ts extensions/taiji/host-internals/src/host-commands.ts 与 packages/core/src/domain/chat/useChat.ts 的 `editAndResend` 函数体无 `setTimeout` / `setInterval` / `Date.now()` 比较 / `timeout` 字样 | 源码扫描 |
| S1 | NAV_PROMISE_CHAINED | extensions/taiji/host-internals/src/host-commands.ts 中 `navigateTree` 调用带 `await` | 源码扫描 |

## 目标 ↔ case 覆盖对照

| 目标 | case | 覆盖形态 |
|---|---|---|
| G01 | T1 | 真机，判定对象 = 模型请求体 |
| G02 | T1、T2 | 真机 |
| G03 | T1、B9 | 真机结果态 + 轻量调用序 |
| G04 | T1 | 真机，文件尾回放 |
| G05 | B5、B9、S1 | 轻量（复核门禁投递）+ 静态（无 session_tree 订阅） |
| G06 | T1、T2 | 真机 |
| G07 | T2 | 真机 |
| G08 | B2 | 真机 |
| G09 | B1 | 真机 |
| G10 | S1 | 静态 |
| G11 | S1 | 静态 |
| G12 | B1、B5、B6、B9 | 轻量 + 真机 |
| G13 | S1、B11 | 静态 + 轻量 |
| G14 | 无 | 不可机验：注释语义人读；人工验收点见设计文档「用户可见结果清单」末行 |

接口核实表（ fact-check.md，D2 产物）每行至少被一条 case 覆盖：E-01/E-05/E-16/E-22/E-23 → T1、T2；E-02/E-04/E-14 → B11、T1；E-03 → B5；E-06/E-10/E-11/E-12/E-13/E-29 → B1、B3–B9、R1；E-07 → B3、B4；E-08/E-09 → B7、B9；E-15/E-17/E-18/E-19/E-20 → T1、B10；E-21 → B2；E-24 → R1、B11；E-25 → T1、T2、B1、B2、R1；E-26/E-27/E-34 → S1；E-28 → B11；E-31 → B10；E-35 → B12（双态路由）；E-30、E-32、E-36 → 无 case（命名依据 / 风险登记 docs/todo / 约束登记裁决）；E-33 已删除（D2：前提失效，无 case）。

### 编号对照

| 编号 | 含义 |
|---|---|
| T1 / T2 | trunk 真机 case：T1 = 端到端、T2 = 持久性 |
| B1–B19 | 分枝 case（busy-guard / failure-paths / edit-label 守卫族） |
| R1 | 撤回回归 case（verify-taiji 剧本 p1-chat-revoke） |
| S1 | 静态不变量扫描 case |
| D2 | 论据核实阶段编号 |
